import { randomUUID } from 'node:crypto'

import { powerMonitor } from 'electron'

import { application } from '@application'
import {
  isUploadChunk,
  p2pMethods,
  relayOriginSchema,
  remoteLimits,
  type RelayEndpoint,
  type RemoteAuthorization,
  type RemoteCapability
} from '@cherrystudio/remote-protocol'
import {
  acceptSecureChannel,
  type ChannelOptions,
  deviceIdentityId,
  RemoteRpcError,
  type RemoteSocket,
  RemoteSocketStream
} from '@cherrystudio/remote-transport'
import { p2pBudgetMs, p2pStun, P2pSignalError, type P2pNegotiation } from '@cherrystudio/remote-transport/p2p'
import { remoteCommandService } from '@data/services/RemoteCommandService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { RemoteRelayState } from '@shared/data/cache/cacheSchemas'
import type { InputFor } from '@shared/ipc/types'
import { isOfficialRelayOrigin } from '@shared/utils/officialRelay'

import { RemoteAgentHub } from './agentJournal'
import {
  hasDesktopIdentityState,
  hasPendingIdentityReset,
  type IdentitySnapshot,
  loadDesktopIdentity
} from './deviceIdentity'
import { clearLocalAgentModelCache } from './localAgentModels'
import { answerP2p } from './p2pConnection'
import { type OfficialRelayRoute, type RelayAdmissionFailure } from './relayAdmission'
import { maintainRelayConnection } from './relayConnection'
import { deriveRelayHostKey } from './relayHostKey'
import { RemoteAdvertisement } from './RemoteAdvertisement'
import { RemoteConnection } from './RemoteConnection'
import { RemotePairing } from './RemotePairing'
import { RemoteTokens, sameAuthorization } from './RemoteTokens'
import { attachSessionSyncBridge } from './sessionSyncBridge'

type P2pUpgrade = {
  association: string
  parent?: MessageStream
  deviceId: string
  peerIdentity: string
  authorization: RemoteAuthorization
  controller: AbortController
  clearBudget?: () => void
  detachSignaling?: () => void
  negotiation?: P2pNegotiation
  exchanging: boolean
  exchanges: number
  phase: 'preparing' | 'committing' | 'committed'
}

// Isolate budget timer cleanup from the p2p.offer closure so abort listeners cannot retain the parent Relay.
function armP2pBudget(controller: AbortController): () => void {
  const timer = setTimeout(() => controller.abort(), p2pBudgetMs)
  timer.unref()
  const clear = () => clearTimeout(timer)
  controller.signal.addEventListener('abort', clear, { once: true })
  return () => {
    clearTimeout(timer)
    controller.signal.removeEventListener('abort', clear)
  }
}

const stun = process.env.CHERRY_REMOTE_P2P_STUN ?? p2pStun
const p2pEnabled = /^stuns?:[^/\s]+$/.test(stun)
const negotiationMethods = new Set([
  'connection.hello',
  'connection.authenticate',
  'connection.ping',
  'connection.refresh'
])

type ConnectionEntry = {
  ingress: 'direct' | 'relay' | 'p2p'
  upgrade?: P2pUpgrade
  p2pAllowed: boolean
  socket?: RemoteSocket
  onClose: () => void
  address: string
  openedAt: number
  lastReceivedAt: number
  onMessage: () => void
  abort: AbortController
  remote?: RemoteConnection
}

function isDomainMethod(value: unknown): value is { method: string; id?: unknown } {
  return (
    value !== null &&
    typeof value === 'object' &&
    'method' in value &&
    typeof value.method === 'string' &&
    (value.method.startsWith('agent.') || value.method.startsWith('configuration.'))
  )
}

function isRpcSuccess(value: unknown): boolean {
  return value !== null && typeof value === 'object' && 'result' in value && !('error' in value)
}

export function guardDomainResponseDuringGrace(remote: RemoteConnection, input: unknown, response: unknown): unknown {
  if (!remote.isAuthenticated() || remote.hasFreshToken()) return response
  const expired = { reason: 'TOKEN_EXPIRED' as const, message: 'Device token expired' }
  if (!Array.isArray(response)) {
    return isDomainMethod(input) && isRpcSuccess(response) ? remote.rpc.refuse(input, expired) : response
  }
  const byId = new Map<string, unknown>()
  if (Array.isArray(input)) {
    for (const item of input) {
      if (isDomainMethod(item) && (typeof item.id === 'string' || typeof item.id === 'number')) {
        byId.set(`${typeof item.id}:${String(item.id)}`, item)
      }
    }
  }
  return response.map((entry) => {
    if (!isRpcSuccess(entry) || !('id' in (entry as Record<string, unknown>))) return entry
    const id = (entry as { id: unknown }).id
    const req = typeof id === 'string' || typeof id === 'number' ? byId.get(`${typeof id}:${String(id)}`) : undefined
    return req ? (remote.rpc.refuse(req, expired) ?? entry) : entry
  })
}

const logger = loggerService.withContext('RemoteAccessService')
type MessageStream = Parameters<typeof acceptSecureChannel>[0]
const transportLog: ChannelOptions['logger'] = {
  forComponent: () =>
    Object.assign(() => {}, {
      enabled: false,
      trace() {},
      error: (formatter: unknown, ...args: unknown[]) =>
        logger.warn('Encrypted remote transport error', { detail: String(formatter), args: args.map(String) }),
      newScope: () => transportLog.forComponent('remote')
    })
}

@Injectable('RemoteAccessService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'AiStreamManager',
  'AgentSessionRuntimeService',
  'AgentLifecycleService',
  'ComposerFollowupQueueService',
  'FileManager',
  'FileIntakeService',
  'AttachmentPresenceService'
])
export class RemoteAccessService extends BaseService {
  private identity?: Promise<Uint8Array>
  private resetOffer?: { revision: string; snapshot: IdentitySnapshot }
  private identityFailed = false
  private recovering = false
  private stopped = false
  private relayController?: AbortController
  private relayEndpoint: RelayEndpoint | null = null
  private relayReady = false
  private officialRelayRoute: OfficialRelayRoute | null = null
  private officialRelayUnavailable: RelayAdmissionFailure = 'sign_in_required'
  private readonly advertisement = new RemoteAdvertisement((status) => {
    application.get('CacheService').setShared('feature.remote_access.discovery_status', status)
  })
  private endpoint?: { port: number; ipv6?: boolean; identity?: string }
  private endpointRevision = 0
  private readonly pairing = new RemotePairing()
  private readonly tokens = new RemoteTokens()
  private readonly hub = new RemoteAgentHub()
  private readonly connections = new Map<MessageStream, ConnectionEntry>()
  private advertisementRefresh?: Disposable
  private sweepTimer?: Disposable

  private readonly refreshAdvertisement = () => {
    if (this.endpoint?.identity)
      this.advertisement.update(this.endpoint.identity, this.endpoint.port, this.endpoint.ipv6)
  }

  protected async onInit(): Promise<void> {
    const preferences = application.get('PreferenceService')
    this.registerDisposable(
      preferences.subscribeChange('feature.remote_access.relay_enabled', () => this.refreshRelay())
    )
    this.registerDisposable(
      preferences.subscribeChange('feature.remote_access.relay_origin', () => this.refreshRelay())
    )
    this.registerDisposable(preferences.subscribeChange('feature.remote_access.relay_mode', () => this.refreshRelay()))
    if (hasPendingIdentityReset()) {
      void this.getIdentity().catch(() => {})
    }
    this.refreshRelay()
    remoteCommandService.interruptPending()
    this.registerDisposable(attachSessionSyncBridge(this.hub))
    powerMonitor.on('resume', this.refreshAdvertisement)
    this.registerDisposable(() => powerMonitor.removeListener('resume', this.refreshAdvertisement))
    this.registerDisposable(() => {
      this.relayController?.abort()
      this.updateDirectEndpoint(undefined)
      this.pairing.clear()
      this.tokens.clear()
      this.hub.dispose()
      for (const [stream, entry] of this.connections) {
        this.terminate(stream, entry, 1001, 'Service stopping')
      }
      clearLocalAgentModelCache()
      this.advertisementRefresh = this.sweepTimer = undefined
    })
  }

  protected onStop(): void {
    this.stopped = true
    this.relayController?.abort()
    this.closeIngress()
    for (const [stream, entry] of this.connections) this.terminate(stream, entry, 1001, 'Service stopping')
    clearLocalAgentModelCache()
  }

  /** Gateway pushes its actual listener; temporary local API leases never enable discovery. */
  updateDirectEndpoint(endpoint: { port: number; ipv6?: boolean } | undefined): void {
    if (this.endpoint?.port === endpoint?.port && this.endpoint?.ipv6 === endpoint?.ipv6) return
    const revision = ++this.endpointRevision
    this.endpoint = endpoint
    this.advertisement.stop()
    if (!endpoint) {
      this.advertisementRefresh?.dispose()
      this.advertisementRefresh = undefined
      this.stopSweepWhenIdle()
      application.get('CacheService').setShared('feature.remote_access.discovery_status', 'inactive')
      return
    }
    this.advertisementRefresh ??= this.registerInterval(this.refreshAdvertisement, 5000)
    this.ensureSweep()
    application.get('CacheService').setShared('feature.remote_access.discovery_status', 'starting')
    const advertised = endpoint
    void this.getIdentity()
      .then((identity) => {
        if (revision !== this.endpointRevision) return
        this.endpoint = { ...advertised, identity: deviceIdentityId(identity) }
        this.advertisement.update(this.endpoint.identity!, advertised.port, advertised.ipv6)
      })
      .catch(() => {
        if (revision !== this.endpointRevision) return
        application.get('CacheService').setShared('feature.remote_access.discovery_status', 'unavailable')
        logger.warn('Remote identity unavailable for discovery')
      })
  }

  async getConnectionEndpoints() {
    const desktopIdentity = deviceIdentityId(await this.getIdentity())
    const endpoints = this.endpoint ? (await application.get('ApiGatewayService').getRemoteEndpoint()).endpoints : []
    return { desktopIdentity, endpoints, relay: this.relayEndpoint }
  }

  getRelayEndpoint(): RelayEndpoint | null {
    return this.relayReady ? this.relayEndpoint : null
  }

  setOfficialRelayRoute(route: OfficialRelayRoute | null, unavailable: RelayAdmissionFailure = 'sign_in_required') {
    this.officialRelayRoute = route
    this.officialRelayUnavailable = unavailable
    const config = this.readRelayConfig()
    if (config.enabled && config.official) this.refreshRelay(false)
  }

  private readRelayConfig() {
    const preferences = application.get('PreferenceService')
    const rawOrigin = preferences.get('feature.remote_access.relay_origin')
    const mode = preferences.get('feature.remote_access.relay_mode')
    const custom = mode === 'custom' || (mode === 'auto' && !!rawOrigin)
    const parsed = relayOriginSchema.safeParse(rawOrigin)
    const enteredOrigin = custom && parsed.success ? parsed.data : null
    const official = !custom || isOfficialRelayOrigin(enteredOrigin ?? '')
    return { enabled: preferences.get('feature.remote_access.relay_enabled'), custom, enteredOrigin, official }
  }

  private refreshRelay(configurationChanged = true): void {
    this.relayController?.abort()
    if (configurationChanged) {
      for (const [stream, entry] of this.connections) {
        if (entry.ingress === 'p2p') this.terminate(stream, entry, 1001, 'Relay configuration changed')
      }
    }
    this.relayEndpoint = null
    this.relayReady = false
    const controller = new AbortController()
    this.relayController = controller
    const publish = (state: RemoteRelayState) => {
      if (controller.signal.aborted) return
      this.relayReady = state.status === 'connected'
      application.get('CacheService').setShared('feature.remote_access.relay_status', state)
    }
    const { enabled, custom, enteredOrigin, official } = this.readRelayConfig()
    if (!enabled) {
      publish({ status: 'disabled' })
      return
    }
    const route = official ? this.officialRelayRoute : null
    if (official && !route) {
      publish({ status: this.officialRelayUnavailable })
      return
    }
    const origin = official && !custom ? route?.origin : enteredOrigin
    if (!origin || (route && origin !== route.origin)) {
      publish({ status: 'unavailable' })
      return
    }
    publish({ status: 'connecting' })
    void this.getIdentity()
      .then(async (identity) => {
        if (controller.signal.aborted) return
        await maintainRelayConnection({
          origin,
          official: route,
          hostKey: deriveRelayHostKey(identity, origin),
          signal: controller.signal,
          log: transportLog.forComponent('relay'),
          onStatus: (status, endpoint) => {
            if (controller.signal.aborted) return
            this.relayEndpoint = endpoint
            publish(status === 'connected' ? { status, endpoint } : { status })
          },
          onStream: (stream) => {
            if (controller.signal.aborted) stream.abort(new Error('Relay disabled'))
            else this.acceptStream(stream, 'relay', origin)
          }
        })
      })
      .catch(() => {
        publish({ status: 'unavailable' })
        logger.warn('Relay identity or connection unavailable')
      })
  }

  async createInvitation() {
    if (this.recovering) throw new Error('Desktop identity recovery in progress')
    const identity = await this.getIdentity()
    if (this.endpoint && !this.endpoint.identity) {
      this.endpoint.identity = deviceIdentityId(identity)
      this.advertisement.update(this.endpoint.identity, this.endpoint.port, this.endpoint.ipv6)
    }
    const invitation = this.pairing.create()
    // One pairing slot: other mounted pairing panels must drop the QR code this replaces.
    application.get('IpcApiService').broadcast('api_gateway.remote.invitation_created', {
      invitationId: invitation.invitationId
    })
    return { ...invitation, desktopIdentity: deviceIdentityId(identity), protocolVersions: [1] }
  }

  pendingClaims() {
    return this.pairing.pending()
  }
  decidePairing(claimId: string, capabilities: RemoteCapability[] | null): void {
    if (this.recovering) throw new Error('Desktop identity recovery in progress')
    this.pairing.decide(claimId, capabilities)
    application.get('IpcApiService').broadcast('api_gateway.remote.pairing_changed', undefined)
  }

  /** Called by the gateway's ws route once the upgrade completed; refuses beyond the connection budget. */
  accept(socket: RemoteSocket, address: string): void {
    const preferences = application.get('PreferenceService')
    if (!preferences.get('feature.api_gateway.enabled') || preferences.get('feature.api_gateway.host') !== '0.0.0.0') {
      socket.close(1008, 'Remote access is disabled')
      return
    }
    const sameAddress = [...this.connections.values()].filter(
      (value) => value.ingress === 'direct' && value.address === address
    ).length
    if (this.connections.size >= 32 || sameAddress >= 4) {
      socket.close(1013, 'Too many remote connections')
      return
    }
    socket.binaryType = 'arraybuffer'
    this.acceptStream(
      new RemoteSocketStream(socket, transportLog.forComponent('remote'), 'inbound'),
      'direct',
      address,
      socket
    )
  }

  private acceptStream(
    stream: MessageStream,
    ingress: ConnectionEntry['ingress'],
    address: string,
    socket?: RemoteSocket,
    upgrade?: P2pUpgrade
  ): void {
    if (this.identityFailed || this.recovering || this.stopped) {
      if (socket) socket.close(1013, 'Desktop identity unavailable')
      else stream.abort(new Error('Desktop identity unavailable'))
      return
    }
    if (this.connections.size >= 32) {
      stream.abort(new Error('Too many remote connections'))
      return
    }
    const entry: ConnectionEntry = {
      ingress,
      upgrade,
      p2pAllowed: ingress === 'relay' && p2pEnabled,
      socket,
      onClose: () => this.release(stream, entry),
      address,
      openedAt: Date.now(),
      lastReceivedAt: performance.now(),
      onMessage: () => {
        // Every frame proves the encrypted peer is alive, even while decoding or sending blocks.
        entry.lastReceivedAt = performance.now()
      },
      abort: new AbortController()
    }
    this.connections.set(stream, entry)
    this.ensureSweep()
    if (socket) {
      socket.addEventListener('message', entry.onMessage)
      socket.addEventListener('close', entry.onClose)
    } else {
      stream.addEventListener('message', entry.onMessage)
      stream.addEventListener('close', entry.onClose)
    }
    void this.run(stream, entry).catch((error: unknown) => {
      if (entry.abort.signal.aborted) return
      if (
        ingress === 'p2p' &&
        upgrade?.phase === 'preparing' &&
        (error instanceof P2pSignalError ||
          (error instanceof Error &&
            (error.name === 'UnexpectedPeerError' || error.name === 'InvalidCryptoExchangeError')))
      ) {
        this.terminateUpgradeParent(upgrade, 1008, 'P2P protocol violation')
      }
      logger.warn('Remote session ended with an error', { address, error: (error as Error).message })
      this.terminate(stream, entry, 1011, 'Remote session failed')
    })
  }

  /** The LAN listener is going away; other ingress lifetimes remain independent. */
  closeIngress(): void {
    this.updateDirectEndpoint(undefined)
    if (!this.relayEndpoint) this.pairing.clear()
    for (const [stream, entry] of this.connections) {
      if (entry.ingress === 'direct') this.terminate(stream, entry, 1001, 'Gateway stopping')
    }
  }

  private hasActiveP2pCandidate(upgrade: P2pUpgrade): boolean {
    for (const value of this.connections.values()) {
      if (value.ingress === 'p2p' && value.upgrade === upgrade) return true
    }
    return false
  }

  private terminateUpgradeParent(upgrade: P2pUpgrade, code: number, reason: string): void {
    const parentStream = upgrade.parent
    if (!parentStream) return
    const parent = this.connections.get(parentStream)
    if (parent) this.terminate(parentStream, parent, code, reason)
  }

  private release(stream: MessageStream, entry: ConnectionEntry): boolean {
    if (this.connections.get(stream) !== entry) return false
    this.connections.delete(stream)
    if (entry.socket) {
      entry.socket.removeEventListener('message', entry.onMessage)
      entry.socket.removeEventListener('close', entry.onClose)
    } else {
      stream.removeEventListener('message', entry.onMessage)
      stream.removeEventListener('close', entry.onClose)
    }
    entry.abort.abort()
    entry.remote?.dispose()
    const upgrade = entry.upgrade
    if (upgrade) {
      if (entry.ingress === 'relay') {
        if (upgrade.parent === stream) upgrade.parent = undefined
        if (upgrade.phase === 'committed' || (upgrade.phase === 'committing' && this.hasActiveP2pCandidate(upgrade))) {
          this.clearUpgradeSignaling(upgrade)
        } else {
          upgrade.controller.abort()
          this.clearUpgradeSignaling(upgrade)
        }
      } else if (upgrade.phase !== 'committed') {
        upgrade.controller.abort()
        this.clearUpgradeSignaling(upgrade)
        if (entry.ingress === 'p2p' && upgrade.phase === 'committing') {
          this.terminateUpgradeParent(upgrade, 1008, 'P2P commit interrupted')
        }
      }
    }
    return true
  }

  private terminate(stream: MessageStream, entry: ConnectionEntry, code: number, reason: string): void {
    if (!this.release(stream, entry)) return
    if (entry.socket) entry.socket.close(code, reason)
    else stream.abort(new Error(reason))
  }

  private ensureSweep(): void {
    this.sweepTimer ??= this.registerInterval(() => this.sweep(), 1000)
  }

  private sweep(): void {
    this.tokens.sweep()
    this.hub.sweep()
    for (const [stream, entry] of this.connections) {
      try {
        entry.remote?.sweep()
        if (entry.remote?.isAuthenticated()) {
          const silence = performance.now() - entry.lastReceivedAt
          if (silence >= remoteLimits.idleMs) {
            logger.warn('Remote peer idle timeout', { address: entry.address, silenceMs: silence })
            this.terminate(stream, entry, 4000, 'Remote peer idle timeout')
          }
        } else if (Date.now() - entry.openedAt > remoteLimits.invitationMs) {
          throw new Error('Pairing timeout')
        }
      } catch {
        this.terminate(stream, entry, 1008, 'Remote session expired')
      }
    }
    this.stopSweepWhenIdle()
  }

  // Outlives ingress until journals drain and presented selections clear, so device revocation still reaches them.
  private stopSweepWhenIdle(): void {
    if (this.endpoint || this.connections.size > 0 || !this.hub.isIdle()) return
    if (application.get('AttachmentPresenceService').owners().length > 0) return
    this.sweepTimer?.dispose()
    this.sweepTimer = undefined
  }

  // The application holds the profile's single-instance lock. Share one in-flight load across all routes.
  private getIdentity(confirmed?: IdentitySnapshot): Promise<Uint8Array> {
    if (this.identity) return this.identity
    let offer: IdentitySnapshot | undefined
    this.identity = loadDesktopIdentity({
      confirmed,
      onResetAvailable: (value) => {
        offer = value
      }
    }).then(
      (identity) => {
        this.resetOffer = undefined
        if (this.identityFailed && !this.stopped) {
          this.identityFailed = false
          application.get('CacheService').setShared('feature.remote_access.identity_failure', null)
          const endpoint = this.endpoint
          if (endpoint) {
            this.updateDirectEndpoint(undefined)
            this.updateDirectEndpoint({ port: endpoint.port, ipv6: endpoint.ipv6 })
          }
          this.refreshRelay()
        }
        return identity
      },
      (error: unknown) => {
        this.identity = undefined
        this.identityFailed = true
        this.resetOffer = offer && { revision: randomUUID(), snapshot: offer }
        application
          .get('CacheService')
          .setShared(
            'feature.remote_access.identity_failure',
            this.resetOffer
              ? { status: 'reset', revision: this.resetOffer.revision, devices: this.resetOffer.snapshot.devices }
              : { status: 'retry' }
          )
        throw error
      }
    )
    return this.identity
  }

  async recoverIdentity(input: InputFor<'api_gateway.remote.recover_identity'>): Promise<boolean> {
    if (this.recovering || this.stopped) return false
    if (input.action === 'check') {
      if (this.identityFailed) return false
      // Opening settings must not provision an unused identity or prompt for a key store on first use.
      if (!this.identity && !hasDesktopIdentityState()) return true
      return this.getIdentity().then(
        () => true,
        () => false
      )
    }
    if (!this.identityFailed || this.identity) return false
    const confirmed = input.action === 'reset' ? this.resetOffer : undefined
    if (input.action === 'reset' && confirmed?.revision !== input.revision) return false
    this.recovering = true
    try {
      if (confirmed) {
        this.relayController?.abort()
        this.relayEndpoint = null
        this.relayReady = false
        this.endpointRevision++
        this.advertisement.stop()
        for (const [stream, entry] of this.connections) this.terminate(stream, entry, 1001, 'Desktop identity reset')
        this.pairing.clear()
        this.tokens.clear()
      }
      await this.getIdentity(confirmed?.snapshot)
      return true
    } catch {
      return false
    } finally {
      this.recovering = false
    }
  }

  private clearUpgradeSignaling(upgrade: P2pUpgrade): void {
    upgrade.clearBudget?.()
    upgrade.clearBudget = undefined
    upgrade.detachSignaling?.()
    upgrade.detachSignaling = undefined
    upgrade.negotiation = undefined
  }

  private startP2pAnswer(sdp: string, address: string, upgrade: P2pUpgrade) {
    return answerP2p(
      sdp,
      stun,
      transportLog,
      upgrade.controller.signal,
      (candidate) => {
        if (upgrade.controller.signal.aborted) {
          candidate.abort(new Error('P2P negotiation ended'))
          return
        }
        this.acceptStream(candidate, 'p2p', address, undefined, upgrade)
      },
      (error) => {
        if (error instanceof P2pSignalError) this.terminateUpgradeParent(upgrade, 1008, 'P2P protocol violation')
        else upgrade.controller.abort()
      }
    )
  }

  private registerP2pParent(stream: MessageStream, entry: ConnectionEntry, remote: RemoteConnection): void {
    remote.rpc.addMethod('p2p.offer', p2pMethods['p2p.offer'], async ({ sdp }) => {
      const { deviceId, authorization } = remote.requireAuthentication()
      if (!entry.p2pAllowed || entry.upgrade || entry.abort.signal.aborted)
        throw new RemoteRpcError('INVALID_CONNECTION_STATE', 'P2P negotiation unavailable on this session')
      if (
        [...this.connections.values()].filter(
          (value) =>
            value.ingress === 'relay' &&
            value.upgrade?.phase === 'preparing' &&
            !value.upgrade.controller.signal.aborted
        ).length >= 4
      )
        throw new RemoteRpcError('RESOURCE_EXHAUSTED', 'P2P negotiation capacity reached')
      const controller = new AbortController()
      const upgrade: P2pUpgrade = {
        association: randomUUID(),
        parent: stream,
        deviceId,
        peerIdentity: remote.channel.remoteIdentity,
        authorization,
        controller,
        clearBudget: armP2pBudget(controller),
        exchanging: false,
        exchanges: 0,
        phase: 'preparing'
      }
      entry.upgrade = upgrade
      try {
        const { answer, negotiation, detachSignaling } = await this.startP2pAnswer(sdp, entry.address, upgrade)
        remote.requireAuthentication()
        upgrade.negotiation = negotiation
        upgrade.detachSignaling = detachSignaling
        return { association: upgrade.association, sdp: answer }
      } catch (error) {
        controller.abort()
        this.clearUpgradeSignaling(upgrade)
        if (error instanceof P2pSignalError) this.terminate(stream, entry, 1008, 'P2P protocol violation')
        if (error instanceof RemoteRpcError) throw error
        throw new RemoteRpcError('TARGET_UNAVAILABLE', 'P2P negotiation unavailable')
      }
    })
    remote.rpc.addMethod('p2p.exchange', p2pMethods['p2p.exchange'], async ({ association, candidates }) => {
      remote.requireAuthentication()
      const upgrade = entry.upgrade
      if (!upgrade || upgrade.association !== association || upgrade.exchanging || ++upgrade.exchanges > 32) {
        this.terminate(stream, entry, 1008, 'P2P association invalid')
        throw new RemoteRpcError('INVALID_CONNECTION_STATE', 'P2P association invalid')
      }
      if (!upgrade.negotiation || upgrade.controller.signal.aborted)
        throw new RemoteRpcError('TARGET_UNAVAILABLE', 'P2P negotiation ended')
      upgrade.exchanging = true
      try {
        await upgrade.negotiation.addCandidates(candidates)
        return { candidates: upgrade.negotiation.takeCandidates() }
      } catch {
        this.terminate(stream, entry, 1008, 'P2P candidate rejected')
        throw new RemoteRpcError('INVALID_CONNECTION_STATE', 'P2P candidate rejected')
      } finally {
        upgrade.exchanging = false
      }
    })
  }

  private registerP2pCandidate(upgrade: P2pUpgrade, remote: RemoteConnection): void {
    remote.rpc.addMethod('p2p.commit', p2pMethods['p2p.commit'], ({ association }) => {
      const parent = upgrade.parent ? this.connections.get(upgrade.parent) : undefined
      try {
        const parentAuthorization = parent?.remote?.requireAuthentication()
        const candidate = remote.requireAuthentication()
        if (
          upgrade.association !== association ||
          upgrade.phase !== 'preparing' ||
          upgrade.exchanging ||
          upgrade.controller.signal.aborted ||
          !parentAuthorization ||
          parentAuthorization.deviceId !== upgrade.deviceId ||
          candidate.deviceId !== upgrade.deviceId ||
          !sameAuthorization(upgrade.authorization, parentAuthorization.authorization) ||
          !sameAuthorization(upgrade.authorization, candidate.authorization)
        )
          throw new RemoteRpcError('INVALID_CONNECTION_STATE', 'P2P commit rejected')
        upgrade.phase = 'committing'
        return { association }
      } catch (error) {
        this.terminateUpgradeParent(upgrade, 1008, 'P2P commit rejected')
        throw error
      }
    })
  }

  private async run(stream: MessageStream, entry: ConnectionEntry): Promise<void> {
    const candidate = entry.ingress === 'p2p' ? entry.upgrade! : undefined
    const signal = AbortSignal.any([entry.abort.signal, candidate?.controller.signal ?? AbortSignal.timeout(10_000)])
    const channel = await acceptSecureChannel(stream, {
      identity: await this.getIdentity(),
      logger: transportLog,
      protocolVersions: [1],
      signal
    })
    signal.throwIfAborted()
    if (candidate && channel.remoteIdentity !== candidate.peerIdentity) {
      this.terminateUpgradeParent(candidate, 1008, 'P2P identity mismatch')
      throw new Error('P2P identity mismatch')
    }
    const write = channel.write.bind(channel)
    channel.write = (value, signal) => (entry.abort.signal.aborted ? Promise.resolve() : write(value, signal))
    const remote = new RemoteConnection(
      channel,
      this.pairing,
      this.tokens,
      () => application.get('IpcApiService').broadcast('api_gateway.remote.pairing_changed', undefined),
      this.hub,
      () => this.getConnectionEndpoints(),
      entry.p2pAllowed
    )
    if (entry.p2pAllowed) this.registerP2pParent(stream, entry, remote)
    if (candidate) this.registerP2pCandidate(candidate, remote)
    entry.remote = remote
    let windowStart = Date.now()
    let count = 0
    let uploadCount = 0
    while (!entry.abort.signal.aborted) {
      const input = await channel.read(entry.abort.signal)
      if (entry.abort.signal.aborted) return
      const method = input && typeof input === 'object' && 'method' in input ? input.method : undefined
      const methodName = typeof method === 'string' ? method : ''
      if (candidate && candidate.phase !== 'committed') {
        if (methodName === 'p2p.commit') {
          const response = await remote.rpc.receive(input, undefined)
          if (response === null || Array.isArray(response) || !('result' in response))
            throw new P2pSignalError('P2P commit rejected')
          try {
            await remote.send(response)
            candidate.controller.signal.throwIfAborted()
          } catch (error) {
            candidate.controller.abort()
            this.clearUpgradeSignaling(candidate)
            this.terminateUpgradeParent(candidate, 1008, 'P2P commit interrupted')
            throw error
          }
          candidate.phase = 'committed'
          candidate.parent = undefined
          this.clearUpgradeSignaling(candidate)
          logger.info('Remote P2P connection committed')
        } else {
          if (!negotiationMethods.has(methodName)) throw new P2pSignalError('Business traffic before P2P commit')
          const response = await remote.rpc.receive(input, undefined)
          if (response !== null) await remote.send(response)
        }
        continue
      }
      if (entry.ingress === 'relay') {
        const upgrade = entry.upgrade
        if (upgrade && upgrade.phase !== 'preparing') continue
        if (!negotiationMethods.has(methodName) && methodName !== 'p2p.offer' && methodName !== 'p2p.exchange') {
          entry.p2pAllowed = false
          upgrade?.controller.abort()
        }
      }
      if (isUploadChunk(input)) {
        void remote.receiveUpload(input).catch(() => {
          this.terminate(stream, entry, 1011, 'Remote upload failed')
        })
        continue
      }
      if (Date.now() - windowStart >= 1000) {
        windowStart = Date.now()
        count = 0
        uploadCount = 0
      }
      const upload =
        input !== null && typeof input === 'object' && 'method' in input && input.method === 'agent.content.read'
      if (upload ? ++uploadCount > 512 : ++count > 256) {
        // Awaiting keeps a flood of refusals from queueing ahead of the socket; excess must not end the session.
        const refusal = remote.rpc.refuse(input, {
          reason: 'RATE_LIMITED',
          message: 'Request rate exceeded',
          retryAfterMs: Math.max(1, windowStart + 1000 - Date.now())
        })
        if (refusal)
          await remote.send(refusal).catch(() => {
            this.terminate(stream, entry, 1011, 'Remote request failed')
          })
        continue
      }
      void remote.rpc
        .receive(input, undefined)
        .then(async (response) => {
          if (entry.abort.signal.aborted || response === null) return
          await remote.sendWithGraceGuard(response, () => guardDomainResponseDuringGrace(remote, input, response))
        })
        .catch(() => {
          this.terminate(stream, entry, 1011, 'Remote request failed')
        })
    }
  }
}

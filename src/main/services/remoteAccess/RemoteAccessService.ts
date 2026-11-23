import { powerMonitor } from 'electron'

import { application } from '@application'
import { isUploadChunk } from '@cherrystudio/remote-protocol'
import { remoteLimits, type RemoteCapability } from '@cherrystudio/remote-protocol'
import {
  acceptSecureChannel,
  type ChannelOptions,
  deviceIdentityId,
  type RemoteSocket,
  RemoteSocketStream
} from '@cherrystudio/remote-transport'
import { agentSessionService } from '@data/services/AgentSessionService'
import { remoteCommandService } from '@data/services/RemoteCommandService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'

import { RemoteAgentHub } from './agentJournal'
import { loadDesktopIdentity } from './deviceIdentity'
import { RemoteAdvertisement } from './RemoteAdvertisement'
import { RemoteConnection } from './RemoteConnection'
import { RemotePairing } from './RemotePairing'
import { RemoteTokens } from './RemoteTokens'

type ConnectionEntry = {
  address: string
  openedAt: number
  lastReceivedAt: number
  onMessage: () => void
  abort: AbortController
  remote?: RemoteConnection
}

const logger = loggerService.withContext('RemoteAccessService')

const transportLog: ChannelOptions['logger'] = {
  forComponent: () =>
    Object.assign(() => {}, {
      enabled: false,
      trace() {},
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- libp2p log formatters accept arbitrary diagnostic values; normalize them only at this logger adapter.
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
  'FileManager',
  'FileIntakeService',
  'AttachmentPresenceService'
])
export class RemoteAccessService extends BaseService {
  private identity?: Promise<Uint8Array>
  private readonly advertisement = new RemoteAdvertisement((status) => {
    application.get('CacheService').setShared('feature.remote_access.discovery_status', status)
  })
  private endpoint?: { port: number; ipv6?: boolean; identity?: string }
  private endpointRevision = 0
  private readonly pairing = new RemotePairing()
  private readonly tokens = new RemoteTokens()
  private readonly hub = new RemoteAgentHub()
  private readonly connections = new Map<RemoteSocket, ConnectionEntry>()
  private advertisementRefresh?: Disposable
  private sweepTimer?: Disposable

  private readonly refreshAdvertisement = () => {
    if (this.endpoint?.identity)
      this.advertisement.update(this.endpoint.identity, this.endpoint.port, this.endpoint.ipv6)
  }

  protected async onInit(): Promise<void> {
    remoteCommandService.interruptPending()
    this.registerDisposable(agentSessionService.onSessionUpdated(({ sessionId }) => this.hub.publishSession(sessionId)))
    powerMonitor.on('resume', this.refreshAdvertisement)
    this.registerDisposable(() => powerMonitor.removeListener('resume', this.refreshAdvertisement))
    this.registerDisposable(() => {
      this.updateDirectEndpoint(undefined)
      this.pairing.clear()
      this.tokens.clear()
      this.hub.dispose()
      for (const [socket, entry] of this.connections) {
        if (this.release(socket, entry)) socket.close(1001, 'Service stopping')
      }
      this.advertisementRefresh = this.sweepTimer = undefined
    })
  }

  protected onStop(): void {
    this.closeIngress()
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
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Identity loading can reject with any value; a failed current discovery attempt publishes unavailable status.
      .catch((error: unknown) => {
        if (revision !== this.endpointRevision) return
        application.get('CacheService').setShared('feature.remote_access.discovery_status', 'unavailable')
        logger.warn('Remote identity unavailable for discovery', error instanceof Error ? error : { error })
      })
  }

  async getConnectionEndpoints() {
    const desktopIdentity = deviceIdentityId(await this.getIdentity())
    const { endpoints } = await application.get('ApiGatewayService').getRemoteEndpoint()

    return { desktopIdentity, endpoints }
  }

  async createInvitation() {
    const identity = await this.getIdentity()

    if (this.endpoint && !this.endpoint.identity) {
      this.endpoint.identity = deviceIdentityId(identity)
      this.advertisement.update(this.endpoint.identity, this.endpoint.port, this.endpoint.ipv6)
    }

    return { ...this.pairing.create(), desktopIdentity: deviceIdentityId(identity), protocolVersions: [1] }
  }

  pendingClaims() {
    return this.pairing.pending()
  }
  decidePairing(claimId: string, capabilities: RemoteCapability[] | null): void {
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

    const sameAddress = [...this.connections.values()].filter((value) => value.address === address).length

    if (this.connections.size >= 32 || sameAddress >= 4) {
      socket.close(1013, 'Too many remote connections')

      return
    }

    socket.binaryType = 'arraybuffer'

    const entry = {
      address,
      openedAt: Date.now(),
      lastReceivedAt: performance.now(),
      onMessage: () => {
        // Every frame proves the encrypted peer is alive, even while decoding or sending blocks.
        entry.lastReceivedAt = performance.now()
      },
      abort: new AbortController(),
      remote: undefined as RemoteConnection | undefined
    }

    this.connections.set(socket, entry)
    this.ensureSweep()
    socket.addEventListener('message', entry.onMessage)
    socket.addEventListener('close', () => this.release(socket, entry))
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Identity and secure-channel setup can reject with arbitrary values; normalize logging before closing the socket.
    void this.run(socket, entry).catch((error: unknown) => {
      if (entry.abort.signal.aborted && error === entry.abort.signal.reason) return
      logger.warn('Remote session ended with an error', {
        address,
        error:
          error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown remote session failure'
      })
      if (this.release(socket, entry)) socket.close(1011, 'Remote session failed')
    })
  }

  /** The LAN listener is going away: pending invitations and live sessions go with it. */
  closeIngress(): void {
    this.updateDirectEndpoint(undefined)
    this.pairing.clear()
    for (const [socket, entry] of this.connections) {
      if (this.release(socket, entry)) socket.close(1001, 'Gateway stopping')
    }
  }

  private release(socket: RemoteSocket, entry: ConnectionEntry): boolean {
    if (this.connections.get(socket) !== entry) return false
    this.connections.delete(socket)
    socket.removeEventListener('message', entry.onMessage)
    entry.abort.abort()
    entry.remote?.dispose()
    return true
  }

  private ensureSweep(): void {
    this.sweepTimer ??= this.registerInterval(() => this.sweep(), 1000)
  }

  private sweep(): void {
    this.tokens.sweep()
    this.hub.sweep()

    for (const [socket, entry] of this.connections) {
      try {
        entry.remote?.sweep()
        if (entry.remote?.isAuthenticated()) {
          const silence = performance.now() - entry.lastReceivedAt
          if (silence >= remoteLimits.idleMs && this.release(socket, entry)) {
            logger.warn('Remote peer idle timeout', { address: entry.address, silenceMs: silence })
            socket.close(4000, 'Remote peer idle timeout')
          }
        } else if (Date.now() - entry.openedAt > remoteLimits.invitationMs) {
          throw new Error('Pairing timeout')
        }
      } catch {
        if (this.release(socket, entry)) socket.close(1008, 'Remote session expired')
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

  private getIdentity(): Promise<Uint8Array> {
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Key-store and identity-file operations can reject with any value; clear the memoized attempt and preserve its rejection.
    this.identity ??= loadDesktopIdentity().catch((error: unknown) => {
      this.identity = undefined
      throw error
    })

    return this.identity
  }

  private async run(socket: RemoteSocket, entry: ConnectionEntry): Promise<void> {
    const stream = new RemoteSocketStream(socket, transportLog.forComponent('remote'), 'inbound')

    const channel = await acceptSecureChannel(stream, {
      identity: await this.getIdentity(),
      logger: transportLog,
      protocolVersions: [1],
      signal: AbortSignal.any([entry.abort.signal, AbortSignal.timeout(10_000)])
    })
    if (entry.abort.signal.aborted) return
    const write = channel.write.bind(channel)
    channel.write = (value, signal) => (entry.abort.signal.aborted ? Promise.resolve() : write(value, signal))
    const remote = new RemoteConnection(
      channel,
      this.pairing,
      this.tokens,
      () => application.get('IpcApiService').broadcast('api_gateway.remote.pairing_changed', undefined),
      this.hub,
      () => this.getConnectionEndpoints()
    )

    entry.remote = remote
    let windowStart = Date.now()
    let count = 0
    let uploadCount = 0

    while (!entry.abort.signal.aborted) {
      const input = await channel.read(entry.abort.signal)
      if (entry.abort.signal.aborted) return
      if (isUploadChunk(input)) {
        void remote.receiveUpload(input).catch(() => {
          if (this.release(socket, entry)) socket.close(1011, 'Remote upload failed')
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
            if (this.release(socket, entry)) socket.close(1011, 'Remote request failed')
          })
        continue
      }

      void remote.rpc
        .receive(input, undefined)
        .then(async (response) => {
          if (entry.abort.signal.aborted) return
          if (response !== null) await remote.send(response)
        })
        .catch(() => {
          if (this.release(socket, entry)) socket.close(1011, 'Remote request failed')
        })
    }
  }
}

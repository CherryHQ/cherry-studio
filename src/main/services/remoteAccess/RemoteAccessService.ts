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
import { listenForP2p } from './p2pConnection'
import { RemoteAdvertisement } from './RemoteAdvertisement'
import { RemoteConnection } from './RemoteConnection'
import { RemotePairing } from './RemotePairing'
import { RemoteTokens } from './RemoteTokens'

type MessageStream = Parameters<typeof acceptSecureChannel>[0]

interface ConnectionActivity {
  addEventListener(type: 'message', listener: () => void): void
  addEventListener(type: 'close', listener: () => void): void
  removeEventListener(type: 'message', listener: () => void): void
  removeEventListener(type: 'close', listener: () => void): void
}

type ConnectionEntry = {
  address: string
  openedAt: number
  lastReceivedAt: number
  stopTracking: () => void
  close: (code: number, reason: string) => void
  peerIdentity?: string
  abort: AbortController
  remote?: RemoteConnection
}

const logger = loggerService.withContext('RemoteAccessService')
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
  private readonly connections = new Map<MessageStream, ConnectionEntry>()
  private p2pListener?: AbortController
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
      for (const [stream, entry] of this.connections) {
        if (this.release(stream, entry)) entry.close(1001, 'Service stopping')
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
      this.p2pListener?.abort()
      this.p2pListener = undefined
      this.advertisementRefresh?.dispose()
      this.advertisementRefresh = undefined
      this.stopSweepWhenIdle()
      application.get('CacheService').setShared('feature.remote_access.discovery_status', 'inactive')
      return
    }
    this.advertisementRefresh ??= this.registerInterval(this.refreshAdvertisement, 5000)
    this.ensureSweep()
    const p2pUrl = process.env.CHERRY_P2P_SIGNAL_URL
    if (p2pUrl && !this.p2pListener) {
      const listener = new AbortController()
      this.p2pListener = listener
      void this.getIdentity()
        .then((identity) =>
          listenForP2p(p2pUrl, identity, transportLog, listener.signal, (stream, phone, deviceId) => {
            if (listener.signal.aborted) return stream.abort(new Error('Remote access is disabled'))
            this.acceptStream(stream, 'p2p:' + deviceId, (_, reason) => stream.abort(new Error(reason)), stream, phone)
          })
        )
        .catch((error: unknown) => {
          if (!listener.signal.aborted) logger.warn('Could not start P2P signaling', error as Error)
        })
    }
    application.get('CacheService').setShared('feature.remote_access.discovery_status', 'starting')
    const advertised = endpoint
    void this.getIdentity()
      .then((identity) => {
        if (revision !== this.endpointRevision) return
        this.endpoint = { ...advertised, identity: deviceIdentityId(identity) }
        this.advertisement.update(this.endpoint.identity!, advertised.port, advertised.ipv6)
      })
      .catch((error: unknown) => {
        if (revision !== this.endpointRevision) return
        application.get('CacheService').setShared('feature.remote_access.discovery_status', 'unavailable')
        logger.warn('Remote identity unavailable for discovery', error as Error)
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
    const stream = new RemoteSocketStream(socket, transportLog.forComponent('remote'), 'inbound')
    this.acceptStream(stream, address, (code, reason) => socket.close(code, reason), socket)
  }

  private acceptStream(
    stream: MessageStream,
    address: string,
    close: ConnectionEntry['close'],
    activity: ConnectionActivity,
    peerIdentity?: string
  ): void {
    const sameAddress = [...this.connections.values()].filter((value) => value.address === address).length
    if (this.connections.size >= 32 || sameAddress >= 4) {
      close(1013, 'Too many remote connections')
      return
    }
    const onMessage = () => {
      entry.lastReceivedAt = performance.now()
    }
    const onClose = () => {
      this.release(stream, entry)
    }
    const entry: ConnectionEntry = {
      address,
      openedAt: Date.now(),
      lastReceivedAt: performance.now(),
      stopTracking: () => {
        activity.removeEventListener('message', onMessage)
        activity.removeEventListener('close', onClose)
      },
      abort: new AbortController(),
      close,
      peerIdentity
    }
    this.connections.set(stream, entry)
    this.ensureSweep()
    activity.addEventListener('message', onMessage)
    activity.addEventListener('close', onClose)
    void this.run(stream, entry).catch((error: unknown) => {
      if (entry.abort.signal.aborted && error === entry.abort.signal.reason) return
      logger.warn('Remote session ended with an error', {
        address: peerIdentity ? 'p2p' : address,
        error: (error as Error).message
      })
      if (this.release(stream, entry)) close(1011, 'Remote session failed')
    })
  }

  /** The LAN listener is going away: pending invitations and live sessions go with it. */
  closeIngress(): void {
    this.updateDirectEndpoint(undefined)
    this.pairing.clear()
    for (const [stream, entry] of this.connections) {
      if (this.release(stream, entry)) entry.close(1001, 'Gateway stopping')
    }
  }

  private release(stream: MessageStream, entry: ConnectionEntry): boolean {
    if (this.connections.get(stream) !== entry) return false
    this.connections.delete(stream)
    entry.stopTracking()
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
    for (const [stream, entry] of this.connections) {
      try {
        entry.remote?.sweep()
        if (entry.remote?.isAuthenticated()) {
          const silence = performance.now() - entry.lastReceivedAt
          if (silence >= remoteLimits.idleMs && this.release(stream, entry)) {
            logger.warn('Remote peer idle timeout', { address: entry.address, silenceMs: silence })
            entry.close(4000, 'Remote peer idle timeout')
          }
        } else if (Date.now() - entry.openedAt > remoteLimits.invitationMs) {
          throw new Error('Pairing timeout')
        }
      } catch {
        if (this.release(stream, entry)) entry.close(1008, 'Remote session expired')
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
    this.identity ??= loadDesktopIdentity().catch((error: unknown) => {
      this.identity = undefined
      throw error
    })
    return this.identity
  }

  private async run(stream: MessageStream, entry: ConnectionEntry): Promise<void> {
    const channel = await acceptSecureChannel(stream, {
      identity: await this.getIdentity(),
      logger: transportLog,
      protocolVersions: [1],
      signal: AbortSignal.any([entry.abort.signal, AbortSignal.timeout(10_000)])
    })
    if (entry.abort.signal.aborted) return
    if (entry.peerIdentity && channel.remoteIdentity !== entry.peerIdentity)
      throw new Error('Unexpected P2P peer identity')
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
          if (this.release(stream, entry)) entry.close(1011, 'Remote upload failed')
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
            if (this.release(stream, entry)) entry.close(1011, 'Remote request failed')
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
          if (this.release(stream, entry)) entry.close(1011, 'Remote request failed')
        })
    }
  }
}

import { createHmac, randomBytes } from 'node:crypto'
import { hostname, networkInterfaces } from 'node:os'

import type { ProviderHeaders } from '@earendil-works/pi-ai'
import { E_CANCELED, Mutex } from 'async-mutex'
import { retry } from 'es-toolkit'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { advertisedEndpointSchema } from '@cherrystudio/remote-protocol'
import { loggerService } from '@logger'
import { InternalMcpGatewayRegistry } from '@main/ai/mcp/gateway/InternalMcpGatewayRegistry'
import type { IssueSessionMcpGatewayInput, SessionMcpGatewayLease } from '@main/ai/mcp/gateway/types'
import type { RoutingAttempt } from '@main/ai/routing'
import type { RecoverableModelTransportFailure } from '@main/ai/runtime/aiSdk'
import type { InProcessUsageContext } from '@main/ai/types'
import { createLatestReconciler, type LatestReconciler } from '@main/core/concurrency/latestReconciler'
import { type Activatable, BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { ServiceTierSelection } from '@shared/data/types/model'
import type { RetryPartData } from '@shared/data/types/uiParts'
import type { OutputFor } from '@shared/ipc/types'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import type { ApiGatewayConfig, ApiGatewayStopOutcome } from '@shared/types/apiGateway'
import { gatewayClientOrigin, INTERNAL_CREDENTIAL_PREFIX } from '@shared/utils/apiGateway'

import { isGatewayBindPermissionError, mapGatewayBindError } from './bindError'
import { isValidToken } from './middleware/auth'
import { createGatewayObjectTransports } from './objectStream'
import { getInterfaceMetadata, getRemoteAddressOptions } from './remoteAddresses'
import type { ApiGateway } from './server'

const logger = loggerService.withContext('ApiGatewayService')
const AGENT_SESSION_ID_HEADER = 'x-cherry-agent-session-id'
const AGENT_USAGE_CAPTURE_HEADER = 'x-cherry-agent-usage-capture'
const INTERNAL_GATEWAY_HOST = '127.0.0.1'
const REQUEST_UNIT_BYTES = 1024 * 1024
const INTERNAL_REQUEST_BUDGET = 32

/** What a scoped internal credential may call: either a model proxy path or one Session MCP gateway lease. */
export type InternalCredentialScope =
  | {
      readonly kind?: 'model'
      readonly paths: readonly string[]
      readonly model: string
      readonly agentSessionId?: string
    }
  | {
      readonly kind: 'mcp-session'
      readonly leaseId: string
      readonly path: `/v1/internal/mcp/${string}`
      readonly agentSessionId: string
      readonly agentId: string
    }

function presentedToken(headers: Headers): string | undefined {
  return (
    headers.get('x-api-key')?.trim() ||
    headers
      .get('authorization')
      ?.match(/^Bearer\s+(.+)$/i)?.[1]
      ?.trim() ||
    headers.get('x-goog-api-key')?.trim()
  )
}

@Injectable('ApiGatewayService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['RemoteAccessService', 'VaultService'])
export class ApiGatewayService extends BaseService implements Activatable {
  private apiGateway: ApiGateway | null = null
  private readonly lanMutex = new Mutex()
  private availableInternalRequestUnits = INTERNAL_REQUEST_BUDGET
  private readonly pendingInternalRequests = new Set<{
    units: number
    grant: (release: () => void) => void
    cancel: (reason: unknown) => void
  }>()
  /** Never persisted or shown to the user; unrestricted on the internal listener. */
  private readonly internalApiKey = `${INTERNAL_CREDENTIAL_PREFIX}${uuidv4()}`
  private readonly agentCredentialSecret = randomBytes(32)
  /** Live scoped credentials; each authorizes only its own scope until disposed. */
  private readonly scopedCredentials = new Map<string, InternalCredentialScope>()
  /** Single-entry Session MCP gateways served exclusively on the internal loopback listener. */
  private readonly internalMcpGateway = new InternalMcpGatewayRegistry(this)
  private readonly usageCaptures = new Map<string, InProcessUsageContext>()
  /** Loopback listener for internal consumers, started on first use and independent of `enabled`. */
  private internalGateway: Promise<ApiGateway> | null = null
  private internalOrigin: string | undefined
  /** Latest persistent desired state. Its only source is the `enabled` preference. */
  private desiredEnabled = false
  /**
   * Converges the gateway's running state to `desiredEnabled`.
   * The reconciler is the SOLE caller of activate/deactivate (start/stop/restart route through it
   * too), so transitions are never concurrent and the lifecycle's
   * `_activating` short-circuit can't race two owners and leave the running state diverged from the
   * target. It is level-triggered against the ACTUAL `isActivated` state, latest-wins (an opposing
   * toggle landing mid-transition is honoured on the next pass), and a transition that throws for a
   * still-current target is recorded — see {@link LatestReconciler.getLastError} — and not retried,
   * so a persistent failure (e.g. port in use) can't spin the loop.
   */
  private readonly reconciler: LatestReconciler = createLatestReconciler({
    name: 'apiGateway',
    getSnapshot: () => ({
      desired: this.desiredEnabled,
      actual: this.isActivated,
      host: this.listeningHost(),
      actualHost: this.apiGateway?.getHost()
    }),
    isSettled: ({ desired, actual, host, actualHost }) => desired === actual && (!desired || host === actualHost),
    apply: async ({ desired, actual }) => {
      if (!desired) await this.deactivate()
      else if (!actual) await this.activate()
      else if (!this.isRunning()) {
        await this.deactivate()
        await this.activate()
      } else {
        await this.lanMutex.runExclusive(async () => {
          const host = this.listeningHost()
          if (host === '127.0.0.1') application.get('RemoteAccessService').closeIngress()
          try {
            await this.apiGateway!.rebind(host)
          } finally {
            this.publishRunningState(this.isRunning())
          }
        })
      }
    }
  })

  protected async onInit(): Promise<void> {
    this.internalMcpGateway.reopen()
    // The reconciler holds no OS resources (only closures + flags), so it is not disposed on stop:
    // it is a construct-once field that is NOT recreated on restart (`start()` re-runs `onInit`), and
    // disposing it would permanently no-op `request()` after a stop→restart. After stop, the pref
    // subscription and IPC handlers below are cleaned up, so nothing calls `request()` anyway.
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('feature.api_gateway.enabled', (enabled) => {
        this.desiredEnabled = enabled && application.getExisting('VaultService')?.canAccessSecrets !== false
        this.reconciler.request()
      })
    )
  }

  protected async onReady(): Promise<void> {
    this.desiredEnabled =
      application.getExisting('VaultService')?.canAccessSecrets !== false && this.getCurrentConfig().enabled
    this.reconciler.request()
    await this.reconciler.flush()
  }

  async onActivate(): Promise<void> {
    try {
      await this.ensureValidApiKey()
      const { ApiGateway } = await import('./server')
      const { port } = this.getCurrentConfig()
      const endpoint = { host: this.listeningHost(), port }
      this.apiGateway = new ApiGateway(endpoint)
      await this.apiGateway.start().catch((error: unknown) => {
        const mapped = mapGatewayBindError(error, endpoint, 'public')
        if (mapped !== error) logger.error('Public API gateway listen failed', error as Error)
        throw mapped
      })
      this.publishRunningState(true)
      logger.info('API Gateway activated')
    } catch (error) {
      // Activatable failure contract: clean up partial state before throwing
      if (this.apiGateway) {
        await this.apiGateway.stop().catch(() => {})
        this.apiGateway = null
      }
      this.publishRunningState(false)
      throw error
    }
  }

  async onDeactivate(): Promise<void> {
    await this.lanMutex.runExclusive(() => {
      application.get('RemoteAccessService').closeIngress()
    })
    if (this.apiGateway) {
      await this.apiGateway.stop()
      this.apiGateway = null
    }
    this.publishRunningState(false)
    logger.info('API Gateway deactivated')
  }

  protected async onStop(): Promise<void> {
    for (const request of this.pendingInternalRequests) request.cancel(E_CANCELED)
    this.pendingInternalRequests.clear()
    await this.internalMcpGateway.closeAll().catch((error) => {
      logger.warn('Failed to close internal MCP gateways during shutdown', { error })
    })
    const internalGateway = this.internalGateway
    this.internalGateway = null
    this.internalOrigin = undefined
    await internalGateway?.then((gateway) => gateway.stop()).catch(() => undefined)
    this.usageCaptures.clear()
  }

  /**
   * Publish the running state to the shared cache (Main is authoritative). The
   * renderer reads it reactively via `useSharedCache('feature.api_gateway.running')`.
   * This replaces the previous IPC ready-broadcast + EventEmitter listener.
   *
   * "Running" tracks whether the server is ACTUALLY listening (`isRunning()`), because renderer
   * consumers gate real actions on it (the settings page disables port / API-key editing while running).
   */
  private publishRunningState(running: boolean): void {
    const config = this.getCurrentConfig()
    const host = running ? this.apiGateway?.getHost() : undefined
    const endpoint =
      host && this.apiGateway ? { hosts: this.apiGateway.getHosts(), port: this.apiGateway.getPort() } : null
    const remoteReady = !!endpoint && config.enabled && config.host === '0.0.0.0' && host === '0.0.0.0'
    application
      .get('RemoteAccessService')
      .updateDirectEndpoint(remoteReady ? { port: endpoint.port, ipv6: endpoint.hosts.includes('::') } : undefined)
    try {
      const cache = application.get('CacheService')
      cache.setShared('feature.api_gateway.endpoint', host && endpoint ? { host, port: endpoint.port } : null)
      cache.setShared('feature.api_gateway.running', running)
      cache.setShared('feature.api_gateway.lan_running', remoteReady)
    } catch (error) {
      logger.warn('Failed to publish API gateway running state', error as Error)
    }
  }

  private listeningHost(): string {
    const config = this.getCurrentConfig()
    return config.enabled && (config.host === '0.0.0.0' || this.isLanHttpEnabled()) ? '0.0.0.0' : '127.0.0.1'
  }

  private isLanHttpEnabled(): boolean {
    return application.get('PreferenceService').get('feature.api_gateway.lan_http_enabled') === true
  }

  /**
   * Converge the runtime on `enabled` through the reconciler — never transition directly, so this
   * can't race an opposing toggle; `flush()` waits for the loop to go quiescent.
   */
  private async converge(enabled: boolean): Promise<void> {
    this.desiredEnabled = enabled
    this.reconciler.request()
    await this.reconciler.flush()
  }

  /**
   * Persist the intent BEFORE converging, in the same authoritative call. A runtime transition
   * whose persisted intent never landed is exactly the divergence #18521 was about — a stop that
   * left `enabled: true` behind reopens the port on the next launch. The preference write throws
   * on failure, so the caller learns the intent did not stick.
   */
  private async applyIntent(enabled: boolean): Promise<void> {
    const preferenceService = application.get('PreferenceService')
    if (!enabled && this.getCurrentConfig().host === '0.0.0.0') {
      await preferenceService.setMultiple({
        'feature.api_gateway.host': '127.0.0.1',
        'feature.api_gateway.enabled': false
      })
    } else {
      await preferenceService.set('feature.api_gateway.enabled', enabled)
    }
    if (!enabled) await this.lanMutex.runExclusive(() => this.closeRemoteAccess())
    // `subscribeChange` fires only on an actual change, so drive the reconciler here as well.
    await this.converge(enabled)
  }

  async start(): Promise<void> {
    await this.applyIntent(true)
    if (!this.isActivated || !this.isRunning()) {
      const error = this.failureError('Failed to start Unified Gateway')
      logger.error('Failed to start API Gateway:', error)
      throw error
    }
    logger.info('API Gateway started successfully')
  }

  async stop(): Promise<ApiGatewayStopOutcome> {
    await this.applyIntent(false)
    if (this.isActivated) {
      const error = this.failureError('Failed to stop Unified Gateway')
      logger.error('Failed to stop API Gateway:', error)
      throw error
    }
    logger.info('API Gateway stopped successfully')
    return 'stopped'
  }

  async restart(): Promise<void> {
    // Re-create the server (e.g. to apply a new host/port) as a stop→start through the same single
    // reconciler. A re-bind is not an intent change, so the persisted preference is left alone.
    await this.converge(false)
    // Re-read the intent before re-activating: another window may have persisted a stop while this
    // restart was queued behind it, and a re-bind must never resurrect a gateway the user disabled.
    if (!this.getCurrentConfig().enabled) {
      const error = new Error('Unified Gateway was disabled while restarting')
      logger.warn('Aborting API Gateway restart: the gateway was disabled meanwhile')
      throw error
    }
    await this.converge(true)
    if (!this.isActivated || !this.isRunning()) {
      const error = this.failureError('Failed to restart Unified Gateway')
      logger.error('Failed to restart API Gateway:', error)
      throw error
    }
    logger.info('API Gateway restarted successfully')
  }

  /** Surface the reconciler's most recent transition error to an IPC caller, or a generic fallback. */
  private failureError(fallback: string): Error {
    const lastError = this.reconciler.getLastError()
    return lastError instanceof Error ? lastError : new Error(fallback)
  }

  isRunning(): boolean {
    return this.apiGateway?.isRunning() ?? false
  }

  async setLanEnabled(enabled: boolean): Promise<void> {
    await this.lanMutex.runExclusive(async () => {
      const preferences = application.get('PreferenceService')
      if (!enabled) {
        await preferences.set('feature.api_gateway.host', '127.0.0.1')
        await this.closeRemoteAccess()
        return
      }
      if (!this.getCurrentConfig().enabled || !this.isRunning()) {
        throw new Error('Start the Unified Gateway in its settings before enabling LAN access')
      }
      await preferences.set('feature.api_gateway.host', '0.0.0.0')
      if (!this.getCurrentConfig().enabled || !this.isRunning()) {
        await preferences.set('feature.api_gateway.host', '127.0.0.1')
        await this.closeRemoteAccess()
        throw new Error('Unified Gateway was stopped')
      }
    })
    this.reconciler.request()
    await this.reconciler.flush()
    const target = this.listeningHost()
    if (
      (enabled && !this.getCurrentConfig().enabled) ||
      (this.isActivated ? this.apiGateway?.getHost() !== target : enabled)
    ) {
      const error = this.failureError('Failed to change network access')
      if (enabled) {
        await this.lanMutex.runExclusive(async () => {
          await application.get('PreferenceService').set('feature.api_gateway.host', '127.0.0.1')
          await this.closeRemoteAccess()
        })
        this.reconciler.request()
        await this.reconciler.flush()
      }
      throw error
    }
    this.publishRunningState(this.isRunning())
  }

  async setLanHttpEnabled(enabled: boolean): Promise<void> {
    const preferences = application.get('PreferenceService')
    await this.lanMutex.runExclusive(async () => {
      if (enabled) {
        if (!this.getCurrentConfig().enabled || !this.isRunning()) {
          throw new Error('Unified Gateway is not running')
        }
        await this.ensureValidApiKey()
        if (!this.getCurrentConfig().enabled) throw new Error('Unified Gateway was stopped')
      }
      await preferences.set('feature.api_gateway.lan_http_enabled', enabled)
    })
    this.reconciler.request()
    await this.reconciler.flush()
    if (this.isLanHttpEnabled() !== enabled) return
    if (this.getCurrentConfig().enabled && (!this.isRunning() || this.apiGateway?.getHost() !== this.listeningHost())) {
      const error = this.failureError('Failed to change network access')
      if (enabled) {
        await this.lanMutex.runExclusive(async () => {
          await preferences.set('feature.api_gateway.lan_http_enabled', false)
        })
        this.reconciler.request()
        await this.reconciler.flush()
      }
      throw error
    }
  }

  async getLanHttpAddresses(): Promise<string[]> {
    const metadata = await getInterfaceMetadata()
    if (!this.isLanHttpEnabled() || !this.apiGateway?.isRunning() || this.apiGateway.getHost() !== '0.0.0.0') return []
    const port = this.apiGateway.getPort()
    return getRemoteAddressOptions(networkInterfaces(), metadata, this.apiGateway.getHosts().includes('::')).map(
      ({ address }) => gatewayClientOrigin(address, port)
    )
  }

  private async closeRemoteAccess(): Promise<void> {
    application.get('RemoteAccessService').closeIngress()
    this.publishRunningState(this.isRunning())
  }

  async createRemoteInvitation(): Promise<OutputFor<'api_gateway.remote.create_invitation'>> {
    const remote = application.get('RemoteAccessService')
    const relay = remote.getRelayEndpoint()
    const directReady =
      this.isRunning() &&
      this.getCurrentConfig().enabled &&
      this.getCurrentConfig().host === '0.0.0.0' &&
      this.apiGateway?.getHost() === '0.0.0.0'
    const endpoint = directReady
      ? await this.getRemoteEndpoint()
      : {
          advertisedEndpoint: null,
          endpoints: [],
          addresses: [],
          addressOptions: [],
          port: this.getCurrentConfig().port,
          hostname: hostname()
        }
    if (endpoint.endpoints.length === 0 && !relay) throw new Error('Device connections are disabled')
    const invitation = await remote.createInvitation()
    return { ...endpoint, ...invitation, relay }
  }

  async getRemoteEndpoint() {
    const metadata = await getInterfaceMetadata()
    const configured = application.get('PreferenceService').get('feature.remote_access.advertised_endpoint')
    if (!this.isRunning()) throw new Error('Unified Gateway is not running')
    if (
      !this.getCurrentConfig().enabled ||
      this.getCurrentConfig().host !== '0.0.0.0' ||
      this.apiGateway?.getHost() !== '0.0.0.0'
    ) {
      throw new Error('Device connections are disabled')
    }

    const ipv6 = this.apiGateway.getHosts().includes('::')
    const addressOptions = getRemoteAddressOptions(networkInterfaces(), metadata, ipv6)

    const advertisedEndpoint =
      configured == null
        ? null
        : advertisedEndpointSchema.parse({
            host: configured.host,
            port: configured.port,
            security: configured.security
          })
    const port = this.apiGateway.getPort()
    return {
      advertisedEndpoint,
      endpoints: advertisedEndpoint
        ? [advertisedEndpoint]
        : addressOptions.slice(0, 32).map(({ address: host }) => ({ host, port, security: 'ws' as const })),
      hostname: hostname(),
      port: this.apiGateway.getPort(),
      addresses: addressOptions.slice(0, 32).map(({ address }) => address),
      addressOptions
    }
  }

  /**
   * Base URL and credential for Cherry-launched consumers. Served by a dedicated loopback
   * listener so internal traffic never depends on, or turns on, the user-facing gateway.
   */
  async ensureInternalGateway(sessionId?: string): Promise<{ baseUrl: string; apiKey: string }> {
    return {
      baseUrl: await this.ensureInternalListener(),
      apiKey: sessionId === undefined ? this.internalApiKey : this.agentApiKey(sessionId)
    }
  }

  private agentApiKey(sessionId: string): string {
    return `cs-agent-${createHmac('sha256', this.agentCredentialSecret).update(sessionId).digest('base64url')}`
  }

  /** Issue a single-entry Session MCP Gateway lease on the internal loopback listener (or `undefined` when empty). */
  async issueSessionMcpGateway(input: IssueSessionMcpGatewayInput): Promise<SessionMcpGatewayLease | undefined> {
    return this.internalMcpGateway.issueLease(input)
  }

  /** A credential for one consumer run that authorizes only `scope`, revoked by `dispose`. */
  async createScopedCredential(
    scope: InternalCredentialScope
  ): Promise<{ baseUrl: string; apiKey: string; setModel: (model: string) => boolean; dispose: () => void }> {
    const baseUrl = await this.ensureInternalListener()
    const apiKey = `${INTERNAL_CREDENTIAL_PREFIX}${uuidv4()}`
    this.scopedCredentials.set(apiKey, scope)
    return {
      baseUrl,
      apiKey,
      setModel: (model) => {
        const current = this.scopedCredentials.get(apiKey)
        if (!current || current.kind === 'mcp-session') return false
        this.scopedCredentials.set(apiKey, { ...current, model })
        return true
      },
      dispose: () => this.scopedCredentials.delete(apiKey)
    }
  }

  private async ensureInternalListener(): Promise<string> {
    this.internalGateway ??= this.startInternalGateway().catch((error: unknown) => {
      this.internalGateway = null
      throw error
    })
    await this.internalGateway
    return this.internalOrigin!
  }

  /** The internal listener's origin once started; read-only, for connection signatures. */
  getInternalGatewayOrigin(): string | undefined {
    return this.internalOrigin
  }

  private async startInternalGateway(): Promise<ApiGateway> {
    const { ApiGateway } = await import('./server')
    const endpoint = { host: INTERNAL_GATEWAY_HOST, port: 0 }
    /**
     * @quirk internal-gateway-eacces-bind: ephemeral loopback listen can fail EACCES on Windows
     * @why OS port exclusions can refuse an OS-assigned port while another ephemeral bind succeeds
     * @revisit Node/OS ephemeral port allocation stops handing out excluded loopback ports
     */
    const gateway = await retry(
      async () => {
        const candidate = new ApiGateway(endpoint, 'internal', this.internalMcpGateway)
        await candidate.start()
        return candidate
      },
      { retries: 2, shouldRetry: isGatewayBindPermissionError }
    ).catch((error: unknown) => {
      const mapped = mapGatewayBindError(error, endpoint, 'internal')
      if (mapped !== error) logger.error('Internal API gateway listen failed', error as Error)
      throw mapped
    })
    this.internalOrigin = gatewayClientOrigin(INTERNAL_GATEWAY_HOST, gateway.getPort())
    logger.info('Internal API gateway started', { origin: this.internalOrigin })
    return gateway
  }

  /** Whether the request presents an internal credential; external callers never hold one. */
  isInternalRequest(headers: Headers): boolean {
    const token = presentedToken(headers)
    return (
      !!token &&
      (isValidToken(token, this.internalApiKey) ||
        this.scopedCredentials.has(token) ||
        !!this.getAgentSessionId(headers))
    )
  }

  /** Limit overlapping internal HTTP payloads before image preparation and SDK encoding. */
  async acquireInternalRequestBudget(headers: Headers, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    const length = Number(headers.get('content-length'))
    const units =
      Number.isSafeInteger(length) && length > 0
        ? Math.min(INTERNAL_REQUEST_BUDGET, Math.ceil(length / REQUEST_UNIT_BYTES))
        : INTERNAL_REQUEST_BUDGET
    const release = await new Promise<() => void>((resolve, reject) => {
      const request = {
        units,
        grant: (release: () => void) => {
          signal.removeEventListener('abort', abort)
          resolve(release)
        },
        cancel: (reason: unknown) => {
          signal.removeEventListener('abort', abort)
          reject(reason)
        }
      }
      const abort = () => {
        this.pendingInternalRequests.delete(request)
        request.cancel(signal.reason)
        this.grantInternalRequestBudget()
      }
      signal.addEventListener('abort', abort, { once: true })
      this.pendingInternalRequests.add(request)
      this.grantInternalRequestBudget()
    })
    if (signal.aborted) {
      release()
      signal.throwIfAborted()
    }
    return release
  }

  private grantInternalRequestBudget(): void {
    for (const request of this.pendingInternalRequests) {
      if (request.units > this.availableInternalRequestUnits) break
      this.pendingInternalRequests.delete(request)
      this.availableInternalRequestUnits -= request.units
      let released = false
      request.grant(() => {
        if (released) return
        released = true
        this.availableInternalRequestUnits += request.units
        this.grantInternalRequestBudget()
      })
    }
  }

  /** The scope of a live scoped credential; undefined for every other request. */
  getCredentialScope(headers: Headers): InternalCredentialScope | undefined {
    const token = presentedToken(headers)
    return token ? this.scopedCredentials.get(token) : undefined
  }

  getCurrentConfig(): Omit<ApiGatewayConfig, 'apiKey'> {
    const config = application.get('PreferenceService').getMultiple({
      enabled: 'feature.api_gateway.enabled',
      host: 'feature.api_gateway.host',
      port: 'feature.api_gateway.port'
    })

    return config
  }

  async ensureValidApiKey(): Promise<string> {
    const vault = application.getExisting('VaultService')
    vault?.assertWritable()
    const preferenceService = application.get('PreferenceService')
    let apiKey = preferenceService.get('feature.api_gateway.api_key')
    if (typeof apiKey !== 'string' || apiKey.trim() === '') {
      apiKey = `cs-sk-${uuidv4()}`
      await preferenceService.set('feature.api_gateway.api_key', apiKey)
      logger.info('Generated new API key')
    }
    return apiKey
  }

  /** Headers an internal Agent consumer sends so gateway hops are attributed to its session. */
  getAgentSessionUsageHeaders(sessionId: string): Record<string, string> {
    return { [AGENT_SESSION_ID_HEADER]: sessionId }
  }

  createAgentObjectTransports(input: {
    agentContextId?: string
    cacheSessionId?: string
    sessionId: string
    replayRouteId?: string
    omitGeminiSignaturesFor?: ReadonlySet<number>
    headers?: ProviderHeaders
    reasoningEffort?: ReasoningEffortOption
    serviceTier?: ServiceTierSelection
    fastMode?: boolean
    traceContext?: InProcessUsageContext['traceContext']
    onRetryEvent?: (event: RetryPartData) => void
    onModelTransportFailure?: (failure: RecoverableModelTransportFailure) => void
    routingAttempt?: RoutingAttempt
  }) {
    const headers = new Headers()
    for (const [name, value] of Object.entries(input.headers ?? {})) {
      if (value !== null) headers.set(name, value)
    }
    const sessionId = headers.get(AGENT_SESSION_ID_HEADER)?.trim() || input.sessionId
    const key = headers.get(AGENT_USAGE_CAPTURE_HEADER)
    const captured = key ? this.usageCaptures.get(key) : undefined
    return createGatewayObjectTransports({
      requestHeaders: headers,
      agentContext: {
        agentSessionId: sessionId,
        agentContextId: input.agentContextId,
        cacheSessionId: input.cacheSessionId,
        replayRouteId: input.replayRouteId,
        omitGeminiSignaturesFor: input.omitGeminiSignaturesFor,
        onRetryEvent: input.onRetryEvent,
        onModelTransportFailure: input.onModelTransportFailure,
        routingAttempt: input.routingAttempt,
        reasoningEffort: input.reasoningEffort ?? 'default',
        serviceTier: input.serviceTier,
        fastMode: input.fastMode === true,
        resolveUsage: (responseId) => {
          const usage = key
            ? captured?.agentSessionId === sessionId
              ? captured
              : undefined
            : application.get('AgentSessionRuntimeService').getActiveUsageContext(sessionId, responseId)
          const traceContext = key ? (captured?.traceContext ?? input.traceContext) : input.traceContext
          return usage && traceContext ? { ...usage, traceContext } : usage
        }
      }
    })
  }

  captureAgentSessionUsage(
    sessionId: string,
    ownerSessionId = sessionId,
    traceContext?: InProcessUsageContext['traceContext']
  ): { headers: Record<string, string>; release(): void } {
    const current = application.get('AgentSessionRuntimeService').getActiveUsageContext(sessionId)
    const usage =
      current && ownerSessionId === sessionId
        ? current
        : { agentSessionId: ownerSessionId, source: current?.source ?? null }
    const key = uuidv4()
    this.usageCaptures.set(key, traceContext ? { ...usage, traceContext } : usage)
    return {
      headers: {
        ...this.getAgentSessionUsageHeaders(ownerSessionId),
        [AGENT_USAGE_CAPTURE_HEADER]: key
      },
      release: () => {
        this.usageCaptures.delete(key)
      }
    }
  }

  /** The session named by the request and verified against its issued credential. */
  getAgentSessionId(headers: Headers): string | undefined {
    const token = presentedToken(headers)
    const scope = token && this.scopedCredentials.get(token)
    if (scope) return scope.agentSessionId
    const sessionId = headers.get(AGENT_SESSION_ID_HEADER)?.trim()
    return sessionId && token?.startsWith('cs-agent-') && isValidToken(token, this.agentApiKey(sessionId))
      ? sessionId
      : undefined
  }

  /** Capture the reserved continuation or active turn of the requesting Agent session. */
  resolveAgentSessionUsage(headers: Headers, responseId?: string): InProcessUsageContext | undefined {
    const sessionId = this.getAgentSessionId(headers)
    if (!sessionId) return undefined
    const capture = headers.get(AGENT_USAGE_CAPTURE_HEADER)
    if (capture) {
      const usage = this.usageCaptures.get(capture)
      return usage?.agentSessionId === sessionId ? usage : undefined
    }
    return application
      .get('AgentSessionRuntimeService')
      .getActiveUsageContext(sessionId, this.getCredentialScope(headers) ? undefined : responseId)
  }
}

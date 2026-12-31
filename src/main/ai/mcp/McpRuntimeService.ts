import crypto from 'node:crypto'
import { lstatSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import {
  InsufficientScopeError,
  isInputRequiredResult,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SseError,
  UnauthorizedError,
  type CacheMode,
  type CallToolResult,
  type GetPromptResult,
  type Progress,
  type ServerCapabilities,
  type Tool
} from '@modelcontextprotocol/client'
import type { EventSubscription, SubscribeOptions } from '@modelcontextprotocol/client/ext/events'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker'
import {
  ElicitRequestFormParamsSchema,
  ElicitRequestSchema,
  ElicitRequestURLParamsSchema,
  ElicitResultSchema
} from '@modelcontextprotocol/core'
import { app } from 'electron'
import { v4 as uuidv4 } from 'uuid'
import * as z from 'zod'

import { application } from '@application'
import type {
  McpPrompt,
  McpResource,
  McpServerLogEntry,
  McpSkillEntry,
  McpEventDescriptor
} from '@cherrystudio/protocol/domain/mcp'
import { mcpServerService, type PluginMcpChanges } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { mapMcpCredentials } from '@data/vault/vaultMigration'
import { VaultLockedError } from '@data/vault/VaultService'
import { loggerService } from '@logger'
import { logAiFailure } from '@main/ai/errorReporting'
import { createBuiltinMcpEndpoint, resolveBuiltinExternalMcpServer } from '@main/ai/mcp/servers/factory'
import { TraceMethod, withSpanFunc } from '@main/ai/observability'
import { BaseService, DependsOn, Emitter, type Event, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { t } from '@main/i18n'
import { mergeEnvironment } from '@main/utils/env'
import { clampImageForModel } from '@main/utils/image'
import type { McpAppReference } from '@shared/ai/mcpApp'
import type { SharedCacheKey } from '@shared/data/cache/cacheSchemas'
import type { McpRuntimeStatus } from '@shared/data/cache/cacheValueTypes'
import type { McpServer } from '@shared/data/types/mcpServer'
import { UniqueModelIdSchema } from '@shared/data/types/model'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { InputFor, WindowId } from '@shared/ipc/types'
import { type BuiltinMcpServerName, isHostedMcpServer } from '@shared/utils/mcp'
import { isSensitiveKey, REDACTED, redactSecretText } from '@shared/utils/redaction'
import { safeSerialize } from '@shared/utils/serialize'
import { clampSurrogateBoundary } from '@shared/utils/text'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'

import {
  authorizeExternalMcpScope,
  createExternalMcpConnection,
  type McpAuthorizationStartedInfo,
  supportsExternalMcpOAuth
} from './connections/ExternalMcpConnection'
import { createInProcessMcpConnection } from './connections/InProcessMcpConnection'
import type {
  McpCallToolOptions,
  McpCallToolOrTaskResult,
  McpConnection,
  McpConnectionEvents,
  McpInteractionContext
} from './connections/McpConnection'
import type { McpForwardMethod, McpForwardOptions, McpForwardResult } from './connections/McpConnection'
import type { McpResourceObservationState } from './connections/McpConnection'
import type { DetailedTask } from './extensions/tasks'
import { classifyMcpFailure, McpConfigurationError } from './failureFacts'
import { createHostedMcpEndpoint, hostedRegistration } from './hostedMcp'
import { type HostedAgent, type HostedMount, mountedSignal } from './hostedMount'
import { isMcpCancellation } from './mcpAbort'
import { getMcpAppResourceUri, isMcpToolVisibleTo, type McpToolAudience } from './mcpAppTool'
import { mcpPackageService } from './McpPackageService'
import { resolveMcpRequestOptions } from './mcpRequestOptions'
import { mcpTransportKind } from './mcpTransportKind'
import { McpOAuthCoordinator } from './oauth/McpOAuthCoordinator'
import { deleteOAuthStorage, oauthStorageKey } from './oauth/storage'
import { isSkillFile, publicResource, publicTemplate, requirePublishedResource } from './resourceAccess'
import { projectServerInstructions } from './serverInstructions'
import { ServerLogBuffer } from './ServerLogBuffer'
import { forgetStdioLegacyHint } from './stdioLegacyHint'

export interface McpTimeoutOverride {
  readonly timeoutMs: number
  readonly resetTimeoutOnProgress?: boolean
  readonly maxTotalTimeoutMs?: number
}

type CallToolArgs = {
  mount?: HostedMount
  serverId: string
  name: string
  args: unknown
  audience?: McpToolAudience
  onAppResult?: (reference: McpAppReference) => void
  callId?: string
  /** Caller-isolation key (for example, topicId). */
  scope?: string
  signal?: AbortSignal
  onProgress?: (progress: Progress) => void
  interactionContext?: McpInteractionContext
  timeoutOverride?: McpTimeoutOverride
  /** Notifies the caller when a desktop elicitation starts; the returned callback signals its end. */
  onDesktopElicitation?: () => () => void
}
type RuntimeToolOutcome = McpCallToolOrTaskResult & { issuingServerKey?: string }
type RuntimeCallToolArgs = Omit<CallToolArgs, 'serverId'> & { server: McpServer }
type McpRuntimeState = McpRuntimeStatus['state']

interface ActiveToolCall {
  serverId: string
  controller: AbortController
}

function toolCallKey(callId: string, scope?: string): string {
  return scope ? `${scope}\u0000${callId}` : callId
}

function getAbortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException('MCP tool call aborted', 'AbortError')
}

async function waitForConnection<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending
  let handleAbort: (() => void) | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        handleAbort = () => reject(getAbortReason(signal))
        if (signal.aborted) return handleAbort()
        signal.addEventListener('abort', handleAbort, { once: true })
      })
    ])
  } finally {
    if (handleAbort) signal.removeEventListener('abort', handleAbort)
  }
}

// The shared SDK schema retains the legacy ID; modern URL requests no longer carry it.
const InteractionElicitRequestSchema = ElicitRequestSchema.extend({
  params: z.union([ElicitRequestFormParamsSchema, ElicitRequestURLParamsSchema.partial({ elicitationId: true })])
})

export const McpCallToolPayloadSchema = z.object({
  serverId: z.string().min(1),
  name: z.string().min(1),
  args: z.unknown().optional(),
  callId: z.string().optional()
})
export const McpGetResourcePayloadSchema = z.object({
  serverId: z.string().min(1),
  uri: z.string().min(1)
})

const logger = loggerService.withContext('McpRuntimeService')
const mcpStatusCacheKey = (serverId: string): SharedCacheKey => `mcp.status.${serverId}`
const MCP_CONNECT_TIMEOUT_FLOOR_MS = 180_000
const MCP_CONNECT_RETRY_BASE_MS = 10_000
const MCP_CONNECT_MAX_ATTEMPTS = 5

interface ConnectFailure {
  error: unknown
  attempts: number
  retryAt: number
  interactive: boolean
}

function canAuthorizeInteractively(requestContext?: McpInteractionContext | null): boolean {
  return Boolean(requestContext?.allowInteractiveAuthorization)
}

function findInsufficientScopeError(error: unknown): InsufficientScopeError | undefined {
  for (let cause = error, depth = 0; cause && depth < 5; cause = (cause as Error).cause, depth++) {
    if (InsufficientScopeError.isInstance(cause)) return cause
  }
  return undefined
}

function isAuthorizationRequiredError(error: unknown): boolean {
  for (let cause = error, depth = 0; cause && depth < 5; cause = (cause as Error).cause, depth++) {
    if (UnauthorizedError.isInstance(cause) || InsufficientScopeError.isInstance(cause)) return true
  }
  return false
}

/** Delay before the next automatic connect; Infinity waits for restart or a config change. */
export function connectRetryDelayMs(error: unknown, attempts: number): number {
  if (attempts >= MCP_CONNECT_MAX_ATTEMPTS) return Infinity
  for (let cause = error, depth = 0; cause && depth < 5; cause = (cause as Error).cause, depth++) {
    if (UnauthorizedError.isInstance(cause) || InsufficientScopeError.isInstance(cause)) return Infinity
    const status = SseError.isInstance(cause) ? cause.code : SdkHttpError.isInstance(cause) ? cause.status : undefined
    if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) return Infinity
  }
  return MCP_CONNECT_RETRY_BASE_MS * 2 ** (attempts - 1)
}

function isExpiredUrlSessionError(server: McpServer, error: unknown): boolean {
  if (mcpTransportKind(server) !== 'url') return false
  for (let cause = error, depth = 0; cause && depth < 5; cause = (cause as Error).cause, depth++) {
    if (UnauthorizedError.isInstance(cause) || InsufficientScopeError.isInstance(cause)) return false
    const status = SseError.isInstance(cause) ? cause.code : SdkHttpError.isInstance(cause) ? cause.status : undefined
    if (status !== undefined) return status === 404
  }
  return false
}

interface PendingInteraction {
  windowId: WindowId
  validate?: (value: unknown) => boolean
  resolve(response: McpInteractionResponse): void
  reject(error: unknown): void
  cleanup(): void
}

type McpInteractionResponse = InputFor<'mcp.interaction.respond'>
type McpToolListChangedEvent = {
  serverId: string
  tools: Tool[]
}

export function redactSensitive(input: unknown): unknown {
  const maxStringLength = 300

  const redact = (value: unknown, seen: WeakSet<object>): unknown => {
    if (value == null) return value
    if (typeof value === 'string') {
      const text = redactSecretText(value)
      if (text.length <= maxStringLength) return text
      const end = clampSurrogateBoundary(text, maxStringLength)
      return `${text.slice(0, end)}…<${text.length - end} more>`
    }
    if (typeof value !== 'object') return value
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    if (Array.isArray(value)) return value.map((item) => redact(item, seen))

    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        key === 'requestState' || isSensitiveKey(key) ? REDACTED : redact(item, seen)
      ])
    )
  }

  return redact(input, new WeakSet())
}

function getServerLogger(server: McpServer, extra?: Record<string, unknown>) {
  return loggerService.withContext('McpRuntimeService', {
    serverName: server.name,
    serverId: server.id,
    baseUrl: server.baseUrl,
    type: server.type || (server.command ? 'stdio' : server.baseUrl ? 'http' : 'builtin'),
    ...extra
  })
}

/**
 * Shrink tool-result images to the model-bound edge cap before any consumer (Cherry chat, pi,
 * Claude bridge) sees them. An unusable image degrades to a text block: the result lands
 * in durable session history, so failing the call would strand the turn over one screenshot.
 */
async function clampToolResultImages(
  response: CallToolResult,
  serverLogger: ReturnType<typeof getServerLogger>
): Promise<CallToolResult> {
  const content = await Promise.all(
    response.content.map(async (part) => {
      if (part.type !== 'image' || !part.data) return part
      try {
        const clamped = await clampImageForModel(Buffer.from(part.data, 'base64'))
        return clamped ? { ...part, data: Buffer.from(clamped).toString('base64') } : part
      } catch (error) {
        serverLogger.warn('Dropping unprocessable tool-result image', { mimeType: part.mimeType, error })
        return { type: 'text' as const, text: `[image (${part.mimeType ?? 'unknown'}) could not be processed]` }
      }
    })
  )
  return { ...response, content }
}

@Injectable('McpRuntimeService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['WindowManager', 'BrowserSessionService', 'VaultService'])
export class McpRuntimeService extends BaseService {
  private connections = new Map<string, McpConnection>()
  private pendingConnections = new Map<string, Promise<McpConnection>>()
  private pendingAuthorizations = new Map<string, Promise<void>>()
  private pendingConnectionControllers = new Map<string, AbortController>()
  private pendingConnectionClosures = new Map<string, { closing: Promise<void> } | { failed: McpConnection }>()
  // Removal waits for initialization cleanup, but must not wait out a liveness probe.
  private pendingProbes = new Map<string, Promise<McpConnection | undefined>>()
  // Keyed by server key, so a config change starts fresh; restart/stop/remove clear it.
  private connectFailures = new Map<string, ConnectFailure>()
  private readonly pendingScopeChallenges = new Map<
    string,
    { requiredScope?: string; resourceMetadataUrl?: URL; error: unknown }
  >()
  // An explicit auto entry records an attempted fallback that has yet to succeed.
  private readonly connectionVersionModes = new Map<string, 'auto' | 'legacy'>()
  private removedServerIds = new Set<string>()
  private pendingRemovals = new Map<string, Promise<void>>()
  private activeToolCalls = new Map<string, Set<ActiveToolCall>>()
  private pendingInteractions = new Map<string, PendingInteraction>()
  private desktopRequests = new Map<string, AbortController>()
  private serverLogs = new ServerLogBuffer(200)
  private readonly oauthCoordinator = new McpOAuthCoordinator()
  private stopping = false
  private readonly _onToolListChanged = new Emitter<McpToolListChangedEvent>()
  readonly onToolListChanged: Event<McpToolListChangedEvent> = this._onToolListChanged.event
  private readonly connectionGenerations = new Map<string, string>()
  private readonly serverCloseGenerations = new Map<string, symbol>()
  private readonly _onCatalogChanged = new Emitter<{ serverId: string; kind: 'prompts' | 'resources' | 'events' }>()
  readonly onCatalogChanged = this._onCatalogChanged.event
  private readonly _onToolSucceeded = new Emitter<McpServer>()
  /** Fires once for each tool call or detached task that ended without an error. */
  readonly onToolSucceeded: Event<McpServer> = this._onToolSucceeded.event
  private readonly _onResourceUpdated = new Emitter<{ serverId: string; uri: string }>()
  readonly onResourceUpdated = this._onResourceUpdated.event
  private readonly _onTaskUpdated = new Emitter<{ serverId: string; task: DetailedTask }>()
  readonly onTaskUpdated: Event<{ serverId: string; task: DetailedTask }> = this._onTaskUpdated.event
  private readonly resourceObservers = new Map<string, () => Promise<void>>()
  private readonly activeOAuthCallbacks = new Map<string, (rawUrl: string) => void>()

  protected async onInit(): Promise<void> {
    this.stopping = false
    const vault = application.getExisting('VaultService')
    this.registerDisposable(
      mcpServerService.onChanged(({ serverId, kind, reconnect, previousOAuthStorageKey }) => {
        // Projection changes are awaited by the plugin transaction owner. Removal already closes the connection.
        if (kind === 'projected' || this.removedServerIds.has(serverId)) return
        const listed = mcpServerService.findByIdOrName(serverId)
        const server =
          listed && vault?.canAccessSecrets !== false ? mcpServerService.getByIdWithSecrets(serverId) : undefined
        if (kind === 'updated' && server && listed && previousOAuthStorageKey) {
          const currentStorageKey = server.baseUrl ? oauthStorageKey(server.baseUrl, server.oauth) : undefined
          if (previousOAuthStorageKey !== currentStorageKey) {
            void this.deleteOAuthStorageIfUnreferenced(previousOAuthStorageKey, undefined, listed)
          }
        }
        const currentKey = server ? this.getServerKey(server) : undefined
        const keys = [
          ...this.connections.keys(),
          ...this.pendingConnections.keys(),
          ...this.pendingAuthorizations.keys(),
          ...this.pendingProbes.keys(),
          ...this.pendingConnectionClosures.keys(),
          ...this.connectionVersionModes.keys(),
          ...this.pendingScopeChallenges.keys()
        ]
        if (server?.isActive && !keys.some((key) => this.isServerKeyForId(key, serverId) && key !== currentKey)) return
        this.deleteScopeChallengesForServer(serverId)
        if (
          reconnect &&
          server?.isActive &&
          [...this.connections.keys()].some((key) => this.isServerKeyForId(key, serverId))
        ) {
          void this.restartServer(serverId).catch(() => undefined)
          return
        }
        const hadInFlight = this.hasActiveOrPendingServerState(serverId)
        const closing = this.closeConnectionsForServer(serverId)
        const closeGeneration = this.serverCloseGenerations.get(serverId)
        void closing
          .then(() => this.settleInvalidatedServerStatus(serverId, closeGeneration, hadInFlight))
          .catch((error) => {
            logger.warn('Failed to close changed MCP server connection', { serverId, error })
          })
      })
    )
  }

  protected async onStop(): Promise<void> {
    this.stopping = true
    this.connectionGenerations.clear()
    this.serverCloseGenerations.clear()
    this.oauthCoordinator.close()
    this.abortActiveToolCalls()
    for (const controller of this.desktopRequests.values()) controller.abort()
    this.cancelPendingInteractions()
    for (const controller of this.pendingConnectionControllers.values()) controller.abort()
    await Promise.all([...this.resourceObservers.values()].map((close) => close()))
    await this.waitForPendingConnections()
    await this.closeAllConnections()
    this.pendingConnections.clear()
    this.pendingAuthorizations.clear()
    this.pendingConnectionControllers.clear()
    this.pendingProbes.clear()
    this.connectFailures.clear()
    this.pendingScopeChallenges.clear()
    this.connectionVersionModes.clear()
    this.activeOAuthCallbacks.clear()
    this.connections.clear()
    this.serverLogs.clear()
    mcpPackageService.cleanup()
  }

  protected async onDestroy(): Promise<void> {
    this._onCatalogChanged.dispose()
    this._onToolSucceeded.dispose()
    this._onResourceUpdated.dispose()
  }

  private getServerById(serverId: string): McpServer {
    return mcpServerService.getByIdWithSecrets(serverId)
  }

  public getEffectivePackageLaunchConfig(
    serverId: string
  ): { command: string; args: string[]; env: Record<string, string> } | null {
    let server: McpServer
    try {
      server = mcpServerService.getById(serverId)
    } catch {
      return null
    }
    if (!server.dxtPath || mcpTransportKind(server) !== 'stdio') return null
    const resolved = mcpPackageService.getResolvedMcpConfig(server.dxtPath)
    if (!resolved) return null
    const fields = mapMcpCredentials(
      { args: resolved.args, env: mergeEnvironment(server.env, resolved.env) },
      (_path, _schema, value) => (value ? MASKED_VAULT_SECRET : value)
    )
    return { command: resolved.command, args: fields.args ?? [], env: fields.env ?? {} }
  }

  private supportsOAuth(server: McpServer): boolean {
    return supportsExternalMcpOAuth(resolveBuiltinExternalMcpServer(server))
  }

  private getPendingScopeChallengeForServer(
    serverId: string
  ): { requiredScope?: string; resourceMetadataUrl?: URL; error: unknown } | undefined {
    if (this.pendingScopeChallenges.size === 0) return undefined
    let hasServerChallenge = false
    for (const key of this.pendingScopeChallenges.keys()) {
      if (this.isServerKeyForId(key, serverId)) {
        hasServerChallenge = true
        break
      }
    }
    if (!hasServerChallenge) return undefined
    try {
      const currentKey = this.getServerKey(this.getServerById(serverId))
      return this.pendingScopeChallenges.get(currentKey)
    } catch {
      for (const [key, challenge] of this.pendingScopeChallenges) {
        if (this.isServerKeyForId(key, serverId)) return challenge
      }
      return undefined
    }
  }

  public setServerStatus(
    serverId: string,
    state: McpRuntimeState,
    error?: unknown,
    authorizing?: boolean,
    oauthInfo?: { authorizationUrl?: string; browserOpenFailed?: boolean }
  ): void {
    if (this.removedServerIds.has(serverId)) return

    if (state === 'connected') {
      const pendingScope = this.getPendingScopeChallengeForServer(serverId)
      if (pendingScope) {
        state = 'error'
        error = pendingScope.error
      }
    }

    const lastError =
      state === 'error' ? (error instanceof Error ? error.message : String(error ?? 'Unknown error')) : undefined
    let oauthCapable = false
    if (state === 'error' && isAuthorizationRequiredError(error)) {
      try {
        oauthCapable = this.supportsOAuth(this.getServerById(serverId))
      } catch {
        oauthCapable = false
      }
    }
    const authRequired = state === 'error' && oauthCapable && isAuthorizationRequiredError(error) ? true : undefined
    const cacheService = application.get('CacheService')
    const key = mcpStatusCacheKey(serverId)
    const current = cacheService.getShared(key) as McpRuntimeStatus | undefined
    const authorizationUrl = authorizing ? (oauthInfo?.authorizationUrl ?? current?.authorizationUrl) : undefined
    const browserOpenFailed = authorizing ? (oauthInfo?.browserOpenFailed ?? current?.browserOpenFailed) : undefined
    if (!authorizing) {
      this.activeOAuthCallbacks.delete(serverId)
    }
    if (
      current &&
      current.state === state &&
      current.lastError === lastError &&
      current.authorizing === authorizing &&
      current.authorizationUrl === authorizationUrl &&
      current.browserOpenFailed === browserOpenFailed &&
      current.authRequired === authRequired
    )
      return

    const now = Date.now()
    const lastCheckedAt = current && now <= current.lastCheckedAt ? current.lastCheckedAt + 1 : now
    cacheService.setShared(key, {
      state,
      lastCheckedAt,
      ...(lastError !== undefined ? { lastError } : {}),
      ...(authorizing ? { authorizing } : {}),
      ...(authorizationUrl ? { authorizationUrl } : {}),
      ...(browserOpenFailed ? { browserOpenFailed } : {}),
      ...(authRequired ? { authRequired } : {})
    } satisfies McpRuntimeStatus)
  }

  private handleAuthorizationStarted(serverId: string, info?: McpAuthorizationStartedInfo): void {
    if (info?.submitCallbackUrl) {
      this.activeOAuthCallbacks.set(serverId, info.submitCallbackUrl)
    }
    this.setServerStatus(serverId, 'connecting', undefined, true, {
      authorizationUrl: info?.authorizationUrl,
      browserOpenFailed: info?.browserOpenFailed
    })
  }

  public getServerKey(server: McpServer): string {
    const fingerprint = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          type: server.type,
          registration: hostedRegistration(server)?.incarnation,
          baseUrl: server.baseUrl,
          command: server.command,
          args: Array.isArray(server.args) ? server.args : [],
          registryUrl: server.registryUrl,
          dxtPath: server.dxtPath,
          cwd: server.cwd || server.dxtPath,
          env: server.env,
          headers: server.headers,
          oauth: server.oauth
        })
      )
      .digest('hex')

    return JSON.stringify({
      id: server.id,
      fingerprint
    })
  }

  private isServerConfigCurrent(serverId: string, serverKey: string): boolean {
    let current: McpServer | undefined
    try {
      current = this.getServerById(serverId)
    } catch {
      return false
    }
    return Boolean(current?.isActive && this.getServerKey(current) === serverKey)
  }

  private isServerKeyForId(serverKey: string, serverId: string): boolean {
    try {
      return (JSON.parse(serverKey) as { id?: unknown }).id === serverId
    } catch {
      return false
    }
  }

  private emitServerLog(server: McpServer, entry: McpServerLogEntry): void {
    this.serverLogs.append(this.getServerKey(server), entry)
    application
      .get('IpcApiService')
      .broadcastToType(WindowType.Main, 'mcp.server.log', { ...entry, serverId: server.id })
  }

  public async getServerLogs(serverId: string): Promise<McpServerLogEntry[]> {
    return this.serverLogs.get(this.getServerKey(this.getServerById(serverId)))
  }

  private connectionEvents(server: McpServer, generation: string): McpConnectionEvents {
    const current = () => this.connectionGenerations.get(this.getServerKey(server)) === generation
    return {
      toolsChanged: (error, tools) => {
        if (!current()) return
        if (error) {
          this.logFailure(server, 'mcp.tools.refresh', error)
          return
        }
        if (tools) this._onToolListChanged.fire({ serverId: server.id, tools })
      },
      promptsChanged: (error) => {
        if (!current()) return
        if (error) this.logFailure(server, 'mcp.prompts.refresh', error)
        else this._onCatalogChanged.fire({ serverId: server.id, kind: 'prompts' })
      },
      resourcesChanged: (error) => {
        if (!current()) return
        if (error) this.logFailure(server, 'mcp.resources.refresh', error)
        else this._onCatalogChanged.fire({ serverId: server.id, kind: 'resources' })
      },
      resourceUpdated: (uri) => {
        if (current()) this._onResourceUpdated.fire({ serverId: server.id, uri })
      },
      taskUpdated: (task) => {
        if (current()) this._onTaskUpdated.fire({ serverId: server.id, task })
      },
      eventsChanged: (error) => {
        if (!current()) return
        if (error) this.logFailure(server, 'mcp.events.refresh', error)
        else this._onCatalogChanged.fire({ serverId: server.id, kind: 'events' })
      },
      log: (level, source, data) => {
        if (!current()) return
        const redacted = redactSensitive(data)
        this.emitServerLog(server, {
          timestamp: Date.now(),
          level: level as McpServerLogEntry['level'],
          message: safeSerialize(redacted) ?? 'No data',
          data: redacted,
          source: source || 'server'
        })
      }
    }
  }

  private async createConnection(
    server: McpServer,
    requestContext?: McpInteractionContext | null,
    signal?: AbortSignal,
    legacyCandidateGeneration?: string
  ): Promise<McpConnection> {
    const connectTimeoutMs = Math.max((server.timeout ?? 0) * 1000, MCP_CONNECT_TIMEOUT_FLOOR_MS)
    const serverKey = this.getServerKey(server)
    const generation = legacyCandidateGeneration ?? crypto.randomUUID()
    // Keep the current connection's events active while the candidate is being verified.
    if (!legacyCandidateGeneration) this.connectionGenerations.set(serverKey, generation)
    const events = this.connectionEvents(server, generation)

    if (isHostedMcpServer(server)) {
      return createInProcessMcpConnection({
        appVersion: app.getVersion(),
        endpoint: createHostedMcpEndpoint(server),
        events,
        connectTimeoutMs
      })
    }
    if (mcpTransportKind(server) === 'inMemory') {
      return createInProcessMcpConnection({
        appVersion: app.getVersion(),
        endpoint: await createBuiltinMcpEndpoint(
          server.name as BuiltinMcpServerName,
          [...(server.args || [])],
          server.env || {}
        ),
        events,
        connectTimeoutMs
      })
    }

    return createExternalMcpConnection({
      server: resolveBuiltinExternalMcpServer(server),
      stdioServerKey:
        mcpTransportKind(server) === 'stdio' &&
        !server.sourcePluginId &&
        !server.dxtPath &&
        !legacyCandidateGeneration &&
        !this.connectionVersionModes.has(serverKey)
          ? serverKey
          : undefined,
      oauthCoordinator: this.oauthCoordinator,
      allowInteractiveAuthorization: canAuthorizeInteractively(requestContext),
      authorizationWindowId: requestContext?.windowId,
      onAuthorizationStarted: (info) => {
        if (
          !signal?.aborted &&
          !this.stopping &&
          !this.isStopped &&
          !this.isDestroyed &&
          !this.removedServerIds.has(server.id)
        ) {
          this.handleAuthorizationStarted(server.id, info)
        }
      },
      signal,
      appVersion: app.getVersion(),
      events,
      connectTimeoutMs,
      versionMode: legacyCandidateGeneration ? 'legacy' : (this.connectionVersionModes.get(serverKey) ?? 'auto'),
      log: {
        info: (message, data) => getServerLogger(server).info(message, { data }),
        warn: (message, data) => getServerLogger(server).warn(message, { data }),
        stdio: (message) => {
          this.emitServerLog(server, {
            timestamp: Date.now(),
            level: 'stderr',
            message: redactSecretText(message),
            source: 'stdio'
          })
        }
      }
    })
  }

  private logFailure(server: McpServer, operation: string, error: unknown, signal?: AbortSignal): void {
    const failure = classifyMcpFailure(
      error,
      !isHostedMcpServer(server) && mcpTransportKind(server) !== 'inMemory',
      signal ? isMcpCancellation(error, signal) : false
    )
    logAiFailure(
      getServerLogger(server),
      failure.outcome === 'cancelled' ? 'MCP operation cancelled' : 'MCP operation failed',
      error,
      operation,
      failure,
      {},
      failure.outcome === 'cancelled' ? 'debug' : 'error'
    )
  }

  private deleteScopeChallengesForServer(serverId: string): void {
    for (const key of this.pendingScopeChallenges.keys()) {
      if (this.isServerKeyForId(key, serverId)) {
        this.pendingScopeChallenges.delete(key)
      }
    }
  }

  private recordScopeChallenge(server: McpServer, error: unknown): boolean {
    const insufficient = findInsufficientScopeError(error)
    if (!insufficient) return false
    if (this.supportsOAuth(server)) {
      this.pendingScopeChallenges.set(this.getServerKey(server), {
        requiredScope: insufficient.requiredScope,
        resourceMetadataUrl: insufficient.resourceMetadataUrl,
        error
      })
    }
    return true
  }

  private recordAuthorizationChallenge(server: McpServer, error: unknown): void {
    if (this.recordScopeChallenge(server, error)) {
      this.setServerStatus(server.id, 'error', error)
      return
    }
    if (isAuthorizationRequiredError(error)) {
      this.setServerStatus(server.id, 'error', error)
    }
  }

  private async runRequest<T>(
    server: McpServer,
    operation: string,
    run: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    try {
      return await run()
    } catch (error) {
      this.logFailure(server, operation, error, signal)
      this.recordAuthorizationChallenge(server, error)
      throw error
    }
  }

  private async getOrCreateConnection(
    server: McpServer,
    requestContext?: McpInteractionContext | null,
    signal?: AbortSignal
  ): Promise<McpConnection> {
    signal?.throwIfAborted()
    if (this.stopping || this.isStopped || this.isDestroyed) throw new Error('MCP runtime is stopping')
    if (this.removedServerIds.has(server.id)) throw new Error(`MCP server ${server.name} has been removed`)
    // A tool call may still hold the server snapshot from before its package was disabled.
    if (!server.isActive || (server.sourcePluginId && !this.getServerById(server.id).isActive)) {
      this.setServerStatus(server.id, 'disabled')
      throw new McpConfigurationError(`MCP server ${server.name} is disabled`)
    }

    const serverKey = this.getServerKey(server)
    const pending = this.pendingConnections.get(serverKey)
    if (pending) return waitForConnection(pending, signal)

    const existing = this.connections.get(serverKey)
    const pendingProbe = this.pendingProbes.get(serverKey)
    if (pendingProbe || existing) {
      const reused = await waitForConnection(pendingProbe ?? this.probeConnection(server, serverKey, existing!), signal)
      if (reused) return reused
    }

    if (this.pendingConnectionClosures.has(serverKey)) {
      await waitForConnection(this.closeConnection(serverKey), signal)
      signal?.throwIfAborted()
      if (this.stopping || this.isStopped || this.isDestroyed) throw new Error('MCP runtime is stopping')
      if (this.removedServerIds.has(server.id)) throw new Error(`MCP server ${server.name} has been removed`)
      if (!this.isServerConfigCurrent(server.id, serverKey)) {
        throw new DOMException('MCP connection replaced', 'AbortError')
      }
      return this.getOrCreateConnection(server, requestContext, signal)
    }

    signal?.throwIfAborted()
    if (this.stopping || this.isStopped || this.isDestroyed) throw new Error('MCP runtime is stopping')
    if (this.removedServerIds.has(server.id)) throw new Error(`MCP server ${server.name} has been removed`)
    const pendingAfterProbe = this.pendingConnections.get(serverKey)
    if (pendingAfterProbe) return waitForConnection(pendingAfterProbe, signal)
    // Prewarm can precede plugin recovery. A launch could recreate the directory awaiting restore.
    if (
      server.sourcePluginId &&
      mcpTransportKind(server) === 'stdio' &&
      lstatSync(application.getPath('feature.plugins.uninstalls', server.sourcePluginId), { throwIfNoEntry: false })
    ) {
      throw new McpConfigurationError(`MCP server ${server.name} is awaiting plugin uninstall recovery`)
    }
    const interactive = canAuthorizeInteractively(requestContext)
    const failure = this.connectFailures.get(serverKey)
    // A background attempt cannot open the browser, so it must not block a caller that can sign in.
    const signInPending = failure && !failure.interactive && interactive && isAuthorizationRequiredError(failure.error)
    if (failure && Date.now() < failure.retryAt && !signInPending) throw failure.error

    this.setServerStatus(server.id, 'connecting')
    const controller = new AbortController()
    this.pendingConnectionControllers.set(serverKey, controller)
    const initialize = (async () => {
      try {
        const connection = await this.createConnection(server, requestContext, controller.signal)
        if (
          controller.signal.aborted ||
          this.stopping ||
          this.isStopped ||
          this.isDestroyed ||
          this.removedServerIds.has(server.id)
        ) {
          await connection.close()
          if (this.removedServerIds.has(server.id)) {
            throw new Error(`MCP server ${server.name} was removed during connect`)
          }
          controller.signal.throwIfAborted()
          throw new Error('MCP runtime is stopping')
        }
        this.connections.set(serverKey, connection)
        this.setServerStatus(server.id, 'connected')
        this.emitServerLog(server, {
          timestamp: Date.now(),
          level: 'info',
          message: `Server connected (${connection.era})`,
          source: 'client'
        })
        return connection
      } catch (error) {
        const cancelled = controller.signal.aborted && !UnauthorizedError.isInstance(controller.signal.reason)
        const stopping = this.stopping || this.isStopped || this.isDestroyed
        if (!cancelled && !stopping && !this.removedServerIds.has(server.id)) {
          this.recordScopeChallenge(server, error)
          this.recordConnectionFailure(server, error, interactive)
        }
        this.logFailure(server, 'mcp.connect', error, controller.signal)
        if (!cancelled && !stopping) {
          this.setServerStatus(server.id, 'error', error)
          this.emitServerLog(server, {
            timestamp: Date.now(),
            level: 'error',
            message: `Error activating server: ${error instanceof Error ? error.message : String(error)}`,
            data: redactSensitive(error),
            source: 'client'
          })
        }
        throw error
      }
    })().finally(() => {
      if (this.pendingConnections.get(serverKey) === initialize) this.pendingConnections.delete(serverKey)
      if (this.pendingConnectionControllers.get(serverKey) === controller) {
        this.pendingConnectionControllers.delete(serverKey)
      }
    })

    this.pendingConnections.set(serverKey, initialize)
    return waitForConnection(initialize, signal)
  }

  private recordConnectionFailure(server: McpServer, error: unknown, interactive: boolean): void {
    const serverKey = this.getServerKey(server)
    const attempts = (this.connectFailures.get(serverKey)?.attempts ?? 0) + 1
    const retryAt = Date.now() + connectRetryDelayMs(error, attempts)
    this.connectFailures.set(serverKey, { error, attempts, retryAt, interactive })
    getServerLogger(server).warn('MCP connection retry gate updated', {
      error,
      attempts,
      retryAt: Number.isFinite(retryAt) ? retryAt : undefined,
      retryStopped: !Number.isFinite(retryAt)
    })
  }

  private probeConnection(
    server: McpServer,
    serverKey: string,
    existing: McpConnection
  ): Promise<McpConnection | undefined> {
    const pending = this.pendingProbes.get(serverKey)
    if (pending) return pending
    const assertCurrent = () => {
      if (this.stopping || this.isStopped || this.isDestroyed) throw new Error('MCP runtime is stopping')
      if (this.removedServerIds.has(server.id)) throw new Error(`MCP server ${server.name} has been removed`)
      if (this.connections.get(serverKey) !== existing) throw new DOMException('MCP connection replaced', 'AbortError')
    }
    const probe = (async () => {
      try {
        await existing.health()
      } catch (error) {
        assertCurrent()
        if (isExpiredUrlSessionError(server, error)) {
          const closeGeneration = this.serverCloseGenerations.get(server.id)
          getServerLogger(server).info('MCP session expired during health probe; reinitializing', { error })
          await this.closeConnection(serverKey, existing).catch((closeError) => {
            this.logFailure(server, 'mcp.close', closeError)
          })
          if (this.stopping || this.isStopped || this.isDestroyed) throw new Error('MCP runtime is stopping')
          if (this.removedServerIds.has(server.id)) throw new Error(`MCP server ${server.name} has been removed`)
          if (
            this.serverCloseGenerations.get(server.id) !== closeGeneration ||
            !this.isServerConfigCurrent(server.id, serverKey)
          ) {
            throw new DOMException('MCP connection replaced', 'AbortError')
          }
          return undefined
        }
        this.logFailure(server, 'mcp.health', error)
        this.recordScopeChallenge(server, error)
        this.recordConnectionFailure(server, error, false)
        this.setServerStatus(server.id, 'error', error)
        await this.closeConnection(serverKey, existing).catch((closeError) => {
          this.logFailure(server, 'mcp.close', closeError)
        })
        throw error
      }
      assertCurrent()
      this.connectFailures.delete(serverKey)
      this.setServerStatus(server.id, 'connected')
      return existing
    })().finally(() => {
      if (this.pendingProbes.get(serverKey) === probe) this.pendingProbes.delete(serverKey)
    })
    this.pendingProbes.set(serverKey, probe)
    return probe
  }

  public async listTools(serverId: string, cacheMode: CacheMode = 'use'): Promise<Tool[]> {
    return this.listToolsWithContext(serverId, null, cacheMode)
  }

  /**
   * @quirk mcp-tools-list-invalid-result-legacy-fallback: Fall back once to legacy initialize when modern tools/list throws InvalidResult
   * @why @modelcontextprotocol/client@2.4.0 defaults missing discovery fields via .catch() but rejects 2026-07-28 tools/list missing resultType/ttlMs/cacheScope
   * @revisit When @modelcontextprotocol/client handles partially compliant 2026-07-28 servers or servers conform
   */
  private async tryLegacyTools(
    server: McpServer,
    connection: McpConnection,
    requestContext: McpInteractionContext | null,
    cacheMode: CacheMode
  ): Promise<Tool[] | undefined> {
    const serverKey = this.getServerKey(server)
    if (this.stopping || this.connections.get(serverKey) !== connection || !this.connectionGenerations.has(serverKey))
      return undefined
    const pending = this.pendingConnections.get(serverKey)
    if (pending) {
      const replacement = await pending.catch(() => undefined)
      if (replacement && replacement !== connection && this.connections.get(serverKey) === replacement) {
        const tools = await replacement.listTools(cacheMode)
        if (this.connections.get(serverKey) === replacement) return tools
      }
      return undefined
    }
    if (this.connectionVersionModes.has(serverKey)) return undefined
    this.connectionVersionModes.set(serverKey, 'auto')

    const controller = new AbortController()
    const generation = crypto.randomUUID()
    this.pendingConnectionControllers.set(serverKey, controller)
    let tools: Tool[] | undefined
    const fallback = (async () => {
      let candidate: McpConnection | undefined
      try {
        candidate = await this.createConnection(server, requestContext, controller.signal, generation)
        controller.signal.throwIfAborted()
        if (!candidate.serverCapabilities?.tools) throw new Error('Legacy MCP server does not advertise tools')
        const listed = await candidate.listTools(cacheMode, controller.signal)
        controller.signal.throwIfAborted()
        if (this.connections.get(serverKey) !== connection) {
          throw new DOMException('MCP connection replaced', 'AbortError')
        }
        tools = listed
      } catch (error) {
        await candidate?.close().catch((closeError) => this.logFailure(server, 'mcp.close', closeError))
        controller.signal.throwIfAborted()
        if (this.connections.get(serverKey) !== connection) throw error
        getServerLogger(server).warn('Legacy MCP tool listing fallback failed', { error })
        return connection
      }

      this.connectionGenerations.set(serverKey, generation)
      this.connectionVersionModes.set(serverKey, 'legacy')
      this.connections.set(serverKey, candidate)
      this.pendingProbes.delete(serverKey)
      this.setServerStatus(server.id, 'connected')
      await connection.close().catch((error) => this.logFailure(server, 'mcp.close', error))
      controller.signal.throwIfAborted()
      return candidate
    })().finally(() => {
      if (this.pendingConnections.get(serverKey) === fallback) this.pendingConnections.delete(serverKey)
      if (this.pendingConnectionControllers.get(serverKey) === controller) {
        this.pendingConnectionControllers.delete(serverKey)
      }
    })
    this.pendingConnections.set(serverKey, fallback)

    const current = await fallback.catch(() => undefined)
    return !controller.signal.aborted && this.connections.get(serverKey) === current ? tools : undefined
  }

  /** Same as `listTools`, but the caller can open the OAuth sign-in browser window. */
  public async listToolsWithContext(
    serverId: string,
    requestContext: McpInteractionContext | null,
    cacheMode: CacheMode = 'use'
  ): Promise<Tool[]> {
    const server = this.getServerById(serverId)
    return this.runRequest(server, 'mcp.tools.list', async () => {
      const serverKey = this.getServerKey(server)
      const connection = await this.getOrCreateConnection(server, requestContext)
      let tools: Tool[]
      try {
        tools = await connection.listTools(cacheMode)
      } catch (error) {
        if (
          SdkError.isInstance(error) &&
          error.code === SdkErrorCode.InvalidResult &&
          !isHostedMcpServer(server) &&
          mcpTransportKind(server) !== 'inMemory' &&
          this.connections.get(serverKey) === connection &&
          connection.era === 'modern'
        ) {
          const fallbackTools = await this.tryLegacyTools(server, connection, requestContext, cacheMode)
          if (fallbackTools) return fallbackTools
        }
        throw error
      }
      if (this.connections.get(serverKey) !== connection)
        throw new DOMException('MCP connection replaced', 'AbortError')
      return tools
    })
  }

  public async observeResource(
    serverId: string,
    uri: string,
    onState: (state: McpResourceObservationState) => void,
    mount?: HostedMount
  ) {
    const server = this.getServerById(serverId)
    const signal = mountedSignal(server, mount)
    const connection = await this.getOrCreateConnection(server, null, signal)
    if (mount) {
      await requirePublishedResource(connection, uri, signal)
      mountedSignal(server, mount)
    }
    return connection.observeResource(uri, onState)
  }

  public async observeDesktopResource(
    windowId: WindowId,
    requestId: string,
    serverId: string,
    uri: string
  ): Promise<void> {
    const key = toolCallKey(requestId, windowId)
    if (this.resourceObservers.has(key)) throw new Error('Duplicate MCP resource observation')
    if (this.resourceObservers.size >= 256) throw new Error('MCP resource observation limit reached')
    const window = application.get('WindowManager').getWindow(windowId)
    if (!window) throw new Error('MCP resource observation requires an active window')
    let ended = false
    let lease: Awaited<ReturnType<McpRuntimeService['observeResource']>> | undefined
    const send = (state: McpResourceObservationState | 'updated') => {
      if (!ended)
        application.get('IpcApiService').send(windowId, 'mcp.resource.changed', { requestId, serverId, uri, state })
      if (state === 'closed') void close()
    }
    const subscription = this.onResourceUpdated((event) => {
      if (event.serverId === serverId && event.uri === uri) send('updated')
    })
    const close = async () => {
      ended = true
      subscription.dispose()
      window.removeListener('closed', onClose)
      this.resourceObservers.delete(key)
      await lease?.close()
    }
    const onClose = () => {
      void close()
    }
    this.resourceObservers.set(key, close)
    window.once('closed', onClose)
    try {
      lease = await this.observeResource(serverId, uri, send)
      if (ended) await lease.close()
    } catch (error) {
      await close()
      throw error
    }
  }

  public observeDesktopCatalog(windowId: WindowId, requestId: string, serverId: string): void {
    const key = toolCallKey(requestId, windowId)
    if (this.resourceObservers.has(key) || this.resourceObservers.size >= 256)
      throw new Error('MCP observation limit reached')
    const window = application.get('WindowManager').getWindow(windowId)
    if (!window) throw new Error('MCP catalog observation requires an active window')
    const listener = this.onCatalogChanged((event) => {
      if (event.serverId === serverId) application.get('IpcApiService').send(windowId, 'mcp.catalog.changed', event)
    })
    const close = async () => {
      listener.dispose()
      window.removeListener('closed', onClose)
      this.resourceObservers.delete(key)
    }
    const onClose = () => {
      void close()
    }
    this.resourceObservers.set(key, close)
    window.once('closed', onClose)
  }

  public getConnectedServerCapabilities(serverId: string): ServerCapabilities | undefined {
    let server: McpServer
    try {
      server = this.getServerById(serverId)
    } catch {
      return undefined
    }
    return this.connections.get(this.getServerKey(server))?.serverCapabilities
  }

  public async getServerCapabilities(serverId: string): Promise<ServerCapabilities | undefined> {
    return (await this.getOrCreateConnection(this.getServerById(serverId), null)).serverCapabilities
  }

  public getConnectedServerInstructions(serverId: string) {
    let server: McpServer
    try {
      server = this.getServerById(serverId)
    } catch {
      return undefined
    }
    if (!server.isActive) return undefined
    return projectServerInstructions(server, this.connections.get(this.getServerKey(server))?.instructions)
  }

  public async listEvents(serverId: string, signal?: AbortSignal, mount?: HostedAgent): Promise<McpEventDescriptor[]> {
    const server = this.getServerById(serverId)
    if (!server.isActive) return []
    signal = mountedSignal(server, mount, signal)
    const policy = resolveMcpRequestOptions(server)
    return this.runRequest(
      server,
      'mcp.events.list',
      async () => {
        const connection = await this.getOrCreateConnection(server, null, signal)
        const descriptors = await connection.listEvents({
          signal: signal ?? new AbortController().signal,
          timeoutMs: policy.timeout
        })
        if (mount) mountedSignal(server, mount)
        return descriptors
      },
      signal
    )
  }

  public async subscribeEvents(
    serverId: string,
    params: SubscribeOptions,
    signal: AbortSignal,
    mount?: HostedAgent
  ): Promise<EventSubscription> {
    const server = this.getServerById(serverId)
    const bound = mountedSignal(server, mount, signal) ?? signal
    return this.runRequest(
      server,
      'mcp.events.subscribe',
      async () => {
        const connection = await this.getOrCreateConnection(server, null, bound)
        bound.throwIfAborted()
        if (mount) mountedSignal(server, mount)
        return connection.subscribeEvents(params)
      },
      bound
    )
  }

  public async callTool(args: CallToolArgs): Promise<CallToolResult> {
    const outcome = await this.runToolInvocation({ ...args, server: this.getServerById(args.serverId) }, 'complete')
    if (outcome.kind !== 'complete') throw new Error('Unexpected detached MCP task')
    return outcome.result
  }

  public async callToolOrTask(args: CallToolArgs): Promise<RuntimeToolOutcome> {
    return this.runToolInvocation({ ...args, server: this.getServerById(args.serverId) }, 'task')
  }

  private async finalizeToolResult(
    server: McpServer,
    name: string,
    toolCallId: string,
    response: CallToolResult,
    appResourceUri: string | undefined,
    onAppResult?: (reference: McpAppReference) => void
  ): Promise<CallToolResult> {
    if (response.isError) {
      getServerLogger(server).warn('MCP tool returned an error', {
        operation: 'mcp.tools.call',
        failure: { source: 'tool', kind: 'expected', reason: 'tool_result_error', outcome: 'failed' }
      })
      return response
    }
    this._onToolSucceeded.fire(server)
    if (appResourceUri) {
      onAppResult?.({
        serverId: server.id,
        toolName: name,
        serverKey: this.getServerKey(server),
        resourceUri: appResourceUri
      })
    }
    return clampToolResultImages(response, getServerLogger(server, { tool: name, callId: toolCallId }))
  }

  private async runToolInvocation(
    {
      server,
      name,
      args,
      audience,
      onAppResult,
      mount,
      callId,
      scope,
      signal,
      onProgress,
      interactionContext,
      timeoutOverride,
      onDesktopElicitation
    }: RuntimeCallToolArgs,
    mode: 'complete' | 'task'
  ): Promise<RuntimeToolOutcome> {
    const toolCallId = callId || uuidv4()
    const registrationKey = toolCallKey(toolCallId, scope)
    const controller = new AbortController()
    if (isHostedMcpServer(server) && (!mount || audience !== 'model'))
      throw new McpConfigurationError('Hosted MCP requires an Agent mount')
    if (mount && (mount.serverId !== server.id || !mount.current(name)))
      throw new McpConfigurationError('Invalid MCP mount')
    const effectiveSignal = AbortSignal.any([
      controller.signal,
      ...(signal ? [signal] : []),
      ...(mount ? [mount.scope.signal] : [])
    ])
    const activeCall = { serverId: server.id, controller }
    const activeCalls = this.activeToolCalls.get(registrationKey) ?? new Set<ActiveToolCall>()
    activeCalls.add(activeCall)
    this.activeToolCalls.set(registrationKey, activeCalls)

    const run = async (): Promise<RuntimeToolOutcome> => {
      try {
        if (effectiveSignal.aborted) throw getAbortReason(effectiveSignal)

        let normalizedArgs = args
        if (typeof normalizedArgs === 'string') {
          if (!normalizedArgs.trim()) normalizedArgs = {}
          else {
            try {
              normalizedArgs = JSON.parse(normalizedArgs)
            } catch (error) {
              throw new McpConfigurationError(`Invalid JSON tool arguments for ${name}: ${(error as Error).message}`)
            }
          }
        }

        const checkDispatch = this.bindDispatch(server, name)

        getServerLogger(server, { tool: name, callId: toolCallId }).debug('Calling tool', {
          args: redactSensitive(normalizedArgs)
        })
        const check = () => {
          effectiveSignal.throwIfAborted()
          if (mount && !mount.current(name)) throw new McpConfigurationError('Hosted MCP mount expired')
          checkDispatch()
        }
        const resolvedHost: McpInteractionContext | undefined = mount
          ? {
              ...this.resolveInteractionContext(server.id, {
                sessionId: mount.scope.sessionId,
                agentId: mount.scope.agentId,
                requestId: toolCallId,
                ...(interactionContext?.requestElicitation
                  ? { requestElicitation: interactionContext.requestElicitation }
                  : {}),
                ...(interactionContext?.elicitationCapabilities
                  ? { elicitationCapabilities: interactionContext.elicitationCapabilities }
                  : {})
              }),
              roots: mount.roots,
              requestRoots: async () => {
                check()
                return true
              },
              checkTool: (actual, input) => {
                if (actual !== name || !isDeepStrictEqual(input ?? {}, normalizedArgs ?? {}))
                  throw new McpConfigurationError('Hosted MCP tool request changed')
                check()
              }
            }
          : this.resolveInteractionContext(server.id, { ...interactionContext, requestId: toolCallId })
        let host = resolvedHost
        // Desktop agent sessions resolve elicitation here rather than through the gateway caller.
        if (onDesktopElicitation && resolvedHost?.requestElicitation && !interactionContext?.requestElicitation) {
          const requestElicitation = resolvedHost.requestElicitation
          host = {
            ...resolvedHost,
            requestElicitation: async (request, requestSignal) => {
              const finish = onDesktopElicitation()
              try {
                return await requestElicitation(request, requestSignal)
              } finally {
                finish()
              }
            }
          }
        }
        const connection = await this.getOrCreateConnection(server, host ?? null, effectiveSignal)
        let appResourceUri: string | undefined
        if (audience) {
          const definition = (await connection.listTools('use', effectiveSignal)).find((tool) => tool.name === name)
          if (!definition || !isMcpToolVisibleTo(definition, audience)) {
            throw new McpConfigurationError(`MCP tool is unavailable to the ${audience}: ${name}`)
          }
          if (!mount && onAppResult) appResourceUri = getMcpAppResourceUri(definition)
          effectiveSignal.throwIfAborted()
        }
        const policy = resolveMcpRequestOptions(server)
        const callOptions: McpCallToolOptions = {
          signal: effectiveSignal,
          timeoutMs: timeoutOverride?.timeoutMs ?? policy.timeout,
          resetTimeoutOnProgress: timeoutOverride?.resetTimeoutOnProgress ?? policy.resetTimeoutOnProgress,
          maxTotalTimeoutMs: timeoutOverride?.maxTotalTimeoutMs ?? policy.maxTotalTimeout,
          interactionContext: host,
          onProgress: (progress, total) => {
            const update: Progress = { progress, ...(total === undefined ? {} : { total }) }
            application.get('IpcApiService').broadcastToType(WindowType.Main, 'mcp.tool.call_progress', {
              callId: toolCallId,
              ...(host?.topicId ? { topicId: host.topicId } : {}),
              progress: progress / (total || 1)
            })
            try {
              onProgress?.(update)
            } catch (error) {
              getServerLogger(server, { tool: name, callId: toolCallId }).warn('Progress listener threw', { error })
            }
          },
          onTaskStatus: (task) => {
            if (!task.statusMessage) return
            application.get('IpcApiService').broadcastToType(WindowType.Main, 'mcp.tool.call_progress', {
              callId: toolCallId,
              ...(host?.topicId ? { topicId: host.topicId } : {}),
              progress: -1,
              statusMessage: task.statusMessage
            })
          }
        }

        // Connection setup and discovery can outlive the grant used to start the request.
        check()
        const outcome =
          mode === 'task'
            ? await connection.callToolOrTask(name, normalizedArgs, callOptions)
            : ({ kind: 'complete', result: await connection.callTool(name, normalizedArgs, callOptions) } as const)
        if (mount) check()
        if (outcome.kind === 'task') {
          if (!mount) return outcome
          const identity = this.getTaskServerIdentity(server.id)
          if (!identity || this.connections.get(this.getServerKey(server)) !== connection)
            throw new McpConfigurationError('Hosted MCP task connection expired')
          return { ...outcome, issuingServerKey: identity.serverKey }
        }
        const result = await this.finalizeToolResult(
          server,
          name,
          toolCallId,
          outcome.result,
          appResourceUri,
          onAppResult
        )
        if (mount) check()
        return { kind: 'complete', result }
      } catch (error) {
        this.logFailure(server, 'mcp.tools.call', error, effectiveSignal)
        this.recordAuthorizationChallenge(server, error)
        throw error
      } finally {
        const registered = this.activeToolCalls.get(registrationKey)
        registered?.delete(activeCall)
        if (registered?.size === 0) this.activeToolCalls.delete(registrationKey)
      }
    }

    const tracedInput = {
      server: { id: server.id, name: server.name, type: server.type, description: server.description },
      name,
      args
    }
    return withSpanFunc(
      `${server.name}.${name}`,
      'MCP',
      // oxlint-disable-next-line no-unused-vars
      (_recorded: typeof tracedInput) => run(),
      [tracedInput]
    )
  }

  public getTaskServerIdentity(serverId: string): { id: string; name: string; serverKey: string } | null {
    try {
      const server = this.getServerById(serverId)
      const key = this.getServerKey(server)
      if (!isHostedMcpServer(server)) return { id: server.id, name: server.name, serverKey: key }
      // An in-process store dies with its connection, even when the plugin version stays the same.
      const generation = this.connectionGenerations.get(key)
      if (!generation || !this.connections.has(key)) return null
      return { id: server.id, name: server.name, serverKey: JSON.stringify([key, generation]) }
    } catch (error) {
      if (error instanceof VaultLockedError) throw error
      return null
    }
  }

  public async validateAndClampTaskToolResult(
    serverId: string,
    toolName: string,
    response: CallToolResult,
    signal?: AbortSignal
  ): Promise<CallToolResult> {
    if (!response.isError) {
      try {
        const server = this.getServerById(serverId)
        const connection = this.connections.get(this.getServerKey(server))
        await connection?.validateToolResultOutput?.(toolName, response, signal ?? AbortSignal.timeout(10_000))
        this._onToolSucceeded.fire(server)
      } catch (error) {
        if (!(error instanceof Error && error.message.includes('not found'))) {
          throw error
        }
      }
    }
    return this.clampTaskToolResult(serverId, toolName, response)
  }

  private async clampTaskToolResult(
    serverId: string,
    toolName: string,
    response: CallToolResult
  ): Promise<CallToolResult> {
    if (response.isError) return response
    try {
      const server = this.getServerById(serverId)
      return await clampToolResultImages(response, getServerLogger(server, { tool: toolName }))
    } catch {
      return response
    }
  }

  public resolveTaskInteractionContext(
    serverId: string,
    context?: McpInteractionContext
  ): McpInteractionContext | undefined {
    return this.resolveInteractionContext(serverId, context)
  }

  public async subscribeTaskNotifications(serverId: string, taskIds: string[]): Promise<void> {
    try {
      const server = this.getServerById(serverId)
      const connection = this.connections.get(this.getServerKey(server))
      await connection?.subscribeTaskNotifications?.(taskIds)
    } catch {
      // Server may have disconnected cleanly; polling fallback stays active.
    }
  }

  private async getVerifiedTaskConnection(
    server: McpServer,
    host: McpInteractionContext | null,
    expectedServerKey: string | undefined,
    signal?: AbortSignal
  ): Promise<McpConnection> {
    if (isHostedMcpServer(server)) {
      const connection = this.connections.get(this.getServerKey(server))
      if (
        !server.isActive ||
        !connection ||
        !expectedServerKey ||
        this.getTaskServerIdentity(server.id)?.serverKey !== expectedServerKey
      )
        throw new McpConfigurationError('Hosted MCP task connection expired')
      signal?.throwIfAborted()
      return connection
    }
    if (expectedServerKey !== undefined && this.getServerKey(server) !== expectedServerKey) {
      throw new McpConfigurationError(`MCP server "${server.name}" configuration changed before task dispatch`)
    }
    const connection = await this.getOrCreateConnection(server, host, signal)
    if (expectedServerKey !== undefined) {
      const current = this.getServerById(server.id)
      if (!current.isActive || this.getServerKey(current) !== expectedServerKey) {
        throw new McpConfigurationError(`MCP server "${server.name}" changed or was disabled while connecting`)
      }
    }
    return connection
  }

  public async getTask(
    serverId: string,
    taskId: string,
    options?: { signal?: AbortSignal; interactionContext?: McpInteractionContext; expectedServerKey?: string }
  ): Promise<DetailedTask> {
    const server = this.getServerById(serverId)
    const policy = resolveMcpRequestOptions(server)
    const host = this.resolveInteractionContext(server.id, options?.interactionContext)
    return this.runRequest(
      server,
      'mcp.tasks.get',
      async () =>
        (
          await this.getVerifiedTaskConnection(server, host ?? null, options?.expectedServerKey, options?.signal)
        ).getTask(taskId, {
          signal: options?.signal ?? new AbortController().signal,
          timeoutMs: policy.timeout,
          interactionContext: host
        }),
      options?.signal
    )
  }

  public async updateTask(
    serverId: string,
    taskId: string,
    inputResponses: Record<string, unknown>,
    options?: { signal?: AbortSignal; interactionContext?: McpInteractionContext; expectedServerKey?: string }
  ): Promise<void> {
    const server = this.getServerById(serverId)
    const policy = resolveMcpRequestOptions(server)
    const host = this.resolveInteractionContext(server.id, options?.interactionContext)
    await this.runRequest(
      server,
      'mcp.tasks.update',
      async () =>
        (
          await this.getVerifiedTaskConnection(server, host ?? null, options?.expectedServerKey, options?.signal)
        ).updateTask(taskId, inputResponses, {
          signal: options?.signal ?? new AbortController().signal,
          timeoutMs: policy.timeout,
          interactionContext: host
        }),
      options?.signal
    )
  }

  public async cancelTask(
    serverId: string,
    taskId: string,
    options?: { signal?: AbortSignal; expectedServerKey?: string }
  ): Promise<void> {
    const server = this.getServerById(serverId)
    const policy = resolveMcpRequestOptions(server)
    await this.runRequest(
      server,
      'mcp.tasks.cancel',
      async () =>
        (await this.getVerifiedTaskConnection(server, null, options?.expectedServerKey, options?.signal)).cancelTask(
          taskId,
          {
            signal: options?.signal ?? new AbortController().signal,
            timeoutMs: policy.timeout
          }
        ),
      options?.signal
    )
  }

  public async fulfillTaskInputRequests(
    serverId: string,
    inputRequests: Record<string, unknown>,
    options: { signal: AbortSignal; interactionContext?: McpInteractionContext; expectedServerKey?: string }
  ): Promise<Record<string, unknown>> {
    const server = this.getServerById(serverId)
    const policy = resolveMcpRequestOptions(server)
    const host = this.resolveInteractionContext(server.id, options.interactionContext)
    return this.runRequest(
      server,
      'mcp.tasks.input',
      async () =>
        (
          await this.getVerifiedTaskConnection(server, host ?? null, options.expectedServerKey, options.signal)
        ).fulfillTaskInputRequests(inputRequests, {
          signal: options.signal,
          timeoutMs: policy.timeout,
          interactionContext: host
        }),
      options.signal
    )
  }

  public async forwardRequest(
    serverId: string,
    method: McpForwardMethod,
    params: Record<string, unknown>,
    options: Pick<McpForwardOptions, 'signal' | 'capabilities' | 'onProgress' | 'callerKey'> & {
      timeoutOverride?: McpTimeoutOverride
    }
  ): Promise<McpForwardResult> {
    const server = this.getServerById(serverId)
    if (isHostedMcpServer(server)) throw new McpConfigurationError('Hosted MCP requires an Agent mount')
    const checkDispatch = method === 'tools/call' ? this.bindDispatch(server, String(params.name)) : undefined
    const policy = resolveMcpRequestOptions(server)
    const { timeoutOverride, ...forwardOptions } = options
    const result = await this.runRequest(
      server,
      'mcp.forward',
      async () => {
        const connection = await this.getOrCreateConnection(server, null, options.signal)
        checkDispatch?.()
        options.signal.throwIfAborted()
        return connection.forwardRequest(method, params, {
          ...forwardOptions,
          timeoutMs: timeoutOverride?.timeoutMs ?? policy.timeout,
          resetTimeoutOnProgress: timeoutOverride?.resetTimeoutOnProgress ?? policy.resetTimeoutOnProgress,
          maxTotalTimeoutMs: timeoutOverride?.maxTotalTimeoutMs ?? policy.maxTotalTimeout
        })
      },
      options.signal
    )
    if (method === 'tools/call' && !isInputRequiredResult(result) && 'content' in result) {
      return clampToolResultImages(result as CallToolResult, getServerLogger(server))
    }
    return result
  }

  public async listPrompts(
    serverId: string,
    cacheMode: CacheMode = 'use',
    mount?: HostedMount,
    signal?: AbortSignal
  ): Promise<McpPrompt[]> {
    const server = this.getServerById(serverId)
    if (isHostedMcpServer(server) && !mount) return []
    try {
      signal = mountedSignal(server, mount, signal)
      const prompts = await (await this.getOrCreateConnection(server, null, signal)).listPrompts(cacheMode, signal)
      if (mount) mountedSignal(server, mount)
      return prompts.map((prompt) => ({
        ...prompt,
        id: `p${crypto.randomUUID()}`,
        serverId: server.id,
        serverName: server.name
      }))
    } catch (error) {
      this.logFailure(server, 'mcp.prompts.list', error, signal)
      return []
    }
  }

  @TraceMethod({ spanName: 'getPrompt', tag: 'mcp' })
  public async getPrompt({
    serverId,
    name,
    args,
    signal,
    interactionContext,
    mount
  }: {
    serverId: string
    name: string
    args?: Record<string, string>
    signal?: AbortSignal
    interactionContext?: McpInteractionContext
    mount?: HostedMount
  }): Promise<GetPromptResult> {
    const server = this.getServerById(serverId)
    signal = mountedSignal(server, mount, signal)
    const policy = resolveMcpRequestOptions(server)
    const host = mount ? undefined : this.resolveInteractionContext(server.id, interactionContext)
    return this.runRequest(
      server,
      'mcp.prompts.get',
      async () => {
        const connection = await this.getOrCreateConnection(server, host ?? null, signal)
        if (mount) {
          if (!(await connection.listPrompts('use', signal)).some((entry) => entry.name === name))
            throw new McpConfigurationError('MCP prompt is not published')
          mountedSignal(server, mount)
        }
        const result = await connection.getPrompt(name, args, {
          signal: signal ?? new AbortController().signal,
          timeoutMs: policy.timeout,
          resetTimeoutOnProgress: policy.resetTimeoutOnProgress,
          maxTotalTimeoutMs: policy.maxTotalTimeout,
          interactionContext: host
        })
        if (mount) mountedSignal(server, mount)
        return result
      },
      signal
    )
  }

  private async withSkillConnection<T>(
    serverId: string,
    mount: HostedMount | undefined,
    signal: AbortSignal | undefined,
    run: (connection: McpConnection, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const server = this.getServerById(serverId)
    if (!server.isActive) throw new Error('MCP server is disabled')
    signal = mountedSignal(server, mount, signal)
    const key = this.getServerKey(server)
    const connection = await this.getOrCreateConnection(server, null, signal)
    const requestSignal = signal ?? new AbortController().signal
    requestSignal.throwIfAborted()
    if (mount) mountedSignal(server, mount)
    const result = await run(connection, requestSignal)
    if (mount) mountedSignal(server, mount)
    requestSignal.throwIfAborted()
    const current = this.getServerById(serverId)
    if (!current.isActive || this.getServerKey(current) !== key || this.connections.get(key) !== connection)
      throw new Error('MCP skill request was invalidated')
    return result
  }

  public async listSkills(serverId: string, signal?: AbortSignal, mount?: HostedMount): Promise<McpSkillEntry[]> {
    const server = this.getServerById(serverId)
    return this.withSkillConnection(serverId, mount, signal, async (connection, requestSignal) =>
      (await connection.listSkills({ signal: requestSignal, timeoutMs: resolveMcpRequestOptions(server).timeout })).map(
        (skill) => ({ ...skill, serverId, serverName: server.name })
      )
    )
  }

  public async getSkill(
    serverId: string,
    uri: string,
    signal?: AbortSignal,
    mount?: HostedMount
  ): Promise<McpSkillEntry> {
    const server = this.getServerById(serverId)
    return this.withSkillConnection(serverId, mount, signal, async (connection, requestSignal) => ({
      ...(await connection.getSkill(uri, {
        signal: requestSignal,
        timeoutMs: resolveMcpRequestOptions(server).timeout
      })),
      serverId,
      serverName: server.name
    }))
  }

  private async listResourceEntries<T>(
    serverId: string,
    operation: string,
    list: (connection: McpConnection, signal?: AbortSignal) => Promise<T[]>,
    mount?: HostedMount,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted()
    const server = this.getServerById(serverId)
    if (!server.isActive || (isHostedMcpServer(server) && !mount)) return []
    signal = mountedSignal(server, mount, signal)
    try {
      const entries = await list(await this.getOrCreateConnection(server, null, signal), signal)
      if (mount) mountedSignal(server, mount)
      signal?.throwIfAborted()
      return entries.map((entry) => ({ ...entry, serverId: server.id, serverName: server.name }))
    } catch (error) {
      // Disabling a server closes the connection while capability reads can still be pending.
      let current: McpServer | undefined
      try {
        current = this.getServerById(serverId)
      } catch {
        // Preserve the original request failure if the server can no longer be read.
      }
      if (!signal?.aborted && current && !current.isActive) return []
      this.logFailure(server, operation, error, signal)
      throw error
    }
  }

  public async listResourceTemplates(
    serverId: string,
    cacheMode: CacheMode = 'use',
    signal?: AbortSignal,
    mount?: HostedMount
  ) {
    return this.listResourceEntries(
      serverId,
      'mcp.resources.templates',
      async (connection, signal) => {
        const templates = await connection.listResourceTemplates(cacheMode, signal)
        return mount ? templates.filter(publicTemplate) : templates
      },
      mount,
      signal
    )
  }

  public async listResources(
    serverId: string,
    cacheMode: CacheMode = 'use',
    signal?: AbortSignal,
    mount?: HostedMount
  ): Promise<McpResource[]> {
    return this.listResourceEntries(
      serverId,
      'mcp.resources.list',
      async (connection, signal) => {
        const entries = await connection.listResources(cacheMode, signal)
        if (!mount || !entries.length) return entries
        const templates = await connection.listResourceTemplates(cacheMode, signal)
        return entries.filter(({ uri }) => publicResource(uri) && !isSkillFile(uri, templates))
      },
      mount,
      signal
    )
  }

  @TraceMethod({ spanName: 'getResource', tag: 'mcp' })
  public async getResource({
    serverId,
    uri,
    signal,
    interactionContext,
    mount,
    beforeRead,
    audience,
    cacheMode = 'use'
  }: {
    serverId: string
    uri: string
    signal?: AbortSignal
    interactionContext?: McpInteractionContext
    mount?: HostedMount
    beforeRead?: () => void
    audience?: McpToolAudience
    cacheMode?: CacheMode
  }): Promise<{ contents: McpResource[] }> {
    const server = this.getServerById(serverId)
    const policy = resolveMcpRequestOptions(server)
    signal = mountedSignal(server, mount, signal)
    const host = mount ? undefined : this.resolveInteractionContext(server.id, interactionContext)
    const requestSignal = signal ?? new AbortController().signal
    const result = await this.runRequest(
      server,
      'mcp.resources.read',
      async () => {
        const checkDispatch = audience === 'model' ? this.bindDispatch(server, 'resources/read') : undefined
        const connection = await this.getOrCreateConnection(server, host ?? null, requestSignal)
        if (mount) {
          if (!beforeRead) await requirePublishedResource(connection, uri, requestSignal)
          mountedSignal(server, mount)
        }
        beforeRead?.()
        checkDispatch?.()
        requestSignal.throwIfAborted()
        return connection.readResource(uri, mount ? 'refresh' : cacheMode, {
          signal: requestSignal,
          timeoutMs: policy.timeout,
          resetTimeoutOnProgress: policy.resetTimeoutOnProgress,
          maxTotalTimeoutMs: policy.maxTotalTimeout,
          interactionContext: host
        })
      },
      requestSignal
    )
    if (mount) {
      mountedSignal(server, mount)
      if (result.contents.some((content) => content.uri !== uri))
        throw new McpConfigurationError('Hosted resource URI mismatch')
    }
    return {
      contents: result.contents.map((content) => ({
        ...content,
        name: content.uri,
        serverId: server.id,
        serverName: server.name
      }))
    }
  }

  /** Starts an interactive OAuth sign-in flow only when explicitly requested by the user. */
  public async authorizeServer(serverId: string, windowId?: string): Promise<void> {
    const server = this.getServerById(serverId)
    if (!server.isActive) {
      this.setServerStatus(server.id, 'disabled')
      throw new McpConfigurationError(`MCP server ${server.name} is disabled`)
    }
    const serverKey = this.getServerKey(server)
    const scopeChallenge = this.pendingScopeChallenges.get(serverKey)
    const closing = this.closeConnectionsForServer(server.id)
    const closeGeneration = this.serverCloseGenerations.get(server.id)
    await closing

    const isSuperseded = (): boolean =>
      this.stopping ||
      this.isStopped ||
      this.isDestroyed ||
      this.removedServerIds.has(server.id) ||
      this.serverCloseGenerations.get(server.id) !== closeGeneration

    const revalidateActiveServer = (): McpServer | null => {
      if (isSuperseded()) return null
      let latest: McpServer
      try {
        latest = this.getServerById(serverId)
      } catch {
        return null
      }
      if (!latest.isActive) {
        this.setServerStatus(latest.id, 'disabled')
        return null
      }
      if (this.getServerKey(latest) !== serverKey) return null
      return latest
    }

    const currentServer = revalidateActiveServer()
    if (!currentServer) return

    this.connectFailures.delete(serverKey)
    if (scopeChallenge && this.supportsOAuth(currentServer)) {
      this.setServerStatus(currentServer.id, 'connecting')
      const controller = new AbortController()
      this.pendingConnectionControllers.set(serverKey, controller)
      const authorization = (async () => {
        try {
          await authorizeExternalMcpScope({
            server: resolveBuiltinExternalMcpServer(currentServer),
            oauthCoordinator: this.oauthCoordinator,
            authorizationWindowId: windowId,
            requiredScope: scopeChallenge.requiredScope,
            resourceMetadataUrl: scopeChallenge.resourceMetadataUrl,
            onAuthorizationStarted: (info) => {
              if (!controller.signal.aborted && !isSuperseded()) {
                this.handleAuthorizationStarted(currentServer.id, info)
              }
            },
            signal: controller.signal,
            log: {
              info: (message, data) => getServerLogger(currentServer).info(message, { data }),
              warn: (message, data) => getServerLogger(currentServer).warn(message, { data }),
              stdio: () => undefined
            }
          })
          if (!isSuperseded() && revalidateActiveServer()) {
            this.pendingScopeChallenges.delete(serverKey)
          }
        } catch (error) {
          this.logFailure(currentServer, 'mcp.authorize', error, controller.signal)
          if (!isSuperseded()) {
            this.setServerStatus(currentServer.id, 'error', error)
            throw error
          }
        } finally {
          if (this.pendingConnectionControllers.get(serverKey) === controller) {
            this.pendingConnectionControllers.delete(serverKey)
          }
        }
      })().finally(() => {
        if (this.pendingAuthorizations.get(serverKey) === authorization) {
          this.pendingAuthorizations.delete(serverKey)
        }
      })
      this.pendingAuthorizations.set(serverKey, authorization)
      await authorization
    }

    const nextServer = revalidateActiveServer()
    if (!nextServer) return
    await this.getOrCreateConnection(nextServer, {
      ...(windowId ? { windowId } : {}),
      allowInteractiveAuthorization: true
    })
    if (isSuperseded()) return
    await application.get('McpCatalogService').refreshTools(nextServer.id)
  }

  /** Abandons a pending browser authorization; the server stays in error until an explicit retry. */
  public cancelAuthorization(serverId: string): void {
    const reason = new UnauthorizedError(t('settings.mcp.oauth.cancelled'))
    for (const [key, controller] of this.pendingConnectionControllers) {
      if (this.isServerKeyForId(key, serverId)) controller.abort(reason)
    }
  }

  /** Delivers a manually pasted OAuth callback URL to the pending authorization flow. */
  public submitOAuthCallback(serverId: string, callbackUrl: string): void {
    const submit = this.activeOAuthCallbacks.get(serverId)
    if (!submit) {
      throw new Error(t('settings.mcp.oauth.callback.no_pending'))
    }
    submit(callbackUrl)
  }

  public async getServerVersion(
    serverId: string,
    options: { mode: 'connected-only' | 'connect' }
  ): Promise<string | null> {
    try {
      const server = this.getServerById(serverId)
      if (options.mode === 'connected-only') {
        return this.connections.get(this.getServerKey(server))?.serverVersion ?? null
      }
      return (await this.getOrCreateConnection(server, null)).serverVersion
    } catch (error) {
      logger.warn('Failed to read MCP server version', { serverId, error })
      return null
    }
  }

  public async abortTool(callId: string, scope?: string): Promise<boolean> {
    const key = toolCallKey(callId, scope)
    const activeCalls = this.activeToolCalls.get(key)
    if (!activeCalls) return false
    for (const active of activeCalls) active.controller.abort()
    this.activeToolCalls.delete(key)
    return true
  }

  public async runDesktopRequest<T>(
    windowId: string,
    requestId: string,
    run: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const key = toolCallKey(requestId, windowId)
    if (this.desktopRequests.has(key)) throw new Error('Duplicate MCP request identifier')
    const window = application.get('WindowManager').getWindow(windowId)
    if (!window) throw new Error('MCP request window is unavailable')
    const controller = new AbortController()
    const onClose = () => controller.abort()
    this.desktopRequests.set(key, controller)
    window.once('closed', onClose)
    try {
      return await run(controller.signal)
    } finally {
      controller.abort()
      window.removeListener('closed', onClose)
      this.desktopRequests.delete(key)
    }
  }

  public cancelDesktopRequest(windowId: string, requestId: string): void {
    this.desktopRequests.get(toolCallKey(requestId, windowId))?.abort()
    void this.resourceObservers.get(toolCallKey(requestId, windowId))?.()
  }

  private resolveInteractionContext(
    serverId: string,
    context?: McpInteractionContext
  ): McpInteractionContext | undefined {
    if (!context) return undefined
    if (context.sessionId) {
      let host: McpInteractionContext | undefined
      try {
        const sessionRuntime = application.get('AgentSessionRuntimeService')
        host =
          typeof sessionRuntime?.getMcpInteractionHost === 'function'
            ? sessionRuntime.getMcpInteractionHost(context.sessionId)
            : undefined
      } catch {
        host = undefined
      }
      if (!host) {
        return context.requestElicitation ? context : undefined
      }
      context = {
        ...context,
        ...host,
        ...(context.requestElicitation ? { requestElicitation: context.requestElicitation } : {}),
        ...(context.elicitationCapabilities ? { elicitationCapabilities: context.elicitationCapabilities } : {})
      }
    }
    if (!context.windowId || !context.topicId || context.requestElicitation) return context
    const host = context
    const authorize = (kind: 'elicitation' | 'sampling' | 'roots', payload: unknown, signal: AbortSignal) =>
      this.requestInteraction({
        serverId,
        windowId: host.windowId!,
        topicId: host.topicId!,
        sourceRequestId: host.requestId,
        kind,
        payload,
        signal
      })
    return {
      ...host,
      requestElicitation: async (request, signal) => {
        const response = await authorize('elicitation', request, signal)
        return ElicitResultSchema.parse({
          action: response.decision,
          ...(response.decision === 'accept' && request.params.mode !== 'url' ? { content: response.value ?? {} } : {})
        })
      },
      ...(host.model
        ? ({
            sample: async (request, signal) => {
              const response = await authorize('sampling', request, signal)
              if (response.decision !== 'accept') throw new Error(`MCP sampling ${response.decision}`)
              return application
                .get('AiService')
                .generateMcpSampling(UniqueModelIdSchema.parse(host.model), request, signal)
            }
          } satisfies Partial<McpInteractionContext>)
        : {}),
      ...(host.roots
        ? ({
            requestRoots: async (roots, signal) => (await authorize('roots', { roots }, signal)).decision === 'accept'
          } satisfies Partial<McpInteractionContext>)
        : {})
    }
  }

  public requestInteraction({
    serverId,
    sourceRequestId,
    windowId,
    topicId,
    kind,
    payload,
    signal,
    taskId,
    toolName,
    questionDigest
  }: {
    serverId: string
    sourceRequestId?: string
    windowId: WindowId
    topicId: string
    kind: 'elicitation' | 'sampling' | 'roots'
    payload: unknown
    signal: AbortSignal
    taskId?: string
    toolName?: string
    questionDigest?: string
  }): Promise<McpInteractionResponse> {
    const window = application.get('WindowManager').getWindow(windowId)
    if (!window) {
      return Promise.reject(new Error('MCP interaction rejected: the originating window is unavailable'))
    }

    const requestId = uuidv4()
    const server = this.getServerById(serverId)
    let validate: PendingInteraction['validate']
    if (kind === 'elicitation') {
      const request = InteractionElicitRequestSchema.parse(payload)
      if (request.params.mode !== 'url') {
        const validator = new CfWorkerJsonSchemaValidator().getValidator(request.params.requestedSchema)
        validate = (value) => validator(value).valid
      }
    }
    return new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort)
        this.pendingInteractions.delete(requestId)
        window.removeListener('closed', onWindowClosed)
        application.get('IpcApiService').send(windowId, 'mcp.interaction.ended', { requestId })
      }
      const finish = (response: McpInteractionResponse) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(response)
      }
      const fail = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      // The connection's request signal already carries the interaction deadline.
      const onAbort = () => fail(signal.reason)
      const onWindowClosed = () => fail(new Error('MCP interaction window closed'))

      this.pendingInteractions.set(requestId, { windowId, validate, resolve: finish, reject: fail, cleanup })
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      window.once('closed', onWindowClosed)
      application.get('IpcApiService').send(windowId, 'mcp.interaction.requested', {
        serverId: server.id,
        serverName: server.name,
        sourceRequestId,
        requestId,
        topicId,
        kind,
        payload,
        ...(taskId ? { taskId } : {}),
        ...(toolName ? { toolName } : {}),
        ...(questionDigest ? { questionDigest } : {})
      })
    })
  }

  public async respondInteraction(response: McpInteractionResponse, senderId: WindowId | null): Promise<boolean> {
    const pending = this.pendingInteractions.get(response.requestId)
    if (!pending || !senderId || pending.windowId !== senderId) return false
    if (response.decision === 'accept' && pending.validate && !pending.validate(response.value)) {
      throw new Error('MCP elicitation response does not satisfy the requested schema')
    }
    pending.resolve(response)
    return true
  }

  // A connection or catalog await can invalidate the original selection. Never upgrade it to a new grant.
  private bindDispatch(server: McpServer, name: string) {
    const key = this.getServerKey(server)
    const initial = mcpToolService.resolveExternal(server, { name })
    if (!server.isActive || !initial.enabled) throw new McpConfigurationError(`MCP tool is disabled: ${name}`)
    return () => {
      const current = this.getServerById(server.id)
      const live = mcpToolService.resolveExternal(current, { name })
      if (!current.isActive || !live.enabled || this.getServerKey(current) !== key)
        throw new McpConfigurationError(`MCP tool is disabled: ${name}`)
      if (initial.autoApprove && !live.autoApprove) throw new McpConfigurationError(`MCP approval changed: ${name}`)
    }
  }

  private abortActiveToolCalls(serverId?: string): void {
    for (const [key, activeCalls] of this.activeToolCalls) {
      for (const active of activeCalls) {
        if (!serverId || active.serverId === serverId) {
          active.controller.abort()
          activeCalls.delete(active)
        }
      }
      if (activeCalls.size === 0) this.activeToolCalls.delete(key)
    }
  }

  private cancelPendingInteractions(): void {
    for (const pending of this.pendingInteractions.values()) {
      pending.reject(new Error('MCP runtime stopped while waiting for interaction authorization'))
    }
  }

  private async waitForPendingConnections(): Promise<void> {
    await Promise.allSettled([...this.pendingConnections.values(), ...this.pendingAuthorizations.values()])
  }

  private async closeAllConnections(): Promise<void> {
    const keys = new Set([...this.connections.keys(), ...this.pendingConnectionClosures.keys()])
    await Promise.allSettled([...keys].map((key) => this.closeConnection(key)))
  }

  private async closeConnection(serverKey: string, expected?: McpConnection): Promise<void> {
    const pending = this.pendingConnectionClosures.get(serverKey)
    if (pending && 'closing' in pending) return pending.closing
    const connection = pending?.failed ?? this.connections.get(serverKey)
    if (!connection || (expected && connection !== expected)) return
    this.connections.delete(serverKey)
    this.connectionGenerations.delete(serverKey)
    const closing = Promise.resolve().then(async () => {
      try {
        await connection.close()
      } catch (error) {
        // Keep the detached transport available only to a later shutdown attempt.
        this.pendingConnectionClosures.set(serverKey, { failed: connection })
        throw error
      }
      this.pendingConnectionClosures.delete(serverKey)
      this.serverLogs.remove(serverKey)
    })
    this.pendingConnectionClosures.set(serverKey, { closing })
    return closing
  }

  private async closeConnectionsForServer(serverId: string): Promise<void> {
    forgetStdioLegacyHint(serverId)
    this.serverCloseGenerations.set(serverId, Symbol(serverId))
    this.activeOAuthCallbacks.delete(serverId)
    this.abortActiveToolCalls(serverId)
    for (const key of this.pendingProbes.keys()) {
      if (this.isServerKeyForId(key, serverId)) this.pendingProbes.delete(key)
    }
    for (const key of this.connectFailures.keys()) {
      if (this.isServerKeyForId(key, serverId)) this.connectFailures.delete(key)
    }
    for (const key of this.connectionVersionModes.keys()) {
      if (this.isServerKeyForId(key, serverId)) this.connectionVersionModes.delete(key)
    }
    for (const [key, controller] of this.pendingConnectionControllers) {
      if (!this.isServerKeyForId(key, serverId)) continue
      this.connectionGenerations.delete(key)
      controller.abort()
    }
    const pendingOperations: Promise<void>[] = []
    for (const [key, pending] of this.pendingConnections) {
      if (this.isServerKeyForId(key, serverId)) {
        pendingOperations.push(
          pending.then(
            () => undefined,
            () => undefined
          )
        )
      }
    }
    for (const [key, pending] of this.pendingAuthorizations) {
      if (this.isServerKeyForId(key, serverId)) {
        pendingOperations.push(pending.catch(() => undefined))
      }
    }
    if (pendingOperations.length) await Promise.all(pendingOperations)
    const keys = new Set([...this.connections.keys(), ...this.pendingConnectionClosures.keys()])
    await Promise.all(
      [...keys].filter((key) => this.isServerKeyForId(key, serverId)).map((key) => this.closeConnection(key))
    )
  }

  public async reconcilePluginServers(pluginId: string, changes?: PluginMcpChanges): Promise<void> {
    const servers = changes
      ? [...changes.createdIds, ...changes.updatedIds].map((id) => mcpServerService.getById(id))
      : mcpServerService.listBySourcePluginId(pluginId)
    mcpServerService.notifyAvailabilityChanged(
      servers.map((server) => server.id),
      'projected'
    )
    const locked = application.getExisting('VaultService')?.canAccessSecrets === false
    const updated = new Set(changes?.updatedIds)
    const pending: Promise<void>[] = []
    for (const server of servers) {
      if (isHostedMcpServer(server)) {
        application.get('McpCatalogService').clearSharedToolsCache(server.id)
        if (!this.hasActiveOrPendingServerState(server.id)) {
          this.setServerStatus(server.id, server.isActive && hostedRegistration(server) ? 'ready' : 'disabled')
        }
        continue
      }
      if (!server.isActive) {
        pending.push(this.stopInactiveServer(server.id))
        continue
      }
      if (locked) continue
      // Package files may change even when the launch command and connection key stay the same.
      const refresh = updated.has(server.id)
        ? this.restartServer(server.id, null)
        : application.get('McpCatalogService').refreshTools(server.id)
      void refresh.catch((error) => {
        logger.warn('Failed to refresh plugin MCP server', { pluginId, serverId: server.id, error })
      })
    }
    for (const { server, affectedAgentIds } of changes?.removed ?? []) {
      pending.push(
        this.cleanupRemovedServer(server).catch((error) => {
          logger.warn('Failed to clean up removed plugin MCP server', { pluginId, serverId: server.id, error })
        })
      )
      mcpServerService.notifyDeleted(server.id, affectedAgentIds)
    }
    await Promise.all(pending)
  }

  public async stopPluginStdioServers(pluginId: string): Promise<(string | undefined)[]> {
    const servers = mcpServerService.listBySourcePluginId(pluginId).filter((server) => server.type === 'stdio')
    await Promise.allSettled(servers.map((server) => this.stopServer(server.id)))
    return servers.map((server) => server.cwd)
  }

  private async stopInactiveServer(serverId: string): Promise<void> {
    try {
      await this.stopServer(serverId)
    } catch (error) {
      if (mcpServerService.getById(serverId).isActive) return
      logger.warn('Retrying inactive MCP server shutdown', { serverId, error })
      await this.stopServer(serverId).catch((retryError) =>
        logger.warn('Failed to stop inactive MCP server', { serverId, error: retryError })
      )
    }
  }

  public async removePluginServers(pluginId: string, commit: () => Promise<PluginMcpChanges>): Promise<void> {
    const servers = mcpServerService.listBySourcePluginId(pluginId)
    // Fence reconnection until all transports have closed and the installation transaction has committed.
    for (const server of servers) this.removedServerIds.add(server.id)
    let changes: PluginMcpChanges
    try {
      for (const server of servers) application.get('McpCatalogService').clearSharedToolsCache(server.id)
      for (const server of servers) await this.closeConnectionsForServer(server.id)
      changes = await commit()
    } catch (error) {
      for (const server of servers) this.removedServerIds.delete(server.id)
      await this.reconcilePluginServers(pluginId).catch((restoreError) => {
        logger.warn('Failed to restore MCP availability after uninstall rollback', { pluginId, error: restoreError })
      })
      throw error
    }
    await this.reconcilePluginServers(pluginId, changes)
  }

  public async stopServer(serverId: string): Promise<void> {
    const server = mcpServerService.getById(serverId)
    this.deleteScopeChallengesForServer(server.id)
    application.get('McpCatalogService').clearSharedToolsCache(server.id)
    await this.closeConnectionsForServer(server.id)
    this.setServerStatus(server.id, 'disabled')
  }

  private hasActiveOrPendingServerState(serverId: string): boolean {
    const keys = [
      ...this.connections.keys(),
      ...this.pendingConnections.keys(),
      ...this.pendingAuthorizations.keys(),
      ...this.pendingConnectionControllers.keys(),
      ...this.pendingProbes.keys()
    ]
    return keys.some((key) => this.isServerKeyForId(key, serverId))
  }

  /** Settle status after a change-triggered close when no newer generation owns the server. */
  private settleInvalidatedServerStatus(
    serverId: string,
    closeGeneration: symbol | undefined,
    hadInFlight: boolean
  ): void {
    if (this.stopping || this.isStopped || this.isDestroyed || this.removedServerIds.has(serverId)) return
    if (this.serverCloseGenerations.get(serverId) !== closeGeneration) return
    if (this.hasActiveOrPendingServerState(serverId)) return

    let latest: McpServer | undefined
    try {
      latest = mcpServerService.findByIdOrName(serverId)
    } catch {
      latest = undefined
    }

    if (!latest) {
      application.get('CacheService').deleteShared(mcpStatusCacheKey(serverId))
      return
    }
    if (!latest.isActive) {
      this.setServerStatus(serverId, 'disabled')
      return
    }
    const current = application.get('CacheService').getShared(mcpStatusCacheKey(serverId)) as
      | McpRuntimeStatus
      | undefined
    if (hadInFlight || current?.state === 'connecting' || current?.state === 'connected' || current?.authorizing) {
      this.setServerStatus(serverId, 'error', new Error(t('mcp.server.configuration_changed')))
    }
  }

  public async restartServer(serverId: string, requestContext?: McpInteractionContext | null): Promise<void> {
    const server = this.getServerById(serverId)
    const catalog = application.get('McpCatalogService')
    catalog.clearSharedToolsCache(server.id)
    const closing = this.closeConnectionsForServer(server.id)
    const closeGeneration = this.serverCloseGenerations.get(server.id)
    const superseded = () =>
      this.stopping ||
      this.isStopped ||
      this.isDestroyed ||
      this.removedServerIds.has(server.id) ||
      this.serverCloseGenerations.get(server.id) !== closeGeneration
    await closing
    catalog.clearSharedToolsCache(server.id)
    // A stop, disable or config change that closed the server while the old process exited supersedes this restart.
    if (superseded()) return
    try {
      await this.getOrCreateConnection(server, requestContext ?? null)
      if (superseded()) return
      await catalog.refreshTools(server.id)
      if (!superseded()) {
        this._onCatalogChanged.fire({ serverId: server.id, kind: 'prompts' })
        this._onCatalogChanged.fire({ serverId: server.id, kind: 'resources' })
      }
    } catch (error) {
      if (superseded()) return
      this.recordScopeChallenge(server, error)
      this.logFailure(server, 'mcp.restart', error)
      this.setServerStatus(server.id, 'error', error)
      throw error
    }
  }

  public async removeServer(serverId: string): Promise<void> {
    const server = this.getServerById(serverId)
    if (server.sourcePluginId) {
      throw new IpcError(
        IpcErrorCode.VALIDATION_FAILED,
        `MCP server "${server.name}" is managed by plugin "${server.sourcePluginId}" and must be removed by uninstalling the plugin`
      )
    }

    const inFlight = this.pendingRemovals.get(serverId)
    if (inFlight) return inFlight
    const removal = this.doRemoveServer(server).finally(() => this.pendingRemovals.delete(serverId))
    this.pendingRemovals.set(serverId, removal)
    return removal
  }

  private serverRowMayExist(serverId: string): boolean {
    try {
      return mcpServerService.list({ id: serverId }).items.length > 0
    } catch (error) {
      logger.warn(
        `Row-existence check failed for server ${serverId}; treating the row as still present`,
        error as Error
      )
      return true
    }
  }

  /**
   * Clean up connections, caches, and OAuth/DXT state for a server whose
   * database row has already been deleted inside an enclosing transaction.
   */
  public async cleanupRemovedServer(server: McpServer): Promise<void> {
    const alreadyClosed = this.removedServerIds.has(server.id)
    this.removedServerIds.add(server.id)
    try {
      if (!alreadyClosed) await this.closeConnectionsForServer(server.id)
    } finally {
      await this.cleanupPostRemovalCaches(server, true)
      await this.cleanupServerExternalState(server)
    }
  }

  private async doRemoveServer(server: McpServer): Promise<void> {
    const serverId = server.id
    this.removedServerIds.add(serverId)
    let rowDeleted = false
    try {
      await this.closeConnectionsForServer(server.id)
      mcpServerService.delete(serverId)
      rowDeleted = true
    } catch (error) {
      if (this.serverRowMayExist(serverId)) this.removedServerIds.delete(serverId)
      throw error
    } finally {
      await this.cleanupPostRemovalCaches(server, rowDeleted)
    }

    await this.cleanupServerExternalState(server)
  }

  private async cleanupPostRemovalCaches(server: McpServer, rowDeleted: boolean): Promise<void> {
    try {
      this.deleteScopeChallengesForServer(server.id)
      application.get('McpCatalogService').clearSharedToolsCache(server.id)
    } catch (error) {
      getServerLogger(server).error('Post-removal tools cache cleanup failed', error as Error)
    }
    try {
      if (rowDeleted) application.get('CacheService').deleteShared(mcpStatusCacheKey(server.id))
      else this.setServerStatus(server.id, 'disabled')
    } catch (error) {
      getServerLogger(server).error('Post-removal status cleanup failed', error as Error)
    }
  }

  private async deleteOAuthStorageIfUnreferenced(
    storageKey: string,
    excludeServerId: string | undefined,
    logServer: McpServer
  ): Promise<void> {
    try {
      const { items } = mcpServerService.list({})
      if (
        !items.some((item) => {
          if (item.id === excludeServerId || !item.baseUrl) return false
          const baseUrl = item.baseUrl.includes(MASKED_VAULT_SECRET)
            ? this.getServerById(item.id).baseUrl
            : item.baseUrl
          return Boolean(baseUrl && oauthStorageKey(baseUrl, item.oauth) === storageKey)
        })
      ) {
        await deleteOAuthStorage(storageKey, application.getPath('feature.mcp.oauth'))
      }
    } catch (error) {
      getServerLogger(logServer).error('Failed to clean OAuth storage', error as Error)
    }
  }

  private async cleanupServerExternalState(server: McpServer): Promise<void> {
    if (server.baseUrl) {
      await this.deleteOAuthStorageIfUnreferenced(oauthStorageKey(server.baseUrl, server.oauth), server.id, server)
    }

    if (server.dxtPath) {
      try {
        const targetDir = mcpPackageService.resolveCleanupDir(server.name, server.dxtPath)
        if (targetDir) {
          const targetKey = mcpPackageService.normalizePackageDirKey(targetDir)
          const { items } = mcpServerService.list({})
          const stillReferenced = items.some((item) => {
            if (item.id === server.id) return false
            const itemDir = mcpPackageService.resolveCleanupDir(item.name, item.dxtPath)
            return itemDir !== null && mcpPackageService.normalizePackageDirKey(itemDir) === targetKey
          })
          if (!stillReferenced) {
            mcpPackageService.cleanupPackageServer(server.name, server.dxtPath)
          }
        }
      } catch (error) {
        getServerLogger(server).error('Failed to clean package server directory', error as Error)
      }
    }
  }
}

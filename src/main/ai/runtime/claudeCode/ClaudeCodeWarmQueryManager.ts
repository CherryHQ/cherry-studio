import { createHash } from 'node:crypto'

import type { Options, WarmQuery } from '@anthropic-ai/claude-agent-sdk'

import { application } from '@application'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { claudeBranchQueryIdentity, prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { deriveRootSpanId } from '@shared/data/types/trace'

import type { AgentNotificationContext } from '../agentMcpServers'
import type { AgentSessionUsageCapture } from '../types'
import {
  createClaudeCodeProcessDiagnostics,
  createSpawnClaudeCodeProcess,
  spawnClaudeCodeProcess
} from './ClaudeCodeProcessManager'
import type { ClaudeCodeProcessDiagnostics } from './processExitDiagnostics'
import { resolveClaudeConfigDirectory } from './queryOptions'

const logger = loggerService.withContext('ClaudeCodeWarmQueryManager')
const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000

type WarmQueryEntry = {
  usageId?: string
  resumeToken?: string
  signature: string
  promise: Promise<WarmQuery | undefined>
  closePromise?: Promise<void>
  usageCapture?: AgentSessionUsageCapture
  processDiagnostics: ClaudeCodeProcessDiagnostics
  idleTimer?: ReturnType<typeof setTimeout>
}

export interface WarmQueryRequest {
  key: string
  options: Options
  initializeTimeoutMs?: number
  /** Spawn-frozen connection identity used to reject stale warm processes. */
  connectionRebuildSignature?: string
  /**
   * Rotation-insensitive identity of the auth/header material the options were built with (e.g. a
   * hash of the provider's enabled key SET and custom headers). The raw rotated key is stripped from
   * the signature — `getRotatedApiKey` advances per build, so prewarm/consume would otherwise never
   * match on multi-key providers — while this fingerprint keeps the signature sensitive to the
   * underlying connection material actually changing.
   */
  credentialsFingerprint?: string
  /** Capture policy for the credentials and route that actually started this warm process. */
  usageCapture?: AgentSessionUsageCapture
  /**
   * Effective knowledge scope (binding, else composer selection) baked into cherry-tools at startup.
   * It is signature material precisely because it is frozen here: a warm query built for one scope
   * must not be consumed by a turn that needs another. Prewarm runs with no composer selection, so a
   * prewarmed entry carries binding-only scope and deliberately misses for a scoped turn.
   */
  knowledgeBaseIds?: readonly string[]
  /** Notification authority is baked into Cherry's in-process MCP server at startup. */
  notificationContext?: AgentNotificationContext
}

export interface ConsumedWarmQuery {
  warmQuery: WarmQuery
  usageCapture?: AgentSessionUsageCapture
  processDiagnostics: ClaudeCodeProcessDiagnostics
}

export function stripWarmQueryOptions(options: Options): Options {
  const {
    // oxlint-disable-next-line no-unused-vars
    abortController: _abortController,
    ...rest
  } = options
  return rest
}

function normalizeForSignature(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' ? '[function]' : value
  }
  if (typeof value === 'function') return '[function]'
  if (seen.has(value)) return '[circular]'
  seen.add(value)

  if (Array.isArray(value)) {
    return value.map((item) => normalizeForSignature(item, seen))
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))

  return Object.fromEntries(entries.map(([key, item]) => [key, normalizeForSignature(item, seen)]))
}

/**
 * Replace each MCP server's live `instance` (a circular `McpServer` SDK object)
 * with a stable `{ type, name }` descriptor so the signature is built from a
 * serializable subset instead of deep-normalizing the live SDK object graph.
 */
function sanitizeMcpServersForSignature(mcpServers: Options['mcpServers']): unknown {
  if (!mcpServers || typeof mcpServers !== 'object') return mcpServers
  const sanitized: Record<string, unknown> = {}
  for (const [key, config] of Object.entries(mcpServers)) {
    if (config && typeof config === 'object' && 'instance' in config) {
      const rest = { ...(config as Record<string, unknown>) }
      delete rest.instance
      sanitized[key] = rest
    } else {
      sanitized[key] = config
    }
  }
  return sanitized
}

const ROTATING_CREDENTIAL_ENV_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const
const HASHED_CREDENTIAL_ENV_KEYS = ['ANTHROPIC_CUSTOM_HEADERS'] as const

/**
 * Remove rotating API keys and hash custom headers in the signature source WITHOUT mutating the
 * caller's options. Header changes must invalidate a parked query, but their potentially-secret raw
 * values must not be retained in the in-memory signature.
 */
function sanitizeSensitiveEnvForSignature(options: Options): Options {
  const env = options.env
  const hasSensitiveEnv =
    env &&
    (ROTATING_CREDENTIAL_ENV_KEYS.some((key) => key in env) || HASHED_CREDENTIAL_ENV_KEYS.some((key) => key in env))
  if (!env || !hasSensitiveEnv) return options

  const cleanedEnv = { ...env }
  for (const key of ROTATING_CREDENTIAL_ENV_KEYS) delete cleanedEnv[key]
  for (const key of HASHED_CREDENTIAL_ENV_KEYS) {
    const value = cleanedEnv[key]
    if (value !== undefined) {
      cleanedEnv[key] = createHash('sha256').update(value).digest('hex')
    }
  }
  return { ...options, env: cleanedEnv }
}

export function createClaudeCodeWarmQuerySignature(
  options: Options,
  credentialsFingerprint?: string,
  knowledgeBaseIds: readonly string[] = [],
  notificationContext?: AgentNotificationContext,
  connectionRebuildSignature?: string
): string {
  const stripped = sanitizeSensitiveEnvForSignature(stripWarmQueryOptions(options))
  const signatureSource = stripped.mcpServers
    ? { ...stripped, mcpServers: sanitizeMcpServersForSignature(stripped.mcpServers) }
    : stripped
  return JSON.stringify({
    options: normalizeForSignature(signatureSource),
    credentials: credentialsFingerprint ?? null,
    knowledgeBaseIds: [...knowledgeBaseIds].sort(),
    notificationContext: notificationContext ?? null,
    connectionRebuildSignature: connectionRebuildSignature ?? null
  })
}

@Injectable('ClaudeCodeWarmQueryManager')
@ServicePhase(Phase.WhenReady)
// Warm queries spawn CLI children through ClaudeCodeProcessManager. Declaring it keeps that owner
// stopping LAST, so its sweep runs after these entries are disposed — do not drop it as unused.
@DependsOn(['ClaudeCodeProcessManager', 'AgentWorkspaceStorageService'])
export class ClaudeCodeWarmQueryManager extends BaseService {
  private readonly entries = new Map<string, WarmQueryEntry>()
  private readonly preparingSessions = new Map<string, Set<Promise<void>>>()
  private readonly preparingTokens = new Map<string, Set<string>>()
  private readonly closingQueries = new Map<string, Set<Promise<void>>>()
  private readonly closingEntries = new Map<string, Set<WarmQueryEntry>>()
  private readonly failedClosures = new Map<string, Set<WarmQueryEntry>>()

  /** Warm, preparing, closing, or failed-teardown subprocesses still own their Claude transcripts. */
  listClaimedResumeTokens(): ReadonlySet<string> {
    const claimed = new Set<string>()
    for (const entry of this.entries.values()) {
      if (entry.resumeToken) claimed.add(entry.resumeToken)
    }
    for (const tokens of this.preparingTokens.values()) {
      for (const token of tokens) claimed.add(token)
    }
    for (const entries of this.closingEntries.values()) {
      for (const entry of entries) {
        if (entry.resumeToken) claimed.add(entry.resumeToken)
      }
    }
    for (const entries of this.failedClosures.values()) {
      for (const entry of entries) {
        if (entry.resumeToken) claimed.add(entry.resumeToken)
      }
    }
    return claimed
  }

  async prewarmAgentSession(sessionId: string): Promise<void> {
    const preparing = this.prepareAgentSession(sessionId)
    const preparations = this.preparingSessions.get(sessionId) ?? new Set<Promise<void>>()
    this.preparingSessions.set(sessionId, preparations)
    preparations.add(preparing)
    try {
      await preparing
    } finally {
      preparations.delete(preparing)
      if (preparations.size === 0) this.preparingSessions.delete(sessionId)
    }
  }

  private async prepareAgentSession(sessionId: string): Promise<void> {
    let usageId: string | undefined
    let claimedToken: string | undefined
    try {
      const session = agentSessionService.getById(sessionId)
      usageId = await application.get('AgentWorkspaceStorageService').acquireUsage({
        sessionId,
        cwd: getSessionWorkingDirectory(session),
        owner: { kind: 'runtime', contextId: 'claude-warm:' + crypto.randomUUID() }
      })
      const { buildClaudeCodeWarmQueryRequestForAgentSession } = await import('./agentSessionWarmup')
      const warmRequest = await buildClaudeCodeWarmQueryRequestForAgentSession(sessionId)
      if (!warmRequest) return
      const storedResume = messages.getLastRuntimeResumeToken(sessionId) ?? undefined
      const context = prepareClaudeBranch(
        sessionId,
        resolveClaudeConfigDirectory(warmRequest.options.env),
        storedResume,
        undefined,
        true
      )
      const identity = claudeBranchQueryIdentity(context, storedResume)
      claimedToken = identity.resume ?? identity.sessionId
      if (claimedToken) {
        const tokens = this.preparingTokens.get(sessionId) ?? new Set<string>()
        tokens.add(claimedToken)
        this.preparingTokens.set(sessionId, tokens)
      }
      warmRequest.options = {
        ...warmRequest.options,
        ...identity
      }
      if (await this.prewarm(await this.withTraceEnv(sessionId, warmRequest), usageId)) usageId = undefined
    } catch (error) {
      logger.warn('Failed to prewarm agent session', { sessionId, error })
    } finally {
      if (claimedToken) {
        const tokens = this.preparingTokens.get(sessionId)
        tokens?.delete(claimedToken)
        if (tokens?.size === 0) this.preparingTokens.delete(sessionId)
      }
      if (usageId) application.get('AgentWorkspaceStorageService').releaseUsage(usageId)
    }
  }

  async retryWorkspaceCleanup(id: string): Promise<boolean> {
    for (const [key, entries] of this.failedClosures) {
      for (const entry of entries) {
        if (entry.usageId !== id) continue
        await this.closeEntry(key, entry)
        return true
      }
    }
    return false
  }

  /**
   * Spawn the parked subprocess into the session's container trace. Telemetry env is fixed at spawn
   * and is part of the warm signature, so a park built without it can never serve a traced turn —
   * prewarm and the turn must derive the same env or trace mode never gets a warm start.
   *
   * Everything the turn's trace context contributes to env is derivable from the session id alone:
   * the trace id is persisted on the session row and the root span id is derived from it. `modelName`
   * is left out because it never reaches env — the turn registers the real one at connect.
   */
  private async withTraceEnv(sessionId: string, request: WarmQueryRequest): Promise<WarmQueryRequest> {
    const traceBridge = application.get('ClaudeCodeTraceBridgeService')
    if (!traceBridge.isTraceModeEnabled()) return request

    const traceId = agentSessionService.ensureTraceId(sessionId)
    const traceEnv = await traceBridge.prepareTrace({
      topicId: buildAgentSessionTopicId(sessionId),
      traceId,
      rootSpanId: deriveRootSpanId(traceId),
      sessionId,
      turnId: ''
    })
    if (!traceEnv) return request

    return { ...request, options: { ...request.options, env: { ...request.options.env, ...traceEnv } } }
  }

  async prewarm(request: WarmQueryRequest, usageId?: string): Promise<boolean> {
    // Delayed loading: the agent SDK stays out of the boot path and loads on first prewarm. The
    // single await sits before any `entries` access, so the body below still runs without gaps.
    const { startup } = await import('@anthropic-ai/claude-agent-sdk')
    const warmOptions = { ...stripWarmQueryOptions(request.options), spawnClaudeCodeProcess }
    const signature = createClaudeCodeWarmQuerySignature(
      warmOptions,
      request.credentialsFingerprint,
      request.knowledgeBaseIds,
      request.notificationContext,
      request.connectionRebuildSignature
    )
    const existing = this.entries.get(request.key)

    if (existing?.signature === signature) {
      this.refreshIdleTimer(request.key, existing)
      return false
    }

    if (existing) {
      this.closeDetached(request.key, existing)
    }

    const processDiagnostics = createClaudeCodeProcessDiagnostics()
    const promise = startup({
      options: { ...warmOptions, spawnClaudeCodeProcess: createSpawnClaudeCodeProcess(processDiagnostics) },
      initializeTimeoutMs: request.initializeTimeoutMs
    }).catch(async (error) => {
      await processDiagnostics.exited
      if (usageId) application.get('AgentWorkspaceStorageService').releaseUsage(usageId)
      if (this.entries.get(request.key)?.promise === promise) {
        this.entries.delete(request.key)
      }
      logger.warn('Claude warm query startup failed', { key: request.key, error })
      return undefined
    })

    const entry: WarmQueryEntry = {
      usageId,
      resumeToken: request.options.resume ?? request.options.sessionId,
      signature,
      promise,
      usageCapture: request.usageCapture,
      processDiagnostics
    }
    this.entries.set(request.key, entry)
    this.refreshIdleTimer(request.key, entry)
    return true
  }

  async consume(request: WarmQueryRequest): Promise<ConsumedWarmQuery | undefined> {
    const warmOptions = { ...stripWarmQueryOptions(request.options), spawnClaudeCodeProcess }
    const signature = createClaudeCodeWarmQuerySignature(
      warmOptions,
      request.credentialsFingerprint,
      request.knowledgeBaseIds,
      request.notificationContext,
      request.connectionRebuildSignature
    )
    const entry = this.entries.get(request.key)
    if (!entry) return undefined

    this.entries.delete(request.key)
    if (entry.idleTimer) clearTimeout(entry.idleTimer)

    if (entry.signature !== signature) {
      this.closeDetached(request.key, entry)
      return undefined
    }

    const warmQuery = await entry.promise
    if (!warmQuery) return undefined
    // The consuming connection acquired its own hold before calling the driver.
    if (entry.usageId) application.get('AgentWorkspaceStorageService').releaseUsage(entry.usageId)
    return { warmQuery, usageCapture: entry.usageCapture, processDiagnostics: entry.processDiagnostics }
  }

  async close(key: string): Promise<void> {
    while (this.preparingSessions.has(key)) {
      await Promise.allSettled([...this.preparingSessions.get(key)!])
    }
    const entry = this.entries.get(key)
    this.entries.delete(key)
    const retries = [...(this.failedClosures.get(key) ?? [])]
    const closures = retries.map((failed) => this.closeEntry(key, failed))
    if (entry) closures.push(this.closeEntry(key, entry))
    closures.push(...(this.closingQueries.get(key) ?? []))
    await Promise.all(closures)
  }

  closeAll(): Promise<void> {
    const keys = new Set([
      ...this.entries.keys(),
      ...this.preparingSessions.keys(),
      ...this.closingQueries.keys(),
      ...this.failedClosures.keys()
    ])
    return Promise.allSettled([...keys].map((key) => this.close(key))).then(() => undefined)
  }

  protected onStop(): Promise<void> {
    return this.closeAll()
  }

  protected onDestroy(): Promise<void> {
    return this.closeAll()
  }

  private refreshIdleTimer(key: string, entry: WarmQueryEntry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => {
      if (this.entries.get(key) !== entry) return
      this.entries.delete(key)
      this.closeDetached(key, entry)
    }, DEFAULT_IDLE_TTL_MS)
    entry.idleTimer.unref?.()
  }

  private closeDetached(key: string, entry: WarmQueryEntry): void {
    void this.closeEntry(key, entry).catch((error) =>
      logger.warn('Warm query closure retained for retry', { key, error })
    )
  }

  private closeEntry(key: string, entry: WarmQueryEntry): Promise<void> {
    if (entry.closePromise) return entry.closePromise
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    const closures = this.closingQueries.get(key) ?? new Set<Promise<void>>()
    this.closingQueries.set(key, closures)
    const activeClosures = this.closingEntries.get(key) ?? new Set<WarmQueryEntry>()
    activeClosures.add(entry)
    this.closingEntries.set(key, activeClosures)
    const closing = entry.promise
      .then(async (warmQuery) => {
        await warmQuery?.[Symbol.asyncDispose]()
        await entry.processDiagnostics.exited
        if (warmQuery && entry.usageId) application.get('AgentWorkspaceStorageService').releaseUsage(entry.usageId)
        const failed = this.failedClosures.get(key)
        failed?.delete(entry)
        if (failed?.size === 0) this.failedClosures.delete(key)
      })
      .catch((error) => {
        const failed = this.failedClosures.get(key) ?? new Set<WarmQueryEntry>()
        failed.add(entry)
        if (entry.usageId) application.get('AgentWorkspaceStorageService').markUsageUnconfirmed(entry.usageId)
        this.failedClosures.set(key, failed)
        entry.closePromise = undefined
        throw error
      })
      .finally(() => {
        closures.delete(closing)
        if (closures.size === 0) this.closingQueries.delete(key)
        activeClosures.delete(entry)
        if (activeClosures.size === 0) this.closingEntries.delete(key)
      })
    closures.add(closing)
    entry.closePromise = closing
    return closing
  }
}

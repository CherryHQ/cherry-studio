import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { validate as isUuid } from 'uuid'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { loggerService } from '@logger'
import { resolveBranchOwnership } from '@main/ai/agentSession/threadOwnership'
import { logAiFailure } from '@main/ai/errorReporting'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import type { ClaudeAgentToolPolicySnapshot } from '@main/ai/tools/adapters/claudeCode/agentTools'
import { t } from '@main/i18n'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { isUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import { LocalAgentSessionRestoreError } from '../LocalAgentSessionRestoreError'
import type {
  AgentRuntimeConnectInput,
  AgentRuntimeConnection,
  AgentRuntimeReconcileResult,
  AgentSessionRuntimeDriver
} from '../types'
import { type UnavailableNativeContext, unavailableNativeContext } from '../types'
import {
  buildClaudeCodeQueryRequestForAgentSession,
  type ConnectionConfig,
  deriveConnectionConfig,
  toolPolicyFactsEqual
} from './agentSessionWarmup'
import type { ClaudeCodeBinaryService } from './ClaudeCodeBinaryService'
import { ClaudeCodeRuntimeUnavailableError } from './ClaudeCodeBinaryService'
import { createClaudeCodeProcessDiagnostics, createSpawnClaudeCodeProcess } from './ClaudeCodeProcessManager'
import { claudeBranchQueryIdentity, rebuildClaudeBranch, resolveClaudeResumeToken } from './claudeContext'
import { forkClaudeSession } from './claudeFork'
import { ClaudeSdkConnection } from './ClaudeSdkConnection'
import { classifyClaudeFailure } from './failureFacts'
import { ClaudeForkCheckpointSchema } from './forkCheckpoint'
import { resolveClaudeConfigDirectory } from './queryOptions'
import { assertSandboxSettingsUnchanged } from './sandboxSettings'
import {
  AgentSessionWorkspaceError,
  disposeToolPolicySnapshot,
  prepareClaudeCodeWorkspaceDirectory,
  registerMcpSessionCatalogSync
} from './settingsBuilder'
import { claudeWorkspaceRelocation } from './workspaceRelocation'

const logger = loggerService.withContext('ClaudeCodeRuntimeDriver')

function getChangedRebuildFacts(baseline: ConnectionConfig, fresh: ConnectionConfig): string[] {
  const baselineFacts = baseline.rebuildFactFingerprints
  const freshFacts = fresh.rebuildFactFingerprints
  if (!baselineFacts || !freshFacts) return ['unknown']

  const changedFacts = [...new Set([...Object.keys(baselineFacts), ...Object.keys(freshFacts)])]
    .filter((name) => baselineFacts[name] !== freshFacts[name])
    .sort()
  return changedFacts.length > 0 ? changedFacts : ['unknown']
}

class ClaudeCodeRuntimeConnection extends ClaudeSdkConnection<AgentRuntimeConnectInput & { modelId: UniqueModelId }> {
  private toolPolicySnapshot?: ClaudeAgentToolPolicySnapshot
  /** Staleness identity captured by the materialized request; live facts advance during reconcile. */
  private connectionConfig?: ConnectionConfig
  private sandboxed = false
  /** Serializes reconciles per connection so push/pull can't interleave SDK and snapshot writes. */
  private reconcileChain: Promise<unknown> = Promise.resolve()

  constructor(input: AgentRuntimeConnectInput) {
    if (!isUniqueModelId(input.modelId)) throw new Error('Provider model required')
    super({ ...input, modelId: input.modelId })
  }

  async start(): Promise<this | UnavailableNativeContext> {
    // Route with the host-chosen model, not a fresh DB read: a live turn's connection must serve
    // the model captured when that turn was created, even if the agent was edited since.
    const branchHead =
      this.input.branchHead ??
      getAgentSessionHead(application.get('DbService').getDb(), this.input.sessionId) ??
      undefined
    const ownership = branchHead ? resolveBranchOwnership(this.input.sessionId, branchHead) : undefined
    const storedResume =
      !ownership?.branchContext || ownership.branchContext.row.runtimeKind === 'claude-code'
        ? messages.getLastRuntimeResumeToken(this.input.sessionId, branchHead)
        : null
    const request = await buildClaudeCodeQueryRequestForAgentSession(
      this.input.sessionId,
      storedResume,
      this.input.modelId,
      this.input.reasoningEffort ?? 'default',
      this.input.fastMode === true,
      this.input.knowledgeBaseIds,
      this.input.serviceTier,
      this.input.headless === true,
      this.input.permissionModeOverride,
      this.input.useAgentDefaultModel === true
    )
    if (!request) {
      throw new Error(`Unable to build Claude Code query options for agent session ${this.input.sessionId}`)
    }
    this.connectionConfig = request.connectionConfig
    this.approvalEmitter = request.settings.approvalEmitter
    this.assistantFileToolsEnabled = Boolean(request.settings.assistantFileToolsEnabled)
    this.sandboxed = request.options.sandbox !== undefined
    const configDir = resolveClaudeConfigDirectory(request.options.env)
    const claudeResume = resolveClaudeResumeToken(this.input.sessionId, configDir, this.input.branchHead)
    const nativeCandidate =
      claudeResume ??
      (ownership?.branchContext ? undefined : (storedResume ?? request.options.resume ?? this.input.nativeSessionId))
    this.context = this.prepareContext(request.options.env, nativeCandidate, this.input.branchHead, true)
    if (!this.context.nativeThreadId || !isUuid(this.context.nativeThreadId))
      return unavailableNativeContext(this.context, 'Invalid Claude session identity')

    const traceEnv = await this.prepareTraceEnv()
    const coldProcessDiagnostics = createClaudeCodeProcessDiagnostics()
    const effectiveResume = claudeResume ?? storedResume ?? undefined
    const options: Options = {
      ...request.options,
      ...claudeBranchQueryIdentity(this.context, effectiveResume),
      ...(traceEnv
        ? {
            env: {
              ...request.options.env,
              ...traceEnv
            }
          }
        : {}),
      abortController: this.abortController,
      spawnClaudeCodeProcess: createSpawnClaudeCodeProcess(coldProcessDiagnostics)
    }
    this.resumeToken = options.resume
    // Env is part of the warm signature, so a traced turn asks with the OTEL vars merged in and can
    // never match a query parked without them: the mismatch cold-starts and disposes the stale park,
    // which is exactly what tracing needs (env is fixed at spawn). No trace branch required here.
    const consumedWarmQuery = await application.get('ClaudeCodeWarmQueryManager').consume({
      key: request.key,
      options,
      initializeTimeoutMs: request.initializeTimeoutMs,
      connectionRebuildSignature: request.connectionConfig?.rebuildSignature,
      credentialsFingerprint: request.credentialsFingerprint,
      usageCapture: request.usageCapture,
      knowledgeBaseIds: request.knowledgeBaseIds,
      notificationContext: request.notificationContext
    })
    this.parkedQuery = consumedWarmQuery

    // A matching warm process may have selected a different rotated key when
    // it was started. Its receipt, not the freshly materialized request's,
    // describes the credential that will actually serve this connection.
    this._usageCapture = consumedWarmQuery?.usageCapture ?? request.usageCapture
    this.processDiagnostics = consumedWarmQuery?.processDiagnostics ?? coldProcessDiagnostics
    this.spawnOptions = consumedWarmQuery
      ? { ...options, spawnClaudeCodeProcess: createSpawnClaudeCodeProcess(consumedWarmQuery.processDiagnostics) }
      : options
    this.sdkModelId = request.sdkModelId
    this.mcpToolMetadata = request.settings.mcpToolMetadata
    this.refusalAttribution = request.refusalAttribution
    this.toolPolicySnapshot = request.settings.toolPolicySnapshot
    if (this.toolPolicySnapshot) this.toolPolicySnapshot.permissionModePending = 'startup'
    registerMcpSessionCatalogSync(
      this.input.sessionId,
      this.input.agentId,
      request.connectionConfig?.live.toolPolicy.mcps ?? [],
      this.mcpToolMetadata
    )
    try {
      return await this.startSdk(options, this.context, request.contextWindow, consumedWarmQuery)
    } catch (error) {
      if (error instanceof LocalAgentSessionRestoreError) return unavailableNativeContext(this.context, error.message)
      throw error
    }
  }

  async reconcile(input: Parameters<AgentRuntimeConnection['reconcile']>[0]): Promise<AgentRuntimeReconcileResult> {
    // Serialize per connection: a push (agent-updated) and a pull (fresh-turn check) reconciling
    // concurrently could interleave the SDK setPermissionMode and snapshot writes, leaving the local
    // gate and the subprocess on different policies.
    const run = this.reconcileChain.then(
      () => this.reconcileOnce(input),
      () => this.reconcileOnce(input)
    )
    this.reconcileChain = run.catch(() => undefined)
    return run
  }

  private async reconcileOnce(
    input: Parameters<AgentRuntimeConnection['reconcile']>[0]
  ): Promise<AgentRuntimeReconcileResult> {
    if (!this.handle) return 'rebuild'
    if (!isUniqueModelId(input.modelId)) return 'invalid'
    const derived = await deriveConnectionConfig(
      this.input.sessionId,
      input.modelId,
      input.reasoningEffort ?? 'default',
      input.fastMode === true,
      input.knowledgeBaseIds,
      input.serviceTier,
      input.headless === true,
      input.permissionModeOverride,
      input.useAgentDefaultModel === true
    )
    if (!derived.ok) return 'invalid'
    const baseline = this.connectionConfig
    // A connection without its materialized baseline cannot prove what the subprocess serves.
    if (!baseline) return 'rebuild'

    const fresh = derived.config
    let patched = false
    // Apply the live tool-policy facts BEFORE the rebuild verdict, mid-turn included: the SDK applies
    // a permission-mode change from the next tool call without interrupting the running turn.
    if (!toolPolicyFactsEqual(baseline.live.toolPolicy, fresh.live.toolPolicy)) {
      try {
        const agent = agentService.getAgent(this.input.agentId)
        if (!agent) return 'invalid'
        const permissionMode = fresh.live.toolPolicy.permissionMode ?? 'default'
        if (baseline.live.toolPolicy.permissionMode !== fresh.live.toolPolicy.permissionMode) {
          if (this.toolPolicySnapshot) this.toolPolicySnapshot.permissionModePending = 'switch'
          const changed = await this.handle.claude.setPermissionMode(permissionMode)
          if (changed.status !== 'confirmed') throw new Error(changed.error.message)
          // Approval must use the confirmed mode while the tool catalog is refreshing.
          if (this.toolPolicySnapshot) {
            this.toolPolicySnapshot.setPermissionMode(fresh.live.toolPolicy.permissionMode ?? undefined)
            this.toolPolicySnapshot.permissionModePending = undefined
          }
        }
        await this.toolPolicySnapshot?.update(agent)
        await toolApprovalRegistry.reevaluate(this.input.sessionId)
      } catch (error) {
        logger.warn('Live tool-policy apply failed during reconcile', { sessionId: this.input.sessionId, error })
        return 'failed'
      }
      this.connectionConfig = { ...baseline, live: fresh.live }
      patched = true
    }

    if (baseline.rebuildSignature !== fresh.rebuildSignature) {
      logger.info('Connection configuration requires rebuild', {
        sessionId: this.input.sessionId,
        changedFacts: getChangedRebuildFacts(baseline, fresh),
        baselineSignature: baseline.rebuildSignature.slice(0, 12),
        freshSignature: fresh.rebuildSignature.slice(0, 12)
      })
      return 'rebuild'
    }
    return patched ? 'patched' : 'current'
  }

  protected confirmPermissionMode(effective: string | undefined): Error | undefined {
    if (this.toolPolicySnapshot?.permissionModePending !== 'startup') return
    const requested = this.connectionConfig?.live.toolPolicy.permissionMode ?? 'default'
    if (effective !== requested) {
      const error = new Error(`Claude Code did not apply permission mode ${requested} (effective: ${effective})`)
      logger.warn('Claude Code permission mode mismatch', {
        sessionId: this.input.sessionId,
        requested,
        effective
      })
      this.abortController.abort(error)
      return error
    }
    this.toolPolicySnapshot.setPermissionMode(this.connectionConfig?.live.toolPolicy.permissionMode ?? undefined)
    this.toolPolicySnapshot.permissionModePending = undefined
    return undefined
  }

  // Asks the running CLI each turn: only it knows the settings tiers it loaded, and they can change.
  protected async checkInput(): Promise<void> {
    if (this.sandboxed) assertSandboxSettingsUnchanged(await this.handle!.claude.settings())
  }

  protected disposeSettings() {
    disposeToolPolicySnapshot(this.input.sessionId)
  }
}

export class ClaudeCodeRuntimeDriver implements AgentSessionRuntimeDriver {
  readonly workspaceRelocation = claudeWorkspaceRelocation
  readonly fork = forkClaudeSession
  isForkCheckpoint(value: unknown): boolean {
    return ClaudeForkCheckpointSchema.safeParse(value).success
  }
  readonly type = 'claude-code'

  async validateSession(
    session: AgentSessionEntity,
    opts?: { useAgentDefaultModel?: boolean; headless?: boolean }
  ): Promise<void> {
    const binary = application.get('ClaudeCodeBinaryService') as Pick<
      ClaudeCodeBinaryService,
      'requireExecutable' | 'ensureExecutable' | 'refreshStatus'
    >
    if (opts?.headless === true || opts?.useAgentDefaultModel === true) {
      // Headless admission (scheduled runs, queued channel turns, accepted
      // cross-session deliveries) has no composer to gate acquisition: join the
      // in-flight startup download instead of permanently failing the accepted
      // delivery. `headless` is independent of model selection — durable
      // deliveries intentionally retain the target session's model
      // (`useAgentDefaultModel: false`) and must still await provisioning.
      // Interactive Send keeps the fail-fast path below so it never starts or
      // awaits a replacement download.
      await binary.ensureExecutable()
    } else {
      // Fail fast: Send-time admission must not start or await a replacement download
      // when the ready runtime disappears — acquisition belongs to the composer-gated
      // `ensure` flow. `requireExecutable` throws the typed missing-runtime error
      // synchronously instead of waiting for `pending`.
      try {
        binary.requireExecutable()
      } catch (error) {
        if (error instanceof ClaudeCodeRuntimeUnavailableError) {
          // The mounted composer may still cache `ready` after the executable
          // disappears. Re-broadcast the on-disk status so it can show the download
          // panel; Send still settles immediately without starting acquisition.
          try {
            binary.refreshStatus()
          } catch {
            // Status refresh is best-effort — the typed rejection carries recovery.
          }
        }
        throw error
      }
    }
    const cwd = session.workspace?.path
    if (!cwd) {
      logger.warn('Agent session has no workspace configured', { sessionId: session.id })
      throw new AgentSessionWorkspaceError(t('agent.session.workspace_status.not_configured'))
    }
    await prepareClaudeCodeWorkspaceDirectory(session)
  }

  async connect(input: AgentRuntimeConnectInput): Promise<AgentRuntimeConnection> {
    let connection = new ClaudeCodeRuntimeConnection(input)
    try {
      const opened = await connection.start()
      if (!('status' in opened)) return opened
      await connection.close()
      rebuildClaudeBranch(opened.context, input.branchHead)
      logger.warn('Rebuilding Claude context from session messages', {
        sessionId: input.sessionId,
        reason: opened.reason
      })
      connection = new ClaudeCodeRuntimeConnection(input)
      const rebuilt = await connection.start()
      if (!('status' in rebuilt)) return rebuilt
      throw new Error(rebuilt.reason)
    } catch (error) {
      logAiFailure(logger, 'Claude Code startup failed', error, 'agent.claude.start', classifyClaudeFailure(error))
      await connection.close()
      input.onStartupReleased?.()
      throw error
    }
  }

  onSessionIdle(sessionId: string): void {
    // `prewarmAgentSession` bakes the session's trace env when trace mode is on, so the park it
    // leaves behind matches what the next turn asks for either way — no driver-side guard needed.
    void application.get('ClaudeCodeWarmQueryManager').prewarmAgentSession(sessionId)
  }
}

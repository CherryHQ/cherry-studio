import { setTimeout as delay } from 'node:timers/promises'

import {
  ProtocolError,
  ProtocolErrorCode,
  type CallToolResult,
  type CreateMessageRequestParamsBase,
  type Progress,
  type Tool
} from '@modelcontextprotocol/client'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker'
import {
  CallToolResultSchema,
  CreateMessageRequestSchema,
  ElicitRequestFormParamsSchema,
  ElicitRequestSchema,
  ElicitRequestURLParamsSchema,
  ElicitResultSchema
} from '@modelcontextprotocol/core'
import * as z from 'zod'

import { application } from '@application'
import type { McpTaskDetail, McpTaskStatus, McpTaskSummary } from '@cherrystudio/protocol/domain/mcp'
import { jobService } from '@data/services/JobService'
import { matchesTaskSession, mcpAutomationReadService } from '@data/services/McpAutomationReadService'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { sanitizeChannelOutput } from '@main/ai/channels'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import {
  type CreateTaskResult,
  type DetailedTask,
  isTerminalTaskStatus,
  normalizePollIntervalMs,
  parseTaskInputResponses,
  type TasksClientExtension
} from '@main/ai/mcp/extensions/tasks'
import { bindHostedMount, type HostedMount } from '@main/ai/mcp/hostedMount'
import type { McpToolAudience } from '@main/ai/mcp/mcpAppTool'
import type { McpTimeoutOverride } from '@main/ai/mcp/McpRuntimeService'
import { getCherryBuiltinTaskStore } from '@main/ai/mcp/servers/builtinTaskStore'
import { validateStructuredContent } from '@main/ai/mcp/toolResult'
import { resolveLinkedNotifyChannel } from '@main/ai/runtime/linkedNotifyChannel'
import { createInFlightWorkTracker } from '@main/core/concurrency/inFlightWork'
import { JOB_PROGRESS_KEY_PREFIX } from '@main/core/job/types'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { JobError } from '@shared/data/api/schemas/jobs'
import type { InputFor } from '@shared/ipc/types'

import {
  buildDetachedTaskToolResult,
  buildMcpTaskIdempotencyKey,
  buildTaskWakeupMessage,
  computeCanonicalQuestionDigest,
  computeQuestionDigest,
  extractMcpTaskJobMetadata,
  jobToMcpTaskRecord,
  MCP_TASK_JOB_TYPE,
  type McpTaskJobInput,
  type McpTaskJobMetadata,
  type McpTaskRecord,
  partitionTaskInputRequests,
  rowToMcpTaskDetail,
  rowToMcpTaskSummary,
  stableStringify
} from './taskFormatting'

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'mcp.task': McpTaskJobInput
  }
}

const logger = loggerService.withContext('McpTaskService')

const TaskElicitRequestSchema = ElicitRequestSchema.extend({
  params: z.union([ElicitRequestFormParamsSchema, ElicitRequestURLParamsSchema.partial({ elicitationId: true })])
})

export const DEFAULT_FAST_PATH_MS = 15_000
const WAKEUP_RETRY_SWEEP_MS = 15_000
const PROGRESS_CACHE_TTL_MS = 60_000

class McpTaskWakeupAbortedError extends Error {
  constructor() {
    super('MCP task wakeup is no longer pending')
    this.name = 'McpTaskWakeupAbortedError'
  }
}

interface TaskMonitorState {
  mount?: HostedMount
  controller: AbortController
  context?: McpInteractionContext
  nudge?: () => void
  initialDelayMs?: number
  fulfilledInputKeys: Map<string, string>
  inFlightInputKeys: Map<string, string>
  imAlertedDigest?: string
  postInputNudgeTimer?: ReturnType<typeof setTimeout>
  toolDefinition?: Tool
  latestStatusMessage?: string | null
}

interface FastPathWaiter {
  resolve: () => void
  onNeedsInteraction: () => void
}

function mergeRemoteUpdatedAtMs(prev: number | null | undefined, next: number | undefined): number | null {
  const validPrev = typeof prev === 'number' && Number.isFinite(prev) ? prev : null
  const validNext = typeof next === 'number' && Number.isFinite(next) ? next : null
  if (validPrev === null) return validNext
  if (validNext === null) return validPrev
  return Math.max(validPrev, validNext)
}

/**
 * Coordinates durable MCP background tasks (`io.modelcontextprotocol/tasks`, SEP-2663)
 * backed by `job` rows (`type = 'mcp.task'`) and `CacheService` live progress:
 * fast-path inline wait vs auto-detach to background, push/poll status sync, graded
 * `input_required` resolution, startup recovery with `serverKey` validation, and
 * originating Agent Session wakeup.
 */
@Injectable('McpTaskService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['DbService', 'McpRuntimeService', 'AgentSessionDeliveryService', 'IpcApiService'])
export class McpTaskService extends BaseService {
  private readonly monitors = new Map<string, TaskMonitorState>()
  private readonly fastWaiters = new Map<string, Set<FastPathWaiter>>()
  private readonly inMemoryClients = new Map<string, TasksClientExtension>()
  private readonly pauseHolds = new Set<symbol>()
  private readonly inFlightWork = createInFlightWorkTracker()
  private readonly taskUpdateState = new Map<string, { generation: number; lastRemoteUpdatedAtMs?: number }>()
  private fastPathMsOverride?: number
  private stopping = false

  private getTaskUpdateGeneration(taskId: string): number {
    return this.taskUpdateState.get(taskId)?.generation ?? 0
  }

  private resolvePrevRemoteUpdatedAtMs(
    taskId: string,
    row: Pick<McpTaskRecord, 'lastRemoteUpdatedAtMs'>
  ): number | undefined {
    return (
      mergeRemoteUpdatedAtMs(
        this.taskUpdateState.get(taskId)?.lastRemoteUpdatedAtMs,
        row.lastRemoteUpdatedAtMs ?? undefined
      ) ?? undefined
    )
  }

  private recordTaskUpdateApplied(taskId: string, remoteUpdatedAtMs?: number): void {
    const prev = this.taskUpdateState.get(taskId)
    const nextRemote =
      remoteUpdatedAtMs !== undefined && Number.isFinite(remoteUpdatedAtMs)
        ? prev?.lastRemoteUpdatedAtMs !== undefined
          ? Math.max(prev.lastRemoteUpdatedAtMs, remoteUpdatedAtMs)
          : remoteUpdatedAtMs
        : prev?.lastRemoteUpdatedAtMs
    this.taskUpdateState.set(taskId, {
      generation: (prev?.generation ?? 0) + 1,
      lastRemoteUpdatedAtMs: nextRemote
    })
  }

  public get isWriteQuiesced(): boolean {
    return this.pauseHolds.size > 0
  }

  /** Override fast-path window for deterministic tests. Pass undefined to restore default (15s). */
  public setFastPathMsForTesting(ms?: number): void {
    this.fastPathMsOverride = ms
  }

  /** Pause all autonomous poll/notification/wakeup writes for backup or restore quiescence. */
  public pause(reason?: string): Disposable {
    const token = Symbol(reason ?? 'mcp-task-pause')
    this.pauseHolds.add(token)
    if (this.pauseHolds.size === 1) {
      this.abortAllMonitors('McpTaskService paused')
    }
    return {
      dispose: () => {
        if (!this.pauseHolds.delete(token) || this.pauseHolds.size > 0 || this.stopping) return
        this.recoverPersistedTasks()
      }
    }
  }

  /** Await settlement of all tracked background task work within `timeoutMs`. */
  public async drainInFlight(opts: { timeoutMs: number }): Promise<{ settled: boolean }> {
    return { settled: await this.inFlightWork.drain(opts) }
  }

  /** Release an in-memory TasksClientExtension before its runtime transport closes (e.g. Pi context clear). */
  public releaseInMemoryClient(client: TasksClientExtension): void {
    for (const [taskId, registered] of this.inMemoryClients) {
      if (registered === client) {
        this.inMemoryClients.delete(taskId)
      }
    }
  }

  private disposeMonitorState(state: TaskMonitorState, reason: string): void {
    if (state.postInputNudgeTimer) {
      clearTimeout(state.postInputNudgeTimer)
      state.postInputNudgeTimer = undefined
    }
    state.controller.abort(new DOMException(reason, 'AbortError'))
  }

  private abortAllMonitors(reason: string): void {
    for (const state of this.monitors.values()) {
      this.disposeMonitorState(state, reason)
    }
    this.monitors.clear()
  }

  protected override onInit(): void {
    this.stopping = false
    try {
      const jobManager = application.get('JobManager')
      if (!jobManager.hasHandler(MCP_TASK_JOB_TYPE)) {
        jobManager.registerHandler(MCP_TASK_JOB_TYPE, {
          recovery: 'external',
          execute: async () => undefined
        })
      }
    } catch {
      // JobManager may not be initialized in isolated unit tests.
    }
    const runtime = application.get('McpRuntimeService')
    this.registerDisposable(
      runtime.onTaskUpdated(({ serverId, task }) => {
        if (this.stopping || this.isWriteQuiesced) return
        void this.inFlightWork.track(this.handlePushTaskUpdate(serverId, task)).catch((error) => {
          logger.warn('Failed to apply pushed MCP task update', { serverId, remoteTaskId: task.taskId, error })
        })
      })
    )
  }

  protected override async onAllReady(): Promise<void> {
    if (this.stopping || this.isWriteQuiesced) return
    this.recoverPersistedTasks()
    this.registerInterval(() => this.flushPendingWakeups(), WAKEUP_RETRY_SWEEP_MS)
  }

  protected override async onStop(): Promise<void> {
    this.stopping = true
    this.abortAllMonitors('McpTaskService stopped')
    for (const waiters of this.fastWaiters.values()) {
      for (const waiter of waiters) waiter.resolve()
    }
    this.fastWaiters.clear()
    await this.inFlightWork.drain()
    this.inMemoryClients.clear()
    this.taskUpdateState.clear()
  }

  /**
   * Invoke an MCP tool with SEP-2663 task support.
   * Synchronous tool results return unchanged; task handles wait through the fast-path window
   * and auto-detach for Agent Sessions when long-running or needing interactive user input.
   */
  public async callToolWithTaskSupport(params: {
    mount?: HostedMount
    serverId: string
    name: string
    args: unknown
    audience?: McpToolAudience
    callId?: string
    scope?: string
    signal?: AbortSignal
    onProgress?: (progress: Progress) => void
    interactionContext?: McpInteractionContext
    timeoutOverride?: McpTimeoutOverride
    onDesktopElicitation?: () => () => void
    fastPathMs?: number
  }): Promise<CallToolResult> {
    const runtime = application.get('McpRuntimeService')
    const { fastPathMs, ...call } = params
    const { mount, interactionContext } = call
    if (
      mount &&
      (mount.scope.sessionId !== interactionContext?.sessionId || mount.scope.agentId !== interactionContext.agentId)
    )
      throw new Error('Invalid hosted MCP task owner')
    const outcome = await runtime.callToolOrTask(call)
    if (outcome.kind === 'complete') return outcome.result

    const identity = runtime.getTaskServerIdentity(params.serverId)
    if (!identity || (mount && (!mount.current(call.name) || identity.serverKey !== outcome.issuingServerKey))) {
      throw new Error(`MCP server unavailable while starting task: ${params.serverId}`)
    }

    return this.coordinateStartedTask({
      identity,
      toolName: params.name,
      initialTask: outcome.task,
      signal: params.signal,
      interactionContext: params.interactionContext,
      mount,
      fastPathMs
    })
  }

  /** Coordinate a task created over an in-memory client (for example Pi Durable `cherry-tools`). */
  public async coordinateInMemoryTask(params: {
    identity: { id: string; name: string; serverKey: string }
    client: TasksClientExtension
    toolName: string
    initialTask: CreateTaskResult
    toolDefinition?: Tool
    signal?: AbortSignal
    interactionContext?: McpInteractionContext
    fastPathMs?: number
  }): Promise<CallToolResult> {
    return this.coordinateStartedTask({ ...params, inProcess: true })
  }

  private async coordinateStartedTask(params: {
    mount?: HostedMount
    identity: { id: string; name: string; serverKey: string }
    client?: TasksClientExtension
    inProcess?: boolean
    toolName: string
    initialTask: CreateTaskResult
    toolDefinition?: Tool
    signal?: AbortSignal
    interactionContext?: McpInteractionContext
    fastPathMs?: number
  }): Promise<CallToolResult> {
    if (this.stopping || this.isWriteQuiesced) {
      throw new DOMException(this.stopping ? 'McpTaskService stopped' : 'McpTaskService paused', 'AbortError')
    }
    const fastWindowMs = params.fastPathMs ?? this.fastPathMsOverride ?? DEFAULT_FAST_PATH_MS
    const fastDeadline = Date.now() + fastWindowMs
    const row = this.createTaskRow(params.identity, params.toolName, params.initialTask, params.interactionContext, {
      hostedMountKey: params.mount?.key,
      inProcess: Boolean(params.inProcess || params.client)
    })
    if (params.client) {
      this.inMemoryClients.set(row.id, params.client)
    }
    this.publishStatusProgress(row.id, row.status, row.statusMessage)
    this.emitTaskUpdated(row)

    const runtime = application.get('McpRuntimeService')
    if (!params.client) {
      const activeIds = jobService
        .getActiveByType(MCP_TASK_JOB_TYPE)
        .map((job) => jobToMcpTaskRecord(job))
        .filter(
          (record): record is McpTaskRecord =>
            record !== null && record.serverId === params.identity.id && record.serverKey === params.identity.serverKey
        )
        .map((record) => record.remoteTaskId)
      void runtime.subscribeTaskNotifications(params.identity.id, activeIds).catch(() => undefined)
    }

    // Register monitor state and fast-path waiter/timer upfront so initial remote observation runs
    // concurrently inside the detach deadline rather than blocking ahead of it.
    const state: TaskMonitorState = {
      controller: new AbortController(),
      mount: params.mount,
      context: params.interactionContext,
      toolDefinition: params.toolDefinition,
      fulfilledInputKeys: new Map(row.fulfilledInputKeys ? Object.entries(row.fulfilledInputKeys) : []),
      inFlightInputKeys: new Map(),
      latestStatusMessage: row.statusMessage
    }
    const previousMonitor = this.monitors.get(row.id)
    if (previousMonitor) {
      this.disposeMonitorState(previousMonitor, 'Task monitor replaced')
    }
    this.monitors.set(row.id, state)

    const waitPromise = this.waitFastPathOrDetach(row.id, {
      sessionId: params.interactionContext?.sessionId,
      fastWindowMs: Math.max(0, fastDeadline - Date.now()),
      signal: params.signal
    })

    const initialDelayMs = params.initialTask.status !== 'working' ? 0 : normalizePollIntervalMs(row.pollIntervalMs)
    this.startMonitorLoop(row.id, state, initialDelayMs)

    return waitPromise
  }

  public listTasks(filter?: {
    sessionId?: string
    topicId?: string
    status?: McpTaskStatus
    includeTerminal?: boolean
  }): McpTaskSummary[] {
    const snapshots = filter?.includeTerminal
      ? jobService.list({ type: MCP_TASK_JOB_TYPE })
      : jobService.getActiveByType(MCP_TASK_JOB_TYPE)

    const summaries: McpTaskSummary[] = []
    for (const job of snapshots) {
      const monitorMsg = this.monitors.get(job.id)?.latestStatusMessage
      const record = jobToMcpTaskRecord(job, monitorMsg)
      if (!record) continue
      if (!matchesTaskSession(record, filter?.sessionId)) continue
      if (filter?.topicId !== undefined && record.topicId !== filter.topicId) continue
      if (filter?.status !== undefined && record.status !== filter.status) continue
      if (!filter?.includeTerminal && filter?.status === undefined && isTerminalTaskStatus(record.status)) continue
      summaries.push(rowToMcpTaskSummary(record))
    }

    summaries.sort((a, b) => b.updatedAt - a.updatedAt)
    return summaries
  }

  public async getTask(
    taskId: string,
    opts?: { sessionId?: string; refresh?: boolean }
  ): Promise<McpTaskDetail | null> {
    const initial = this.findTaskRow(taskId)
    if (!initial) return null
    if (!matchesTaskSession(initial, opts?.sessionId)) return null

    if (opts?.refresh && !isTerminalTaskStatus(initial.status)) {
      if (this.hasValidServerKey(initial)) {
        try {
          const expectedGeneration = this.getTaskUpdateGeneration(initial.id)
          const detailed = await this.remoteGetTask(initial, undefined, this.monitors.get(initial.id)?.context)
          await this.applyTaskUpdate(initial.id, detailed, { expectedGeneration })
        } catch (error) {
          if (!this.failRejectedTask(taskId, error)) logger.warn('Failed to refresh MCP task status', { taskId, error })
        }
      } else {
        this.markFailed(initial.id, 'MCP server changed or was removed; cannot refresh task safely')
      }
    }

    const latest = this.findTaskRow(taskId)
    return latest ? rowToMcpTaskDetail(latest) : null
  }

  public async cancelTask(taskId: string, opts?: { sessionId?: string }): Promise<boolean> {
    return this.inFlightWork.track(this.runCancelTask(taskId, opts))
  }

  private async runCancelTask(taskId: string, opts?: { sessionId?: string }): Promise<boolean> {
    const row = this.findTaskRow(taskId)
    if (!row) return false
    if (!matchesTaskSession(row, opts?.sessionId)) return false
    if (isTerminalTaskStatus(row.status)) return false

    if (!this.hasValidServerKey(row)) {
      const updated = this.writeTerminalUpdate(row.id, {
        status: 'cancelled',
        statusMessage: 'Cancelled (MCP server changed or removed)'
      })
      if (updated) {
        this.stopMonitor(row.id)
        this.publishStatusProgress(row.id, updated.status, updated.statusMessage)
        this.emitTaskUpdated(updated)
        this.notifyFastWaiters(row.id, false)
        this.wakeSessionIfDetached(updated)
      }
      return Boolean(updated)
    }

    await this.remoteCancelTask(row, AbortSignal.timeout(10_000))
    if (this.stopping || this.isWriteQuiesced) return true

    application.get('DbService').withWriteTx((tx) => {
      const snap = jobService.getByIdTx(tx, row.id)
      if (!snap) return
      jobService.setCancelRequestedTx(tx, row.id)
      const meta = extractMcpTaskJobMetadata(snap)
      jobService.setMetadataTx(tx, row.id, {
        ...meta,
        cancelRequestedAt: meta.cancelRequestedAt ?? Date.now()
      })
    })

    const monitorState = this.monitors.get(row.id)
    try {
      const expectedGeneration = this.getTaskUpdateGeneration(row.id)
      const detailed = await this.remoteGetTask(row, AbortSignal.timeout(10_000), monitorState?.context)
      if (this.stopping || this.isWriteQuiesced) return true
      await this.applyTaskUpdate(row.id, detailed, { expectedGeneration })
      const latest = this.findTaskRow(row.id)
      if (latest && !isTerminalTaskStatus(latest.status)) {
        this.ensureMonitor(row.id, monitorState?.context, monitorState?.toolDefinition, latest.statusMessage)
        this.monitors.get(row.id)?.nudge?.()
      }
    } catch (error) {
      if (this.failRejectedTask(taskId, error)) return true
      logger.warn('Failed to fetch remote MCP task state after tasks/cancel; keeping monitor active', {
        taskId,
        error
      })
      if (!this.stopping && !this.isWriteQuiesced) {
        this.ensureMonitor(
          row.id,
          monitorState?.context,
          monitorState?.toolDefinition,
          monitorState?.latestStatusMessage
        )
      }
    }
    return true
  }

  public async respondToTaskInput(params: InputFor<'mcp.task.respond_input'>): Promise<boolean> {
    return this.inFlightWork.track(this.runRespondToTaskInput(params))
  }

  private async runRespondToTaskInput(params: InputFor<'mcp.task.respond_input'>): Promise<boolean> {
    const row = this.findTaskRow(params.taskId)
    if (
      !row ||
      !matchesTaskSession(row, params.sessionId) ||
      row.status !== 'input_required' ||
      !row.pendingInputRequests
    )
      return false

    if (params.questionDigest !== undefined && params.questionDigest !== row.questionDigest) {
      throw new Error('Task input request changed; please review the updated prompt')
    }
    if (!this.hasValidServerKey(row)) {
      this.markFailed(row.id, 'MCP server changed or was removed; cannot submit task input')
      return false
    }

    const partitioned = partitionTaskInputRequests(row.pendingInputRequests)
    const monitorState = this.monitors.get(row.id)
    const responses: Record<string, unknown> = {}

    if (partitioned.interactiveEntries.length > 1 && !params.responses && params.decision !== 'cancel') {
      throw new Error('Multiple task input requests require independent per-key responses')
    }

    if (partitioned.autoEntries.length > 0) {
      Object.assign(
        responses,
        await this.resolveAutoInputRequests(
          row,
          partitioned.autoEntries,
          monitorState?.context,
          AbortSignal.timeout(30_000)
        )
      )
      if (!this.hasValidServerKey(row)) {
        this.markFailed(row.id, 'MCP server changed or was removed; cannot submit task input')
        return false
      }
    }

    for (const [key, rawRequest] of partitioned.interactiveEntries) {
      const entryInput = params.responses?.[key] ?? { decision: params.decision, value: params.value }
      if (partitioned.interactiveEntries.length > 1 && !params.responses?.[key] && params.decision !== 'cancel') {
        throw new Error(`Missing response for task input request "${key}"`)
      }
      const parsed = TaskElicitRequestSchema.safeParse(rawRequest)
      if (!parsed.success) {
        if (entryInput.decision !== 'accept') {
          responses[key] = { action: entryInput.decision }
          continue
        }
        throw new Error(`Unsupported interactive task input method for ${key}`)
      }
      const elicit = parsed.data
      if (entryInput.decision === 'accept' && elicit.params.mode !== 'url') {
        const validator = new CfWorkerJsonSchemaValidator().getValidator(elicit.params.requestedSchema)
        const checked = validator(entryInput.value ?? {})
        if (!checked.valid) {
          throw new Error(checked.errorMessage || 'MCP elicitation response does not satisfy the requested schema')
        }
      }
      responses[key] = ElicitResultSchema.parse({
        action: entryInput.decision,
        ...(entryInput.decision === 'accept' && elicit.params.mode !== 'url' ? { content: entryInput.value ?? {} } : {})
      })
    }

    await this.remoteUpdateTask(row, responses, AbortSignal.timeout(15_000), monitorState?.context)
    if (this.stopping || this.isWriteQuiesced || (row.hostedMountKey && !this.hasValidServerKey(row))) return false

    const acknowledgedInputKeys: Record<string, string> = {}
    if (row.pendingInputRequests) {
      for (const [key, rawReq] of Object.entries(row.pendingInputRequests)) {
        if (key in responses) {
          acknowledgedInputKeys[key] = stableStringify(rawReq)
        }
      }
    }
    const hasAcknowledgedInputs = Object.keys(acknowledgedInputKeys).length > 0

    const submittedCanonicalDigest = computeCanonicalQuestionDigest(
      row.serverId,
      row.toolName,
      row.pendingInputRequests
    )
    const { resumed, activeRecord } = application.get('DbService').withWriteTx((tx) => {
      const current = jobService.getByIdTx(tx, row.id)
      const currentRecord = current ? jobToMcpTaskRecord(current) : null
      if (!currentRecord || isTerminalTaskStatus(currentRecord.status)) {
        return { resumed: null, activeRecord: null }
      }
      const meta = extractMcpTaskJobMetadata(current!)
      const mergedFulfilled = this.mergeFulfilledInputKeys(meta.fulfilledInputKeys, acknowledgedInputKeys)
      const sameSubmittedPrompt =
        currentRecord.status === 'input_required' &&
        (row.questionDigest !== null
          ? currentRecord.questionDigest === row.questionDigest
          : currentRecord.pendingInputRequests !== null &&
            computeCanonicalQuestionDigest(
              currentRecord.serverId,
              currentRecord.toolName,
              currentRecord.pendingInputRequests
            ) === submittedCanonicalDigest)
      if (!sameSubmittedPrompt) {
        if (hasAcknowledgedInputs) {
          jobService.setMetadataTx(tx, row.id, {
            ...meta,
            fulfilledInputKeys: mergedFulfilled
          })
          const updated = jobService.getByIdTx(tx, row.id)
          return { resumed: null, activeRecord: (updated ? jobToMcpTaskRecord(updated) : null) ?? currentRecord }
        }
        return { resumed: null, activeRecord: currentRecord }
      }
      const nextMeta: McpTaskJobMetadata = {
        ...meta,
        taskStatus: 'working',
        statusMessage: null,
        pendingInputRequests: null,
        fulfilledInputKeys: mergedFulfilled,
        questionDigest: null,
        pendingWakeStatus: null,
        ...(meta.lastWokeStatus === 'input_required' ? { lastWokeStatus: null } : {})
      }
      jobService.setMetadataTx(tx, row.id, nextMeta)
      const updated = jobService.getByIdTx(tx, row.id)
      const resumedRecord = updated ? jobToMcpTaskRecord(updated) : null
      return { resumed: resumedRecord, activeRecord: resumedRecord ?? currentRecord }
    })

    if (resumed) {
      this.recordTaskUpdateApplied(resumed.id)
      this.publishStatusProgress(resumed.id, 'working', null)
      this.emitTaskUpdated(resumed)
      this.ensureMonitor(resumed.id, monitorState?.context, monitorState?.toolDefinition, null)
    } else if (activeRecord && !this.monitors.has(activeRecord.id)) {
      this.ensureMonitor(
        activeRecord.id,
        monitorState?.context,
        monitorState?.toolDefinition,
        activeRecord.statusMessage,
        normalizePollIntervalMs(activeRecord.pollIntervalMs)
      )
    }

    const activeState = activeRecord ? this.monitors.get(activeRecord.id) : undefined
    if (activeState) {
      for (const [key, sig] of Object.entries(acknowledgedInputKeys)) {
        activeState.fulfilledInputKeys.set(key, sig)
      }
      if (resumed) {
        activeState.latestStatusMessage = null
        if (activeState.postInputNudgeTimer) clearTimeout(activeState.postInputNudgeTimer)
        const minWaitMs = normalizePollIntervalMs(resumed.pollIntervalMs)
        activeState.postInputNudgeTimer = setTimeout(() => {
          activeState.postInputNudgeTimer = undefined
          if (this.stopping || this.isWriteQuiesced) return
          activeState.nudge?.()
        }, minWaitMs)
      }
    }
    return true
  }

  /** Re-attach monitors to unfinished tasks persisted before shutdown/restart and retry pending wakeups. */
  public recoverPersistedTasks(): void {
    if (application.getExisting('VaultService')?.canAccessSecrets === false) return
    if (this.stopping || this.isWriteQuiesced) return
    const activeRows = jobService
      .getActiveByType(MCP_TASK_JOB_TYPE)
      .map((job) => jobToMcpTaskRecord(job))
      .filter((record): record is McpTaskRecord => record !== null)

    const now = Date.now()
    for (const row of activeRows) {
      if (this.stopping || this.isWriteQuiesced) return
      if (isTerminalTaskStatus(row.status)) continue
      if (row.expiresAt !== null && row.expiresAt <= now) {
        this.markFailed(row.id, 'Task expired (TTL exceeded)')
        continue
      }
      if (row.inProcess && !this.hasInProcessTask(row.remoteTaskId)) {
        this.markFailed(row.id, 'Built-in operation was interrupted by application restart and can be retried')
        continue
      }
      if (!this.hasValidServerKey(row)) {
        this.markFailed(row.id, 'MCP server changed or was removed; cannot resume task safely')
        continue
      }
      if (row.status === 'input_required') {
        this.emitTaskUpdated(row)
      }
      this.ensureMonitor(row.id, undefined, undefined, row.statusMessage)
    }

    this.flushPendingWakeups()
  }

  public flushPendingWakeups(): void {
    if (this.stopping || this.isWriteQuiesced) return
    const jobs = jobService.listByMetadataKeyPresent(MCP_TASK_JOB_TYPE, 'pendingWakeStatus', { limit: 200 })
    for (const job of jobs) {
      if (this.stopping || this.isWriteQuiesced) return
      const record = jobToMcpTaskRecord(job)
      if (record?.pendingWakeStatus) {
        this.wakeSessionIfDetached(record)
      }
    }
  }

  private createTaskRow(
    identity: { id: string; name: string; serverKey: string },
    toolName: string,
    task: CreateTaskResult,
    interactionContext?: McpInteractionContext,
    opts?: { inProcess?: boolean; hostedMountKey?: string }
  ): McpTaskRecord {
    const createdAt = Date.now()
    const expiresAt = task.ttlMs !== null ? createdAt + task.ttlMs : null
    const idempotencyKey = buildMcpTaskIdempotencyKey(identity.id, identity.serverKey, task.taskId)

    return application.get('DbService').withWriteTx((tx) => {
      const existing = jobService.findActiveByIdempotencyKeyTx(tx, idempotencyKey)
      if (existing) {
        const existingRecord = jobToMcpTaskRecord(existing)
        if (opts?.hostedMountKey) throw new Error('Hosted MCP returned a task handle already in use')
        if (
          existingRecord &&
          existingRecord.sessionId !== null &&
          existingRecord.sessionId !== (interactionContext?.sessionId ?? null)
        ) {
          throw new Error(
            `MCP task handle "${task.taskId}" conflicts with existing owner session ${existingRecord.sessionId}`
          )
        }
        const existingMeta = extractMcpTaskJobMetadata(existing)
        const refreshedMeta: McpTaskJobMetadata = {
          ...existingMeta,
          taskStatus: 'working',
          statusMessage: task.statusMessage ?? existingMeta.statusMessage,
          pollIntervalMs: task.pollIntervalMs ?? existingMeta.pollIntervalMs,
          expiresAt: expiresAt ?? existingMeta.expiresAt
        }
        jobService.setMetadataTx(tx, existing.id, refreshedMeta)
        const updated = jobService.getByIdTx(tx, existing.id)
        const record = updated ? jobToMcpTaskRecord(updated) : null
        if (!record) throw new Error(`Failed to reload MCP task job: ${existing.id}`)
        return record
      }

      const input: McpTaskJobInput = {
        serverId: identity.id,
        serverName: identity.name,
        serverKey: identity.serverKey,
        ...(opts?.hostedMountKey && { hostedMountKey: opts.hostedMountKey }),
        remoteTaskId: task.taskId,
        toolName,
        agentId: interactionContext?.agentId ?? null,
        sessionId: interactionContext?.sessionId ?? null,
        topicId: interactionContext?.topicId ?? null,
        ttlMs: task.ttlMs
      }

      const metadata: McpTaskJobMetadata = {
        taskStatus: 'working',
        statusMessage: task.statusMessage ?? null,
        pollIntervalMs: task.pollIntervalMs ?? null,
        expiresAt,
        pendingInputRequests: null,
        fulfilledInputKeys: null,
        questionDigest: null,
        errorText: null,
        detached: false,
        inProcess: opts?.inProcess === true,
        cancelRequestedAt: null,
        pendingWakeStatus: null,
        wakeSentAt: null,
        lastWokeStatus: null,
        lastRemoteUpdatedAtMs: null
      }

      const created = jobService.createTx(tx, {
        type: MCP_TASK_JOB_TYPE,
        status: 'pending',
        queue: MCP_TASK_JOB_TYPE,
        idempotencyKey,
        scheduledAt: createdAt,
        attempt: 0,
        maxAttempts: 1,
        input,
        metadata,
        timeoutMs: task.ttlMs ?? null,
        recovery: 'external'
      })

      const record = jobToMcpTaskRecord(created)
      if (!record) throw new Error(`Failed to project created MCP task job: ${created.id}`)
      return record
    })
  }

  private async waitFastPathOrDetach(
    taskId: string,
    options: { sessionId?: string; fastWindowMs: number; signal?: AbortSignal }
  ): Promise<CallToolResult> {
    const checkSettled = (): CallToolResult | undefined => {
      const row = this.findTaskRow(taskId)
      if (!row) throw new Error(`MCP task disappeared: ${taskId}`)
      if (row.status === 'completed') {
        return row.result ?? { content: [{ type: 'text', text: row.statusMessage ?? 'MCP task completed.' }] }
      }
      if (row.status === 'failed' || row.status === 'cancelled') {
        if (row.result) return row.result
        return {
          isError: true,
          content: [{ type: 'text', text: row.errorText ?? row.statusMessage ?? `MCP task ${row.status}` }]
        }
      }
      return undefined
    }

    const abortAndThrow = async (): Promise<never> => {
      if (!this.stopping && !this.isWriteQuiesced) {
        await this.cancelTask(taskId, { sessionId: options.sessionId })
      }
      throw options.signal?.reason instanceof Error
        ? options.signal.reason
        : new DOMException('MCP tool call aborted', 'AbortError')
    }

    const throwIfInactive = (): void => {
      if (this.stopping || this.isWriteQuiesced) {
        throw new DOMException(this.stopping ? 'McpTaskService stopped' : 'McpTaskService paused', 'AbortError')
      }
    }

    if (options.signal?.aborted) {
      return abortAndThrow()
    }
    throwIfInactive()

    const immediate = checkSettled()
    if (immediate) return immediate

    const deadline = Number.isFinite(options.fastWindowMs)
      ? Date.now() + Math.max(0, options.fastWindowMs)
      : Number.POSITIVE_INFINITY

    while (true) {
      let detachedTrigger = 'settled' as 'timeout' | 'input_required' | 'aborted' | 'settled'
      let resolveWait!: () => void
      const waitPromise = new Promise<void>((resolve) => {
        resolveWait = resolve
      })

      const waiter: FastPathWaiter = {
        resolve: () => resolveWait(),
        onNeedsInteraction: () => {
          if (options.sessionId) {
            detachedTrigger = 'input_required'
            resolveWait()
          }
        }
      }
      let set = this.fastWaiters.get(taskId)
      if (!set) {
        set = new Set()
        this.fastWaiters.set(taskId, set)
      }
      set.add(waiter)

      const onAbort = () => {
        detachedTrigger = 'aborted'
        resolveWait()
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      let timer: ReturnType<typeof setTimeout> | undefined
      if (options.sessionId && Number.isFinite(deadline)) {
        timer = setTimeout(
          () => {
            detachedTrigger = 'timeout'
            resolveWait()
          },
          Math.max(0, deadline - Date.now())
        )
      }

      try {
        await waitPromise
      } finally {
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        this.fastWaiters.get(taskId)?.delete(waiter)
        if (this.fastWaiters.get(taskId)?.size === 0) this.fastWaiters.delete(taskId)
      }

      if (detachedTrigger === 'aborted' || options.signal?.aborted) {
        return abortAndThrow()
      }

      const settled = checkSettled()
      if (settled) return settled

      throwIfInactive()

      if (!options.sessionId || (detachedTrigger !== 'timeout' && detachedTrigger !== 'input_required')) {
        continue
      }

      const detachedRow = application.get('DbService').withWriteTx((tx) => {
        const snap = jobService.getByIdTx(tx, taskId)
        if (!snap) return null
        const meta = extractMcpTaskJobMetadata(snap)
        if (!meta.detached) {
          jobService.setMetadataTx(tx, taskId, { ...meta, detached: true })
        }
        const updated = jobService.getByIdTx(tx, taskId)
        return updated ? jobToMcpTaskRecord(updated, this.monitors.get(taskId)?.latestStatusMessage) : null
      })
      const current = detachedRow ?? this.findTaskRow(taskId)!
      const summary = rowToMcpTaskSummary(current)
      this.emitTaskUpdated(current)
      return buildDetachedTaskToolResult(summary)
    }
  }

  private ensureMonitor(
    taskId: string,
    context?: McpInteractionContext,
    toolDefinition?: Tool,
    initialStatusMessage?: string | null,
    initialDelayMs?: number
  ): void {
    if (this.stopping || this.isWriteQuiesced) return
    const existing = this.monitors.get(taskId)
    if (existing) {
      if (context && !existing.context) existing.context = context
      if (toolDefinition && !existing.toolDefinition) existing.toolDefinition = toolDefinition
      return
    }
    const row = this.findTaskRow(taskId)
    const persistedFulfilled = row?.fulfilledInputKeys
    const state: TaskMonitorState = {
      controller: new AbortController(),
      mount: row && this.taskMount(row),
      context,
      toolDefinition,
      initialDelayMs,
      fulfilledInputKeys: new Map(persistedFulfilled ? Object.entries(persistedFulfilled) : []),
      inFlightInputKeys: new Map(),
      latestStatusMessage: initialStatusMessage
    }
    this.monitors.set(taskId, state)
    this.startMonitorLoop(taskId, state, initialDelayMs)
  }

  private startMonitorLoop(taskId: string, state: TaskMonitorState, initialDelayMs?: number): void {
    const { mount } = state
    if (this.stopping || this.isWriteQuiesced) {
      if (this.monitors.get(taskId) === state) this.monitors.delete(taskId)
      return
    }
    if (mount) {
      const revoke = () => this.revokeHostedTask(taskId)
      if (mount.scope.signal.aborted) return revoke()
      mount.scope.signal.addEventListener('abort', revoke, { once: true, signal: state.controller.signal })
    }
    state.initialDelayMs = initialDelayMs
    void this.inFlightWork.track(
      this.runMonitorLoop(taskId, state).finally(() => {
        if (this.monitors.get(taskId) === state) this.stopMonitor(taskId)
      })
    )
  }

  private stopMonitor(taskId: string): void {
    this.taskUpdateState.delete(taskId)
    const state = this.monitors.get(taskId)
    if (state) {
      this.disposeMonitorState(state, 'Task monitor stopped')
      this.monitors.delete(taskId)
    }
    this.inMemoryClients.delete(taskId)
  }

  private async runMonitorLoop(taskId: string, state: TaskMonitorState): Promise<void> {
    const { signal } = state.controller

    if (state.initialDelayMs !== undefined && state.initialDelayMs > 0) {
      const waitFirst = state.initialDelayMs
      state.initialDelayMs = undefined
      await this.waitMonitorStep(state, waitFirst)
      if (signal.aborted || this.stopping || this.isWriteQuiesced) return
    }

    while (!signal.aborted && !this.stopping && !this.isWriteQuiesced) {
      const row = this.findTaskRow(taskId)
      if (!row || isTerminalTaskStatus(row.status)) return

      if (row.expiresAt !== null && Date.now() >= row.expiresAt) {
        this.markFailed(row.id, 'Task expired (TTL exceeded)')
        return
      }
      if (!this.hasValidServerKey(row)) {
        this.markFailed(row.id, 'MCP server changed or was removed; cannot resume task safely')
        return
      }

      if (row.status === 'working' || row.status === 'input_required') {
        try {
          const expectedGeneration = this.getTaskUpdateGeneration(row.id)
          const detailed = await this.remoteGetTask(row, signal, state.context)
          if (signal.aborted || this.stopping || this.isWriteQuiesced) return
          await this.applyTaskUpdate(row.id, detailed, { expectedGeneration })
        } catch (error) {
          if (signal.aborted || this.stopping || this.isWriteQuiesced) return
          if (this.failRejectedTask(row.id, error)) return
          logger.warn('MCP task status poll failed; retrying after interval', {
            taskId: row.id,
            remoteTaskId: row.remoteTaskId,
            error
          })
        }
      }

      const latest = this.findTaskRow(taskId)
      if (!latest || isTerminalTaskStatus(latest.status)) return

      const baseWaitMs = normalizePollIntervalMs(latest.pollIntervalMs)
      const waitMs = latest.status === 'input_required' ? Math.max(5_000, baseWaitMs) : baseWaitMs
      await this.waitMonitorStep(state, waitMs)
    }
  }

  private async waitMonitorStep(state: TaskMonitorState, waitMs: number): Promise<void> {
    const stepController = new AbortController()
    const merged = AbortSignal.any([state.controller.signal, stepController.signal])
    state.nudge = () => stepController.abort()
    try {
      await delay(waitMs, undefined, { signal: merged })
    } catch {
      // Aborted either by nudge() or outer controller stop.
    } finally {
      state.nudge = undefined
    }
  }

  private async handlePushTaskUpdate(serverId: string, detailed: DetailedTask): Promise<void> {
    const identity = application.get('McpRuntimeService').getTaskServerIdentity(serverId)
    if (!identity) return
    const snapshot = jobService.findActiveByIdempotencyKey(
      buildMcpTaskIdempotencyKey(serverId, identity.serverKey, detailed.taskId)
    )
    const row = snapshot ? jobToMcpTaskRecord(snapshot, this.monitors.get(snapshot.id)?.latestStatusMessage) : null
    if (!row || isTerminalTaskStatus(row.status)) return
    await this.applyTaskUpdate(row.id, detailed)
  }

  private async applyTaskUpdate(
    taskId: string,
    detailed: DetailedTask,
    options?: { expectedGeneration?: number }
  ): Promise<void> {
    if (this.stopping || this.isWriteQuiesced) return
    const current = this.findTaskRow(taskId)
    if (!current || isTerminalTaskStatus(current.status)) return
    if (current.hostedMountKey && !this.hasValidServerKey(current)) return this.revokeHostedTask(taskId)

    const remoteUpdatedAtMs =
      typeof detailed.lastUpdatedAt === 'string' ? Date.parse(detailed.lastUpdatedAt) : Number.NaN
    if (!isTerminalTaskStatus(detailed.status)) {
      if (
        options?.expectedGeneration !== undefined &&
        this.getTaskUpdateGeneration(taskId) !== options.expectedGeneration
      ) {
        return
      }
      const prevRemoteUpdatedAtMs = this.resolvePrevRemoteUpdatedAtMs(taskId, current)
      if (
        Number.isFinite(remoteUpdatedAtMs) &&
        prevRemoteUpdatedAtMs !== undefined &&
        remoteUpdatedAtMs < prevRemoteUpdatedAtMs
      ) {
        return
      }
    }

    const createdAtMs = Date.parse(detailed.createdAt)
    const nextExpiresAt =
      typeof detailed.ttlMs === 'number'
        ? (Number.isFinite(createdAtMs) ? createdAtMs : current.createdAt) + detailed.ttlMs
        : detailed.ttlMs === null
          ? null
          : current.expiresAt

    if (detailed.status === 'working') {
      const prevRemoteUpdatedAtMs = this.resolvePrevRemoteUpdatedAtMs(taskId, current)
      // Keep outstanding/fulfilled prompt identity until a strictly newer working snapshot confirms advancement.
      if (
        prevRemoteUpdatedAtMs !== undefined &&
        (!Number.isFinite(remoteUpdatedAtMs) || remoteUpdatedAtMs <= prevRemoteUpdatedAtMs) &&
        (current.status === 'input_required' || current.fulfilledInputKeys !== null)
      ) {
        return
      }
      const monitorState = this.monitors.get(taskId)
      if (monitorState) {
        monitorState.fulfilledInputKeys.clear()
        monitorState.inFlightInputKeys.clear()
      }

      const nextStatusMessage = detailed.statusMessage ?? current.statusMessage
      const nextPollInterval = detailed.pollIntervalMs ?? current.pollIntervalMs
      const resolvedExpiresAt = detailed.ttlMs !== undefined ? nextExpiresAt : current.expiresAt

      if (monitorState) {
        monitorState.latestStatusMessage = nextStatusMessage
      }
      this.publishStatusProgress(taskId, 'working', nextStatusMessage)

      // Skip SQLite metadata rewrite when only transient statusMessage changed during steady working polls.
      const persistentFieldsChanged =
        current.status !== 'working' ||
        nextPollInterval !== current.pollIntervalMs ||
        resolvedExpiresAt !== current.expiresAt ||
        current.pendingInputRequests !== null ||
        current.fulfilledInputKeys !== null ||
        current.questionDigest !== null ||
        current.pendingWakeStatus === 'input_required' ||
        current.lastWokeStatus === 'input_required'

      if (!persistentFieldsChanged) {
        this.recordTaskUpdateApplied(taskId, remoteUpdatedAtMs)
        if (nextStatusMessage !== current.statusMessage) {
          this.emitTaskUpdated({ ...current, statusMessage: nextStatusMessage, updatedAt: Date.now() })
        }
        return
      }

      const updated = application.get('DbService').withWriteTx((tx) => {
        const snap = jobService.getByIdTx(tx, taskId)
        const record = snap ? jobToMcpTaskRecord(snap) : null
        if (!snap || !record || isTerminalTaskStatus(record.status)) return null
        const meta = extractMcpTaskJobMetadata(snap)
        const nextMeta: McpTaskJobMetadata = {
          ...meta,
          taskStatus: 'working',
          statusMessage: nextStatusMessage,
          pollIntervalMs: detailed.pollIntervalMs ?? meta.pollIntervalMs,
          expiresAt: detailed.ttlMs !== undefined ? nextExpiresAt : meta.expiresAt,
          pendingInputRequests: null,
          fulfilledInputKeys: null,
          questionDigest: null,
          lastRemoteUpdatedAtMs: mergeRemoteUpdatedAtMs(meta.lastRemoteUpdatedAtMs, remoteUpdatedAtMs),
          ...(meta.pendingWakeStatus === 'input_required' ? { pendingWakeStatus: null } : {}),
          ...(meta.lastWokeStatus === 'input_required' ? { lastWokeStatus: null } : {})
        }
        jobService.setMetadataTx(tx, taskId, nextMeta)
        const after = jobService.getByIdTx(tx, taskId)
        return after ? jobToMcpTaskRecord(after, nextStatusMessage) : null
      })
      if (updated) {
        this.recordTaskUpdateApplied(taskId, remoteUpdatedAtMs)
        this.emitTaskUpdated(updated)
      }
      return
    }

    if (detailed.status === 'input_required') {
      await this.handleInputRequiredUpdate(current, detailed, nextExpiresAt, remoteUpdatedAtMs)
      return
    }

    if (detailed.status === 'completed') {
      const parsedResult = CallToolResultSchema.safeParse(detailed.result)
      let result: CallToolResult | undefined
      let errorText: string | null = null
      let terminalStatus: 'completed' | 'failed' = 'completed'

      if (parsedResult.success) {
        try {
          result = await this.validateAndClampResult(current, parsedResult.data)
        } catch (error) {
          terminalStatus = 'failed'
          errorText = error instanceof Error ? error.message : String(error)
        }
      } else {
        terminalStatus = 'failed'
        errorText = `Invalid MCP task result payload: ${parsedResult.error.message}`
      }

      if (current.hostedMountKey && !this.hasValidServerKey(current)) return this.revokeHostedTask(taskId)
      const updated = this.writeTerminalUpdate(taskId, {
        status: terminalStatus,
        statusMessage: detailed.statusMessage ?? null,
        result: terminalStatus === 'completed' ? (result ?? null) : null,
        errorText
      })
      if (updated) {
        this.stopMonitor(taskId)
        this.publishStatusProgress(taskId, updated.status, updated.statusMessage)
        this.emitTaskUpdated(updated)
        this.notifyFastWaiters(taskId, false)
        this.wakeSessionIfDetached(updated)
      }
      return
    }

    if (detailed.status === 'failed') {
      const updated = this.writeTerminalUpdate(taskId, {
        status: 'failed',
        statusMessage: detailed.statusMessage ?? null,
        errorText: detailed.error.message
      })
      if (updated) {
        this.stopMonitor(taskId)
        this.publishStatusProgress(taskId, updated.status, updated.statusMessage)
        this.emitTaskUpdated(updated)
        this.notifyFastWaiters(taskId, false)
        this.wakeSessionIfDetached(updated)
      }
      return
    }

    if (detailed.status === 'cancelled') {
      const updated = this.writeTerminalUpdate(taskId, {
        status: 'cancelled',
        statusMessage: detailed.statusMessage ?? 'MCP task was cancelled'
      })
      if (updated) {
        this.stopMonitor(taskId)
        this.publishStatusProgress(taskId, updated.status, updated.statusMessage)
        this.emitTaskUpdated(updated)
        this.notifyFastWaiters(taskId, false)
        this.wakeSessionIfDetached(updated)
      }
    }
  }

  private async validateAndClampResult(row: McpTaskRecord, result: CallToolResult): Promise<CallToolResult> {
    if (result.isError) return result
    const inMemory = this.inMemoryClients.get(row.id)
    if (inMemory || row.inProcess) {
      validateStructuredContent(row.toolName, result, this.monitors.get(row.id)?.toolDefinition?.outputSchema)
      return result
    }

    return application.get('McpRuntimeService').validateAndClampTaskToolResult(row.serverId, row.toolName, result)
  }

  private async handleInputRequiredUpdate(
    row: McpTaskRecord,
    detailed: Extract<DetailedTask, { status: 'input_required' }>,
    nextExpiresAt?: number | null,
    remoteUpdatedAtMs?: number
  ): Promise<void> {
    if (this.stopping || this.isWriteQuiesced) return
    const monitorState = this.monitors.get(row.id)
    const isUnfulfilledEntry = ([key, rawRequest]: [string, unknown]): boolean => {
      const sig = stableStringify(rawRequest)
      return (
        monitorState?.fulfilledInputKeys.get(key) !== sig &&
        row.fulfilledInputKeys?.[key] !== sig &&
        monitorState?.inFlightInputKeys.get(key) !== sig
      )
    }
    const pendingEntries = Object.entries(detailed.inputRequests).filter(isUnfulfilledEntry)

    const resolvedExpiresAt =
      detailed.ttlMs === null ? null : typeof detailed.ttlMs === 'number' ? (nextExpiresAt ?? null) : row.expiresAt
    const resolvedPollIntervalMs = detailed.pollIntervalMs ?? row.pollIntervalMs
    const resolvedStatusMessage = detailed.statusMessage ?? row.statusMessage
    const nextRemoteUpdatedAtMs = mergeRemoteUpdatedAtMs(row.lastRemoteUpdatedAtMs, remoteUpdatedAtMs)

    if (pendingEntries.length === 0) {
      // A stale snapshot whose inputs are already fulfilled must not overwrite a newer pending prompt.
      const rowHasActionablePrompt =
        row.status === 'input_required' &&
        row.pendingInputRequests !== null &&
        Object.entries(row.pendingInputRequests).some(isUnfulfilledEntry)
      if (rowHasActionablePrompt) {
        return
      }
      this.recordTaskUpdateApplied(row.id, remoteUpdatedAtMs)
      const hasMetaChange =
        resolvedExpiresAt !== row.expiresAt ||
        resolvedPollIntervalMs !== row.pollIntervalMs ||
        resolvedStatusMessage !== row.statusMessage ||
        nextRemoteUpdatedAtMs !== row.lastRemoteUpdatedAtMs
      if (hasMetaChange) {
        const updatedMetaOnly = application.get('DbService').withWriteTx((tx) => {
          const snap = jobService.getByIdTx(tx, row.id)
          const current = snap ? jobToMcpTaskRecord(snap) : null
          if (!snap || !current || isTerminalTaskStatus(current.status)) return null
          const meta = extractMcpTaskJobMetadata(snap)
          jobService.setMetadataTx(tx, row.id, {
            ...meta,
            statusMessage: detailed.statusMessage ?? current.statusMessage,
            pollIntervalMs: detailed.pollIntervalMs ?? meta.pollIntervalMs,
            lastRemoteUpdatedAtMs: mergeRemoteUpdatedAtMs(meta.lastRemoteUpdatedAtMs, remoteUpdatedAtMs),
            ...(detailed.ttlMs === null
              ? { expiresAt: null }
              : detailed.ttlMs !== undefined
                ? { expiresAt: nextExpiresAt ?? null }
                : {})
          })
          const after = jobService.getByIdTx(tx, row.id)
          return after ? jobToMcpTaskRecord(after) : null
        })
        if (updatedMetaOnly) {
          if (monitorState) monitorState.latestStatusMessage = updatedMetaOnly.statusMessage
          this.publishStatusProgress(updatedMetaOnly.id, updatedMetaOnly.status, updatedMetaOnly.statusMessage)
          this.emitTaskUpdated(updatedMetaOnly)
        }
      }
      return
    }

    const actionableInputRequests = Object.fromEntries(pendingEntries)
    const partitioned = partitionTaskInputRequests(actionableInputRequests)
    const hasInteractiveInput = partitioned.interactiveEntries.length > 0
    const digest = computeQuestionDigest(row.serverId, row.toolName, actionableInputRequests)
    const canonicalDigest = computeCanonicalQuestionDigest(row.serverId, row.toolName, actionableInputRequests)
    const matchesCurrentPrompt = (record: McpTaskRecord): boolean =>
      record.status === 'input_required' &&
      (record.questionDigest === digest ||
        (record.pendingInputRequests !== null &&
          computeCanonicalQuestionDigest(record.serverId, record.toolName, record.pendingInputRequests) ===
            canonicalDigest))
    const samePrompt = matchesCurrentPrompt(row)

    const hasFieldChange =
      !samePrompt ||
      resolvedExpiresAt !== row.expiresAt ||
      resolvedPollIntervalMs !== row.pollIntervalMs ||
      resolvedStatusMessage !== row.statusMessage ||
      nextRemoteUpdatedAtMs !== row.lastRemoteUpdatedAtMs ||
      (!hasInteractiveInput && row.pendingWakeStatus === 'input_required')

    let updated: McpTaskRecord | null = row
    if (hasFieldChange) {
      updated = application.get('DbService').withWriteTx((tx) => {
        const snap = jobService.getByIdTx(tx, row.id)
        const current = snap ? jobToMcpTaskRecord(snap) : null
        if (!snap || !current || isTerminalTaskStatus(current.status)) return null
        const meta = extractMcpTaskJobMetadata(snap)
        const stillUnfulfilled = Object.entries(actionableInputRequests).some(
          ([key, rawReq]) => meta.fulfilledInputKeys?.[key] !== stableStringify(rawReq)
        )
        if (!stillUnfulfilled) return null
        const alreadySamePrompt = matchesCurrentPrompt(current)
        const promptChanged =
          current.status === 'input_required' &&
          !alreadySamePrompt &&
          (current.questionDigest !== null || current.pendingInputRequests !== null)
        const needsDetachedWake =
          !alreadySamePrompt &&
          hasInteractiveInput &&
          meta.detached &&
          Boolean(current.sessionId) &&
          Boolean(current.agentId) &&
          (meta.lastWokeStatus !== 'input_required' || promptChanged)
        const nextMeta: McpTaskJobMetadata = {
          ...meta,
          taskStatus: 'input_required',
          statusMessage: detailed.statusMessage ?? current.statusMessage,
          pollIntervalMs: detailed.pollIntervalMs ?? meta.pollIntervalMs,
          lastRemoteUpdatedAtMs: mergeRemoteUpdatedAtMs(meta.lastRemoteUpdatedAtMs, remoteUpdatedAtMs),
          ...(detailed.ttlMs === null
            ? { expiresAt: null }
            : detailed.ttlMs !== undefined
              ? { expiresAt: nextExpiresAt ?? null }
              : {}),
          pendingInputRequests: alreadySamePrompt
            ? (current.pendingInputRequests ?? actionableInputRequests)
            : actionableInputRequests,
          questionDigest: alreadySamePrompt ? (current.questionDigest ?? digest) : digest,
          ...(needsDetachedWake
            ? { pendingWakeStatus: 'input_required' }
            : !hasInteractiveInput && meta.pendingWakeStatus === 'input_required'
              ? { pendingWakeStatus: null }
              : {})
        }
        jobService.setMetadataTx(tx, row.id, nextMeta)
        const after = jobService.getByIdTx(tx, row.id)
        return after ? jobToMcpTaskRecord(after) : null
      })

      if (!updated) return
      if (monitorState) monitorState.latestStatusMessage = updated.statusMessage
      this.publishStatusProgress(updated.id, 'input_required', updated.statusMessage)
      this.emitTaskUpdated(updated)
    }

    this.recordTaskUpdateApplied(updated.id, remoteUpdatedAtMs)

    // Auto-fulfill non-interactive requests asynchronously so TTL/status polling stays active.
    if (!hasInteractiveInput) {
      if (monitorState) {
        for (const [key, rawRequest] of pendingEntries) {
          monitorState.inFlightInputKeys.set(key, stableStringify(rawRequest))
        }
      }
      void this.inFlightWork.track(
        this.runAutoFulfillTaskInput(updated, partitioned.autoEntries, pendingEntries, monitorState)
      )
      return
    }

    if (samePrompt) return
    this.notifyFastWaiters(row.id, true)
    if (updated.pendingWakeStatus) {
      this.wakeSessionIfDetached(updated)
    }
    void this.inFlightWork.track(
      this.promptInteractiveTaskInput(
        updated,
        partitioned.interactiveEntries,
        updated.questionDigest ?? digest,
        monitorState
      )
    )
  }

  private async runAutoFulfillTaskInput(
    row: McpTaskRecord,
    autoEntries: Array<[string, unknown]>,
    pendingEntries: Array<[string, unknown]>,
    monitorState?: TaskMonitorState
  ): Promise<void> {
    const baseSignal = monitorState?.controller.signal
    const signal = baseSignal ? AbortSignal.any([baseSignal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
    try {
      const autoResponses = await this.resolveAutoInputRequests(row, autoEntries, monitorState?.context, signal)
      if (signal.aborted || this.stopping || this.isWriteQuiesced) return
      if (!this.hasValidServerKey(row)) {
        this.markFailed(row.id, 'MCP server changed or was removed; cannot submit task input')
        return
      }
      await this.remoteUpdateTask(row, autoResponses, signal, monitorState?.context)
      if (this.stopping || this.isWriteQuiesced) return
      const acknowledgedInputKeys: Record<string, string> = {}
      for (const [key, rawRequest] of pendingEntries) {
        acknowledgedInputKeys[key] = stableStringify(rawRequest)
      }
      if (Object.keys(acknowledgedInputKeys).length > 0) {
        application.get('DbService').withWriteTx((tx) => {
          const snap = jobService.getByIdTx(tx, row.id)
          const current = snap ? jobToMcpTaskRecord(snap) : null
          if (!snap || !current || isTerminalTaskStatus(current.status)) return
          const meta = extractMcpTaskJobMetadata(snap)
          jobService.setMetadataTx(tx, row.id, {
            ...meta,
            fulfilledInputKeys: this.mergeFulfilledInputKeys(meta.fulfilledInputKeys, acknowledgedInputKeys)
          })
        })
      }
      if (monitorState) {
        for (const [key, sig] of Object.entries(acknowledgedInputKeys)) {
          monitorState.fulfilledInputKeys.set(key, sig)
        }
        if (monitorState.postInputNudgeTimer) clearTimeout(monitorState.postInputNudgeTimer)
        const minWaitMs = normalizePollIntervalMs(row.pollIntervalMs)
        monitorState.postInputNudgeTimer = setTimeout(() => {
          monitorState.postInputNudgeTimer = undefined
          if (this.stopping || this.isWriteQuiesced) return
          monitorState.nudge?.()
        }, minWaitMs)
      }
    } catch (error) {
      if (signal.aborted || this.stopping || this.isWriteQuiesced) return
      logger.warn('Failed to auto-fulfill MCP task input request', { taskId: row.id, error })
      this.markFailed(row.id, error instanceof Error ? error.message : String(error))
    } finally {
      if (monitorState) {
        for (const [key] of pendingEntries) {
          monitorState.inFlightInputKeys.delete(key)
        }
      }
    }
  }

  private async promptInteractiveTaskInput(
    row: McpTaskRecord,
    interactiveEntries: Array<[string, unknown]>,
    digest: string,
    monitorState?: TaskMonitorState
  ): Promise<void> {
    const host = this.resolveInteractiveHost(row, monitorState?.context)
    const parsedEntries = interactiveEntries.map(([key, raw]) => ({
      key,
      parsed: TaskElicitRequestSchema.safeParse(raw)
    }))
    const allSupported = parsedEntries.length > 0 && parsedEntries.every((entry) => entry.parsed.success)

    if (allSupported && host?.windowId && host.topicId) {
      try {
        const collected: Record<string, { decision: 'accept' | 'decline' | 'cancel'; value?: unknown }> = {}
        let anyNonAccept = false
        for (const entry of parsedEntries) {
          if (!entry.parsed.success) break
          const response = await application.get('McpRuntimeService').requestInteraction({
            serverId: row.serverId,
            windowId: host.windowId,
            topicId: host.topicId,
            kind: 'elicitation',
            payload: entry.parsed.data,
            signal: monitorState?.controller.signal ?? new AbortController().signal,
            taskId: row.id,
            toolName: row.toolName,
            questionDigest: digest
          })
          collected[entry.key] = { decision: response.decision, value: response.value }
          if (response.decision !== 'accept') {
            anyNonAccept = true
          }
        }
        if (this.stopping || this.isWriteQuiesced) return
        await this.respondToTaskInput({
          taskId: row.id,
          sessionId: row.sessionId ?? undefined,
          decision: anyNonAccept ? 'decline' : 'accept',
          responses: collected,
          questionDigest: digest
        })
        return
      } catch (error) {
        logger.debug('Interactive MCP task prompt closed without response; task remains suspended', {
          taskId: row.id,
          error
        })
      }
    }

    await this.maybeNotifyLinkedChannelForInput(row, digest, monitorState)
  }

  private resolveInteractiveHost(
    row: McpTaskRecord,
    context?: McpInteractionContext
  ): { windowId: string; topicId: string } | undefined {
    if (context?.windowId && context.topicId) {
      return { windowId: context.windowId, topicId: context.topicId }
    }
    if (!row.sessionId) return undefined
    const runtimeHost = application.get('AgentSessionRuntimeService').getMcpInteractionHost(row.sessionId)
    if (runtimeHost) {
      return { windowId: runtimeHost.windowId, topicId: runtimeHost.topicId }
    }
    return undefined
  }

  private async maybeNotifyLinkedChannelForInput(
    row: McpTaskRecord,
    digest: string,
    monitorState?: TaskMonitorState
  ): Promise<void> {
    if (!row.sessionId || !row.agentId) return
    if (monitorState?.imAlertedDigest === digest) return
    if (monitorState) monitorState.imAlertedDigest = digest

    try {
      const linked = resolveLinkedNotifyChannel(row.sessionId, row.agentId)
      if (!linked) return
      const adapter = application
        .get('ChannelManager')
        .getAgentAdapters(row.agentId)
        .find((candidate) => candidate.channelId === linked.id && candidate.connected)
      if (!adapter || adapter.notifyChatIds.length === 0) return

      const rawNotice =
        `[MCP Task Input Required] ${row.serverName} / ${row.toolName} (digest: ${digest}). ` +
        `Please open Cherry Studio to confirm or cancel.`
      const message = sanitizeChannelOutput(rawNotice).text
      await Promise.allSettled(adapter.notifyChatIds.map((chatId) => adapter.sendMessage(chatId, message)))
    } catch (error) {
      logger.warn('Failed to send linked IM notification for suspended MCP task', { taskId: row.id, error })
    }
  }

  private async resolveAutoInputRequests(
    row: McpTaskRecord,
    autoEntries: Array<[string, unknown]>,
    context: McpInteractionContext | undefined,
    signal: AbortSignal
  ): Promise<Record<string, unknown>> {
    const runtime = application.get('McpRuntimeService')
    const baseContext: McpInteractionContext = {
      ...context,
      ...(row.sessionId && !context?.sessionId ? { sessionId: row.sessionId } : {}),
      ...(row.topicId && !context?.topicId ? { topicId: row.topicId } : {}),
      ...(row.agentId && !context?.agentId ? { agentId: row.agentId } : {})
    }
    const resolved =
      context?.requestRoots || context?.sample
        ? baseContext
        : (runtime.resolveTaskInteractionContext(row.serverId, baseContext) ?? baseContext)

    const responses: Record<string, unknown> = {}
    for (const [key, rawRequest] of autoEntries) {
      const method = (rawRequest as { method?: unknown } | null)?.method
      if (method === 'roots/list') {
        if (row.hostedMountKey) {
          const mount = this.taskMount(row)
          if (!mount) throw new Error('Hosted MCP task mount expired')
          responses[key] = { roots: mount.roots }
          continue
        }
        if (!resolved.roots || !resolved.requestRoots) {
          throw new Error('MCP roots rejected: no authorization host is available')
        }
        const approved = await resolved.requestRoots(resolved.roots, signal)
        if (!approved) {
          throw new Error('MCP roots request was declined')
        }
        responses[key] = { roots: resolved.roots.map((root) => ({ ...root })) }
      } else if (method === 'sampling/createMessage') {
        if (!resolved.model || !resolved.sample) {
          throw new Error('MCP sampling rejected: no model or authorization host is available')
        }
        const parsed = CreateMessageRequestSchema.parse(rawRequest)
        const withoutTools: CreateMessageRequestParamsBase = { ...parsed.params }
        Reflect.deleteProperty(withoutTools, 'tools')
        Reflect.deleteProperty(withoutTools, 'toolChoice')
        responses[key] = await resolved.sample(withoutTools, signal)
      }
    }
    return responses
  }

  private findTaskRow(taskId: string): McpTaskRecord | undefined {
    const snap = jobService.getById(taskId)
    if (!snap) return undefined
    return jobToMcpTaskRecord(snap, this.monitors.get(taskId)?.latestStatusMessage) ?? undefined
  }

  private hasInProcessTask(remoteTaskId: string): boolean {
    try {
      getCherryBuiltinTaskStore().handle(remoteTaskId)
      return true
    } catch {
      return false
    }
  }

  private taskMount(row: McpTaskRecord) {
    if (!row.hostedMountKey || !row.sessionId || !row.agentId) return
    try {
      const mount =
        this.monitors.get(row.id)?.mount ??
        bindHostedMount(mcpServerService.getById(row.serverId), row.sessionId, row.agentId)
      if (mount?.key === row.hostedMountKey && mount.scope.agentId === row.agentId && mount.current(row.toolName))
        return mount
      return
    } catch {
      return
    }
  }

  private revokeHostedTask(taskId: string) {
    if (this.stopping || this.isWriteQuiesced) return
    const row = this.writeTerminalUpdate(taskId, {
      status: 'cancelled',
      statusMessage: 'Hosted MCP mount expired',
      suppressWake: true
    })
    if (!row) return
    this.stopMonitor(taskId)
    this.publishStatusProgress(taskId, row.status, row.statusMessage)
    this.emitTaskUpdated(row)
    this.notifyFastWaiters(taskId, false)
    // The generation check prevents cancellation from starting or reaching a replacement server.
    if (application.get('McpRuntimeService').getTaskServerIdentity(row.serverId)?.serverKey === row.serverKey)
      void this.inFlightWork
        .track(this.remoteCancelTask(row, AbortSignal.timeout(10_000)))
        .catch((error) => logger.debug('Hosted MCP task cancellation failed', { taskId, error }))
  }

  private hasValidServerKey(row: McpTaskRecord): boolean {
    if (row.hostedMountKey && !this.taskMount(row)) return false
    if (this.inMemoryClients.has(row.id)) return true
    if (row.inProcess) return this.hasInProcessTask(row.remoteTaskId)
    const identity = application.get('McpRuntimeService').getTaskServerIdentity(row.serverId)
    return identity !== null && identity.serverKey === row.serverKey
  }

  private async remoteGetTask(
    row: McpTaskRecord,
    signal?: AbortSignal,
    context?: McpInteractionContext
  ): Promise<DetailedTask> {
    if (row.hostedMountKey) {
      const mount = this.taskMount(row)
      if (!mount) throw new Error('Hosted MCP task mount expired')
      signal = signal ? AbortSignal.any([signal, mount.scope.signal]) : mount.scope.signal
    }
    const inMemory = this.inMemoryClients.get(row.id)
    if (inMemory) {
      try {
        return await inMemory.getTask(row.remoteTaskId, { signal })
      } catch (error) {
        if (row.inProcess && this.hasInProcessTask(row.remoteTaskId)) {
          this.inMemoryClients.delete(row.id)
        } else {
          throw error
        }
      }
    }
    if (row.inProcess) {
      const task = await getCherryBuiltinTaskStore().get(row.remoteTaskId)
      if (!task) throw new Error('Built-in task expired or unavailable')
      return task
    }
    return application.get('McpRuntimeService').getTask(row.serverId, row.remoteTaskId, {
      signal,
      interactionContext: context,
      expectedServerKey: row.serverKey
    })
  }

  private async remoteUpdateTask(
    row: McpTaskRecord,
    responses: Record<string, unknown>,
    signal?: AbortSignal,
    context?: McpInteractionContext
  ): Promise<void> {
    if (row.hostedMountKey) {
      const mount = this.taskMount(row)
      if (!mount) throw new Error('Hosted MCP task mount expired')
      signal = signal ? AbortSignal.any([signal, mount.scope.signal]) : mount.scope.signal
    }
    const inMemory = this.inMemoryClients.get(row.id)
    if (inMemory) {
      try {
        await inMemory.updateTask(row.remoteTaskId, responses, { signal })
        return
      } catch (error) {
        if (row.inProcess && this.hasInProcessTask(row.remoteTaskId)) {
          this.inMemoryClients.delete(row.id)
        } else {
          throw error
        }
      }
    }
    if (row.inProcess) {
      if (!(await getCherryBuiltinTaskStore().update(row.remoteTaskId, parseTaskInputResponses(responses))))
        throw new Error('Built-in task expired or unavailable')
      return
    }
    await application.get('McpRuntimeService').updateTask(row.serverId, row.remoteTaskId, responses, {
      signal,
      interactionContext: context,
      expectedServerKey: row.serverKey
    })
  }

  private async remoteCancelTask(row: McpTaskRecord, signal?: AbortSignal): Promise<void> {
    const inMemory = this.inMemoryClients.get(row.id)
    if (inMemory) {
      try {
        await inMemory.cancel(row.remoteTaskId, { signal })
        return
      } catch (error) {
        if (row.inProcess && this.hasInProcessTask(row.remoteTaskId)) {
          this.inMemoryClients.delete(row.id)
        } else {
          throw error
        }
      }
    }
    if (row.inProcess) {
      await getCherryBuiltinTaskStore().cancel(row.remoteTaskId)
      return
    }
    await application
      .get('McpRuntimeService')
      .cancelTask(row.serverId, row.remoteTaskId, { signal, expectedServerKey: row.serverKey })
  }

  // SDK get() validates completed output before returning the snapshot. InvalidResult can also mean a malformed intermediate snapshot.
  private failRejectedTask(taskId: string, error: unknown): boolean {
    if (
      ProtocolError.isInstance(error) &&
      (error.code === ProtocolErrorCode.InvalidParams || error.code === ProtocolErrorCode.InvalidRequest)
    ) {
      this.markFailed(taskId, error.message)
      return true
    }
    return false
  }

  private markFailed(taskId: string, errorText: string): void {
    if (this.stopping || this.isWriteQuiesced) return
    const updated = this.writeTerminalUpdate(taskId, {
      status: 'failed',
      statusMessage: errorText,
      errorText
    })
    if (updated) {
      this.stopMonitor(taskId)
      this.publishStatusProgress(taskId, updated.status, updated.statusMessage)
      this.emitTaskUpdated(updated)
      this.notifyFastWaiters(taskId, false)
      this.wakeSessionIfDetached(updated)
    }
  }

  private mergeFulfilledInputKeys(
    existing: Record<string, string> | null | undefined,
    added: Record<string, string>
  ): Record<string, string> | null {
    const merged: Record<string, string> = { ...existing, ...added }
    return Object.keys(merged).length > 0 ? merged : null
  }

  private writeTerminalUpdate(
    taskId: string,
    patch: {
      status: 'completed' | 'failed' | 'cancelled'
      statusMessage: string | null
      result?: CallToolResult | null
      errorText?: string | null
      suppressWake?: boolean
    }
  ): McpTaskRecord | null {
    return application.get('DbService').withWriteTx((tx) => {
      const snap = jobService.getByIdTx(tx, taskId)
      const row = snap ? jobToMcpTaskRecord(snap) : null
      if (!snap || !row || isTerminalTaskStatus(row.status)) return null

      const meta = extractMcpTaskJobMetadata(snap)
      const needsWake =
        meta.detached && Boolean(row.sessionId) && Boolean(row.agentId) && meta.lastWokeStatus !== patch.status
      const resolvedErrorText = patch.errorText !== undefined ? patch.errorText : meta.errorText
      const nextMeta: McpTaskJobMetadata = {
        ...meta,
        taskStatus: patch.status,
        statusMessage: patch.statusMessage,
        pendingInputRequests: null,
        fulfilledInputKeys: null,
        questionDigest: null,
        pendingWakeStatus: needsWake && !patch.suppressWake ? patch.status : null,
        ...(patch.errorText !== undefined ? { errorText: patch.errorText } : {})
      }
      jobService.setMetadataTx(tx, taskId, nextMeta)

      const terminalError: JobError | null =
        patch.status === 'completed'
          ? null
          : {
              code: patch.status === 'cancelled' ? 'JOB_CANCELLED' : 'MCP_TASK_FAILED',
              message: resolvedErrorText ?? patch.statusMessage ?? `MCP task ${patch.status}`,
              retryable: false
            }
      jobService.setTerminalTx(tx, taskId, patch.status, patch.result, terminalError)

      const updated = jobService.getByIdTx(tx, taskId)
      return updated ? jobToMcpTaskRecord(updated) : null
    })
  }

  private wakeSessionIfDetached(row: McpTaskRecord): void {
    if (this.stopping || this.isWriteQuiesced) return
    if (!row.detached || !row.sessionId || !row.agentId) return
    if (row.hostedMountKey && !this.hasValidServerKey(row)) {
      application.get('DbService').withWriteTx((tx) => {
        const snap = jobService.getByIdTx(tx, row.id)
        if (snap) jobService.setMetadataTx(tx, row.id, { ...extractMcpTaskJobMetadata(snap), pendingWakeStatus: null })
      })
      return
    }
    const targetStatus = row.pendingWakeStatus ?? row.status
    if (row.lastWokeStatus === targetStatus && !row.pendingWakeStatus) return

    try {
      application.get('AgentSessionDeliveryService').accept({
        senderAgentId: row.agentId,
        senderSessionId: row.sessionId,
        receiverSessionId: row.sessionId,
        content: buildTaskWakeupMessage(row),
        replyPolicy: 'none',
        wakeupKind: 'mcp-task',
        beforePersist: (tx) => {
          const snap = jobService.getByIdTx(tx, row.id)
          if (!snap) throw new McpTaskWakeupAbortedError()
          const meta = extractMcpTaskJobMetadata(snap)
          if (row.pendingWakeStatus && meta.pendingWakeStatus !== targetStatus) {
            throw new McpTaskWakeupAbortedError()
          }
          if (meta.lastWokeStatus === targetStatus && !meta.pendingWakeStatus) {
            throw new McpTaskWakeupAbortedError()
          }
        },
        onPersist: (tx) => {
          const snap = jobService.getByIdTx(tx, row.id)
          if (!snap) return
          const meta = extractMcpTaskJobMetadata(snap)
          jobService.setMetadataTx(tx, row.id, {
            ...meta,
            lastWokeStatus: targetStatus,
            wakeSentAt: Date.now(),
            pendingWakeStatus: null
          })
        }
      })
    } catch (error) {
      if (error instanceof McpTaskWakeupAbortedError) return
      logger.warn('Failed to deliver MCP task wakeup to session; will retry', {
        taskId: row.id,
        sessionId: row.sessionId,
        error
      })
    }
  }

  private publishStatusProgress(taskId: string, status: McpTaskStatus, statusMessage: string | null): void {
    try {
      application
        .get('CacheService')
        .setShared(
          `${JOB_PROGRESS_KEY_PREFIX}${taskId}`,
          { progress: 0, detail: { status, statusMessage } },
          PROGRESS_CACHE_TTL_MS
        )
    } catch {
      // CacheService may not be mounted in headless tests.
    }
  }

  private notifyFastWaiters(taskId: string, needsInteraction: boolean): void {
    const waiters = this.fastWaiters.get(taskId)
    if (!waiters) return
    for (const waiter of waiters) {
      if (needsInteraction) waiter.onNeedsInteraction()
      else waiter.resolve()
    }
  }

  private emitTaskUpdated(row: McpTaskRecord): void {
    mcpAutomationReadService.notifyTaskChanged(row.id)
  }
}

import { setTimeout as delay } from 'node:timers/promises'

import type { CallToolResult, CreateMessageRequestParamsBase, Progress, Tool } from '@modelcontextprotocol/client'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker'
import {
  CallToolResultSchema,
  CreateMessageRequestSchema,
  ElicitRequestFormParamsSchema,
  ElicitRequestSchema,
  ElicitRequestURLParamsSchema,
  ElicitResultSchema
} from '@modelcontextprotocol/core'
import { and, desc, eq, inArray, isNotNull, type SQL } from 'drizzle-orm'
import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import { sanitizeChannelOutput } from '@main/ai/channels'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import {
  DEFAULT_TASK_POLL_INTERVAL_MS,
  type CreateTaskResult,
  type DetailedTask,
  isTerminalTaskStatus,
  normalizePollIntervalMs,
  type TasksClientExtension
} from '@main/ai/mcp/extensions/tasks'
import type { McpToolAudience } from '@main/ai/mcp/mcpAppTool'
import { resolveLinkedNotifyChannel } from '@main/ai/runtime/linkedNotifyChannel'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { mcpTaskTable, type McpTaskRow } from '@main/data/db/schemas/mcpTask'
import type { McpTaskDetail, McpTaskStatus, McpTaskSummary } from '@shared/types/mcpTasks'

import {
  buildDetachedTaskToolResult,
  buildTaskWakeupMessage,
  computeQuestionDigest,
  partitionTaskInputRequests,
  rowToMcpTaskDetail,
  rowToMcpTaskSummary
} from './taskFormatting'

const logger = loggerService.withContext('McpTaskService')

const TaskElicitRequestSchema = ElicitRequestSchema.extend({
  params: z.union([ElicitRequestFormParamsSchema, ElicitRequestURLParamsSchema.partial({ elicitationId: true })])
})

export const DEFAULT_FAST_PATH_MS = 15_000
const WAKEUP_RETRY_SWEEP_MS = 15_000
const NON_TERMINAL_STATUSES: readonly McpTaskStatus[] = ['working', 'input_required']

interface TaskMonitorState {
  controller: AbortController
  context?: McpInteractionContext
  nudge?: () => void
  processingInputKey?: string
  lastFulfilledDigest?: string
  imAlertedDigest?: string
  postInputNudgeTimer?: ReturnType<typeof setTimeout>
  toolDefinition?: Tool
}

interface FastPathWaiter {
  resolve: () => void
  onNeedsInteraction: () => void
}

/**
 * Coordinates durable MCP background tasks (`io.modelcontextprotocol/tasks`, SEP-2663):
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
  private fastPathMsOverride?: number
  private stopping = false

  /** Override fast-path window for deterministic tests. Pass undefined to restore default (15s). */
  public setFastPathMsForTesting(ms?: number): void {
    this.fastPathMsOverride = ms
  }

  protected override onInit(): void {
    this.stopping = false
    const runtime = application.get('McpRuntimeService')
    this.registerDisposable(
      runtime.onTaskUpdated(({ serverId, task }) => {
        void this.handlePushTaskUpdate(serverId, task).catch((error) => {
          logger.warn('Failed to apply pushed MCP task update', { serverId, remoteTaskId: task.taskId, error })
        })
      })
    )
  }

  protected override async onAllReady(): Promise<void> {
    if (this.stopping) return
    this.recoverPersistedTasks()
    this.registerInterval(() => this.flushPendingWakeups(), WAKEUP_RETRY_SWEEP_MS)
  }

  protected override async onStop(): Promise<void> {
    this.stopping = true
    for (const state of this.monitors.values()) {
      state.controller.abort(new DOMException('McpTaskService stopped', 'AbortError'))
    }
    this.monitors.clear()
    this.inMemoryClients.clear()
    for (const waiters of this.fastWaiters.values()) {
      for (const waiter of waiters) waiter.resolve()
    }
    this.fastWaiters.clear()
  }

  /**
   * Invoke an MCP tool with SEP-2663 task support.
   * Synchronous tool results return unchanged; task handles wait through the fast-path window
   * and auto-detach for Agent Sessions when long-running or needing interactive user input.
   */
  public async callToolWithTaskSupport(params: {
    serverId: string
    name: string
    args: unknown
    audience?: McpToolAudience
    callId?: string
    scope?: string
    signal?: AbortSignal
    onProgress?: (progress: Progress) => void
    interactionContext?: McpInteractionContext
    fastPathMs?: number
  }): Promise<CallToolResult> {
    const runtime = application.get('McpRuntimeService')
    const outcome = await runtime.callToolOrTask({
      serverId: params.serverId,
      name: params.name,
      args: params.args,
      audience: params.audience,
      callId: params.callId,
      scope: params.scope,
      signal: params.signal,
      onProgress: params.onProgress,
      interactionContext: params.interactionContext
    })
    if (outcome.kind === 'complete') return outcome.result

    const identity = runtime.getTaskServerIdentity(params.serverId)
    if (!identity) {
      throw new Error(`MCP server unavailable while starting task: ${params.serverId}`)
    }

    return this.coordinateStartedTask({
      identity,
      toolName: params.name,
      initialTask: outcome.task,
      signal: params.signal,
      interactionContext: params.interactionContext,
      fastPathMs: params.fastPathMs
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
    return this.coordinateStartedTask(params)
  }

  private async coordinateStartedTask(params: {
    identity: { id: string; name: string; serverKey: string }
    client?: TasksClientExtension
    toolName: string
    initialTask: CreateTaskResult
    toolDefinition?: Tool
    signal?: AbortSignal
    interactionContext?: McpInteractionContext
    fastPathMs?: number
  }): Promise<CallToolResult> {
    const row = this.createTaskRow(params.identity, params.toolName, params.initialTask, params.interactionContext)
    if (params.client) {
      this.inMemoryClients.set(row.id, params.client)
    }
    this.emitTaskUpdated(row)
    this.ensureMonitor(row.id, params.interactionContext, params.toolDefinition)

    const runtime = application.get('McpRuntimeService')
    if (!params.client) {
      const activeIds = application
        .get('DbService')
        .getDb()
        .select({ remoteTaskId: mcpTaskTable.remoteTaskId })
        .from(mcpTaskTable)
        .where(
          and(
            eq(mcpTaskTable.serverId, params.identity.id),
            eq(mcpTaskTable.serverKey, params.identity.serverKey),
            inArray(mcpTaskTable.status, [...NON_TERMINAL_STATUSES])
          )
        )
        .all()
        .map((r) => r.remoteTaskId)
      void runtime.subscribeTaskNotifications?.(params.identity.id, activeIds)?.catch(() => undefined)
    }

    // SEP-2663 permits completed, failed, and input_required seeds; fetch DetailedTask immediately
    // before settling or detaching so results, errors, and inputRequests are authoritative.
    if (params.initialTask.status !== 'working') {
      try {
        const detailed = await this.remoteGetTask(row, params.signal, params.interactionContext)
        await this.applyTaskUpdate(row.id, detailed)
      } catch (error) {
        logger.warn('Failed to fetch initial DetailedTask for non-working seed', {
          taskId: row.id,
          seedStatus: params.initialTask.status,
          error
        })
      }
    }

    const canDetach = Boolean(params.interactionContext?.sessionId)
    const fastWindowMs = params.fastPathMs ?? this.fastPathMsOverride ?? DEFAULT_FAST_PATH_MS
    return this.waitFastPathOrDetach(row.id, {
      canDetach,
      fastWindowMs,
      signal: params.signal
    })
  }

  public listTasks(filter?: {
    sessionId?: string
    topicId?: string
    status?: McpTaskStatus
    includeTerminal?: boolean
  }): McpTaskSummary[] {
    const conditions: SQL[] = []
    if (filter?.sessionId !== undefined) conditions.push(eq(mcpTaskTable.sessionId, filter.sessionId))
    if (filter?.topicId !== undefined) conditions.push(eq(mcpTaskTable.topicId, filter.topicId))
    if (filter?.status !== undefined) {
      conditions.push(eq(mcpTaskTable.status, filter.status))
    } else if (!filter?.includeTerminal) {
      conditions.push(inArray(mcpTaskTable.status, [...NON_TERMINAL_STATUSES]))
    }

    const rows = application
      .get('DbService')
      .getDb()
      .select()
      .from(mcpTaskTable)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(mcpTaskTable.updatedAt))
      .all()

    return rows.map(rowToMcpTaskSummary)
  }

  public async getTask(
    taskId: string,
    opts?: { sessionId?: string; refresh?: boolean }
  ): Promise<McpTaskDetail | null> {
    const initial = this.findTaskRow(taskId)
    if (!initial) return null
    if (opts?.sessionId !== undefined && initial.sessionId !== opts.sessionId) return null

    if (opts?.refresh && !isTerminalTaskStatus(initial.status as McpTaskStatus)) {
      if (this.hasValidServerKey(initial)) {
        try {
          const detailed = await this.remoteGetTask(initial, undefined, this.monitors.get(initial.id)?.context)
          await this.applyTaskUpdate(initial.id, detailed)
        } catch (error) {
          logger.warn('Failed to refresh MCP task status', { taskId, error })
        }
      } else {
        this.markFailed(initial.id, 'MCP server changed or was removed; cannot refresh task safely')
      }
    }

    const latest = this.findTaskRow(taskId)
    return latest ? rowToMcpTaskDetail(latest) : null
  }

  public async cancelTask(taskId: string, opts?: { sessionId?: string }): Promise<boolean> {
    const row = this.findTaskRow(taskId)
    if (!row) return false
    if (opts?.sessionId !== undefined && row.sessionId !== opts.sessionId) return false
    if (isTerminalTaskStatus(row.status as McpTaskStatus)) return false

    if (!this.hasValidServerKey(row)) {
      const updated = this.writeTerminalUpdate(row.id, {
        status: 'cancelled',
        statusMessage: 'Cancelled (MCP server changed or removed)'
      })
      if (updated) {
        this.stopMonitor(row.id)
        this.emitTaskUpdated(updated)
        this.notifyFastWaiters(row.id, false)
        this.wakeSessionIfDetached(updated)
      }
      return Boolean(updated)
    }

    await this.remoteCancelTask(row, AbortSignal.timeout(10_000))

    application
      .get('DbService')
      .withWriteTx((tx) =>
        tx.update(mcpTaskTable).set({ cancelRequestedAt: Date.now() }).where(eq(mcpTaskTable.id, row.id)).run()
      )

    const monitorState = this.monitors.get(row.id)
    try {
      const detailed = await this.remoteGetTask(row, AbortSignal.timeout(10_000), monitorState?.context)
      await this.applyTaskUpdate(row.id, detailed)
      const latest = this.findTaskRow(row.id)
      if (latest && !isTerminalTaskStatus(latest.status as McpTaskStatus)) {
        this.ensureMonitor(row.id, monitorState?.context, monitorState?.toolDefinition)
        this.monitors.get(row.id)?.nudge?.()
      }
    } catch (error) {
      logger.warn('Failed to fetch remote MCP task state after tasks/cancel; keeping monitor active', {
        taskId,
        error
      })
      this.ensureMonitor(row.id, monitorState?.context, monitorState?.toolDefinition)
    }
    return true
  }

  public async respondToTaskInput(params: {
    taskId: string
    decision: 'accept' | 'decline' | 'cancel'
    value?: unknown
    responses?: Record<string, { decision: 'accept' | 'decline' | 'cancel'; value?: unknown }>
    questionDigest?: string
  }): Promise<boolean> {
    const row = this.findTaskRow(params.taskId)
    if (!row || row.status !== 'input_required' || !row.pendingInputRequestsJson) return false

    if (params.questionDigest !== undefined && params.questionDigest !== row.questionDigest) {
      throw new Error('Task input request changed; please review the updated prompt')
    }
    if (!this.hasValidServerKey(row)) {
      this.markFailed(row.id, 'MCP server changed or was removed; cannot submit task input')
      return false
    }

    const partitioned = partitionTaskInputRequests(row.pendingInputRequestsJson)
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

    const fulfilledDigest = row.questionDigest ?? undefined
    const resumed = application.get('DbService').withWriteTx((tx) => {
      const current = tx.select().from(mcpTaskTable).where(eq(mcpTaskTable.id, row.id)).get()
      if (!current || current.status !== 'input_required') return null
      return tx
        .update(mcpTaskTable)
        .set({
          status: 'working',
          statusMessage: null,
          pendingInputRequestsJson: null,
          questionDigest: null,
          pendingWakeStatus: null
        })
        .where(eq(mcpTaskTable.id, row.id))
        .returning()
        .get()
    })

    if (resumed) {
      this.emitTaskUpdated(resumed)
      this.ensureMonitor(resumed.id, monitorState?.context, monitorState?.toolDefinition)
      const activeState = this.monitors.get(resumed.id)
      if (activeState) {
        if (fulfilledDigest) activeState.lastFulfilledDigest = fulfilledDigest
        if (activeState.postInputNudgeTimer) clearTimeout(activeState.postInputNudgeTimer)
        const minWaitMs = normalizePollIntervalMs(resumed.pollIntervalMs ?? DEFAULT_TASK_POLL_INTERVAL_MS)
        activeState.postInputNudgeTimer = setTimeout(() => {
          activeState.postInputNudgeTimer = undefined
          activeState.nudge?.()
        }, minWaitMs)
      }
    }
    return true
  }

  /** Re-attach monitors to unfinished tasks persisted before shutdown/restart and retry pending wakeups. */
  public recoverPersistedTasks(): void {
    const activeRows = application
      .get('DbService')
      .getDb()
      .select()
      .from(mcpTaskTable)
      .where(inArray(mcpTaskTable.status, [...NON_TERMINAL_STATUSES]))
      .all()

    const now = Date.now()
    for (const row of activeRows) {
      if (row.expiresAt !== null && row.expiresAt <= now) {
        this.markFailed(row.id, 'Task expired (TTL exceeded)')
        continue
      }
      if (!this.hasValidServerKey(row)) {
        this.markFailed(row.id, 'MCP server changed or was removed; cannot resume task safely')
        continue
      }
      if (row.status === 'input_required') {
        this.emitTaskUpdated(row)
      }
      this.ensureMonitor(row.id)
    }

    this.flushPendingWakeups()
  }

  public flushPendingWakeups(): void {
    if (this.stopping) return
    const pendingRows = application
      .get('DbService')
      .getDb()
      .select()
      .from(mcpTaskTable)
      .where(isNotNull(mcpTaskTable.pendingWakeStatus))
      .all()
    for (const row of pendingRows) {
      this.wakeSessionIfDetached(row)
    }
  }

  private createTaskRow(
    identity: { id: string; name: string; serverKey: string },
    toolName: string,
    task: CreateTaskResult,
    interactionContext?: McpInteractionContext
  ): McpTaskRow {
    const createdAt = Date.now()
    const expiresAt = task.ttlMs !== null ? createdAt + task.ttlMs : null
    // Persist non-'working' seeds initially as 'working' so monitor/fast-path fetches full DetailedTask first.
    const initialStatus: McpTaskStatus = 'working'
    return application.get('DbService').withWriteTx((tx) => {
      const existing = tx
        .select()
        .from(mcpTaskTable)
        .where(
          and(
            eq(mcpTaskTable.serverId, identity.id),
            eq(mcpTaskTable.serverKey, identity.serverKey),
            eq(mcpTaskTable.remoteTaskId, task.taskId)
          )
        )
        .get()
      if (existing && existing.sessionId !== null && existing.sessionId !== (interactionContext?.sessionId ?? null)) {
        throw new Error(`MCP task handle "${task.taskId}" conflicts with existing owner session ${existing.sessionId}`)
      }
      return tx
        .insert(mcpTaskTable)
        .values({
          serverId: identity.id,
          serverName: identity.name,
          serverKey: identity.serverKey,
          remoteTaskId: task.taskId,
          toolName,
          agentId: interactionContext?.agentId ?? null,
          sessionId: interactionContext?.sessionId ?? null,
          topicId: interactionContext?.topicId ?? null,
          status: initialStatus,
          statusMessage: task.statusMessage ?? null,
          pollIntervalMs: task.pollIntervalMs ?? null,
          ttlMs: task.ttlMs,
          expiresAt,
          detached: false,
          createdAt,
          updatedAt: createdAt
        })
        .onConflictDoUpdate({
          target: [mcpTaskTable.serverId, mcpTaskTable.serverKey, mcpTaskTable.remoteTaskId],
          set: {
            serverName: identity.name,
            toolName,
            status: initialStatus,
            statusMessage: task.statusMessage ?? null,
            pollIntervalMs: task.pollIntervalMs ?? null,
            ttlMs: task.ttlMs,
            expiresAt,
            updatedAt: createdAt
          }
        })
        .returning()
        .get()
    })
  }

  private async waitFastPathOrDetach(
    taskId: string,
    options: { canDetach: boolean; fastWindowMs: number; signal?: AbortSignal }
  ): Promise<CallToolResult> {
    const checkSettled = (): CallToolResult | undefined => {
      const row = this.findTaskRow(taskId)
      if (!row) throw new Error(`MCP task disappeared: ${taskId}`)
      if (row.status === 'completed') {
        return row.resultJson ?? { content: [{ type: 'text', text: row.statusMessage ?? 'MCP task completed.' }] }
      }
      if (row.status === 'failed' || row.status === 'cancelled') {
        if (row.resultJson) return row.resultJson
        return {
          isError: true,
          content: [{ type: 'text', text: row.errorText ?? row.statusMessage ?? `MCP task ${row.status}` }]
        }
      }
      return undefined
    }

    const immediate = checkSettled()
    if (immediate) return immediate

    let detachedTrigger = 'settled' as 'timeout' | 'input_required' | 'aborted' | 'settled'
    let resolveWait!: () => void
    const waitPromise = new Promise<void>((resolve) => {
      resolveWait = resolve
    })

    const waiter: FastPathWaiter = {
      resolve: () => resolveWait(),
      onNeedsInteraction: () => {
        if (options.canDetach) {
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
    if (options.canDetach && Number.isFinite(options.fastWindowMs)) {
      timer = setTimeout(
        () => {
          detachedTrigger = 'timeout'
          resolveWait()
        },
        Math.max(0, options.fastWindowMs)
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

    const settled = checkSettled()
    if (settled) return settled

    if (detachedTrigger === 'aborted' || options.signal?.aborted) {
      await this.cancelTask(taskId)
      throw options.signal?.reason instanceof Error
        ? options.signal.reason
        : new DOMException('MCP tool call aborted', 'AbortError')
    }

    const detachedRow = application
      .get('DbService')
      .withWriteTx((tx) =>
        tx.update(mcpTaskTable).set({ detached: true }).where(eq(mcpTaskTable.id, taskId)).returning().get()
      )
    const current = detachedRow ?? this.findTaskRow(taskId)!
    const summary = rowToMcpTaskSummary(current)
    this.emitTaskUpdated(current)
    return buildDetachedTaskToolResult(summary)
  }

  private ensureMonitor(taskId: string, context?: McpInteractionContext, toolDefinition?: Tool): void {
    const existing = this.monitors.get(taskId)
    if (existing) {
      if (context && !existing.context) existing.context = context
      if (toolDefinition && !existing.toolDefinition) existing.toolDefinition = toolDefinition
      return
    }
    const controller = new AbortController()
    const state: TaskMonitorState = { controller, context, toolDefinition }
    this.monitors.set(taskId, state)
    void this.runMonitorLoop(taskId, state).finally(() => {
      if (this.monitors.get(taskId) === state) this.monitors.delete(taskId)
    })
  }

  private stopMonitor(taskId: string): void {
    const state = this.monitors.get(taskId)
    if (state) {
      if (state.postInputNudgeTimer) {
        clearTimeout(state.postInputNudgeTimer)
        state.postInputNudgeTimer = undefined
      }
      state.controller.abort(new DOMException('Task monitor stopped', 'AbortError'))
      this.monitors.delete(taskId)
    }
    this.inMemoryClients.delete(taskId)
  }

  private async runMonitorLoop(taskId: string, state: TaskMonitorState): Promise<void> {
    const { signal } = state.controller

    while (!signal.aborted && !this.stopping) {
      const row = this.findTaskRow(taskId)
      if (!row || isTerminalTaskStatus(row.status as McpTaskStatus)) return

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
          const detailed = await this.remoteGetTask(row, signal, state.context)
          await this.applyTaskUpdate(row.id, detailed)
        } catch (error) {
          if (signal.aborted || this.stopping) return
          logger.warn('MCP task status poll failed; retrying after interval', {
            taskId: row.id,
            remoteTaskId: row.remoteTaskId,
            error
          })
        }
      }

      const latest = this.findTaskRow(taskId)
      if (!latest || isTerminalTaskStatus(latest.status as McpTaskStatus)) return

      const baseWaitMs = normalizePollIntervalMs(latest.pollIntervalMs ?? DEFAULT_TASK_POLL_INTERVAL_MS)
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
    const row = application
      .get('DbService')
      .getDb()
      .select()
      .from(mcpTaskTable)
      .where(
        and(
          eq(mcpTaskTable.serverId, serverId),
          eq(mcpTaskTable.serverKey, identity.serverKey),
          eq(mcpTaskTable.remoteTaskId, detailed.taskId)
        )
      )
      .get()
    if (!row || isTerminalTaskStatus(row.status as McpTaskStatus)) return
    await this.applyTaskUpdate(row.id, detailed)
  }

  private async applyTaskUpdate(taskId: string, detailed: DetailedTask): Promise<void> {
    const current = this.findTaskRow(taskId)
    if (!current || isTerminalTaskStatus(current.status as McpTaskStatus)) return

    const createdAtMs = Date.parse(detailed.createdAt)
    const nextExpiresAt =
      detailed.ttlMs !== null ? (Number.isFinite(createdAtMs) ? createdAtMs : current.createdAt) + detailed.ttlMs : null

    if (detailed.status === 'working') {
      const monitorState = this.monitors.get(taskId)
      if (monitorState) monitorState.lastFulfilledDigest = undefined
      const updated = application.get('DbService').withWriteTx((tx) => {
        const row = tx.select().from(mcpTaskTable).where(eq(mcpTaskTable.id, taskId)).get()
        if (!row || isTerminalTaskStatus(row.status as McpTaskStatus)) return null
        return tx
          .update(mcpTaskTable)
          .set({
            status: 'working',
            statusMessage: detailed.statusMessage ?? row.statusMessage,
            pollIntervalMs: detailed.pollIntervalMs ?? row.pollIntervalMs,
            ttlMs: detailed.ttlMs ?? row.ttlMs,
            expiresAt: detailed.ttlMs !== undefined ? nextExpiresAt : row.expiresAt,
            pendingInputRequestsJson: null,
            questionDigest: null
          })
          .where(eq(mcpTaskTable.id, taskId))
          .returning()
          .get()
      })
      if (updated) this.emitTaskUpdated(updated)
      return
    }

    if (detailed.status === 'input_required') {
      await this.handleInputRequiredUpdate(current, detailed, nextExpiresAt)
      return
    }

    if (detailed.status === 'completed') {
      const parsedResult = CallToolResultSchema.safeParse(detailed.result)
      let resultJson: CallToolResult | undefined
      let errorText: string | null = null
      let terminalStatus: 'completed' | 'failed' = 'completed'

      if (parsedResult.success) {
        try {
          resultJson = await this.validateAndClampResult(current, parsedResult.data)
        } catch (error) {
          terminalStatus = 'failed'
          errorText = error instanceof Error ? error.message : String(error)
        }
      } else {
        terminalStatus = 'failed'
        errorText = `Invalid MCP task result payload: ${parsedResult.error.message}`
      }

      const updated = this.writeTerminalUpdate(taskId, {
        status: terminalStatus,
        statusMessage: detailed.statusMessage ?? null,
        resultJson: terminalStatus === 'completed' ? (resultJson ?? null) : null,
        errorText
      })
      if (updated) {
        this.stopMonitor(taskId)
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
        this.emitTaskUpdated(updated)
        this.notifyFastWaiters(taskId, false)
        this.wakeSessionIfDetached(updated)
      }
    }
  }

  private async validateAndClampResult(row: McpTaskRow, result: CallToolResult): Promise<CallToolResult> {
    if (result.isError) return result
    const inMemory = this.inMemoryClients.get(row.id)
    if (inMemory) {
      const definition = this.monitors.get(row.id)?.toolDefinition
      if (definition?.outputSchema) {
        if (result.structuredContent === undefined) {
          throw new Error(`Tool ${row.toolName} did not return its declared structured content`)
        }
        const checked = new CfWorkerJsonSchemaValidator().getValidator(definition.outputSchema)(
          result.structuredContent
        )
        if (!checked.valid) {
          throw new Error(
            checked.errorMessage || `Structured content for ${row.toolName} failed outputSchema validation`
          )
        }
      }
      return result
    }

    const runtime = application.get('McpRuntimeService')
    if (typeof runtime.validateAndClampTaskToolResult === 'function') {
      return runtime.validateAndClampTaskToolResult(row.serverId, row.toolName, result)
    }
    return runtime.clampTaskToolResult(row.serverId, row.toolName, result)
  }

  private async handleInputRequiredUpdate(
    row: McpTaskRow,
    detailed: Extract<DetailedTask, { status: 'input_required' }>,
    nextExpiresAt?: number | null
  ): Promise<void> {
    const monitorState = this.monitors.get(row.id)
    const partitioned = partitionTaskInputRequests(detailed.inputRequests)
    const digest = computeQuestionDigest(row.serverId, row.toolName, detailed.inputRequests)

    if (monitorState?.lastFulfilledDigest && monitorState.lastFulfilledDigest === digest) {
      return
    }

    // Auto-fulfill non-interactive requests (roots/list, sampling/createMessage) strictly via authorized context.
    if (partitioned.interactiveEntries.length === 0) {
      if (monitorState?.processingInputKey === digest) return
      if (monitorState) monitorState.processingInputKey = digest
      try {
        const autoResponses = await this.resolveAutoInputRequests(
          row,
          partitioned.autoEntries,
          monitorState?.context,
          monitorState?.controller.signal ?? AbortSignal.timeout(30_000)
        )
        await this.remoteUpdateTask(
          row,
          autoResponses,
          monitorState?.controller.signal ?? AbortSignal.timeout(30_000),
          monitorState?.context
        )
        if (monitorState) monitorState.lastFulfilledDigest = digest
      } catch (error) {
        logger.warn('Failed to auto-fulfill MCP task input request', { taskId: row.id, error })
        this.markFailed(row.id, error instanceof Error ? error.message : String(error))
      } finally {
        if (monitorState?.processingInputKey === digest) monitorState.processingInputKey = undefined
      }
      return
    }

    // Any elicitation/create (or unknown method) always suspends for explicit user confirmation.
    const updated = application.get('DbService').withWriteTx((tx) => {
      const current = tx.select().from(mcpTaskTable).where(eq(mcpTaskTable.id, row.id)).get()
      if (!current || isTerminalTaskStatus(current.status as McpTaskStatus)) return null
      if (current.status === 'input_required' && current.questionDigest === digest) return null
      const needsDetachedWake =
        current.detached &&
        Boolean(current.sessionId) &&
        Boolean(current.agentId) &&
        current.lastWokeStatus !== 'input_required'
      return tx
        .update(mcpTaskTable)
        .set({
          status: 'input_required',
          statusMessage: detailed.statusMessage ?? current.statusMessage,
          pollIntervalMs: detailed.pollIntervalMs ?? current.pollIntervalMs,
          ttlMs: detailed.ttlMs ?? current.ttlMs,
          ...(detailed.ttlMs !== undefined ? { expiresAt: nextExpiresAt ?? current.expiresAt } : {}),
          pendingInputRequestsJson: detailed.inputRequests,
          questionDigest: digest,
          ...(needsDetachedWake ? { pendingWakeStatus: 'input_required' } : {})
        })
        .where(eq(mcpTaskTable.id, row.id))
        .returning()
        .get()
    })

    if (!updated) return
    this.emitTaskUpdated(updated)
    this.notifyFastWaiters(row.id, true)
    if (updated.pendingWakeStatus) {
      this.wakeSessionIfDetached(updated)
    }
    void this.promptInteractiveTaskInput(updated, partitioned.interactiveEntries, digest, monitorState)
  }

  private async promptInteractiveTaskInput(
    row: McpTaskRow,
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
        await this.respondToTaskInput({
          taskId: row.id,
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
    row: McpTaskRow,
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
    row: McpTaskRow,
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
    row: McpTaskRow,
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
        : (runtime.resolveTaskInteractionContext?.(row.serverId, baseContext) ?? baseContext)

    const responses: Record<string, unknown> = {}
    for (const [key, rawRequest] of autoEntries) {
      const method = (rawRequest as { method?: unknown } | null)?.method
      if (method === 'roots/list') {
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

  private findTaskRow(taskId: string): McpTaskRow | undefined {
    return application.get('DbService').getDb().select().from(mcpTaskTable).where(eq(mcpTaskTable.id, taskId)).get()
  }

  private hasValidServerKey(row: McpTaskRow): boolean {
    if (this.inMemoryClients.has(row.id)) return true
    const identity = application.get('McpRuntimeService').getTaskServerIdentity(row.serverId)
    return identity !== null && identity.serverKey === row.serverKey
  }

  private async remoteGetTask(
    row: McpTaskRow,
    signal?: AbortSignal,
    context?: McpInteractionContext
  ): Promise<DetailedTask> {
    const inMemory = this.inMemoryClients.get(row.id)
    if (inMemory) {
      return inMemory.getTask(row.remoteTaskId, undefined, { signal })
    }
    return application.get('McpRuntimeService').getTask(row.serverId, row.remoteTaskId, {
      signal,
      interactionContext: context
    })
  }

  private async remoteUpdateTask(
    row: McpTaskRow,
    responses: Record<string, unknown>,
    signal?: AbortSignal,
    context?: McpInteractionContext
  ): Promise<void> {
    const inMemory = this.inMemoryClients.get(row.id)
    if (inMemory) {
      await inMemory.updateTask(row.remoteTaskId, responses, undefined, { signal })
      return
    }
    await application.get('McpRuntimeService').updateTask(row.serverId, row.remoteTaskId, responses, {
      signal,
      interactionContext: context
    })
  }

  private async remoteCancelTask(row: McpTaskRow, signal?: AbortSignal): Promise<void> {
    const inMemory = this.inMemoryClients.get(row.id)
    if (inMemory) {
      await inMemory.cancelTask(row.remoteTaskId, undefined, { signal })
      return
    }
    await application.get('McpRuntimeService').cancelTask(row.serverId, row.remoteTaskId, { signal })
  }

  private markFailed(taskId: string, errorText: string): void {
    const updated = this.writeTerminalUpdate(taskId, {
      status: 'failed',
      statusMessage: errorText,
      errorText
    })
    if (updated) {
      this.stopMonitor(taskId)
      this.emitTaskUpdated(updated)
      this.notifyFastWaiters(taskId, false)
      this.wakeSessionIfDetached(updated)
    }
  }

  private writeTerminalUpdate(
    taskId: string,
    patch: {
      status: 'completed' | 'failed' | 'cancelled'
      statusMessage: string | null
      resultJson?: CallToolResult | null
      errorText?: string | null
    }
  ): McpTaskRow | null {
    return application.get('DbService').withWriteTx((tx) => {
      const row = tx.select().from(mcpTaskTable).where(eq(mcpTaskTable.id, taskId)).get()
      if (!row || isTerminalTaskStatus(row.status as McpTaskStatus)) return null
      const needsWake =
        row.detached && Boolean(row.sessionId) && Boolean(row.agentId) && row.lastWokeStatus !== patch.status
      return tx
        .update(mcpTaskTable)
        .set({
          status: patch.status,
          statusMessage: patch.statusMessage,
          pendingInputRequestsJson: null,
          questionDigest: null,
          ...(needsWake ? { pendingWakeStatus: patch.status } : {}),
          ...(patch.resultJson !== undefined ? { resultJson: patch.resultJson } : {}),
          ...(patch.errorText !== undefined ? { errorText: patch.errorText } : {})
        })
        .where(eq(mcpTaskTable.id, taskId))
        .returning()
        .get()
    })
  }

  private wakeSessionIfDetached(row: McpTaskRow): void {
    if (!row.detached || !row.sessionId || !row.agentId) return
    const targetStatus = row.pendingWakeStatus ?? row.status
    if (row.lastWokeStatus === targetStatus && !row.pendingWakeStatus) return

    try {
      application.get('AgentSessionDeliveryService').accept({
        senderAgentId: row.agentId,
        senderSessionId: row.sessionId,
        receiverSessionId: row.sessionId,
        content: buildTaskWakeupMessage(row),
        replyPolicy: 'none',
        wakeupKind: 'mcp-task'
      })
    } catch (error) {
      logger.warn('Failed to deliver MCP task wakeup to session; will retry', {
        taskId: row.id,
        sessionId: row.sessionId,
        error
      })
      return
    }

    application.get('DbService').withWriteTx((tx) =>
      tx
        .update(mcpTaskTable)
        .set({
          lastWokeStatus: targetStatus,
          wakeSentAt: Date.now(),
          pendingWakeStatus: null
        })
        .where(eq(mcpTaskTable.id, row.id))
        .run()
    )
  }

  private notifyFastWaiters(taskId: string, needsInteraction: boolean): void {
    const waiters = this.fastWaiters.get(taskId)
    if (!waiters) return
    for (const waiter of waiters) {
      if (needsInteraction) waiter.onNeedsInteraction()
      else waiter.resolve()
    }
  }

  private emitTaskUpdated(row: McpTaskRow): void {
    try {
      application.get('IpcApiService').broadcast('mcp.task.updated', rowToMcpTaskSummary(row))
    } catch {
      // IpcApiService or WindowManager may not be active in headless unit tests.
    }
  }
}

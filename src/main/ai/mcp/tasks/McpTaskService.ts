import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import type { CallToolResult, Progress, Root } from '@modelcontextprotocol/client'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/client/validators/cf-worker'
import {
  CallToolResultSchema,
  CreateMessageRequestSchema,
  ElicitRequestFormParamsSchema,
  ElicitRequestSchema,
  ElicitRequestURLParamsSchema,
  ElicitResultSchema
} from '@modelcontextprotocol/core'
import { and, desc, eq, inArray, type SQL } from 'drizzle-orm'
import * as z from 'zod'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { sanitizeChannelOutput } from '@main/ai/channels'
import type { McpInteractionContext } from '@main/ai/mcp/connections/McpConnection'
import {
  DEFAULT_TASK_POLL_INTERVAL_MS,
  type CreateTaskResult,
  type DetailedTask,
  isTerminalTaskStatus,
  normalizePollIntervalMs
} from '@main/ai/mcp/extensions/tasks'
import type { McpToolAudience } from '@main/ai/mcp/mcpAppTool'
import { resolveLinkedNotifyChannel } from '@main/ai/runtime/linkedNotifyChannel'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { mcpTaskTable, type McpTaskRow } from '@main/data/db/schemas/mcpTask'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { UniqueModelIdSchema } from '@shared/data/types/model'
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
const NON_TERMINAL_STATUSES: readonly McpTaskStatus[] = ['working', 'input_required']

interface TaskMonitorState {
  controller: AbortController
  context?: McpInteractionContext
  nudge?: () => void
  processingInputKey?: string
  imAlertedDigest?: string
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
  }

  protected override async onStop(): Promise<void> {
    this.stopping = true
    for (const state of this.monitors.values()) {
      state.controller.abort(new DOMException('McpTaskService stopped', 'AbortError'))
    }
    this.monitors.clear()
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

    const row = this.createTaskRow(identity, params.name, outcome.task, params.interactionContext)
    this.emitTaskUpdated(row)
    this.ensureMonitor(row.id, params.interactionContext)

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
          const detailed = await application.get('McpRuntimeService').getTask(initial.serverId, initial.remoteTaskId)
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

    if (this.hasValidServerKey(row)) {
      try {
        await application
          .get('McpRuntimeService')
          .cancelTask(row.serverId, row.remoteTaskId, { signal: AbortSignal.timeout(10_000) })
      } catch (error) {
        logger.warn('Remote MCP tasks/cancel failed; cancelling locally', { taskId, error })
      }
    }

    const updated = this.writeTerminalUpdate(row.id, {
      status: 'cancelled',
      statusMessage: 'Cancelled by user'
    })
    if (updated) {
      this.stopMonitor(row.id)
      this.emitTaskUpdated(updated)
      this.notifyFastWaiters(row.id, false)
    }
    return Boolean(updated)
  }

  public async respondToTaskInput(params: {
    taskId: string
    decision: 'accept' | 'decline' | 'cancel'
    value?: unknown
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
      const parsed = TaskElicitRequestSchema.safeParse(rawRequest)
      if (!parsed.success) {
        if (params.decision !== 'accept') {
          responses[key] = { action: params.decision }
          continue
        }
        throw new Error(`Unsupported interactive task input method for ${key}`)
      }
      const elicit = parsed.data
      if (params.decision === 'accept' && elicit.params.mode !== 'url') {
        const validator = new CfWorkerJsonSchemaValidator().getValidator(elicit.params.requestedSchema)
        const checked = validator(params.value ?? {})
        if (!checked.valid) {
          throw new Error(checked.errorMessage || 'MCP elicitation response does not satisfy the requested schema')
        }
      }
      responses[key] = ElicitResultSchema.parse({
        action: params.decision,
        ...(params.decision === 'accept' && elicit.params.mode !== 'url' ? { content: params.value ?? {} } : {})
      })
    }

    await application.get('McpRuntimeService').updateTask(row.serverId, row.remoteTaskId, responses, {
      signal: AbortSignal.timeout(15_000),
      interactionContext: monitorState?.context
    })

    const resumed = application.get('DbService').withWriteTx((tx) => {
      const current = tx.select().from(mcpTaskTable).where(eq(mcpTaskTable.id, row.id)).get()
      if (!current || current.status !== 'input_required') return null
      return tx
        .update(mcpTaskTable)
        .set({
          status: 'working',
          statusMessage: null,
          pendingInputRequestsJson: null,
          questionDigest: null
        })
        .where(eq(mcpTaskTable.id, row.id))
        .returning()
        .get()
    })

    if (resumed) {
      this.emitTaskUpdated(resumed)
      this.ensureMonitor(resumed.id, monitorState?.context)
      this.monitors.get(resumed.id)?.nudge?.()
    }
    return true
  }

  /** Re-attach monitors to unfinished tasks persisted before shutdown/restart. */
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
        continue
      }
      this.ensureMonitor(row.id)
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
    return application.get('DbService').withWriteTx((tx) =>
      tx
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
          status: task.status,
          statusMessage: task.statusMessage ?? null,
          pollIntervalMs: task.pollIntervalMs ?? null,
          ttlMs: task.ttlMs,
          expiresAt,
          detached: false,
          createdAt,
          updatedAt: createdAt
        })
        .onConflictDoUpdate({
          target: [mcpTaskTable.serverId, mcpTaskTable.remoteTaskId],
          set: {
            serverName: identity.name,
            serverKey: identity.serverKey,
            toolName,
            status: task.status,
            statusMessage: task.statusMessage ?? null,
            pollIntervalMs: task.pollIntervalMs ?? null,
            ttlMs: task.ttlMs,
            expiresAt,
            updatedAt: createdAt
          }
        })
        .returning()
        .get()
    )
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

  private ensureMonitor(taskId: string, context?: McpInteractionContext): void {
    const existing = this.monitors.get(taskId)
    if (existing) {
      if (context && !existing.context) existing.context = context
      return
    }
    const controller = new AbortController()
    const state: TaskMonitorState = { controller, context }
    this.monitors.set(taskId, state)
    void this.runMonitorLoop(taskId, state).finally(() => {
      if (this.monitors.get(taskId) === state) this.monitors.delete(taskId)
    })
  }

  private stopMonitor(taskId: string): void {
    const state = this.monitors.get(taskId)
    if (!state) return
    state.controller.abort(new DOMException('Task monitor stopped', 'AbortError'))
    this.monitors.delete(taskId)
  }

  private async runMonitorLoop(taskId: string, state: TaskMonitorState): Promise<void> {
    const { signal } = state.controller
    const runtime = application.get('McpRuntimeService')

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

      if (row.status === 'working') {
        try {
          const detailed = await runtime.getTask(row.serverId, row.remoteTaskId, {
            signal,
            interactionContext: state.context
          })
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

      const waitMs =
        latest.status === 'input_required'
          ? 5_000
          : normalizePollIntervalMs(latest.pollIntervalMs ?? DEFAULT_TASK_POLL_INTERVAL_MS)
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
    const row = application
      .get('DbService')
      .getDb()
      .select()
      .from(mcpTaskTable)
      .where(and(eq(mcpTaskTable.serverId, serverId), eq(mcpTaskTable.remoteTaskId, detailed.taskId)))
      .get()
    if (!row || isTerminalTaskStatus(row.status as McpTaskStatus)) return
    if (!this.hasValidServerKey(row)) {
      this.markFailed(row.id, 'MCP server changed or was removed; cannot apply task update')
      return
    }
    await this.applyTaskUpdate(row.id, detailed)
  }

  private async applyTaskUpdate(taskId: string, detailed: DetailedTask): Promise<void> {
    const current = this.findTaskRow(taskId)
    if (!current || isTerminalTaskStatus(current.status as McpTaskStatus)) return

    if (detailed.status === 'working') {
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
      await this.handleInputRequiredUpdate(current, detailed)
      return
    }

    if (detailed.status === 'completed') {
      const parsedResult = CallToolResultSchema.safeParse(detailed.result)
      let resultJson: CallToolResult | undefined
      let errorText: string | null = null
      let terminalStatus: 'completed' | 'failed' = 'completed'

      if (parsedResult.success) {
        resultJson = await application
          .get('McpRuntimeService')
          .clampTaskToolResult(current.serverId, current.toolName, parsedResult.data)
      } else {
        terminalStatus = 'failed'
        errorText = `Invalid MCP task result payload: ${parsedResult.error.message}`
      }

      const updated = this.writeTerminalUpdate(taskId, {
        status: terminalStatus,
        statusMessage: detailed.statusMessage ?? null,
        resultJson: resultJson ?? null,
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

  private async handleInputRequiredUpdate(
    row: McpTaskRow,
    detailed: Extract<DetailedTask, { status: 'input_required' }>
  ): Promise<void> {
    const monitorState = this.monitors.get(row.id)
    const partitioned = partitionTaskInputRequests(detailed.inputRequests)

    // Auto-fulfill non-interactive requests (roots/list, sampling/createMessage) immediately.
    if (partitioned.interactiveEntries.length === 0) {
      const autoKey = computeQuestionDigest(row.serverId, row.toolName, detailed.inputRequests)
      if (monitorState?.processingInputKey === autoKey) return
      if (monitorState) monitorState.processingInputKey = autoKey
      try {
        const autoResponses = await this.resolveAutoInputRequests(
          row,
          partitioned.autoEntries,
          monitorState?.context,
          monitorState?.controller.signal ?? AbortSignal.timeout(30_000)
        )
        await application.get('McpRuntimeService').updateTask(row.serverId, row.remoteTaskId, autoResponses, {
          signal: monitorState?.controller.signal,
          interactionContext: monitorState?.context
        })
        monitorState?.nudge?.()
      } catch (error) {
        logger.warn('Failed to auto-fulfill MCP task input request', { taskId: row.id, error })
        this.markFailed(row.id, error instanceof Error ? error.message : String(error))
      } finally {
        if (monitorState?.processingInputKey === autoKey) monitorState.processingInputKey = undefined
      }
      return
    }

    // Any elicitation/create (or unknown method) always suspends for explicit user confirmation.
    const digest = computeQuestionDigest(row.serverId, row.toolName, detailed.inputRequests)
    const updated = application.get('DbService').withWriteTx((tx) => {
      const current = tx.select().from(mcpTaskTable).where(eq(mcpTaskTable.id, row.id)).get()
      if (!current || isTerminalTaskStatus(current.status as McpTaskStatus)) return null
      if (current.status === 'input_required' && current.questionDigest === digest) return null
      return tx
        .update(mcpTaskTable)
        .set({
          status: 'input_required',
          statusMessage: detailed.statusMessage ?? current.statusMessage,
          pendingInputRequestsJson: detailed.inputRequests,
          questionDigest: digest
        })
        .where(eq(mcpTaskTable.id, row.id))
        .returning()
        .get()
    })

    if (!updated) return
    this.emitTaskUpdated(updated)
    this.notifyFastWaiters(row.id, true)
    void this.promptInteractiveTaskInput(updated, partitioned.interactiveEntries, digest, monitorState)
  }

  private async promptInteractiveTaskInput(
    row: McpTaskRow,
    interactiveEntries: Array<[string, unknown]>,
    digest: string,
    monitorState?: TaskMonitorState
  ): Promise<void> {
    const [, firstRaw] = interactiveEntries[0]
    const parsedElicit = TaskElicitRequestSchema.safeParse(firstRaw)
    const host = this.resolveInteractiveHost(row, monitorState?.context)

    if (parsedElicit.success && host?.windowId && host.topicId) {
      try {
        const response = await application.get('McpRuntimeService').requestInteraction({
          serverId: row.serverId,
          windowId: host.windowId,
          topicId: host.topicId,
          kind: 'elicitation',
          payload: parsedElicit.data,
          signal: monitorState?.controller.signal ?? new AbortController().signal,
          taskId: row.id,
          toolName: row.toolName,
          questionDigest: digest
        })
        await this.respondToTaskInput({
          taskId: row.id,
          decision: response.decision,
          value: response.value,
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
    const responses: Record<string, unknown> = {}
    for (const [key, rawRequest] of autoEntries) {
      const method = (rawRequest as { method?: unknown } | null)?.method
      if (method === 'roots/list') {
        responses[key] = { roots: this.resolveSessionRoots(row, context) }
      } else if (method === 'sampling/createMessage') {
        const parsed = CreateMessageRequestSchema.parse(rawRequest)
        const model = this.resolveSessionModel(row, context)
        if (!model) throw new Error('MCP sampling rejected: no model configured for task session')
        responses[key] = await application
          .get('AiService')
          .generateMcpSampling(UniqueModelIdSchema.parse(model), parsed.params, signal)
      }
    }
    return responses
  }

  private resolveSessionRoots(row: McpTaskRow, context?: McpInteractionContext): Root[] {
    if (context?.roots && context.roots.length > 0) return [...context.roots]
    if (!row.sessionId) return []
    try {
      const session = agentSessionService.getById(row.sessionId)
      const dir = getSessionWorkingDirectory(session)
      return [
        {
          uri: pathToFileURL(dir).toString(),
          name: session.environment?.name ?? session.workspace.name ?? path.basename(dir)
        }
      ]
    } catch {
      return []
    }
  }

  private resolveSessionModel(row: McpTaskRow, context?: McpInteractionContext): string | undefined {
    if (context?.model) return context.model
    if (row.sessionId) {
      try {
        const session = agentSessionService.getById(row.sessionId)
        if (session.model) return session.model
      } catch {
        // Session may have been deleted; check agent default below.
      }
    }
    if (row.agentId) {
      try {
        return agentService.getAgent(row.agentId)?.model ?? undefined
      } catch {
        return undefined
      }
    }
    return undefined
  }

  private findTaskRow(taskId: string): McpTaskRow | undefined {
    return application.get('DbService').getDb().select().from(mcpTaskTable).where(eq(mcpTaskTable.id, taskId)).get()
  }

  private hasValidServerKey(row: McpTaskRow): boolean {
    const identity = application.get('McpRuntimeService').getTaskServerIdentity(row.serverId)
    return identity !== null && identity.serverKey === row.serverKey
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
      return tx
        .update(mcpTaskTable)
        .set({
          status: patch.status,
          statusMessage: patch.statusMessage,
          pendingInputRequestsJson: null,
          questionDigest: null,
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
    if (row.lastWokeStatus === row.status) return

    const claimed = application.get('DbService').withWriteTx((tx) => {
      const current = tx.select().from(mcpTaskTable).where(eq(mcpTaskTable.id, row.id)).get()
      if (!current || !current.detached || current.lastWokeStatus === current.status) return null
      return tx
        .update(mcpTaskTable)
        .set({
          lastWokeStatus: current.status,
          wakeSentAt: Date.now()
        })
        .where(eq(mcpTaskTable.id, row.id))
        .returning()
        .get()
    })
    if (!claimed || !claimed.sessionId || !claimed.agentId) return

    try {
      application.get('AgentSessionDeliveryService').accept({
        senderAgentId: claimed.agentId,
        senderSessionId: claimed.sessionId,
        receiverSessionId: claimed.sessionId,
        content: buildTaskWakeupMessage(claimed),
        replyPolicy: 'none'
      })
    } catch (error) {
      logger.warn('Failed to deliver MCP task wakeup to session', {
        taskId: claimed.id,
        sessionId: claimed.sessionId,
        error
      })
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

  private emitTaskUpdated(row: McpTaskRow): void {
    try {
      application.get('IpcApiService').broadcast('mcp.task.updated', rowToMcpTaskSummary(row))
    } catch {
      // IpcApiService or WindowManager may not be active in headless unit tests.
    }
  }
}

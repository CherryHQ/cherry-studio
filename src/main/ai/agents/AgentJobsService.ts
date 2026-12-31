import { and, eq, inArray } from 'drizzle-orm'

import { application } from '@application'
import { jobTable } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { DEFAULT_AGENT_TASK_TIMEOUT_MINUTES } from '@data/services/agentTaskDefaults'
import {
  agentTaskRunFactsFromJob,
  agentTaskRunService,
  MISSED_TASK_RUN_IDEMPOTENCY_PREFIX
} from '@data/services/AgentTaskRunService'
import {
  clearTaskAdmission,
  readAdmittedRunJobIds,
  reconcileTaskAdmissions,
  writeLastExecutedRunStartedAt,
  writeTaskAdmission,
  agentTaskService,
  clearMissedTask,
  isCircuitBreakerPaused,
  isMissedTask,
  normalizeTaskSessionReuseRevision,
  readLastExecutedRunStartedAt,
  readTaskGuard,
  readTaskSessionReuse,
  writeCircuitBreakerPaused,
  writeTaskGuardApproval,
  writeTaskSessionReuse
} from '@data/services/AgentTaskService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { createInFlightWorkTracker } from '@main/core/concurrency/inFlightWork'
import type { JobCancelResult } from '@main/core/job/types'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { ScheduledTaskEntity, TaskGuard } from '@shared/data/api/schemas/agents'
import { isActiveAgentTaskRunStatus } from '@shared/data/api/schemas/agentTaskRuns'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentSessionWorkspaceSource,
  AgentSessionWorkspaceSourceSchema
} from '@shared/data/api/schemas/agentWorkspaces'
import {
  ACTIVE_JOB_STATUSES,
  isTerminalStatus,
  JOB_ERROR_CODES,
  triggersEqual,
  type UpdateJobScheduleDto
} from '@shared/data/api/schemas/jobs'
import type { AgentTaskForm, AgentTaskPatch } from '@shared/ipc/schemas/ai'
import { KeyedMutex } from '@shared/utils/async'

import { agentArchiveWorkspaceJobHandler } from './agentArchiveWorkspaceJobHandler'
import { agentTaskJobHandler, runManualFire } from './agentTaskJobHandler'
import {
  AGENT_TASK_RUN_RETENTION_JOB,
  agentTaskRunRetentionJobHandler,
  deleteRunSession
} from './agentTaskRunRetentionJobHandler'
import { convertHeartbeatSchedules, isRetiredHeartbeatPrompt } from './heartbeatConversion'

const logger = loggerService.withContext('AgentJobsService')

const AGENT_TASK_TYPE = 'agent.task' as const

export type AgentTaskDomainErrorCode =
  | 'AGENT_NOT_FOUND'
  | 'AGENT_DISABLED'
  | 'TASK_NOT_FOUND'
  | 'WORKSPACE_NOT_FOUND'
  | 'CONVERSATION_NOT_FOUND'
  | 'RESERVED_PROMPT'
  | 'TRIGGER_INVALID'
  | 'NAME_CONFLICT'
  | 'TASK_STATE_CONFLICT'
  | 'RUN_NOT_FOUND'
  | 'RUN_NOT_ACTIVE'
  | 'STALE_REVISION'

export class AgentTaskDomainError extends Error {
  readonly code: AgentTaskDomainErrorCode

  constructor(code: AgentTaskDomainErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'AgentTaskDomainError'
    this.code = code
  }
}

function normalizeScheduleMutationError(error: unknown): never {
  if (error instanceof AgentTaskDomainError) throw error
  if (error instanceof Error && (error as { code?: unknown }).code === JOB_ERROR_CODES.SCHEDULE_TRIGGER_INVALID) {
    throw new AgentTaskDomainError('TRIGGER_INVALID', error.message, { cause: error })
  }
  if (isDataApiError(error) && error.code === ErrorCode.CONFLICT) {
    throw new AgentTaskDomainError('NAME_CONFLICT', error.message, { cause: error })
  }
  throw error
}

type AgentTaskJobInputTemplate = {
  agentId: string
  prompt: string
  timeoutMinutes: number
  workspace: AgentSessionWorkspaceSource
  guard: TaskGuard
  reuseRevision: number
}

function guardsEqual(a: TaskGuard, b: TaskGuard): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * The edit form rebuilds a file guard from the fields it displays, so it drops the agent-set
 * `workspaceRoot`. When the displayed path is unchanged, keep the stored root: a rename must not
 * turn a confined agent guard into an unconfined one. A path the user edits is theirs (no root).
 */
function preserveGuardAuthority(next: TaskGuard | undefined, existing: TaskGuard): TaskGuard | undefined {
  if (
    next?.type === 'file_changed' &&
    existing.type === 'file_changed' &&
    next.workspaceRoot === undefined &&
    existing.workspaceRoot !== undefined &&
    next.path === existing.path
  ) {
    return { ...next, workspaceRoot: existing.workspaceRoot }
  }
  return next
}

function workspacesEqual(a: AgentSessionWorkspaceSource, b: AgentSessionWorkspaceSource): boolean {
  if (a.type !== b.type) return false
  return a.type === AGENT_WORKSPACE_TYPE.USER ? a.workspaceId === (b as typeof a).workspaceId : true
}

function readAgentTaskJobInputTemplate(value: unknown): AgentTaskJobInputTemplate | null {
  if (typeof value !== 'object' || value === null) return null
  const template = value as Partial<AgentTaskJobInputTemplate>
  if (typeof template.agentId !== 'string') return null
  let workspace: AgentSessionWorkspaceSource
  if (template.workspace === undefined) {
    workspace = { type: AGENT_WORKSPACE_TYPE.SYSTEM }
  } else {
    const parsedWorkspace = AgentSessionWorkspaceSourceSchema.safeParse(template.workspace)
    if (!parsedWorkspace.success) return null
    workspace = parsedWorkspace.data
  }
  return {
    agentId: template.agentId,
    prompt: typeof template.prompt === 'string' ? template.prompt : '',
    timeoutMinutes:
      typeof template.timeoutMinutes === 'number' ? template.timeoutMinutes : DEFAULT_AGENT_TASK_TIMEOUT_MINUTES,
    workspace,
    guard: readTaskGuard(template.guard),
    reuseRevision: normalizeTaskSessionReuseRevision(template.reuseRevision)
  }
}

/**
 * Sole command owner for agent scheduled tasks — the renderer (IpcApi
 * `ai.agent.task.*`) and MCP (`cherryAutonomyTools`) both mutate through this
 * service; reads stay on `AgentTaskService` / DataApi. Owns the composition of
 * JobManager's transactional schedule primitives with the channel-subscription
 * writes: mutate inside one `withWriteTx`, then sync the timer on the
 * deterministic post-commit path.
 *
 * Every by-id command first requires an active Agent, then guards through
 * `agentTaskService.getTask`, which rejects non-task and foreign schedules.
 */
@Injectable('AgentJobsService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['JobManager', 'NotificationService'])
export class AgentJobsService extends BaseService {
  private readonly taskLocks = new KeyedMutex()

  // Run-session deletions are drained on shutdown and before a backup.
  private readonly inFlightWork = createInFlightWorkTracker()

  private trackWork(work: Promise<unknown>): void {
    void this.inFlightWork.track(work)
  }

  private isShuttingDown = false

  async drainInFlight(options: { timeoutMs: number }): Promise<{ settled: boolean }> {
    return { settled: await this.inFlightWork.drain(options) }
  }

  protected async onInit(): Promise<void> {
    // A restart re-runs onInit on the same instance after onStop set the gate,
    // so clear it here or every event producer stays dead for the new lifetime.
    this.isShuttingDown = false
    application.get('JobManager').registerHandler('agent.task', agentTaskJobHandler)
    application.get('JobManager').registerHandler('agent.archive-system-workspace', agentArchiveWorkspaceJobHandler)
    application.get('JobManager').registerHandler(AGENT_TASK_RUN_RETENTION_JOB, agentTaskRunRetentionJobHandler)

    this.registerDisposable(
      agentService.onAgentUpdated(({ taskScheduleIds }) => {
        if (this.isShuttingDown) return
        for (const id of taskScheduleIds ?? []) application.get('JobManager').syncJobScheduleTimerById(id)
      })
    )

    // Before JobManager's startup recovery, so no heartbeat fires or replays unconverted.
    try {
      await convertHeartbeatSchedules()
    } catch (error) {
      logger.error('Heartbeat conversion failed; retrying at the next startup', error as Error)
    }
  }

  protected override onAllReady(): void {
    this.reconcileRunAudit()
    this.registerRunRetention()
  }

  /** Repair audit records whose writes were lost to a crash, and backfill runs from before the audit. */
  private reconcileRunAudit(): void {
    try {
      const changed = application.get('DbService').withWriteTx((tx) => agentTaskRunService.reconcileWithJobsTx(tx))
      if (changed > 0) logger.info('Reconciled task run audit records', { changed })
    } catch (error) {
      logger.warn('Task run audit reconciliation failed', { error })
    }
  }

  private registerRunRetention(): void {
    const jobs = application.get('JobManager')
    // registerJobSchedule persists a row per call, so register only once.
    if (jobs.getJobSchedule(AGENT_TASK_RUN_RETENTION_JOB)) return
    jobs.registerJobSchedule({
      type: AGENT_TASK_RUN_RETENTION_JOB,
      trigger: { kind: 'cron', expr: '30 3 * * *' },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'after-startup', minutes: 5 }
    })
  }

  /**
   * Delete a completed run's session in the background once its report was accepted for
   * delivery or the run ended without one. A busy session is left to the retention sweep.
   */
  releaseRunSession(runId: string): void {
    if (this.isShuttingDown) return
    const released = agentTaskRunService.getReleasableRunSession(runId)
    if (released) this.trackWork(deleteRunSession(released.sessionId, released))
  }

  /** Delete a run session its run no longer links to. */
  discardRunSession(sessionId: string): void {
    if (this.isShuttingDown) return
    this.trackWork(deleteRunSession(sessionId))
  }

  protected async onStop(): Promise<void> {
    this.isShuttingDown = true
    const settled = await this.inFlightWork.drain()
    if (!settled) logger.warn('Stopped with schedule work still in flight past the drain deadline')
  }

  createTaskTx(
    tx: DbOrTx,
    agentId: string,
    form: AgentTaskForm,
    options?: { guardApprovedByUser?: boolean }
  ): { taskId: string; sessionLinksChanged: boolean; boundSessionId?: string } {
    this.assertAgentIsActiveTx(tx, agentId)
    this.assertPromptNotReserved(form.prompt)
    const channelIds = form.channelIds ?? []
    if (channelIds.length > 0) {
      this.assertChannelsBelongToAgentTx(tx, agentId, channelIds)
    }

    this.assertWorkspaceExistsTx(tx, form.workspace)
    const chosenSessionId = form.reuseSession === true ? form.reuseSessionId : undefined
    const workspace = chosenSessionId
      ? this.chosenConversationWorkspaceTx(tx, agentId, chosenSessionId)
      : form.workspace
    const jobManager = application.get('JobManager')
    // Reuse configuration lives in metadata; the sticky session itself is a constrained
    // relation owned by AgentSessionService.
    let metadata = writeTaskSessionReuse(undefined, {
      enabled: form.reuseSession === true,
      revision: 0
    })
    if (options?.guardApprovedByUser === true && form.guard?.type === 'command') {
      // The settings form IS the approval surface: the user typed the exact command
      // themselves, so persisting it records their approval. Agent paths (MCP cron) never
      // pass this flag — their command guards stay pending until the user approves them.
      metadata = writeTaskGuardApproval(metadata, {
        command: form.guard.command,
        approvedAt: new Date().toISOString()
      })
    }
    let created: { id: string }
    try {
      created = jobManager.registerJobScheduleTx(tx, {
        type: AGENT_TASK_TYPE,
        name: form.name,
        trigger: form.trigger,
        jobInputTemplate: {
          agentId,
          prompt: form.prompt,
          timeoutMinutes:
            form.timeoutMinutes === null ? 0 : (form.timeoutMinutes ?? DEFAULT_AGENT_TASK_TIMEOUT_MINUTES),
          workspace,
          guard: form.guard ?? { type: 'always' },
          reuseRevision: 0
        },
        metadata,
        catchUpPolicy: { kind: 'skip-missed' }
      })
    } catch (error) {
      normalizeScheduleMutationError(error)
    }
    if (chosenSessionId) this.bindChosenConversationTx(tx, agentId, created.id, chosenSessionId)
    if (channelIds.length > 0) {
      agentChannelService.replaceTaskSubscriptionsTx(tx, created.id, channelIds)
    }
    return { taskId: created.id, sessionLinksChanged: Boolean(chosenSessionId), boundSessionId: chosenSessionId }
  }

  afterTaskCreated(
    agentId: string,
    taskId: string,
    options: { sessionLinksChanged?: boolean; boundSessionId?: string } = {}
  ): void {
    agentTaskService.notifyReadModelChange([taskId], 'membership', {
      sessionLinksChanged: Boolean(options.sessionLinksChanged)
    })
    if (options.boundSessionId) {
      agentSessionService.notifySessionUpdated(options.boundSessionId, false)
    }
    application.get('JobManager').syncJobScheduleTimerById(taskId)
    logger.info('Task created', { taskId, agentId })
  }

  createTask(agentId: string, form: AgentTaskForm, options?: { guardApprovedByUser?: boolean }): ScheduledTaskEntity {
    const { taskId, sessionLinksChanged, boundSessionId } = application
      .get('DbService')
      .withWriteTx((tx) => this.createTaskTx(tx, agentId, form, options))
    this.afterTaskCreated(agentId, taskId, { sessionLinksChanged, boundSessionId })

    const entity = agentTaskService.getTask(agentId, taskId)
    if (!entity) throw new Error(`Task ${taskId} disappeared after create`)
    return entity
  }

  /**
   * Serialize an external orchestration step (such as a durable remote task mutation)
   * on the same per-task mutex used by `deleteTask`, `pauseTask`, `runTaskNow`,
   * `runTask`, and `cancelTaskRun`. Callers must not invoke another locking method
   * on `AgentJobsService` inside `fn` (non-reentrant mutex).
   */
  withTaskLock<T>(taskId: string, fn: () => Promise<T> | T): Promise<T> {
    return this.taskLocks.runExclusive(taskId, fn)
  }

  updateTaskTx(
    tx: DbOrTx,
    agentId: string,
    taskId: string,
    patch: AgentTaskPatch,
    options?: { expectedUpdatedAt?: string; guardApprovedByUser?: boolean }
  ): { taskId: string; triggerChanged: boolean; sessionLinksChanged: boolean; affectedSessionIds: string[] } | null {
    const ownerState = agentTaskService.getTaskOwnerStateTx(tx, agentId)
    if (ownerState === 'not-found') return null
    const existing = agentTaskService.getTaskTx(tx, agentId, taskId)
    if (!existing) return null
    const snapshot = jobScheduleService.getByIdTx(tx, taskId)
    if (!snapshot) throw new AgentTaskDomainError('TASK_NOT_FOUND', `Task not found: ${taskId}`)
    if (options?.expectedUpdatedAt !== undefined && snapshot.updatedAt !== options.expectedUpdatedAt) {
      throw new AgentTaskDomainError('STALE_REVISION', 'Task changed since it was last read')
    }
    this.assertPromptNotReserved(patch.prompt)
    if (patch.channelIds !== undefined) {
      this.assertChannelsBelongToAgentTx(tx, agentId, patch.channelIds)
    }
    if (patch.workspace !== undefined) {
      this.assertWorkspaceExistsTx(tx, patch.workspace)
    }

    const schedulePatch: UpdateJobScheduleDto = {}
    if (patch.name !== undefined) schedulePatch.name = patch.name
    // Drop a value-identical trigger: the edit dialog submits full-field
    // saves, and JobManager's field-presence re-arm would reset the phase.
    if (patch.trigger !== undefined && !triggersEqual(patch.trigger, existing.trigger)) {
      schedulePatch.trigger = patch.trigger
    }
    const nextTimeoutMinutes = patch.timeoutMinutes === null ? 0 : (patch.timeoutMinutes ?? existing.timeoutMinutes)
    const patchGuard = preserveGuardAuthority(patch.guard, existing.guard)
    const guardChanged = patchGuard !== undefined && !guardsEqual(patchGuard, existing.guard)
    const templateChanged =
      (patch.prompt !== undefined && patch.prompt !== existing.prompt) ||
      (patch.timeoutMinutes !== undefined && nextTimeoutMinutes !== existing.timeoutMinutes) ||
      patch.workspace !== undefined ||
      guardChanged

    const nextReuseEnabled = patch.reuseSession ?? existing.reuseSession
    const reuseChanged = patch.reuseSession !== undefined && patch.reuseSession !== existing.reuseSession
    // A chosen conversation brings its own workspace; `null` asks the next run to create one.
    const chosenSessionId = nextReuseEnabled && patch.reuseSessionId ? patch.reuseSessionId : undefined
    const bindingChanged =
      nextReuseEnabled && patch.reuseSessionId !== undefined && patch.reuseSessionId !== existing.reuseSessionId
    // A bound session keeps its OWN workspace, so re-pointing the task at a
    // different workspace would otherwise be silently ignored while the form
    // still displays the new one. Drop the pointer instead: the next fire
    // creates a session in the workspace the user actually picked.
    const workspaceChanged =
      nextReuseEnabled &&
      !chosenSessionId &&
      patch.workspace !== undefined &&
      !workspacesEqual(patch.workspace, existing.workspace)
    const reuseConfigChanged = reuseChanged || workspaceChanged || bindingChanged

    const affectedSessionIds = new Set<string>()
    const currentReuse = readTaskSessionReuse(snapshot.metadata)
    const reuseRevision = currentReuse.revision + (reuseConfigChanged ? 1 : 0)
    if (reuseConfigChanged) {
      const previousBoundSessionId = agentTaskConversationService.getBoundSessionIdTx(tx, taskId)
      if (previousBoundSessionId) affectedSessionIds.add(previousBoundSessionId)
      // Read-merge-write inside the tx: `updateTx` replaces `metadata`
      // wholesale, so preserve unrelated schedule state.
      schedulePatch.metadata = writeTaskSessionReuse(snapshot.metadata, {
        enabled: nextReuseEnabled,
        revision: reuseRevision
      })
      agentSessionService.clearTaskScheduleTx(tx, taskId)
    }
    // A chosen conversation always owns the task's workspace — even when re-specifying the
    // already-bound conversation alongside a different workspace field in the same patch.
    const workspace = chosenSessionId
      ? reuseConfigChanged
        ? this.bindChosenConversationTx(tx, agentId, taskId, chosenSessionId)
        : this.chosenConversationWorkspaceTx(tx, agentId, chosenSessionId)
      : (patch.workspace ?? existing.workspace)
    if (reuseConfigChanged && chosenSessionId) affectedSessionIds.add(chosenSessionId)
    if (
      isMissedTask(snapshot.metadata) &&
      schedulePatch.trigger &&
      (schedulePatch.trigger.kind !== 'once' || schedulePatch.trigger.at > Date.now())
    ) {
      schedulePatch.metadata = clearMissedTask(schedulePatch.metadata ?? snapshot.metadata)
      schedulePatch.enabled = false
    }
    if (guardChanged) {
      // A guard edit invalidates any approval bound to the previous exact command. A
      // user-origin save approves the new command in the same write (the form is the
      // approval surface); an agent-origin edit drops the record and the new command stays
      // pending until the user approves it. Same merge discipline as the reuse write above.
      const nextGuard = patchGuard ?? existing.guard
      schedulePatch.metadata = writeTaskGuardApproval(
        schedulePatch.metadata ?? snapshot.metadata,
        options?.guardApprovedByUser === true && nextGuard.type === 'command'
          ? { command: nextGuard.command, approvedAt: new Date().toISOString() }
          : null
      )
    }
    if (templateChanged || reuseConfigChanged) {
      // The armed callback re-reads the row before each fire, so a template
      // write takes effect next fire without touching the timer.
      schedulePatch.jobInputTemplate = {
        agentId,
        prompt: patch.prompt ?? existing.prompt,
        timeoutMinutes: nextTimeoutMinutes,
        workspace,
        guard: patchGuard ?? existing.guard,
        reuseRevision
      }
    }
    const jobManager = application.get('JobManager')
    try {
      jobManager.updateJobScheduleTx(tx, taskId, schedulePatch)
    } catch (error) {
      normalizeScheduleMutationError(error)
    }
    if (patch.channelIds !== undefined) {
      agentChannelService.replaceTaskSubscriptionsTx(tx, taskId, patch.channelIds)
    }
    return {
      taskId,
      triggerChanged: schedulePatch.trigger !== undefined,
      sessionLinksChanged: reuseConfigChanged,
      affectedSessionIds: [...affectedSessionIds]
    }
  }

  afterTaskUpdated(
    agentId: string,
    result: {
      taskId: string
      triggerChanged: boolean
      sessionLinksChanged: boolean
      affectedSessionIds?: readonly string[]
    }
  ): void {
    // Unconditional: the projection carries name/prompt/trigger too, and
    // updateTx always bumps updatedAt — a silent rename strands IM/MCP windows.
    agentTaskService.notifyReadModelChange([result.taskId], 'projection', {
      sessionLinksChanged: result.sessionLinksChanged
    })
    for (const sessionId of result.affectedSessionIds ?? []) {
      agentSessionService.notifySessionUpdated(sessionId, false)
    }
    if (result.triggerChanged) {
      application.get('JobManager').syncJobScheduleTimerById(result.taskId)
    }
    logger.info('Task updated', { taskId: result.taskId, agentId })
  }

  updateTask(
    agentId: string,
    taskId: string,
    patch: AgentTaskPatch,
    options?: { expectedUpdatedAt?: string; guardApprovedByUser?: boolean }
  ): ScheduledTaskEntity | null {
    const result = application
      .get('DbService')
      .withWriteTx((tx) => this.updateTaskTx(tx, agentId, taskId, patch, options))
    if (!result) return null
    this.afterTaskUpdated(agentId, result)
    return this.getActiveTask(agentId, taskId)
  }

  async pauseTask(
    agentId: string,
    taskId: string,
    options?: { strictState?: boolean; beforeExecute?: () => void }
  ): Promise<ScheduledTaskEntity | null> {
    return this.taskLocks.runExclusive(taskId, async () => {
      options?.beforeExecute?.()
      const existing = this.getActiveTask(agentId, taskId)
      if (!existing) return null
      if (options?.strictState && (existing.status === 'completed' || existing.status === 'missed')) {
        throw new AgentTaskDomainError('TASK_STATE_CONFLICT', `Task in "${existing.status}" state cannot be paused`)
      }
      // State-aware no-op: `setEnabled`'s changes>0 only reflects row existence,
      // and pausing an already-paused task would still bump `updatedAt`. The
      // read-decide-write sequence is fully synchronous — no await gap.
      if (!existing.enabled) return existing
      await application.get('JobManager').pauseJobScheduleById(taskId)
      agentTaskService.notifyReadModelChange([taskId])
      logger.info('Task paused', { taskId, agentId })
      return this.getActiveTask(agentId, taskId)
    })
  }

  resumeTask(agentId: string, taskId: string, options?: { strictState?: boolean }): ScheduledTaskEntity | null {
    const existing = this.getActiveTask(agentId, taskId, { requireEnabledLocalAgent: true })
    if (!existing) return null
    if (options?.strictState && (existing.status === 'completed' || existing.status === 'missed')) {
      throw new AgentTaskDomainError('TASK_STATE_CONFLICT', `Task in "${existing.status}" state cannot be resumed`)
    }
    if (existing.status === 'missed') return existing
    // State-aware no-op: resuming an already-enabled task would re-register
    // the SchedulerService timer and reset an interval's phase.
    if (existing.enabled) return existing
    // Resuming ends a breaker pause, so a later pause reads as the user's own.
    application.get('DbService').withWriteTx((tx) => {
      const metadata = jobScheduleService.getByIdTx(tx, taskId)?.metadata
      if (!isCircuitBreakerPaused(metadata)) return
      application
        .get('JobManager')
        .updateJobScheduleTx(tx, taskId, { metadata: writeCircuitBreakerPaused(metadata, false) })
    })
    try {
      application.get('JobManager').resumeJobScheduleById(taskId)
    } catch (error) {
      // `resumeJobScheduleById` commits the enable before arming, so an
      // enabled row classifies the failure as arm-only — broadcast, rethrow.
      try {
        if (jobScheduleService.getById(taskId)?.enabled) agentTaskService.notifyReadModelChange([taskId])
      } catch (classificationError) {
        logger.warn('Failed to classify resume failure for read-model notification', classificationError as Error)
      }
      throw error
    }
    agentTaskService.notifyReadModelChange([taskId])
    logger.info('Task resumed', { taskId, agentId })
    return this.getActiveTask(agentId, taskId)
  }

  /** @returns `false` when the task is not found / not owned by `agentId` (no distinction — no existence leak). */
  async deleteTask(
    agentId: string,
    taskId: string,
    options: { deleteConversations?: boolean; beforeExecute?: () => void } = {}
  ): Promise<boolean> {
    return this.taskLocks.runExclusive(taskId, async () => {
      options.beforeExecute?.()
      const existing = this.getActiveTask(agentId, taskId)
      if (!existing) return false
      const jobs = application.get('JobManager')
      const wasEnabled = jobScheduleService.getById(taskId)?.enabled
      await jobs.pauseJobScheduleById(taskId)
      let deleted: boolean
      try {
        deleted = await application.get('AgentLifecycleService').deleteTaskWithSessions(taskId, {
          deleteConversations: options.deleteConversations,
          onAdmitted: async () => {
            for (const job of jobService.list({ scheduleId: taskId, status: ['pending', 'delayed', 'running'] })) {
              await jobs.cancel(job.id, 'Task deleted')
            }
          }
        })
      } catch (error) {
        if (wasEnabled) {
          const ownerState = agentTaskService.getTaskOwnerStateTx(application.get('DbService').getDb(), agentId)
          if (ownerState === 'active') {
            jobs.resumeJobScheduleById(taskId)
          } else if (ownerState === 'disabled') {
            // Owner local agent was disabled while deletion was suspended; keep the task paused
            // and restore the resumeOnRestore marker so re-enabling the agent resumes it cleanly.
            application.get('DbService').withWriteTx((tx) => {
              const snapshot = jobScheduleService.getByIdTx(tx, taskId)
              if (snapshot && !snapshot.enabled) {
                jobScheduleService.updateTx(tx, taskId, {
                  metadata: { ...snapshot.metadata, agentTrash: { resumeOnRestore: true } }
                })
              }
            })
          }
        }
        throw error
      }
      if (deleted) {
        agentTaskService.notifyReadModelChange([taskId], 'membership', { sessionLinksChanged: true })
        logger.info('Task deleted', { taskId, agentId })
      }
      return deleted
    })
  }

  /**
   * Serialized manual run-now contract sharing `taskLocks` with `deleteTask`, `runTask`, and
   * `cancelTaskRun`. Enqueues the job and records its queued audit row in one transaction so an
   * immediate `agent.tasks.runs.get` read never races `JobManager.enqueueTx`'s post-commit
   * microtask, while leaving enqueue membership publication solely to `JobManager`'s observer.
   *
   * Callers composing durable command receipts pass `runInTx`, which receives the transactional
   * enqueue callback and executes inside the per-task critical section.
   */
  async runTaskNow<R = { runId: string; taskId: string }>(
    taskId: string,
    options: {
      agentId?: string
      idempotencyKey?: string
      runInTx?: (enqueueTx: (tx: DbOrTx) => { runId: string; taskId: string }) => Promise<R> | R
    } = {}
  ): Promise<R> {
    return this.taskLocks.runExclusive(taskId, async () => {
      const enqueueTx = (tx: DbOrTx): { runId: string; taskId: string } => {
        const resolvedAgentId = options.agentId ?? agentTaskService.getTaskOwnerByIdTx(tx, taskId)?.agentId
        if (!resolvedAgentId) {
          throw new AgentTaskDomainError('TASK_NOT_FOUND', `Task not found: ${taskId}`)
        }
        return this.runTaskTx(tx, resolvedAgentId, taskId, { idempotencyKey: options.idempotencyKey })
      }
      if (options.runInTx) {
        return await options.runInTx(enqueueTx)
      }
      return application.get('DbService').withWriteTx(enqueueTx) as R
    })
  }

  private runTaskTx(
    tx: DbOrTx,
    agentId: string,
    taskId: string,
    opts?: { idempotencyKey?: string }
  ): { runId: string; taskId: string } {
    const ownerState = agentTaskService.getTaskOwnerStateTx(tx, agentId)
    if (ownerState === 'not-found') {
      throw new AgentTaskDomainError('TASK_NOT_FOUND', `Task not found: ${taskId}`)
    }
    const schedule = jobScheduleService.getByIdTx(tx, taskId)
    if (!schedule || schedule.type !== AGENT_TASK_TYPE) {
      throw new AgentTaskDomainError('TASK_NOT_FOUND', `Task not found: ${taskId}`)
    }
    const template = readAgentTaskJobInputTemplate(schedule.jobInputTemplate)
    if (!template || template.agentId !== agentId) {
      throw new AgentTaskDomainError('TASK_NOT_FOUND', `Task not found: ${taskId}`)
    }
    if (ownerState === 'disabled') {
      throw new AgentTaskDomainError('AGENT_DISABLED', 'Scheduled tasks require an enabled local agent')
    }

    const missed = isMissedTask(schedule.metadata)
    const spentOnce =
      !missed &&
      schedule.trigger.kind === 'once' &&
      schedule.lastRun !== null &&
      Date.parse(schedule.lastRun) >= schedule.trigger.at
    if (spentOnce) {
      throw new AgentTaskDomainError('TASK_STATE_CONFLICT', 'Completed tasks cannot be run')
    }

    const jobManager = application.get('JobManager')
    if (missed) {
      const missedMeta = schedule.metadata.missed as { reason: string; at: number; jobId?: string }
      const handle = jobManager.enqueueTx(tx, AGENT_TASK_TYPE, template, {
        scheduleId: taskId,
        idempotencyKey: `${MISSED_TASK_RUN_IDEMPOTENCY_PREFIX}${taskId}:${missedMeta.at}`
      })
      jobScheduleService.updateTx(tx, taskId, {
        metadata: { ...schedule.metadata, missed: { ...missedMeta, jobId: handle.id } }
      })
      const facts = agentTaskRunFactsFromJob(handle.snapshot, 'manual')
      if (facts) agentTaskRunService.recordQueuedTx(tx, facts)
      return { runId: handle.id, taskId }
    }

    const handle = jobManager.enqueueTx(tx, AGENT_TASK_TYPE, template, {
      scheduleId: taskId,
      ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {})
    })
    const firedAt = Date.now()
    if (schedule.trigger.kind === 'once' && firedAt >= schedule.trigger.at) {
      jobScheduleService.markFiredTx(tx, taskId, firedAt, null)
    } else {
      jobScheduleService.setLastRunTx(tx, taskId, firedAt)
    }
    const facts = agentTaskRunFactsFromJob(handle.snapshot, 'manual')
    if (facts) agentTaskRunService.recordQueuedTx(tx, facts)
    return { runId: handle.id, taskId }
  }

  /** Run a scheduled agent task now (`ai.agent.task.run`). @returns whether the trigger fired (`false` = not found / not owned). */
  async runTask(agentId: string, taskId: string): Promise<boolean> {
    return this.taskLocks.runExclusive(taskId, async () => {
      const existing = this.getActiveTask(agentId, taskId)
      if (!existing || existing.status === 'completed') return false
      this.assertAgentIsActive(agentId)
      if (existing.status === 'missed') {
        const enqueued = application.get('DbService').withWriteTx((tx) => {
          const schedule = jobScheduleService.getByIdTx(tx, taskId)
          if (!schedule || !isMissedTask(schedule.metadata)) return false
          const template = readAgentTaskJobInputTemplate(schedule.jobInputTemplate)
          if (!template) return false
          const missed = schedule.metadata.missed as { reason: string; at: number; jobId?: string }
          const job = application.get('JobManager').enqueueTx(tx, AGENT_TASK_TYPE, template, {
            scheduleId: taskId,
            idempotencyKey: `${MISSED_TASK_RUN_IDEMPOTENCY_PREFIX}${taskId}:${missed.at}`
          })
          jobScheduleService.updateTx(tx, taskId, {
            metadata: { ...schedule.metadata, missed: { ...missed, jobId: job.id } }
          })
          return true
        })
        if (enqueued) agentTaskService.notifyReadModelChange([taskId])
        return enqueued
      }
      return runManualFire(taskId, () => application.get('JobManager').triggerJobScheduleNowById(taskId))
    })
  }

  /** Cancel an active scheduled task run, guarding task visibility, run ownership, and job identity. */
  async cancelTaskRun(
    agentId: string,
    taskId: string,
    runId: string,
    reason?: string,
    options?: { beforeExecute?: () => void }
  ): Promise<JobCancelResult> {
    return this.taskLocks.runExclusive(taskId, async () => {
      options?.beforeExecute?.()
      const existing = this.getActiveTask(agentId, taskId)
      if (!existing) {
        throw new AgentTaskDomainError('TASK_NOT_FOUND', `Task not found: ${taskId}`)
      }
      const run = agentTaskRunService.getByTask(taskId, runId)
      if (!run || run.status === 'missed' || !run.jobId) {
        throw new AgentTaskDomainError('RUN_NOT_FOUND', `Task run not found: ${runId}`)
      }
      const job = jobService.getById(run.jobId)
      if (job && (job.type !== AGENT_TASK_TYPE || job.scheduleId !== taskId)) {
        throw new AgentTaskDomainError('RUN_NOT_FOUND', `Task run not found: ${runId}`)
      }
      if (!isActiveAgentTaskRunStatus(run.status)) {
        throw new AgentTaskDomainError('RUN_NOT_ACTIVE', `Task run is no longer active: ${runId}`)
      }
      if (!job) {
        throw new AgentTaskDomainError('RUN_NOT_FOUND', `Task run not found: ${runId}`)
      }
      if (isTerminalStatus(job.status)) {
        throw new AgentTaskDomainError('RUN_NOT_ACTIVE', `Task run is no longer active: ${runId}`)
      }
      const result = await application.get('JobManager').cancel(run.jobId, reason)
      if (result.outcome === 'not-cancellable') {
        throw new AgentTaskDomainError('RUN_NOT_ACTIVE', `Task run is no longer active: ${runId}`)
      }
      agentTaskService.notifyRunChange(taskId, run.id, 'projection')
      return result
    })
  }

  /**
   * Atomically bind a newly created sticky session only when the queued job's
   * captured reuse configuration is still current. AgentSessionService owns
   * the constrained relation; this command service only validates task state.
   */
  bindTaskSessionReuse(params: {
    scheduleId: string
    sessionId: string
    agentId: string
    workspace: AgentSessionWorkspaceSource
    reuseRevision: number
  }): boolean {
    if (!agentService.agentExists(params.agentId)) return false
    const bound = application.get('DbService').withWriteTx((tx) => {
      const snapshot = jobScheduleService.getByIdTx(tx, params.scheduleId)
      if (!snapshot || snapshot.type !== AGENT_TASK_TYPE) return false
      const template = readAgentTaskJobInputTemplate(snapshot.jobInputTemplate)
      const reuse = readTaskSessionReuse(snapshot.metadata)
      if (
        !template ||
        template.agentId !== params.agentId ||
        !workspacesEqual(template.workspace, params.workspace) ||
        !reuse.enabled ||
        reuse.revision !== params.reuseRevision ||
        template.reuseRevision !== params.reuseRevision
      ) {
        return false
      }
      return agentSessionService.bindTaskScheduleTx(tx, {
        sessionId: params.sessionId,
        taskScheduleId: params.scheduleId,
        expectedAgentId: params.agentId
      })
    })
    if (bound) {
      agentTaskService.notifyReadModelChange([params.scheduleId], 'projection', { sessionLinksChanged: true })
      agentSessionService.notifySessionUpdated(params.sessionId, false)
    }
    return bound
  }

  /**
   * Persist the guard watermark when a scheduled run reaches the agent. Not
   * part of the read model: the value only feeds fire-time guard evaluation.
   */
  // Admission semantics: the watermark advances when a run is ADMITTED, not when it
  // completes. A post-admission failure that is never retried therefore consumes the
  // change that admitted it - the F6 history filter narrows fallback evidence but does
  // not change that; do not claim no unprocessed change can be consumed.
  recordTaskExecutionStart(params: { scheduleId: string; startedAtMs: number; jobId: string }): void {
    // Read-modify-write inside one write transaction: overlapping admissions
    // (per-agent queue, concurrency three) and the recovered-baseline persist
    // below serialize here, so neither can clobber the other's watermark or
    // admission membership.
    application.get('DbService').withWriteTx((tx) => {
      const snapshot = jobScheduleService.getByIdTx(tx, params.scheduleId)
      if (!snapshot || snapshot.type !== AGENT_TASK_TYPE) return
      // Startup recovery can terminalize a cancelled admission without onSettled.
      // Pruned rows cannot replay either. Keep only this schedule's durable active memberships.
      const admittedIds = readAdmittedRunJobIds(snapshot.metadata)
      const liveIds: string[] = []
      // Bound SQLite parameters even when old crash loops left a large metadata set.
      for (let offset = 0; offset < admittedIds.length; offset += 400) {
        const rows = tx
          .select({ id: jobTable.id })
          .from(jobTable)
          .where(
            and(
              eq(jobTable.type, AGENT_TASK_TYPE),
              eq(jobTable.scheduleId, params.scheduleId),
              inArray(jobTable.id, admittedIds.slice(offset, offset + 400)),
              inArray(jobTable.status, [...ACTIVE_JOB_STATUSES])
            )
          )
          .all()
        liveIds.push(...rows.map((row) => row.id))
      }
      const metadata = reconcileTaskAdmissions(snapshot.metadata, new Set(liveIds))
      application.get('JobManager').updateJobScheduleTx(tx, params.scheduleId, {
        metadata: writeTaskAdmission(metadata, params.startedAtMs, params.jobId)
      })
    })
  }

  /**
   * Persist a guard baseline recovered from job history (legacy schedules
   * predating the durable watermark). Job rows are pruned by hourly GC; once
   * the newest executed row disappears, the recovered baseline reads null and
   * the guard reruns an unchanged file. Never lowers or replaces a watermark
   * a concurrent admission already advanced past the candidate.
   */
  persistRecoveredTaskBaseline(params: { scheduleId: string; baselineMs: number }): void {
    application.get('DbService').withWriteTx((tx) => {
      const snapshot = jobScheduleService.getByIdTx(tx, params.scheduleId)
      if (!snapshot || snapshot.type !== AGENT_TASK_TYPE) return
      const current = readLastExecutedRunStartedAt(snapshot.metadata)
      if (current !== null && current >= params.baselineMs) return
      application.get('JobManager').updateJobScheduleTx(tx, params.scheduleId, {
        metadata: writeLastExecutedRunStartedAt(snapshot.metadata, params.baselineMs)
      })
    })
  }

  /**
   * Drop a job from the admitted set once its terminal status is durable
   * (handler `onSettled`). A job the runtime could still replay keeps its
   * membership, or its replay would re-face the guard against its own
   * watermark and be converted into a completed skip.
   */
  clearTaskAdmission(params: { scheduleId: string; jobId: string }): void {
    application.get('DbService').withWriteTx((tx) => {
      const snapshot = jobScheduleService.getByIdTx(tx, params.scheduleId)
      if (!snapshot || snapshot.type !== AGENT_TASK_TYPE) return
      // A job that never joined the admitted set (a skipped fire) changes nothing; writing anyway
      // would refresh the schedule timestamp and expire prompt revisions clients still hold.
      if (!readAdmittedRunJobIds(snapshot.metadata).includes(params.jobId)) return
      application.get('JobManager').updateJobScheduleTx(tx, params.scheduleId, {
        metadata: clearTaskAdmission(snapshot.metadata, params.jobId)
      })
    })
  }

  /**
   * Record the user's approval of a `command` guard (`ai.agent.task.approve_guard`).
   * `expectedCommand` is the exact string the user saw and approved; a mismatch
   * means the guard changed under the open dialog, so nothing is approved.
   */
  approveTaskGuardCommand(agentId: string, taskId: string, expectedCommand: string): ScheduledTaskEntity | null {
    const existing = this.getActiveTask(agentId, taskId)
    if (!existing) return null
    if (existing.guard.type !== 'command') {
      throw new Error(`Task ${taskId} has no command guard to approve`)
    }
    if (existing.guard.command !== expectedCommand) {
      throw new Error('The command guard changed since it was displayed; review the new command before approving')
    }
    const jobManager = application.get('JobManager')
    application.get('DbService').withWriteTx((tx) => {
      const snapshot = jobScheduleService.getByIdTx(tx, taskId)
      jobManager.updateJobScheduleTx(tx, taskId, {
        metadata: writeTaskGuardApproval(snapshot?.metadata, {
          command: expectedCommand,
          approvedAt: new Date().toISOString()
        })
      })
    })
    agentTaskService.notifyReadModelChange([taskId])
    logger.info('Command guard approved', { taskId, agentId })
    return this.getActiveTask(agentId, taskId)
  }

  releaseTaskSessionReuse(binding: { scheduleId: string; reuseRevision: number }, sessionId: string): void {
    const cleared = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, binding.scheduleId)
      const reuse = readTaskSessionReuse(schedule?.metadata)
      if (!reuse.enabled || reuse.revision !== binding.reuseRevision) return false
      if (agentSessionService.getByTaskScheduleIdTx(tx, binding.scheduleId)?.id !== sessionId) return false
      return agentSessionService.clearTaskScheduleTx(tx, binding.scheduleId)
    })
    if (cleared) agentTaskService.notifyReadModelChange([binding.scheduleId])
  }

  /**
   * The workspace of a conversation chosen as a task's bound conversation (#21190). It must be a live
   * conversation of the task's Agent, which other tasks may also bind; the task shares its workspace.
   */
  private chosenConversationWorkspaceTx(tx: DbOrTx, agentId: string, sessionId: string): AgentSessionWorkspaceSource {
    const facts = agentSessionService.getTaskBindingFactsTx(tx, sessionId)
    if (!facts || facts.type !== 'conversation' || facts.agentId !== agentId) {
      throw new AgentTaskDomainError('CONVERSATION_NOT_FOUND', `Conversation not found: ${sessionId}`)
    }
    return facts.workspace
  }

  /** Make a chosen conversation the task's bound conversation in place of any current one. */
  private bindChosenConversationTx(
    tx: DbOrTx,
    agentId: string,
    taskId: string,
    sessionId: string
  ): AgentSessionWorkspaceSource {
    const workspace = this.chosenConversationWorkspaceTx(tx, agentId, sessionId)
    agentSessionService.clearTaskScheduleTx(tx, taskId)
    if (!agentSessionService.bindTaskScheduleTx(tx, { sessionId, taskScheduleId: taskId, expectedAgentId: agentId })) {
      throw new AgentTaskDomainError('CONVERSATION_NOT_FOUND', `Conversation not found: ${sessionId}`)
    }
    return workspace
  }

  private assertWorkspaceExistsTx(tx: DbOrTx, workspace: AgentSessionWorkspaceSource): void {
    if (workspace.type !== AGENT_WORKSPACE_TYPE.USER) return
    try {
      agentWorkspaceService.getRowByIdTx(tx, workspace.workspaceId)
    } catch (error) {
      if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        throw new AgentTaskDomainError('WORKSPACE_NOT_FOUND', `Workspace not found: ${workspace.workspaceId}`, {
          cause: error
        })
      }
      throw error
    }
  }

  // Plain Errors on purpose for channels: no renderer branch consumes a channel
  // not-found code; task domain errors use AgentTaskDomainError so adapters never string-match.
  /**
   * Startup conversion would take a task carrying the retired heartbeat's prompt for a heartbeat.
   * Guarded here rather than in the form schema because MCP's autonomy tools call this service.
   */
  private assertPromptNotReserved(prompt: string | undefined): void {
    if (isRetiredHeartbeatPrompt(prompt)) {
      throw new AgentTaskDomainError('RESERVED_PROMPT', 'Prompt is reserved for the retired Agent heartbeat')
    }
  }

  private assertAgentIsActiveTx(tx: DbOrTx, agentId: string): void {
    const state = agentTaskService.getTaskOwnerStateTx(tx, agentId)
    if (state === 'disabled') {
      throw new AgentTaskDomainError('AGENT_DISABLED', 'Scheduled tasks require an enabled local agent')
    }
    // Trashed and hidden doctor agents are refused with missing so no schedule is stranded.
    if (state === 'not-found') {
      throw new AgentTaskDomainError('AGENT_NOT_FOUND', `Agent not found: ${agentId}`)
    }
  }

  private assertAgentIsActive(agentId: string): void {
    this.assertAgentIsActiveTx(application.get('DbService').getDb(), agentId)
  }

  private getActiveTask(
    agentId: string,
    taskId: string,
    options: { requireEnabledLocalAgent?: boolean } = {}
  ): ScheduledTaskEntity | null {
    const state = agentTaskService.getTaskOwnerStateTx(application.get('DbService').getDb(), agentId)
    if (state === 'not-found') return null
    const task = agentTaskService.getTask(agentId, taskId)
    if (!task) return null
    if (options.requireEnabledLocalAgent && state === 'disabled') {
      throw new AgentTaskDomainError('AGENT_DISABLED', 'Scheduled tasks require an enabled local agent')
    }
    return task
  }

  private assertChannelsBelongToAgentTx(tx: DbOrTx, agentId: string, channelIds: readonly string[]): void {
    for (const channelId of channelIds) {
      const channel = agentChannelService.getChannelTx(tx, channelId)
      if (!channel || channel.agentId !== agentId) {
        throw new Error(`Channel not found: ${channelId}`)
      }
    }
  }
}

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  agentTaskService,
  clearMissedTask,
  HEARTBEAT_PROMPT_SENTINEL,
  isMissedTask,
  normalizeTaskSessionReuseRevision,
  readTaskSessionReuse,
  writeTaskSessionReuse
} from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { createInFlightWorkTracker } from '@main/core/concurrency/inFlightWork'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isHeartbeatEnabled } from '@shared/ai/agentHeartbeat'
import type { ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentSessionWorkspaceSource,
  AgentSessionWorkspaceSourceSchema
} from '@shared/data/api/schemas/agentWorkspaces'
import { triggersEqual, type JobScheduleSnapshot, type UpdateJobScheduleDto } from '@shared/data/api/schemas/jobs'
import type { AgentTaskForm, AgentTaskPatch, HeartbeatDocument, HeartbeatRunResult } from '@shared/ipc/schemas/ai'
import { KeyedMutex } from '@shared/utils/async'

import { agentArchiveWorkspaceJobHandler } from './agentArchiveWorkspaceJobHandler'
import { agentDataDirectoryPath, assertAgentStorageDirectory } from './agentDataDirectory'
import { DEFAULT_AGENT_TASK_TIMEOUT_MINUTES } from './agentTaskDefaults'
import { agentTaskJobHandler } from './agentTaskJobHandler'
import { readHeartbeat } from './heartbeat'
import { readHeartbeatDocument, writeHeartbeatDocument } from './heartbeatDocument'
import {
  type HeartbeatSyncOutcome,
  isReservedHeartbeatScheduleName,
  reclaimHeartbeatWorkspacesTx,
  repairHeartbeatSchedules,
  syncHeartbeatSchedule
} from './heartbeatSchedule'

const logger = loggerService.withContext('AgentJobsService')

const AGENT_TASK_TYPE = 'agent.task' as const

/**
 * Quiet window before the startup heartbeat repair pass — lets cold-start IO
 * settle first, mirroring JobManager's deferred-recovery shape (the repair
 * writes schedule rows and arms timers, neither of which belongs on the
 * bootstrap path).
 */
const STARTUP_REPAIR_QUIET_WINDOW_MS = 60_000

type AgentTaskJobInputTemplate = {
  agentId: string
  prompt: string
  timeoutMinutes: number
  workspace: AgentSessionWorkspaceSource
  reuseRevision: number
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

  // All autonomous schedule writes participate in shutdown and backup quiescence.
  private readonly inFlightWork = createInFlightWorkTracker()

  private trackWork(work: Promise<unknown>): void {
    void this.inFlightWork.track(work)
  }

  private isShuttingDown = false
  private heartbeatAbort = new AbortController()
  private readonly heartbeatChains = new Map<string, Promise<HeartbeatSyncOutcome | undefined>>()
  private readonly pauseHolds = new Set<symbol>()
  private readonly pendingHeartbeats = new Set<string>()
  private repairPending = false
  private readonly heartbeatRuns = new Set<string>()

  syncHeartbeat(agentId: string, rows?: JobScheduleSnapshot[]): Promise<HeartbeatSyncOutcome | undefined> {
    if (this.isShuttingDown) return Promise.resolve(undefined)
    if (this.pauseHolds.size > 0) {
      this.pendingHeartbeats.add(agentId)
      return Promise.resolve(undefined)
    }
    const signal = this.heartbeatAbort.signal
    const previous = this.heartbeatChains.get(agentId) ?? Promise.resolve()
    const current = previous
      .catch(() => undefined)
      .then(async () => {
        if (signal.aborted) return undefined
        if (this.pauseHolds.size > 0) {
          this.pendingHeartbeats.add(agentId)
          return undefined
        }
        if (agentService.getLifecycleState(agentId) === 'missing') {
          await this.deleteSchedulesForAgent(agentId)
          return 'skipped-missing-agent' as const
        }
        return syncHeartbeatSchedule(agentId, signal, rows)
      })
    this.heartbeatChains.set(agentId, current)
    const settled = () => {
      if (this.heartbeatChains.get(agentId) === current) this.heartbeatChains.delete(agentId)
    }
    void current.then(settled, settled)
    return this.inFlightWork.track(current)
  }

  /** Join the creation event's provisioning without scheduling the same work twice. */
  waitForHeartbeat(agentId: string): Promise<HeartbeatSyncOutcome | undefined> {
    return this.heartbeatChains.get(agentId) ?? this.syncHeartbeat(agentId)
  }

  pause(reason?: string): Disposable {
    const token = Symbol(reason)
    this.pauseHolds.add(token)
    return {
      dispose: () => {
        if (!this.pauseHolds.delete(token) || this.pauseHolds.size > 0 || this.isShuttingDown) return
        const pending = [...this.pendingHeartbeats]
        this.pendingHeartbeats.clear()
        for (const agentId of pending) this.requestHeartbeat(agentId)
        if (this.repairPending) this.repairHeartbeats()
      }
    }
  }

  async drainInFlight(options: { timeoutMs: number }): Promise<{ settled: boolean }> {
    return { settled: await this.inFlightWork.drain(options) }
  }

  private requestHeartbeat(agentId: string): void {
    void this.syncHeartbeat(agentId).catch((error) => {
      if (!this.isShuttingDown) logger.warn('Failed to sync heartbeat schedule', { agentId, error })
    })
  }

  private repairHeartbeats(): void {
    if (this.isShuttingDown) return
    if (this.pauseHolds.size > 0) {
      this.repairPending = true
      return
    }
    this.repairPending = false
    this.trackWork(
      repairHeartbeatSchedules((agentId, rows) => this.syncHeartbeat(agentId, rows), this.heartbeatAbort.signal).catch(
        (error) => {
          if (!this.isShuttingDown) logger.warn('Heartbeat schedule repair failed at startup', { error })
        }
      )
    )
  }

  protected async onInit(): Promise<void> {
    // A restart re-runs onInit on the same instance after onStop set the gate,
    // so clear it here or every event producer stays dead for the new lifetime.
    this.isShuttingDown = false
    this.heartbeatAbort = new AbortController()
    application.get('JobManager').registerHandler('agent.task', agentTaskJobHandler)
    application.get('JobManager').registerHandler('agent.archive-system-workspace', agentArchiveWorkspaceJobHandler)

    // Creation events cover both new agents and restored built-ins.
    this.registerDisposable(
      agentService.onAgentCreated(({ agentId }) => {
        if (this.isShuttingDown) return
        this.requestHeartbeat(agentId)
      })
    )

    this.registerDisposable(
      agentService.onAgentUpdated(({ updates, agent, taskScheduleIds }) => {
        if (this.isShuttingDown) return
        for (const id of taskScheduleIds ?? []) application.get('JobManager').syncJobScheduleTimerById(id)
        const configPatch = updates.configuration
        if (!configPatch) return
        if (
          !('heartbeat_enabled' in configPatch) &&
          !('heartbeat_interval' in configPatch) &&
          !('heartbeat_timeout_minutes' in configPatch)
        )
          return
        this.requestHeartbeat(agent.id)
      })
    )
  }

  protected override onAllReady(): void {
    // Startup repair pass for migrated rows and producer-less agents (#19203) —
    // scheduled, not run: onAllReady is fire-and-forget for the framework.
    const handle = setTimeout(() => {
      if (this.isShuttingDown) return
      this.repairHeartbeats()
    }, STARTUP_REPAIR_QUIET_WINDOW_MS)
    this.registerDisposable(() => clearTimeout(handle))
  }

  protected async onStop(): Promise<void> {
    this.isShuttingDown = true
    this.heartbeatAbort.abort()
    this.pendingHeartbeats.clear()
    this.repairPending = false
    const settled = await this.inFlightWork.drain()
    if (!settled) logger.warn('Stopped with schedule work still in flight past the drain deadline')
  }

  createTask(agentId: string, form: AgentTaskForm): ScheduledTaskEntity {
    this.assertAgentIsActive(agentId)
    this.assertPromptNotReserved(form.prompt)
    this.assertNameNotReserved(form.name)
    const channelIds = form.channelIds ?? []
    this.assertChannelsBelongToAgent(agentId, channelIds)
    // An explicit picker choice only applies while reuse is on.
    const explicitBindSessionId = form.reuseSession === true ? (form.reuseSessionId ?? null) : null

    const jobManager = application.get('JobManager')
    const { id } = application.get('DbService').withWriteTx((tx) => {
      // Validate before create: a brand-new task id can never be the current
      // holder, so pass null as the owning task.
      const explicitBindSessionName = explicitBindSessionId
        ? this.assertSessionBindableTx(tx, agentId, null, explicitBindSessionId)
        : undefined
      const created = jobManager.registerJobScheduleTx(tx, {
        type: AGENT_TASK_TYPE,
        name: form.name,
        trigger: form.trigger,
        jobInputTemplate: {
          agentId,
          prompt: form.prompt,
          timeoutMinutes:
            form.timeoutMinutes === null ? 0 : (form.timeoutMinutes ?? DEFAULT_AGENT_TASK_TIMEOUT_MINUTES),
          workspace: form.workspace,
          reuseRevision: 0
        },
        // Reuse configuration lives in metadata; the sticky session itself is
        // a constrained relation owned by AgentSessionService.
        metadata: writeTaskSessionReuse(undefined, {
          enabled: form.reuseSession === true,
          revision: 0,
          ...(explicitBindSessionId ? { boundKind: 'explicit' as const, sessionName: explicitBindSessionName } : {})
        }),
        catchUpPolicy: { kind: 'skip-missed' }
      })
      if (explicitBindSessionId) {
        agentSessionService.bindTaskScheduleTx(tx, {
          sessionId: explicitBindSessionId,
          taskScheduleId: created.id,
          expectedAgentId: agentId
        })
      }
      if (channelIds.length > 0) {
        agentChannelService.replaceTaskSubscriptionsTx(tx, created.id, channelIds)
      }
      return created
    })
    agentTaskService.notifyReadModelChange([id], 'membership')
    if (explicitBindSessionId) agentSessionService.notifyReadModelChange([explicitBindSessionId], 'membership')
    jobManager.syncJobScheduleTimerById(id)

    const entity = agentTaskService.getTask(agentId, id)
    if (!entity) throw new Error(`Task ${id} disappeared after create`)
    logger.info('Task created', { taskId: id, agentId })
    return entity
  }

  updateTask(agentId: string, taskId: string, patch: AgentTaskPatch): ScheduledTaskEntity | null {
    const existing = this.getActiveTask(agentId, taskId)
    if (!existing) return null
    this.assertPromptNotReserved(patch.prompt)
    this.assertNameNotReserved(patch.name)
    if (patch.channelIds !== undefined) {
      this.assertChannelsBelongToAgent(agentId, patch.channelIds)
    }

    const schedulePatch: UpdateJobScheduleDto = {}
    if (patch.name !== undefined) schedulePatch.name = patch.name
    // Drop a value-identical trigger: the edit dialog submits full-field
    // saves, and JobManager's field-presence re-arm would reset the phase.
    if (patch.trigger !== undefined && !triggersEqual(patch.trigger, existing.trigger)) {
      schedulePatch.trigger = patch.trigger
    }
    const nextTimeoutMinutes = patch.timeoutMinutes === null ? 0 : (patch.timeoutMinutes ?? existing.timeoutMinutes)
    const templateChanged =
      (patch.prompt !== undefined && patch.prompt !== existing.prompt) ||
      (patch.timeoutMinutes !== undefined && nextTimeoutMinutes !== existing.timeoutMinutes) ||
      patch.workspace !== undefined

    const nextReuseEnabled = patch.reuseSession ?? existing.reuseSession
    const reuseChanged = patch.reuseSession !== undefined && patch.reuseSession !== existing.reuseSession
    // Picker rebind: a changed selection re-points the binding; the unchanged
    // selection is never sent, so editing other fields leaves the binding as is.
    const pickerSessionId = nextReuseEnabled ? patch.reuseSessionId : undefined
    const reuseSessionIdChanged =
      pickerSessionId !== undefined &&
      (pickerSessionId !== existing.reuseSessionId || (pickerSessionId === null && existing.reuseBindingLost))
    // Explicit picks retain their own workspace; the task workspace applies to future sessions.
    const workspaceChanged =
      nextReuseEnabled &&
      readTaskSessionReuse(jobScheduleService.getById(taskId)?.metadata).boundKind !== 'explicit' &&
      patch.workspace !== undefined &&
      !workspacesEqual(patch.workspace, existing.workspace)
    const reuseConfigChanged = reuseChanged || workspaceChanged || reuseSessionIdChanged

    const jobManager = application.get('JobManager')
    application.get('DbService').withWriteTx((tx) => {
      const snapshot = jobScheduleService.getByIdTx(tx, taskId)
      const currentReuse = readTaskSessionReuse(snapshot?.metadata)
      const reuseRevision = currentReuse.revision + (reuseConfigChanged ? 1 : 0)
      if (reuseConfigChanged) {
        // Validate before mutating so a rejection rolls the whole tx back.
        const explicitBindSessionName =
          reuseSessionIdChanged && pickerSessionId != null
            ? this.assertSessionBindableTx(tx, agentId, taskId, pickerSessionId)
            : undefined
        // Read-merge-write inside the tx: `updateTx` replaces `metadata`
        // wholesale, so preserve unrelated schedule state.
        schedulePatch.metadata = writeTaskSessionReuse(snapshot?.metadata, {
          enabled: nextReuseEnabled,
          revision: reuseRevision,
          ...(reuseSessionIdChanged && pickerSessionId != null
            ? { boundKind: 'explicit' as const, sessionName: explicitBindSessionName }
            : {})
        })
        agentSessionService.clearTaskScheduleTx(tx, taskId)
        if (reuseSessionIdChanged && pickerSessionId != null) {
          agentSessionService.bindTaskScheduleTx(tx, {
            sessionId: pickerSessionId,
            taskScheduleId: taskId,
            expectedAgentId: agentId
          })
        }
      }
      if (
        snapshot &&
        isMissedTask(snapshot.metadata) &&
        schedulePatch.trigger &&
        (schedulePatch.trigger.kind !== 'once' || schedulePatch.trigger.at > Date.now())
      ) {
        schedulePatch.metadata = clearMissedTask(schedulePatch.metadata ?? snapshot.metadata)
        schedulePatch.enabled = false
      }
      if (templateChanged || reuseConfigChanged) {
        // The armed callback re-reads the row before each fire, so a template
        // write takes effect next fire without touching the timer.
        schedulePatch.jobInputTemplate = {
          agentId,
          prompt: patch.prompt ?? existing.prompt,
          timeoutMinutes: nextTimeoutMinutes,
          workspace: patch.workspace ?? existing.workspace,
          reuseRevision
        }
      }
      jobManager.updateJobScheduleTx(tx, taskId, schedulePatch)
      if (patch.channelIds !== undefined) {
        agentChannelService.replaceTaskSubscriptionsTx(tx, taskId, patch.channelIds)
      }
    })
    // Unconditional: the projection carries name/prompt/trigger too, and
    // updateTx always bumps updatedAt — a silent rename strands IM/MCP windows.
    agentTaskService.notifyReadModelChange([taskId])
    if (reuseConfigChanged) {
      const changedSessionIds = [existing.reuseSessionId, pickerSessionId].filter(
        (id): id is string => typeof id === 'string'
      )
      agentSessionService.notifyReadModelChange(changedSessionIds, 'membership')
    }
    if (schedulePatch.trigger !== undefined) {
      jobManager.syncJobScheduleTimerById(taskId)
    }

    logger.info('Task updated', { taskId, agentId })
    return this.getActiveTask(agentId, taskId)
  }

  async pauseTask(agentId: string, taskId: string): Promise<ScheduledTaskEntity | null> {
    const existing = this.getActiveTask(agentId, taskId)
    if (!existing) return null
    // State-aware no-op: `setEnabled`'s changes>0 only reflects row existence,
    // and pausing an already-paused task would still bump `updatedAt`. The
    // read-decide-write sequence is fully synchronous — no await gap.
    if (!existing.enabled) return existing
    await application.get('JobManager').pauseJobScheduleById(taskId)
    agentTaskService.notifyReadModelChange([taskId])
    logger.info('Task paused', { taskId, agentId })
    return this.getActiveTask(agentId, taskId)
  }

  resumeTask(agentId: string, taskId: string): ScheduledTaskEntity | null {
    const existing = this.getActiveTask(agentId, taskId)
    if (!existing) return null
    this.assertAgentIsActive(agentId)
    if (existing.status === 'missed') return existing
    // State-aware no-op: resuming an already-enabled task would re-register
    // the SchedulerService timer and reset an interval's phase.
    if (existing.enabled) return existing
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
  async deleteTask(agentId: string, taskId: string): Promise<boolean> {
    return this.taskLocks.runExclusive(taskId, async () => {
      const existing = this.getActiveTask(agentId, taskId)
      if (!existing) return false
      const jobs = application.get('JobManager')
      const wasEnabled = jobScheduleService.getById(taskId)?.enabled
      await jobs.pauseJobScheduleById(taskId)
      let deleted: boolean
      try {
        for (const job of jobService.list({ scheduleId: taskId, status: ['pending', 'delayed', 'running'] })) {
          await jobs.cancel(job.id, 'Task deleted')
        }
        deleted = await application.get('AgentLifecycleService').deleteTaskWithSessions(taskId)
      } catch (error) {
        if (wasEnabled) jobs.resumeJobScheduleById(taskId)
        throw error
      }
      if (deleted) {
        agentTaskService.notifyReadModelChange([taskId], 'membership')
        logger.info('Task deleted', { taskId, agentId })
      }
      return deleted
    })
  }

  /**
   * Delete every `agent.task` schedule owned by `agentId` — the schedule-side
   * half of agent deletion. Historical jobs keep their rows with `scheduleId`
   * set NULL (`ON DELETE SET NULL`).
   *
   * @returns How many schedule rows were removed.
   */
  async deleteSchedulesForAgent(agentId: string): Promise<number> {
    this.heartbeatAbort.signal.throwIfAborted()
    const ids = application.get('DbService').withWriteTx((tx) => {
      const { scheduleIds, deletedSchedules } = agentTaskService.setOwnerStateTx(tx, agentId, 'missing', Date.now())
      reclaimHeartbeatWorkspacesTx(tx, deletedSchedules)
      return scheduleIds
    })
    for (const id of ids) application.get('JobManager').syncJobScheduleTimerById(id)
    agentTaskService.notifyReadModelChange(ids, 'membership')
    return ids.length
  }

  readHeartbeatDocument(agentId: string): Promise<HeartbeatDocument> {
    this.assertHeartbeatAvailable()
    return this.inFlightWork.track(readHeartbeatDocument(agentId))
  }

  writeHeartbeatDocument(agentId: string, document: HeartbeatDocument): Promise<HeartbeatDocument> {
    this.assertHeartbeatAvailable()
    return this.inFlightWork.track(writeHeartbeatDocument(agentId, document))
  }

  runHeartbeat(agentId: string): Promise<HeartbeatRunResult> {
    this.assertHeartbeatAvailable()
    if (this.heartbeatRuns.has(agentId)) return Promise.resolve('busy')
    this.heartbeatRuns.add(agentId)
    return this.inFlightWork.track(this.triggerHeartbeat(agentId).finally(() => this.heartbeatRuns.delete(agentId)))
  }

  private assertHeartbeatAvailable(): void {
    if (this.isShuttingDown || this.pauseHolds.size > 0) throw new Error('Agent jobs are temporarily paused')
  }

  private async triggerHeartbeat(agentId: string): Promise<HeartbeatRunResult> {
    await this.syncHeartbeat(agentId)
    this.assertHeartbeatAvailable()
    const agent = agentService.getAgent(agentId)
    if (!agent || !isHeartbeatEnabled(agent.configuration ?? {})) return 'disabled'
    const schedule = agentTaskService.getHeartbeatSchedule(agentId)
    if (!schedule?.enabled) return 'paused'
    const agentsDataRoot = application.getPath('feature.agents.data')
    const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
    await assertAgentStorageDirectory(agentsDataRoot, agentDataPath)
    if (!(await readHeartbeat(agentDataPath))) return 'empty'
    this.assertHeartbeatAvailable()
    if (jobService.list({ scheduleId: schedule.id, status: ['pending', 'delayed', 'running'], limit: 1 }).length) {
      return 'busy'
    }
    return (await application.get('JobManager').triggerJobScheduleNowById(schedule.id)) ? 'started' : 'paused'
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
            idempotencyKey: `agent-task-missed:${taskId}:${missed.at}`
          })
          jobScheduleService.updateTx(tx, taskId, {
            metadata: { ...schedule.metadata, missed: { ...missed, jobId: job.id } }
          })
          return true
        })
        if (enqueued) agentTaskService.notifyReadModelChange([taskId])
        return enqueued
      }
      return application.get('JobManager').triggerJobScheduleNowById(taskId)
    })
  }

  /**
   * Picker-bind validation: the session must exist, belong to the task's
   * Agent, and not be bound to another task. The rejection names the holding
   * task so the form can show it (Spec AC2). Re-selecting the current binding
   * is a no-op, never an error.
   */
  private assertSessionBindableTx(tx: DbOrTx, agentId: string, taskId: string | null, sessionId: string): string {
    const binding = agentSessionService.getTaskBindingTx(tx, sessionId)
    if (!binding || binding.agentId !== agentId) {
      throw new Error(`Session not found: ${sessionId}`)
    }
    if (binding.taskScheduleId !== null && binding.taskScheduleId !== taskId) {
      const otherName = jobScheduleService.getByIdTx(tx, binding.taskScheduleId)?.name ?? binding.taskScheduleId
      throw new Error(`Session is already bound to the task "${otherName}"`)
    }
    // Returned so the caller can record the last-known session name in the
    // binding tombstone (shown by the tasks page if the session is deleted).
    return binding.name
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
      const bound = agentSessionService.bindTaskScheduleTx(tx, {
        sessionId: params.sessionId,
        taskScheduleId: params.scheduleId,
        expectedAgentId: params.agentId
      })
      if (bound && reuse.boundKind === undefined) {
        // Tombstone for the auto-binding so a later loss reads as "binding
        // lost", not "never bound". An explicit tombstone never reaches here:
        // a fire with a lost explicit binding fails before creating a session.
        const sessionName = agentSessionService.getTaskBindingTx(tx, params.sessionId)?.name
        jobScheduleService.updateTx(tx, params.scheduleId, {
          metadata: writeTaskSessionReuse(snapshot.metadata, {
            ...reuse,
            boundKind: 'auto',
            ...(sessionName ? { sessionName } : {})
          })
        })
      }
      return bound
    })
    if (bound) agentTaskService.notifyReadModelChange([params.scheduleId])
    return bound
  }

  releaseTaskSessionReuse(binding: { scheduleId: string; reuseRevision: number }, sessionId: string): void {
    const cleared = application.get('DbService').withWriteTx((tx) => {
      const schedule = jobScheduleService.getByIdTx(tx, binding.scheduleId)
      const reuse = readTaskSessionReuse(schedule?.metadata)
      if (!reuse.enabled || reuse.revision !== binding.reuseRevision) return false
      // Overflow release applies only to auto-bound sticky sessions: an
      // explicit picker binding is the user's choice and survives overflow
      // (Spec AC9) — the run compacts it instead of releasing it.
      if (reuse.boundKind === 'explicit') return false
      if (agentSessionService.getByTaskScheduleIdTx(tx, binding.scheduleId)?.id !== sessionId) return false
      const released = agentSessionService.clearTaskScheduleTx(tx, binding.scheduleId)
      if (released && reuse.boundKind !== undefined) {
        // The next fire auto-binds a fresh target, so the loss tombstone must
        // not outlive the release (Spec AC9).
        jobScheduleService.updateTx(tx, binding.scheduleId, {
          metadata: writeTaskSessionReuse(schedule?.metadata, { enabled: reuse.enabled, revision: reuse.revision })
        })
      }
      return released
    })
    if (cleared) agentTaskService.notifyReadModelChange([binding.scheduleId])
  }

  // Plain Errors on purpose: no renderer branch consumes an agent/channel
  // not-found code (the message reaches the toast through INTERNAL either
  // way), so no AI-domain IpcError code is minted for them — unlike trigger
  // validation, where the form must branch on the code.
  private assertAgentIsActive(agentId: string): void {
    const agent = agentService.getAgent(agentId)
    if (agent?.type === 'local' && !agent.localRuntime?.enabled) {
      throw new Error('Scheduled tasks require an enabled local agent')
    }
    // Trashed is refused with missing: the row would register and arm, then the
    // post-commit read refuses a non-active owner, stranding the schedule.
    if (agentService.getLifecycleState(agentId) !== 'active') {
      throw new Error(`Agent not found: ${agentId}`)
    }
  }

  private getActiveTask(agentId: string, taskId: string): ScheduledTaskEntity | null {
    if (!agentService.agentExists(agentId)) return null
    return agentTaskService.getTask(agentId, taskId)
  }

  /**
   * The heartbeat sentinel is what identifies a heartbeat run, so a user task
   * must never carry it — not even padded with whitespace, which the deletion
   * sweep's tolerant identity would read as a heartbeat row: `AgentTaskService`
   * would hide the task and `runAgentTask` would run `heartbeat.md` under the
   * heartbeat toggle instead of the task's own prompt. Guarded here rather than
   * in `agentTaskFormSchema` because MCP's `cherryAutonomyTools` calls this
   * service directly.
   */
  private assertPromptNotReserved(prompt: string | undefined): void {
    if (prompt?.trim() === HEARTBEAT_PROMPT_SENTINEL) {
      throw new Error(`Prompt is reserved for the agent heartbeat: ${HEARTBEAT_PROMPT_SENTINEL}`)
    }
  }

  /**
   * The reserved names are exactly the `heartbeat_<agentId>` rows heartbeat
   * sync can mint for a live agent — (type, name) is UNIQUE across ALL agents,
   * so any agent's reserved name is reserved for everyone. A plain
   * `heartbeat_daily` collides with nothing and stays allowed. Guarded here
   * for the same reason as the prompt guard.
   */
  private assertNameNotReserved(name: string | undefined): void {
    if (name && isReservedHeartbeatScheduleName(name)) {
      throw new Error(`Name is reserved for the agent heartbeat: ${name}`)
    }
  }

  private assertChannelsBelongToAgent(agentId: string, channelIds: readonly string[]): void {
    for (const channelId of channelIds) {
      const channel = agentChannelService.getChannel(channelId)
      if (!channel || channel.agentId !== agentId) {
        throw new Error(`Channel not found: ${channelId}`)
      }
    }
  }
}

import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { DEFAULT_AGENT_TASK_TIMEOUT_MINUTES } from '@data/services/agentTaskDefaults'
import { agentTaskRunService, MISSED_TASK_RUN_IDEMPOTENCY_PREFIX } from '@data/services/AgentTaskRunService'
import {
  agentTaskService,
  clearMissedTask,
  isCircuitBreakerPaused,
  isMissedTask,
  normalizeTaskSessionReuseRevision,
  readTaskSessionReuse,
  writeCircuitBreakerPaused,
  writeTaskSessionReuse
} from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { isPaSchedulingEnabled } from '@main/ai/agents/paScheduleAvailability'
import { createInFlightWorkTracker } from '@main/core/concurrency/inFlightWork'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentSessionWorkspaceSource,
  AgentSessionWorkspaceSourceSchema
} from '@shared/data/api/schemas/agentWorkspaces'
import { triggersEqual, type UpdateJobScheduleDto } from '@shared/data/api/schemas/jobs'
import { isPaPlanMetadata, type PlanCardData, type PlanInput } from '@shared/data/api/schemas/paSchedules'
import type { AgentTaskForm, AgentTaskPatch } from '@shared/ipc/schemas/ai'
import { KeyedMutex } from '@shared/utils/async'

import type { TrustedTurn } from '../agentSession/paAccess'
import { agentArchiveWorkspaceJobHandler } from './agentArchiveWorkspaceJobHandler'
import { agentTaskJobHandler, runManualFire } from './agentTaskJobHandler'
import {
  AGENT_TASK_RUN_RETENTION_JOB,
  agentTaskRunRetentionJobHandler,
  deleteRunSession
} from './agentTaskRunRetentionJobHandler'
import { convertHeartbeatSchedules, isRetiredHeartbeatPrompt } from './heartbeatConversion'
import { listPaPlans } from './paScheduleManagement'
import { savePaPlan } from './paSchedulePlans'
import {
  reconcilePaHandoffs,
  recoverPaPlans,
  syncRecoveredProjectPlans,
  updateProjectPlanTimersTx
} from './paScheduleRecovery'
import { readManagedScheduleTx, requireScheduledScopeTx } from './paScheduleRuns'

const logger = loggerService.withContext('AgentJobsService')

const AGENT_TASK_TYPE = 'agent.task' as const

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
    if (isPaSchedulingEnabled()) this.watchManagedPlans()
    this.reconcileRunAudit()
    this.registerRunRetention()
  }

  private watchManagedPlans(): void {
    const power = application.getExisting('PowerService')
    if (power?.onSuspend)
      this.registerDisposable(power.onSuspend(() => application.get('JobManager').setOwnedSchedulePowerSuspended(true)))
    if (power?.onResume)
      this.registerDisposable(
        power.onResume(() => {
          application.get('JobManager').setOwnedSchedulePowerSuspended(false)
          this.recoverManagedPlans()
        })
      )
    const recovered = setInterval(() => this.recoverManagedPlans(), 60_000)
    recovered.unref()
    this.registerDisposable(() => clearInterval(recovered))
  }

  private recoverManagedPlans(): void {
    if (this.isShuttingDown || application.get('JobManager').isOwnedScheduleRecoverySuspended) return
    try {
      recoverPaPlans()
    } catch (error) {
      logger.warn('Managed plan recovery deferred to the next pass', error as Error)
    }
  }

  /** Repair audit records whose writes were lost to a crash, and backfill runs from before the audit. */
  private reconcileRunAudit(): void {
    try {
      const changed = application.get('DbService').withWriteTx((tx) => agentTaskRunService.reconcileWithJobsTx(tx))
      if (changed > 0) logger.info('Reconciled task run audit records', { changed })
      if (isPaSchedulingEnabled()) reconcilePaHandoffs()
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

  readonly isPaSchedulingEnabled = isPaSchedulingEnabled
  readonly readManagedScheduleTx = readManagedScheduleTx
  readonly requireScheduledScopeTx = requireScheduledScopeTx
  readonly updateProjectPlanTimersTx = updateProjectPlanTimersTx
  readonly syncRecoveredProjectPlans = syncRecoveredProjectPlans

  listPaPlans(workspaceId?: string): PlanCardData[] {
    return listPaPlans(workspaceId)
  }

  savePlan(origin: TrustedTurn, input: PlanInput): PlanCardData {
    if (this.isShuttingDown || application.get('JobManager').isQuiesced)
      throw new Error('Agent jobs are temporarily paused')
    return savePaPlan(origin, input)
  }

  createTask(agentId: string, form: AgentTaskForm): ScheduledTaskEntity {
    this.assertAgentIsActive(agentId)
    this.assertPromptNotReserved(form.prompt)
    const channelIds = form.channelIds ?? []
    this.assertChannelsBelongToAgent(agentId, channelIds)

    const chosenSessionId = form.reuseSession === true ? form.reuseSessionId : undefined
    const jobManager = application.get('JobManager')
    const { id } = application.get('DbService').withWriteTx((tx) => {
      const workspace = chosenSessionId
        ? this.chosenConversationWorkspaceTx(tx, agentId, chosenSessionId)
        : form.workspace
      const created = jobManager.registerJobScheduleTx(tx, {
        type: AGENT_TASK_TYPE,
        name: form.name,
        trigger: form.trigger,
        jobInputTemplate: {
          agentId,
          prompt: form.prompt,
          timeoutMinutes:
            form.timeoutMinutes === null ? 0 : (form.timeoutMinutes ?? DEFAULT_AGENT_TASK_TIMEOUT_MINUTES),
          workspace,
          reuseRevision: 0
        },
        // Reuse configuration lives in metadata; the bound conversation is a
        // flagged link in agent_task_conversation.
        metadata: writeTaskSessionReuse(undefined, {
          enabled: form.reuseSession === true,
          revision: 0
        }),
        catchUpPolicy: { kind: 'skip-missed' }
      })
      if (chosenSessionId) this.bindChosenConversationTx(tx, agentId, created.id, chosenSessionId)
      if (channelIds.length > 0) {
        agentChannelService.replaceTaskSubscriptionsTx(tx, created.id, channelIds)
      }
      return created
    })
    agentTaskService.notifyReadModelChange([id], 'membership')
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

    const jobManager = application.get('JobManager')
    application.get('DbService').withWriteTx((tx) => {
      const snapshot = jobScheduleService.getByIdTx(tx, taskId)
      const currentReuse = readTaskSessionReuse(snapshot?.metadata)
      const reuseRevision = currentReuse.revision + (reuseConfigChanged ? 1 : 0)
      if (reuseConfigChanged) {
        // Read-merge-write inside the tx: `updateTx` replaces `metadata`
        // wholesale, so preserve unrelated schedule state.
        schedulePatch.metadata = writeTaskSessionReuse(snapshot?.metadata, {
          enabled: nextReuseEnabled,
          revision: reuseRevision
        })
        agentSessionService.clearTaskScheduleTx(tx, taskId)
      }
      const workspace =
        reuseConfigChanged && chosenSessionId
          ? this.bindChosenConversationTx(tx, agentId, taskId, chosenSessionId)
          : (patch.workspace ?? existing.workspace)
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
          workspace,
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
  async deleteTask(agentId: string, taskId: string, options: { deleteConversations?: boolean } = {}): Promise<boolean> {
    return this.taskLocks.runExclusive(taskId, async () => {
      const existing = this.getActiveTask(agentId, taskId)
      if (!existing) return false
      const jobs = application.get('JobManager')
      const wasEnabled = jobScheduleService.getById(taskId)?.enabled
      await jobs.pauseJobScheduleById(taskId)
      let deleted: boolean
      try {
        deleted = await application.get('AgentLifecycleService').deleteTaskWithSessions(taskId, {
          ...options,
          onAdmitted: async () => {
            for (const job of jobService.list({ scheduleId: taskId, status: ['pending', 'delayed', 'running'] })) {
              await jobs.cancel(job.id, 'Task deleted')
            }
          }
        })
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
      if (!snapshot || snapshot.type !== AGENT_TASK_TYPE || isPaPlanMetadata(snapshot.metadata)) return false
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
    if (bound) agentTaskService.notifyReadModelChange([params.scheduleId])
    return bound
  }

  /**
   * The workspace of a conversation chosen as a task's bound conversation (#21190). It must be a live
   * conversation of the task's Agent, which other tasks may also bind; the task shares its workspace.
   */
  private chosenConversationWorkspaceTx(tx: DbOrTx, agentId: string, sessionId: string): AgentSessionWorkspaceSource {
    const facts = agentSessionService.getTaskBindingFactsTx(tx, sessionId)
    if (!facts || facts.type !== 'conversation' || facts.agentId !== agentId) {
      throw new Error(`Conversation not found: ${sessionId}`)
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
      throw new Error(`Conversation not found: ${sessionId}`)
    }
    return workspace
  }

  // Plain Errors on purpose: no renderer branch consumes an agent/channel
  // not-found code (the message reaches the toast through INTERNAL either
  // way), so no AI-domain IpcError code is minted for them — unlike trigger
  // validation, where the form must branch on the code.
  /**
   * Startup conversion would take a task carrying the retired heartbeat's prompt for a heartbeat.
   * Guarded here rather than in the form schema because MCP's autonomy tools call this service.
   */
  private assertPromptNotReserved(prompt: string | undefined): void {
    if (isRetiredHeartbeatPrompt(prompt)) throw new Error('Prompt is reserved for the retired Agent heartbeat')
  }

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

  private assertChannelsBelongToAgent(agentId: string, channelIds: readonly string[]): void {
    for (const channelId of channelIds) {
      const channel = agentChannelService.getChannel(channelId)
      if (!channel || channel.agentId !== agentId) {
        throw new Error(`Channel not found: ${channelId}`)
      }
    }
  }
}

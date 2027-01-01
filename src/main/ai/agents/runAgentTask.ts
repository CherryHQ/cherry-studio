/**
 * Business logic for `agent.task` jobs — owned by `agentTaskJobHandler`.
 *
 * Every fire runs in a new background session owned by its task, so a run's
 * process never enters a conversation; `taskRunSession` decides where that
 * session starts. A new-session task starts from empty context.
 * An existing-session task (`reuseSession`) forks its bound conversation, which
 * the task finds through a constrained session→schedule relation, or starts
 * fresh in the same workspace when it cannot fork.
 *
 * The run session is recorded in `job.metadata.sessionId` before the run
 * starts, so the run log keeps the link when the fire fails, times out, or is
 * cancelled; the bound conversation is read from the constrained relation,
 * never from there (job rows are GC'd).
 *
 * A completed run with a report delivers it as a session delivery: to the
 * bound conversation, or to a new conversation that shares the run's
 * workspace. The receiving Agent relays it in one turn, and that relay reply,
 * not the run's stream, is what the task's channels receive.
 */

import { application } from '@application'
import type { AgentTaskRunContext } from '@data/db/schemas/agentTaskRun'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import {
  normalizeTaskSessionReuseRevision,
  readAdmittedRunJobIds,
  readLastExecutedRunJobId,
  readLastExecutedRunStartedAt,
  readTaskGuardApproval,
  readTaskSessionReuse
} from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { isRetiredHeartbeatPrompt } from '@main/ai/agents/heartbeatConversion'
import { frameScheduledTrigger } from '@main/ai/agents/scheduledTriggerFraming'
import { evaluateTaskGuard } from '@main/ai/agents/taskGuard'
import { readTaskRunResult } from '@main/ai/agents/taskRunResult'
import { openTaskRunSession } from '@main/ai/agents/taskRunSession'
import { startAgentSessionRun, type StreamListener } from '@main/ai/streamManager'
import type { JobContext } from '@main/core/job/types'
import type { AgentSessionScheduledRun } from '@shared/ai/agentSessionDelivery'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { TaskGuard } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import {
  type AGENT_TASK_RUN_COALESCED_REASON,
  AGENT_TASK_RUN_TIMEOUT_REASON
} from '@shared/data/api/schemas/agentTaskRuns'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import { createScheduledRunReportPart } from '@shared/data/types/uiParts'

const logger = loggerService.withContext('runAgentTask')

export type AgentTaskInput = {
  agentId: string
  prompt: string
  timeoutMinutes: number
  workspace?: AgentSessionWorkspaceSource
  /** Fire-time precondition; absent on rows written before guards existed. */
  guard?: TaskGuard
  /** Reuse-config epoch captured when this job was enqueued. */
  reuseRevision: number
}

/** Why a fire did not run, recorded in the run audit. */
export type AgentTaskSkipReason =
  | 'owner-disabled'
  | 'retired-heartbeat'
  | 'guard-skipped'
  | typeof AGENT_TASK_RUN_COALESCED_REASON

export type AgentTaskOutput =
  | {
      kind: 'executed'
      /** Status text shown by older run logs: the summary, else the start of the report. */
      result: string
      /** The run's summary for the user; null without a valid result. */
      summary: string | null
      /** Set when a run produced a report whose delivery acceptance failed, so settlement still marks it undelivered. */
      reportUndelivered?: true
    }
  | {
      kind: 'skipped'
      /** Status marker shown by older run logs. */
      result: string
      reasonCode: AgentTaskSkipReason
    }

/** Combine the JobManager-provided abort signal with an optional per-task timeout. */
function makeRunSignal(
  outerSignal: AbortSignal,
  timeoutMinutes: number | undefined
): { signal: AbortSignal; dispose: () => void; timedOut: () => boolean } {
  if (!timeoutMinutes || timeoutMinutes <= 0) {
    return { signal: outerSignal, dispose: () => {}, timedOut: () => false }
  }
  // Own the timeout so `dispose()` can actually release the timer on normal
  // completion (an `AbortSignal.timeout` keeps a live timer until it fires).
  const timeoutController = new AbortController()
  const timer = setTimeout(
    () => timeoutController.abort(new Error(`Task timed out after ${timeoutMinutes} minute(s)`)),
    timeoutMinutes * 60_000
  )
  const signal = AbortSignal.any([outerSignal, timeoutController.signal])
  return { signal, dispose: () => clearTimeout(timer), timedOut: () => timeoutController.signal.aborted }
}

/**
 * Start time of the newest earlier run of this schedule that actually reached
 * the agent. Job history is disposable (hourly GC prunes terminal rows by TTL
 * and count), so the durable watermark lives in schedule metadata; the history
 * scan remains as a fallback for schedules that predate it.
 */
function findLastExecutedRunStart(scheduleId: string, currentJobId: string): number | null {
  for (const job of jobService.list({ scheduleId })) {
    if (job.id === currentJobId || !job.startedAt) continue
    // Positive execution evidence only: a completed run whose result is not a
    // skip marker actually reached the agent. `startedAt` alone is not proof —
    // a first attempt whose session creation fails before admission would
    // otherwise become the baseline and skip the unprocessed file after repair.
    if (job.status !== 'completed') continue
    const output = job.output as { kind?: string; skipped?: boolean; result?: string } | null
    if (output?.kind === 'skipped' || output?.skipped === true) continue
    // Legacy rows predate `output.skipped`: their busy/guard skips survive only
    // as a `Skipped (…)` result marker, which is likewise not execution evidence.
    if (typeof output?.result === 'string' && output.result.startsWith('Skipped (')) continue
    const startedMs = Date.parse(job.startedAt)
    if (Number.isFinite(startedMs)) return startedMs
  }
  return null
}

export async function runAgentTask(ctx: JobContext<AgentTaskInput>): Promise<AgentTaskOutput> {
  const { agentId, prompt, timeoutMinutes } = ctx.input

  // schedule-fired jobs carry `scheduleId` on the row; manual ad-hoc enqueues
  // (no schedule) degrade gracefully: skip channel notification.
  const jobSnapshot = jobService.getById(ctx.jobId)
  const scheduleId = jobSnapshot?.scheduleId ?? null
  const scheduleSnapshot = scheduleId ? jobScheduleService.getById(scheduleId) : null
  const taskName = scheduleSnapshot?.name ?? null

  const agent = agentService.getAgent(agentId)
  if (!agent) {
    throw new Error(`Agent not found: ${agentId}`)
  }

  if (agent.type === 'local' && !agent.localRuntime?.enabled) {
    return { kind: 'skipped', result: 'Skipped (disabled)', reasonCode: 'owner-disabled' }
  }
  // A heartbeat whose conversion failed keeps its marker prompt, which is no instruction.
  if (isRetiredHeartbeatPrompt(prompt)) {
    return { kind: 'skipped', result: 'Skipped (retired heartbeat)', reasonCode: 'retired-heartbeat' }
  }

  const workspace = ctx.input.workspace ?? { type: AGENT_WORKSPACE_TYPE.SYSTEM }
  const effectivePrompt = frameScheduledTrigger({
    taskName,
    instruction: prompt,
    trigger: agentTaskRunService.getById(ctx.jobId)?.trigger
  })

  if (ctx.input.guard && ctx.input.guard.type !== 'always') {
    // Shell authorization gate: a command guard reaches main-process `exec`, so
    // it runs only after the user approved that exact command string. Agent
    // paths (MCP cron) can persist the guard but can never write the approval
    // record — without this check an agent with Bash disabled could still
    // execute host commands by scheduling a guard. Fail closed: the fire skips
    // (visibly, in the run log) until approval lands.
    if (ctx.input.guard.type === 'command') {
      const approval = readTaskGuardApproval(scheduleSnapshot?.metadata)
      if (approval?.command !== ctx.input.guard.command) {
        logger.debug('Task skipped: command guard pending user approval', { agentId, scheduleId })
        // A one-time task is completed by this skip only when its scheduled time has passed: an
        // early manual fire sets lastRun without consuming the schedule, so claiming it will never
        // run again would send the user into a duplicate schedule.
        const isOneTime = scheduleSnapshot?.trigger.kind === 'once'
        const live = isOneTime && scheduleId ? jobScheduleService.getById(scheduleId) : null
        const spentOnce =
          !!live && live.trigger.kind === 'once' && live.lastRun !== null && Date.parse(live.lastRun) >= live.trigger.at
        return {
          kind: 'skipped',
          result: isOneTime
            ? spentOnce
              ? "Skipped (guard: command pending user approval). This one-time task won't run again. Create a new one-time task for a future time, then approve its exact command from the new task's menu before it fires."
              : 'Skipped (guard: command pending user approval). This one-time task is still scheduled: approve its exact command from the task menu before its scheduled time.'
            : 'Skipped (guard: command pending user approval). After approving the exact command from the scheduled task menu, run the task manually or wait for the next scheduled fire.',
          reasonCode: 'guard-skipped'
        }
      }
    }
    // Crash recovery replays the same job under `recovery: 'retry'`. Admission
    // was already persisted for that job (watermark + jobId are written when a
    // run reaches the agent), so the replay must not re-face the guard against
    // its own watermark — an unchanged file would otherwise convert recovery
    // into a completed skip and drop the unfinished work. New scheduled fires
    // (different jobId) still evaluate the guard normally.
    // Membership covers overlapping admissions: with B admitted while A was
    // unfinished, the single slot names B, but A's replay is still a replay.
    // The slot equality remains for schedules admitted before the set existed.
    const isRecoveryReplay =
      scheduleId !== null &&
      (readAdmittedRunJobIds(scheduleSnapshot?.metadata).includes(ctx.jobId) ||
        readLastExecutedRunJobId(scheduleSnapshot?.metadata) === ctx.jobId)
    if (!isRecoveryReplay) {
      const metadataBaseline = scheduleId ? readLastExecutedRunStartedAt(scheduleSnapshot?.metadata) : null
      const recoveredBaseline =
        scheduleId && metadataBaseline === null ? findLastExecutedRunStart(scheduleId, ctx.jobId) : null
      const lastRunStartedAt = metadataBaseline ?? recoveredBaseline
      const outcome = await evaluateTaskGuard(ctx.input.guard, { lastRunStartedAt, signal: ctx.signal })
      // Cancellation that lands while the lookup is pending wins over either result: a pass must not
      // reach session creation and a failure must not settle as a completed skip.
      ctx.signal.throwIfAborted()
      if (!outcome.proceed) {
        // A history-derived baseline disappears with the row when job GC
        // prunes it; persist it so the unchanged file stays skipped instead of
        // starting an agent turn after pruning.
        if (scheduleId && recoveredBaseline !== null) {
          try {
            application
              .get('AgentJobsService')
              .persistRecoveredTaskBaseline({ scheduleId, baselineMs: recoveredBaseline })
          } catch (error) {
            logger.warn('Failed to persist the recovered guard baseline', {
              scheduleId,
              error: (error as Error).message
            })
          }
        }
        logger.debug('Task skipped by guard', { agentId, scheduleId, reason: outcome.reason })
        return { kind: 'skipped', result: `Skipped (guard: ${outcome.reason})`, reasonCode: 'guard-skipped' }
      }
    }
  }

  const expectedReuseRevision = normalizeTaskSessionReuseRevision(ctx.input.reuseRevision)
  const currentReuse = readTaskSessionReuse(scheduleSnapshot?.metadata)
  // A queued job captures the reuse epoch at enqueue time. It must not attach
  // to a sticky session selected by a newer task configuration.
  const reuseIsCurrent =
    scheduleSnapshot?.type === 'agent.task' && currentReuse.enabled && currentReuse.revision === expectedReuseRevision
  const reuseBinding = reuseIsCurrent && scheduleId ? { scheduleId, reuseRevision: expectedReuseRevision } : null
  const { signal: runSignal, dispose, timedOut } = makeRunSignal(ctx.signal, timeoutMinutes)
  const startTimeMs = Date.now()
  // Snapshot the task's configured recipients before starting the run. Adapter availability affects
  // delivery, not authority: a temporarily disconnected configured channel must not hide `notify`.
  const subscribedChannels = scheduleId
    ? agentChannelService.getSubscribedChannels(scheduleId).filter((channel) => channel.agentId === agentId)
    : []
  let pausedStatus: 'cancelled' | 'interrupted' | undefined
  let removeRunAbort: (() => void) | undefined
  let session!: AgentSessionEntity
  let boundSessionId: string | null = null
  let replyParts: string[] = []
  try {
    const opened = await openTaskRunSession({
      agent,
      scheduleId,
      name: taskName ?? 'Scheduled task',
      workspace,
      reuseBinding,
      signal: runSignal
    })
    session = opened.session
    boundSessionId = opened.boundSessionId
    const context = opened.context
    // Link the session before honoring a cancellation, so retention still finds it.
    recordRunSession(ctx.jobId, session.id, context)
    runSignal.throwIfAborted()
    const trustedNotifyChannels = subscribedChannels
      .map((channel) => ({ id: channel.id, type: channel.type }))
      .sort((left, right) => left.id.localeCompare(right.id))

    let resolveExecution!: (textParts: string[]) => void
    let rejectExecution!: (err: unknown) => void
    const executionDone = new Promise<string[]>((resolve, reject) => {
      resolveExecution = resolve
      rejectExecution = reject
    })
    const topicId = buildAgentSessionTopicId(session.id)
    let completionActive = true
    const complete = (settle: () => void) => {
      if (!completionActive) return
      completionActive = false
      // `startRuntimeTurn` carries ordinary listeners into a queued successor. Remove this fire's
      // task listener synchronously, before the later runtime terminal listener can launch it.
      application.get('AiStreamManager').removeListener(topicId, `agent-task:${scheduleId ?? ctx.jobId}`)
      settle()
    }
    const sentinel: StreamListener = {
      id: `agent-task:${scheduleId ?? ctx.jobId}`,
      ownsTaskResult: true,
      onChunk() {},
      // Stream manager already snapshots and invokes every listener, including the
      // channel sinks. Re-invoking them here delivered each cron result twice.
      onDone(result) {
        complete(() =>
          resolveExecution(
            result.finalMessage?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])) ?? []
          )
        )
      },
      onPaused(result) {
        if (runSignal.aborted) {
          const reason = runSignal.reason
          complete(() =>
            rejectExecution(reason instanceof Error ? reason : new Error(String(reason ?? 'Task aborted')))
          )
          return
        }
        pausedStatus =
          result.reason === 'user-requested' || result.reason === 'remote-cancel' ? 'cancelled' : 'interrupted'
        complete(() => rejectExecution(new Error('Task interrupted')))
        if (pausedStatus === 'cancelled') {
          void application
            .get('JobManager')
            .cancel(ctx.jobId, result.reason)
            .catch((error) => {
              logger.warn('Failed to settle stopped task as cancelled', { jobId: ctx.jobId, error })
            })
        }
      },
      onError(result) {
        complete(() => rejectExecution(new Error(result.error.message ?? 'Execution failed')))
      },
      // Terminal dispatch calls this before every event. `complete()` is only reached by that
      // terminal callback, then removes the listener synchronously before a queued successor starts.
      isAlive: () => completionActive
    }

    // On JobManager cancel or per-task timeout, stop the upstream run: the execution's
    // own controller never sees `runSignal`, so abort the live stream and settle
    // `executionDone` here — otherwise the handler promise leaks until the JobManager's
    // force-finalize timeout.
    const onRunAbort = () => {
      if (!completionActive) return
      completionActive = false
      application.get('AiStreamManager').removeListener(topicId, sentinel.id)
      const reason = runSignal.reason
      application
        .get('AiStreamManager')
        .abort(topicId, reason instanceof Error ? reason.message : String(reason ?? 'task-aborted'))
      rejectExecution(reason instanceof Error ? reason : new Error(String(reason ?? 'Task aborted')))
    }

    // Write both keys even without a context: metadata merges, and a replay must not keep the last attempt's.
    await ctx.patchMetadata({
      sessionId: session.id,
      contextSource: context?.source ?? null,
      contextReason: context?.source === 'fresh' ? context.reason : null
    })
    const started = await startAgentSessionRun({
      sessionId: session.id,
      userParts: [{ type: 'text', text: effectivePrompt }],
      listeners: [sentinel],
      headless: true,
      autoApproveHeadlessTools: true,
      trustedNotifyChannels,
      requireIdle: { expectedAgentId: agentId }
    })
    if (started.mode !== 'started') {
      completionActive = false
      if (runSignal.aborted) {
        const reason = runSignal.reason
        throw reason instanceof Error ? reason : new Error(String(reason ?? 'Task aborted'))
      }
      throw new Error(`Task run session ${session.id} could not start (${started.reason})`)
    }

    // The run reached the agent: advance the durable guard watermark and record the admitted job.
    // A replay of this same job must not re-face the guard against its own watermark, and a fire
    // whose admission never landed WILL be replayed, so the write has to succeed before we treat
    // the run as underway.
    if (scheduleId) {
      const startedMs = jobSnapshot?.startedAt ? Date.parse(jobSnapshot.startedAt) : Number.NaN
      try {
        application.get('AgentJobsService').recordTaskExecutionStart({
          scheduleId,
          startedAtMs: Number.isFinite(startedMs) ? startedMs : Date.now(),
          jobId: ctx.jobId
        })
      } catch (admissionError) {
        if (!(ctx.input.guard && ctx.input.guard.type !== 'always')) {
          // An unguarded (`always`) task never faces the guard on replay, so a missed watermark
          // cannot cause a duplicate run. Keep the live run going.
          logger.warn('Failed to record the task admission; continuing an unguarded run', {
            scheduleId,
            error: admissionError instanceof Error ? admissionError.message : String(admissionError)
          })
        } else {
          // The stream is live but the bookkeeping failed and this job is about to fail: stop the
          // orphaned stream and await its durable teardown before settling, or the recovery replay
          // could overlap it. Listeners come off first; `complete()` must not settle a run whose
          // admission never landed.
          completionActive = false
          const manager = application.get('AiStreamManager')
          manager.removeListener(topicId, sentinel.id)
          try {
            await manager.abortAndDrain(topicId, 'task-admission-failed')
          } catch (drainError) {
            logger.warn('Failed to drain the task run after an admission bookkeeping failure', {
              scheduleId,
              topicId,
              error: drainError instanceof Error ? drainError.message : String(drainError)
            })
          }
          throw admissionError
        }
      }
    }

    // Do not arm topic-level cancellation before admission. While this call waits for the
    // dispatch lock, the topic may legitimately belong to a user's live turn; aborting there
    // would kill exactly the stream that `requireIdle` is meant to stand down from.
    if (runSignal.aborted) onRunAbort()
    else {
      runSignal.addEventListener('abort', onRunAbort, { once: true })
      removeRunAbort = () => runSignal.removeEventListener('abort', onRunAbort)
    }

    replyParts = await executionDone
  } catch (err) {
    const runError = err instanceof Error ? err : new Error(String(err))
    if (pausedStatus) await ctx.patchMetadata({ taskResultStatus: pausedStatus })
    else if (timedOut()) await ctx.patchMetadata({ taskFailureReason: AGENT_TASK_RUN_TIMEOUT_REASON })
    if (!runSignal.aborted && !pausedStatus && subscribedChannels.length > 0) {
      await notifyTaskError(
        { id: scheduleId, name: taskName, durationMs: Date.now() - startTimeMs },
        runError.message,
        subscribedChannels
      )
    }
    throw runError
  } finally {
    removeRunAbort?.()
    dispose()
  }

  const result = readTaskRunResult(replyParts)
  let reportUndelivered = false
  if (result.report && scheduleId) {
    reportUndelivered =
      deliverReport({
        agentId,
        runSession: session,
        boundSessionId,
        taskName: taskName ?? 'Scheduled task',
        report: result.report,
        scheduledRun: {
          taskId: scheduleId,
          ...(taskName ? { taskName } : {}),
          runId: ctx.jobId,
          firedAt: new Date(jobSnapshot?.scheduledAt ?? startTimeMs).toISOString()
        }
      }) === 'undelivered'
  }
  return {
    kind: 'executed',
    result: (result.summary ?? result.report ?? '').slice(0, 200) || 'Completed',
    summary: result.summary,
    ...(reportUndelivered ? { reportUndelivered: true as const } : {})
  }
}

/**
 * Deliver a run's report to the bound conversation, or to a new conversation in the run's
 * workspace. A failed acceptance leaves the run completed and records the report as undelivered.
 */
function deliverReport(params: {
  agentId: string
  runSession: AgentSessionEntity
  boundSessionId: string | null
  taskName: string
  report: string
  scheduledRun: AgentSessionScheduledRun
}): 'delivered' | 'undelivered' {
  const { agentId, runSession, boundSessionId, report, scheduledRun } = params
  const delivery = application.get('AgentSessionDeliveryService')
  const part = createScheduledRunReportPart({ ...scheduledRun, report: report.trim() })
  try {
    if (boundSessionId) {
      delivery.accept({
        senderAgentId: agentId,
        senderSessionId: runSession.id,
        receiverSessionId: boundSessionId,
        parts: [part],
        replyPolicy: 'none',
        scheduledRun
      })
      return 'delivered'
    }
    delivery.acceptWithNewSession({
      senderAgentId: agentId,
      senderSessionId: runSession.id,
      sessionName: `${params.taskName} · ${formatFireTime(scheduledRun.firedAt)}`,
      workspace: { type: 'shared', workspaceId: runSession.workspaceId },
      environmentId: runSession.environmentId ?? null,
      parts: [part],
      replyPolicy: 'none',
      scheduledRun
    })
    return 'delivered'
  } catch (error) {
    logger.warn('Failed to deliver the task run report', {
      taskId: scheduledRun.taskId,
      runId: scheduledRun.runId,
      boundSessionId,
      error
    })
    try {
      application
        .get('DbService')
        .withWriteTx((tx) => agentTaskRunService.recordReportOutcomeTx(tx, scheduledRun.runId, 'undelivered'))
      agentTaskRunService.notifyRunChange(scheduledRun.taskId, scheduledRun.runId, 'projection')
    } catch (auditError) {
      logger.warn('Failed to record the undelivered task run report', { runId: scheduledRun.runId, error: auditError })
    }
    return 'undelivered'
  }
}

function formatFireTime(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Best effort: the settled outcome links the session and its context again from job metadata. */
function recordRunSession(jobId: string, sessionId: string, context: AgentTaskRunContext | null): void {
  try {
    const replaced = application
      .get('DbService')
      .withWriteTx((tx) => agentTaskRunService.recordRunSessionTx(tx, jobId, sessionId, context))
    // A run replayed after a crash replaces its first session, which nothing else would find again.
    if (replaced) application.get('AgentJobsService').discardRunSession(replaced)
  } catch (error) {
    logger.warn('Failed to link the task run to its session', { jobId, sessionId, error })
  }
}

async function notifyTaskError(
  task: { id: string | null; name: string | null; durationMs: number },
  error: string,
  subscribedChannels: Array<{ id: string }>
): Promise<void> {
  const channelManager = application.get('ChannelManager')
  try {
    const durationSec = Math.round(task.durationMs / 1000)
    const label = task.name ?? task.id ?? '(unknown)'
    const text = `[Task failed] ${label}\nDuration: ${durationSec}s\nError: ${error}`

    for (const ch of subscribedChannels) {
      const adapter = channelManager.getAdapter(ch.id)
      if (!adapter) continue
      for (const chatId of adapter.notifyChatIds) {
        adapter.sendMessage(chatId, text).catch((err) => {
          logger.warn('Failed to deliver task error notification', {
            scheduleId: task.id,
            channelId: ch.id,
            chatId,
            error: err instanceof Error ? err.message : String(err)
          })
        })
      }
    }
  } catch (err) {
    logger.warn('Error while building task error notification', {
      scheduleId: task.id,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

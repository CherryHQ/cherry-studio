/**
 * Business logic for `agent.task` jobs — owned by `agentTaskJobHandler`.
 *
 * Every fire runs in a new background session owned by its task, so a run's
 * process never enters a conversation; `taskRunSession` decides where that
 * session starts. A heartbeat or a new-session task starts from empty context.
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
  HEARTBEAT_PROMPT_SENTINEL,
  normalizeTaskSessionReuseRevision,
  readTaskSessionReuse
} from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { agentDataDirectoryPath, assertAgentStorageDirectory } from '@main/ai/agents/agentDataDirectory'
import { readHeartbeat } from '@main/ai/agents/heartbeat'
import { pauseHeartbeatSchedule } from '@main/ai/agents/heartbeatSchedule'
import { frameScheduledTrigger } from '@main/ai/agents/scheduledTriggerFraming'
import { readTaskRunResult } from '@main/ai/agents/taskRunResult'
import { openTaskRunSession } from '@main/ai/agents/taskRunSession'
import { startAgentSessionRun, type StreamListener } from '@main/ai/streamManager'
import type { JobContext } from '@main/core/job/types'
import { isHeartbeatEnabled } from '@shared/ai/agentHeartbeat'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import type { AgentSessionScheduledRun } from '@shared/ai/agentSessionDelivery'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AGENT_TASK_RUN_COALESCED_REASON } from '@shared/data/api/schemas/agentTaskRuns'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import { createScheduledRunReportPart } from '@shared/data/types/uiParts'

const logger = loggerService.withContext('runAgentTask')

export type AgentTaskInput = {
  agentId: string
  prompt: string
  timeoutMinutes: number
  workspace?: AgentSessionWorkspaceSource
  /** Reuse-config epoch captured when this job was enqueued. */
  reuseRevision: number
}

/** Why a fire did not run, recorded in the run audit. */
export type AgentTaskSkipReason =
  | 'owner-disabled'
  | 'heartbeat-disabled'
  | 'runtime-capability'
  | 'untrusted-data-path'
  | 'heartbeat-missing'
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

  const config = agent.configuration ?? {}
  if (agent.type === 'local' && !agent.localRuntime?.enabled) {
    return { kind: 'skipped', result: 'Skipped (disabled)', reasonCode: 'owner-disabled' }
  }

  // Identity is the reserved prompt, not the schedule name — see HEARTBEAT_PROMPT_SENTINEL.
  const isHeartbeat = prompt === HEARTBEAT_PROMPT_SENTINEL
  const workspace: AgentSessionWorkspaceSource = isHeartbeat
    ? { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    : (ctx.input.workspace ?? { type: AGENT_WORKSPACE_TYPE.SYSTEM })

  let effectivePrompt = prompt

  if (isHeartbeat) {
    if (!isHeartbeatEnabled(config)) {
      logger.debug('Heartbeat skipped (disabled)', { agentId, scheduleId })
      return { kind: 'skipped', result: 'Skipped (disabled)', reasonCode: 'heartbeat-disabled' }
    }
    // Runtime changes may bypass heartbeat configuration events; recheck capabilities at execution.
    const capabilities = Object.hasOwn(AGENT_RUNTIME_CAPABILITIES, agent.type)
      ? AGENT_RUNTIME_CAPABILITIES[agent.type]
      : undefined
    if (capabilities?.heartbeat !== true) {
      logger.debug('Heartbeat skipped (runtime lacks the capability)', { agentId, scheduleId, type: agent.type })
      return { kind: 'skipped', result: 'Skipped (capability)', reasonCode: 'runtime-capability' }
    }
    const agentsDataRoot = application.getPath('feature.agents.data')
    const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
    // Revalidate at execution because directories may be replaced after provisioning.
    try {
      await assertAgentStorageDirectory(agentsDataRoot, agentDataPath)
    } catch (error) {
      logger.warn('Heartbeat agent data directory failed the storage check; skipping tick', {
        agentId,
        scheduleId,
        agentDataPath,
        error
      })
      const liveTemplate = scheduleSnapshot?.jobInputTemplate as { agentId?: unknown; prompt?: unknown } | null
      if (
        scheduleId &&
        scheduleSnapshot?.type === 'agent.task' &&
        liveTemplate?.agentId === agentId &&
        liveTemplate?.prompt === HEARTBEAT_PROMPT_SENTINEL
      ) {
        pauseHeartbeatSchedule(
          agentId,
          scheduleId,
          'Failed to pause heartbeat schedule on an untrusted agent data path'
        )
        void application
          .get('AgentJobsService')
          .syncHeartbeat(agentId)
          .catch((error) => {
            logger.warn('Post-pause heartbeat sync failed', { agentId, scheduleId, error })
          })
      }
      return { kind: 'skipped', result: 'Skipped (untrusted agent data path)', reasonCode: 'untrusted-data-path' }
    }
    const content = await readHeartbeat(agentDataPath)
    if (!content) {
      logger.debug('Heartbeat skipped (no heartbeat.md)', { agentId, scheduleId })
      return { kind: 'skipped', result: 'Skipped (no file)', reasonCode: 'heartbeat-missing' }
    }
    effectivePrompt = frameScheduledTrigger({ kind: 'heartbeat', instruction: content })
  } else {
    effectivePrompt = frameScheduledTrigger({ kind: 'task', taskName, instruction: prompt })
  }

  const expectedReuseRevision = normalizeTaskSessionReuseRevision(ctx.input.reuseRevision)
  const currentReuse = readTaskSessionReuse(scheduleSnapshot?.metadata)
  // A queued job captures the reuse epoch at enqueue time. It must not attach
  // to a sticky session selected by a newer task configuration.
  const reuseIsCurrent =
    !isHeartbeat &&
    scheduleSnapshot?.type === 'agent.task' &&
    currentReuse.enabled &&
    currentReuse.revision === expectedReuseRevision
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
    else if (timedOut()) await ctx.patchMetadata({ taskFailureReason: 'timeout' })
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
  if (result.report && scheduleId && !isHeartbeat) {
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

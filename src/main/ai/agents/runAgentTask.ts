/**
 * Business logic for `agent.task` jobs — owned by `agentTaskJobHandler`.
 *
 * By default each fire creates a fresh agent session: scheduled tasks are
 * discrete background invocations (heartbeat, periodic summary, polling), not
 * conversations, so carrying context across fires would only stuff the model's
 * window with stale state. Persistent agent memory belongs in workspace files
 * (`heartbeat.md`, agent memory) instead of session history.
 *
 * A task may opt into `reuseSession`, which binds one sticky session through a
 * constrained session→schedule relation and continues it on every
 * fire. Terminal context overflow on a reused session releases its binding so
 * the next fire can start fresh without replaying the failed job.
 *
 * Because a sticky session is reachable by the user (the run log links to it),
 * a reusing fire stands down when that session already has a turn in flight.
 * Admission is enforced under the stream manager's per-topic dispatch lock.
 *
 * Either way the session used by a fire is recorded in `job.metadata.sessionId`
 * before the run starts, so the run log keeps the link when the fire fails,
 * times out, or is cancelled; the reuse pointer is read from the constrained
 * relation, never from there (job rows are GC'd).
 */

import { application } from '@application'
import type { AgentSessionType } from '@data/db/schemas/agentSession'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  HEARTBEAT_PROMPT_SENTINEL,
  normalizeTaskSessionReuseRevision,
  readTaskDependency,
  readTaskSessionReuse,
  type TaskSessionReuse
} from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { loggerService } from '@logger'
import { agentDataDirectoryPath, assertAgentStorageDirectory } from '@main/ai/agents/agentDataDirectory'
import { readHeartbeat } from '@main/ai/agents/heartbeat'
import { pauseHeartbeatSchedule } from '@main/ai/agents/heartbeatSchedule'
import { frameScheduledTrigger } from '@main/ai/agents/scheduledTriggerFraming'
import { LocalAgentSessionRestoreError } from '@main/ai/runtime/LocalAgentSessionRestoreError'
import { ChannelAdapterListener, startAgentSessionRun, type StreamListener } from '@main/ai/streamManager'
import type { JobContext } from '@main/core/job/types'
import { isHeartbeatEnabled } from '@shared/ai/agentHeartbeat'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'

const logger = loggerService.withContext('runAgentTask')

export type AgentTaskInput = {
  agentId: string
  prompt: string
  timeoutMinutes: number
  workspace?: AgentSessionWorkspaceSource
  /** Reuse-config epoch captured when this job was enqueued. */
  reuseRevision: number
}

export type AgentTaskOutput = {
  kind: 'executed' | 'skipped'
  /** First 200 chars of the assistant reply, or a status marker for skipped runs. */
  result: string
}

/** Combine the JobManager-provided abort signal with an optional per-task timeout. */
function makeRunSignal(
  outerSignal: AbortSignal,
  timeoutMinutes: number | undefined
): { signal: AbortSignal; dispose: () => void } {
  if (!timeoutMinutes || timeoutMinutes <= 0) {
    return { signal: outerSignal, dispose: () => {} }
  }
  // Own the timeout so `dispose()` can actually release the timer on normal
  // completion (an `AbortSignal.timeout` keeps a live timer until it fires).
  const timeoutController = new AbortController()
  const timer = setTimeout(
    () => timeoutController.abort(new Error(`Task timed out after ${timeoutMinutes} minute(s)`)),
    timeoutMinutes * 60_000
  )
  const signal = AbortSignal.any([outerSignal, timeoutController.signal])
  return { signal, dispose: () => clearTimeout(timer) }
}

/**
 * Load the sticky session for a reusing task, or `null` when it can no longer
 * be used — deleted, or (defensively) re-owned by a different agent. Callers
 * treat `null` as "rebind a fresh one" rather than an error: a user deleting
 * the session must not break the schedule.
 */
function loadReusableSession(taskScheduleId: string, agentId: string) {
  const session = agentSessionService.getByTaskScheduleId(taskScheduleId)
  if (!session) return null
  if (session.agentId !== agentId) {
    logger.warn('Reuse session belongs to another agent — rebinding', { taskScheduleId, agentId })
    return null
  }
  return session
}

/**
 * Resolve the session this fire runs in. A reused session keeps its own
 * workspace, so the task's workspace source only applies when creating one.
 *
 * Admission is checked atomically under `startAgentSessionRun`'s topic lock, after this
 * read-side resolution step, so an interactive turn cannot slip through between check and start.
 */
function resolveTaskSession(params: {
  sessionType: AgentSessionType
  scheduleId: string | null
  reuse: TaskSessionReuse
  reuseBinding: { scheduleId: string; reuseRevision: number } | null
  agentId: string
  name: string
  workspace: AgentSessionWorkspaceSource
}) {
  const { reuse, reuseBinding, agentId, name, workspace, sessionType } = params

  if (reuse.enabled && reuseBinding) {
    const existing = loadReusableSession(reuseBinding.scheduleId, agentId)
    if (existing) {
      return { session: existing, reused: true }
    }
    logger.info('Reuse session unavailable — creating a new one', {
      scheduleId: reuseBinding?.scheduleId
    })
  }

  const session = agentSessionService.create({ agentId, name, workspace }, sessionType, params.scheduleId)
  if (reuse.enabled && reuseBinding) {
    application.get('AgentJobsService').bindTaskSessionReuse({
      ...reuseBinding,
      sessionId: session.id,
      agentId,
      workspace
    })
  }
  return { session, reused: false }
}

/**
 * Skip markers a pre-upgrade runner could persist, from when a skip was just
 * text in `result` with no structured field. Successful runs stored raw
 * assistant prose there, so historical classification must match these exact
 * strings rather than any "Skipped (" prefix. Enumerated from every shipped
 * version of this file.
 */
const LEGACY_SKIP_MARKERS = new Set([
  'Skipped (assistant role)',
  'Skipped (capability)',
  'Skipped (disabled)',
  'Skipped (no file)',
  'Skipped (session busy)',
  'Skipped (untrusted agent data path)',
  'Skipped (untrusted workspace path)',
  'Skipped (workspace deleted)'
])

/**
 * Execution evidence for an ambiguous legacy dependency row. A pre-upgrade
 * skip was only ever text written to the job's `output` - the runner returned
 * before (or at) session admission, so no transcript message exists. A genuine
 * run persists its assistant reply in the session the job links via
 * `metadata.sessionId` (or legacy `output.sessionId`), inside its [startedAt, finishedAt] window. A matching
 * assistant message therefore proves the stored text is real prose, not a
 * skip marker. Any missing link, window, or transcript means "no evidence",
 * never "proven skip".
 */
function hasLegacyTranscriptEvidence(last: JobSnapshot, result: string): boolean {
  const output = last.output as { sessionId?: unknown } | null
  const sessionId = last.metadata?.sessionId ?? output?.sessionId
  if (typeof sessionId !== 'string' || !last.startedAt || !last.finishedAt) return false
  const fromMs = Date.parse(last.startedAt)
  const toMs = Date.parse(last.finishedAt)
  if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return false
  try {
    return agentSessionMessageService.hasAssistantMessageWithTextInWindow(sessionId, result, fromMs, toMs)
  } catch (error) {
    logger.warn('Legacy dependency transcript lookup failed; treating the row as unproven', {
      jobId: last.id,
      sessionId,
      error
    })
    return false
  }
}

/** Returns why the dependency blocks this fire, or `null` when its latest run succeeded in the window. */
function dependencyBlockReason(metadata: Record<string, unknown> | undefined): string | null {
  const dependency = readTaskDependency(metadata)
  if (!dependency) return null
  if (!jobScheduleService.getById(dependency.taskId)) return 'dependency missing'
  const last = jobService.listRecentTerminalByScheduleId(dependency.taskId, 1)[0]
  if (!last) return 'dependency not run'
  const output = last.output as { result?: unknown; skipped?: unknown; kind?: unknown } | null
  // The structured marker wins. Runs persisted before it existed stored raw
  // assistant prose in `result`, so a prefix test collides with a genuine
  // reply that happens to begin with "Skipped (". Every skip the pre-upgrade
  // runner could persist is one of the exact LEGACY_SKIP_MARKERS strings, so
  // exact matching keeps old skipped runs blocking dependents without
  // misclassifying prose.
  let skipped = output?.kind === 'skipped' || (output?.kind !== 'executed' && output?.skipped === true)
  if (
    !skipped &&
    output?.skipped === undefined &&
    output?.kind === undefined &&
    typeof output?.result === 'string' &&
    LEGACY_SKIP_MARKERS.has(output.result)
  ) {
    // An exact legacy marker match is still ambiguous: a successful
    // pre-upgrade reply could equal a marker verbatim (e.g. a task reporting
    // another scheduler's status), and suppressing it would cascade skips
    // down the chain. Resolve the ambiguity with transcript evidence
    // independent of the prose; without evidence keep blocking, because
    // "skip unless the dependency succeeded" is not satisfied by an unproven
    // row, and the chain heals on the dependency's next run.
    skipped = !hasLegacyTranscriptEvidence(last, output.result)
  }
  if (last.status !== 'completed' || skipped) {
    return 'dependency failed'
  }
  const finishedAt = last.finishedAt ? Date.parse(last.finishedAt) : NaN
  if (dependency.withinMinutes !== undefined && !(Date.now() - finishedAt <= dependency.withinMinutes * 60_000)) {
    return 'dependency stale'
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

  const blockReason = dependencyBlockReason(scheduleSnapshot?.metadata)
  if (blockReason) {
    logger.info('Task skipped', { scheduleId, reason: blockReason })
    return { kind: 'skipped', result: `Skipped (${blockReason})` }
  }

  const agent = agentService.getAgent(agentId)
  if (!agent) {
    throw new Error(`Agent not found: ${agentId}`)
  }

  const config = agent.configuration ?? {}
  if (agent.type === 'local' && !agent.localRuntime?.enabled) {
    return { kind: 'skipped', result: 'Skipped (disabled)' }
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
      return { kind: 'skipped', result: 'Skipped (disabled)' }
    }
    // Runtime changes may bypass heartbeat configuration events; recheck capabilities at execution.
    const capabilities = Object.hasOwn(AGENT_RUNTIME_CAPABILITIES, agent.type)
      ? AGENT_RUNTIME_CAPABILITIES[agent.type]
      : undefined
    if (capabilities?.heartbeat !== true) {
      logger.debug('Heartbeat skipped (runtime lacks the capability)', { agentId, scheduleId, type: agent.type })
      return { kind: 'skipped', result: 'Skipped (capability)' }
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
      return { kind: 'skipped', result: 'Skipped (untrusted agent data path)' }
    }
    const content = await readHeartbeat(agentDataPath)
    if (!content) {
      logger.debug('Heartbeat skipped (no heartbeat.md)', { agentId, scheduleId })
      return { kind: 'skipped', result: 'Skipped (no file)' }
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
  const sessionType = isHeartbeat ? 'background' : 'conversation'
  const resolved = resolveTaskSession({
    sessionType,
    scheduleId,
    reuse: reuseIsCurrent ? currentReuse : { enabled: false, revision: expectedReuseRevision },
    reuseBinding,
    agentId,
    name: taskName ?? 'Scheduled task',
    workspace
  })
  let session = resolved.session
  // Snapshot the task's configured recipients before starting the run. Adapter availability affects
  // delivery, not authority: a temporarily disconnected configured channel must not hide `notify`.
  const subscribedChannels = scheduleId
    ? agentChannelService.getSubscribedChannels(scheduleId).filter((channel) => channel.agentId === agentId)
    : []
  const trustedNotifyChannels = subscribedChannels
    .map((channel) => ({ id: channel.id, type: channel.type }))
    .sort((left, right) => left.id.localeCompare(right.id))
  const channelManager = application.get('ChannelManager')
  const channelListeners: StreamListener[] = subscribedChannels.flatMap((channel) => {
    const adapter = channelManager.getAdapter(channel.id)
    if (!adapter) return []
    // Suppress the listener's generic `Error: …` — `notifyTaskError` below sends a richer
    // `[Task failed]` summary to the same chats, so leaving it on would double-notify.
    return adapter.notifyChatIds.map((chatId) => new ChannelAdapterListener(adapter, chatId, true))
  })

  const { signal: runSignal, dispose } = makeRunSignal(ctx.signal, timeoutMinutes)
  const startTimeMs = Date.now()

  let resolveExecution!: (text: string) => void
  let rejectExecution!: (err: unknown) => void
  const executionDone = new Promise<string>((resolve, reject) => {
    resolveExecution = resolve
    rejectExecution = reject
  })
  let topicId = buildAgentSessionTopicId(session.id)
  let pausedStatus: 'cancelled' | 'interrupted' | undefined
  let completionActive = true
  const complete = (settle: () => void) => {
    if (!completionActive) return
    completionActive = false
    // `startRuntimeTurn` carries ordinary listeners into a queued successor. Remove this fire's
    // task/channel listeners synchronously, before the later runtime terminal listener can launch it.
    for (const listener of channelListeners) application.get('AiStreamManager').removeListener(topicId, listener.id)
    application.get('AiStreamManager').removeListener(topicId, `agent-task:${scheduleId ?? ctx.jobId}`)
    settle()
  }
  let cannotReuseSession = false
  const sentinel: StreamListener = {
    id: `agent-task:${scheduleId ?? ctx.jobId}`,
    ownsTaskResult: true,
    onChunk() {},
    // Stream manager already snapshots and invokes every listener, including the
    // channel sinks. Re-invoking them here delivered each cron result twice.
    onDone(result) {
      complete(() =>
        resolveExecution(
          (
            result.finalMessage?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') ?? ''
          ).trim()
        )
      )
    },
    onPaused(result) {
      if (runSignal.aborted) {
        const reason = runSignal.reason
        complete(() => rejectExecution(reason instanceof Error ? reason : new Error(String(reason ?? 'Task aborted'))))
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
      complete(() => {
        const message = result.error.message ?? 'Execution failed'
        const failure = result.failure ?? toExecutionFailure(result.error, result.modelId)
        cannotReuseSession =
          failure.failure.reasonCode === 'context_length' ||
          result.error.name === LocalAgentSessionRestoreError.errorName
        rejectExecution(new Error(message))
      })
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
    for (const listener of channelListeners) application.get('AiStreamManager').removeListener(topicId, listener.id)
    application.get('AiStreamManager').removeListener(topicId, sentinel.id)
    const reason = runSignal.reason
    application
      .get('AiStreamManager')
      .abort(topicId, reason instanceof Error ? reason.message : String(reason ?? 'task-aborted'))
    rejectExecution(reason instanceof Error ? reason : new Error(String(reason ?? 'Task aborted')))
  }
  let runError: Error | null = null
  let resultText = ''
  try {
    let rebound = false
    while (true) {
      await ctx.patchMetadata({ sessionId: session.id })
      const started = await startAgentSessionRun({
        sessionId: session.id,
        userParts: [{ type: 'text', text: effectivePrompt }],
        listeners: [sentinel, ...channelListeners],
        headless: true,
        autoApproveHeadlessTools: true,
        trustedNotifyChannels,
        requireIdle: { expectedAgentId: agentId }
      })
      if (started.mode === 'started') break
      if (runSignal.aborted) {
        completionActive = false
        const reason = runSignal.reason
        throw reason instanceof Error ? reason : new Error(String(reason ?? 'Task aborted'))
      }
      if (started.reason === 'busy') {
        completionActive = false
        return { kind: 'skipped', result: 'Skipped (session busy)' }
      }
      if (rebound) throw new Error(`Agent session ${session.id} became invalid while starting task`)
      rebound = true
      session = agentSessionService.create(
        { agentId, name: taskName ?? 'Scheduled task', workspace },
        sessionType,
        scheduleId
      )
      topicId = buildAgentSessionTopicId(session.id)
      if (reuseBinding) {
        application.get('AgentJobsService').bindTaskSessionReuse({
          ...reuseBinding,
          sessionId: session.id,
          agentId,
          workspace
        })
      }
    }

    // Do not arm topic-level cancellation before admission. While this call waits for the
    // dispatch lock, the topic may legitimately belong to a user's live turn; aborting there
    // would kill exactly the stream that `requireIdle` is meant to stand down from.
    if (runSignal.aborted) onRunAbort()
    else runSignal.addEventListener('abort', onRunAbort, { once: true })

    resultText = await executionDone
  } catch (err) {
    runError = err instanceof Error ? err : new Error(String(err))
    if (
      (cannotReuseSession || err instanceof LocalAgentSessionRestoreError) &&
      reuseBinding &&
      !runSignal.aborted &&
      resolved.reused &&
      resolved.session.id === session.id
    ) {
      application.get('AgentJobsService').releaseTaskSessionReuse(reuseBinding, session.id)
    }
    if (pausedStatus) await ctx.patchMetadata({ taskResultStatus: pausedStatus })
    if (!runSignal.aborted && !pausedStatus && subscribedChannels.length > 0) {
      await notifyTaskError(
        { id: scheduleId, name: taskName, durationMs: Date.now() - startTimeMs },
        runError.message,
        subscribedChannels
      )
    }
    throw runError
  } finally {
    runSignal.removeEventListener('abort', onRunAbort)
    dispose()
  }

  return { kind: 'executed', result: resultText.slice(0, 200) || 'Completed' }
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

import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import { agentSessionService } from '@data/services/AgentSessionService'
import { type AgentTaskRunRecord, agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentTaskService as taskService } from '@data/services/AgentTaskService'
import { loggerService } from '@logger'
import { resolveAgentGuardPath } from '@main/ai/agents/taskGuard'
import { schedulesMcp } from '@main/services/plugins/builtin/schedules/plugin'
import { TaskGuardSchema, type ScheduledTaskEntity } from '@shared/data/api/schemas/agents'
import { AgentTaskRunStatusSchema } from '@shared/data/api/schemas/agentTaskRuns'
import { JOB_ERROR_CODES, type TimeTrigger } from '@shared/data/api/schemas/jobs'

import type { AutonomyToolsContext } from './cherryAutonomyTools'

const logger = loggerService.withContext('McpServer:Schedules')

type ScheduleContext = Pick<
  AutonomyToolsContext,
  'agentId' | 'sessionId' | 'contextId' | 'workspaceSource' | 'workspacePath' | 'trustedNotifyChannels'
> & {
  channelAccess: (channelId: string) => 'allowed' | 'not-owned' | 'not-granted'
}

const DURATION_UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const
const MIN_INTERVAL_MS = 60_000

function parseDurationToMs(duration: string): number {
  if (!/^\s*(?:\d+(?:\.\d+)?\s*[smhd]\s*)+$/i.test(duration)) {
    throw new Error(`Invalid duration: "${duration}". Use formats like '30m', '2h', '1d', '1h30m'.`)
  }

  let totalMs = 0
  for (const [, amount, unit] of duration.matchAll(/(\d+(?:\.\d+)?)\s*([smhd])/gi)) {
    totalMs += Number(amount) * DURATION_UNIT_MS[unit.toLowerCase() as keyof typeof DURATION_UNIT_MS]
  }
  totalMs = Math.round(totalMs)

  if (totalMs < MIN_INTERVAL_MS) throw new Error(`Invalid duration: "${duration}". The minimum interval is 1 minute.`)
  return totalMs
}

const CRON_DESCRIPTION =
  "Manage scheduled jobs for this Agent. Add, update, list, remove, pause, resume, or use runs to read history. Prefer updating over recreating. Pause for temporary stops. One-time jobs use an RFC3339 'at'."

const CronInputSchema = z.strictObject({
  action: z.enum(['add', 'update', 'list', 'remove', 'pause', 'resume', 'runs']).describe('The action to perform'),
  name: z
    .string()
    .min(1)
    .optional()
    .describe('Name of the job (required for add). Names are unique across all Agents, including disabled jobs.'),
  message: z.string().min(1).optional().describe('The prompt/instruction to execute on schedule (required for add)'),
  cron: z
    .string()
    .min(1)
    .optional()
    .describe("Cron expression, e.g. '0 9 * * 1-5' for weekdays at 9am (use cron OR every, not both)"),
  every: z
    .string()
    .min(1)
    .optional()
    .describe("Duration of at least 1 minute, e.g. '30m', '2h', '1d', '1h30m' (use every OR cron, not both)"),
  at: z
    .string()
    .min(1)
    .optional()
    .describe(
      "RFC3339 timestamp for a one-time job, e.g. '2024-01-15T14:30:00+08:00' (use at OR cron OR every, not combined)"
    ),
  channel_ids: z
    .array(z.string())
    .optional()
    .describe(
      'Channel IDs to send task results to. On add, omit to use this turn’s configured notification recipients; on update, omit to keep existing recipients; use an empty array [] to skip channel delivery. Explicit IDs must be configured recipients, except a source-channel session may select another live channel owned by this Agent.'
    ),
  // Gemini rejects nullable numeric unions. Keep accepting null from older callers as no timeout.
  timeout_minutes: z.preprocess(
    (value) => (value === null ? 0 : value),
    z
      .number()
      .min(0)
      .optional()
      .describe(
        'Timeout in minutes before the task is aborted. Default is 2 on add; omit on update to keep the current timeout. Use 0 for no timeout.'
      )
  ),
  reuse_session: z
    .boolean()
    .optional()
    .describe(
      'Whether results come to this conversation. Default is true on add: this conversation becomes the bound conversation, each run works in the background from its context, and its result arrives here. A run whose runtime cannot fork that conversation starts from empty context. Set false only when the user wants each result in a new conversation; each run then starts from empty context. On update, true makes this conversation the bound conversation; omit to keep the current setting.'
    ),
  session_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Bind another of your conversations instead of this one, on add or update: a sessionId that session_list returns with your agentId. Implies reuse_session true.'
    ),
  guard: TaskGuardSchema.optional().describe(
    'Precondition checked at each fire; when it fails the run is skipped with no agent turn. {"type":"always"} (default), {"type":"file_changed","path":"..."} (path inside the session workspace) runs only if the file exists and changed since the last run, {"type":"command","command":"..."} runs only if the command exits 0. Omit on update to keep the current guard.'
  ),
  id: z.string().min(1).optional().describe('Job ID (required for update, remove, pause, resume and runs)'),
  status: z
    .array(AgentTaskRunStatusSchema)
    .optional()
    .describe('For runs: only return runs in these states, e.g. ["failed", "missed"]. Omit for every run.'),
  cursor: z.string().optional().describe('For runs: the next_cursor of the previous page.')
})
type CronInput = z.output<typeof CronInputSchema>

const RUNS_PAGE_SIZE = 20

/** The calling conversation, when a task created from it can report back to it (#21190). */
function bindableCallerSessionId(ctx: ScheduleContext): string | undefined {
  const facts = agentSessionService.getTaskBindingFactsTx(application.get('DbService').getDb(), ctx.sessionId)
  return facts?.type === 'conversation' && facts.agentId === ctx.agentId ? ctx.sessionId : undefined
}

/** Where the results of a task not bound to the calling conversation go, for the Agent to pass on. */
function unboundNote(task: ScheduledTaskEntity): string {
  const destination = task.reuseSessionId
    ? 'Its results keep arriving in the conversation it is already bound to, not here.'
    : 'Its next run opens a new conversation, and its results arrive there, not here.'
  return `\n\nNote: this task is not bound here because it was not set up from a conversation it can report to. ${destination} Tell the user where to find them.`
}

function saveJob(ctx: ScheduleContext, args: CronInput, action: 'add' | 'update'): CallToolResult {
  const {
    name,
    message,
    cron: cronExpr,
    every,
    at,
    timeout_minutes: timeoutMinutes,
    reuse_session: reuseSessionArg,
    session_id: targetSessionId,
    guard,
    id
  } = args
  if (targetSessionId && reuseSessionArg === false) throw new Error("'session_id' needs reuse_session true")
  // A task set up in a conversation reports back to it, or to the one named, unless the Agent opts out.
  const reuseSession = targetSessionId ? true : action === 'add' ? (reuseSessionArg ?? true) : reuseSessionArg
  if (action === 'update' && !id) throw new Error("'id' is required for update")
  if (action === 'add' && !name) throw new Error("'name' is required for add")
  if (action === 'add' && !message) throw new Error("'message' is required for add")

  // Determine trigger shape (cron expression / interval ms / one-shot timestamp)
  const scheduleCount = [cronExpr, every, at].filter(Boolean).length
  if (action === 'add' && scheduleCount === 0) throw new Error("One of 'cron', 'every', or 'at' is required")
  if (scheduleCount > 1) throw new Error("Use only one of 'cron', 'every', or 'at'")

  let trigger: TimeTrigger | undefined

  if (cronExpr) {
    trigger = { kind: 'cron', expr: cronExpr }
  } else if (every) {
    trigger = { kind: 'interval', ms: parseDurationToMs(every) }
  } else if (at) {
    const date = new Date(at)
    if (isNaN(date.getTime())) throw new Error(`Invalid timestamp: "${at}"`)
    trigger = { kind: 'once', at: date.getTime() }
  }

  let channelIds = args.channel_ids
  if (channelIds === undefined && action === 'add' && ctx.trustedNotifyChannels.length > 0) {
    channelIds = ctx.trustedNotifyChannels.map((channel) => channel.id)
  }

  // Task targets have the same live ownership and turn authority requirements as immediate notifications.
  for (const channelId of channelIds ?? []) {
    const access = ctx.channelAccess(channelId)
    if (access === 'not-owned') throw new Error(`Channel "${channelId}" not found`)
    if (access === 'not-granted') {
      throw new Error(`Channel "${channelId}" is not a configured notification recipient for this turn`)
    }
  }

  // An agent-proposed file guard is later stat'ed with app privileges, so it needs file authority
  // (inside the session workspace) before it can be saved, mirroring `notify`'s file_path rule.
  const safeGuard =
    guard?.type === 'file_changed'
      ? // The root rides with the guard so fire time can re-confine it (symlinks resolve then, not only now).
        { ...guard, path: resolveAgentGuardPath(ctx.workspacePath, guard.path), workspaceRoot: ctx.workspacePath }
      : guard

  const service = application.get('AgentJobsService')
  // Asking for results binds the named conversation, else this one; the service rejects another Agent's
  // conversation and a background session.
  const reuseSessionId = targetSessionId ?? (reuseSession === true ? bindableCallerSessionId(ctx) : undefined)
  const patch = {
    name,
    prompt: message,
    trigger,
    timeoutMinutes,
    channelIds,
    guard: safeGuard,
    ...(reuseSession !== undefined ? { reuseSession } : {}),
    ...(reuseSessionId ? { reuseSessionId } : {})
  }
  const task =
    action === 'add'
      ? service.createTask(ctx.agentId, {
          ...patch,
          name: name!,
          prompt: message!,
          trigger: trigger!,
          workspace: ctx.workspaceSource,
          channelIds: channelIds?.length ? channelIds : undefined
        })
      : service.updateTask(ctx.agentId, id!, patch)
  if (!task) throw new Error(`Job "${id}" not found`)

  const outcome = action === 'add' ? 'created' : 'updated'
  logger.info(`Cron job ${outcome} via tool`, { agentId: ctx.agentId, taskId: task.id })
  // When this session cannot be bound, say plainly where the task reports.
  // The note follows a blank line so the chat card still parses the task JSON.
  const bindingNote = !targetSessionId && reuseSession && task.reuseSessionId !== ctx.sessionId ? unboundNote(task) : ''
  // A command guard reaches main-process `exec`, so it stays inert until the user approves that exact
  // command in Settings. This tool can persist the guard but can never approve it, and a silent
  // "created" would read as a working schedule while every fire skips.
  const guardNote =
    task.guard.type === 'command'
      ? task.guardApproval === null
        ? `\n\nNote: the command guard is pending user approval. Every fire skips until the user approves this exact command in Settings > Scheduled Tasks: ${JSON.stringify(task.guard.command)}. Changing the command later needs approval again.`
        : '\n\nThe command guard is approved by the user and active.'
      : ''
  return {
    content: [{ type: 'text', text: `Job ${outcome}:\n${JSON.stringify(task, null, 2)}${bindingNote}${guardNote}` }]
  }
}

function listJobs(ctx: ScheduleContext): CallToolResult {
  const { tasks } = taskService.listTasks(ctx.agentId, { limit: 100 })

  if (tasks.length === 0) {
    return { content: [{ type: 'text', text: 'No scheduled jobs.' }] }
  }

  const pauseReasons = taskService.getPauseReasons(tasks.map((task) => task.id))
  const jobs = tasks.map((task) => {
    const pauseReason = pauseReasons.get(task.id)
    return pauseReason ? { ...task, pauseReason } : task
  })
  return {
    content: [{ type: 'text', text: JSON.stringify(jobs, null, 2) }]
  }
}

function listRuns(ctx: ScheduleContext, args: CronInput): CallToolResult {
  if (!args.id) throw new Error("'id' is required for runs")
  if (!taskService.getTask(ctx.agentId, args.id)) throw new Error(`Job "${args.id}" not found`)
  const { runs, nextCursor } = agentTaskRunService.listAgentRuns(ctx.agentId, args.id, {
    statuses: args.status,
    cursor: args.cursor,
    limit: RUNS_PAGE_SIZE
  })
  return {
    content: [{ type: 'text', text: JSON.stringify({ runs: runs.map(toRunView), next_cursor: nextCursor }, null, 2) }]
  }
}

/** A run as the Agent reads it: times in ISO, the session ids it can pass to session_read. */
function toRunView(run: AgentTaskRunRecord) {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())
  return {
    id: run.id,
    status: run.status,
    trigger: run.trigger,
    scheduledAt: iso(run.scheduledAt),
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
    reasonCode: run.reasonCode,
    reason: run.reason,
    ...(run.status === 'missed' ? { missedCount: run.missedCount, lastFireAt: iso(run.lastFireAt) } : {}),
    summary: run.summary,
    contextSource: run.contextSource,
    contextReason: run.contextReason,
    report: run.report,
    runSessionId: run.runSessionId,
    reportSessionId: run.reportSessionId,
    reportMessageId: run.reportMessageId,
    ...(run.cancelRequested ? { cancelRequested: true } : {})
  }
}

async function removeJob(ctx: ScheduleContext, id: string | undefined): Promise<CallToolResult> {
  if (!id) throw new Error("'id' is required for remove")

  const deleted = await application.get('AgentJobsService').deleteTask(ctx.agentId, id)
  if (!deleted) throw new Error(`Job "${id}" not found`)

  logger.info('Cron job removed via tool', { agentId: ctx.agentId, taskId: id })
  return {
    content: [{ type: 'text', text: `Job "${id}" removed.` }]
  }
}

async function pauseJob(ctx: ScheduleContext, id: string | undefined): Promise<CallToolResult> {
  if (!id) throw new Error("'id' is required for pause")

  const task = await application.get('AgentJobsService').pauseTask(ctx.agentId, id)
  if (!task) throw new Error(`Job "${id}" not found`)

  logger.info('Cron job paused via tool', { agentId: ctx.agentId, taskId: id })
  return { content: [{ type: 'text', text: `Job paused:\n${JSON.stringify(task, null, 2)}` }] }
}

function resumeJob(ctx: ScheduleContext, id: string | undefined): CallToolResult {
  if (!id) throw new Error("'id' is required for resume")

  // Same rule as the task card: only an active or paused job has a schedule left to resume.
  const status = taskService.getTask(ctx.agentId, id)?.status
  if (status === 'completed') throw new Error(`Job "${id}" already ran its one-time trigger, so it cannot resume.`)
  if (status === 'missed') {
    throw new Error(
      `Job "${id}" missed runs while its Agent was unavailable. Give it a new schedule with update, then resume it.`
    )
  }
  const task = application.get('AgentJobsService').resumeTask(ctx.agentId, id)
  if (!task) throw new Error(`Job "${id}" not found`)

  logger.info('Cron job resumed via tool', { agentId: ctx.agentId, taskId: id })
  return { content: [{ type: 'text', text: `Job resumed:\n${JSON.stringify(task, null, 2)}` }] }
}

function assertCronMutationAuthorized(ctx: ScheduleContext): void {
  const interaction = application.get('AgentSessionRuntimeService').getInteractionState(ctx.sessionId, ctx.contextId)
  const interactive = interaction.currentTurn === 'interactive' && interaction.userResponse !== 'unavailable'
  const authorizedHeadless =
    interaction.currentTurn === 'headless' &&
    interaction.userResponse === 'unavailable' &&
    interaction.autoApproveHeadlessTools === true
  if (!interactive && !authorizedHeadless) {
    throw new Error(
      'External channel or unauthorized headless turns cannot create, update, pause, resume, or remove scheduled tasks. Ask the user to manage scheduled tasks in Cherry Studio.'
    )
  }
}

async function runCron(ctx: ScheduleContext, args: CronInput): Promise<CallToolResult> {
  if (args.action !== 'list' && args.action !== 'runs') assertCronMutationAuthorized(ctx)
  try {
    switch (args.action) {
      case 'add':
      case 'update':
        return saveJob(ctx, args, args.action)
      case 'list':
        return listJobs(ctx)
      case 'remove':
        return await removeJob(ctx, args.id)
      case 'pause':
        return await pauseJob(ctx, args.id)
      case 'resume':
        return resumeJob(ctx, args.id)
      case 'runs':
        return listRuns(ctx, args)
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(JOB_ERROR_CODES.SCHEDULE_NAME_CONFLICT)) {
      throw new Error(
        `${error.message} Names are unique across all Agents, including disabled jobs; cron list only shows this Agent's jobs. Use update with the existing job id to edit your own task, choose a different name, or inspect the conflicting task in Settings > Scheduled Tasks.`
      )
    }
    throw error
  }
}

export function registerScheduleTools(server: McpServer, ctx: ScheduleContext) {
  server.registerTool(
    schedulesMcp.tools[0],
    { title: 'Manage schedules', description: CRON_DESCRIPTION, inputSchema: CronInputSchema },
    (args) => {
      return runCron(ctx, args)
    }
  )
}

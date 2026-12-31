/**
 * Read-side service for agent scheduled tasks: list / get / run logs plus the
 * JobScheduleSnapshot → ScheduledTaskEntity mapping and subscription reads.
 * User-driven task mutations go through `AgentJobsService` (IpcApi
 * `ai.agent.task.*`); the workspace cleanup methods below are DB-only
 * transaction primitives used by workspace deletion.
 */

import { getToolName, isToolUIPart } from 'ai'
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm'
import { omit } from 'es-toolkit'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { jobTable } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import {
  type AgentTaskRunRecord,
  agentTaskRunService,
  runSessionClearsAt,
  taskReadModelEffects
} from '@data/services/AgentTaskRunService'
import { registerDataService } from '@data/services/dataServiceRegistry'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { timestampToISO } from '@data/services/utils/rowMappers'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import {
  type AgentTaskRunAttention,
  type AgentTaskRunListItem,
  type AgentTaskRunProcess,
  type AgentTaskRunProcessStep,
  type ListTasksQuery,
  type ScheduledTaskEntity,
  type ScheduledTaskDetail,
  type ScheduledTaskListItem,
  type TaskGuard,
  type TaskGuardApproval,
  TaskGuardSchema,
  type TaskRunLogEntity,
  type TaskRunSummary
} from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity, ListAgentSessionsQuery } from '@shared/data/api/schemas/agentSessions'
import type { AgentTaskRunFilter, AgentTaskRunStatus } from '@shared/data/api/schemas/agentTaskRuns'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentSessionWorkspaceSource,
  AgentSessionWorkspaceSourceSchema,
  type AgentWorkspaceReferenceItem
} from '@shared/data/api/schemas/agentWorkspaces'
import { JOB_ERROR_CODES, type JobScheduleSnapshot } from '@shared/data/api/schemas/jobs'
import type { CursorPaginationResponse, ListOptions } from '@shared/data/api/types'

import { DEFAULT_AGENT_TASK_TIMEOUT_MINUTES } from './agentTaskDefaults'

/** Only the latest messages of a longer run session are shown; a run this long is rare. */
const RUN_PROCESS_MAX_MESSAGES = 1000
const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

const AGENT_TASK_TYPE = 'agent.task' as const

/** Keep doctor agents invisible to task discovery and commands, matching AgentService.listAgents. */
const notDoctorAgent: SQL = sql`coalesce(json_extract(${agentTable.configuration}, '$.builtin_role'), '') <> ${BUILTIN_AGENT_ROLE.DOCTOR}`

type AgentTaskJobInputTemplate = {
  agentId: string
  prompt: string
  timeoutMinutes: number
  workspace: AgentSessionWorkspaceSource
  guard: TaskGuard
}

type TaskOwnerStateChange = {
  scheduleIds: string[]
}

/** A run as the remote Task API projects it. Missed fires never ran, so they are not runs there. */
export type TaskRunRecord = {
  id: string
  taskId: string
  status: Exclude<AgentTaskRunStatus, 'missed'>
  createdAt: string
  scheduledAt: string
  startedAt: string | null
  finishedAt: string | null
  cancelRequested: boolean
  summary: string | null
  /** Why the run was skipped, coalesced or did not complete. */
  reason: string | null
  /** Whether the failure is worth retrying, as the job system judged it. */
  retryable: boolean
  resultLocation: { kind: 'none' } | { kind: 'session'; sessionId: string } | { kind: 'unavailable' }
}

// Deleting a message during edit and resend clears only its FK. The conversation can
// still hold other runs' reports. Legacy runs have no delivery and ran in the conversation itself.
function resultSessionId(run: AgentTaskRunRecord): string | null {
  if (run.reportSessionId === null) return run.runSessionId
  return run.reportMessageId === null ? null : run.reportSessionId
}

const REMOTE_EXCLUDED_RUN_STATUSES = ['missed'] as const satisfies readonly AgentTaskRunStatus[]

const REPORTED_RUN_STATES = new Set<AgentTaskRunRecord['report']>(['pending', 'relayed', 'relay-failed'])
// JobManager marks a handler throw or timeout retryable and a cancellation final; the audit keeps only the code.
const RETRYABLE_RUN_REASON_CODES = new Set<string>([
  JOB_ERROR_CODES.HANDLER_THREW,
  JOB_ERROR_CODES.HANDLER_TIMEOUT,
  'timeout'
])

function normalizeAgentTaskTemplate(value: unknown): AgentTaskJobInputTemplate | null {
  if (typeof value !== 'object' || value === null) return null

  const template = value as Partial<AgentTaskJobInputTemplate>
  if (typeof template.agentId !== 'string' || typeof template.prompt !== 'string') return null

  const parsedWorkspace = AgentSessionWorkspaceSourceSchema.safeParse(template.workspace)
  return {
    agentId: template.agentId,
    prompt: template.prompt,
    timeoutMinutes:
      typeof template.timeoutMinutes === 'number' ? template.timeoutMinutes : DEFAULT_AGENT_TASK_TIMEOUT_MINUTES,
    workspace: parsedWorkspace.success ? parsedWorkspace.data : { type: 'system' },
    guard: readTaskGuard(template.guard)
  }
}

/** Missing or malformed guards (rows written before guards existed) fall back to `always`. */
export function readTaskGuard(value: unknown): TaskGuard {
  const parsed = TaskGuardSchema.safeParse(value)
  return parsed.success ? parsed.data : { type: 'always' }
}

/**
 * Session-reuse state for an `agent.task` schedule. Lives in the schedule row's
 * generic `metadata` JSON column (not `jobInputTemplate`) for two reasons: it is
 * schedule state rather than handler input, so it stays clear of
 * `AgentJobsService.updateTask`'s template diff / re-arm logic; while the
 * sticky session pointer is a constrained relation owned by AgentSessionService.
 */
export type TaskSessionReuse = {
  enabled: boolean
  /** Monotonic config epoch captured by each queued job. */
  revision: number
}

const TASK_REUSE_METADATA_KEY = 'reuse'
const CIRCUIT_BREAKER_PAUSED_KEY = 'circuitBreakerPaused'

/** A JSON column can legally hold an array or a primitive; both would spread into garbage. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Set by the agent-task circuit breaker (consecutive failed terminal runs), so its pause reads as such. */
export function isCircuitBreakerPaused(metadata: unknown): boolean {
  return isPlainRecord(metadata) && metadata[CIRCUIT_BREAKER_PAUSED_KEY] === true
}

/** Same merge discipline as writeTaskSessionReuse — the column replaces wholesale. */
export function writeCircuitBreakerPaused(metadata: unknown, paused: boolean): Record<string, unknown> {
  return { ...(isPlainRecord(metadata) ? metadata : {}), [CIRCUIT_BREAKER_PAUSED_KEY]: paused }
}

function referencesWorkspace(value: unknown, workspaceId: string): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  const workspace = AgentSessionWorkspaceSourceSchema.safeParse(value.workspace)
  return (
    workspace.success && workspace.data.type === AGENT_WORKSPACE_TYPE.USER && workspace.data.workspaceId === workspaceId
  )
}

function findWorkspaceScheduleReferences(schedules: JobScheduleSnapshot[], workspaceId: string) {
  const references: Array<{ schedule: JobScheduleSnapshot; template: Record<string, unknown> }> = []
  for (const schedule of schedules) {
    if (referencesWorkspace(schedule.jobInputTemplate, workspaceId)) {
      references.push({ schedule, template: schedule.jobInputTemplate })
    }
  }
  return references
}

export function normalizeTaskSessionReuseRevision(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function readTaskSessionReuse(metadata: Record<string, unknown> | undefined): TaskSessionReuse {
  const raw = metadata?.[TASK_REUSE_METADATA_KEY]
  if (!isPlainRecord(raw)) return { enabled: false, revision: 0 }
  const reuse = raw as Partial<TaskSessionReuse>
  const enabled = reuse.enabled === true
  return { enabled, revision: normalizeTaskSessionReuseRevision(reuse.revision) }
}

/**
 * Merge reuse state back into the full metadata record. Callers must pass the
 * row's current metadata — `JobScheduleService.update` replaces the column
 * wholesale, so a partial write would drop unrelated keys.
 */
export function writeTaskSessionReuse(
  metadata: Record<string, unknown> | undefined,
  reuse: TaskSessionReuse
): Record<string, unknown> {
  return { ...(isPlainRecord(metadata) ? metadata : {}), [TASK_REUSE_METADATA_KEY]: reuse }
}

const TASK_LAST_EXECUTED_METADATA_KEY = 'lastExecutedRunStartedAt'

/**
 * Durable guard watermark: start time (ms) of the newest run that reached the
 * agent. Job history is pruned by hourly GC, so `file_changed` guards cannot
 * derive their baseline from run rows alone without eventually rerunning an
 * unchanged file.
 */
export function readLastExecutedRunStartedAt(metadata: Record<string, unknown> | undefined): number | null {
  const raw = metadata?.[TASK_LAST_EXECUTED_METADATA_KEY]
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null
}

const TASK_LAST_EXECUTED_JOB_ID_METADATA_KEY = 'lastExecutedRunJobId'

/** Same merge discipline as writeTaskSessionReuse — the column replaces wholesale. */
export function writeLastExecutedRunStartedAt(
  metadata: Record<string, unknown> | undefined,
  startedAtMs: number,
  jobId?: string
): Record<string, unknown> {
  const next = { ...(isPlainRecord(metadata) ? metadata : {}), [TASK_LAST_EXECUTED_METADATA_KEY]: startedAtMs }
  if (jobId !== undefined) {
    next[TASK_LAST_EXECUTED_JOB_ID_METADATA_KEY] = jobId
  }
  return next
}

/**
 * Identity of the most recently admitted job. Pre-overlap schedules carry only
 * this slot (no `lastAdmittedRunJobIds`), so the replay check keeps slot
 * equality as its legacy path; with a monotone watermark the admitting job is
 * not necessarily the one whose start the watermark names.
 */
export function readLastExecutedRunJobId(metadata: Record<string, unknown> | undefined): string | null {
  const raw = metadata?.[TASK_LAST_EXECUTED_JOB_ID_METADATA_KEY]
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

const TASK_ADMITTED_JOB_IDS_METADATA_KEY = 'lastAdmittedRunJobIds'

/**
 * Identity of every admitted-not-yet-terminal job of this schedule. A single
 * `lastExecutedRunJobId` slot cannot represent overlapping admissions (the
 * queue is per-agent with concurrency three): when B is admitted while A is
 * unfinished, the slot names B and a crash replay of A would fail the identity
 * check and re-face — and be skipped by — its own guard, dropping unfinished
 * work. Membership here is what authorizes a recovery replay to bypass the
 * guard; entries are removed only once the job is durably terminal.
 */
export function readAdmittedRunJobIds(metadata: Record<string, unknown> | undefined): string[] {
  const raw = metadata?.[TASK_ADMITTED_JOB_IDS_METADATA_KEY]
  if (!Array.isArray(raw)) return []
  return raw.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
}

/**
 * Record one admission: the watermark advances monotonically (a replay's
 * re-admission must never regress it below a concurrent run's), the slot
 * follows the most recently admitting job, and the job joins the admitted set.
 */
export function writeTaskAdmission(
  metadata: Record<string, unknown> | undefined,
  startedAtMs: number,
  jobId: string
): Record<string, unknown> {
  const current = readLastExecutedRunStartedAt(metadata)
  const next = writeLastExecutedRunStartedAt(
    metadata,
    current !== null && current > startedAtMs ? current : startedAtMs,
    jobId
  )
  const admitted = readAdmittedRunJobIds(metadata)
  if (!admitted.includes(jobId)) admitted.push(jobId)
  next[TASK_ADMITTED_JOB_IDS_METADATA_KEY] = admitted
  return next
}

/**
 * Remove a durably terminal job from the admitted set. The watermark and the
 * newest slot stay: they describe the baseline, not liveness. Never called
 * for a job the runtime could still replay.
 */
export function clearTaskAdmission(
  metadata: Record<string, unknown> | undefined,
  jobId: string
): Record<string, unknown> {
  const next = { ...(isPlainRecord(metadata) ? metadata : {}) }
  const admitted = readAdmittedRunJobIds(metadata).filter((id) => id !== jobId)
  if (admitted.length > 0) next[TASK_ADMITTED_JOB_IDS_METADATA_KEY] = admitted
  else delete next[TASK_ADMITTED_JOB_IDS_METADATA_KEY]
  return next
}

/** Reconcile admissions against durable replayable rows in the same write transaction. */
export function reconcileTaskAdmissions(
  metadata: Record<string, unknown> | undefined,
  liveJobIds: ReadonlySet<string>
): Record<string, unknown> {
  const next = { ...(isPlainRecord(metadata) ? metadata : {}) }
  const ids = readAdmittedRunJobIds(metadata).filter((id) => liveJobIds.has(id))
  if (ids.length) next[TASK_ADMITTED_JOB_IDS_METADATA_KEY] = ids
  else delete next[TASK_ADMITTED_JOB_IDS_METADATA_KEY]
  return next
}

const TASK_GUARD_APPROVAL_METADATA_KEY = 'guardApproval'

/**
 * User approval for a `command` guard, bound to the exact approved command.
 * Agent-driven paths (MCP cron) can persist a command guard but can never
 * write this record — approval arrives only through the user-originated
 * `ai.agent.task.approve_guard` command, so an agent without shell
 * authorization cannot reach main-process `exec` by scheduling a guard.
 */
export function readTaskGuardApproval(metadata: Record<string, unknown> | undefined): TaskGuardApproval | null {
  const raw = metadata?.[TASK_GUARD_APPROVAL_METADATA_KEY]
  if (!isPlainRecord(raw)) return null
  const { command, approvedAt } = raw as { command?: unknown; approvedAt?: unknown }
  if (typeof command !== 'string' || command.length === 0) return null
  if (typeof approvedAt !== 'string' || approvedAt.length === 0) return null
  return { command, approvedAt }
}

/** Same merge discipline as writeTaskSessionReuse; `null` removes the record (re-approval required). */
export function writeTaskGuardApproval(
  metadata: Record<string, unknown> | undefined,
  approval: TaskGuardApproval | null
): Record<string, unknown> {
  const next = { ...(isPlainRecord(metadata) ? metadata : {}) }
  if (approval === null) {
    delete next[TASK_GUARD_APPROVAL_METADATA_KEY]
  } else {
    next[TASK_GUARD_APPROVAL_METADATA_KEY] = approval
  }
  return next
}

export function isMissedTask(metadata: Record<string, unknown>): boolean {
  return isPlainRecord(metadata.missed) && metadata.missed.reason === 'agent_archived'
}

export function clearMissedTask(metadata: Record<string, unknown>): Record<string, unknown> {
  const next = { ...metadata }
  delete next.missed
  return next
}

/** Why a task does not fire on its own. */
export type AgentTaskPauseReason = 'user' | 'circuit-breaker' | 'missed' | 'owner-unavailable'

/** The pause reason of a paused or missed task, or null when it fires or has completed. */
export function taskPauseReason(snapshot: JobScheduleSnapshot): AgentTaskPauseReason | null {
  const status = deriveStatus(snapshot)
  if (status === 'missed') return 'missed'
  if (status !== 'paused') return null
  if (isCircuitBreakerPaused(snapshot.metadata)) return 'circuit-breaker'
  const ownerMarker = snapshot.metadata.agentTrash
  if (isPlainRecord(ownerMarker) && ownerMarker.resumeOnRestore === true) return 'owner-unavailable'
  return 'user'
}

type TaskWithRevision = ScheduledTaskEntity & { reuseRevision: number }

function toTaskEntity(task: TaskWithRevision): ScheduledTaskEntity {
  return omit(task, ['reuseRevision'])
}

function deriveStatus(snapshot: JobScheduleSnapshot): ScheduledTaskEntity['status'] {
  if (isMissedTask(snapshot.metadata)) return 'missed'
  if (
    snapshot.trigger.kind === 'once' &&
    snapshot.lastRun !== null &&
    Date.parse(snapshot.lastRun) >= snapshot.trigger.at
  )
    return 'completed'
  if (!snapshot.enabled) return 'paused'
  return 'active'
}

const RECENT_OUTCOMES_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export class AgentTaskService {
  completeMissedRunTx(tx: DbOrTx, taskId: string, jobId: string, finishedAt: number, output: unknown): boolean {
    if (isPlainRecord(output) && output.kind === 'skipped') return false
    const schedule = jobScheduleService.getByIdTx(tx, taskId)
    if (
      !schedule ||
      schedule.type !== AGENT_TASK_TYPE ||
      !isMissedTask(schedule.metadata) ||
      !isPlainRecord(schedule.metadata.missed) ||
      schedule.metadata.missed.jobId !== jobId
    )
      return false
    jobScheduleService.updateTx(tx, taskId, { metadata: clearMissedTask(schedule.metadata) })
    jobScheduleService.markFiredTx(tx, taskId, finishedAt, null)
    return true
  }

  /** Delete the schedule; its audit records and conversation links cascade. */
  deleteScheduleTx(tx: DbOrTx, taskId: string): boolean {
    return jobScheduleService.deleteTx(tx, taskId)
  }

  setOwnerStateTx(
    tx: DbOrTx,
    agentId: string,
    state: 'active' | 'trashed' | 'missing',
    now: number
  ): TaskOwnerStateChange {
    const schedules = jobScheduleService
      .listAllTx(tx, { type: AGENT_TASK_TYPE })
      .filter((schedule) => isPlainRecord(schedule.jobInputTemplate) && schedule.jobInputTemplate.agentId === agentId)
    for (const schedule of schedules) this.transitionOwnerTx(tx, schedule, state, now)
    return { scheduleIds: schedules.map((schedule) => schedule.id) }
  }

  reconcileOwnerStatesTx(tx: DbOrTx, now: number): TaskOwnerStateChange {
    const schedules = jobScheduleService.listAllTx(tx, { type: AGENT_TASK_TYPE })
    const missedJobs = schedules.flatMap((schedule) => {
      const missed = schedule.metadata.missed
      return isPlainRecord(missed) && typeof missed.jobId === 'string' ? [missed.jobId] : []
    })
    const completed = new Map(
      missedJobs.length === 0
        ? []
        : tx
            .select({
              id: jobTable.id,
              status: jobTable.status,
              finishedAt: jobTable.finishedAt,
              output: jobTable.output
            })
            .from(jobTable)
            .where(inArray(jobTable.id, missedJobs))
            .all()
            .map((job) => [job.id, job])
    )
    const ids = [
      ...new Set(
        schedules.flatMap((schedule) => {
          const template = schedule.jobInputTemplate
          return isPlainRecord(template) && typeof template.agentId === 'string' ? [template.agentId] : []
        })
      )
    ]
    if (ids.length === 0) return { scheduleIds: [] }
    const owners = new Map(
      tx
        .select({
          id: agentTable.id,
          deletedAt: agentTable.deletedAt,
          type: agentTable.type
        })
        .from(agentTable)
        .where(inArray(agentTable.id, ids))
        .all()
        .map((row) => [row.id, row])
    )
    const localIds = [...owners.values()].filter((owner) => owner.type === 'local').map((owner) => owner.id)
    const runtimes = agentProviderService.getProjectionsTx(tx, localIds)
    const changedIds: string[] = []
    for (const schedule of schedules) {
      const template = schedule.jobInputTemplate
      if (!isPlainRecord(template) || typeof template.agentId !== 'string') continue
      const owner = owners.get(template.agentId)
      const localDisabled = owner?.type === 'local' && runtimes.get(owner.id)?.enabled !== true
      const state = !owner ? 'missing' : owner.deletedAt !== null || localDisabled ? 'trashed' : 'active'
      if (this.transitionOwnerTx(tx, schedule, state, now)) changedIds.push(schedule.id)
      const missed = schedule.metadata.missed
      const job = isPlainRecord(missed) && typeof missed.jobId === 'string' ? completed.get(missed.jobId) : undefined
      if (
        job?.status === 'completed' &&
        job.finishedAt !== null &&
        this.completeMissedRunTx(tx, schedule.id, job.id, job.finishedAt, job.output)
      ) {
        changedIds.push(schedule.id)
      }
    }
    return { scheduleIds: changedIds }
  }

  private transitionOwnerTx(
    tx: DbOrTx,
    schedule: JobScheduleSnapshot,
    state: 'active' | 'trashed' | 'missing',
    now: number
  ): boolean {
    if (state === 'missing') return this.deleteScheduleTx(tx, schedule.id)
    if (state === 'trashed') {
      if (!schedule.enabled) return false
      jobScheduleService.updateTx(tx, schedule.id, {
        enabled: false,
        metadata: { ...schedule.metadata, agentTrash: { resumeOnRestore: true } }
      })
      return true
    }
    const marker = schedule.metadata.agentTrash
    if (!isPlainRecord(marker) || marker.resumeOnRestore !== true) return false
    const metadata = { ...schedule.metadata }
    delete metadata.agentTrash
    const expiredOnce = schedule.trigger.kind === 'once' && schedule.trigger.at <= now
    const consumedOnce =
      schedule.trigger.kind === 'once' &&
      schedule.lastRun !== null &&
      Date.parse(schedule.lastRun) >= schedule.trigger.at
    const missed = expiredOnce && !consumedOnce
    if (missed) metadata.missed = { reason: 'agent_archived', at: now }
    jobScheduleService.updateTx(tx, schedule.id, { enabled: !missed, metadata })
    return true
  }

  /** Publish every DataApi projection backed by the composed task read model. */
  notifyReadModelChange(
    taskIds: readonly string[],
    kind: 'membership' | 'projection' = 'projection',
    options?: { sessionLinksChanged: boolean }
  ): void {
    const entityIds = [...new Set(taskIds)]
    if (entityIds.length === 0) return
    notifyDataApiDataChange([
      ...(options?.sessionLinksChanged ? [{ endpoint: '/agent-sessions', kind: 'projection' } as const] : []),
      ...taskReadModelEffects(entityIds, kind),
      // Run lists show the task's name, and deleting a task deletes its runs and their badges.
      { endpoint: '/agent-task-runs', kind },
      { endpoint: '/agent-task-runs/attention' },
      { endpoint: '/agent-workspaces', kind: 'membership' }
    ])
  }

  /** Publish task and run-list projections together: membership on enqueue, projection on state changes. */
  notifyRunChange(taskId: string, jobId: string, kind: 'membership' | 'projection'): void {
    agentTaskRunService.notifyRunChange(taskId, jobId, kind)
  }

  listWorkspaceReferencesTx(tx: DbOrTx, workspaceId: string): AgentWorkspaceReferenceItem[] {
    return findWorkspaceScheduleReferences(
      jobScheduleService.listAllTx(tx, { type: AGENT_TASK_TYPE }),
      workspaceId
    ).map(({ schedule }) => ({ id: schedule.id, name: schedule.name ?? '' }))
  }

  /**
   * This cleanup changes only the template used when the task creates a new
   * session. A reused session keeps its own workspace, and any reused session
   * bound to this workspace is deleted by the same outer transaction. The
   * trigger is unchanged and JobManager re-reads the schedule before each run,
   * so this path does not bump the reuse revision, clear the schedule, or re-arm
   * its timer.
   */
  resetWorkspaceReferencesTx(tx: DbOrTx, workspaceId: string): AgentWorkspaceReferenceItem[] {
    const references = findWorkspaceScheduleReferences(
      jobScheduleService.listAllTx(tx, { type: AGENT_TASK_TYPE }),
      workspaceId
    )

    for (const { schedule, template } of references) {
      jobScheduleService.updateTx(tx, schedule.id, {
        jobInputTemplate: {
          ...template,
          workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
        }
      })
    }

    return references.map(({ schedule }) => ({ id: schedule.id, name: schedule.name ?? '' }))
  }

  private resolveTaskFromSnapshotTx(tx: DbOrTx, snapshot: JobScheduleSnapshot | null): TaskWithRevision | null {
    if (!snapshot || snapshot.type !== AGENT_TASK_TYPE) return null
    const template = normalizeAgentTaskTemplate(snapshot.jobInputTemplate)
    if (!template || !this.getActiveAgentIdsTx(tx, [template.agentId]).has(template.agentId)) return null
    const reuseSessionId = agentSessionService.getByTaskScheduleIdTx(tx, snapshot.id)?.id ?? null
    const channelIds = agentChannelService.getSubscribedChannelIdsByTaskIdsTx(tx, [snapshot.id]).get(snapshot.id) ?? []
    return this.toScheduledTaskEntity(snapshot, reuseSessionId, channelIds)
  }

  getTaskByIdTx(tx: DbOrTx, taskId: string): TaskWithRevision | null {
    return this.resolveTaskFromSnapshotTx(tx, jobScheduleService.getByIdTx(tx, taskId))
  }

  getTaskById(taskId: string): TaskWithRevision | null {
    return this.resolveTaskFromSnapshotTx(application.get('DbService').getDb(), jobScheduleService.getById(taskId))
  }

  /** Transactional visibility + owner check for command handlers running inside withWriteTx. */
  getTaskOwnerStateTx(tx: DbOrTx, agentId: string): 'active' | 'disabled' | 'not-found' {
    const row = tx
      .select({ type: agentTable.type })
      .from(agentTable)
      .where(and(eq(agentTable.id, agentId), isNull(agentTable.deletedAt), notDoctorAgent))
      .limit(1)
      .get()
    if (!row) return 'not-found'
    if (row.type === 'local' && !agentProviderService.isEnabledTx(tx, agentId)) return 'disabled'
    return 'active'
  }

  /** Resolve a visible agent.task schedule's owning agent inside the caller's transaction. */
  getTaskOwnerByIdTx(tx: DbOrTx, taskId: string): { taskId: string; agentId: string } | null {
    const snapshot = jobScheduleService.getByIdTx(tx, taskId)
    if (!snapshot || snapshot.type !== AGENT_TASK_TYPE) return null
    const template = normalizeAgentTaskTemplate(snapshot.jobInputTemplate)
    if (!template) return null
    if (this.getTaskOwnerStateTx(tx, template.agentId) === 'not-found') return null
    return { taskId: snapshot.id, agentId: template.agentId }
  }

  /**
   * Live conversations of the task's Agent that the task currently binds or delivered output into:
   * what "also delete related conversations" removes.
   */
  listRelatedConversationIds(taskId: string): string[] {
    const task = this.getTaskById(taskId)
    if (!task) return []
    const db = application.get('DbService').getDb()
    return db
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .where(
        and(
          inArray(agentSessionTable.id, agentTaskConversationService.linkedSessionIdsQuery(db, taskId)),
          eq(agentSessionTable.agentId, task.agentId),
          eq(agentSessionTable.type, 'conversation'),
          isNull(agentSessionTable.deletedAt)
        )
      )
      .all()
      .map((row) => row.id)
  }

  getTaskDetail(taskId: string): ScheduledTaskDetail | null {
    const task = this.getTaskById(taskId)
    if (!task) return null
    return {
      ...task,
      runSummary: this.getRunSummariesByScheduleIds([taskId]).get(taskId) ?? null,
      recentOutcomes: agentTaskRunService.countOutcomesSince(taskId, Date.now() - RECENT_OUTCOMES_WINDOW_MS)
    }
  }

  /**
   * Fetch one task, guarding identity in a single lookup: the row must exist,
   * be an `agent.task` schedule, and belong to `agentId` — the three failure
   * cases are indistinguishable (`null`) on purpose. AgentJobsService relies
   * on this as the ownership/type guard for every by-id command.
   */
  getTaskTx(tx: DbOrTx, agentId: string, taskId: string): ScheduledTaskEntity | null {
    const task = this.getTaskByIdTx(tx, taskId)
    if (!task || task.agentId !== agentId) return null
    return toTaskEntity(task)
  }

  getTask(agentId: string, taskId: string): ScheduledTaskEntity | null {
    const task = this.getTaskById(taskId)
    if (!task || task.agentId !== agentId) return null
    return toTaskEntity(task)
  }

  /** Pause reasons of the paused and missed tasks among `taskIds`; other tasks are absent. */
  getPauseReasons(taskIds: readonly string[]): Map<string, AgentTaskPauseReason> {
    const wanted = new Set(taskIds)
    const reasons = new Map<string, AgentTaskPauseReason>()
    for (const snapshot of jobScheduleService.listAll({ type: AGENT_TASK_TYPE })) {
      const reason = wanted.has(snapshot.id) ? taskPauseReason(snapshot) : null
      if (reason) reasons.set(snapshot.id, reason)
    }
    return reasons
  }

  listTasks(
    agentId: string,
    options: ListOptions = {}
  ): { tasks: ScheduledTaskEntity[]; total: number; activeTotal: number } {
    const result = this.queryTasks({ ...options, agentId })
    return { ...result, tasks: result.tasks.map(toTaskEntity) }
  }

  /** Tasks of active Agents that are bound to a conversation. */
  listBoundTasks(): ScheduledTaskEntity[] {
    const boundSessionIds = agentSessionService.getAllBoundTaskSessionIds()
    if (boundSessionIds.size === 0) return []
    return this.queryTasks({ scheduleIds: [...boundSessionIds.keys()] })
      .tasks.filter((task) => task.reuseSessionId !== null)
      .map(toTaskEntity)
  }

  /** Cross-agent listing for the settings overview — one scan instead of one per agent. */
  listAllTasks(
    options: Omit<ListOptions, 'sortBy'> & {
      status?: ListTasksQuery['status']
      sortBy?: ListTasksQuery['sortBy']
    } = {}
  ): {
    tasks: ScheduledTaskListItem[]
    total: number
  } {
    const result = this.queryTasks(options)
    const runSummaries = this.getRunSummariesByScheduleIds(result.tasks.map((task) => task.id))
    return {
      tasks: result.tasks.map((task) => ({ ...task, runSummary: runSummaries.get(task.id) ?? null })),
      total: result.total
    }
  }

  queryTasks(
    options: Omit<ListOptions, 'sortBy'> & {
      agentId?: string
      scheduleIds?: readonly string[]
      status?: ListTasksQuery['status']
      sortBy?: ListOptions['sortBy'] | ListTasksQuery['sortBy']
    }
  ): {
    tasks: TaskWithRevision[]
    total: number
    activeTotal: number
  } {
    const { agentId, scheduleIds, limit, offset } = options
    const scheduleSet = scheduleIds ? new Set(scheduleIds) : null
    if (scheduleSet?.size === 0) return { tasks: [], total: 0, activeTotal: 0 }
    const all = jobScheduleService.listAll({ type: AGENT_TASK_TYPE })

    const candidates = all.filter((s) => {
      if (scheduleSet && !scheduleSet.has(s.id)) return false
      const template = normalizeAgentTaskTemplate(s.jobInputTemplate)
      if (!template) return false
      if (agentId !== undefined && template.agentId !== agentId) return false
      return true
    })
    const activeAgentIds = this.getActiveAgentIds(
      candidates.flatMap((schedule) => {
        const template = normalizeAgentTaskTemplate(schedule.jobInputTemplate)
        return template ? [template.agentId] : []
      })
    )
    const statuses = options.status && (Array.isArray(options.status) ? options.status : [options.status])
    const filtered = candidates.filter((schedule) => {
      const template = normalizeAgentTaskTemplate(schedule.jobInputTemplate)
      return (
        template !== null &&
        activeAgentIds.has(template.agentId) &&
        (!statuses || statuses.includes(deriveStatus(schedule)))
      )
    })

    const sorted = [...filtered].sort(
      options.sortBy === 'nextRun'
        ? (a, b) => {
            const aTime = a.nextRun ? Date.parse(a.nextRun) : Number.POSITIVE_INFINITY
            const bTime = b.nextRun ? Date.parse(b.nextRun) : Number.POSITIVE_INFINITY
            return aTime - bTime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
          }
        : (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
    )
    const sliced =
      limit !== undefined
        ? offset !== undefined
          ? sorted.slice(offset, offset + limit)
          : sorted.slice(0, limit)
        : sorted

    const slicedIds = sliced.map((task) => task.id)
    const sessionIds = agentSessionService.getTaskSessionIdsByScheduleIds(slicedIds)
    const channelIdsByTaskId = agentChannelService.getSubscribedChannelIdsByTaskIds(slicedIds)
    return {
      tasks: sliced.map((s) =>
        this.toScheduledTaskEntity(s, sessionIds.get(s.id) ?? null, channelIdsByTaskId.get(s.id) ?? [])
      ),
      total: filtered.length,
      activeTotal: filtered.filter((schedule) => deriveStatus(schedule) === 'active').length
    }
  }

  private getActiveAgentIdsTx(tx: DbOrTx, agentIds: readonly string[]): Set<string> {
    const uniqueIds = [...new Set(agentIds)]
    if (uniqueIds.length === 0) return new Set()
    const rows = tx
      .select({ id: agentTable.id })
      .from(agentTable)
      .where(and(inArray(agentTable.id, uniqueIds), isNull(agentTable.deletedAt), notDoctorAgent))
      .all()
    return new Set(rows.map((row) => row.id))
  }

  private getActiveAgentIds(agentIds: readonly string[]): Set<string> {
    return this.getActiveAgentIdsTx(application.get('DbService').getDb(), agentIds)
  }

  private getRunSummariesByScheduleIds(scheduleIds: readonly string[]): Map<string, TaskRunSummary> {
    return new Map(
      [...jobService.getRunStatesByScheduleIds(AGENT_TASK_TYPE, scheduleIds)].map(
        ([scheduleId, runState]): [string, TaskRunSummary] => {
          if (runState.kind === 'running') return [scheduleId, { status: 'running' }]
          if (runState.kind === 'unfinished') return [scheduleId, { status: 'queued' }]
          const status =
            runState.status === 'completed' && runState.outputKind === 'skipped' ? 'skipped' : runState.status
          return [scheduleId, { status, finishedAt: timestampToISO(runState.finishedAt) }]
        }
      )
    )
  }

  listAllRuns(options: {
    filter?: AgentTaskRunFilter
    taskId?: string
    includeRunId?: string
    limit: number
    offset?: number
  }): {
    runs: AgentTaskRunListItem[]
    total: number
  } {
    const { runs, total } = agentTaskRunService.listAll(options)
    return { runs: runs.map((run) => this.toTaskRunListItem(run)), total }
  }

  /** The reply texts and tool calls of a run's retained session, oldest first. */
  getRunProcess(runId: string): AgentTaskRunProcess {
    const run = agentTaskRunService.getById(runId)
    if (!run?.runSessionId || run.runSessionKind !== 'background') {
      throw DataApiErrorFactory.notFound('Task run session', runId)
    }
    const messages: AgentSessionMessageEntity[] = []
    let cursor: string | undefined
    // Pages run newest first. A forked run session opens with its conversation's history, which
    // ends at the message holding the fork marker; only later messages are this run's.
    do {
      const page = agentSessionMessageService.listSessionMessages(run.runSessionId, {
        cursor,
        limit: 200,
        deferToolOutputs: true
      })
      const boundary = page.items.findIndex((message) =>
        message.data.parts?.some((part) => part.type === 'data-agent-session-fork')
      )
      messages.push(...(boundary === -1 ? page.items : page.items.slice(0, boundary)))
      cursor = boundary === -1 ? page.nextCursor : undefined
    } while (cursor && messages.length < RUN_PROCESS_MAX_MESSAGES)
    const steps = messages
      .reverse()
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => message.data.parts ?? [])
      .flatMap((part): AgentTaskRunProcessStep[] => {
        if (part.type === 'text') {
          const text = part.text.trim()
          return text ? [{ kind: 'text', text }] : []
        }
        if (!isToolUIPart(part)) return []
        const input = part.input === undefined ? null : truncate(JSON.stringify(part.input), 160)
        return [{ kind: 'tool', name: getToolName(part), input, failed: part.state === 'output-error' }]
      })
    const clearsAt = runSessionClearsAt(run)
    return { steps, clearsAt: clearsAt === null ? null : new Date(clearsAt).toISOString() }
  }

  private toTaskRunListItem(run: AgentTaskRunRecord & { taskName: string; unread: boolean }): AgentTaskRunListItem {
    return { ...this.toTaskRunLogEntity(run), taskName: run.taskName, agentId: run.agentId, unread: run.unread }
  }

  getRunAttention(): AgentTaskRunAttention {
    return agentTaskRunService.attention()
  }

  getTaskLogs(taskId: string, options: ListOptions = {}): { logs: TaskRunLogEntity[]; total: number } {
    const { runs, total } = agentTaskRunService.listByTask(taskId, options)
    return { logs: runs.map((run) => this.toTaskRunLogEntity(run)), total }
  }

  listTaskSessions(
    taskId: string,
    query: Pick<ListAgentSessionsQuery, 'agentId' | 'workspaceId' | 'cursor' | 'limit'> & {
      q?: string
      requireAgent?: boolean
    }
  ): CursorPaginationResponse<AgentSessionEntity> {
    const task = this.getTaskById(taskId)
    if (!task || (query.agentId !== undefined && query.agentId !== task.agentId)) return { items: [] }
    return agentSessionService.listByCursor({ ...query, agentId: task.agentId, taskId })
  }

  listTaskRuns(taskId: string, options: { limit: number; offset?: number }): { runs: TaskRunRecord[]; total: number } {
    const task = this.getTaskById(taskId)
    if (!task) throw DataApiErrorFactory.notFound('Task', taskId)
    const { runs, total } = agentTaskRunService.listByTask(taskId, {
      limit: Math.min(options.limit, 100),
      offset: options.offset,
      excludeStatuses: REMOTE_EXCLUDED_RUN_STATUSES
    })
    return { runs: this.toTaskRunRecords(task, runs), total }
  }

  getTaskRun(taskId: string, runId: string): TaskRunRecord {
    const task = this.getTaskById(taskId)
    if (!task) throw DataApiErrorFactory.notFound('Task', taskId)
    const run = agentTaskRunService.getByTask(taskId, runId)
    const [record] = run ? this.toTaskRunRecords(task, [run]) : []
    if (!record) throw DataApiErrorFactory.notFound('Task run', runId)
    return record
  }

  private toTaskRunRecords(task: ScheduledTaskEntity, runs: AgentTaskRunRecord[]): TaskRunRecord[] {
    const ids = [...new Set(runs.flatMap((run) => resultSessionId(run) ?? []))]
    const readable = new Set(
      ids.length === 0
        ? []
        : agentSessionService
            .listByCursor({ agentId: task.agentId, ids, limit: 100 })
            .items.map((session) => session.id)
    )
    return runs.flatMap((run): TaskRunRecord[] => {
      if (run.status === 'missed') return []
      const sessionId = resultSessionId(run)
      return [
        {
          id: run.id,
          taskId: task.id,
          status: run.status,
          createdAt: timestampToISO(run.createdAt),
          scheduledAt: timestampToISO(run.scheduledAt),
          startedAt: run.startedAt === null ? null : timestampToISO(run.startedAt),
          finishedAt: run.finishedAt === null ? null : timestampToISO(run.finishedAt),
          cancelRequested: run.cancelRequested,
          summary: run.summary,
          reason: run.reason,
          retryable: run.reasonCode !== null && RETRYABLE_RUN_REASON_CODES.has(run.reasonCode),
          // A deleted report conversation clears its ID, but the run still had a result.
          resultLocation:
            sessionId && readable.has(sessionId)
              ? { kind: 'session', sessionId }
              : sessionId || REPORTED_RUN_STATES.has(run.report)
                ? { kind: 'unavailable' }
                : { kind: 'none' }
        }
      ]
    })
  }

  // ------------------------------------------------------------------
  // Mappers (snapshot → entity)
  // ------------------------------------------------------------------

  private toScheduledTaskEntity(
    snapshot: JobScheduleSnapshot,
    reuseSessionId: string | null,
    preloadedChannelIds?: readonly string[]
  ): TaskWithRevision {
    const tmpl = normalizeAgentTaskTemplate(snapshot.jobInputTemplate)
    if (!tmpl) {
      throw DataApiErrorFactory.invalidOperation('read task', 'invalid agent task template')
    }
    if (snapshot.trigger.kind === 'external') {
      throw DataApiErrorFactory.invalidOperation('read task', 'invalid agent task trigger')
    }
    const channelIds =
      preloadedChannelIds !== undefined
        ? [...preloadedChannelIds]
        : agentChannelService.getSubscribedChannels(snapshot.id).map((c) => c.id)
    const reuse = readTaskSessionReuse(snapshot.metadata)
    return {
      id: snapshot.id,
      agentId: tmpl.agentId,
      // JobScheduleSnapshot.name: string | null (rowToSnapshot maps the internal
      // '' sentinel back to null). agent.task is multi-instance — name is
      // always set, '' fallback is defensive only.
      name: snapshot.name ?? '',
      prompt: tmpl.prompt,
      trigger: snapshot.trigger,
      timeoutMinutes: tmpl.timeoutMinutes,
      workspace: tmpl.workspace,
      guard: tmpl.guard,
      guardApproval: tmpl.guard.type === 'command' ? readTaskGuardApproval(snapshot.metadata) : null,
      reuseSession: reuse.enabled,
      reuseSessionId: reuse.enabled ? reuseSessionId : null,
      reuseRevision: reuse.revision,
      channelIds,
      nextRun: snapshot.nextRun,
      lastRun: snapshot.lastRun,
      enabled: snapshot.enabled,
      status: deriveStatus(snapshot),
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt
    }
  }

  private toTaskRunLogEntity(run: AgentTaskRunRecord): TaskRunLogEntity {
    // Live cancel and startup recovery both end a cancel-requested run as cancelled, so show that early.
    // Queued runs are already in flight and show as running.
    const status: TaskRunLogEntity['status'] = run.cancelRequested
      ? 'cancelled'
      : run.status === 'queued'
        ? 'running'
        : run.status
    const endMs = run.cancelRequested ? run.cancelRequestedAt : run.finishedAt
    const durationMs = run.startedAt !== null && endMs !== null ? Math.max(0, endMs - run.startedAt) : null
    const settledWithoutResult = status === 'failed' || status === 'interrupted' || status === 'cancelled'

    return {
      id: run.id,
      scheduleId: run.taskId,
      // Only a background run session has a process to show and a retention date.
      sessionId: run.runSessionKind === 'background' ? run.runSessionId : null,
      // A missed record has no start; it is placed when the miss was detected, not at the last run before it.
      startedAt: timestampToISO(run.startedAt ?? run.scheduledAt),
      durationMs,
      status,
      trigger: run.trigger,
      reasonCode: run.reasonCode,
      missedCount: run.missedCount,
      result: run.summary ?? (status === 'skipped' || status === 'coalesced' ? run.reason : null),
      error: settledWithoutResult ? run.reason : null,
      report: run.report,
      // An archived conversation cannot be opened from the run until it is restored. A run from
      // before background sessions ran in a conversation, which holds its result.
      reportSessionId: run.reportSessionOpen
        ? resultSessionId(run)
        : run.runSessionKind === 'conversation'
          ? run.runSessionId
          : null,
      reportMessageId: run.reportMessageId
    }
  }
}

export const agentTaskService = new AgentTaskService()
registerDataService('AgentTaskService', agentTaskService)

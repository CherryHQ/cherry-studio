/**
 * Read-side service for agent scheduled tasks: list / get / run logs plus the
 * JobScheduleSnapshot → ScheduledTaskEntity mapping and subscription reads.
 * User-driven task mutations go through `AgentJobsService` (IpcApi
 * `ai.agent.task.*`); the workspace cleanup methods below are DB-only
 * transaction primitives used by workspace deletion.
 */

import { and, eq, inArray, isNull } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderBindingTable } from '@data/db/schemas/agentProvider'
import { jobTable } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { registerDataService } from '@data/services/dataServiceRegistry'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { timestampToISO } from '@data/services/utils/rowMappers'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type {
  ListTasksQuery,
  ScheduledTaskEntity,
  ScheduledTaskListItem,
  TaskRunLogEntity,
  TaskRunSummary
} from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity, ListAgentSessionsQuery } from '@shared/data/api/schemas/agentSessions'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentSessionWorkspaceSource,
  AgentSessionWorkspaceSourceSchema,
  type AgentWorkspaceReferenceItem
} from '@shared/data/api/schemas/agentWorkspaces'
import type { JobScheduleSnapshot, JobSnapshot } from '@shared/data/api/schemas/jobs'
import type { CursorPaginationResponse, DataApiDataChangeEffect, ListOptions } from '@shared/data/api/types'

import { DEFAULT_AGENT_TASK_TIMEOUT_MINUTES } from '../../ai/agents/agentTaskDefaults'

const AGENT_TASK_TYPE = 'agent.task' as const

/**
 * Reserved prompt marking a schedule as an agent heartbeat rather than a
 * user-authored task. It is the only heartbeat marker that survives the v1→v2
 * migration intact — the schedule name does not, because `job_schedule` is
 * UNIQUE on (type, name) while v1 gave every agent its own `heartbeat` row, so
 * all but the first are renamed to `task_<v1Id>`.
 */
export const HEARTBEAT_PROMPT_SENTINEL = '__heartbeat__'

type AgentTaskJobInputTemplate = {
  agentId: string
  prompt: string
  timeoutMinutes: number
  workspace: AgentSessionWorkspaceSource
}

type TaskOwnerStateChange = {
  scheduleIds: string[]
  deletedSchedules: JobScheduleSnapshot[]
}

export type TaskRunRecord = Pick<
  JobSnapshot,
  'id' | 'status' | 'createdAt' | 'scheduledAt' | 'startedAt' | 'finishedAt' | 'cancelRequested' | 'error'
> & {
  taskId: string
  summary: string | null
  outcome: 'executed' | 'skipped' | 'unknown'
  resultLocation: { kind: 'none' } | { kind: 'session'; sessionId: string } | { kind: 'unavailable' }
}

function taskRunSessionId(job: JobSnapshot): string | null {
  const saved = job.metadata.sessionId
  const legacy = isPlainRecord(job.output) ? job.output.sessionId : undefined
  return typeof saved === 'string' ? saved : typeof legacy === 'string' ? legacy : null
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- JobScheduleSnapshot.jobInputTemplate is untyped handler-specific JSON; check task fields and parse workspace before projecting a task.
function normalizeAgentTaskTemplate(value: unknown): AgentTaskJobInputTemplate | null {
  if (typeof value !== 'object' || value === null) return null

  // SAFETY: Only the object container is known here; each consumed task field is checked below.
  const template = value as { agentId?: unknown; prompt?: unknown; timeoutMinutes?: unknown; workspace?: unknown }
  if (typeof template.agentId !== 'string' || typeof template.prompt !== 'string') return null

  const parsedWorkspace = AgentSessionWorkspaceSourceSchema.safeParse(template.workspace)
  return {
    agentId: template.agentId,
    prompt: template.prompt,
    timeoutMinutes:
      typeof template.timeoutMinutes === 'number' ? template.timeoutMinutes : DEFAULT_AGENT_TASK_TIMEOUT_MINUTES,
    workspace: parsedWorkspace.success ? parsedWorkspace.data : { type: 'system' }
  }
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
// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Stored task inputs, outputs and metadata are handler-specific; this checks the container before field-level validation.
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Set by the agent-task circuit breaker (consecutive failed terminal runs) so
 * config-driven convergence (heartbeat sync) can tell "paused by the breaker"
 * apart from plain drift and must not silently re-arm it.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Schedule metadata is read directly from its JSON column; accept the breaker marker only from a record with the literal true value.
export function isCircuitBreakerPaused(metadata: unknown): boolean {
  return isPlainRecord(metadata) && metadata[CIRCUIT_BREAKER_PAUSED_KEY] === true
}

/** Same merge discipline as writeTaskSessionReuse — the column replaces wholesale. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Snapshot metadata comes directly from stored JSON; discard primitive/array containers instead of spreading them into replacement metadata.
export function writeCircuitBreakerPaused(metadata: unknown, paused: boolean): JobScheduleSnapshot['metadata'] {
  if (!isPlainRecord(metadata)) return { [CIRCUIT_BREAKER_PAUSED_KEY]: paused }
  const next = { ...metadata }
  next[CIRCUIT_BREAKER_PAUSED_KEY] = paused
  return next
}

// oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Only workspace identity is parsed; the rest of the stored template must remain intact when its workspace is reset.
function referencesWorkspace(value: unknown, workspaceId: string): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  const workspace = AgentSessionWorkspaceSourceSchema.safeParse(value.workspace)
  return (
    workspace.success && workspace.data.type === AGENT_WORKSPACE_TYPE.USER && workspace.data.workspaceId === workspaceId
  )
}

function findWorkspaceScheduleReferences(schedules: JobScheduleSnapshot[], workspaceId: string) {
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Referenced templates retain unvalidated handler fields; workspace deletion replaces only their validated workspace reference.
  const references: Array<{ schedule: JobScheduleSnapshot; template: Record<string, unknown> }> = []
  for (const schedule of schedules) {
    if (referencesWorkspace(schedule.jobInputTemplate, workspaceId)) {
      references.push({ schedule, template: schedule.jobInputTemplate })
    }
  }
  return references
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Schedule metadata, queued job inputs and legacy templates supply raw reuse epochs; reject missing or malformed revisions as zero.
export function normalizeTaskSessionReuseRevision(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function readTaskSessionReuse(metadata: JobScheduleSnapshot['metadata'] | undefined): TaskSessionReuse {
  const raw = metadata?.[TASK_REUSE_METADATA_KEY]
  if (!isPlainRecord(raw)) return { enabled: false, revision: 0 }
  const enabled = raw.enabled === true
  return { enabled, revision: normalizeTaskSessionReuseRevision(raw.revision) }
}

/**
 * Merge reuse state back into the full metadata record. Callers must pass the
 * row's current metadata — `JobScheduleService.update` replaces the column
 * wholesale, so a partial write would drop unrelated keys.
 */
export function writeTaskSessionReuse(
  metadata: JobScheduleSnapshot['metadata'] | undefined,
  reuse: TaskSessionReuse
): JobScheduleSnapshot['metadata'] {
  if (!isPlainRecord(metadata)) return { [TASK_REUSE_METADATA_KEY]: reuse }
  const next = { ...metadata }
  next[TASK_REUSE_METADATA_KEY] = reuse
  return next
}

export function isMissedTask(metadata: JobScheduleSnapshot['metadata']): boolean {
  return isPlainRecord(metadata.missed) && metadata.missed.reason === 'agent_archived'
}

export function clearMissedTask(metadata: JobScheduleSnapshot['metadata']): JobScheduleSnapshot['metadata'] {
  const next = { ...metadata }
  delete next.missed
  return next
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

function taskReadModelEffects(
  entityIds: string[],
  kind: 'membership' | 'projection' = 'projection'
): DataApiDataChangeEffect[] {
  return [
    { endpoint: '/agent-tasks', kind, entityIds },
    { endpoint: '/agents/:agentId/tasks', kind, entityIds },
    { endpoint: '/agent-tasks/:taskId', entityIds },
    { endpoint: '/agents/:agentId/tasks/:taskId', entityIds }
  ]
}

export class AgentTaskService {
  getHeartbeatSchedule(agentId: string): JobScheduleSnapshot | null {
    return (
      jobScheduleService.listAll({ type: AGENT_TASK_TYPE }).find((schedule) => {
        const template = normalizeAgentTaskTemplate(schedule.jobInputTemplate)
        return template?.agentId === agentId && template.prompt === HEARTBEAT_PROMPT_SENTINEL
      }) ?? null
    )
  }

  getHeartbeatStatus(agentId: string) {
    const schedule = this.getHeartbeatSchedule(agentId)
    return {
      scheduleEnabled: schedule?.enabled ?? false,
      latestRun: schedule ? (jobService.list({ scheduleId: schedule.id, limit: 1 })[0] ?? null) : null
    }
  }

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

  deleteScheduleTx(tx: DbOrTx, taskId: string): boolean {
    agentSessionService.clearTaskScheduleTx(tx, taskId)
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
    return {
      scheduleIds: schedules.map((schedule) => schedule.id),
      deletedSchedules: state === 'missing' ? schedules : []
    }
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
    if (ids.length === 0) return { scheduleIds: [], deletedSchedules: [] }
    const owners = new Map(
      tx
        .select({
          id: agentTable.id,
          deletedAt: agentTable.deletedAt,
          type: agentTable.type,
          localEnabled: agentProviderBindingTable.enabled
        })
        .from(agentTable)
        .leftJoin(agentProviderBindingTable, eq(agentTable.id, agentProviderBindingTable.agentId))
        .where(inArray(agentTable.id, ids))
        .all()
        .map((row) => [row.id, row])
    )
    const changedIds: string[] = []
    const orphanedSchedules: JobScheduleSnapshot[] = []
    for (const schedule of schedules) {
      const template = schedule.jobInputTemplate
      if (!isPlainRecord(template) || typeof template.agentId !== 'string') continue
      const owner = owners.get(template.agentId)
      const localDisabled = owner?.type === 'local' && owner.localEnabled !== true
      const state = !owner ? 'missing' : owner.deletedAt !== null || localDisabled ? 'trashed' : 'active'
      if (this.transitionOwnerTx(tx, schedule, state, now)) changedIds.push(schedule.id)
      if (state === 'missing') orphanedSchedules.push(schedule)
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
    return { scheduleIds: changedIds, deletedSchedules: orphanedSchedules }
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
  notifyReadModelChange(taskIds: readonly string[], kind: 'membership' | 'projection' = 'projection'): void {
    const entityIds = [...new Set(taskIds)]
    if (entityIds.length === 0) return
    notifyDataApiDataChange([
      ...taskReadModelEffects(entityIds, kind),
      { endpoint: '/agent-workspaces', kind: 'membership' }
    ])
  }

  /** Publish task and run-log projections together: membership on enqueue, projection on state changes. */
  notifyRunChange(taskId: string, jobId: string, kind: 'membership' | 'projection'): void {
    notifyDataApiDataChange([
      ...taskReadModelEffects([taskId]),
      { endpoint: '/agents/:agentId/tasks/:taskId/logs', kind, routeParams: { taskId }, entityIds: [jobId] }
    ])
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

  getTaskById(taskId: string): ScheduledTaskEntity | null {
    const snapshot = jobScheduleService.getById(taskId)
    if (!snapshot || snapshot.type !== AGENT_TASK_TYPE) return null
    const template = normalizeAgentTaskTemplate(snapshot.jobInputTemplate)
    if (!template || !this.getActiveAgentIds([template.agentId]).has(template.agentId)) return null
    if (template.prompt === HEARTBEAT_PROMPT_SENTINEL) return null
    return this.toScheduledTaskEntity(snapshot, agentSessionService.getByTaskScheduleId(snapshot.id)?.id ?? null)
  }

  getTaskDetail(taskId: string): ScheduledTaskListItem | null {
    const task = this.getTaskById(taskId)
    if (!task) return null
    return { ...task, runSummary: this.getRunSummariesByScheduleIds([taskId]).get(taskId) ?? null }
  }

  /**
   * Fetch one task, guarding identity in a single lookup: the row must exist,
   * be an `agent.task` schedule, and belong to `agentId` — the three failure
   * cases are indistinguishable (`null`) on purpose. AgentJobsService relies
   * on this as the ownership/type guard for every by-id command.
   */
  getTask(agentId: string, taskId: string): ScheduledTaskEntity | null {
    const task = this.getTaskById(taskId)
    if (!task || task.agentId !== agentId) return null
    return task
  }

  listTasks(
    agentId: string,
    options: ListOptions & { includeHeartbeat?: boolean } = {}
  ): { tasks: ScheduledTaskEntity[]; total: number; activeTotal: number } {
    return this.queryTasks({ ...options, agentId })
  }

  /** Cross-agent listing for the settings overview — one scan instead of one per agent. */
  listAllTasks(options: ListOptions & { includeHeartbeat?: boolean; status?: ListTasksQuery['status'] } = {}): {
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
    options: ListOptions & { includeHeartbeat?: boolean; agentId?: string; status?: ListTasksQuery['status'] }
  ): {
    tasks: ScheduledTaskEntity[]
    total: number
    activeTotal: number
  } {
    const { agentId, includeHeartbeat = false, limit, offset } = options
    const all = jobScheduleService.listAll({ type: AGENT_TASK_TYPE })

    const candidates = all.filter((s) => {
      const template = normalizeAgentTaskTemplate(s.jobInputTemplate)
      if (!template) return false
      if (agentId !== undefined && template.agentId !== agentId) return false
      if (!includeHeartbeat && template.prompt === HEARTBEAT_PROMPT_SENTINEL) return false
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
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
    )
    const sliced =
      limit !== undefined
        ? offset !== undefined
          ? sorted.slice(offset, offset + limit)
          : sorted.slice(0, limit)
        : sorted

    const sessionIds = agentSessionService.getTaskSessionIdsByScheduleIds(sliced.map((task) => task.id))
    return {
      tasks: sliced.map((s) => this.toScheduledTaskEntity(s, sessionIds.get(s.id) ?? null)),
      total: filtered.length,
      activeTotal: filtered.filter((schedule) => deriveStatus(schedule) === 'active').length
    }
  }

  private getActiveAgentIds(agentIds: readonly string[]): Set<string> {
    const uniqueIds = [...new Set(agentIds)]
    if (uniqueIds.length === 0) return new Set()
    const rows = application
      .get('DbService')
      .getDb()
      .select({ id: agentTable.id })
      .from(agentTable)
      .where(and(inArray(agentTable.id, uniqueIds), isNull(agentTable.deletedAt)))
      .all()
    return new Set(rows.map((row) => row.id))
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

  getTaskLogs(taskId: string, options: ListOptions = {}): { logs: TaskRunLogEntity[]; total: number } {
    const sliced = jobService.list({ scheduleId: taskId, limit: options.limit, offset: options.offset })
    const total = jobService.count({ scheduleId: taskId })

    return {
      logs: sliced.map((j) => this.toTaskRunLogEntity(j)),
      total
    }
  }

  listTaskSessions(
    taskId: string,
    query: Pick<ListAgentSessionsQuery, 'agentId' | 'workspaceId' | 'cursor' | 'limit'>
  ): CursorPaginationResponse<AgentSessionEntity> {
    const task = this.getTaskById(taskId)
    if (!task || (query.agentId !== undefined && query.agentId !== task.agentId)) return { items: [] }
    return agentSessionService.listByCursor({ ...query, scope: 'all-conversations', agentId: task.agentId, taskId })
  }

  listTaskRuns(taskId: string, options: { limit: number; offset?: number }): { runs: TaskRunRecord[]; total: number } {
    const task = this.getTaskById(taskId)
    if (!task) throw DataApiErrorFactory.notFound('Task', taskId)
    const filter = { type: AGENT_TASK_TYPE, scheduleId: taskId }
    const jobs = jobService.list({ ...filter, limit: Math.min(options.limit, 100), offset: options.offset })
    return { runs: this.toTaskRunRecords(task, jobs), total: jobService.count(filter) }
  }

  getTaskRun(taskId: string, runId: string): TaskRunRecord {
    const task = this.getTaskById(taskId)
    if (!task) throw DataApiErrorFactory.notFound('Task', taskId)
    const job = jobService.getById(runId)
    if (!job || job.type !== AGENT_TASK_TYPE || job.scheduleId !== taskId)
      throw DataApiErrorFactory.notFound('Task run', runId)
    return this.toTaskRunRecords(task, [job])[0]
  }

  private toTaskRunRecords(task: ScheduledTaskEntity, jobs: JobSnapshot[]): TaskRunRecord[] {
    const ids = [...new Set(jobs.flatMap((job) => taskRunSessionId(job) ?? []))]
    const readable = new Set(
      ids.length === 0
        ? []
        : agentSessionService
            .listByCursor({ scope: 'all-conversations', agentId: task.agentId, ids, limit: 100 })
            .items.map((session) => session.id)
    )
    return jobs.map((job) => {
      const sessionId = taskRunSessionId(job)
      const output = isPlainRecord(job.output) ? job.output : null
      const kind = output?.kind
      return {
        id: job.id,
        taskId: task.id,
        status: job.status,
        createdAt: job.createdAt,
        scheduledAt: job.scheduledAt,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        cancelRequested: job.cancelRequested,
        error: job.error,
        summary: typeof output?.result === 'string' ? output.result : null,
        outcome: kind === 'executed' || kind === 'skipped' ? kind : 'unknown',
        resultLocation: !sessionId
          ? { kind: 'none' }
          : readable.has(sessionId)
            ? { kind: 'session', sessionId }
            : { kind: 'unavailable' }
      }
    })
  }

  // ------------------------------------------------------------------
  // Mappers (snapshot → entity)
  // ------------------------------------------------------------------

  private toScheduledTaskEntity(snapshot: JobScheduleSnapshot, reuseSessionId: string | null): ScheduledTaskEntity {
    const tmpl = normalizeAgentTaskTemplate(snapshot.jobInputTemplate)
    if (!tmpl) {
      throw DataApiErrorFactory.invalidOperation('read task', 'invalid agent task template')
    }
    const channelRows = agentChannelService.getSubscribedChannels(snapshot.id)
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
      reuseSession: reuse.enabled,
      reuseSessionId: reuse.enabled ? reuseSessionId : null,
      channelIds: channelRows.map((c) => c.id),
      nextRun: snapshot.nextRun,
      lastRun: snapshot.lastRun,
      enabled: snapshot.enabled,
      status: deriveStatus(snapshot),
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt
    }
  }

  private toTaskRunLogEntity(job: JobSnapshot): TaskRunLogEntity {
    const output = job.output
    const sessionId = taskRunSessionId(job)
    const startedAt = job.startedAt ?? job.scheduledAt
    // A cancel-requested row's fate is sealed (live cancel and startup recovery
    // both end it as cancelled) — show the outcome before the row settles.
    const provisionalCancel = job.cancelRequested && !job.finishedAt

    // Queued jobs are already in flight. Completed jobs can also record a skipped outcome.
    const status: TaskRunLogEntity['status'] = provisionalCancel
      ? 'cancelled'
      : job.status === 'pending' || job.status === 'delayed'
        ? 'running'
        : job.status === 'completed' && isPlainRecord(output) && output.kind === 'skipped'
          ? 'skipped'
          : job.status

    // Cancelled runs end at the cancel-request time — recovery stamps finishedAt
    // at sweep time, up to a process lifetime after the run actually stopped.
    const endIso = status === 'cancelled' ? (job.cancelRequestedAt ?? job.finishedAt) : job.finishedAt
    // NaN (never started / unfinished / corrupt row) flows through the
    // isFinite check as durationMs = null — no duration, not queue-wait time.
    const startedMs = job.startedAt ? Date.parse(job.startedAt) : NaN
    const endMs = endIso ? Date.parse(endIso) : NaN
    const durationMs = Number.isFinite(endMs - startedMs) ? Math.max(0, endMs - startedMs) : null

    return {
      id: job.id,
      scheduleId: job.scheduleId ?? '',
      sessionId,
      startedAt,
      durationMs,
      status,
      result:
        isPlainRecord(output) && typeof output.result === 'string'
          ? output.result
          : output != null
            ? JSON.stringify(output)
            : null,
      error: job.error?.message ?? null
    }
  }
}

export const agentTaskService = new AgentTaskService()
registerDataService('AgentTaskService', agentTaskService)

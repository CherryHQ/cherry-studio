import type { CallToolResult } from '@modelcontextprotocol/client'
import * as z from 'zod'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import type { JobRow } from '@data/db/schemas/job'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { JOB_PROGRESS_KEY_PREFIX } from '@main/core/job/types'
import type { JobScheduleSnapshot, JobSnapshot } from '@shared/data/api/schemas/jobs'
import {
  MCP_EVENTS_CIRCUIT_BREAKER_LIMIT,
  McpEventDeliveryModeSchema,
  McpEventSubscriptionLifecycleSchema,
  McpEventSubscriptionReasonCodeSchema
} from '@shared/types/mcpEvents'
import type {
  McpEventDeliveryMode,
  McpEventPermissionProfile,
  McpEventSubscriptionLifecycle,
  McpEventSubscriptionReasonCode,
  McpEventSubscriptionScope,
  McpEventSubscriptionStatus,
  McpEventSubscriptionSummary
} from '@shared/types/mcpEvents'
import type { McpTaskDetail, McpTaskStatus, McpTaskSummary } from '@shared/types/mcpTasks'

export const MCP_TASK_JOB_TYPE = 'mcp.task' as const
export const MCP_EVENT_SCHEDULE_TYPE = 'mcp.event' as const
export const MCP_EVENT_TRIGGER_DRIVER = 'mcp_event' as const

export const CHERRY_INTERNAL_EVENTS_SERVER_ID = 'cherry-tools' as const
export const CHERRY_INTERNAL_EVENTS_SERVER_KEY = 'internal:cherry-tools:1' as const

export interface McpTaskJobInput {
  serverId: string
  serverName: string
  serverKey: string
  remoteTaskId: string
  toolName: string
  agentId: string | null
  sessionId: string | null
  topicId: string | null
  ttlMs: number | null
}

export interface McpTaskJobMetadata extends Record<string, unknown> {
  taskStatus: McpTaskStatus
  statusMessage: string | null
  pollIntervalMs: number | null
  expiresAt: number | null
  pendingInputRequests: Record<string, unknown> | null
  fulfilledInputKeys?: Record<string, string> | null
  questionDigest: string | null
  errorText: string | null
  detached: boolean
  inProcess?: boolean
  cancelRequestedAt: number | null
  pendingWakeStatus: string | null
  wakeSentAt: number | null
  lastWokeStatus: string | null
  lastRemoteUpdatedAtMs?: number | null
}

export interface McpTaskRecord {
  id: string
  serverId: string
  serverName: string
  serverKey: string
  remoteTaskId: string
  toolName: string
  agentId: string | null
  sessionId: string | null
  topicId: string | null
  status: McpTaskStatus
  statusMessage: string | null
  pollIntervalMs: number | null
  ttlMs: number | null
  expiresAt: number | null
  pendingInputRequests: Record<string, unknown> | null
  fulfilledInputKeys: Record<string, string> | null
  questionDigest: string | null
  result: CallToolResult | null
  errorText: string | null
  detached: boolean
  inProcess: boolean
  cancelRequestedAt: number | null
  pendingWakeStatus: string | null
  wakeSentAt: number | null
  lastWokeStatus: string | null
  lastRemoteUpdatedAtMs: number | null
  createdAt: number
  updatedAt: number
}

export interface McpEventPendingBatch {
  events: Array<{ eventId: string; timestamp?: string; data?: unknown }>
  truncated: boolean
}

export const McpEventTriggerConfigSchema = z.strictObject({
  serverId: z.string().min(1),
  eventName: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
  deliveryMode: McpEventDeliveryModeSchema,
  supportedDeliveryModes: z.array(McpEventDeliveryModeSchema).min(1).optional(),
  lifecycle: McpEventSubscriptionLifecycleSchema,
  expiresAt: z.number().int().nonnegative().nullable().optional(),
  debounceMs: z.number().int().min(0).default(3_000)
})
export type McpEventTriggerConfig = z.infer<typeof McpEventTriggerConfigSchema>

export interface McpEventScheduleTemplate {
  scope: McpEventSubscriptionScope
  agentId: string
  sessionId: string | null
  serverName: string
  instruction: string
  reuseSession: boolean
  permissionProfile: McpEventPermissionProfile
}

export interface McpEventScheduleMetadata extends Record<string, unknown> {
  status: McpEventSubscriptionStatus
  lastError: string | null
  lastErrorCode?: McpEventSubscriptionReasonCode | null
  consecutiveAutoFires: number
  serverKey: string
  cursor: string | null
  recentEventIds: string[]
  pendingBatch: McpEventPendingBatch | null
}

export interface ProjectedMcpEventRecord {
  id: string
  scope: McpEventSubscriptionScope
  agentId: string
  sessionId: string | null
  serverId: string
  serverName: string
  serverKey: string
  eventName: string
  arguments: Record<string, unknown> | null
  deliveryMode: McpEventDeliveryMode
  supportedDeliveryModes: McpEventDeliveryMode[]
  lifecycle: McpEventSubscriptionLifecycle
  expiresAt: number | null
  debounceMs: number
  instruction: string
  reuseSession: boolean
  permissionProfile: McpEventPermissionProfile
  cursor: string | null
  recentEventIds: string[]
  pendingBatch: McpEventPendingBatch | null
  consecutiveAutoFires: number
  status: McpEventSubscriptionStatus
  lastError: string | null
  lastErrorCode: McpEventSubscriptionReasonCode | null
  lastFiredAt: number | null
  createdAt: number
  updatedAt: number
}

function toTimestampMs(value: number | string | null | undefined): number {
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

export function isTerminalMcpTaskStatus(status: McpTaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}

export function extractMcpTaskJobMetadata(job: Pick<JobSnapshot | JobRow, 'metadata'>): McpTaskJobMetadata {
  const raw =
    job.metadata && typeof job.metadata === 'object' && !Array.isArray(job.metadata)
      ? (job.metadata as Partial<McpTaskJobMetadata>)
      : {}
  let fulfilledInputKeys: Record<string, string> | null = null
  if (raw.fulfilledInputKeys && typeof raw.fulfilledInputKeys === 'object' && !Array.isArray(raw.fulfilledInputKeys)) {
    const parsed: Record<string, string> = {}
    for (const [key, value] of Object.entries(raw.fulfilledInputKeys)) {
      if (typeof value === 'string') parsed[key] = value
    }
    if (Object.keys(parsed).length > 0) {
      fulfilledInputKeys = parsed
    }
  }
  return {
    taskStatus:
      raw.taskStatus === 'input_required' ||
      raw.taskStatus === 'completed' ||
      raw.taskStatus === 'failed' ||
      raw.taskStatus === 'cancelled'
        ? raw.taskStatus
        : 'working',
    statusMessage: typeof raw.statusMessage === 'string' ? raw.statusMessage : null,
    pollIntervalMs: typeof raw.pollIntervalMs === 'number' ? raw.pollIntervalMs : null,
    expiresAt: typeof raw.expiresAt === 'number' ? raw.expiresAt : null,
    pendingInputRequests:
      raw.pendingInputRequests &&
      typeof raw.pendingInputRequests === 'object' &&
      !Array.isArray(raw.pendingInputRequests)
        ? raw.pendingInputRequests
        : null,
    fulfilledInputKeys,
    questionDigest: typeof raw.questionDigest === 'string' ? raw.questionDigest : null,
    errorText: typeof raw.errorText === 'string' ? raw.errorText : null,
    detached: raw.detached === true,
    inProcess: raw.inProcess === true,
    cancelRequestedAt: typeof raw.cancelRequestedAt === 'number' ? raw.cancelRequestedAt : null,
    pendingWakeStatus: typeof raw.pendingWakeStatus === 'string' ? raw.pendingWakeStatus : null,
    wakeSentAt: typeof raw.wakeSentAt === 'number' ? raw.wakeSentAt : null,
    lastWokeStatus: typeof raw.lastWokeStatus === 'string' ? raw.lastWokeStatus : null,
    lastRemoteUpdatedAtMs:
      typeof raw.lastRemoteUpdatedAtMs === 'number' && Number.isFinite(raw.lastRemoteUpdatedAtMs)
        ? raw.lastRemoteUpdatedAtMs
        : null
  }
}

export function jobToMcpTaskRecord(
  job: JobSnapshot | JobRow,
  cachedStatusMessage?: string | null
): McpTaskRecord | null {
  if (job.type !== MCP_TASK_JOB_TYPE || !job.input || typeof job.input !== 'object' || Array.isArray(job.input)) {
    return null
  }
  const input = job.input as Partial<McpTaskJobInput>
  if (
    typeof input.serverId !== 'string' ||
    typeof input.serverName !== 'string' ||
    typeof input.serverKey !== 'string' ||
    typeof input.remoteTaskId !== 'string' ||
    typeof input.toolName !== 'string'
  ) {
    return null
  }

  const meta = extractMcpTaskJobMetadata(job)
  const status: McpTaskStatus =
    job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled'
      ? job.status
      : meta.taskStatus === 'input_required'
        ? 'input_required'
        : 'working'

  const cancelRequestedAt =
    meta.cancelRequestedAt ?? (job.cancelRequestedAt != null ? toTimestampMs(job.cancelRequestedAt) : null)

  const errorText =
    meta.errorText ??
    (job.error && typeof job.error === 'object' && 'message' in job.error && typeof job.error.message === 'string'
      ? job.error.message
      : null)

  return {
    id: job.id,
    serverId: input.serverId,
    serverName: input.serverName,
    serverKey: input.serverKey,
    remoteTaskId: input.remoteTaskId,
    toolName: input.toolName,
    agentId: typeof input.agentId === 'string' ? input.agentId : null,
    sessionId: typeof input.sessionId === 'string' ? input.sessionId : null,
    topicId: typeof input.topicId === 'string' ? input.topicId : null,
    status,
    statusMessage: cachedStatusMessage !== undefined ? cachedStatusMessage : meta.statusMessage,
    pollIntervalMs: meta.pollIntervalMs,
    ttlMs: typeof input.ttlMs === 'number' ? input.ttlMs : null,
    expiresAt: meta.expiresAt,
    pendingInputRequests: meta.pendingInputRequests,
    fulfilledInputKeys: meta.fulfilledInputKeys ?? null,
    questionDigest: meta.questionDigest,
    result: job.output && typeof job.output === 'object' ? (job.output as CallToolResult) : null,
    errorText,
    detached: meta.detached,
    inProcess: meta.inProcess === true,
    cancelRequestedAt,
    pendingWakeStatus: meta.pendingWakeStatus,
    wakeSentAt: meta.wakeSentAt,
    lastWokeStatus: meta.lastWokeStatus,
    lastRemoteUpdatedAtMs: meta.lastRemoteUpdatedAtMs ?? null,
    createdAt: toTimestampMs(job.createdAt),
    updatedAt: toTimestampMs(job.updatedAt)
  }
}

export function rowToMcpTaskSummary(row: McpTaskRecord): McpTaskSummary {
  return {
    id: row.id,
    serverId: row.serverId,
    serverName: row.serverName,
    remoteTaskId: row.remoteTaskId,
    toolName: row.toolName,
    agentId: row.agentId,
    sessionId: row.sessionId,
    topicId: row.topicId,
    status: row.status,
    statusMessage: row.statusMessage,
    pollIntervalMs: row.pollIntervalMs,
    ttlMs: row.ttlMs,
    expiresAt: row.expiresAt,
    detached: row.detached,
    questionDigest: row.questionDigest,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

export function rowToMcpTaskDetail(row: McpTaskRecord): McpTaskDetail {
  return {
    ...rowToMcpTaskSummary(row),
    pendingInputRequests: row.pendingInputRequests,
    result: row.result,
    errorText: row.errorText
  }
}

function parsePendingBatch(raw: unknown): McpEventPendingBatch | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as { events?: unknown; truncated?: unknown }
  if (!Array.isArray(obj.events) || typeof obj.truncated !== 'boolean') return null
  const events: McpEventPendingBatch['events'] = []
  for (const item of obj.events) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as { eventId?: unknown; timestamp?: unknown; data?: unknown }
    if (typeof entry.eventId !== 'string') continue
    events.push({
      eventId: entry.eventId,
      ...(typeof entry.timestamp === 'string' ? { timestamp: entry.timestamp } : {}),
      ...(entry.data !== undefined ? { data: entry.data } : {})
    })
  }
  return { events, truncated: obj.truncated }
}

const LEGACY_CIRCUIT_BREAKER_MESSAGE = `Circuit breaker opened after ${MCP_EVENTS_CIRCUIT_BREAKER_LIMIT} consecutive unattended fires`

function legacyReasonCode(status: McpEventSubscriptionStatus, message: string): McpEventSubscriptionReasonCode | null {
  if (status === 'circuit_open') {
    return message === LEGACY_CIRCUIT_BREAKER_MESSAGE ? 'circuit_breaker' : null
  }
  if (status === 'paused') {
    switch (message) {
      case 'Paused via global Kill Switch':
        return 'kill_switch'
      case 'MCP server disabled, removed, or reconfigured; subscription paused':
      case 'MCP server was disabled, removed, or reconfigured; subscription paused and cursor cleared':
        return 'server_changed'
      default:
        return null
    }
  }
  return null
}

export function readMcpEventScheduleMetadata(
  schedule: Pick<JobScheduleSnapshot, 'enabled' | 'metadata'>
): McpEventScheduleMetadata {
  const raw =
    schedule.metadata && typeof schedule.metadata === 'object' && !Array.isArray(schedule.metadata)
      ? (schedule.metadata as Partial<McpEventScheduleMetadata>)
      : {}
  const status: McpEventSubscriptionStatus =
    raw.status === 'active' ||
    raw.status === 'paused' ||
    raw.status === 'circuit_open' ||
    raw.status === 'error' ||
    raw.status === 'completed'
      ? raw.status
      : schedule.enabled
        ? 'active'
        : 'paused'
  const lastError = typeof raw.lastError === 'string' ? raw.lastError : null
  // Explicit null marks raw errors, even if a provider repeats a legacy built-in message.
  let lastErrorCode: McpEventSubscriptionReasonCode | null = null
  if (raw.lastErrorCode != null) {
    lastErrorCode = McpEventSubscriptionReasonCodeSchema.safeParse(raw.lastErrorCode).data ?? null
  } else if (raw.lastErrorCode === undefined && lastError !== null) {
    lastErrorCode = legacyReasonCode(status, lastError)
  }
  return {
    status,
    lastErrorCode,
    lastError: lastErrorCode ? null : lastError,
    consecutiveAutoFires:
      typeof raw.consecutiveAutoFires === 'number' && Number.isFinite(raw.consecutiveAutoFires)
        ? raw.consecutiveAutoFires
        : 0,
    serverKey: typeof raw.serverKey === 'string' ? raw.serverKey : '',
    cursor: typeof raw.cursor === 'string' ? raw.cursor : null,
    recentEventIds: Array.isArray(raw.recentEventIds)
      ? raw.recentEventIds.filter((id): id is string => typeof id === 'string')
      : [],
    pendingBatch: parsePendingBatch(raw.pendingBatch)
  }
}

export function readMcpEventScheduleTemplate(raw: unknown): McpEventScheduleTemplate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const tmpl = raw as Partial<McpEventScheduleTemplate>
  if (typeof tmpl.agentId !== 'string' || typeof tmpl.instruction !== 'string') return null
  return {
    scope: tmpl.scope === 'agent' ? 'agent' : 'session',
    agentId: tmpl.agentId,
    sessionId: typeof tmpl.sessionId === 'string' ? tmpl.sessionId : null,
    serverName: typeof tmpl.serverName === 'string' ? tmpl.serverName : '',
    instruction: tmpl.instruction,
    reuseSession: tmpl.reuseSession === true,
    permissionProfile: tmpl.permissionProfile === 'elevated' ? 'elevated' : 'readonly_notify'
  }
}

export function parseMcpEventTriggerConfig(trigger: JobScheduleSnapshot['trigger']): McpEventTriggerConfig | null {
  if (trigger.kind !== 'external' || trigger.driver !== MCP_EVENT_TRIGGER_DRIVER) return null
  const parsed = McpEventTriggerConfigSchema.safeParse(trigger.config)
  return parsed.success ? parsed.data : null
}

export function projectMcpEventRecord(schedule: JobScheduleSnapshot): ProjectedMcpEventRecord | null {
  if (schedule.type !== MCP_EVENT_SCHEDULE_TYPE) return null
  const config = parseMcpEventTriggerConfig(schedule.trigger)
  if (!config) return null
  const tmpl = readMcpEventScheduleTemplate(schedule.jobInputTemplate)
  if (!tmpl) return null
  const meta = readMcpEventScheduleMetadata(schedule)
  const isInternal = config.serverId === CHERRY_INTERNAL_EVENTS_SERVER_ID
  const supportedModes = config.supportedDeliveryModes?.length ? config.supportedDeliveryModes : [config.deliveryMode]

  return {
    id: schedule.id,
    scope: tmpl.scope,
    agentId: tmpl.agentId,
    sessionId: tmpl.sessionId,
    serverId: config.serverId,
    serverName: tmpl.serverName || config.serverId,
    serverKey: meta.serverKey || (isInternal ? CHERRY_INTERNAL_EVENTS_SERVER_KEY : ''),
    eventName: config.eventName,
    arguments: config.arguments ?? null,
    deliveryMode: config.deliveryMode,
    supportedDeliveryModes: supportedModes,
    lifecycle: config.lifecycle,
    expiresAt: config.expiresAt ?? null,
    debounceMs: config.debounceMs,
    instruction: tmpl.instruction,
    reuseSession: tmpl.reuseSession,
    permissionProfile: tmpl.permissionProfile,
    cursor: meta.cursor,
    recentEventIds: meta.recentEventIds,
    pendingBatch: meta.pendingBatch,
    consecutiveAutoFires: meta.consecutiveAutoFires,
    status: meta.status,
    lastError: meta.lastError,
    lastErrorCode: meta.lastErrorCode ?? null,
    lastFiredAt: schedule.lastRun ? Date.parse(schedule.lastRun) : null,
    createdAt: Date.parse(schedule.createdAt),
    updatedAt: Date.parse(schedule.updatedAt)
  }
}

export function eventRecordToSummary(record: ProjectedMcpEventRecord): McpEventSubscriptionSummary {
  return {
    id: record.id,
    scope: record.scope,
    agentId: record.agentId,
    sessionId: record.sessionId,
    serverId: record.serverId,
    serverName: record.serverName,
    eventName: record.eventName,
    deliveryMode: record.deliveryMode,
    lifecycle: record.lifecycle,
    expiresAt: record.expiresAt,
    debounceMs: record.debounceMs,
    instruction: record.instruction,
    reuseSession: record.reuseSession,
    permissionProfile: record.permissionProfile,
    consecutiveAutoFires: record.consecutiveAutoFires,
    status: record.status,
    lastError: record.lastError,
    lastErrorCode: record.lastErrorCode,
    lastFiredAt: record.lastFiredAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  }
}

function readCachedTaskStatusMessage(taskId: string): string | null | undefined {
  try {
    const cache = application.get('CacheService')
    const progress = cache.getShared(`${JOB_PROGRESS_KEY_PREFIX}${taskId}`) as
      | { detail?: { statusMessage?: unknown } }
      | undefined
    const msg = progress?.detail?.statusMessage
    return typeof msg === 'string' || msg === null ? msg : undefined
  } catch {
    return undefined
  }
}

/**
 * Pure DataApi read models and invalidation publishers for MCP Tasks and MCP
 * Event Subscriptions backed by `job` and `job_schedule`.
 */
export class McpAutomationReadService {
  listTasks(filter?: {
    sessionId?: string
    topicId?: string
    status?: McpTaskStatus
    includeTerminal?: boolean
  }): McpTaskSummary[] {
    const snapshots = filter?.includeTerminal
      ? jobService.list({ type: MCP_TASK_JOB_TYPE })
      : jobService.getActiveByType(MCP_TASK_JOB_TYPE)

    const summaries: McpTaskSummary[] = []
    for (const job of snapshots) {
      const record = jobToMcpTaskRecord(job, readCachedTaskStatusMessage(job.id))
      if (!record) continue
      if (filter?.sessionId !== undefined && record.sessionId !== filter.sessionId) continue
      if (filter?.topicId !== undefined && record.topicId !== filter.topicId) continue
      if (filter?.status !== undefined && record.status !== filter.status) continue
      if (!filter?.includeTerminal && filter?.status === undefined && isTerminalMcpTaskStatus(record.status)) continue
      summaries.push(rowToMcpTaskSummary(record))
    }

    summaries.sort((a, b) => b.updatedAt - a.updatedAt)
    return summaries
  }

  getTask(taskId: string, opts?: { sessionId?: string }): McpTaskDetail | null {
    const snap = jobService.getById(taskId)
    if (!snap) return null
    const record = jobToMcpTaskRecord(snap, readCachedTaskStatusMessage(taskId))
    if (!record) return null
    if (opts?.sessionId !== undefined && record.sessionId !== opts.sessionId) return null
    return rowToMcpTaskDetail(record)
  }

  listEventSubscriptions(filter?: {
    agentId?: string
    sessionId?: string
    status?: McpEventSubscriptionStatus
  }): McpEventSubscriptionSummary[] {
    const schedules = jobScheduleService.listAll({ type: MCP_EVENT_SCHEDULE_TYPE })
    return schedules
      .map(projectMcpEventRecord)
      .filter((record): record is ProjectedMcpEventRecord => record !== null)
      .filter((record) => {
        if (filter?.agentId !== undefined && record.agentId !== filter.agentId) return false
        if (filter?.sessionId !== undefined && record.sessionId !== filter.sessionId) return false
        if (filter?.status !== undefined && record.status !== filter.status) return false
        return true
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(eventRecordToSummary)
  }

  notifyTaskChanged(taskId: string): void {
    notifyDataApiDataChange([
      { endpoint: '/mcp-tasks', kind: 'membership', entityIds: [taskId] },
      { endpoint: '/mcp-tasks/:id', routeParams: { id: taskId }, entityIds: [taskId] }
    ])
  }

  notifyEventSubscriptionChanged(subscriptionId: string): void {
    notifyDataApiDataChange([{ endpoint: '/mcp-event-subscriptions', kind: 'membership', entityIds: [subscriptionId] }])
  }
}

export const mcpAutomationReadService = new McpAutomationReadService()

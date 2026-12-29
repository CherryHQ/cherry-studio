/**
 * Agent task run audit domain schema definitions.
 *
 * One record per run of a scheduled agent task, including fires that never
 * started (missed, skipped, coalesced). Records outlive `job` row collection.
 */

import * as z from 'zod'

/** What started the run. A `missed` record stands for fires that never ran. */
export const AGENT_TASK_RUN_TRIGGERS = ['schedule', 'catch-up', 'manual', 'missed'] as const
export const AgentTaskRunTriggerSchema = z.enum(AGENT_TASK_RUN_TRIGGERS)
export type AgentTaskRunTrigger = z.infer<typeof AgentTaskRunTriggerSchema>

export const AGENT_TASK_RUN_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'skipped',
  'missed',
  'coalesced'
] as const
export const AgentTaskRunStatusSchema = z.enum(AGENT_TASK_RUN_STATUSES)
export type AgentTaskRunStatus = z.infer<typeof AgentTaskRunStatusSchema>

export const ACTIVE_AGENT_TASK_RUN_STATUSES = ['queued', 'running'] as const satisfies readonly AgentTaskRunStatus[]

export const isActiveAgentTaskRunStatus = (status: AgentTaskRunStatus): boolean =>
  (ACTIVE_AGENT_TASK_RUN_STATUSES as readonly AgentTaskRunStatus[]).includes(status)

/** The skip reason a run of a task gets while another run of that task is running. */
export const AGENT_TASK_RUN_COALESCED_REASON = 'run-in-progress'

/** The failure reason a run gets when it reaches its configured maximum execution time. */
export const AGENT_TASK_RUN_TIMEOUT_REASON = 'timeout'

const AGENT_TASK_TIMEOUT_ERROR_RE = /^Task timed out after (\d+(?:\.\d+)?) minute\(s\)$/

/** Extracts the configured minute limit from a per-task timeout error string, if present. */
export function parseAgentTaskTimeoutMinutes(message: string | null | undefined): number | undefined {
  if (!message) return undefined
  const match = AGENT_TASK_TIMEOUT_ERROR_RE.exec(message.trim())
  if (!match) return undefined
  const minutes = Number(match[1])
  return Number.isFinite(minutes) && minutes > 0 ? minutes : undefined
}

/**
 * Delivery state of the run's report: `pending` from acceptance until its relay turn settles,
 * `relay-failed` when that turn failed, and `undelivered` when the report could not be accepted,
 * which leaves the run session holding its only copy.
 */
export const AGENT_TASK_RUN_REPORT_STATES = ['none', 'pending', 'relayed', 'relay-failed', 'undelivered'] as const
export const AgentTaskRunReportStateSchema = z.enum(AGENT_TASK_RUN_REPORT_STATES)
export type AgentTaskRunReportState = z.infer<typeof AgentTaskRunReportStateSchema>

/**
 * Run list filters of the scheduled tasks page: `completed` keeps completed runs whether or not they
 * sent a message, `problems` keeps runs that failed, were interrupted or were missed.
 */
export const AGENT_TASK_RUN_FILTERS = ['all', 'completed', 'problems'] as const
export const AgentTaskRunFilterSchema = z.enum(AGENT_TASK_RUN_FILTERS)
export type AgentTaskRunFilter = z.infer<typeof AgentTaskRunFilterSchema>

export const AGENT_TASK_RUN_PROBLEM_STATUSES = [
  'failed',
  'interrupted',
  'missed'
] as const satisfies readonly AgentTaskRunStatus[]

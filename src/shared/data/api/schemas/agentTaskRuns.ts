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

/** Where an existing-session run's context came from. */
export const AGENT_TASK_RUN_CONTEXT_SOURCES = ['fork', 'fresh'] as const
export const AgentTaskRunContextSourceSchema = z.enum(AGENT_TASK_RUN_CONTEXT_SOURCES)
export type AgentTaskRunContextSource = z.infer<typeof AgentTaskRunContextSourceSchema>

/** Why an existing-session run started from empty context instead of a fork of its conversation. */
export const AGENT_TASK_RUN_FRESH_REASONS = ['runtime-unsupported', 'no-forkable-reply', 'fork-failed'] as const
export type AgentTaskRunFreshReason = (typeof AGENT_TASK_RUN_FRESH_REASONS)[number]

/** Where an existing-session run's context came from; a new-session run has none. */
export type AgentTaskRunContext = { source: 'fork' } | { source: 'fresh'; reason: AgentTaskRunFreshReason }

/** The skip reason a run of a task gets while another run of that task is running. */
export const AGENT_TASK_RUN_COALESCED_REASON = 'run-in-progress'

/**
 * Delivery state of the run's report: `pending` from acceptance until its relay turn settles,
 * `relay-failed` when that turn failed, and `undelivered` when the report could not be accepted,
 * which leaves the run session holding its only copy.
 */
export const AGENT_TASK_RUN_REPORT_STATES = ['none', 'pending', 'relayed', 'relay-failed', 'undelivered'] as const
export const AgentTaskRunReportStateSchema = z.enum(AGENT_TASK_RUN_REPORT_STATES)
export type AgentTaskRunReportState = z.infer<typeof AgentTaskRunReportStateSchema>

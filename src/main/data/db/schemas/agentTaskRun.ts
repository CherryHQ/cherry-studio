import { desc, sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import {
  AGENT_TASK_RUN_REPORT_STATES,
  AGENT_TASK_RUN_STATUSES,
  AGENT_TASK_RUN_TRIGGERS
} from '@shared/data/api/schemas/agentTaskRuns'

import { createUpdateTimestamps, uuidPrimaryKeyOrdered } from './_columnHelpers'
import { agentSessionTable } from './agentSession'
import { agentSessionMessageTable } from './agentSessionMessage'
import { jobScheduleTable } from './job'

/** Where an existing-session run's context came from. */
export const AGENT_TASK_RUN_CONTEXT_SOURCES = ['fork', 'fresh'] as const
export type AgentTaskRunContextSource = (typeof AGENT_TASK_RUN_CONTEXT_SOURCES)[number]

/** Why an existing-session run started from empty context instead of a fork of its conversation. */
export const AGENT_TASK_RUN_FRESH_REASONS = ['runtime-unsupported', 'no-forkable-reply', 'fork-failed'] as const
export type AgentTaskRunFreshReason = (typeof AGENT_TASK_RUN_FRESH_REASONS)[number]

/** Where an existing-session run's context came from; a new-session run has none. */
export type AgentTaskRunContext = { source: 'fork' } | { source: 'fresh'; reason: AgentTaskRunFreshReason }

export type ManagedPlanDelivery = (
  | { kind: 'requested'; text: string; attachments: string[]; callId: string }
  | { kind: 'no-change' | 'unable'; callId: string }
  | { kind: 'automatic' | 'reminder'; text: string; attachments: string[] }
) & { publication?: { sourceId: string; workspaceId?: string; at: number } }

const sqlEnumValues = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ')

/**
 * Audit record of one scheduled agent task run, owned by the Agent task
 * domain. Unlike `job` rows it survives terminal-state GC, and it also records
 * fires that never produced a job (missed fires). A run with a job uses the
 * job id as its own id, so run ids stay stable across every read model.
 */
export const agentTaskRunTable = sqliteTable(
  'agent_task_run',
  {
    id: uuidPrimaryKeyOrdered(),
    taskId: text()
      .notNull()
      .references(() => jobScheduleTable.id, { onDelete: 'cascade' }),
    agentId: text().notNull(),
    // Soft reference: job rows are collected, the audit row is not.
    jobId: text(),
    trigger: text({ enum: AGENT_TASK_RUN_TRIGGERS }).notNull(),
    status: text({ enum: AGENT_TASK_RUN_STATUSES }).notNull(),
    reasonCode: text(),
    reason: text(),
    missedCount: integer(),
    lastFireAt: integer(),
    // Planned fire time; for a missed record, the time the miss was detected.
    scheduledAt: integer().notNull(),
    planRevision: integer(),
    operationId: text(),
    operationKind: text({ enum: ['initialize', 'manual'] }),
    handoffAt: integer(),
    targetSessionId: text(),
    inputMessageId: text(),
    assistantMessageId: text(),
    executionStartedAt: integer(),
    resultRef: text(),
    requestedDelivery: text({ mode: 'json' }).$type<ManagedPlanDelivery>(),
    localPublicationId: text(),
    // A deleted private input must not make this settled run eligible for another owner wake.
    ownerAwarenessInputId: text(),
    workRef: text(),
    observationRef: text(),
    observedAt: integer(),
    startedAt: integer(),
    finishedAt: integer(),
    runSessionId: text().references(() => agentSessionTable.id, { onDelete: 'set null' }),
    contextSource: text({ enum: AGENT_TASK_RUN_CONTEXT_SOURCES }),
    contextReason: text({ enum: AGENT_TASK_RUN_FRESH_REASONS }),
    report: text({ enum: AGENT_TASK_RUN_REPORT_STATES }).notNull().default('none'),
    reportSessionId: text().references(() => agentSessionTable.id, { onDelete: 'set null' }),
    reportMessageId: text().references(() => agentSessionMessageTable.id, { onDelete: 'set null' }),
    summary: text(),
    ...createUpdateTimestamps
  },
  (t) => [
    uniqueIndex('agent_task_run_managed_occurrence_uq')
      .on(t.taskId, t.planRevision, t.scheduledAt)
      .where(sql`${t.planRevision} IS NOT NULL AND ${t.operationId} IS NULL`),
    uniqueIndex('agent_task_run_managed_operation_uq')
      .on(t.taskId, t.operationId)
      .where(sql`${t.planRevision} IS NOT NULL AND ${t.operationId} IS NOT NULL`),
    index('agent_task_run_target_status_idx')
      .on(t.targetSessionId, t.status)
      .where(sql`${t.targetSessionId} IS NOT NULL`),
    index('agent_task_run_owner_awareness_idx')
      .on(t.ownerAwarenessInputId)
      .where(sql`${t.ownerAwarenessInputId} IS NOT NULL`),
    uniqueIndex('agent_task_run_managed_reply_uq')
      .on(t.assistantMessageId)
      .where(sql`${t.assistantMessageId} IS NOT NULL`),
    index('agent_task_run_task_scheduled_at_idx').on(t.taskId, t.scheduledAt),
    index('agent_task_run_agent_scheduled_at_idx').on(t.agentId, t.scheduledAt),
    index('agent_task_run_scheduled_at_idx').on(t.scheduledAt),
    index('agent_task_run_status_scheduled_id_idx').on(t.status, desc(t.scheduledAt), desc(t.id)),
    index('agent_task_run_finished_at_idx').on(t.finishedAt),
    index('agent_task_run_run_session_idx').on(t.runSessionId),
    index('agent_task_run_report_session_idx').on(t.reportSessionId),
    index('agent_task_run_report_message_idx').on(t.reportMessageId),
    check('agent_task_run_trigger_check', sql`${t.trigger} IN (${sql.raw(sqlEnumValues(AGENT_TASK_RUN_TRIGGERS))})`),
    check('agent_task_run_status_check', sql`${t.status} IN (${sql.raw(sqlEnumValues(AGENT_TASK_RUN_STATUSES))})`),
    check(
      'agent_task_run_context_source_check',
      sql`${t.contextSource} IN (${sql.raw(sqlEnumValues(AGENT_TASK_RUN_CONTEXT_SOURCES))})`
    ),
    check('agent_task_run_report_check', sql`${t.report} IN (${sql.raw(sqlEnumValues(AGENT_TASK_RUN_REPORT_STATES))})`)
  ]
)

export type AgentTaskRunRow = typeof agentTaskRunTable.$inferSelect
export type InsertAgentTaskRunRow = typeof agentTaskRunTable.$inferInsert

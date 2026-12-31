import { sql } from 'drizzle-orm'
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'
import { agentSessionTable } from './agentSession'
import { jobScheduleTable } from './job'

/**
 * Agent task – conversation junction table, owned by the Agent task domain.
 *
 * A row links a scheduled Agent task to a conversation while it is bound
 * (`isBound`) or after the task has delivered a report or run directly inside it
 * (`hasDelivered`). Unbinding clears `isBound` when `hasDelivered` is set and
 * deletes the row otherwise, so never-used bindings leave no stale link behind.
 * A task binds at most one conversation; a conversation can be bound by several
 * tasks. Both sides CASCADE.
 */
export const agentTaskConversationTable = sqliteTable(
  'agent_task_conversation',
  {
    taskId: text()
      .notNull()
      .references(() => jobScheduleTable.id, { onDelete: 'cascade' }),
    sessionId: text()
      .notNull()
      .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
    /** Whether this is the task's bound conversation: its runs fork it and report into it. */
    isBound: integer({ mode: 'boolean' }).notNull().default(false),
    /** Whether the task has delivered a report into or run directly inside this conversation. */
    hasDelivered: integer({ mode: 'boolean' }).notNull().default(false),
    ...createUpdateTimestamps
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.sessionId] }),
    check('agent_task_conversation_active_check', sql`${t.isBound} = 1 OR ${t.hasDelivered} = 1`),
    uniqueIndex('agent_task_conversation_bound_uq')
      .on(t.taskId)
      .where(sql`${t.isBound} = 1`),
    index('agent_task_conversation_session_idx').on(t.sessionId)
  ]
)

export type AgentTaskConversationRow = typeof agentTaskConversationTable.$inferSelect

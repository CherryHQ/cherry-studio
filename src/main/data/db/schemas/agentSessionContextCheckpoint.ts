import { index, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'
import { agentSessionContextTable } from './agentSessionContext'
import { agentSessionMessageTable } from './agentSessionMessage'

/** N:M native fork/edit checkpoints scoped to (context, message) rather than stored on product messages. */
export const agentSessionContextCheckpointTable = sqliteTable(
  'agent_session_context_checkpoint',
  {
    contextId: text()
      .notNull()
      .references(() => agentSessionContextTable.id, { onDelete: 'cascade' }),
    messageId: text()
      .notNull()
      .references(() => agentSessionMessageTable.id, { onDelete: 'cascade' }),
    checkpoint: text({ mode: 'json' }).$type<unknown>().notNull(),
    ...createUpdateTimestamps
  },
  (t) => [
    primaryKey({ columns: [t.contextId, t.messageId] }),
    index('agent_session_context_checkpoint_message_idx').on(t.messageId)
  ]
)

export type AgentSessionContextCheckpointRow = typeof agentSessionContextCheckpointTable.$inferSelect
export type InsertAgentSessionContextCheckpointRow = typeof agentSessionContextCheckpointTable.$inferInsert

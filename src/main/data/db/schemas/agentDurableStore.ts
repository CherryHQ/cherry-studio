import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps, uuidPrimaryKey } from './_columnHelpers'

/** Physical `.sqlite` store owned exclusively by Pi Durable (`1 store : N contexts`). */
export const agentDurableStoreTable = sqliteTable(
  'agent_durable_store',
  {
    id: uuidPrimaryKey(),
    fileName: text().notNull(),
    state: text({ enum: ['creating', 'bound'] }).notNull(),
    needsRecoveryCheck: integer({ mode: 'boolean' }).notNull().default(false),
    ...createUpdateTimestamps
  },
  (t) => [
    uniqueIndex('agent_durable_store_file_name_uniq').on(t.fileName),
    index('agent_durable_store_recovery_idx')
      .on(t.id)
      .where(sql`${t.needsRecoveryCheck} = 1`),
    check('agent_durable_store_state_check', sql`${t.state} IN ('creating', 'bound')`)
  ]
)

export type AgentDurableStoreRow = typeof agentDurableStoreTable.$inferSelect
export type InsertAgentDurableStoreRow = typeof agentDurableStoreTable.$inferInsert

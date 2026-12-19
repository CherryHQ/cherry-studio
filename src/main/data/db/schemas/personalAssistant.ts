import { sql } from 'drizzle-orm'
import { check, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { agentTable } from './agent'
import { agentSessionTable } from './agentSession'

export const personalAssistantTable = sqliteTable(
  'personal_assistant',
  {
    scope: text({ enum: ['global'] }).primaryKey(),
    // A missing target leaves the scope recorded so it can be repaired explicitly.
    agentId: text().references(() => agentTable.id, { onDelete: 'set null' }),
    mainSessionId: text().references(() => agentSessionTable.id, { onDelete: 'set null' })
  },
  (table) => [check('personal_assistant_global_scope_check', sql`${table.scope} = 'global'`)]
)

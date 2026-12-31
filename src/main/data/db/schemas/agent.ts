import { asc, desc, sql } from 'drizzle-orm'
import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateDeleteTimestamps, orderKeyColumns, orderKeyIndex, uuidPrimaryKey } from './_columnHelpers'
import { groupTable } from './group'
import { userModelTable } from './userModel'

export const agentTable = sqliteTable(
  'agent',
  {
    id: uuidPrimaryKey(),
    type: text().notNull(),
    name: text().notNull(),
    description: text().notNull().default(''),
    instructions: text().notNull(),
    model: text().references(() => userModelTable.id, { onDelete: 'set null' }),
    planModel: text().references(() => userModelTable.id, { onDelete: 'set null' }),
    smallModel: text().references(() => userModelTable.id, { onDelete: 'set null' }),
    groupId: text().references(() => groupTable.id, { onDelete: 'set null' }),
    disabledTools: text({ mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    configuration: text({ mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'`),
    ...orderKeyColumns,
    ...createUpdateDeleteTimestamps
  },
  (t) => [
    index('agent_name_idx').on(t.name),
    index('agent_type_idx').on(t.type),
    index('agent_model_idx').on(t.model),
    index('agent_plan_model_idx').on(t.planModel),
    index('agent_small_model_idx').on(t.smallModel),
    index('agent_group_id_idx').on(t.groupId),
    index('agent_deleted_at_id_idx')
      .on(desc(t.deletedAt), asc(t.id))
      .where(sql`${t.deletedAt} IS NOT NULL`),
    orderKeyIndex('agent')(t)
  ]
)

export type AgentRow = typeof agentTable.$inferSelect
export type InsertAgentRow = typeof agentTable.$inferInsert

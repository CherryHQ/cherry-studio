import { sql } from 'drizzle-orm'
import { type AnySQLiteColumn, check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { AGENT_WORKSPACE_TYPE, AgentWorkspaceTypeSchema } from '@shared/data/api/schemas/agentWorkspaces'

import { createUpdateTimestamps, orderKeyColumns, orderKeyIndex, uuidPrimaryKey } from './_columnHelpers'

const agentWorkspaceTypeCheckValues = AgentWorkspaceTypeSchema.options.map((type) => `'${type}'`).join(', ')

export const agentWorkspaceTable = sqliteTable(
  'agent_workspace',
  {
    id: uuidPrimaryKey(),
    name: text().notNull(),
    path: text().notNull(),
    type: text().notNull().default(AGENT_WORKSPACE_TYPE.USER),
    // Derived workspaces only: the workspace they were provisioned from, the
    // `<pluginId>:<provisionerId>` that owns their directory, and when it was released.
    parentId: text().references((): AnySQLiteColumn => agentWorkspaceTable.id, { onDelete: 'set null' }),
    origin: text(),
    releasedAt: integer(),
    ...orderKeyColumns,
    ...createUpdateTimestamps
  },
  (t) => [
    uniqueIndex('agent_workspace_path_unique_idx').on(t.path),
    orderKeyIndex('agent_workspace')(t),
    index('agent_workspace_parent_id_idx').on(t.parentId),
    check('agent_workspace_type_check', sql`${t.type} IN (${sql.raw(agentWorkspaceTypeCheckValues)})`),
    check(
      'agent_workspace_derived_origin_check',
      sql`(${t.type} = ${sql.raw(`'${AGENT_WORKSPACE_TYPE.DERIVED}'`)}) = (${t.origin} IS NOT NULL)`
    )
  ]
)

export type AgentWorkspaceRow = typeof agentWorkspaceTable.$inferSelect
export type InsertAgentWorkspaceRow = typeof agentWorkspaceTable.$inferInsert

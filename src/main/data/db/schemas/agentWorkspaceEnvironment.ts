import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps, uuidPrimaryKey } from './_columnHelpers'
import { agentWorkspaceTable } from './agentWorkspace'

export const agentWorkspaceEnvironmentTable = sqliteTable(
  'agent_workspace_environment',
  {
    id: uuidPrimaryKey(),
    workspaceId: text().references(() => agentWorkspaceTable.id, { onDelete: 'set null' }),
    name: text().notNull(),
    path: text().notNull(),
    pluginId: text().notNull(),
    provisionerId: text().notNull(),
    provisionerStateJson: text(),
    releasedAt: integer(),
    ...createUpdateTimestamps
  },
  (t) => [
    uniqueIndex('agent_workspace_environment_path_unique_idx').on(t.path),
    index('agent_workspace_environment_workspace_idx').on(t.workspaceId)
  ]
)

export type AgentWorkspaceEnvironmentRow = typeof agentWorkspaceEnvironmentTable.$inferSelect
export type InsertAgentWorkspaceEnvironmentRow = typeof agentWorkspaceEnvironmentTable.$inferInsert

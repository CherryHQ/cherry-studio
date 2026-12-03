import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'
import { agentWorkspaceTable } from './agentWorkspace'

export const agentWorkspaceWorktreeTable = sqliteTable(
  'agent_workspace_worktree',
  {
    workspaceId: text()
      .primaryKey()
      .references(() => agentWorkspaceTable.id, { onDelete: 'cascade' }),
    parentWorkspaceId: text().references(() => agentWorkspaceTable.id, { onDelete: 'set null' }),
    repoCommonDir: text().notNull(),
    branch: text().notNull(),
    baseRef: text().notNull(),
    branchCreatedByCherry: integer({ mode: 'boolean' }).notNull().default(true),
    includeFiles: text({ mode: 'json' }).$type<string[]>(),
    removedAt: integer(),
    ...createUpdateTimestamps
  },
  (t) => [
    index('agent_workspace_worktree_parent_idx').on(t.parentWorkspaceId),
    index('agent_workspace_worktree_repo_common_dir_idx').on(t.repoCommonDir)
  ]
)

export type AgentWorkspaceWorktreeRow = typeof agentWorkspaceWorktreeTable.$inferSelect
export type InsertAgentWorkspaceWorktreeRow = typeof agentWorkspaceWorktreeTable.$inferInsert

import { asc, desc, sql } from 'drizzle-orm'
import { type AnySQLiteColumn, check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { AgentSubagentDelegation } from '@shared/ai/agentSubagentDelegation'
import type { LocalAgentModelSelection } from '@shared/ai/localAgent'

import { createUpdateDeleteTimestamps, orderKeyColumns, orderKeyIndex, uuidPrimaryKey } from './_columnHelpers'
import { agentTable } from './agent'
import { agentWorkspaceTable } from './agentWorkspace'
import { agentWorkspaceEnvironmentTable } from './agentWorkspaceEnvironment'
import { groupTable } from './group'
import { jobScheduleTable } from './job'
import { userModelTable } from './userModel'

export const agentSessionTable = sqliteTable(
  'agent_session',
  {
    id: uuidPrimaryKey(),
    ownerSessionId: text().references((): AnySQLiteColumn => agentSessionTable.id, { onDelete: 'cascade' }),
    delegatedBySessionId: text().references((): AnySQLiteColumn => agentSessionTable.id, { onDelete: 'set null' }),
    isDelegatedSubagent: integer({ mode: 'boolean' }).notNull().default(false),
    type: text({ enum: ['conversation', 'background'] })
      .notNull()
      .default('conversation'),
    agentId: text().references(() => agentTable.id, { onDelete: 'set null' }),
    // Optional custom group for organizing sessions across all group views.
    groupId: text().references(() => groupTable.id, { onDelete: 'set null' }),
    /** Per-session model override; null follows the parent agent's model. */
    model: text().references(() => userModelTable.id, { onDelete: 'set null' }),
    /** Per-session Local Agent model override; null follows the Local Agent's default. */
    localModel: text({ mode: 'json' }).$type<LocalAgentModelSelection>(),
    /** Per-session delegated subagent roster and model/reasoning-effort overrides. */
    subagentDelegation: text({ mode: 'json' }).$type<AgentSubagentDelegation>(),
    name: text().notNull(),
    // Whether the name was manually edited by user.
    isNameManuallyEdited: integer({ mode: 'boolean' }).notNull().default(false),
    description: text().notNull().default(''),
    workspaceId: text()
      .notNull()
      .references(() => agentWorkspaceTable.id, { onDelete: 'cascade' }),
    environmentId: text().references(() => agentWorkspaceEnvironmentTable.id, { onDelete: 'set null' }),
    // The task whose run executes in this background session. Conversations link to tasks
    // through agent_task_conversation instead, so one can belong to several tasks.
    taskId: text().references(() => jobScheduleTable.id, { onDelete: 'set null' }),
    traceId: text(),
    activeNodeId: text(),
    lastPos: integer().notNull().default(0),
    ...orderKeyColumns,
    // Dedicated conversation activity time. Name, owner, workspace and order
    // changes must not move this column.
    lastActivityAt: integer().notNull().$defaultFn(Date.now),
    // Explicit user completion marker (epoch ms); null means the session is active.
    completedAt: integer(),
    ...createUpdateDeleteTimestamps
  },
  (t) => [
    orderKeyIndex('agent_session')(t),
    index('agent_session_agent_id_idx').on(t.agentId),
    index('agent_session_model_idx').on(t.model),
    index('agent_session_local_model_cherry_idx')
      .on(sql`${t.localModel} ->> '$.modelId'`)
      .where(
        sql`${t.localModel} IS NOT NULL AND json_valid(${t.localModel}) AND ${t.localModel} ->> '$.kind' = 'cherry'`
      ),
    index('agent_session_task_idx').on(t.taskId),
    check('agent_session_task_run_check', sql`${t.taskId} IS NULL OR ${t.type} = 'background'`),
    index('agent_session_owner_idx').on(t.ownerSessionId),
    index('agent_session_delegated_by_idx').on(t.delegatedBySessionId),
    index('agent_session_is_delegated_subagent_idx')
      .on(t.isDelegatedSubagent)
      .where(sql`${t.isDelegatedSubagent} = 1`),
    index('agent_session_environment_idx').on(t.environmentId),
    // Several root sessions can share one system workspace; deletion and archive look up its references.
    index('agent_session_workspace_idx').on(t.workspaceId),
    index('agent_session_last_activity_at_id_idx').on(desc(t.lastActivityAt), asc(t.id)),
    index('agent_session_updated_at_id_idx').on(desc(t.updatedAt), asc(t.id)),
    index('agent_session_created_at_id_idx').on(desc(t.createdAt), asc(t.id)),
    index('agent_session_deleted_at_id_idx')
      .on(desc(t.deletedAt), asc(t.id))
      .where(sql`${t.deletedAt} IS NOT NULL`),
    index('agent_session_group_id_idx').on(t.groupId)
  ]
)

export type AgentSessionRow = typeof agentSessionTable.$inferSelect
export type InsertAgentSessionRow = typeof agentSessionTable.$inferInsert
export type AgentSessionType = AgentSessionRow['type']

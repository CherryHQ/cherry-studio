import { index, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'
import { agentTable } from './agent'
import { knowledgeBaseTable } from './knowledge'
import { mcpServerTable } from './mcpServer'

/**
 * Agent-McpServer junction table
 *
 * Associates agents with MCP servers.
 * Both sides CASCADE: deleting either removes the association.
 */
export const agentMcpServerTable = sqliteTable(
  'agent_mcp_server',
  {
    agentId: text()
      .notNull()
      .references(() => agentTable.id, { onDelete: 'cascade' }),
    mcpServerId: text()
      .notNull()
      .references(() => mcpServerTable.id, { onDelete: 'cascade' }),
    ...createUpdateTimestamps
  },
  (t) => [
    primaryKey({ columns: [t.agentId, t.mcpServerId] }),
    index('agent_mcp_server_reverse_idx').on(t.mcpServerId, t.agentId)
  ]
)

/**
 * Agent-KnowledgeBase junction table
 *
 * Associates agents with knowledge bases: the binding scopes the agent's
 * `kb_*` tools to these bases (empty = no kb tools).
 * Both sides CASCADE: deleting either removes the association.
 */
export const agentKnowledgeBaseTable = sqliteTable(
  'agent_knowledge_base',
  {
    agentId: text()
      .notNull()
      .references(() => agentTable.id, { onDelete: 'cascade' }),
    knowledgeBaseId: text()
      .notNull()
      .references(() => knowledgeBaseTable.id, { onDelete: 'cascade' }),
    ...createUpdateTimestamps
  },
  (t) => [
    primaryKey({ columns: [t.agentId, t.knowledgeBaseId] }),
    index('agent_knowledge_base_reverse_idx').on(t.knowledgeBaseId, t.agentId)
  ]
)

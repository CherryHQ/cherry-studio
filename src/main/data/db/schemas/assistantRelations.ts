import { index, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'
import { agentTable } from './agent'
import { assistantTable } from './assistant'
import { knowledgeBaseTable } from './knowledge'
import { mcpServerTable } from './mcpServer'

// NOTE: assistant-model relationship is 1:1 (default model) stored as assistant.modelId.
// Multi-model selector list is ephemeral UI state stored in persist-cache.

/**
 * Assistant-McpServer junction table
 *
 * Associates assistants with MCP servers.
 * Both sides CASCADE: deleting either removes the association.
 */
export const assistantMcpServerTable = sqliteTable(
  'assistant_mcp_server',
  {
    assistantId: text()
      .notNull()
      .references(() => assistantTable.id, { onDelete: 'cascade' }),
    mcpServerId: text()
      .notNull()
      .references(() => mcpServerTable.id, { onDelete: 'cascade' }),
    ...createUpdateTimestamps
  },
  (t) => [
    primaryKey({ columns: [t.assistantId, t.mcpServerId] }),
    index('assistant_mcp_server_mcp_id_idx').on(t.mcpServerId)
  ]
)

/**
 * Assistant-KnowledgeBase junction table
 *
 * Associates assistants with knowledge bases.
 * Both sides CASCADE: deleting either removes the association.
 */
export const assistantKnowledgeBaseTable = sqliteTable(
  'assistant_knowledge_base',
  {
    assistantId: text()
      .notNull()
      .references(() => assistantTable.id, { onDelete: 'cascade' }),
    knowledgeBaseId: text()
      .notNull()
      .references(() => knowledgeBaseTable.id, { onDelete: 'cascade' }),
    ...createUpdateTimestamps
  },
  (t) => [
    primaryKey({ columns: [t.assistantId, t.knowledgeBaseId] }),
    index('assistant_knowledge_base_kb_id_idx').on(t.knowledgeBaseId)
  ]
)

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
  (t) => [primaryKey({ columns: [t.agentId, t.mcpServerId] }), index('agent_mcp_server_mcp_id_idx').on(t.mcpServerId)]
)

/**
 * Agent-KnowledgeBase junction table
 *
 * Associates agents with knowledge bases. Mirrors assistant_knowledge_base:
 * the binding scopes the agent's kb_* tools to these bases (empty = no kb tools).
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
    index('agent_knowledge_base_kb_id_idx').on(t.knowledgeBaseId)
  ]
)

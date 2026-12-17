import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { McpConfigSample, McpOAuthConfig, McpSkillPermission } from '@shared/data/types/mcpServer'

import { createUpdateTimestamps, uuidPrimaryKey } from './_columnHelpers'

/**
 * MCP Server table - stores user-configured MCP server definitions
 *
 * Migrated from Redux state.mcp.servers.
 * Runtime flags (isUvInstalled, isBunInstalled) are NOT migrated; current
 * binary availability is derived again at runtime.
 */
export const mcpServerTable = sqliteTable(
  'mcp_server',
  {
    id: uuidPrimaryKey(),
    name: text().notNull(),
    type: text(),
    description: text(),
    baseUrl: text(),
    command: text(),
    cwd: text(),
    registryUrl: text(),
    args: text({ mode: 'json' }).$type<string[]>(),
    env: text({ mode: 'json' }).$type<Record<string, string>>(),
    headers: text({ mode: 'json' }).$type<Record<string, string>>(),
    oauth: text({ mode: 'json' }).$type<McpOAuthConfig>(),
    provider: text(),
    providerUrl: text(),
    logoUrl: text(),
    tags: text({ mode: 'json' }).$type<string[]>(),
    longRunning: integer({ mode: 'boolean' }),
    timeout: integer(),
    dxtVersion: text(),
    dxtPath: text(),
    reference: text(),
    searchKey: text(),
    configSample: text({ mode: 'json' }).$type<McpConfigSample>(),
    disabledTools: text({ mode: 'json' }).$type<string[]>(),
    disabledAutoApproveTools: text({ mode: 'json' }).$type<string[]>(),
    skillPermissions: text({ mode: 'json' }).$type<Record<string, McpSkillPermission>>(),
    shouldConfig: integer({ mode: 'boolean' }),
    sortOrder: integer().default(0),
    isActive: integer({ mode: 'boolean' }).notNull().default(false),
    installSource: text(),
    sourcePluginId: text(),
    isTrusted: integer({ mode: 'boolean' }),
    trustedAt: integer(),
    installedAt: integer(),

    ...createUpdateTimestamps
  },
  (t) => [
    index('mcp_server_name_idx').on(t.name),
    index('mcp_server_is_active_idx').on(t.isActive),
    index('mcp_server_sort_order_idx').on(t.sortOrder),
    index('mcp_server_source_plugin_id_idx').on(t.sourcePluginId),
    check(
      'mcp_server_type_check',
      sql`${t.type} IS NULL OR ${t.type} IN ('stdio', 'sse', 'streamableHttp', 'inMemory')`
    ),
    check(
      'mcp_server_install_source_check',
      sql`${t.installSource} IS NULL OR ${t.installSource} IN ('builtin', 'manual', 'ai_assisted', 'protocol', 'plugin', 'unknown')`
    )
  ]
)

export type InsertMcpServerRow = typeof mcpServerTable.$inferInsert
export type McpServerRow = typeof mcpServerTable.$inferSelect

import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { McpConfigSample, McpOAuthConfig, McpSkillPermission } from '@shared/data/types/mcpServer'

import { createUpdateTimestamps, safeJsonText, uuidPrimaryKey } from './_columnHelpers'

/**
 * Connection definitions and logical session servers owned by plugin components.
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
    args: safeJsonText<string[]>(),
    env: safeJsonText<Record<string, string>>(),
    headers: safeJsonText<Record<string, string>>(),
    oauth: safeJsonText<McpOAuthConfig>(),
    provider: text(),
    providerUrl: text(),
    logoUrl: text(),
    tags: safeJsonText<string[]>(),
    longRunning: integer({ mode: 'boolean' }),
    timeout: integer(),
    dxtVersion: text(),
    dxtPath: text(),
    reference: text(),
    searchKey: text(),
    configSample: safeJsonText<McpConfigSample>(),
    skillPermissions: safeJsonText<Record<string, McpSkillPermission>>(),
    shouldConfig: integer({ mode: 'boolean' }),
    sortOrder: integer().default(0),
    isSession: integer({ mode: 'boolean' }).notNull().default(false),
    // Standalone servers use isActive; plugin-owned rows derive ownership and enablement from plugin_component.
    isActive: integer({ mode: 'boolean' }).notNull().default(false),
    installSource: text(),
    isTrusted: integer({ mode: 'boolean' }),
    trustedAt: integer(),
    installedAt: integer(),
    // Plugin market entry behind a remote server. Presets match their entry by name instead.
    marketplaceId: text(),
    // Tools the market wants confirmed. Kept apart from mcp_tool, which holds the user's own choices.
    confirmTools: safeJsonText<string[]>(),

    ...createUpdateTimestamps
  },
  (t) => [
    index('mcp_server_name_idx').on(t.name),
    index('mcp_server_is_active_idx').on(t.isActive),
    index('mcp_server_sort_order_idx').on(t.sortOrder),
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

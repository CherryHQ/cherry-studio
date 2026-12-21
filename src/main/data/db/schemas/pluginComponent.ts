import { sql } from 'drizzle-orm'
import { check, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps, uuidPrimaryKey } from './_columnHelpers'
import { pluginTable } from './plugin'

export const PLUGIN_COMPONENT_KINDS = ['skill', 'mcp', 'mini_app'] as const
export type PluginComponentKind = (typeof PLUGIN_COMPONENT_KINDS)[number]

/**
 * Uniform logical anchor tying a plugin
 * to each projected domain entity (`skill`, `mcp`, `mini_app`).
 *
 * Keeps plugin ownership and package-relative asset location symmetric across domains
 * so upgrades preserve bindings by stable key without domain-specific patch columns.
 */
export const pluginComponentTable = sqliteTable(
  'plugin_component',
  {
    id: uuidPrimaryKey(),
    pluginId: text()
      .notNull()
      .references(() => pluginTable.id, { onDelete: 'cascade' }),
    kind: text().$type<PluginComponentKind>().notNull(),
    // Canonical enablement switch for plugin-managed components; standalone rows use mcp_server.is_active / agent_global_skill.is_enabled.
    enabled: integer({ mode: 'boolean' }).notNull().default(true),
    componentKey: text().notNull(),
    // Null for virtual built-in components without a backing domain row (e.g. private role skills).
    targetId: text(),
    relativePath: text(),
    ...createUpdateTimestamps
  },
  (t) => [
    uniqueIndex('plugin_component_plugin_kind_key_unique').on(t.pluginId, t.kind, t.componentKey),
    uniqueIndex('plugin_component_kind_target_unique').on(t.kind, t.targetId),
    check('plugin_component_kind_check', sql`${t.kind} IN ('skill', 'mcp', 'mini_app')`)
  ]
)

export type PluginComponentRow = typeof pluginComponentTable.$inferSelect
export type InsertPluginComponentRow = typeof pluginComponentTable.$inferInsert

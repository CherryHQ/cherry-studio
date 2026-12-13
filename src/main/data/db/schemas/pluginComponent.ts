import { sql } from 'drizzle-orm'
import { check, index, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps, uuidPrimaryKey } from './_columnHelpers'
import { pluginInstallationTable } from './pluginInstallation'

export const PLUGIN_COMPONENT_KINDS = ['skill', 'mcp', 'mini_app'] as const
export type PluginComponentKind = (typeof PLUGIN_COMPONENT_KINDS)[number]

/**
 * Uniform logical anchor tying an installed plugin package (`plugin_installation`)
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
      .references(() => pluginInstallationTable.id, { onDelete: 'cascade' }),
    kind: text().$type<PluginComponentKind>().notNull(),
    componentKey: text().notNull(),
    targetId: text().notNull(),
    relativePath: text(),
    ...createUpdateTimestamps
  },
  (t) => [
    uniqueIndex('plugin_component_plugin_kind_key_unique').on(t.pluginId, t.kind, t.componentKey),
    uniqueIndex('plugin_component_kind_target_unique').on(t.kind, t.targetId),
    index('plugin_component_plugin_id_idx').on(t.pluginId),
    check('plugin_component_kind_check', sql`${t.kind} IN ('skill', 'mcp', 'mini_app')`)
  ]
)

export type PluginComponentRow = typeof pluginComponentTable.$inferSelect
export type InsertPluginComponentRow = typeof pluginComponentTable.$inferInsert

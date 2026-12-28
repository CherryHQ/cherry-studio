import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'
import { pluginTable } from './plugin'

/**
 * Plugin KV table - durable plugin-global key-value state isolated by `pluginId`.
 *
 * `revision` is a host-managed monotonic integer incremented inside every write
 * transaction to support optimistic CAS in `PluginStorageService.executeBatch`.
 */
export const pluginKvTable = sqliteTable(
  'plugin_kv',
  {
    pluginId: text()
      .notNull()
      .references(() => pluginTable.id, { onDelete: 'cascade' }),
    key: text().notNull(),
    valueJson: text().notNull(),
    revision: integer().notNull().default(1),
    ...createUpdateTimestamps
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.key] })]
)

/**
 * Plugin entity state table - polymorphic durable metadata attached to host entities.
 *
 * `pluginId` cascades from `plugin.id`; polymorphic `entityId` has no outward FK, so
 * owning entity services MUST call `pluginStorageService.purgeForEntityTx` or
 * `pluginStorageService.purgeForEntitiesTx` in their permanent-delete transactions.
 */
export const pluginEntityStateTable = sqliteTable(
  'plugin_entity_state',
  {
    pluginId: text()
      .notNull()
      .references(() => pluginTable.id, { onDelete: 'cascade' }),
    entityType: text().notNull(),
    entityId: text().notNull(),
    namespace: text().notNull(),
    key: text().notNull(),
    valueJson: text().notNull(),
    revision: integer().notNull().default(1),
    ...createUpdateTimestamps
  },
  (t) => [
    primaryKey({ columns: [t.pluginId, t.entityType, t.entityId, t.namespace, t.key] }),
    index('plugin_entity_state_entity_idx').on(t.entityType, t.entityId),
    index('plugin_entity_state_plugin_entity_ns_idx').on(t.pluginId, t.entityType, t.namespace, t.entityId)
  ]
)

/**
 * Plugin secret table - Main-process isolated credentials per plugin.
 *
 * Follows Cherry Studio's unified Main-process SQLite credential convention
 * without per-table `safeStorage`; raw values never leave Main or enter logs.
 */
export const pluginSecretTable = sqliteTable(
  'plugin_secret',
  {
    pluginId: text()
      .notNull()
      .references(() => pluginTable.id, { onDelete: 'cascade' }),
    key: text().notNull(),
    secretValue: text().notNull(),
    ...createUpdateTimestamps
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.key] })]
)

export type InsertPluginKvRow = typeof pluginKvTable.$inferInsert
export type PluginKvRow = typeof pluginKvTable.$inferSelect
export type InsertPluginEntityStateRow = typeof pluginEntityStateTable.$inferInsert
export type PluginEntityStateRow = typeof pluginEntityStateTable.$inferSelect
export type InsertPluginSecretRow = typeof pluginSecretTable.$inferInsert
export type PluginSecretRow = typeof pluginSecretTable.$inferSelect

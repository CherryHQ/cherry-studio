import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'

/**
 * External plugin installation registry.
 *
 * Tracks installed portable plugin packages (`git`, `zip`, `local`, `marketplace`),
 * their immutable package root under `feature.plugins.packages/<id>`, content digest,
 * enablement state, and normalized display/component metadata snapshot.
 */
export const pluginInstallationTable = sqliteTable(
  'plugin_installation',
  {
    id: text().primaryKey(),
    source: text().notNull(),
    sourceUrl: text(),
    commitSha: text(),
    version: text(),
    digest: text().notNull(),
    packagePath: text().notNull(),
    installState: text().notNull().default('installed-enabled'),
    metadataJson: text().notNull(),
    ...createUpdateTimestamps
  },
  (t) => [index('plugin_installation_install_state_idx').on(t.installState)]
)

export type PluginInstallationRow = typeof pluginInstallationTable.$inferSelect
export type InsertPluginInstallationRow = typeof pluginInstallationTable.$inferInsert

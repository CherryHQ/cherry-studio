import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { PluginGrantsSnapshot } from '@cherrystudio/plugin-sdk'

import { createUpdateTimestamps } from './_columnHelpers'

/**
 * External plugin installation registry.
 *
 * Tracks installed portable plugin packages (`git`, `zip`, `local`, `marketplace`),
 * content digest, enablement state, and host-approved runtime grants (`grantsJson`).
 *
 * - No `packagePath` column: derived from `application.getPath('feature.plugins.packages', id)`
 *   so `userData` relocation does not invalidate stored paths.
 * - No `metadataJson` column: display and component metadata is parsed from the
 *   installed package directory on disk and cached in memory by `PluginManagerService`.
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
    installState: text().notNull().default('installed-enabled'),
    /** Host-approved runtime grants snapshot (`PluginGrantsSnapshot`), distinct from manifest declarations. */
    grantsJson: text('grants_json', { mode: 'json' }).$type<PluginGrantsSnapshot | null>(),
    ...createUpdateTimestamps
  },
  (t) => [index('plugin_installation_install_state_idx').on(t.installState)]
)

export type PluginInstallationRow = typeof pluginInstallationTable.$inferSelect
export type InsertPluginInstallationRow = typeof pluginInstallationTable.$inferInsert

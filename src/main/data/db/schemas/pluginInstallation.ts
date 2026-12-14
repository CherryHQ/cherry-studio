import { customType, index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { PluginGrantsSnapshot } from '@cherrystudio/plugin-sdk'

import { createUpdateTimestamps } from './_columnHelpers'

const safePluginGrantsJson = customType<{ data: PluginGrantsSnapshot | null; driverData: string }>({
  dataType() {
    return 'text'
  },
  toDriver(value) {
    if (value === null || value === undefined) return null as unknown as string
    return JSON.stringify(value)
  },
  fromDriver(value) {
    if (typeof value !== 'string') return value
    try {
      return JSON.parse(value) as PluginGrantsSnapshot
    } catch {
      // Return raw corrupt string so read callers fail closed via parseStoredPluginGrants instead of crashing queries.
      return value as unknown as PluginGrantsSnapshot
    }
  }
})

export type PluginInstallMode = 'auto' | 'skills-only'

/**
 * External plugin installation registry.
 *
 * Tracks installed portable plugin packages (`git`, `zip`, `local`, `marketplace`),
 * content digest, enablement state, install parse mode (`installMode`), and
 * host-approved runtime grants (`grantsJson`).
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
    /** Parse mode fixed at install time (`'auto'` or `'skills-only'`; `null` on legacy rows). */
    installMode: text('install_mode').$type<PluginInstallMode>(),
    /** Host-approved runtime grants snapshot (`PluginGrantsSnapshot`), distinct from manifest declarations. */
    grantsJson: safePluginGrantsJson('grants_json'),
    ...createUpdateTimestamps
  },
  (t) => [index('plugin_installation_install_state_idx').on(t.installState)]
)

export type PluginInstallationRow = typeof pluginInstallationTable.$inferSelect
export type InsertPluginInstallationRow = typeof pluginInstallationTable.$inferInsert

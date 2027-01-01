import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'
import { pluginTable } from './plugin'

// Only installed packages have a digest. Bundled plugins use the same parent without this extension.
export const pluginInstallationTable = sqliteTable('plugin_installation', {
  id: text()
    .primaryKey()
    .references(() => pluginTable.id, { onDelete: 'cascade' }),
  sourceUrl: text(),
  commitSha: text(),
  version: text(),
  digest: text().notNull(),
  ...createUpdateTimestamps
})

export type PluginInstallationRow = typeof pluginInstallationTable.$inferSelect
export type InsertPluginInstallationRow = typeof pluginInstallationTable.$inferInsert

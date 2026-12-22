import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps } from './_columnHelpers'

export const pluginTable = sqliteTable('plugin', {
  id: text().primaryKey(),
  source: text().notNull(),
  enabled: integer({ mode: 'boolean' }).notNull().default(true),
  ...createUpdateTimestamps
})

export type PluginRow = typeof pluginTable.$inferSelect

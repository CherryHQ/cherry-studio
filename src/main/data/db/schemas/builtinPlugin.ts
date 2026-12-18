import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { BuiltinComponentOverrides } from '@shared/data/api/schemas/mcpServers'

import { createUpdateTimestamps } from './_columnHelpers'

// Bundled plugins have no installed package, digest or externally connectable server.
export const builtinPluginTable = sqliteTable('builtin_plugin', {
  id: text().primaryKey(),
  enabled: integer({ mode: 'boolean' }).notNull().default(true),
  components: text({ mode: 'json' }).$type<BuiltinComponentOverrides>().notNull().default({}),
  ...createUpdateTimestamps
})

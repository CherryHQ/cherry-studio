import { type AnySQLiteColumn, index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateTimestamps, orderKeyColumns, scopedOrderKeyIndex, uuidPrimaryKey } from './_columnHelpers'

/**
 * Group table - general-purpose grouping for entities
 *
 * Supports grouping of topics, sessions, and assistants.
 * Each group belongs to a specific entity type; ordering is scoped per entityType
 * via a fractional-indexing `orderKey` (see services/utils/orderKey.ts).
 */
export const groupTable = sqliteTable(
  'group',
  {
    id: uuidPrimaryKey(),
    entityType: text().notNull(),
    name: text().notNull(),
    parentId: text().references((): AnySQLiteColumn => groupTable.id, { onDelete: 'restrict' }),
    ...orderKeyColumns,
    ...createUpdateTimestamps
  },
  (t) => [scopedOrderKeyIndex('group', 'entityType')(t), index('group_parent_id_idx').on(t.parentId)]
)

export type InsertGroupRow = typeof groupTable.$inferInsert
export type GroupRow = typeof groupTable.$inferSelect

import { asc, desc, sql } from 'drizzle-orm'
import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import { createUpdateDeleteTimestamps, orderKeyColumns, orderKeyIndex, uuidPrimaryKey } from './_columnHelpers'

/**
 * Painting row — a frozen receipt of a completed image generation.
 *
 * Output and input files are NOT stored on the row. Each painting has zero or
 * more `painting_file_ref` rows with `sourceId=painting.id`,
 * `role='output'|'input'`. PaintingService writes those refs on create/update;
 * row deletion cascades refs at the database layer. The frozen receipt shape
 * avoids carrying mutable form state (mode, size, seed, etc.) on the row — the
 * live painting draft lives in renderer React state and is discarded on app
 * exit.
 */
export const paintingTable = sqliteTable(
  'painting',
  {
    id: uuidPrimaryKey(),
    providerId: text('provider_id').notNull(),
    modelId: text('model_id'),
    requestedSize: text('requested_size'),
    prompt: text().notNull(),
    ...orderKeyColumns,
    ...createUpdateDeleteTimestamps
  },
  (t) => [
    orderKeyIndex('painting')(t),
    index('painting_deleted_order_id_idx').on(t.deletedAt, t.orderKey, t.id),
    index('painting_deleted_at_id_idx')
      .on(desc(t.deletedAt), asc(t.id))
      .where(sql`${t.deletedAt} IS NOT NULL`),
    index('painting_provider_id_idx').on(t.providerId)
  ]
)

export type PaintingRow = typeof paintingTable.$inferSelect
export type InsertPaintingRow = typeof paintingTable.$inferInsert

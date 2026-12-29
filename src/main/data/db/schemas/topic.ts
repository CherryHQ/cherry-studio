import { asc, desc, sql } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { TopicSettings } from '@shared/data/types/topic'

import { createUpdateDeleteTimestamps, orderKeyColumns, orderKeyIndex, uuidPrimaryKey } from './_columnHelpers'
import { assistantTable } from './assistant'
import { groupTable } from './group'

/**
 * Topic table - stores conversation topics/threads
 *
 * Topics are containers for messages and reference assistants via FK.
 */
export const topicTable = sqliteTable(
  'topic',
  {
    id: uuidPrimaryKey(),
    name: text().notNull().default(''),
    // Whether the name was manually edited by user
    isNameManuallyEdited: integer({ mode: 'boolean' }).notNull().default(false),
    // FK to assistant table - "last used assistant"
    // SET NULL: preserve topic when assistant is deleted
    assistantId: text().references(() => assistantTable.id, { onDelete: 'set null' }),
    // Optional custom group for organizing topics across all group views.
    groupId: text().references(() => groupTable.id, { onDelete: 'set null' }),
    // Active node ID in the message tree
    activeNodeId: text(),
    // Sparse per-conversation overrides (temperature, system prompt, streamOutput).
    // Nullable with no DB DEFAULT so migration stays an in-place ALTER TABLE.
    settings: text({ mode: 'json' }).$type<TopicSettings | null>(),

    traceId: text(),

    // Global fractional-indexing order key.
    ...orderKeyColumns,

    // User-visible conversation activity. Metadata writes still advance
    // updatedAt, but only activity-bearing message phases update this column.
    lastActivityAt: integer().notNull().$defaultFn(Date.now),

    ...createUpdateDeleteTimestamps
  },
  (t) => [
    index('topic_last_activity_at_id_idx').on(desc(t.lastActivityAt), asc(t.id)),
    index('topic_updated_at_id_idx').on(desc(t.updatedAt), asc(t.id)),
    index('topic_created_at_id_idx').on(desc(t.createdAt), asc(t.id)),
    index('topic_deleted_at_id_idx')
      .on(desc(t.deletedAt), asc(t.id))
      .where(sql`${t.deletedAt} IS NOT NULL`),
    orderKeyIndex('topic')(t),
    index('topic_assistant_id_idx').on(t.assistantId),
    index('topic_group_id_idx').on(t.groupId)
  ]
)

import { asc, desc, sql } from 'drizzle-orm'
import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import type { AssistantSettings } from '@shared/data/types/assistant'

import { createUpdateDeleteTimestamps, orderKeyColumns, orderKeyIndex, uuidPrimaryKey } from './_columnHelpers'
import { groupTable } from './group'
import { userModelTable } from './userModel'

/**
 * Assistant table - stores user-configured assistant definitions
 *
 * An assistant is a model + manually assembled context configuration.
 * Topics reference assistants via FK (ON DELETE SET NULL).
 */
export const assistantTable = sqliteTable(
  'assistant',
  {
    id: uuidPrimaryKey(),
    name: text().notNull(),
    // Type-level empty: DB DEFAULT is the single source of truth
    prompt: text().notNull().default(''),
    // Product-chosen value: AssistantService.create() supplies '🌟' (see spec § DB defaults are near-permanent)
    emoji: text().notNull(),
    // Type-level empty: DB DEFAULT is the single source of truth
    description: text().notNull().default(''),
    // Default/primary model: FK to user_model(id) — UniqueModelId "providerId::modelId"
    // Legitimately nullable (R1): NULL = "no model selected yet"
    modelId: text().references(() => userModelTable.id, { onDelete: 'set null' }),
    // Optional assistant group. The v1 migrator preserves legacy tag groups here,
    // and runtime assistant grouping reads/writes this same canonical reference.
    groupId: text().references(() => groupTable.id, { onDelete: 'set null' }),
    // JSON blob: inference params + context source toggles
    // Tunable product value: AssistantService.create() supplies DEFAULT_ASSISTANT_SETTINGS
    settings: text({ mode: 'json' }).$type<AssistantSettings>().notNull(),
    ...orderKeyColumns,
    ...createUpdateDeleteTimestamps
  },
  (t) => [
    index('assistant_created_at_idx').on(t.createdAt),
    index('assistant_model_id_idx').on(t.modelId),
    index('assistant_group_id_idx').on(t.groupId),
    index('assistant_deleted_at_id_idx')
      .on(desc(t.deletedAt), asc(t.id))
      .where(sql`${t.deletedAt} IS NOT NULL`),
    orderKeyIndex('assistant')(t)
  ]
)

export type InsertAssistantRow = typeof assistantTable.$inferInsert
export type AssistantRow = typeof assistantTable.$inferSelect

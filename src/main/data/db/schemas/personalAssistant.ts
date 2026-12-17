import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { uuidPrimaryKeyOrdered } from './_columnHelpers'
import { agentTable } from './agent'
import { agentSessionTable } from './agentSession'
import { agentSessionMessageTable } from './agentSessionMessage'

export const personalAssistantTable = sqliteTable(
  'personal_assistant',
  {
    scope: text({ enum: ['global'] }).primaryKey(),
    // A missing target leaves the scope recorded so it can be repaired explicitly.
    agentId: text().references(() => agentTable.id, { onDelete: 'set null' }),
    mainSessionId: text().references(() => agentSessionTable.id, { onDelete: 'set null' })
  },
  (table) => [check('personal_assistant_global_scope_check', sql`${table.scope} = 'global'`)]
)

/** One row per accepted revision. Missing targets must not turn a replay into a new job. */
export const assistantWorkTable = sqliteTable(
  'assistant_work',
  {
    deliveryId: text().primaryKey(),
    workRef: text().notNull(),
    revision: integer().notNull(),
    ownerSessionId: text()
      .notNull()
      .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
    sourceId: text().notNull(),
    item: integer().notNull(),
    fingerprint: text().notNull(),
    title: text().notNull(),
    sessionId: text().notNull(),
    agentId: text().notNull(),
    workspaceId: text().notNull(),
    environmentId: text(),
    grantId: text(),
    createdAt: integer().notNull().$defaultFn(Date.now)
  },
  (t) => [
    uniqueIndex('assistant_work_source_item_uq').on(t.ownerSessionId, t.sourceId, t.item),
    uniqueIndex('assistant_work_revision_uq').on(t.workRef, t.revision),
    index('assistant_work_session_idx').on(t.sessionId),
    index('assistant_work_workspace_idx').on(t.workspaceId, t.createdAt),
    check('assistant_work_indices_check', sql`${t.revision} > 0 AND ${t.item} > 0`)
  ]
)

/** Relinking a conversation must not restore a revoked grant on old work. */
export const assistantLinkTable = sqliteTable('assistant_link', {
  sessionId: text()
    .primaryKey()
    .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
  grantId: text().notNull().unique(),
  coordinatorId: text()
    .notNull()
    .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
  agentId: text().notNull(),
  workspaceId: text().notNull(),
  environmentId: text(),
  anchorId: text().notNull()
})

export type AssistantWorkRow = typeof assistantWorkTable.$inferSelect
export type InsertAssistantWorkRow = typeof assistantWorkTable.$inferInsert

/** Local conversation entries and the single corrective attempt, separate from native model history. */
export const assistantPublicationTable = sqliteTable(
  'assistant_publication',
  {
    id: uuidPrimaryKeyOrdered(),
    sessionId: text()
      .notNull()
      .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
    sourceId: text()
      .notNull()
      .references(() => agentSessionMessageTable.id, { onDelete: 'cascade' }),
    kind: text({ enum: ['input', 'answer', 'progress', 'notice', 'correction'] }).notNull(),
    intent: text().notNull(),
    workRef: text(),
    revision: integer(),
    text: text().notNull().default(''),
    files: text({ mode: 'json' })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    createdAt: integer().notNull().$defaultFn(Date.now)
  },
  (t) => [
    uniqueIndex('assistant_publication_origin_intent_uq').on(t.sessionId, t.sourceId, t.intent),
    index('assistant_publication_order_idx').on(t.sessionId, t.id),
    index('assistant_publication_source_idx').on(t.sourceId)
  ]
)
export type AssistantPublicationRow = typeof assistantPublicationTable.$inferSelect

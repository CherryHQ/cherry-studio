import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import { uuidPrimaryKeyOrdered } from './_columnHelpers'
import { agentTable } from './agent'
import { agentSessionTable } from './agentSession'
import { agentSessionMessageTable } from './agentSessionMessage'
import { agentWorkspaceTable } from './agentWorkspace'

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

/** A project is an optional extension of a persistent workspace. Activation does not create a coordinator. */
export const assistantProjectTable = sqliteTable(
  'assistant_project',
  {
    workspaceId: text()
      .primaryKey()
      .references(() => agentWorkspaceTable.id, { onDelete: 'restrict' }),
    instructions: text().notNull().default(''),
    state: text({ enum: ['active', 'paused', 'archived'] })
      .notNull()
      .default('active'),
    revision: integer().notNull().default(1),
    managed: integer({ mode: 'boolean' }).notNull().default(false),
    operationKey: text().unique(),
    createdName: text(),
    agentId: text()
      .unique()
      .references(() => agentTable.id, { onDelete: 'restrict' }),
    mainSessionId: text()
      .unique()
      .references(() => agentSessionTable.id, { onDelete: 'restrict' }),
    createdAt: integer().notNull().$defaultFn(Date.now)
  },
  (t) => [
    check('assistant_project_binding_check', sql`(${t.agentId} IS NULL) = (${t.mainSessionId} IS NULL)`),
    check('assistant_project_state_check', sql`${t.state} IN ('active','paused','archived') AND ${t.revision} > 0`),
    check(
      'assistant_project_managed_check',
      sql`(${t.managed} = 1 AND ${t.operationKey} IS NOT NULL AND ${t.createdName} IS NOT NULL)
      OR (${t.managed} = 0 AND ${t.operationKey} IS NULL AND ${t.createdName} IS NULL)`
    )
  ]
)
export type AssistantProjectRow = typeof assistantProjectTable.$inferSelect
export type InsertAssistantProjectRow = typeof assistantProjectTable.$inferInsert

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
    parentDeliveryId: text(),
    jointItems: text({ mode: 'json' }).$type<string[]>(),
    createdAt: integer().notNull().$defaultFn(Date.now)
  },
  (t) => [
    uniqueIndex('assistant_work_source_item_uq').on(t.ownerSessionId, t.sourceId, t.item),
    uniqueIndex('assistant_work_revision_uq').on(t.workRef, t.revision),
    index('assistant_work_parent_idx')
      .on(t.parentDeliveryId)
      .where(sql`${t.parentDeliveryId} IS NOT NULL`),
    index('assistant_work_session_idx').on(t.sessionId),
    index('assistant_work_workspace_idx').on(t.workspaceId, t.createdAt),
    check('assistant_work_indices_check', sql`${t.revision} > 0 AND ${t.item} > 0`)
  ]
)

/** A project can finish the start turn and still owe its caller a final report. */
export const assistantAssignmentTable = sqliteTable(
  'assistant_assignment',
  {
    deliveryId: text()
      .primaryKey()
      .references(() => assistantWorkTable.deliveryId, { onDelete: 'cascade' }),
    acceptance: text().notNull(),
    replyAnchor: text().notNull(),
    projectRevision: integer().notNull(),
    outcome: text({ enum: ['success', 'partial', 'failed', 'cancelled'] }),
    finalDeliveryId: text().unique(),
    reviewDeliveryId: text().unique(),
    needsReview: integer({ mode: 'boolean' }).notNull().default(false),
    deadlineAt: integer().notNull()
  },
  (t) => [
    check(
      'assistant_assignment_outcome_check',
      sql`${t.projectRevision} > 0 AND (${t.outcome} IS NULL OR ${t.outcome} IN ('success','partial','failed','cancelled'))`
    ),
    check('assistant_assignment_final_check', sql`(${t.outcome} IS NULL) = (${t.finalDeliveryId} IS NULL)`),
    index('assistant_assignment_open_idx')
      .on(t.deadlineAt)
      .where(sql`${t.outcome} IS NULL`)
  ]
)
export type AssistantAssignmentRow = typeof assistantAssignmentTable.$inferSelect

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

export interface AssistantWorkspaceFile {
  id: string
  filename: string
  canonicalRoot: string
  relativePath: string
}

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
    project: text({ mode: 'json' }).$type<{
      workspaceId: string
      revision: number
      workspaceFiles?: readonly AssistantWorkspaceFile[]
    }>(),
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

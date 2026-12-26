import { asc, desc, sql } from 'drizzle-orm'
import { check, foreignKey, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

import type { AgentSessionDeliveryEnvelope, AgentSessionDeliveryStatus } from '@shared/ai/agentSessionDelivery'
import type { AiStreamOpenRequest } from '@shared/ai/transport'
import type { CherryMessagePart, MessageData, MessageSnapshot, MessageStats } from '@shared/data/types/message'
import type { UniqueModelId } from '@shared/data/types/model'

import { createUpdateTimestamps, uuidPrimaryKeyOrdered } from './_columnHelpers'
import { agentSessionTable } from './agentSession'
import { agentSessionContextTable } from './agentSessionContext'
import type { AssistantInput } from './personalAssistant'
import { userModelTable } from './userModel'

export const agentSessionMessageTable = sqliteTable(
  'agent_session_message',
  {
    id: uuidPrimaryKeyOrdered(),
    sessionId: text()
      .notNull()
      .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
    role: text().notNull(),
    parentId: text(),
    // Message-level metadata only; the ordered body lives in `agent_session_message_part`.
    data: text({ mode: 'json' }).$type<AgentSessionMessageStoredData>().notNull(),
    searchableText: text().notNull().default(''),
    status: text().notNull(),
    modelId: text().references(() => userModelTable.id, { onDelete: 'set null' }),
    messageSnapshot: text({ mode: 'json' }).$type<MessageSnapshot>(),
    stats: text({ mode: 'json' }).$type<MessageStats>(),
    contextId: text().references(() => agentSessionContextTable.id),
    inputContextId: text().references(() => agentSessionContextTable.id),
    nativeInputId: text(),
    // On an input: the reply Main opened for it. Queued inputs are saved before their replies,
    // so row ancestry cannot say which reply answers which input. No FK, like deliveryTurnRef.
    replyId: text(),
    pos: integer(),
    // Main-authored cross-session attribution and delivery state. Kept outside `data` so renderer
    // message edits cannot forge sender identity or mutate delivery lifecycle.
    delivery: text({ mode: 'json' }).$type<AgentSessionDeliveryEnvelope>(),
    deliveryStatus: text().$type<AgentSessionDeliveryStatus>(),
    // Application-managed soft reference to the assistant placeholder that owns a delivery turn.
    // No FK: a missing row is recovery evidence and must not silently null the reference on delete.
    deliveryTurnRef: text(),
    deliveryInReplyTo: text(),
    deliverySenderSessionId: text(),
    // Stable integer surrogate for the FTS5 content_rowid (see message.ts for full rationale):
    // trigger-assigned, local-only, nullable because the AFTER INSERT trigger fills it.
    ftsRowid: integer(),
    ...createUpdateTimestamps
  },
  (t) => [
    uniqueIndex('agent_session_message_session_id_uniq').on(t.sessionId, t.id),
    foreignKey({ columns: [t.sessionId, t.parentId], foreignColumns: [t.sessionId, t.id] }),
    check('agent_session_message_root_parent_check', sql`(${t.role} = 'root') = (${t.parentId} IS NULL)`),
    uniqueIndex('agent_session_message_native_input_uniq').on(t.inputContextId, t.nativeInputId),
    index('agent_session_message_context_idx').on(t.contextId),
    index('agent_session_message_parent_idx').on(t.sessionId, t.parentId),
    uniqueIndex('agent_session_message_root_uniq')
      .on(t.sessionId)
      .where(sql`${t.role} = 'root'`),
    index('agent_session_message_session_created_id_idx').on(t.sessionId, t.createdAt, t.id),
    index('agent_session_message_created_at_id_idx').on(desc(t.createdAt), asc(t.id)),
    // Backs findPendingAssistantMessageIds (boot reconcile); avoids a full SCAN. Plain, not
    // partial — Drizzle binds `status = ?`, which SQLite can't match to a partial index.
    index('agent_session_message_reply_idx')
      .on(t.sessionId, t.replyId)
      .where(sql`${t.replyId} IS NOT NULL`),
    index('agent_session_message_session_pos_idx')
      .on(t.sessionId, t.pos)
      .where(sql`${t.pos} IS NOT NULL`),
    index('agent_session_message_pending_reply_idx')
      .on(t.sessionId)
      .where(sql`${t.role} = 'assistant' AND ${t.status} = 'pending'`),
    index('agent_session_message_status_idx').on(t.status),
    // listLocalAgentUsage must repeat these exact expressions with literal paths; json_valid skips malformed legacy rows.
    // `->>` instead of json_extract(): drizzle-kit splits an index expression at its commas.
    index('agent_session_message_local_turn_usage_idx')
      .on(sql`${t.data} ->> '$.localTurnUsage.reportedAt'`)
      .where(sql`json_valid(${t.data}) AND json_type(${t.data}, '$.localTurnUsage') = 'object'`),
    index('agent_session_message_local_session_cost_idx')
      .on(sql`${t.data} ->> '$.localSessionCost.reportedAt'`)
      .where(sql`json_valid(${t.data}) AND json_type(${t.data}, '$.localSessionCost') = 'object'`),
    index('agent_session_message_session_local_cost_idx')
      .on(t.sessionId, desc(t.createdAt), desc(t.id))
      .where(sql`json_valid(${t.data}) AND json_type(${t.data}, '$.localSessionCost') = 'object'`),
    index('agent_session_message_active_delivery_idx')
      .on(t.sessionId)
      .where(sql`${t.deliveryStatus} IN ('accepted', 'delivering')`),
    index('agent_session_message_active_sender_delivery_idx')
      .on(t.deliverySenderSessionId)
      .where(sql`${t.deliveryStatus} IN ('accepted', 'delivering')`),
    index('agent_session_message_unsettled_status_idx')
      .on(t.sessionId)
      .where(sql`${t.status} = 'pending'`),
    // Backs the model_id FK's ON DELETE SET NULL — same rationale as message_model_id_idx.
    index('agent_session_message_model_id_idx').on(t.modelId),
    index('agent_session_message_delivery_status_idx').on(t.deliveryStatus),
    index('agent_session_message_delivery_turn_ref_idx').on(t.deliveryTurnRef),
    index('agent_session_message_delivery_sender_idx').on(t.deliverySenderSessionId, t.createdAt, t.id),
    uniqueIndex('agent_session_message_delivery_reply_uniq').on(t.deliveryInReplyTo),
    // FTS5 content_rowid key — UNIQUE so its index keeps the per-row MAX(fts_rowid)+1 assignment
    // O(log N) (see ftsRowid column + message.ts for the rationale).
    uniqueIndex('agent_session_message_fts_rowid_uniq').on(t.ftsRowid),
    check('agent_session_message_role_check', sql`${t.role} IN ('root', 'user', 'assistant', 'system')`),
    check('agent_session_message_status_check', sql`${t.status} IN ('pending', 'success', 'error', 'paused')`),
    check(
      'agent_session_message_delivery_status_check',
      sql`${t.deliveryStatus} IS NULL OR ${t.deliveryStatus} IN ('accepted', 'delivering', 'consumed', 'failed')`
    ),
    check(
      'agent_session_message_delivery_turn_ref_check',
      sql`(${t.deliveryStatus} = 'delivering' AND ${t.deliveryTurnRef} IS NOT NULL) OR (${t.deliveryStatus} != 'delivering' AND ${t.deliveryTurnRef} IS NULL) OR (${t.deliveryStatus} IS NULL AND ${t.deliveryTurnRef} IS NULL)`
    )
  ]
)

/** Harness-internal metadata forbidden on Product Message stored JSON payloads. */
export type ForbiddenHarnessFields = {
  runtimeHistoryOnly?: never
  runtimeAnchor?: never
  nativeSessionId?: never
  runtimeResumeToken?: never
}

/** Stored only on a Main-validated busy coordinator input, never in a public message. */
export type CoordinatorInputOptions = Pick<
  Extract<AiStreamOpenRequest, { trigger: 'submit-message' }>,
  'reasoningEffort' | 'serviceTier' | 'fastMode' | 'followUp'
> & { modelId?: UniqueModelId }

export interface CoordinatorArtifactRegistration {
  path: string
  fileEntryId: string
  url: string
  mediaType: string
}

export type AgentSessionMessageStoredData = Omit<MessageData, 'parts'> & {
  deliveryReplyAnchor?: string
  nativePlaced?: true
  locallyHandled?: boolean
  stagedFollowup?: true
  coordinatorInput?: CoordinatorInputOptions
  paInput?: AssistantInput
  /** Main-rendered facts only. An empty string commits the absence of a reminder. */
  paReminder?: string
  paCorrected?: true
  /** Read-only receipt history after the workspace containing the original delivery is deleted. */
  retiredWorkOutcome?: 'success' | 'failed' | 'interrupted' | 'partial' | 'cancelled' | null
  /** Pre-declaration releases only. New turns store content in Pi parts. */
  paHistorical?: readonly {
    id: string
    createdAt: number
    kind: 'answer' | 'notice' | 'progress'
    text: string
    files: string[]
    workRef?: string | null
    revision?: number | null
    intent: string
    workspaceId?: string | null
  }[]
  /** Main-registered results on the work request, kept outside public message data. */
  coordinatorArtifacts?: readonly CoordinatorArtifactRegistration[]
  coordinatedWork?: true
  managedScheduleRunId?: string
} & ForbiddenHarnessFields

export type AgentSessionMessageRow = typeof agentSessionMessageTable.$inferSelect
export type InsertAgentSessionMessageRow = typeof agentSessionMessageTable.$inferInsert

/** One ordered body part of an agent-session message. */
export const agentSessionMessagePartTable = sqliteTable(
  'agent_session_message_part',
  {
    id: uuidPrimaryKeyOrdered(),
    messageId: text()
      .notNull()
      .references(() => agentSessionMessageTable.id, { onDelete: 'cascade' }),
    sessionId: text()
      .notNull()
      .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
    seq: integer().notNull(),
    type: text().notNull(),
    payload: text({ mode: 'json' }).$type<CherryMessagePart>().notNull(),
    pos: integer(),
    ...createUpdateTimestamps
  },
  (t) => [
    uniqueIndex('agent_session_message_part_message_seq_uniq').on(t.messageId, t.seq),
    index('agent_session_message_part_session_idx').on(t.sessionId),
    uniqueIndex('agent_session_message_part_pos_uniq').on(t.sessionId, t.pos),
    index('agent_session_message_part_approval_requested_idx')
      .on(t.messageId)
      .where(sql`json_extract(${t.payload}, '$.state') = 'approval-requested'`),
    index('agent_session_message_part_data_clear_idx')
      .on(t.messageId)
      .where(sql`${t.type} = 'data-clear'`),
    index('agent_session_message_part_tool_call_idx')
      .on(t.sessionId, sql`${t.payload} ->> '$.toolCallId'`)
      .where(sql`${t.type} = 'dynamic-tool' OR ${t.type} LIKE 'tool-%'`)
  ]
)

export type AgentSessionMessagePartRow = typeof agentSessionMessagePartTable.$inferSelect
export type InsertAgentSessionMessagePartRow = typeof agentSessionMessagePartTable.$inferInsert

export const agentSessionToolOutputTable = sqliteTable(
  'agent_session_tool_output',
  {
    messageId: text()
      .notNull()
      .references(() => agentSessionMessageTable.id, { onDelete: 'cascade' }),
    toolCallId: text().notNull(),
    partId: text().notNull().default(''),
    sessionId: text()
      .notNull()
      .references(() => agentSessionTable.id, { onDelete: 'cascade' }),
    output: text({ mode: 'json' }).$type<unknown>().notNull(),
    ...createUpdateTimestamps
  },
  (t) => [
    primaryKey({ columns: [t.messageId, t.toolCallId, t.partId] }),
    index('agent_session_tool_output_session_idx').on(t.sessionId)
  ]
)

export type AgentSessionToolOutputRow = typeof agentSessionToolOutputTable.$inferSelect
export type InsertAgentSessionToolOutputRow = typeof agentSessionToolOutputTable.$inferInsert

export const AGENT_SESSION_MESSAGE_INSERT_TRIGGER_NAME = 'agent_session_message_ai'
export const AGENT_SESSION_MESSAGE_INSERT_TRIGGER_SQL = `CREATE TRIGGER ${AGENT_SESSION_MESSAGE_INSERT_TRIGGER_NAME} AFTER INSERT ON agent_session_message BEGIN
  UPDATE agent_session_message SET
    fts_rowid = (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM agent_session_message)
  WHERE id = NEW.id;
  INSERT INTO agent_session_message_fts(rowid, searchable_text)
  SELECT fts_rowid, searchable_text FROM agent_session_message WHERE id = NEW.id;
END`

/**
 * FTS5 SQL statements for agent session message full-text search.
 *
 * Drizzle does not manage virtual tables or triggers, so these are executed through DbService
 * custom SQL after migrations. The FTS index is keyed on the stable `fts_rowid` column (NOT the
 * implicit rowid, which a table rebuild or VACUUM would reshuffle — see schemas/message.ts). The
 * triggers assign `fts_rowid` and mirror `searchable_text` into the FTS index. Part writers own
 * `searchable_text` (see `replaceAgentSessionMessagePartsTx`), since the body lives in
 * `agent_session_message_part` rather than in a JSON column a trigger could read.
 *
 * Only `text` parts are indexed — NOT `reasoning`. Reasoning parts hold the model's hidden
 * chain-of-thought, which the session UI does not render; indexing it would leak that hidden
 * text through global-search snippets (which read `searchable_text` verbatim). This matches the
 * chat `message` table's searchable-text expression, which likewise excludes reasoning.
 */
export const AGENT_SESSION_MESSAGE_FTS_STATEMENTS: string[] = [
  // Keyed on the stable `fts_rowid` column, not the implicit rowid (which a table rebuild or
  // VACUUM would reshuffle, silently desyncing this external-content index). See message.ts.
  `CREATE VIRTUAL TABLE IF NOT EXISTS agent_session_message_fts USING fts5(
    searchable_text,
    content='agent_session_message',
    content_rowid='fts_rowid',
    tokenize='trigram'
  )`,

  // DROP+CREATE so body / fts_rowid-wiring changes take effect on existing DBs.
  `DROP TRIGGER IF EXISTS ${AGENT_SESSION_MESSAGE_INSERT_TRIGGER_NAME}`,
  `DROP TRIGGER IF EXISTS agent_session_message_ad`,
  `DROP TRIGGER IF EXISTS agent_session_message_au`,

  AGENT_SESSION_MESSAGE_INSERT_TRIGGER_SQL,

  `CREATE TRIGGER agent_session_message_ad AFTER DELETE ON agent_session_message BEGIN
    INSERT INTO agent_session_message_fts(agent_session_message_fts, rowid, searchable_text)
    VALUES ('delete', OLD.fts_rowid, OLD.searchable_text);
  END`,

  `CREATE TRIGGER agent_session_message_au AFTER UPDATE OF searchable_text ON agent_session_message
    WHEN OLD.searchable_text IS NOT NEW.searchable_text BEGIN
    INSERT INTO agent_session_message_fts(agent_session_message_fts, rowid, searchable_text)
    VALUES ('delete', OLD.fts_rowid, OLD.searchable_text);
    INSERT INTO agent_session_message_fts(rowid, searchable_text) VALUES (NEW.fts_rowid, NEW.searchable_text);
  END`
]

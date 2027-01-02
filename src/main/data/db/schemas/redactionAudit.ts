import { sql } from 'drizzle-orm'
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

import {
  type RedactionAuditStatus,
  RedactionAuditStatusSchema,
  type RedactionCategory,
  RedactionCategorySchema,
  type RedactionLayer,
  RedactionLayerSchema,
  type RedactionRequestSourceType,
  RedactionRequestSourceTypeSchema
} from '@shared/data/types/redaction'

import { uuidPrimaryKeyOrdered } from './_columnHelpers'

const sqlEnumValues = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ')
const sourceTypeCheckValues = sqlEnumValues(RedactionRequestSourceTypeSchema.options)
const statusCheckValues = sqlEnumValues(RedactionAuditStatusSchema.options)
const layerCheckValues = sqlEnumValues(RedactionLayerSchema.options)
const categoryCheckValues = sqlEnumValues(RedactionCategorySchema.options)

/** Per-request redaction inspection summary written asynchronously outside the AI critical path. */
export const redactionRequestAuditTable = sqliteTable(
  'redaction_request_audit',
  {
    id: uuidPrimaryKeyOrdered(),
    requestId: text().notNull(),
    sessionId: text().notNull(),
    sourceType: text().$type<RedactionRequestSourceType>().notNull(),
    sourceName: text().notNull(),
    sourceAgentId: text(),
    providerId: text().notNull(),
    providerName: text().notNull(),
    modelId: text().notNull(),
    status: text().$type<RedactionAuditStatus>().notNull(),
    degradedReason: text(),
    redactedCount: integer().notNull().default(0),
    distinctValueCount: integer().notNull().default(0),
    restoredCount: integer().notNull().default(0),
    unrestoredCount: integer().notNull().default(0),
    secretHits: integer().notNull().default(0),
    ruleHits: integer().notNull().default(0),
    localModelHits: integer().notNull().default(0),
    createdAt: integer()
      .notNull()
      .$defaultFn(() => Date.now())
  },
  (t) => [
    index('redaction_request_audit_created_at_idx').on(t.createdAt),
    index('redaction_request_audit_source_created_idx').on(t.sourceType, t.createdAt),
    index('redaction_request_audit_provider_created_idx').on(t.providerId, t.createdAt),
    index('redaction_request_audit_session_idx').on(t.sessionId),
    check('redaction_request_audit_source_type_check', sql`${t.sourceType} IN (${sql.raw(sourceTypeCheckValues)})`),
    check('redaction_request_audit_status_check', sql`${t.status} IN (${sql.raw(statusCheckValues)})`)
  ]
)

/**
 * Per-value redaction hits linked to one request audit row.
 * Option B stores a masked preview + SHA-256 fingerprint plus safeStorage-encrypted
 * original text (null when secure OS storage is unavailable or uses Linux basic_text).
 */
export const redactionValueHitTable = sqliteTable(
  'redaction_value_hit',
  {
    id: uuidPrimaryKeyOrdered(),
    requestAuditId: text()
      .notNull()
      .references(() => redactionRequestAuditTable.id, { onDelete: 'cascade' }),
    valueHash: text().notNull(),
    maskedPreview: text().notNull(),
    encryptedOriginal: text(),
    placeholder: text().notNull(),
    layer: text().$type<RedactionLayer>().notNull(),
    category: text().$type<RedactionCategory>().notNull(),
    occurrences: integer().notNull().default(1),
    restoredOccurrences: integer().notNull().default(0),
    createdAt: integer()
      .notNull()
      .$defaultFn(() => Date.now())
  },
  (t) => [
    index('redaction_value_hit_request_idx').on(t.requestAuditId),
    index('redaction_value_hit_hash_created_idx').on(t.valueHash, t.createdAt),
    index('redaction_value_hit_created_at_idx').on(t.createdAt),
    check('redaction_value_hit_layer_check', sql`${t.layer} IN (${sql.raw(layerCheckValues)})`),
    check('redaction_value_hit_category_check', sql`${t.category} IN (${sql.raw(categoryCheckValues)})`)
  ]
)

export type RedactionRequestAuditRow = typeof redactionRequestAuditTable.$inferSelect
export type InsertRedactionRequestAuditRow = typeof redactionRequestAuditTable.$inferInsert
export type RedactionValueHitRow = typeof redactionValueHitTable.$inferSelect
export type InsertRedactionValueHitRow = typeof redactionValueHitTable.$inferInsert

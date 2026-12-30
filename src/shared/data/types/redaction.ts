/**
 * Shared domain contracts, validation schemas, and audit DTOs for local privacy redaction.
 * Keep this module pure so main, preload, and renderer can share the same contracts.
 */

import * as z from 'zod'

/** Prefix that anchors streaming placeholder restoration; ordinary text without it streams immediately. */
export const REDACTION_PLACEHOLDER_PREFIX = '[CS_'

/** Matches JSON-safe session placeholders such as `[CS_SECRET_1]` or `[CS_EMAIL_2]`. */
export const REDACTION_PLACEHOLDER_RE = /\[CS_[A-Z_]+_\d+\]/g

/** Maximum buffered length when probing a trailing potential placeholder prefix. */
export const REDACTION_MAX_PLACEHOLDER_LENGTH = 48

export const REDACTION_LAYERS = ['secret', 'rule', 'local_model'] as const
export const RedactionLayerSchema = z.enum(REDACTION_LAYERS)
export type RedactionLayer = z.infer<typeof RedactionLayerSchema>

export const REDACTION_CATEGORIES = [
  'api_key',
  'private_key',
  'token',
  'connection_string',
  'password',
  'email',
  'phone',
  'id_card',
  'bank_card',
  'ip_address',
  'person',
  'address',
  'account',
  'url',
  'date',
  'custom'
] as const
export const RedactionCategorySchema = z.enum(REDACTION_CATEGORIES)
export type RedactionCategory = z.infer<typeof RedactionCategorySchema>

export const REDACTION_FAILURE_MODES = ['fail-open', 'fail-closed'] as const
export const RedactionFailureModeSchema = z.enum(REDACTION_FAILURE_MODES)
export type RedactionFailureMode = z.infer<typeof RedactionFailureModeSchema>

export const REDACTION_RETENTION_DAYS = [7, 30] as const
export const RedactionRetentionDaysSchema = z.union([z.literal(7), z.literal(30)])
export type RedactionRetentionDays = z.infer<typeof RedactionRetentionDaysSchema>

export const REDACTION_REQUEST_SOURCE_TYPES = ['chat', 'agent', 'gateway'] as const
export const RedactionRequestSourceTypeSchema = z.enum(REDACTION_REQUEST_SOURCE_TYPES)
export type RedactionRequestSourceType = z.infer<typeof RedactionRequestSourceTypeSchema>

export const REDACTION_AUDIT_STATUSES = ['clean', 'redacted', 'degraded', 'bypassed'] as const
export const RedactionAuditStatusSchema = z.enum(REDACTION_AUDIT_STATUSES)
export type RedactionAuditStatus = z.infer<typeof RedactionAuditStatusSchema>

export const REDACTION_STORAGE_MODES = ['encrypted', 'masked_only'] as const
export const RedactionStorageModeSchema = z.enum(REDACTION_STORAGE_MODES)
export type RedactionStorageMode = z.infer<typeof RedactionStorageModeSchema>

export const MAX_CUSTOM_RULE_PATTERN_LENGTH = 256

export const RedactionCustomRuleSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  pattern: z.string().min(1).max(MAX_CUSTOM_RULE_PATTERN_LENGTH),
  isRegex: z.boolean(),
  category: RedactionCategorySchema,
  enabled: z.boolean()
})
export type RedactionCustomRule = z.infer<typeof RedactionCustomRuleSchema>

export const RedactionWhitelistItemSchema = z.object({
  id: z.string().min(1),
  value: z.string().min(1).max(256),
  note: z.string().max(120).optional(),
  createdAt: z.number().int().nonnegative()
})
export type RedactionWhitelistItem = z.infer<typeof RedactionWhitelistItemSchema>

export const RedactionLayersConfigSchema = z.object({
  secrets: z.boolean(),
  rules: z.boolean(),
  localModel: z.boolean()
})
export type RedactionLayersConfig = z.infer<typeof RedactionLayersConfigSchema>

export const RedactionSettingsSchema = z.object({
  enabled: z.boolean(),
  layers: RedactionLayersConfigSchema,
  customRules: z.array(RedactionCustomRuleSchema),
  whitelist: z.array(RedactionWhitelistItemSchema),
  exemptProviderIds: z.array(z.string().min(1)),
  exemptModelIds: z.array(z.string().min(1)),
  exemptLocalModels: z.boolean(),
  retentionDays: RedactionRetentionDaysSchema,
  failureMode: RedactionFailureModeSchema
})
export type RedactionSettings = z.infer<typeof RedactionSettingsSchema>
export type RedactionEntries = Pick<RedactionSettings, 'customRules' | 'whitelist'>
export type RedactionPreferences = Omit<RedactionSettings, keyof RedactionEntries>

export const DEFAULT_REDACTION_SETTINGS: RedactionSettings = {
  enabled: false,
  layers: {
    secrets: true,
    rules: true,
    localModel: false
  },
  customRules: [],
  whitelist: [],
  exemptProviderIds: [],
  exemptModelIds: [],
  exemptLocalModels: true,
  retentionDays: 30,
  failureMode: 'fail-open'
}

/** Validates a custom regex pattern without executing it against untrusted input. */
export function validateCustomRulePattern(pattern: string, isRegex: boolean): string | null {
  if (!pattern.trim()) return 'empty'
  if (pattern.length > MAX_CUSTOM_RULE_PATTERN_LENGTH) return 'too_long'
  if (!isRegex) return null
  try {
    new RegExp(pattern, 'gu')
    return null
  } catch {
    return 'invalid_regex'
  }
}

export const PLACEHOLDER_LABEL_BY_CATEGORY: Record<RedactionCategory, string> = {
  api_key: 'API_KEY',
  private_key: 'PRIVATE_KEY',
  token: 'TOKEN',
  connection_string: 'CONN_STR',
  password: 'PASSWORD',
  email: 'EMAIL',
  phone: 'PHONE',
  id_card: 'ID_CARD',
  bank_card: 'BANK_CARD',
  ip_address: 'IP',
  person: 'PERSON',
  address: 'ADDRESS',
  account: 'ACCOUNT',
  url: 'URL',
  date: 'DATE',
  custom: 'CUSTOM'
}

export function formatRedactionPlaceholder(category: RedactionCategory, index: number): string {
  return `${REDACTION_PLACEHOLDER_PREFIX}${PLACEHOLDER_LABEL_BY_CATEGORY[category]}_${index}]`
}

export const RedactionAuditRecordSchema = z.object({
  id: z.string(),
  requestId: z.string(),
  sessionId: z.string(),
  sourceType: RedactionRequestSourceTypeSchema,
  sourceName: z.string(),
  providerId: z.string(),
  providerName: z.string(),
  modelId: z.string(),
  status: RedactionAuditStatusSchema,
  degradedReason: z.string().nullable(),
  redactedCount: z.number().int().nonnegative(),
  distinctValueCount: z.number().int().nonnegative(),
  restoredCount: z.number().int().nonnegative(),
  unrestoredCount: z.number().int().nonnegative(),
  secretHits: z.number().int().nonnegative(),
  ruleHits: z.number().int().nonnegative(),
  localModelHits: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative()
})
export type RedactionAuditRecord = z.infer<typeof RedactionAuditRecordSchema>

export const RedactionValueHitRecordSchema = z.object({
  id: z.string(),
  requestAuditId: z.string(),
  valueHash: z.string(),
  maskedPreview: z.string(),
  canReveal: z.boolean(),
  placeholder: z.string(),
  layer: RedactionLayerSchema,
  category: RedactionCategorySchema,
  occurrences: z.number().int().nonnegative(),
  restoredOccurrences: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative()
})
export type RedactionValueHitRecord = z.infer<typeof RedactionValueHitRecordSchema>

export const RedactionDistinctValueItemSchema = z.object({
  valueHash: z.string(),
  maskedPreview: z.string(),
  canReveal: z.boolean(),
  layer: RedactionLayerSchema,
  category: RedactionCategorySchema,
  totalOccurrences: z.number().int().nonnegative(),
  restoredOccurrences: z.number().int().nonnegative(),
  requestCount: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative(),
  sources: z.array(z.string()),
  providers: z.array(z.string())
})
export type RedactionDistinctValueItem = z.infer<typeof RedactionDistinctValueItemSchema>

export const RedactionTimelineBucketSchema = z.object({
  date: z.string(),
  redactedCount: z.number().int().nonnegative(),
  checkedRequestCount: z.number().int().nonnegative()
})
export type RedactionTimelineBucket = z.infer<typeof RedactionTimelineBucketSchema>

export const RedactionSourceSummarySchema = z.object({
  sourceType: RedactionRequestSourceTypeSchema,
  sourceName: z.string(),
  checkedRequestCount: z.number().int().nonnegative(),
  redactedRequestCount: z.number().int().nonnegative(),
  redactedCount: z.number().int().nonnegative(),
  ruleOnlyCount: z.number().int().nonnegative()
})
export type RedactionSourceSummary = z.infer<typeof RedactionSourceSummarySchema>

export const RedactionFlowEdgeSchema = z.object({
  sourceName: z.string(),
  providerId: z.string(),
  providerName: z.string(),
  redactedCount: z.number().int().nonnegative(),
  requestCount: z.number().int().nonnegative()
})
export type RedactionFlowEdge = z.infer<typeof RedactionFlowEdgeSchema>

export const RedactionOverviewStatsSchema = z.object({
  days: RedactionRetentionDaysSchema,
  redactedCount: z.number().int().nonnegative(),
  distinctValueCount: z.number().int().nonnegative(),
  checkedRequestCount: z.number().int().nonnegative(),
  redactedRequestCount: z.number().int().nonnegative(),
  degradedRequestCount: z.number().int().nonnegative(),
  restoredCount: z.number().int().nonnegative(),
  unrestoredCount: z.number().int().nonnegative(),
  secretHits: z.number().int().nonnegative(),
  ruleHits: z.number().int().nonnegative(),
  localModelHits: z.number().int().nonnegative(),
  timeline: z.array(RedactionTimelineBucketSchema),
  sources: z.array(RedactionSourceSummarySchema),
  flowEdges: z.array(RedactionFlowEdgeSchema)
})
export type RedactionOverviewStats = z.infer<typeof RedactionOverviewStatsSchema>

export const RedactionLiveEventSchema = RedactionAuditRecordSchema
export type RedactionLiveEvent = RedactionAuditRecord

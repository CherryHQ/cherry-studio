/**
 * Topic entity types
 *
 * Topics are containers for messages. They reference the last-used assistant.
 */

import * as z from 'zod'

import { GroupIdSchema } from './group'
import { TraceIdSchema } from './trace'

export const TOPIC_NAME_MAX_LENGTH = 255

export const TopicIdSchema = z.uuidv4()
export const TopicNameSchema = z.string().min(1).max(TOPIC_NAME_MAX_LENGTH)
/** Entity-side name validator: DB DEFAULT '' means a stored row may have an empty name. */
export const TopicNameEntitySchema = z.string().max(TOPIC_NAME_MAX_LENGTH)

/**
 * Sparse per-conversation overrides stored as a single nullable JSON column on `topic`.
 * Omitted fields inherit the assistant's settings; when all active override flags are
 * absent, the normalized value is `undefined` (DB `NULL`).
 */
export const TopicSettingsSchema = z.strictObject({
  /** Tri-state: undefined = inherit assistant; false = explicitly disable (use model default); true = explicitly enable */
  enableTemperature: z.boolean().optional(),
  /** Saved alongside enableTemperature so toggling retains the chosen value */
  temperature: z.number().min(0).max(2).optional(),
  /** Tri-state: undefined = inherit assistant prompt; string (including "") = override session system prompt */
  prompt: z.string().optional(),
  /** Tri-state: undefined = inherit assistant streamOutput; boolean = override streaming toggle */
  streamOutput: z.boolean().optional()
})
export type TopicSettings = z.infer<typeof TopicSettingsSchema>

export function normalizeTopicSettings(settings: TopicSettings | null | undefined): TopicSettings | undefined {
  if (!settings) return undefined
  const hasActiveOverride =
    settings.enableTemperature !== undefined || settings.prompt !== undefined || settings.streamOutput !== undefined
  if (!hasActiveOverride) return undefined
  const normalized: TopicSettings = {}
  if (settings.enableTemperature !== undefined) {
    normalized.enableTemperature = settings.enableTemperature
    if (settings.temperature !== undefined) {
      normalized.temperature = settings.temperature
    }
  }
  if (settings.prompt !== undefined) {
    normalized.prompt = settings.prompt
  }
  if (settings.streamOutput !== undefined) {
    normalized.streamOutput = settings.streamOutput
  }
  return normalized
}

export function hasTopicSettingsOverrides(settings: TopicSettings | null | undefined): boolean {
  return normalizeTopicSettings(settings) !== undefined
}

/**
 * Complete topic entity as stored in database.
 *
 * Pin state lives in the polymorphic `pin` table (entityType='topic'); the
 * legacy `isPinned` / `pinnedOrder` fields were dropped during the v2.x
 * migration. Order is stored as a global fractional-indexing `orderKey`.
 */
export const TopicSchema = z.strictObject({
  /** Topic ID */
  id: TopicIdSchema,
  /** Topic name (may be '' for untitled topics; DTO callers should validate non-empty via TopicNameSchema). */
  name: TopicNameEntitySchema,
  /** Whether the name was manually edited by user */
  isNameManuallyEdited: z.boolean(),
  /** Last-used assistant ID (updated on message send) */
  assistantId: z.string().optional(),
  /** Optional custom group ID */
  groupId: GroupIdSchema.optional(),
  /** Active node ID in the message tree */
  activeNodeId: z.string().optional(),
  /** Sparse per-conversation parameter overrides (temperature, system prompt, streamOutput). */
  settings: TopicSettingsSchema.optional(),
  /** Container-level OTel trace id */
  traceId: TraceIdSchema.optional(),
  /** Global fractional-indexing order key. */
  orderKey: z.string(),
  /** Last real conversation activity timestamp (ISO string). */
  lastActivityAt: z.iso.datetime(),
  /** Creation timestamp (ISO string) */
  createdAt: z.iso.datetime(),
  /** Last update timestamp (ISO string) */
  updatedAt: z.iso.datetime(),
  /**
   * Recycle Bin timestamp (ISO string) — present iff the topic is trashed.
   * Read-only: set via Delete and cleared via the Restore endpoints,
   * never writable through Create/Update DTOs.
   */
  deletedAt: z.iso.datetime().optional()
})
export type Topic = z.infer<typeof TopicSchema>

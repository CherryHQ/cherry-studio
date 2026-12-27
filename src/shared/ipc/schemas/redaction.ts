import * as z from 'zod'

import { RedactionListQuerySchema } from '@shared/data/api/schemas/redaction'
import { UniqueModelIdSchema } from '@shared/data/types/model'
import {
  RedactionAuditRecordSchema,
  RedactionCustomRuleSchema,
  RedactionDistinctValueItemSchema,
  RedactionFailureModeSchema,
  RedactionLayersConfigSchema,
  type RedactionLiveEvent,
  RedactionRetentionDaysSchema,
  RedactionWhitelistItemSchema
} from '@shared/data/types/redaction'

import { defineRoute } from '../define'

const auditSearchInput = RedactionListQuerySchema.extend({
  search: z.string().trim().min(1).max(120)
})

export const redactionRequestSchemas = {
  'redaction.search_requests': defineRoute({
    input: auditSearchInput,
    output: z.array(RedactionAuditRecordSchema)
  }),
  'redaction.search_values': defineRoute({
    input: auditSearchInput,
    output: z.array(RedactionDistinctValueItemSchema)
  }),
  'redaction.update_settings': defineRoute({
    input: z.discriminatedUnion('action', [
      z.object({ action: z.literal('enabled'), value: z.boolean() }),
      z.object({ action: z.literal('failureMode'), value: RedactionFailureModeSchema }),
      z.object({ action: z.literal('retentionDays'), value: RedactionRetentionDaysSchema }),
      z.object({ action: z.literal('exemptLocalModels'), value: z.boolean() }),
      z.object({ action: z.literal('setLayer'), layer: RedactionLayersConfigSchema.keyof(), enabled: z.boolean() }),
      z.object({ action: z.literal('addRule'), rule: RedactionCustomRuleSchema.omit({ id: true }) }),
      z.object({ action: z.literal('toggleRule'), id: z.string().min(1), enabled: z.boolean() }),
      z.object({ action: z.literal('removeRule'), id: z.string().min(1) }),
      z.object({
        action: z.literal('addWhitelistItem'),
        value: z.string().trim().pipe(RedactionWhitelistItemSchema.shape.value),
        note: RedactionWhitelistItemSchema.shape.note
      }),
      z.object({ action: z.literal('removeWhitelistItem'), id: z.string().min(1) }),
      z.object({ action: z.literal('setProviderExemption'), providerId: z.string().min(1), exempt: z.boolean() }),
      // Old preferences can contain a raw model ID. Allow removing it, but only exempt provider-qualified IDs.
      z
        .object({ action: z.literal('setModelExemption'), modelId: z.string().min(1), exempt: z.boolean() })
        .refine(({ modelId, exempt }) => !exempt || UniqueModelIdSchema.safeParse(modelId).success)
    ]),
    output: z.void()
  }),
  'redaction.reveal_value': defineRoute({
    input: z.object({ valueHash: z.string().min(1) }),
    output: z.object({ value: z.string().nullable() })
  }),
  'redaction.whitelist_by_hash': defineRoute({
    input: z.object({ valueHash: z.string().min(1), note: z.string().max(120).optional() }),
    output: z.object({ added: z.boolean() })
  }),
  'redaction.clear_logs': defineRoute({
    input: z.void(),
    output: z.object({ deletedCount: z.number().int().nonnegative() })
  }),
  'redaction.cleanup_expired': defineRoute({
    input: z.object({ retentionDays: RedactionRetentionDaysSchema.optional() }),
    output: z.object({ deletedCount: z.number().int().nonnegative() })
  })
}

export type RedactionEventSchemas = {
  'redaction.live_event': RedactionLiveEvent
}

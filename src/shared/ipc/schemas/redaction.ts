import * as z from 'zod'

import { RedactionRetentionDaysSchema, type RedactionLiveEvent } from '@shared/data/types/redaction'

import { defineRoute } from '../define'

export const redactionRequestSchemas = {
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

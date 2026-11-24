import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk'
import * as z from 'zod'

const SessionStoreEntryEnvelopeSchema = z.object({
  type: z.string(),
  uuid: z.string().optional(),
  timestamp: z.string().optional()
})

// The SDK treats other fields as opaque JSON; returning an object-schema result would rewrite that payload.
export const SessionStoreEntrySchema = z.custom<SessionStoreEntry>(
  (value: unknown) => SessionStoreEntryEnvelopeSchema.safeParse(value).success
)

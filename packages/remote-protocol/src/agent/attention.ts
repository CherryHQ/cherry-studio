import * as z from 'zod'

import { decimal, opaqueId, pageOf, pageParams, timestamp, unicodeText } from '../values'
import { method } from './primitives'
import { interactionSummarySchema } from './resources'

export const attentionKindSchema = z.enum(['interaction', 'execution'])
export const catalogDomainSchema = z.enum(['agents', 'sessions', 'attention'])

export const attentionSummarySchema = z.looseObject({
  pendingInteractionCount: z.number().int().nonnegative(),
  activeExecutionCount: z.number().int().nonnegative()
})

const attentionBase = {
  sessionId: opaqueId,
  agentId: opaqueId,
  sessionTitle: unicodeText.max(4096),
  updatedAt: timestamp
}

export const attentionItemSchema = z.discriminatedUnion('kind', [
  z.looseObject({
    ...attentionBase,
    kind: z.literal('interaction'),
    requestedAt: timestamp,
    interaction: interactionSummarySchema
  }),
  z.looseObject({
    ...attentionBase,
    kind: z.literal('execution'),
    executionId: opaqueId,
    status: z.enum(['running', 'awaiting-approval', 'finalizing']),
    pendingInteractionCount: z.number().int().nonnegative().optional()
  })
])

export const attentionMethods = {
  'agent.attention.list': method(
    z.strictObject({
      agentId: opaqueId.optional(),
      kinds: z.array(attentionKindSchema).min(1).max(2).optional(),
      ...pageParams
    }),
    pageOf(attentionItemSchema).extend({
      catalogEpoch: opaqueId,
      catalogRevision: decimal,
      attentionRevision: decimal,
      summary: attentionSummarySchema.optional()
    })
  ),
  'agent.catalog.sync': method(
    z.strictObject({
      catalogEpoch: opaqueId.optional(),
      sinceRevision: decimal.optional(),
      agentId: opaqueId.optional()
    }),
    z.looseObject({
      catalogEpoch: opaqueId,
      catalogRevision: decimal,
      attentionRevision: decimal,
      changed: z.boolean(),
      domains: z.array(catalogDomainSchema).max(16),
      pendingInteractionCount: z.number().int().nonnegative(),
      activeExecutionCount: z.number().int().nonnegative(),
      changedSessionIds: z.array(opaqueId).max(256).optional(),
      truncated: z.boolean().optional()
    })
  )
}

export type AttentionMethod = keyof typeof attentionMethods
export type AttentionKind = z.infer<typeof attentionKindSchema>
export type CatalogDomain = z.infer<typeof catalogDomainSchema>
export type AttentionSummary = z.infer<typeof attentionSummarySchema>
export type AttentionItem = z.infer<typeof attentionItemSchema>

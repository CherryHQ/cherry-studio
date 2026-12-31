import * as z from 'zod'

import { decimal, digest, opaqueId, pageOf, pageParams, unicodeText } from '../values'
import { commandMethod, method, sessionCommand, sessionTarget } from './primitives'
import { uploadReferencesSchema } from './uploads'

export const followupPersistenceSchema = z.enum(['durable', 'memory'])
export const followupStateSchema = z.enum(['queued', 'editing', 'sending'])

/** Bounded lightweight summary carried on sessionSchema.followups without leaking queue contents. */
export const followupSummarySchema = z.looseObject({
  revision: decimal,
  count: z.number().int().nonnegative(),
  paused: z.boolean(),
  persistence: followupPersistenceSchema,
  canPause: z.boolean(),
  canSteer: z.boolean()
})

/** Public attachment metadata on a queued follow-up; never exposes host paths or internal URLs. */
export const followupAttachmentSchema = z.looseObject({
  attachmentId: opaqueId,
  filename: unicodeText.max(1024),
  mediaType: z.string().min(1).max(128),
  byteLength: decimal.optional(),
  sha256: digest.optional()
})

export const followupItemSchema = z.looseObject({
  followupId: opaqueId,
  revision: decimal,
  text: unicodeText.max(32_768),
  attachments: z.array(followupAttachmentSchema).max(64),
  state: followupStateSchema
})

const followupOrderSchema = z
  .array(opaqueId)
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length)

export const followupMethods = {
  'agent.followups.list': method(
    z.strictObject({ ...sessionTarget, ...pageParams }),
    pageOf(followupItemSchema).extend({
      queueRevision: decimal,
      paused: z.boolean(),
      persistence: followupPersistenceSchema,
      canPause: z.boolean(),
      canSteer: z.boolean()
    })
  ),
  'agent.followups.enqueue': commandMethod(
    z
      .strictObject({
        ...sessionCommand,
        text: unicodeText.max(32_768),
        attachments: uploadReferencesSchema.optional(),
        selectionId: opaqueId.optional(),
        mode: z.enum(['queue', 'steer']).optional(),
        expectedExecutionId: opaqueId.optional()
      })
      .refine((input) => Boolean(input.text.trim()) || Boolean(input.attachments?.length))
  ),
  'agent.followups.steer': commandMethod(
    z.strictObject({
      ...sessionCommand,
      followupId: opaqueId,
      expectedRevision: decimal,
      expectedExecutionId: opaqueId
    })
  ),
  'agent.followups.edit': commandMethod(
    z
      .strictObject({
        ...sessionCommand,
        followupId: opaqueId,
        expectedRevision: decimal,
        text: unicodeText.max(32_768),
        retainAttachmentIds: z
          .array(opaqueId)
          .max(64)
          .refine((ids) => new Set(ids).size === ids.length)
          .optional(),
        addAttachments: uploadReferencesSchema.optional()
      })
      .refine(
        (input) =>
          Boolean(input.text.trim()) ||
          Boolean(input.retainAttachmentIds?.length) ||
          Boolean(input.addAttachments?.length)
      )
  ),
  'agent.followups.reorder': commandMethod(
    z
      .strictObject({
        ...sessionCommand,
        expectedOrder: followupOrderSchema,
        order: followupOrderSchema
      })
      .refine(
        (input) =>
          input.expectedOrder.length === input.order.length &&
          input.order.every((id) => input.expectedOrder.includes(id)),
        'order must be a permutation of expectedOrder'
      )
  ),
  'agent.followups.withdraw': commandMethod(
    z.strictObject({
      ...sessionCommand,
      followupId: opaqueId,
      expectedRevision: decimal.optional()
    })
  ),
  'agent.followups.setPaused': commandMethod(
    z.strictObject({
      ...sessionCommand,
      paused: z.boolean(),
      expectedQueueRevision: decimal.optional()
    })
  )
}

export type FollowupMethod = keyof typeof followupMethods
export type FollowupPersistence = z.infer<typeof followupPersistenceSchema>
export type FollowupState = z.infer<typeof followupStateSchema>
export type AgentFollowupSummary = z.infer<typeof followupSummarySchema>
export type AgentFollowupAttachment = z.infer<typeof followupAttachmentSchema>
export type AgentFollowupItem = z.infer<typeof followupItemSchema>

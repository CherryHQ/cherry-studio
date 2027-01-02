import * as z from 'zod'

import { UniqueModelIdSchema } from '@shared/data/types/model'

export const DefinitionSyncReviewVersionSchema = z.strictObject({
  revision: z.number().int().positive(),
  updatedAt: z.number().int().nonnegative()
})
export type DefinitionSyncReviewVersion = z.infer<typeof DefinitionSyncReviewVersionSchema>

const definitionReview = DefinitionSyncReviewVersionSchema.extend({
  instructions: z.string().optional(),
  model: z.strictObject({ id: UniqueModelIdSchema, available: z.boolean() }).optional()
})
const identitySide = z.strictObject({ name: z.string(), instructions: z.string() })

export const DefinitionSyncReviewSchema = z.union([
  definitionReview,
  DefinitionSyncReviewVersionSchema.extend({
    identityConflict: z.strictObject({
      local: identitySide,
      remote: identitySide,
      keepBothToken: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional()
    })
  })
])
export type DefinitionSyncReview = z.infer<typeof DefinitionSyncReviewSchema>

export const DefinitionSyncReviewChangesSchema = z
  .strictObject({ instructions: z.string().optional(), model: UniqueModelIdSchema.optional() })
  .refine(({ instructions, model }) => instructions !== undefined || model !== undefined)
export type DefinitionSyncReviewChanges = z.infer<typeof DefinitionSyncReviewChangesSchema>

export const DefinitionSyncReviewAppliedSchema = z.strictObject({
  instructions: z.string().optional(),
  model: UniqueModelIdSchema.nullable(),
  modelName: z.string().nullable()
})
export type DefinitionSyncReviewApplied = z.infer<typeof DefinitionSyncReviewAppliedSchema>

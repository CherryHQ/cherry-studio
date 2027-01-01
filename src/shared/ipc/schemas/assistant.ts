import * as z from 'zod'

import { AssistantGenerationFieldsSchema, AssistantIdSchema } from '@shared/data/types/assistant'

import { defineRoute } from '../define'
import {
  DefinitionSyncReviewAppliedSchema,
  DefinitionSyncReviewChangesSchema,
  DefinitionSyncReviewSchema,
  DefinitionSyncReviewVersionSchema
} from './definitionSyncReview'
import { CherryIpColorSchema, CherryIpOutfitIdSchema, ImageBytesSchema } from './entityImage'

const assistantGenerationConflictSchema = z.strictObject({
  version: z.string().regex(/^[a-f0-9]{64}$/),
  local: AssistantGenerationFieldsSchema,
  remote: AssistantGenerationFieldsSchema
})
export type AssistantGenerationConflict = z.infer<typeof assistantGenerationConflictSchema>

export const assistantRequestSchemas = {
  'assistant.generation_sync.review': defineRoute({
    input: z.strictObject({ assistantId: AssistantIdSchema }),
    output: assistantGenerationConflictSchema.nullable()
  }),
  'assistant.generation_sync.resolve': defineRoute({
    input: z.strictObject({
      assistantId: AssistantIdSchema,
      version: assistantGenerationConflictSchema.shape.version,
      choice: z.enum(['local', 'remote'])
    }),
    output: AssistantGenerationFieldsSchema
  }),
  'assistant.sync.review': defineRoute({
    input: z.strictObject({ assistantId: AssistantIdSchema }),
    output: DefinitionSyncReviewSchema.nullable()
  }),
  'assistant.sync.apply': defineRoute({
    input: z.strictObject({
      assistantId: AssistantIdSchema,
      version: DefinitionSyncReviewVersionSchema,
      changes: DefinitionSyncReviewChangesSchema
    }),
    output: DefinitionSyncReviewAppliedSchema.nullable()
  }),
  'assistant.set_avatar': defineRoute({
    input: z.strictObject({
      assistantId: AssistantIdSchema,
      avatar: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('image'), data: ImageBytesSchema }),
        z.strictObject({ kind: z.literal('emoji'), emoji: z.emoji() }),
        z.strictObject({
          kind: z.literal('preset'),
          preset: CherryIpOutfitIdSchema,
          color: CherryIpColorSchema.optional()
        }),
        z.strictObject({ kind: z.literal('default') })
      ])
    }),
    output: z.void()
  })
}

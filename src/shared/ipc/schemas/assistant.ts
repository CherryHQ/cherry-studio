import * as z from 'zod'

import { CherryIpColorIdSchema, CherryIpOutfitIdSchema } from '@shared/avatar/cherryIpPresets'
import { AssistantIdSchema } from '@shared/data/types/assistant'

import { defineRoute } from '../define'
import { ImageBytesSchema } from './entityImage'

export const assistantRequestSchemas = {
  'assistant.set_avatar': defineRoute({
    input: z.strictObject({
      assistantId: AssistantIdSchema,
      avatar: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('image'), data: ImageBytesSchema }),
        z.strictObject({ kind: z.literal('emoji'), emoji: z.emoji() }),
        z.strictObject({
          kind: z.literal('preset'),
          preset: CherryIpOutfitIdSchema,
          color: CherryIpColorIdSchema.optional()
        }),
        z.strictObject({ kind: z.literal('default') })
      ])
    }),
    output: z.void()
  })
}

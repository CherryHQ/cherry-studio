import * as z from 'zod'

import { defineRoute } from '../define'
import { aiImageOutputSchema, aiImagePayloadSchema } from './ai'

export const paintingsRequestSchemas = {
  'paintings.generate': defineRoute({
    input: z.strictObject({
      paintingId: z.string().min(1),
      requestId: z.string().min(1),
      payload: aiImagePayloadSchema.omit({ cleanupPolicy: true })
    }),
    output: aiImageOutputSchema
  })
}

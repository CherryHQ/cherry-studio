import * as z from 'zod'

import { TerminalJobStatusSchema } from '@shared/data/api/schemas/jobs'

import { defineRoute } from '../define'

/** Trash lifecycle commands that coordinate runtime state with persisted data. */
export const trashRequestSchemas = {
  'trash.purge_now': defineRoute({
    input: z.void(),
    output: z.strictObject({
      status: TerminalJobStatusSchema,
      reclaimed: z.boolean(),
      deletedCount: z.number().int().nonnegative(),
      retainedReferencedFileCount: z.number().int().nonnegative()
    })
  })
}

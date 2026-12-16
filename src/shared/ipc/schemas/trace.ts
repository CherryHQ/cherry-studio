import * as z from 'zod'

import type { TraceDataResult } from '@shared/data/types/trace'

import { defineRoute } from '../define'

const traceDataCursorSchema = z.strictObject({
  historyVersion: z.string().nullable(),
  liveRevision: z.number()
})

/** Trace viewer IPC schemas — cursor-based reads of a topic's stored spans. */
export const traceRequestSchemas = {
  'trace.get_data': defineRoute({
    input: z.strictObject({
      topicId: z.string(),
      traceId: z.string(),
      cursor: traceDataCursorSchema.optional()
    }),
    // Output schemas are not parsed at runtime; mirror the span payload as a type.
    output: z.custom<TraceDataResult>()
  })
}

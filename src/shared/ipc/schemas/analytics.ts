import * as z from 'zod'

import { defineRoute } from '../define'

const name = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/)
const action = z.enum(['prepare', 'accept', 'decline', 'check'])
export type ExperimentAction = z.infer<typeof action>

export const analyticsRequestSchemas = {
  'analytics.experiments.decide': defineRoute({
    input: z.strictObject({ name, action: action.optional() }),
    output: z.string().min(1).max(128)
  }),
  'analytics.experiments.track': defineRoute({
    input: z.strictObject({ name, event: z.strictObject({ kind: name, route: name.optional() }) }),
    output: z.void()
  }),
  'analytics.observe': defineRoute({ input: z.strictObject({ kind: z.literal('foreground') }), output: z.void() })
}

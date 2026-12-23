import * as z from 'zod'

import { defineRoute } from '../define'

const loginDecision = z.enum(['candidate', 'outside', 'cherryai', 'cherryin'])
export type LoginDecision = z.infer<typeof loginDecision>

const action = z.enum(['prepare', 'accept', 'decline', 'check'])
export type LoginAction = z.infer<typeof action>
const event = z.object({
  kind: z.enum(['exposure', 'click', 'authorized', 'ready', 'skip', 'other_provider']),
  route: z.enum(['cherryin', 'cherryai']).optional()
})
export type LoginEvent = z.infer<typeof event>

export const analyticsRequestSchemas = {
  'analytics.onboarding.decide': defineRoute({ input: action, output: loginDecision }),
  'analytics.onboarding.event': defineRoute({ input: event, output: z.void() }),
  'analytics.event': defineRoute({ input: z.literal('foreground'), output: z.void() })
}

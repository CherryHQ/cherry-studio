import * as z from 'zod'

import { defineRoute } from '../define'

const loginDecision = z.enum(['candidate', 'outside', 'cherryai', 'cherryin'])
export type LoginDecision = z.infer<typeof loginDecision>

const action = z.enum(['prepare', 'accept', 'decline', 'check'])
export type LoginAction = z.infer<typeof action>
const event = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['exposure', 'click', 'authorized', 'ready']), route: z.enum(['cherryin', 'cherryai']) }),
  z.strictObject({ kind: z.enum(['skip', 'other_provider', 'foreground']) })
])
export type AnalyticsEvent = z.infer<typeof event>

export const analyticsRequestSchemas = {
  'analytics.onboarding.decide': defineRoute({ input: action, output: loginDecision }),
  'analytics.event': defineRoute({ input: event, output: z.void() })
}

import * as z from 'zod'

import { defineRoute } from '../define'

/**
 * CherryIN IPC schemas — provider-specific sign-in, balance and logout operations.
 *
 * The OAuth engine is shared with Codex and Grok, while the renderer-facing
 * contract stays here because CherryIN supplies hosts and receives API keys.
 */

/** The CherryIN account profile, or null when the profile endpoint has nothing. */
const cherryInProfileSchema = z.object({
  displayName: z.string().nullable(),
  username: z.string().nullable(),
  email: z.string().nullable(),
  group: z.string().nullable()
})

/** Balance plus optional profile, returned to the settings panel. */
const cherryInBalanceSchema = z.object({
  balance: z.number(),
  profile: cherryInProfileSchema.nullable()
})

/** Settlement currencies CherryIN currently accepts for top-ups. */
export const cherryInTopupCurrencySchema = z.enum(['CNY', 'USD'])
export type CherryInTopupCurrency = z.infer<typeof cherryInTopupCurrencySchema>

/**
 * One top-up channel derived from CherryIN's published unit prices; online
 * payment and Stripe both settle in CNY on CherryIN.
 */
const cherryInTopupMethodSchema = z.object({
  name: z.string(),
  type: z.string(),
  currency: cherryInTopupCurrencySchema,
  /** In-app whole-credit floor (1); checkout may enforce a higher channel minimum. */
  minCredit: z.number(),
  /** Published unit price: settlement currency charged per 1 credit, when published. */
  unitPrice: z.number().nullable()
})
export type CherryInTopupMethod = z.infer<typeof cherryInTopupMethodSchema>

/** Top-up options from public unit prices: channels plus preset credit amounts. */
const cherryInTopupOptionsSchema = z.object({
  methods: z.array(cherryInTopupMethodSchema),
  amountOptions: z.array(z.number())
})
export type CherryInTopupOptions = z.infer<typeof cherryInTopupOptionsSchema>

export type CherryInProfile = z.infer<typeof cherryInProfileSchema>
export type CherryInBalance = z.infer<typeof cherryInBalanceSchema>

const apiHostInput = z.object({ apiHost: z.string() })

export const cherryinRequestSchemas = {
  'cherryin.sign_in': defineRoute({
    input: z.object({ requestId: z.string().min(1), oauthServer: z.string(), apiHost: z.string().optional() }),
    output: z.object({ apiKeys: z.string() })
  }),
  'cherryin.get_balance': defineRoute({ input: apiHostInput, output: cherryInBalanceSchema }),
  'cherryin.get_topup_options': defineRoute({ input: apiHostInput, output: cherryInTopupOptionsSchema }),
  'cherryin.logout': defineRoute({ input: apiHostInput, output: z.void() })
}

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

/** One server-reported top-up payment method (Alipay/WeChat/Stripe settle in CNY on CherryIN). */
const cherryInTopupMethodSchema = z.object({
  name: z.string(),
  type: z.string(),
  currency: cherryInTopupCurrencySchema,
  /** Minimum credit amount (USD-denominated units) for this method. */
  minCredit: z.number(),
  /** Server unit price: settlement currency charged per 1 credit, when published. */
  unitPrice: z.number().nullable()
})
export type CherryInTopupMethod = z.infer<typeof cherryInTopupMethodSchema>

/** Server top-up options: methods plus preset credit amounts offered by CherryIN. */
const cherryInTopupOptionsSchema = z.object({
  methods: z.array(cherryInTopupMethodSchema),
  amountOptions: z.array(z.number())
})
export type CherryInTopupOptions = z.infer<typeof cherryInTopupOptionsSchema>

/** Why a quote cannot be issued for the requested amount/method. */
export const cherryInTopupUnsupportedReasonSchema = z.enum([
  'amount_below_minimum',
  'currency_unavailable',
  'payment_method_unavailable'
])
export type CherryInTopupUnsupportedReason = z.infer<typeof cherryInTopupUnsupportedReasonSchema>

/**
 * Server-computed quote for a credit amount. `totalCharge` is the exact
 * settlement amount returned by CherryIN's amount endpoint; the client never
 * derives it from an exchange rate.
 */
const cherryInTopupQuoteSchema = z.object({
  supported: z.boolean(),
  unsupportedReason: cherryInTopupUnsupportedReasonSchema.nullable(),
  paymentMethodType: z.string().nullable(),
  paymentMethodName: z.string().nullable(),
  payCurrency: cherryInTopupCurrencySchema.nullable(),
  totalCharge: z.number().nullable(),
  creditAmount: z.number(),
  conversionRate: z.number().nullable(),
  minCredit: z.number().nullable(),
  discount: z.number().nullable()
})
export type CherryInTopupQuote = z.infer<typeof cherryInTopupQuoteSchema>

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
  'cherryin.get_topup_quote': defineRoute({
    input: z.object({
      apiHost: z.string(),
      // Checkout binds the amount as an integer; fractional credits are unpayable.
      creditAmount: z.number().int().positive(),
      paymentMethodType: z.string().min(1)
    }),
    output: cherryInTopupQuoteSchema
  }),
  'cherryin.logout': defineRoute({ input: apiHostInput, output: z.void() })
}

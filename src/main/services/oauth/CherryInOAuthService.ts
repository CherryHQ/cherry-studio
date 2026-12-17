import { net } from 'electron'
import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import type {
  CherryInBalance,
  CherryInProfile,
  CherryInTopupCurrency,
  CherryInTopupMethod,
  CherryInTopupOptions,
  CherryInTopupQuote
} from '@shared/ipc/schemas/cherryin'
import { isSensitiveKey, REDACTED, redactSecretText } from '@shared/utils/redaction'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { CherryInOAuthServiceError, validateCherryInApiHost } from './CherryInOAuthConfig'
import { describeOAuthError, OAuthTransientError } from './errors'

const logger = loggerService.withContext('CherryInOAuthService')

const BalanceDataSchema = z.object({
  quota: z.number(),
  used_quota: z.number()
})

const BalanceResponseSchema = z.object({
  success: z.boolean(),
  data: BalanceDataSchema
})

/**
 * `min_topup` arrives as a number for epay methods but as a string
 * (`strconv.Itoa`) for the server-added Stripe method; the web client
 * converts it with `Number()`. Accept validated numeric strings, and
 * degrade an invalid value to "absent" (channel fallback) instead of
 * rejecting the whole method list or options response.
 */
const MinTopupSchema = z
  .union([
    z.number().finite(),
    z
      .string()
      .trim()
      .regex(/^-?\d+(?:\.\d+)?$/, 'min_topup must be numeric')
      .transform((value) => Number(value))
  ])
  .optional()
  .catch(undefined)

/** Shapes mirrored from CherryIN's web top-up page (`/api/user/topup/info`). */
const TopupPayMethodSchema = z
  .object({
    name: z.string().optional(),
    type: z.string().optional(),
    min_topup: MinTopupSchema
  })
  .passthrough()

const TopupInfoDataSchema = z
  .object({
    amount_options: z.array(z.number()).optional(),
    discount: z.record(z.string(), z.number()).optional(),
    pay_methods: z.union([z.string(), z.array(TopupPayMethodSchema)]).optional(),
    enable_online_topup: z.boolean().optional(),
    enable_stripe_topup: z.boolean().optional(),
    min_topup: MinTopupSchema,
    stripe_min_topup: MinTopupSchema
  })
  .passthrough()

const TopupInfoResponseSchema = z
  .object({
    success: z.boolean().optional(),
    message: z.string().optional(),
    data: TopupInfoDataSchema.optional()
  })
  .passthrough()

/** Public `/api/status` carries the per-credit unit prices the web page displays. */
const StatusConfigSchema = z
  .object({
    data: z
      .object({
        price: z.number().optional(),
        stripe_unit_price: z.number().optional()
      })
      .passthrough()
      .optional()
  })
  .passthrough()

const AmountResponseSchema = z
  .object({
    success: z.boolean().optional(),
    message: z.string().optional(),
    data: z
      .union([
        z.number(),
        z.string(),
        z
          .object({
            amount: z.union([z.number(), z.string()]).optional(),
            pay_amount: z.union([z.number(), z.string()]).optional(),
            price: z.union([z.number(), z.string()]).optional(),
            total: z.union([z.number(), z.string()]).optional()
          })
          .passthrough()
      ])
      .optional()
  })
  .passthrough()

type TopupInfoData = z.infer<typeof TopupInfoDataSchema>

/**
 * Settlement currency per CherryIN pay-method type; unknown types (Waffo, Creem) are excluded.
 * Stripe settles in CNY on CherryIN: the web page formats the Stripe amount
 * result with the same CNY formatter as epay, and the published
 * `stripe_unit_price` equals the CNY `price`. Upstream checkout charges via
 * an operator-configured Stripe Price ID, whose currency is independent of
 * the method name, so Stripe must not be inferred as USD.
 */
function topupCurrencyForMethodType(type: string): CherryInTopupCurrency | null {
  if (type === 'alipay' || type === 'wxpay' || type === 'stripe') return 'CNY'
  return null
}

const UserSelfProfileSchema = z.object({
  display_name: z.string().optional().nullable(),
  username: z.string().optional().nullable(),
  email: z.string().optional().nullable(),
  group: z.string().optional().nullable()
})

const UserSelfResponseSchema = z
  .union([
    z
      .object({ data: UserSelfProfileSchema.nullable() })
      .passthrough()
      .transform((payload) => payload.data),
    UserSelfProfileSchema.transform((profile) => profile)
  ])
  .transform((payload): CherryInProfile | null => {
    const profile = payload

    if (!profile) {
      return null
    }

    return {
      displayName: profile.display_name ?? null,
      username: profile.username ?? null,
      email: profile.email ?? null,
      group: profile.group ?? null
    }
  })

/**
 * CherryIN's REST operations (balance/profile/logout) layered over the OAuth
 * session that `OAuthRuntimeService` owns. Stateless orchestration — owns no
 * long-lived resources and registers no side effects — so it is a direct-import
 * singleton, not a lifecycle service (see lifecycle-decision-guide.md).
 */
export class CherryInOAuthService {
  private validateApiHost(apiHost: string): void {
    validateCherryInApiHost(apiHost)
  }

  public getToken = async (apiHost = 'https://open.cherryin.ai'): Promise<string | null> => {
    this.validateApiHost(apiHost)
    try {
      const credentials = await application
        .get('OAuthRuntimeService')
        .getValidAccessToken(SystemProviderIds.cherryin, { apiHost })
      return credentials?.accessToken ?? null
    } catch (error) {
      // A transient refresh failure means the session is still valid but we
      // can't produce a token right now. The sole caller is logout, which must
      // still clear the local session — treat it as "no token to revoke".
      if (error instanceof OAuthTransientError) {
        logger.debug('CherryIN token temporarily unavailable, skipping remote revoke', describeOAuthError(error))
        return null
      }
      throw error
    }
  }

  // OAuth's `code` is sensitive in text but must not redact JSON keys globally — scope it here.
  private redactDiagnosticValue = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return redactSecretText(value, ['code'])
    }

    if (Array.isArray(value)) {
      return value.map((item) => this.redactDiagnosticValue(item))
    }

    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          isSensitiveKey(key) ? REDACTED : this.redactDiagnosticValue(item)
        ])
      )
    }

    return value
  }

  private readResponseBodyForDiagnostics = async (response: Response): Promise<unknown> => {
    if (typeof response.clone !== 'function') {
      return null
    }

    try {
      const text = await response.clone().text()
      if (!text) {
        return null
      }

      try {
        return this.redactDiagnosticValue(JSON.parse(text))
      } catch {
        return this.redactDiagnosticValue(text)
      }
    } catch (error) {
      logger.warn('Failed to read CherryIN error response body for diagnostics:', error as Error)
      return null
    }
  }

  private logUnauthorizedResponse = async (
    apiHost: string,
    endpoint: string,
    response: Response,
    requestOptions: RequestInit
  ): Promise<void> => {
    logger.error('CherryIN request returned 401 Unauthorized', {
      stage: endpoint,
      request: {
        url: `${apiHost}${endpoint}`,
        method: requestOptions.method ?? 'GET',
        headers: this.redactDiagnosticValue(requestOptions.headers ?? {}),
        body: requestOptions.body ? this.redactDiagnosticValue(String(requestOptions.body)) : null
      },
      response: {
        status: response.status,
        statusText: response.statusText,
        headers: {},
        body: await this.readResponseBodyForDiagnostics(response)
      }
    })
  }

  // Token fetch, the not-signed-in guard and the 401 force-refresh+retry live in
  // OAuthRuntimeService.authenticatedFetch (shared with Codex/Grok). CherryIN only
  // shapes the request (apiHost + bearer/json headers), threads its `apiHost`
  // context for refresh, and supplies the 401 diagnostic log.
  private authenticatedFetch = (apiHost: string, endpoint: string, options: RequestInit = {}): Promise<Response> => {
    return application.get('OAuthRuntimeService').authenticatedFetch(
      SystemProviderIds.cherryin,
      (creds) => ({
        input: `${apiHost}${endpoint}`,
        init: {
          ...options,
          headers: {
            ...options.headers,
            Authorization: `Bearer ${creds.accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      }),
      (input, init) => net.fetch(input as RequestInfo, init),
      {
        context: { apiHost },
        notSignedInMessage: 'OAuth session expired: failed to refresh access token',
        onUnauthorized: (response) =>
          this.logUnauthorizedResponse(apiHost, endpoint, response, {
            ...options,
            headers: {
              ...options.headers,
              Authorization: 'Bearer <redacted>',
              'Content-Type': 'application/json'
            }
          })
      }
    )
  }

  private getProfile = async (apiHost: string): Promise<CherryInProfile | null> => {
    try {
      const response = await this.authenticatedFetch(apiHost, '/api/user/self')

      if (!response.ok) {
        logger.warn('Failed to fetch CherryIN profile', {
          status: response.status,
          statusText: response.statusText,
          body: await this.readResponseBodyForDiagnostics(response)
        })
        return null
      }

      const json = await response.json()
      return UserSelfResponseSchema.parse(json)
    } catch (error) {
      if (error instanceof z.ZodError) {
        logger.warn('Failed to parse CherryIN profile response:', error.issues)
      } else {
        logger.warn('Failed to fetch CherryIN profile:', error as Error)
      }
      return null
    }
  }

  public getBalance = async (apiHost: string): Promise<CherryInBalance> => {
    this.validateApiHost(apiHost)

    try {
      const response = await this.authenticatedFetch(apiHost, '/api/v1/oauth/balance')

      if (!response.ok) {
        throw new CherryInOAuthServiceError(`HTTP ${response.status} ${response.statusText} from /api/v1/oauth/balance`)
      }

      const json = await response.json()
      logger.debug('Balance API raw response:', json)
      const parsed = BalanceResponseSchema.parse(json)

      if (!parsed.success) {
        throw new CherryInOAuthServiceError('API returned success: false')
      }

      const { quota, used_quota: usedQuota } = parsed.data
      const profile = await this.getProfile(apiHost)
      const balance = quota / 500000
      logger.info('Balance fetched successfully', { balance, usedQuota })
      return {
        balance,
        profile
      }
    } catch (error) {
      if (error instanceof z.ZodError) {
        logger.error('Invalid balance response format:', error.issues)
        throw new CherryInOAuthServiceError('Invalid response format from server', error)
      }
      logger.error('Failed to get balance:', error as Error)
      const detail = error instanceof Error && error.message ? `: ${error.message}` : ''
      throw new CherryInOAuthServiceError(`Failed to get balance${detail}`, error)
    }
  }

  private getTopupInfo = async (apiHost: string): Promise<TopupInfoData> => {
    const response = await this.authenticatedFetch(apiHost, '/api/user/topup/info')
    if (!response.ok) {
      throw new CherryInOAuthServiceError(`HTTP ${response.status} ${response.statusText} from /api/user/topup/info`)
    }
    const parsed = TopupInfoResponseSchema.parse(await response.json())
    if (parsed.success === false) {
      throw new CherryInOAuthServiceError(parsed.message || 'Failed to load CherryIN top-up options')
    }
    return parsed.data ?? {}
  }

  /** Parses the server amount endpoints, whose `message` is the literal status string. */
  private parseAmountResponse = (json: unknown): number => {
    const parsed = AmountResponseSchema.parse(json)
    if (parsed.success === false) {
      throw new CherryInOAuthServiceError(parsed.message || 'CherryIN rejected the top-up amount')
    }
    const data = parsed.data
    const candidate =
      typeof data === 'object' && data !== null ? (data.amount ?? data.pay_amount ?? data.price ?? data.total) : data
    const amount = typeof candidate === 'string' ? Number.parseFloat(candidate) : candidate
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      // The web page surfaces the server message when no numeric amount comes back.
      throw new CherryInOAuthServiceError(parsed.message || 'Invalid response from CherryIN amount endpoint')
    }
    return amount
  }

  /**
   * Published per-credit prices; nulls when the public status endpoint is
   * unreachable. `stripe` is per-credit charge for Stripe checkout, which
   * CherryIN publishes in CNY (see `topupCurrencyForMethodType`).
   */
  private getTopupUnitPrices = async (apiHost: string): Promise<{ cny: number | null; stripe: number | null }> => {
    try {
      const response = await net.fetch(`${apiHost}/api/status`)
      if (!response.ok) return { cny: null, stripe: null }
      const parsed = StatusConfigSchema.parse(await response.json())
      return {
        cny: parsed.data?.price ?? null,
        stripe: parsed.data?.stripe_unit_price ?? null
      }
    } catch (error) {
      logger.debug('Failed to read CherryIN top-up unit prices:', error as Error)
      return { cny: null, stripe: null }
    }
  }

  private buildTopupMethods = (info: TopupInfoData, unitPrices: { cny: number | null; stripe: number | null }) => {
    let rawMethods: z.infer<typeof TopupPayMethodSchema>[] = []
    if (typeof info.pay_methods === 'string') {
      try {
        rawMethods = z.array(TopupPayMethodSchema).parse(JSON.parse(info.pay_methods))
      } catch {
        rawMethods = []
      }
    } else {
      rawMethods = info.pay_methods ?? []
    }

    const methods: CherryInTopupMethod[] = []
    for (const raw of rawMethods) {
      const type = raw.type
      if (!type) continue
      const currency = topupCurrencyForMethodType(type)
      if (!currency) continue
      // A listed method whose channel is disabled cannot check out (the web
      // page disables it), even though the amount endpoint would still
      // compute a total for it. Undefined flags (older payloads) keep the
      // listed method.
      if (type === 'stripe' ? info.enable_stripe_topup === false : info.enable_online_topup === false) continue
      const fallbackMin = type === 'stripe' ? info.stripe_min_topup : info.min_topup
      const minCredit = raw.min_topup && raw.min_topup > 0 ? raw.min_topup : (fallbackMin ?? 0)
      methods.push({
        name: raw.name || type,
        type,
        currency,
        minCredit,
        unitPrice: type === 'stripe' ? unitPrices.stripe : unitPrices.cny
      })
    }

    // Mirror the web page: an enabled Stripe top-up is offered even when it is
    // not listed among the epay pay methods.
    if (info.enable_stripe_topup && !methods.some((method) => method.type === 'stripe')) {
      methods.push({
        name: 'Stripe',
        type: 'stripe',
        currency: 'CNY',
        minCredit: info.stripe_min_topup ?? info.min_topup ?? 0,
        unitPrice: unitPrices.stripe
      })
    }

    return methods
  }

  public getTopupOptions = async (apiHost: string): Promise<CherryInTopupOptions> => {
    this.validateApiHost(apiHost)
    try {
      const [info, unitPrices] = await Promise.all([this.getTopupInfo(apiHost), this.getTopupUnitPrices(apiHost)])
      const methods = this.buildTopupMethods(info, unitPrices)
      // Mirror the web page's default presets when the server publishes none.
      const amountOptions =
        info.amount_options && info.amount_options.length > 0
          ? info.amount_options
          : [1, 5, 10, 30, 50, 100, 300, 500].map((multiple) => multiple * (methods[0]?.minCredit || 1))
      return { methods, amountOptions }
    } catch (error) {
      if (error instanceof CherryInOAuthServiceError) throw error
      logger.error('Failed to get top-up options:', error as Error)
      const detail = error instanceof Error && error.message ? `: ${error.message}` : ''
      throw new CherryInOAuthServiceError(`Failed to get top-up options${detail}`, error)
    }
  }

  public getTopupQuote = async (
    apiHost: string,
    input: { creditAmount: number; paymentMethodType: string }
  ): Promise<CherryInTopupQuote> => {
    this.validateApiHost(apiHost)
    const { creditAmount, paymentMethodType } = input
    // Checkout binds the amount as an integer (`Amount int64` upstream and
    // `parseInt` in the web page), so a fractional credit quantity cannot
    // be purchased; reject it here rather than quoting an unpayable total.
    if (!Number.isInteger(creditAmount) || creditAmount <= 0) {
      throw new CherryInOAuthServiceError('CherryIN top-up credit amount must be a positive whole number')
    }
    const unsupported = (
      reason: CherryInTopupQuote['unsupportedReason'],
      extra: Partial<CherryInTopupQuote> = {}
    ): CherryInTopupQuote => ({
      supported: false,
      unsupportedReason: reason,
      paymentMethodType: null,
      paymentMethodName: null,
      payCurrency: null,
      totalCharge: null,
      creditAmount,
      conversionRate: null,
      minCredit: null,
      discount: null,
      ...extra
    })

    try {
      const [info, unitPrices] = await Promise.all([this.getTopupInfo(apiHost), this.getTopupUnitPrices(apiHost)])
      const method = this.buildTopupMethods(info, unitPrices).find((candidate) => candidate.type === paymentMethodType)
      if (!method) {
        return unsupported('payment_method_unavailable')
      }
      if (creditAmount < method.minCredit) {
        return unsupported('amount_below_minimum', {
          paymentMethodType: method.type,
          paymentMethodName: method.name,
          payCurrency: method.currency,
          conversionRate: method.unitPrice,
          minCredit: method.minCredit
        })
      }

      const endpoint = method.type === 'stripe' ? '/api/user/stripe/amount' : '/api/user/amount'
      const response = await this.authenticatedFetch(apiHost, endpoint, {
        method: 'POST',
        body: JSON.stringify({ amount: creditAmount })
      })
      if (!response.ok) {
        throw new CherryInOAuthServiceError(`HTTP ${response.status} ${response.statusText} from ${endpoint}`)
      }
      const totalCharge = this.parseAmountResponse(await response.json())
      const discount = info.discount?.[String(creditAmount)] ?? null

      return {
        supported: true,
        unsupportedReason: null,
        paymentMethodType: method.type,
        paymentMethodName: method.name,
        payCurrency: method.currency,
        totalCharge,
        creditAmount,
        conversionRate: method.unitPrice,
        minCredit: method.minCredit,
        discount
      }
    } catch (error) {
      if (error instanceof CherryInOAuthServiceError) throw error
      logger.error('Failed to get top-up quote:', error as Error)
      const detail = error instanceof Error && error.message ? `: ${error.message}` : ''
      throw new CherryInOAuthServiceError(`Failed to get top-up quote${detail}`, error)
    }
  }

  public logout = async (apiHost: string): Promise<void> => {
    this.validateApiHost(apiHost)

    try {
      const token = await this.getToken(apiHost)

      if (token) {
        try {
          await net.fetch(`${apiHost}/oauth2/revoke`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams({
              token,
              token_type_hint: 'access_token'
            }).toString()
          })
          logger.debug('Successfully revoked token on server')
        } catch (revokeError) {
          logger.warn('Failed to revoke token on server:', revokeError as Error)
        }
      }

      await application.get('OAuthRuntimeService').logout(SystemProviderIds.cherryin)
      logger.debug('Successfully cleared CherryIN OAuth tokens from auth config')
    } catch (error) {
      logger.error('Failed to logout:', error as Error)
      throw new CherryInOAuthServiceError('Failed to logout', error)
    }
  }
}

export const cherryInOAuthService = new CherryInOAuthService()

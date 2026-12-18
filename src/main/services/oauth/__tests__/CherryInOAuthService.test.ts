import { beforeEach, describe, expect, it, vi } from 'vitest'

const runtimeMocks = vi.hoisted(() => ({
  getValidAccessToken: vi.fn(),
  authenticatedFetch: vi.fn(),
  logout: vi.fn()
}))

const netMocks = vi.hoisted(() => ({
  fetch: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'OAuthRuntimeService') return runtimeMocks
    return originalGet(name)
  })
  return result
})

vi.mock('electron', () => ({
  net: {
    fetch: netMocks.fetch
  }
}))

import { mockMainLoggerService } from '../../../../../tests/__mocks__/MainLoggerService'
import { CherryInOAuthService } from '../CherryInOAuthService'
import { OAuthTransientError } from '../errors'
import { cherryInOAuthProvider } from '../runtime/providers/cherryin'

describe('CherryIN sign-in key retrieval', () => {
  it('keeps successful authorization when the server returns no API keys', async () => {
    netMocks.fetch.mockResolvedValueOnce(Response.json({ success: true, data: [] }))

    await expect(cherryInOAuthProvider.afterPersistTokens({ access_token: 'oauth-access' }, {})).resolves.toEqual({
      apiKeys: ''
    })
  })

  it('rejects a failed response even when the key list is empty', async () => {
    netMocks.fetch.mockResolvedValueOnce(Response.json({ success: false, data: [] }))

    await expect(cherryInOAuthProvider.afterPersistTokens({ access_token: 'oauth-access' }, {})).rejects.toThrow()
  })
})

describe('CherryInOAuthService', () => {
  let cherryInOAuthService: CherryInOAuthService

  beforeEach(() => {
    vi.clearAllMocks()
    // Faithful stand-in for OAuthRuntimeService.authenticatedFetch: token
    // resolution + 401 force-refresh live in the runtime (covered by its own
    // tests). Here we only drive the request shaping/response handling the
    // CherryIN service owns — build with a fixed credential, run doFetch, and
    // fire onUnauthorized on a 401 so the diagnostic log is exercised.
    runtimeMocks.authenticatedFetch.mockImplementation(async (_providerId, buildRequest, doFetch, options = {}) => {
      const { input, init } = buildRequest({ accessToken: 'oauth-access', accountId: null })
      const response = await doFetch(input, init)
      if (response.status === 401) await options.onUnauthorized?.(response)
      return response
    })
    cherryInOAuthService = new CherryInOAuthService()
  })

  it('maps balance/profile data and shapes the authenticated balance request', async () => {
    netMocks.fetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          success: true,
          data: {
            quota: 64250000,
            used_quota: 3410000
          }
        })
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({
          display_name: 'Siin',
          username: 'siin',
          email: 'siin@gmail.com',
          group: 'Pro'
        })
      })

    const result = await cherryInOAuthService.getBalance('https://open.cherryin.ai')

    expect(result).toEqual({
      balance: 128.5,
      profile: {
        displayName: 'Siin',
        username: 'siin',
        email: 'siin@gmail.com',
        group: 'Pro'
      }
    })
    // Delegates to the runtime with the cherryin provider id and its apiHost
    // context, and shapes the bearer/json request the runtime then drives.
    expect(runtimeMocks.authenticatedFetch).toHaveBeenCalledWith(
      'cherryin',
      expect.any(Function),
      expect.any(Function),
      expect.objectContaining({ context: { apiHost: 'https://open.cherryin.ai' } })
    )
    expect(netMocks.fetch).toHaveBeenCalledWith(
      'https://open.cherryin.ai/api/v1/oauth/balance',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer oauth-access' }) })
    )
  })

  it('logs 401 response details and surfaces balance HTTP failures', async () => {
    const errorSpy = vi.spyOn(mockMainLoggerService, 'error').mockImplementation(() => {})
    netMocks.fetch.mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      clone: () =>
        ({
          text: async () => '{"error":"invalid_token","access_token":"server-token"}'
        }) as Response
    })

    await expect(cherryInOAuthService.getBalance('https://open.cherryin.ai')).rejects.toThrow(
      'Failed to get balance: HTTP 401 Unauthorized from /api/v1/oauth/balance'
    )

    expect(errorSpy).toHaveBeenCalledWith(
      'CherryIN request returned 401 Unauthorized',
      expect.objectContaining({
        stage: '/api/v1/oauth/balance',
        response: expect.objectContaining({ body: expect.objectContaining({ access_token: '<redacted>' }) })
      })
    )
    errorSpy.mockRestore()
  })

  it('rejects api hosts outside the allowlist on every IPC entry point', async () => {
    const forgedHost = 'https://attacker.example.com'

    await expect(cherryInOAuthService.getBalance(forgedHost)).rejects.toThrow(/Unauthorized API host/)

    await expect(cherryInOAuthService.getTopupOptions(forgedHost)).rejects.toThrow(/Unauthorized API host/)

    await expect(
      cherryInOAuthService.getTopupQuote(forgedHost, { creditAmount: 10, paymentMethodType: 'alipay' })
    ).rejects.toThrow(/Unauthorized API host/)

    await expect(cherryInOAuthService.logout(forgedHost)).rejects.toThrow(/Unauthorized API host/)
  })

  it('revokes remotely and delegates local token clearing to OAuthRuntimeService on logout', async () => {
    runtimeMocks.getValidAccessToken.mockResolvedValue({ accessToken: 'oauth-access' })
    netMocks.fetch.mockResolvedValue({ ok: true, status: 200, statusText: 'OK' })

    await cherryInOAuthService.logout('https://open.cherryin.ai')

    expect(netMocks.fetch).toHaveBeenCalledWith(
      'https://open.cherryin.ai/oauth2/revoke',
      expect.objectContaining({ method: 'POST', body: 'token=oauth-access&token_type_hint=access_token' })
    )
    expect(runtimeMocks.logout).toHaveBeenCalledWith('cherryin')
  })

  it('loads top-up options from the server info endpoint and public unit prices', async () => {
    const fetchedUrls: string[] = []
    netMocks.fetch.mockImplementation(async (url: string) => {
      fetchedUrls.push(url)
      if (url.includes('/api/user/topup/info')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            success: true,
            message: '',
            data: {
              amount_options: [10, 50, 100],
              discount: { '50': 0.9 },
              pay_methods: JSON.stringify([
                { name: 'Alipay', type: 'alipay', min_topup: 10 },
                // An invalid string minimum degrades to the channel minimum
                // instead of discarding the whole JSON-encoded method list.
                { name: 'WeChat Pay', type: 'wxpay', min_topup: 'oops' },
                { name: 'Waffo', type: 'waffo', min_topup: 10 },
                // Upstream emits the Stripe minimum as a string (strconv.Itoa);
                // it must normalize instead of discarding the whole list.
                { name: 'Stripe', type: 'stripe', min_topup: '8' }
              ]),
              enable_online_topup: true,
              enable_stripe_topup: true,
              min_topup: 10,
              stripe_min_topup: 5
            }
          })
        }
      }
      if (url.includes('/api/status')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ success: true, data: { price: 6.78, stripe_unit_price: 7 } })
        }
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const result = await cherryInOAuthService.getTopupOptions('https://open.cherryin.ai')

    expect(result.amountOptions).toEqual([10, 50, 100])
    // Waffo is excluded like the web page does; missing per-method minimums
    // fall back to the channel minimums from the same payload. Stripe
    // settles in CNY on CherryIN (see service) at `stripe_unit_price`.
    expect(result.methods).toEqual([
      { name: 'Alipay', type: 'alipay', currency: 'CNY', minCredit: 10, unitPrice: 6.78 },
      { name: 'WeChat Pay', type: 'wxpay', currency: 'CNY', minCredit: 10, unitPrice: 6.78 },
      { name: 'Stripe', type: 'stripe', currency: 'CNY', minCredit: 8, unitPrice: 7 }
    ])
    expect(fetchedUrls).toContain('https://open.cherryin.ai/api/user/topup/info')
    expect(fetchedUrls).toContain('https://open.cherryin.ai/api/status')
  })

  it('defaults preset amounts from the first method minimum when the server publishes none', async () => {
    netMocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes('/api/user/topup/info')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            success: true,
            data: { pay_methods: [{ name: 'Alipay', type: 'alipay', min_topup: 10 }], min_topup: 10 }
          })
        }
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ success: true, data: { price: 6.78 } })
      }
    })

    const result = await cherryInOAuthService.getTopupOptions('https://open.cherryin.ai')

    expect(result.amountOptions).toEqual([10, 50, 100, 300, 500, 1000, 3000, 5000])
  })

  it('returns the server-computed CNY total for a custom credit amount', async () => {
    const amountBodies: string[] = []
    netMocks.fetch.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.includes('/api/user/topup/info')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            success: true,
            data: {
              discount: { '20': 0.9 },
              pay_methods: [{ name: 'Alipay', type: 'alipay', min_topup: 10 }],
              min_topup: 10
            }
          })
        }
      }
      if (url.includes('/api/status')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ success: true, data: { price: 6.78, stripe_unit_price: 7 } })
        }
      }
      if (url.includes('/api/user/amount')) {
        amountBodies.push(init?.body ?? '')
        // The amount endpoint reports status in `message` and the payable as
        // data. 121.50 differs from both the nominal multiplication
        // (20 x 6.78 = 135.60) and the discount-applied one (122.04), so the
        // assertion below proves the server total is passed through as-is.
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ message: 'success', data: '121.50' })
        }
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const result = await cherryInOAuthService.getTopupQuote('https://open.cherryin.ai', {
      creditAmount: 20,
      paymentMethodType: 'alipay'
    })

    expect(amountBodies).toEqual(['{"amount":20}'])
    expect(result).toEqual({
      supported: true,
      unsupportedReason: null,
      paymentMethodType: 'alipay',
      paymentMethodName: 'Alipay',
      payCurrency: 'CNY',
      totalCharge: 121.5,
      creditAmount: 20,
      conversionRate: 6.78,
      minCredit: 10,
      discount: 0.9
    })
  })

  it('returns the server-computed Stripe total in CNY for a custom credit amount', async () => {
    const amountBodies: string[] = []
    netMocks.fetch.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url.includes('/api/user/topup/info')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            success: true,
            data: {
              // Real upstream shape: the server-added Stripe entry carries no
              // per-method minimum here, and the info-level Stripe minimum
              // also arrives as a string (`strconv.Itoa`); epay methods are
              // absent here.
              pay_methods: [{ name: 'Stripe', type: 'stripe' }],
              enable_stripe_topup: true,
              stripe_min_topup: '5'
            }
          })
        }
      }
      if (url.includes('/api/status')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ success: true, data: { price: 6.78, stripe_unit_price: 6.78 } })
        }
      }
      if (url.includes('/api/user/stripe/amount')) {
        amountBodies.push(init?.body ?? '')
        // 30.51 differs from the nominal multiplication (5 x 6.78 = 33.90).
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ message: 'success', data: '30.51' })
        }
      }
      throw new Error(`Unexpected fetch: ${url}`)
    })

    const result = await cherryInOAuthService.getTopupQuote('https://open.cherryin.ai', {
      creditAmount: 5,
      paymentMethodType: 'stripe'
    })

    expect(amountBodies).toEqual(['{"amount":5}'])
    expect(result).toEqual({
      supported: true,
      unsupportedReason: null,
      paymentMethodType: 'stripe',
      paymentMethodName: 'Stripe',
      payCurrency: 'CNY',
      totalCharge: 30.51,
      creditAmount: 5,
      conversionRate: 6.78,
      minCredit: 5,
      discount: null
    })
  })

  it('excludes listed methods whose payment channel is disabled', async () => {
    const flags = { enable_online_topup: false, enable_stripe_topup: false }
    netMocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes('/api/user/topup/info')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            success: true,
            data: {
              pay_methods: [
                { name: 'Alipay', type: 'alipay', min_topup: 10 },
                { name: 'Stripe', type: 'stripe', min_topup: 5 }
              ],
              enable_online_topup: flags.enable_online_topup,
              enable_stripe_topup: flags.enable_stripe_topup,
              min_topup: 10,
              stripe_min_topup: 5
            }
          })
        }
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ success: true, data: { price: 6.78, stripe_unit_price: 6.78 } })
      }
    })

    const result = await cherryInOAuthService.getTopupOptions('https://open.cherryin.ai')

    expect(result.methods).toEqual([])

    await expect(
      cherryInOAuthService.getTopupQuote('https://open.cherryin.ai', {
        creditAmount: 20,
        paymentMethodType: 'alipay'
      })
    ).resolves.toMatchObject({ supported: false, unsupportedReason: 'payment_method_unavailable' })

    // Each channel is gated independently: disabling epay keeps Stripe, and
    // disabling Stripe keeps the epay methods.
    flags.enable_stripe_topup = true
    expect(
      (await cherryInOAuthService.getTopupOptions('https://open.cherryin.ai')).methods.map((method) => method.type)
    ).toEqual(['stripe'])

    flags.enable_online_topup = true
    flags.enable_stripe_topup = false
    expect(
      (await cherryInOAuthService.getTopupOptions('https://open.cherryin.ai')).methods.map((method) => method.type)
    ).toEqual(['alipay'])
  })

  it('rejects fractional credit amounts that checkout cannot submit', async () => {
    await expect(
      cherryInOAuthService.getTopupQuote('https://open.cherryin.ai', {
        creditAmount: 10.5,
        paymentMethodType: 'alipay'
      })
    ).rejects.toThrow('positive whole number')
    expect(netMocks.fetch).not.toHaveBeenCalled()
  })

  it('rejects a custom amount below the method minimum without quoting', async () => {
    let amountEndpointCalled = false
    netMocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes('/api/user/topup/info')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            success: true,
            data: { pay_methods: [{ name: 'Alipay', type: 'alipay', min_topup: 10 }], min_topup: 10 }
          })
        }
      }
      if (url.includes('/api/status')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ success: true, data: { price: 6.78 } })
        }
      }
      amountEndpointCalled = true
      throw new Error('amount endpoint must not be called for below-minimum amounts')
    })

    const result = await cherryInOAuthService.getTopupQuote('https://open.cherryin.ai', {
      creditAmount: 5,
      paymentMethodType: 'alipay'
    })

    expect(amountEndpointCalled).toBe(false)
    expect(result).toMatchObject({
      supported: false,
      unsupportedReason: 'amount_below_minimum',
      payCurrency: 'CNY',
      minCredit: 10
    })
  })

  it('reports an unavailable payment method and surfaces server amount rejections', async () => {
    netMocks.fetch.mockImplementation(async (url: string) => {
      if (url.includes('/api/user/topup/info')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            success: true,
            data: { pay_methods: [{ name: 'Alipay', type: 'alipay', min_topup: 10 }], min_topup: 10 }
          })
        }
      }
      if (url.includes('/api/status')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ success: true, data: { price: 6.78 } })
        }
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ message: 'amount rejected by server' })
      }
    })

    await expect(
      cherryInOAuthService.getTopupQuote('https://open.cherryin.ai', {
        creditAmount: 20,
        paymentMethodType: 'wxpay'
      })
    ).resolves.toMatchObject({ supported: false, unsupportedReason: 'payment_method_unavailable' })

    await expect(
      cherryInOAuthService.getTopupQuote('https://open.cherryin.ai', {
        creditAmount: 20,
        paymentMethodType: 'alipay'
      })
    ).rejects.toThrow('amount rejected by server')
  })

  it('still clears the local session on logout when the token is temporarily unavailable', async () => {
    // A transient refresh failure means no token to revoke — logout must skip
    // the remote revoke but still delegate the local clear.
    runtimeMocks.getValidAccessToken.mockRejectedValue(new OAuthTransientError('temporary, please retry'))

    await cherryInOAuthService.logout('https://open.cherryin.ai')

    expect(netMocks.fetch).not.toHaveBeenCalled()
    expect(runtimeMocks.logout).toHaveBeenCalledWith('cherryin')
  })
})

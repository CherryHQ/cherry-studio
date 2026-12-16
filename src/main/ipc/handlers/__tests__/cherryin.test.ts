import { beforeEach, describe, expect, it, vi } from 'vitest'

const { cherryInOAuthService, runtimeService } = vi.hoisted(() => ({
  cherryInOAuthService: {
    getBalance: vi.fn(() => Promise.resolve({ balance: 1, profile: null })),
    getTopupOptions: vi.fn(() => Promise.resolve({ methods: [], amountOptions: [] })),
    getTopupQuote: vi.fn(() =>
      Promise.resolve({
        supported: true,
        unsupportedReason: null,
        paymentMethodType: 'alipay',
        paymentMethodName: 'Alipay',
        payCurrency: 'CNY',
        totalCharge: 67.8,
        creditAmount: 10,
        conversionRate: 6.78,
        minCredit: 10,
        discount: null
      })
    ),
    logout: vi.fn(() => Promise.resolve())
  },
  runtimeService: {
    signIn: vi.fn(() => Promise.resolve({ accountId: null, apiKeys: 'sk-cherryin' }))
  }
}))
vi.mock('@main/services/oauth/CherryInOAuthService', () => ({ cherryInOAuthService }))

import { application } from '@application'
import { OAuthSignInCancelledError } from '@main/services/oauth/errors'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { oauthErrorCodes } from '@shared/ipc/errors/oauth'

import { cherryinHandlers } from '../cherryin'

const mainWindowService = {
  showMainWindow: vi.fn()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(application.get).mockImplementation((name: string) => {
    if (name === 'MainWindowService') return mainWindowService as never
    if (name === 'OAuthRuntimeService') return runtimeService as never
    throw new Error(`Unexpected application.get(${name})`)
  })
})

describe('cherryinHandlers', () => {
  it('returns provisioned API keys and asks MainWindowService to raise the main window after sign-in', async () => {
    await expect(
      cherryinHandlers['cherryin.sign_in'](
        {
          requestId: 'request-1',
          oauthServer: 'https://open.cherryin.ai',
          apiHost: 'https://open.cherryin.ai'
        },
        { senderId: 'w1' }
      )
    ).resolves.toEqual({ apiKeys: 'sk-cherryin' })
    expect(runtimeService.signIn).toHaveBeenCalledWith('w1', 'cherryin', 'request-1', {
      oauthServer: 'https://open.cherryin.ai',
      apiHost: 'https://open.cherryin.ai'
    })
    expect(mainWindowService.showMainWindow).toHaveBeenCalledOnce()
  })

  it('maps sign-in cancellation to the shared OAuth IPC error', async () => {
    runtimeService.signIn.mockRejectedValueOnce(new OAuthSignInCancelledError('cherryin'))

    const error = await cherryinHandlers['cherryin.sign_in'](
      { requestId: 'request-1', oauthServer: 'https://open.cherryin.ai' },
      { senderId: 'w1' }
    ).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(IpcError)
    expect(error).toHaveProperty('code', oauthErrorCodes.SIGN_IN_CANCELLED)
    expect(mainWindowService.showMainWindow).not.toHaveBeenCalled()
  })

  it('returns a successful sign-in when the account has no API keys', async () => {
    runtimeService.signIn.mockResolvedValueOnce({ accountId: null, apiKeys: '' })

    const result = await cherryinHandlers['cherryin.sign_in'](
      { requestId: 'request-1', oauthServer: 'https://open.cherryin.ai' },
      { senderId: 'w1' }
    )

    expect(result).toEqual({ apiKeys: '' })
  })

  it('dispatches get_balance to the service', async () => {
    await expect(
      cherryinHandlers['cherryin.get_balance']({ apiHost: 'https://open.cherryin.ai' }, { senderId: 'w1' })
    ).resolves.toEqual({ balance: 1, profile: null })
    expect(cherryInOAuthService.getBalance).toHaveBeenCalledWith('https://open.cherryin.ai')
  })

  it('dispatches top-up options and quote to the service', async () => {
    await expect(
      cherryinHandlers['cherryin.get_topup_options']({ apiHost: 'https://open.cherryin.ai' }, { senderId: 'w1' })
    ).resolves.toEqual({ methods: [], amountOptions: [] })
    expect(cherryInOAuthService.getTopupOptions).toHaveBeenCalledWith('https://open.cherryin.ai')

    await expect(
      cherryinHandlers['cherryin.get_topup_quote'](
        { apiHost: 'https://open.cherryin.ai', creditAmount: 10, paymentMethodType: 'alipay' },
        { senderId: 'w1' }
      )
    ).resolves.toMatchObject({ supported: true, totalCharge: 67.8, payCurrency: 'CNY' })
    expect(cherryInOAuthService.getTopupQuote).toHaveBeenCalledWith('https://open.cherryin.ai', {
      creditAmount: 10,
      paymentMethodType: 'alipay'
    })
  })

  it('dispatches logout to the service', async () => {
    await cherryinHandlers['cherryin.logout']({ apiHost: 'https://open.cherryin.ai' }, { senderId: 'w1' })
    expect(cherryInOAuthService.logout).toHaveBeenCalledWith('https://open.cherryin.ai')
  })
})

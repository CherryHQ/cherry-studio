import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { oauthWithCherryIn } from '@renderer/services/oauth'
import type { Provider } from '@shared/data/types/provider'

import CherryInOauth from '../CherryInOauth'

const { requestMock, tMock, providerOverride } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  tMock: (key: string) => key,
  providerOverride: { current: null as Provider | null }
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }) }
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    useTranslation: () => ({ t: tMock }),
    Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey
  }
})

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: (...args: unknown[]) => requestMock(...args) }
}))

const provider = {
  id: 'cherryin',
  name: 'CherryIN',
  apiKeys: [{ id: 'k1', key: 'sk-test', isEnabled: true }]
} as unknown as Provider

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({
    provider: providerOverride.current ?? provider,
    updateProvider: vi.fn(),
    addApiKey: vi.fn(),
    deleteApiKey: vi.fn()
  })
}))

vi.mock('@renderer/services/oauth', () => ({
  CHERRYIN_API_KEY_URL: 'https://example.invalid/keys',
  oauthWithCherryIn: vi.fn()
}))

vi.mock('@renderer/services/popup', () => ({
  popup: { confirm: vi.fn().mockResolvedValue(true) }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() }
}))

vi.mock('@renderer/services/website', () => ({
  openExternalWebsite: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<object>()
  return {
    ...actual,
    Button: ({ children, ...props }: { children: ReactNode } & Record<string, unknown>) => {
      Reflect.deleteProperty(props, 'asChild')
      Reflect.deleteProperty(props, 'loading')
      return (
        <button type="button" {...props}>
          {children}
        </button>
      )
    },
    Skeleton: ({ className }: { className?: string }) => <div data-testid="skeleton" className={className} />
  }
})

vi.mock('@cherrystudio/ui/icons/providers', () => ({
  Cherryin: { Avatar: () => null }
}))

const balance = {
  balance: 12.3,
  profile: { displayName: 'Page', email: 'page@example.com', group: 'default' }
}

function mockSignedIn(getBalance: () => Promise<unknown>) {
  requestMock.mockImplementation((channel: string) => {
    if (channel === 'oauth.has_token') return Promise.resolve(true)
    if (channel === 'cherryin.get_balance') return getBalance()
    throw new Error(`unexpected channel: ${channel}`)
  })
}

describe('CherryInOauth balance card', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    providerOverride.current = null
  })

  it('reloads the balance for the new account when re-authorization fails after new tokens are persisted', async () => {
    // Account A is loaded and shown; the reload after the failure answers for account B.
    let loads = 0
    mockSignedIn(() => {
      loads += 1
      return Promise.resolve(loads === 1 ? balance : { ...balance, balance: 7.5 })
    })
    // No enabled keys, so the card offers re-authorization.
    providerOverride.current = { ...provider, apiKeys: [] }
    // Runtime persists account B's key, then the follow-up step fails.
    vi.mocked(oauthWithCherryIn).mockImplementation(async (setKey: (key: string) => unknown) => {
      await setKey('sk-account-b')
      throw new Error('key fetch failed')
    })

    render(<CherryInOauth providerId="cherryin" />)
    await screen.findByText('$12.30')

    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.oauth.cherryIn.login_button' }))

    await waitFor(() => expect(oauthWithCherryIn).toHaveBeenCalled())
    // Account A's figure is dropped, and the card reloads instead of staying blank.
    await screen.findByText('$7.50')
    expect(screen.queryByText('$12.30')).not.toBeInTheDocument()
  })

  it('replaces a loaded balance with the error state when a refresh fails, and restores it on retry', async () => {
    let attempts = 0
    mockSignedIn(() => {
      attempts += 1
      if (attempts === 2) return Promise.reject(new Error('boom'))
      return Promise.resolve(attempts === 1 ? balance : { ...balance, balance: 99 })
    })
    const user = userEvent.setup()

    render(<CherryInOauth providerId="cherryin" />)
    await screen.findByText('$12.30')

    // A top-up window focus refresh fails: a stale figure must not stay presented as current.
    await user.click(screen.getByRole('button', { name: 'settings.provider.oauth.topup' }))
    fireEvent(window, new Event('focus'))
    await screen.findByText('settings.provider.oauth.balance_load_failed')
    expect(screen.queryByText('$12.30')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'common.retry' }))
    await screen.findByText('$99.00')
  })

  it('shows the balance when the request succeeds', async () => {
    mockSignedIn(() => Promise.resolve(balance))

    render(<CherryInOauth providerId="cherryin" />)

    await screen.findByText('$12.30')
    expect(screen.queryByText('settings.provider.oauth.balance_load_failed')).not.toBeInTheDocument()
  })

  it('shows an error state with a retry action when the balance request fails', async () => {
    mockSignedIn(() => Promise.reject(new Error('refresh token expired')))

    render(<CherryInOauth providerId="cherryin" />)

    await screen.findByText('settings.provider.oauth.balance_load_failed')
    expect(screen.getByRole('button', { name: 'common.retry' })).toBeInTheDocument()
  })

  it('keeps the error state across a failed retry until a retry succeeds', async () => {
    let attempts = 0
    mockSignedIn(() => {
      attempts += 1
      return attempts < 3 ? Promise.reject(new Error('boom')) : Promise.resolve(balance)
    })
    const user = userEvent.setup()

    render(<CherryInOauth providerId="cherryin" />)

    await screen.findByText('settings.provider.oauth.balance_load_failed')

    await user.click(screen.getByRole('button', { name: 'common.retry' }))
    await waitFor(() => expect(attempts).toBe(2))
    expect(screen.getByText('settings.provider.oauth.balance_load_failed')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'common.retry' }))
    await screen.findByText('$12.30')
    expect(screen.queryByText('settings.provider.oauth.balance_load_failed')).not.toBeInTheDocument()
  })

  it('does not let a late failure hide a newer successful refresh', async () => {
    const deferreds: Array<{ promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: Error) => void }> =
      []
    mockSignedIn(() => {
      let resolve!: (v: unknown) => void
      let reject!: (e: Error) => void
      const promise = new Promise((res, rej) => {
        resolve = res
        reject = rej
      })
      deferreds.push({ promise, resolve, reject })
      return promise
    })
    const user = userEvent.setup()

    render(<CherryInOauth providerId="cherryin" />)

    await waitFor(() => expect(deferreds.length).toBe(1))
    deferreds[0].resolve(balance)
    await screen.findByText('$12.30')

    // A top-up window focus refresh fails, surfacing the error state.
    await user.click(screen.getByRole('button', { name: 'settings.provider.oauth.topup' }))
    fireEvent(window, new Event('focus'))
    await waitFor(() => expect(deferreds.length).toBe(2))
    deferreds[1].reject(new Error('boom'))
    await screen.findByText('settings.provider.oauth.balance_load_failed')

    // Retry starts; before it settles, another top-up focus refresh overtakes it and succeeds.
    await user.click(screen.getByRole('button', { name: 'common.retry' }))
    await waitFor(() => expect(deferreds.length).toBe(3))
    await user.click(screen.getByRole('button', { name: 'settings.provider.oauth.topup' }))
    fireEvent(window, new Event('focus'))
    await waitFor(() => expect(deferreds.length).toBe(4))
    deferreds[3].resolve({ ...balance, balance: 99 })
    await screen.findByText('$99.00')

    // The older retry now fails late; it must not hide the newer successful refresh.
    deferreds[2].reject(new Error('late failure'))
    await waitFor(() => expect(deferreds.length).toBe(4))
    expect(screen.getByText('$99.00')).toBeInTheDocument()
    expect(screen.queryByText('settings.provider.oauth.balance_load_failed')).not.toBeInTheDocument()
  })
})

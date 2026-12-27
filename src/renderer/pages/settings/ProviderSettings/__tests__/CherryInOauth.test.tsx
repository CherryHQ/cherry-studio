import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { oauthWithCherryIn } from '@renderer/services/oauth'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { oauthErrorCodes } from '@shared/ipc/errors/oauth'

import CherryInOauth from '../ProviderSpecific/CherryInOauth'

const useProviderMock = vi.fn()
const ipcApiRequestMock = vi.fn()
const oauthWithCherryInMock = vi.mocked(oauthWithCherryIn)

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: (...args: any[]) => useProviderMock(...args)
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (...args: any[]) => ipcApiRequestMock(...args)
  }
}))

const DEFAULT_BALANCE = {
  balance: 128.5,
  profile: {
    displayName: 'Siin',
    username: 'siin',
    email: 'siin@gmail.com',
    group: 'Pro'
  }
}

const TOPPED_UP_BALANCE = { ...DEFAULT_BALANCE, balance: 256 }

vi.mock('@renderer/services/oauth', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  oauthWithCherryIn: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<object>()

  return {
    ...actual,
    Skeleton: ({ className }: { className?: string }) => <div className={className} data-testid="skeleton" />
  }
})

vi.mock('@cherrystudio/ui/icons/providers', () => ({
  Cherryin: {
    Avatar: ({ size }: { size?: number }) => <div data-testid="cherryin-avatar">{size ?? 0}</div>
  }
}))

describe('CherryInOauth', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    oauthWithCherryInMock.mockReset()
    ipcApiRequestMock.mockImplementation((route: string) => {
      if (route === 'cherryin.get_balance') return Promise.resolve(DEFAULT_BALANCE)
      if (route === 'oauth.has_token') return Promise.resolve(true)
      return Promise.resolve(undefined)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders the logged-in card with balance and footer attribution', async () => {
    useProviderMock.mockReturnValue({
      provider: {
        id: 'cherryin',
        name: 'CherryIN',
        apiKeys: [{ id: 'oauth-1', label: 'OAuth', isEnabled: true }],
        isEnabled: true
      },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })

    render(<CherryInOauth providerId="cherryin" />)

    await waitFor(() => {
      expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_balance', { apiHost: 'https://open.cherryin.net' })
    })

    expect(screen.getByText('Siin')).toBeInTheDocument()
    expect(screen.getByText('siin@gmail.com')).toBeInTheDocument()
    expect(screen.getByText('Pro')).toBeInTheDocument()
    expect(screen.getByText('$128.50')).toBeInTheDocument()
    // Attribution text and href both follow the selected host.
    expect(screen.getByText(/open\.cherryin\.net/)).toBeInTheDocument()
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://open.cherryin.net')
  })

  it('uses the host stored in endpointConfigs for balance and top-up, not the default (#26842)', async () => {
    useProviderMock.mockReturnValue({
      provider: {
        id: 'cherryin',
        name: 'CherryIN',
        apiKeys: [{ id: 'oauth-1', label: 'OAuth', isEnabled: true }],
        isEnabled: true,
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://open.cherryin.ai/v1' } }
      },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })

    render(<CherryInOauth providerId="cherryin" />)

    await waitFor(() => {
      expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_balance', {
        apiHost: 'https://open.cherryin.ai'
      })
    })

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /充值|Top Up/i }))
    expect(ipcApiRequestMock).toHaveBeenCalledWith(
      'system.shell.open_external_website',
      'https://open.cherryin.ai/console/topup'
    )
  })

  it('ignores a stale balance response after the host switches mid-flight', async () => {
    const providerFor = (baseUrl?: string) => ({
      provider: {
        id: 'cherryin',
        name: 'CherryIN',
        apiKeys: [{ id: 'oauth-1', label: 'OAuth', isEnabled: true }],
        isEnabled: true,
        ...(baseUrl ? { endpointConfigs: { 'openai-chat-completions': { baseUrl } } } : {})
      },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })

    let resolveStale!: (value: typeof DEFAULT_BALANCE) => void
    let balanceCalls = 0
    ipcApiRequestMock.mockImplementation((route: string) => {
      if (route === 'cherryin.get_balance') {
        balanceCalls += 1
        if (balanceCalls === 1) {
          return new Promise<typeof DEFAULT_BALANCE>((resolve) => {
            resolveStale = resolve
          })
        }
        return Promise.resolve({ ...DEFAULT_BALANCE, balance: 222 })
      }
      if (route === 'oauth.has_token') return Promise.resolve(true)
      return Promise.resolve(undefined)
    })

    useProviderMock.mockReturnValue(providerFor())
    const { rerender } = render(<CherryInOauth providerId="cherryin" />)
    await waitFor(() => expect(balanceCalls).toBe(1))

    useProviderMock.mockReturnValue(providerFor('https://open.cherryin.ai'))
    rerender(<CherryInOauth providerId="cherryin" />)
    expect(await screen.findByText('$222.00')).toBeInTheDocument()

    await act(async () => {
      resolveStale({ ...DEFAULT_BALANCE, balance: 111 })
    })

    expect(screen.getByText('$222.00')).toBeInTheDocument()
    expect(screen.queryByText('$111.00')).not.toBeInTheDocument()
  })

  it('hides the previous host balance and profile while the new host fetch is pending (#29888)', async () => {
    const providerFor = (baseUrl?: string) => ({
      provider: {
        id: 'cherryin',
        name: 'CherryIN',
        apiKeys: [{ id: 'oauth-1', label: 'OAuth', isEnabled: true }],
        isEnabled: true,
        ...(baseUrl ? { endpointConfigs: { 'openai-chat-completions': { baseUrl } } } : {})
      },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })

    let resolveNewHost!: (value: typeof DEFAULT_BALANCE) => void
    let balanceCalls = 0
    ipcApiRequestMock.mockImplementation((route: string) => {
      if (route === 'cherryin.get_balance') {
        balanceCalls += 1
        if (balanceCalls === 1) return Promise.resolve(DEFAULT_BALANCE)
        return new Promise<typeof DEFAULT_BALANCE>((resolve) => {
          resolveNewHost = resolve
        })
      }
      if (route === 'oauth.has_token') return Promise.resolve(true)
      return Promise.resolve(undefined)
    })

    useProviderMock.mockReturnValue(providerFor())
    const { rerender } = render(<CherryInOauth providerId="cherryin" />)
    expect(await screen.findByText('$128.50')).toBeInTheDocument()
    expect(screen.getByText('Siin')).toBeInTheDocument()

    // Switch to a slow host B: A's balance/profile must disappear instead of
    // lingering next to B's top-up/attribution while B loads.
    useProviderMock.mockReturnValue(providerFor('https://open.cherryin.ai'))
    rerender(<CherryInOauth providerId="cherryin" />)
    await waitFor(() => expect(balanceCalls).toBe(2))
    expect(screen.queryByText('$128.50')).not.toBeInTheDocument()
    expect(screen.queryByText('Siin')).not.toBeInTheDocument()

    await act(async () => {
      resolveNewHost({ ...DEFAULT_BALANCE, balance: 222 })
    })
    expect(await screen.findByText('$222.00')).toBeInTheDocument()
    expect(screen.getByText('Siin')).toBeInTheDocument()
  })

  it('does not let a reauthorization started on the previous host overwrite the new host balance (#29888)', async () => {
    const providerFor = (baseUrl?: string) => ({
      provider: {
        id: 'cherryin',
        name: 'CherryIN',
        apiKeys: [],
        isEnabled: true,
        ...(baseUrl ? { endpointConfigs: { 'openai-chat-completions': { baseUrl } } } : {})
      },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })

    let resolveLogin!: (apiKeys: string) => void
    oauthWithCherryInMock.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveLogin = resolve
        })
    )
    // B's pre-login fetch returns 222; a fetch issued after login completes
    // returns 333, so the assertions below can tell a real post-login refresh
    // apart from the balance that was already on screen before login finished.
    let aiBalanceCalls = 0
    ipcApiRequestMock.mockImplementation((route: string, input?: { apiHost?: string }) => {
      if (route === 'cherryin.get_balance') {
        if (input?.apiHost === 'https://open.cherryin.ai') {
          aiBalanceCalls += 1
          return Promise.resolve({ ...DEFAULT_BALANCE, balance: aiBalanceCalls === 1 ? 222 : 333 })
        }
        return Promise.resolve(DEFAULT_BALANCE)
      }
      if (route === 'oauth.has_token') return Promise.resolve(true)
      return Promise.resolve(undefined)
    })

    useProviderMock.mockReturnValue(providerFor())
    const { rerender } = render(<CherryInOauth providerId="cherryin" />)
    expect(await screen.findByText('$128.50')).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /CherryIN|授权/i }))

    // Switch host while the reauthorization is still in flight; B's balance loads.
    useProviderMock.mockReturnValue(providerFor('https://open.cherryin.ai'))
    rerender(<CherryInOauth providerId="cherryin" />)
    expect(await screen.findByText('$222.00')).toBeInTheDocument()
    const balanceCallsBeforeLoginCompleted = ipcApiRequestMock.mock.calls.filter(
      ([route]) => route === 'cherryin.get_balance'
    ).length

    // Completing the original authorization must refresh the NEW host, not
    // replay the captured fetch for the old one.
    await act(async () => {
      resolveLogin('')
    })

    // The post-login refresh actually happened (a new .ai call after login
    // completed) and its distinct balance replaced the pre-login one.
    expect(await screen.findByText('$333.00')).toBeInTheDocument()
    const hostsAfterLogin = ipcApiRequestMock.mock.calls
      .filter(([route]) => route === 'cherryin.get_balance')
      .slice(balanceCallsBeforeLoginCompleted)
      .map(([, input]) => input.apiHost)
    expect(hostsAfterLogin.length).toBeGreaterThan(0)
    expect(hostsAfterLogin).not.toContain('https://open.cherryin.net')
    expect(screen.queryByText('$128.50')).not.toBeInTheDocument()
    expect(screen.queryByText('$222.00')).not.toBeInTheDocument()
  })

  it('keeps balance fetch failures quiet and shows the empty balance state', async () => {
    ipcApiRequestMock.mockImplementation((route: string) => {
      if (route === 'cherryin.get_balance') {
        return Promise.reject(new Error('Failed to get balance: HTTP 401 Unauthorized'))
      }
      if (route === 'oauth.has_token') return Promise.resolve(true)
      return Promise.resolve(undefined)
    })
    useProviderMock.mockReturnValue({
      provider: {
        id: 'cherryin',
        name: 'CherryIN',
        apiKeys: [{ id: 'oauth-1', label: 'OAuth', isEnabled: true }],
        isEnabled: true
      },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })

    render(<CherryInOauth providerId="cherryin" />)

    await waitFor(() => {
      expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_balance', { apiHost: 'https://open.cherryin.net' })
    })
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByText('-')).toBeInTheDocument()
  })

  it('offers key setup when authorization succeeds with no API keys', async () => {
    let authorized = false
    oauthWithCherryInMock.mockImplementationOnce(async () => {
      authorized = true
      return ''
    })
    ipcApiRequestMock.mockImplementation((route: string) => {
      if (route === 'oauth.has_token') return Promise.resolve(authorized)
      if (route === 'cherryin.get_balance') return Promise.resolve(DEFAULT_BALANCE)
      return Promise.resolve(undefined)
    })
    useProviderMock.mockReturnValue({
      provider: { id: 'cherryin', name: 'CherryIN', apiKeys: [], isEnabled: true },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })
    const user = userEvent.setup()
    render(<CherryInOauth providerId="cherryin" />)

    await user.click(await screen.findByRole('button', { name: /CherryIN|授权/i }))

    expect(await screen.findByText(/No API key is available|没有可用的 API Key/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /退出登录|Logout/i })).toBeEnabled()
    expect(toast.error).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: /Get API Key|获取密钥/i }))
    expect(ipcApiRequestMock).toHaveBeenCalledWith(
      'system.shell.open_external_website',
      'https://open.cherryin.net/console/token'
    )
  })

  it('cancels a preset-derived CherryIN login through its registered OAuth provider', async () => {
    let rejectSignIn: (error: unknown) => void = () => {}
    oauthWithCherryInMock.mockImplementationOnce(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectSignIn = reject
        })
    )
    useProviderMock.mockReturnValue({
      provider: { id: 'custom-cherryin', presetProviderId: 'cherryin', name: 'CherryIN', apiKeys: [], isEnabled: true },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })
    ipcApiRequestMock.mockImplementation((route: string, input?: { providerId?: string }) => {
      if (route === 'oauth.has_token') return Promise.resolve(false)
      if (route === 'oauth.cancel_sign_in' && input?.providerId === 'cherryin') {
        rejectSignIn(new IpcError(oauthErrorCodes.SIGN_IN_CANCELLED))
        return Promise.resolve(undefined)
      }
      return Promise.resolve(undefined)
    })
    const user = userEvent.setup()

    render(<CherryInOauth providerId="custom-cherryin" />)

    const loginButton = await screen.findByRole('button', { name: /CherryIN|授权/i })
    await user.click(loginButton)

    expect(loginButton).toBeDisabled()
    const cancelButton = screen.getByRole('button', { name: /取消|Cancel/i })
    expect(cancelButton).toBeEnabled()
    expect(oauthWithCherryInMock).toHaveBeenCalledWith(expect.any(Function), {
      oauthServer: 'https://open.cherryin.net',
      apiHost: 'https://open.cherryin.net',
      requestId: expect.any(String)
    })

    const requestId = oauthWithCherryInMock.mock.calls[0][1].requestId
    await user.click(cancelButton)

    await waitFor(() => expect(loginButton).toBeEnabled())
    expect(ipcApiRequestMock).toHaveBeenCalledWith('oauth.has_token', { providerId: 'cherryin' })
    expect(ipcApiRequestMock).toHaveBeenCalledWith('oauth.cancel_sign_in', {
      providerId: 'cherryin',
      requestId
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('restores the login action and reports an OAuth failure', async () => {
    oauthWithCherryInMock.mockRejectedValueOnce(new Error('login failed'))
    useProviderMock.mockReturnValue({
      provider: { id: 'cherryin', name: 'CherryIN', apiKeys: [], isEnabled: true },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })
    ipcApiRequestMock.mockImplementation((route: string) =>
      route === 'oauth.has_token' ? Promise.resolve(false) : Promise.resolve(undefined)
    )
    const user = userEvent.setup()

    render(<CherryInOauth providerId="cherryin" />)

    const loginButton = await screen.findByRole('button', { name: /CherryIN|授权/i })
    await user.click(loginButton)

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(loginButton).toBeEnabled()
    expect(screen.queryByRole('button', { name: /取消|Cancel/i })).not.toBeInTheDocument()
  })

  it('logs out and removes every OAuth-labelled key after confirmation', async () => {
    const deleteApiKey = vi.fn().mockResolvedValue(undefined)

    useProviderMock.mockReturnValue({
      provider: {
        id: 'cherryin',
        name: 'CherryIN',
        apiKeys: [
          { id: 'oauth-1', label: 'OAuth', isEnabled: true },
          { id: 'oauth-2', label: 'OAuth', isEnabled: true },
          { id: 'manual-1', label: 'Manual', isEnabled: true }
        ],
        isEnabled: true
      },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey
    })

    render(<CherryInOauth providerId="cherryin" />)

    const logoutButton = await screen.findByRole('button', { name: /退出登录|Logout/i })
    // The global popup.confirm mock auto-invokes onOk (the "confirmed" path) and resolves true.
    await act(async () => {
      fireEvent.click(logoutButton)
    })

    expect(popup.confirm).toHaveBeenCalled()
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalled()
    })

    expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.logout', { apiHost: 'https://open.cherryin.net' })
    expect(ipcApiRequestMock).toHaveBeenCalledWith('oauth.has_token', { providerId: 'cherryin' })
    expect(deleteApiKey).toHaveBeenCalledTimes(2)
    expect(deleteApiKey).toHaveBeenNthCalledWith(1, 'oauth-1')
    expect(deleteApiKey).toHaveBeenNthCalledWith(2, 'oauth-2')
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('shows a warning instead of success when OAuth key cleanup partially fails', async () => {
    const deleteApiKey = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('delete failed'))

    useProviderMock.mockReturnValue({
      provider: {
        id: 'cherryin',
        name: 'CherryIN',
        apiKeys: [
          { id: 'oauth-1', label: 'OAuth', isEnabled: true },
          { id: 'oauth-2', label: 'OAuth', isEnabled: true }
        ],
        isEnabled: true
      },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey
    })

    render(<CherryInOauth providerId="cherryin" />)

    const logoutButton = await screen.findByRole('button', { name: /退出登录|Logout/i })
    // The global popup.confirm mock auto-invokes onOk (the "confirmed" path) and resolves true.
    await act(async () => {
      fireEvent.click(logoutButton)
    })

    await waitFor(() => {
      expect(toast.warning).toHaveBeenCalled()
    })
    expect(deleteApiKey).toHaveBeenCalledTimes(2)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('refreshes the balance once after returning from top-up', async () => {
    useProviderMock.mockReturnValue({
      provider: {
        id: 'cherryin',
        name: 'CherryIN',
        apiKeys: [{ id: 'oauth-1', label: 'OAuth', isEnabled: true }],
        isEnabled: true
      },
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey: vi.fn()
    })

    render(<CherryInOauth providerId="cherryin" />)
    await screen.findByText('$128.50')

    ipcApiRequestMock.mockClear()
    ipcApiRequestMock.mockImplementation((route: string) => {
      if (route === 'cherryin.get_balance') return Promise.resolve(TOPPED_UP_BALANCE)
      if (route === 'oauth.has_token') return Promise.resolve(true)
      return Promise.resolve(undefined)
    })

    fireEvent.focus(window)
    expect(ipcApiRequestMock).not.toHaveBeenCalled()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /充值|Top Up/i }))
    expect(ipcApiRequestMock).toHaveBeenCalledWith(
      'system.shell.open_external_website',
      'https://open.cherryin.net/console/topup'
    )
    ipcApiRequestMock.mockClear()

    fireEvent.focus(window)
    await screen.findByText('$256.00')
    expect(ipcApiRequestMock).toHaveBeenCalledTimes(1)
    expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_balance', {
      apiHost: 'https://open.cherryin.net'
    })

    ipcApiRequestMock.mockClear()
    fireEvent.focus(window)
    expect(ipcApiRequestMock).not.toHaveBeenCalled()
  })
})

import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { ReauthorizeCherryInButton } from '@renderer/components/chat/messages/ReauthorizeCherryInButton'
import { useProviderApiKeys, useProviderById, useProviders } from '@renderer/hooks/useProvider'
import { clearRetiredCherryInOAuthKeys, oauthWithCherryIn, reauthorizeCherryIn } from '@renderer/services/oauth'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { ApiKeyEntry } from '@shared/data/types/provider'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { oauthErrorCodes } from '@shared/ipc/errors/oauth'

import CherryInOauth from '../ProviderSpecific/CherryInOauth'

const useProviderMock = vi.fn()
const ipcApiRequestMock = vi.fn()
const oauthWithCherryInMock = vi.mocked(oauthWithCherryIn)

vi.mock('@data/hooks/useDataApi', (importOriginal) => importOriginal())

vi.mock(import('@renderer/hooks/useProvider'), async (importOriginal) => ({
  ...(await importOriginal()),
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

const oauthA = { id: 'oauth-a', key: 'A', label: 'OAuth', isEnabled: true }
const oauthB = { id: 'oauth-b', key: 'B', label: 'OAuth', isEnabled: true }
const disabledOAuth = { id: 'oauth-d', key: 'D', label: 'OAuth', isEnabled: false }
const manual = { id: 'manual-m', key: 'M', label: 'Manual', isEnabled: true }
const apiKeysPath = '/providers/cherryin/api-keys'

function mockProviderData(
  initialKeys: Record<string, ApiKeyEntry[]>,
  failures: { get?: string; delete?: string } = {}
) {
  const keys = new Map(Object.entries(initialKeys))
  const provider = (id: string, entries = keys.get(id) ?? []) => ({
    id,
    name: 'CherryIN',
    isEnabled: true,
    apiKeys: entries.map(({ id, label, isEnabled }) => ({ id, label, isEnabled }))
  })

  mockDataApiService.get.mockImplementation(async (path) => {
    if (path === '/providers') return Array.from(keys.keys(), (id) => provider(id))
    const [, , id, resource] = path.split('/')
    if (resource === 'api-keys') return { keys: keys.get(id) ?? [] }
    if (failures.get === id) throw new Error('provider read failed')
    return provider(id)
  })

  mockDataApiService.put.mockImplementation(async (path, { body }) => {
    const id = path.split('/')[2]
    keys.set(id, body.keys)
    return provider(id)
  })

  mockDataApiService.delete.mockImplementation(async (path) => {
    const [, , id, , keyId] = path.split('/')
    const entries = keys.get(id) ?? []
    if (!entries.some((entry) => entry.id === keyId) || failures.delete === keyId) {
      throw new Error(`Could not delete API key ${keyId}`)
    }
    keys.set(
      id,
      entries.filter((entry) => entry.id !== keyId)
    )
  })

  function mockPanel(id: string, snapshot = keys.get(id) ?? []) {
    const deleteApiKey = vi.fn(async (keyId: string) => {
      await dataApiService.delete(`/providers/${id}/api-keys/${keyId}`)
    })
    useProviderMock.mockReturnValue({
      provider: provider(id, snapshot),
      updateProvider: vi.fn(),
      addApiKey: vi.fn(),
      deleteApiKey
    })
    return deleteApiKey
  }

  return { keys, mockPanel }
}

function ProviderReaders() {
  const { providers } = useProviders()
  const { provider } = useProviderById('cherryin')
  const { data: apiKeysData } = useProviderApiKeys('cherryin')
  return (
    <>
      <output aria-label="Provider list key">{providers[0]?.apiKeys[0]?.id}</output>
      <output aria-label="Provider entity key">{provider?.apiKeys[0]?.id}</output>
      <output aria-label="API keys">{apiKeysData?.keys[0]?.key}</output>
    </>
  )
}

async function logOut(providerId: string) {
  render(<CherryInOauth providerId={providerId} />)
  const button = await screen.findByRole('button', { name: /退出登录|Logout/i })
  await act(async () => {
    fireEvent.click(button)
  })
}

function recover(apiKeys: string) {
  ipcApiRequestMock.mockResolvedValueOnce({ apiKeys })
  return reauthorizeCherryIn(async (keys) => {
    await dataApiService.put(apiKeysPath, { body: { keys } })
  })
}

describe('CherryInOauth', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearRetiredCherryInOAuthKeys()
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
      expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_balance', { apiHost: 'https://open.cherryin.ai' })
    })

    expect(screen.getByText('Siin')).toBeInTheDocument()
    expect(screen.getByText('siin@gmail.com')).toBeInTheDocument()
    expect(screen.getByText('Pro')).toBeInTheDocument()
    expect(screen.getByText('$128.50')).toBeInTheDocument()
    expect(screen.getByText(/open\.cherryin\.ai/)).toBeInTheDocument()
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
      expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_balance', { apiHost: 'https://open.cherryin.ai' })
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
      'https://open.cherryin.ai/console/token'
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
      oauthServer: 'https://open.cherryin.ai',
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
    const { mockPanel } = mockProviderData({
      cherryin: [
        { ...oauthA, id: 'oauth-1' },
        { ...oauthB, id: 'oauth-2' },
        { ...manual, id: 'manual-1' }
      ]
    })
    const deleteApiKey = mockPanel('cherryin')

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

    expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.logout', { apiHost: 'https://open.cherryin.ai' })
    expect(ipcApiRequestMock).toHaveBeenCalledWith('oauth.has_token', { providerId: 'cherryin' })
    expect(deleteApiKey).toHaveBeenCalledTimes(2)
    expect(deleteApiKey).toHaveBeenNthCalledWith(1, 'oauth-1')
    expect(deleteApiKey).toHaveBeenNthCalledWith(2, 'oauth-2')
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('shows a warning instead of success when OAuth key cleanup partially fails', async () => {
    const { mockPanel } = mockProviderData(
      {
        cherryin: [
          { ...oauthA, id: 'oauth-1' },
          { ...oauthB, id: 'oauth-2' }
        ]
      },
      { delete: 'oauth-2' }
    )
    const deleteApiKey = mockPanel('cherryin')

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

  it('deletes authoritative enabled and disabled OAuth rows despite a stale settings snapshot', async () => {
    const { keys, mockPanel } = mockProviderData({ cherryin: [oauthB, disabledOAuth, manual] })
    const deleteApiKey = mockPanel('cherryin', [oauthA])

    await logOut('cherryin')

    expect(deleteApiKey.mock.calls).toEqual([[oauthB.id], [disabledOAuth.id]])
    expect(keys.get('cherryin')).toEqual([manual])
    expect(toast.success).toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
  })

  it('warns and leaves the table intact if the authoritative GET fails', async () => {
    const saved = [oauthB, disabledOAuth, manual]
    const { keys, mockPanel } = mockProviderData({ cherryin: saved }, { get: 'cherryin' })
    mockPanel('cherryin', [oauthA])

    await logOut('cherryin')

    expect(dataApiService.delete).not.toHaveBeenCalled()
    expect(keys.get('cherryin')).toEqual(saved)
    expect(toast.warning).toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('attempts both authoritative deletes and keeps the successful deletion on partial failure', async () => {
    const { keys, mockPanel } = mockProviderData({ cherryin: [oauthB, disabledOAuth, manual] }, { delete: oauthB.id })
    const deleteApiKey = mockPanel('cherryin', [oauthA])

    await logOut('cherryin')

    expect(deleteApiKey.mock.calls).toEqual([[oauthB.id], [disabledOAuth.id]])
    expect(keys.get('cherryin')).toEqual([oauthB, manual])
    expect(toast.warning).toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('updates all three mounted SWR readers when the shared recovery button writes new keys', async () => {
    const { keys } = mockProviderData({ cherryin: [oauthA] })
    ipcApiRequestMock.mockResolvedValueOnce({ apiKeys: 'B' })
    const onAuthorized = vi.fn()
    render(
      <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false, revalidateOnReconnect: false }}>
        <ProviderReaders />
        <ReauthorizeCherryInButton onAuthorized={onAuthorized} />
      </SWRConfig>
    )

    const list = screen.getByLabelText('Provider list key')
    const entity = screen.getByLabelText('Provider entity key')
    const entries = screen.getByLabelText('API keys')
    await waitFor(() => {
      expect(list).toHaveTextContent(oauthA.id)
      expect(entity).toHaveTextContent(oauthA.id)
      expect(entries).toHaveTextContent(oauthA.key)
    })

    await userEvent.click(screen.getByRole('button', { name: /Re-authorize CherryIN|重新授权 CherryIN/i }))

    await waitFor(() => expect(onAuthorized).toHaveBeenCalledOnce())
    const saved = keys.get('cherryin')!
    expect(saved).toEqual([{ id: expect.any(String), key: 'B', label: 'OAuth', isEnabled: true }])
    await waitFor(() => {
      expect([list.textContent, entity.textContent, entries.textContent]).toEqual([saved[0].id, saved[0].id, 'B'])
    })
  })

  it.each([
    { name: 'successful built-in logout', providerId: 'cherryin', failure: '', canAdoptA: true },
    { name: 'failed GET', providerId: 'cherryin', failure: 'get', canAdoptA: false },
    { name: 'failed DELETE', providerId: 'cherryin', failure: 'delete', canAdoptA: false },
    { name: 'successful derived-provider logout', providerId: 'custom-cherryin', failure: '', canAdoptA: false }
  ])('controls whether a previously retired key is adopted after $name', async ({ providerId, failure, canAdoptA }) => {
    const failures: { get?: string; delete?: string } = {}
    const { keys, mockPanel } = mockProviderData({ cherryin: [oauthA], 'custom-cherryin': [disabledOAuth] }, failures)
    await expect(recover('B')).resolves.toBe(true)
    const [activeOAuth] = keys.get('cherryin')!
    if (failure === 'get') failures.get = providerId
    if (failure === 'delete') failures.delete = activeOAuth.id

    mockPanel(providerId)
    await logOut(providerId)

    const beforeRecovery = keys.get('cherryin')
    await expect(recover('A')).resolves.toBe(canAdoptA)
    if (canAdoptA) {
      expect(keys.get('cherryin')).toEqual([{ id: expect.any(String), key: 'A', label: 'OAuth', isEnabled: true }])
    } else {
      expect(keys.get('cherryin')).toEqual(beforeRecovery)
    }
    if (failure) {
      expect(toast.warning).toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    } else {
      expect(toast.success).toHaveBeenCalled()
      expect(toast.warning).not.toHaveBeenCalled()
    }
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
      'https://open.cherryin.ai/console/topup'
    )
    ipcApiRequestMock.mockClear()

    fireEvent.focus(window)
    await screen.findByText('$256.00')
    expect(ipcApiRequestMock).toHaveBeenCalledTimes(1)
    expect(ipcApiRequestMock).toHaveBeenCalledWith('cherryin.get_balance', {
      apiHost: 'https://open.cherryin.ai'
    })

    ipcApiRequestMock.mockClear()
    fireEvent.focus(window)
    expect(ipcApiRequestMock).not.toHaveBeenCalled()
  })
})

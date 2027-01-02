import { MockUseDataApiUtils, mockUseInvalidateCache, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { oauthErrorCodes } from '@shared/ipc/errors/oauth'

import OpenAiOidcSettings from '../OpenAiOidcSettings'

const { requestMock, patchMock, tMock, calls } = vi.hoisted(() => {
  const calls: string[] = []
  return {
    requestMock: vi.fn(),
    patchMock: vi.fn(),
    tMock: (key: string, values?: { port?: number }) => (values?.port ? `${key}:${values.port}` : key),
    calls
  }
})

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: tMock }) }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: (...args: unknown[]) => requestMock(...args) } }))

let provider: { endpointConfigs: Record<string, object>; settings: object }

const mockProvider = (signedIn: boolean) => {
  const initial = {
    id: 'openai-oidc',
    name: 'OpenAI (OIDC)',
    endpointConfigs: { 'openai-chat-completions': { adapterFamily: 'openai-compatible' } },
    settings: {}
  }
  provider = initial
  const authConfig = { type: signedIn ? 'oauth' : 'api-key', clientId: 'cherry-studio' }
  mockUseQuery.mockImplementation((path) => ({
    data: path === '/providers/:providerId/auth-config' ? authConfig : provider,
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    refetch: vi.fn(),
    mutate: vi.fn()
  }))
  requestMock.mockImplementation(async (channel: string) => {
    calls.push(channel)
    if (channel === 'oauth.has_token') return signedIn
    if (channel === 'oauth.sign_in.attach') return { status: 'not-found' }
    return { accountId: 'sam' }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  calls.length = 0
  MockUseDataApiUtils.resetMocks()
  // The real hook is memoized; an unstable one makes the panel re-read its status on every render.
  mockUseInvalidateCache.mockReturnValue(vi.fn().mockResolvedValue(undefined))
  patchMock.mockImplementation(async ({ body }) => {
    calls.push('patch')
    provider = {
      ...provider,
      endpointConfigs: body.endpointConfigs,
      settings: { ...provider.settings, ...body.providerSettings }
    }
  })
  MockUseDataApiUtils.mockMutationWithTrigger('PATCH', '/providers/:providerId', patchMock)
})

describe('OpenAiOidcSettings', () => {
  it('saves the typed connection before it starts sign-in', async () => {
    mockProvider(false)
    const user = userEvent.setup()
    render(<OpenAiOidcSettings providerId="openai-oidc" />)

    const signIn = await screen.findByRole('button', { name: 'settings.provider.oidc.sign_in_button' })
    expect(signIn).toBeDisabled()
    await user.type(screen.getByLabelText('settings.provider.api_host'), 'https://gateway.example.com')
    await user.type(screen.getByLabelText('settings.provider.oidc.issuer'), 'https://auth.example.com/realms/lab')
    await user.type(screen.getByLabelText('settings.provider.oidc.client_id'), 'cherry-studio')
    calls.length = 0
    await user.click(signIn)

    await waitFor(() => expect(calls).toContain('oauth.sign_in'))
    expect(calls.indexOf('patch')).toBeLessThan(calls.indexOf('oauth.sign_in'))
    expect(patchMock).toHaveBeenLastCalledWith({
      params: { providerId: 'openai-oidc' },
      body: {
        endpointConfigs: {
          'openai-chat-completions': { adapterFamily: 'openai-compatible', baseUrl: 'https://gateway.example.com' }
        },
        providerSettings: {
          oidc: { issuer: 'https://auth.example.com/realms/lab', clientId: 'cherry-studio', scope: '' }
        }
      }
    })
  })

  // Another window can change the saved connection while this one still shows the previous one.
  it('signs in to the connection it shows even when nothing was typed since the last save', async () => {
    mockProvider(false)
    const shown = { 'openai-chat-completions': { baseUrl: 'https://shown.example.com' } }
    const oidc = { issuer: 'https://auth.example.com', clientId: 'cherry-studio', scope: '' }
    provider = { ...provider, endpointConfigs: shown, settings: { oidc } }
    const user = userEvent.setup()
    render(<OpenAiOidcSettings providerId="openai-oidc" />)

    await user.click(await screen.findByRole('button', { name: 'settings.provider.oidc.sign_in_button' }))

    await waitFor(() => expect(calls).toContain('oauth.sign_in'))
    expect(calls.indexOf('patch')).toBeGreaterThan(-1)
    expect(calls.indexOf('patch')).toBeLessThan(calls.indexOf('oauth.sign_in'))
    expect(patchMock).toHaveBeenLastCalledWith({
      params: { providerId: 'openai-oidc' },
      body: { endpointConfigs: shown, providerSettings: { oidc } }
    })
  })

  it('does not start sign-in when the connection cannot be saved', async () => {
    mockProvider(false)
    patchMock.mockRejectedValue(new Error('disk full'))
    const user = userEvent.setup()
    render(<OpenAiOidcSettings providerId="openai-oidc" />)

    await user.type(await screen.findByLabelText('settings.provider.api_host'), 'https://gateway.example.com')
    await user.type(screen.getByLabelText('settings.provider.oidc.issuer'), 'https://auth.example.com')
    await user.type(screen.getByLabelText('settings.provider.oidc.client_id'), 'cherry-studio')
    await user.click(await screen.findByRole('button', { name: 'settings.provider.oidc.sign_in_button' }))

    await waitFor(() => expect(patchMock.mock.calls.length).toBeGreaterThan(1))
    expect(calls).not.toContain('oauth.sign_in')
    expect(toast.error).toHaveBeenCalledWith('settings.provider.save_failed')
    expect(toast.error).not.toHaveBeenCalledWith('settings.provider.oidc.sign_in_failed')
  })

  it('shows a later change to the saved connection instead of the text typed before it was saved', async () => {
    mockProvider(false)
    const user = userEvent.setup()
    const { rerender } = render(<OpenAiOidcSettings providerId="openai-oidc" />)
    const host = await screen.findByLabelText('settings.provider.api_host')
    await user.type(host, 'https://old.example.com')
    await user.tab()
    await waitFor(() => expect(patchMock).toHaveBeenCalled())

    provider = { ...provider, endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://new.example.com' } } }
    rerender(<OpenAiOidcSettings providerId="openai-oidc" />)

    expect(host).toHaveValue('https://new.example.com')
  })

  it('keeps text typed while an earlier edit is still being saved', async () => {
    mockProvider(false)
    let finishSave: () => void = () => {}
    const save = patchMock.getMockImplementation()!
    patchMock.mockImplementationOnce(async (args) => {
      await new Promise<void>((resolve) => (finishSave = resolve))
      return save(args)
    })
    const user = userEvent.setup()
    render(<OpenAiOidcSettings providerId="openai-oidc" />)
    await user.type(await screen.findByLabelText('settings.provider.api_host'), 'https://g.example')
    await user.type(screen.getByLabelText('settings.provider.oidc.issuer'), 'https://a')
    finishSave()

    await waitFor(() => expect(calls).toContain('patch'))
    await user.type(screen.getByLabelText('settings.provider.oidc.issuer'), '.example')
    expect(screen.getByLabelText('settings.provider.oidc.issuer')).toHaveValue('https://a.example')
    expect(screen.getByLabelText('settings.provider.api_host')).toHaveValue('https://g.example')
  })

  it('locks the connection while the browser sign-in is pending and unlocks it after a failure', async () => {
    mockProvider(false)
    let failSignIn: (error: unknown) => void = () => {}
    const answer = requestMock.getMockImplementation()!
    requestMock.mockImplementation((channel: string) =>
      channel === 'oauth.sign_in' ? new Promise((_resolve, reject) => (failSignIn = reject)) : answer(channel)
    )
    const user = userEvent.setup()
    render(<OpenAiOidcSettings providerId="openai-oidc" />)
    await screen.findByRole('button', { name: 'settings.provider.oidc.sign_in_button' })
    await user.type(screen.getByLabelText('settings.provider.api_host'), 'https://gateway.example.com')
    await user.type(screen.getByLabelText('settings.provider.oidc.issuer'), 'https://auth.example.com')
    await user.type(screen.getByLabelText('settings.provider.oidc.client_id'), 'cherry-studio')
    await user.click(screen.getByRole('button', { name: 'settings.provider.oidc.sign_in_button' }))

    await waitFor(() => expect(requestMock).toHaveBeenCalledWith('oauth.sign_in', expect.anything()))
    await waitFor(() => {
      for (const field of screen.getAllByRole('textbox')) expect(field).toBeDisabled()
    })

    failSignIn(new IpcError(oauthErrorCodes.SIGN_IN_CANCELLED))
    await waitFor(() => expect(screen.getByLabelText('settings.provider.api_host')).toBeEnabled())
  })

  it.each([
    [new IpcError(oauthErrorCodes.OIDC_ISSUER_INSECURE), 'settings.provider.oidc.issuer_insecure'],
    [new IpcError(oauthErrorCodes.OIDC_DISCOVERY_FAILED), 'settings.provider.oidc.discovery_failed'],
    [new IpcError(oauthErrorCodes.SIGN_IN_DENIED), 'settings.provider.oauth.sign_in_denied'],
    [
      new IpcError(oauthErrorCodes.CALLBACK_PORT_IN_USE, 'taken', { port: 29874 }),
      'settings.provider.oauth.callback_port_in_use:29874'
    ],
    [new Error('invalid_client'), 'settings.provider.oidc.sign_in_failed']
  ])('explains why sign-in failed: %s', async (failure, message) => {
    mockProvider(false)
    const answer = requestMock.getMockImplementation()!
    requestMock.mockImplementation((channel: string) =>
      channel === 'oauth.sign_in' ? Promise.reject(failure) : answer(channel)
    )
    const user = userEvent.setup()
    render(<OpenAiOidcSettings providerId="openai-oidc" />)
    await screen.findByRole('button', { name: 'settings.provider.oidc.sign_in_button' })
    await user.type(screen.getByLabelText('settings.provider.api_host'), 'https://g.example')
    await user.type(screen.getByLabelText('settings.provider.oidc.issuer'), 'https://a.example')
    await user.type(screen.getByLabelText('settings.provider.oidc.client_id'), 'c')
    await user.click(screen.getByRole('button', { name: 'settings.provider.oidc.sign_in_button' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message))
  })

  it('locks the connection while signed in, so tokens cannot be sent to another server', async () => {
    mockProvider(true)
    render(<OpenAiOidcSettings providerId="openai-oidc" />)

    await screen.findByText('settings.provider.oidc.logged_in')
    for (const field of screen.getAllByRole('textbox')) expect(field).toBeDisabled()
  })
})

import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'

import ProviderSettingsPage from '../ProviderSettingsPage'

const navigateMock = vi.fn()
const useProvidersMock = vi.fn()
const useModelsMock = vi.fn()
let searchMock: Record<string, string | undefined> = {}

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: (...args: unknown[]) => useProvidersMock(...args)
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: (...args: unknown[]) => useModelsMock(...args)
}))

vi.mock('@tanstack/react-router', () => ({
  useSearch: () => searchMock,
  useNavigate: () => navigateMock
}))

vi.mock('../hooks/useProviderDeepLinkImport', () => ({
  useProviderDeepLinkImport: vi.fn()
}))

vi.mock('../ProviderList', () => ({
  ProviderList: ({ selectedProviderId, onSelectProvider, onCustomProviderCreated }: any) => (
    <div>
      <div data-testid="selected-provider-id">{selectedProviderId ?? ''}</div>
      <button type="button" onClick={() => onSelectProvider('openai')}>
        select-openai
      </button>
      <button type="button" onClick={() => onSelectProvider('anthropic')}>
        select-anthropic
      </button>
      <button type="button" onClick={() => onSelectProvider('custom-with-key')}>
        select-custom-with-key
      </button>
      <button
        type="button"
        onClick={() => {
          onSelectProvider('custom-with-key')
          onCustomProviderCreated('custom-with-key', true)
        }}>
        create-custom-with-key
      </button>
      <button
        type="button"
        onClick={() => {
          onSelectProvider('custom-without-key')
          onCustomProviderCreated('custom-without-key', false)
        }}>
        create-custom-without-key
      </button>
    </div>
  )
}))

vi.mock('../ProviderSetting', () => ({
  default: ({ providerId, initialApiSetupStep }: any) => (
    <div>
      <span>{`provider-setting-${providerId}`}</span>
      {initialApiSetupStep ? <span>{`api-setup-${initialApiSetupStep}`}</span> : null}
    </div>
  )
}))

describe('ProviderSettingsPage', () => {
  const providers = [
    { id: 'openai', name: 'OpenAI', isEnabled: true },
    { id: 'anthropic', name: 'Anthropic', isEnabled: true }
  ]

  beforeEach(() => {
    vi.clearAllMocks()
    MockUseCacheUtils.resetMocks()
    searchMock = {}
    useModelsMock.mockReturnValue({ models: [], isLoading: false })
    useProvidersMock.mockReturnValue({
      providers,
      hasLoaded: true,
      isLoading: false,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(undefined)
    })
  })

  it('opens the installed local models from a deep link and drops the provider after the last removal', async () => {
    const id = 'qwen3.5-4b-q4_k_m'
    searchMock = { id: 'local-llm' }
    useProvidersMock.mockReturnValue({ providers: [...providers, { id: 'local-llm', isEnabled: true }] })
    useModelsMock.mockReturnValue({ models: [], isLoading: true })
    const view = render(<ProviderSettingsPage />)
    expect(navigateMock).not.toHaveBeenCalled()

    useModelsMock.mockReturnValue({ models: [{ id: `local-llm/${id}`, apiModelId: id, name: 'Qwen3.5 4B' }] })
    view.rerender(<ProviderSettingsPage />)
    expect(useModelsMock).toHaveBeenCalledWith({ providerId: 'local-llm' })
    expect(await screen.findByText('provider-setting-local-llm')).toBeInTheDocument()

    searchMock = {}
    useModelsMock.mockReturnValue({ models: [] })
    view.rerender(<ProviderSettingsPage />)
    expect(await screen.findByText('provider-setting-openai')).toBeInTheDocument()
    expect(screen.queryByText('provider-setting-local-llm')).not.toBeInTheDocument()
  })

  it('shows loading state without mounting the provider list', () => {
    useProvidersMock.mockReturnValue({
      providers: [],
      hasLoaded: false,
      isLoading: true,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(undefined)
    })

    render(<ProviderSettingsPage />)

    expect(screen.getByText(i18n.t('common.loading'))).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'select-openai' })).not.toBeInTheDocument()
  })

  it('shows a provider read failure and lets the user retry', async () => {
    const user = userEvent.setup()
    const refetch = vi.fn().mockResolvedValue(undefined)
    useProvidersMock.mockReturnValue({
      providers: [],
      hasLoaded: false,
      isLoading: false,
      error: new Error('Provider registry unavailable'),
      refetch
    })

    render(<ProviderSettingsPage />)

    expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('common.load_failed'))
    expect(screen.getByRole('alert')).not.toHaveTextContent('Provider registry unavailable')
    expect(screen.getByRole('button', { name: i18n.t('common.detail') })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'select-openai' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
    expect(refetch).toHaveBeenCalledOnce()
  })

  it('keeps stale provider data visible when background revalidation fails', async () => {
    useProvidersMock.mockReturnValue({
      providers,
      hasLoaded: true,
      isLoading: false,
      error: new Error('Provider registry unavailable'),
      refetch: vi.fn().mockResolvedValue(undefined)
    })

    render(<ProviderSettingsPage />)

    expect(await screen.findByText('provider-setting-openai')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('preserves the remembered provider while an initial read fails', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.provider.last_selected_provider_id', 'anthropic')
    useProvidersMock.mockReturnValue({
      providers: [],
      hasLoaded: false,
      isLoading: false,
      error: new Error('Provider registry unavailable'),
      refetch: vi.fn().mockResolvedValue(undefined)
    })

    const { rerender } = render(<ProviderSettingsPage />)

    useProvidersMock.mockReturnValue({
      providers,
      hasLoaded: true,
      isLoading: false,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(undefined)
    })
    rerender(<ProviderSettingsPage />)

    expect(await screen.findByText('provider-setting-anthropic')).toBeInTheDocument()
  })

  it('restores the last selected provider after leaving and returning to the page', async () => {
    const first = render(<ProviderSettingsPage />)

    fireEvent.click(screen.getByRole('button', { name: 'select-anthropic' }))
    await screen.findByText('provider-setting-anthropic')

    first.unmount()
    render(<ProviderSettingsPage />)

    expect(screen.getByText('provider-setting-anthropic')).toBeInTheDocument()
    expect(screen.getByTestId('selected-provider-id')).toHaveTextContent('anthropic')
  })

  it('lets an explicit search id override the remembered provider', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.provider.last_selected_provider_id', 'openai')
    searchMock = { id: 'anthropic' }

    render(<ProviderSettingsPage />)

    await waitFor(() => {
      expect(screen.getByText('provider-setting-anthropic')).toBeInTheDocument()
    })
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/settings/provider',
      search: {},
      replace: true
    })
  })

  it('holds a first-visit deep link until providers load instead of consuming it blind', () => {
    searchMock = { id: 'anthropic' }
    useProvidersMock.mockReturnValue({
      providers: [],
      hasLoaded: false,
      isLoading: true,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(undefined)
    })
    const view = render(<ProviderSettingsPage />)

    // No providers yet: the param must survive (no strip navigation) and the
    // fallback must not claim the first slot
    expect(navigateMock).not.toHaveBeenCalled()
    expect(screen.getByText(i18n.t('common.loading'))).toBeInTheDocument()

    useProvidersMock.mockReturnValue({
      providers,
      hasLoaded: true,
      isLoading: false,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(undefined)
    })
    view.rerender(<ProviderSettingsPage />)

    expect(screen.getByText('provider-setting-anthropic')).toBeInTheDocument()
    expect(screen.getByTestId('selected-provider-id')).toHaveTextContent('anthropic')
    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/provider', search: {}, replace: true })
  })

  it('falls back when the remembered provider is no longer returned', async () => {
    MockUseCacheUtils.setPersistCacheValue('settings.provider.last_selected_provider_id', 'openai')
    useProvidersMock.mockReturnValue({
      providers: [
        { id: 'zhipu', name: 'ZhiPu', isEnabled: true },
        { id: 'custom-provider', name: 'Custom Provider', isEnabled: true }
      ],
      hasLoaded: true,
      isLoading: false,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(undefined)
    })

    render(<ProviderSettingsPage />)

    expect(await screen.findByText('provider-setting-zhipu')).toBeInTheDocument()
    expect(screen.queryByText('provider-setting-openai')).not.toBeInTheDocument()
  })

  it.each([
    { button: 'create-custom-with-key', providerId: 'custom-with-key', expectedStep: 'models' },
    { button: 'create-custom-without-key', providerId: 'custom-without-key', expectedStep: 'api-key' }
  ])('opens $expectedStep setup after creating $providerId', async ({ button, providerId, expectedStep }) => {
    const user = userEvent.setup()
    useProvidersMock.mockReturnValue({
      providers: [...providers, { id: providerId, name: providerId, isEnabled: false }]
    })

    render(<ProviderSettingsPage />)
    await user.click(screen.getByRole('button', { name: button }))

    expect(await screen.findByText(`provider-setting-${providerId}`)).toBeInTheDocument()
    expect(screen.getByText(`api-setup-${expectedStep}`)).toBeInTheDocument()
  })

  it('does not reopen a stale setup request after selecting another provider', async () => {
    const user = userEvent.setup()
    useProvidersMock.mockReturnValue({
      providers: [...providers, { id: 'custom-with-key', name: 'Custom', isEnabled: false }]
    })

    render(<ProviderSettingsPage />)
    await user.click(screen.getByRole('button', { name: 'create-custom-with-key' }))
    expect(screen.getByText('api-setup-models')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'select-openai' }))
    await user.click(screen.getByRole('button', { name: 'select-custom-with-key' }))

    expect(screen.queryByText('api-setup-models')).not.toBeInTheDocument()
  })
})

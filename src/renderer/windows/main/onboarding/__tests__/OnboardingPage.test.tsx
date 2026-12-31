import '@testing-library/jest-dom/vitest'
import {
  mockUseMultiplePreferences,
  mockUsePreference,
  MockUsePreferenceUtils
} from '@test-mocks/renderer/usePreference'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CHERRY_CLOUD_PROVIDER_ID,
  CHERRYAI_DEFAULT_UNIQUE_MODEL_ID,
  CHERRYAI_PROVIDER_ID
} from '@shared/data/presets/cherryai'
import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

const addApiKeyMock = vi.fn()
const updateProviderMock = vi.fn()
const oauthWithCherryInMock = vi.fn()
const syncProviderModelsMock = vi.fn()
const toastSuccessMock = vi.fn()
const toastErrorMock = vi.fn()
const modelSettingsPropsMock = vi.fn()
const cloudMocks = vi.hoisted(() => ({
  appEdition: 'global' as 'cn' | 'global',
  ipcRequest: vi.fn(),
  statusListener: undefined as
    | ((status: {
        phase: 'signed-out' | 'authorizing' | 'signed-in'
        accountId: string | null
        displayName: string | null
      }) => void)
    | undefined
}))
const dataApiMocks = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn()
}))
const i18nMock = vi.hoisted(() => ({
  changeLanguage: vi.fn(),
  language: 'en-US',
  resolvedLanguage: 'en-US'
}))
const cherryInProviderRefetchMock = vi.hoisted(() => vi.fn())
const cherryInProviderMockState = vi.hoisted(() => ({
  isLoading: false,
  provider: undefined as unknown,
  error: undefined as unknown
}))
const enabledProvidersMock: Array<{ id: string; isEnabled: boolean }> = []
const enabledModelsMock: Array<{ id: string; providerId: string; isEnabled: boolean; capabilities: string[] }> = []
const selectedModelsMock: {
  defaultModel?: { id: string; providerId: string; capabilities: string[] }
  quickModel?: { id: string; providerId: string; capabilities: string[] }
  translateModel?: { id: string; providerId: string; capabilities: string[] }
} = {}
const defaultUsePreferenceImplementation = mockUsePreference.getMockImplementation()
const defaultUseMultiplePreferencesImplementation = mockUseMultiplePreferences.getMockImplementation()

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@data/DataApiService', () => ({
  dataApiService: dataApiMocks
}))

vi.mock('@renderer/i18n/resolver', () => ({
  default: i18nMock
}))

vi.mock('@renderer/hooks/useAppEdition', () => ({
  useAppEdition: () => cloudMocks.appEdition
}))

vi.mock('@renderer/ipc', () => {
  let revision = 0
  function receipt(status: {
    phase: 'signed-out' | 'authorizing' | 'signed-in'
    accountId: string | null
    displayName: string | null
  }) {
    return {
      status: { ...status, scopeId: status.accountId ?? status.phase, revision: ++revision },
      reason: 'initial',
      account: { freshness: 'unknown', error: null },
      models: { freshness: 'unknown', error: null },
      plans: { freshness: 'unknown', error: null }
    }
  }
  return {
    ipcApi: {
      request: async (route: string, ...args: unknown[]) => {
        if (route === 'cherry_cloud.account.get') return receipt(await cloudMocks.ipcRequest('cherry_cloud.status.get'))
        const result = await cloudMocks.ipcRequest(route, ...args)
        if (route === 'cherry_cloud.login.start' && result?.phase === 'authorizing') {
          cloudMocks.statusListener?.(result)
          return new Promise(() => undefined)
        }
        return result
      }
    },
    useIpcOn: vi.fn((event: string, listener: (value: unknown) => void) => {
      if (event === 'cherry_cloud.account_changed') cloudMocks.statusListener = (status) => listener(receipt(status))
    })
  }
})

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({
    provider: cherryInProviderMockState.provider,
    isLoading: cherryInProviderMockState.isLoading,
    error: cherryInProviderMockState.error,
    refetch: cherryInProviderRefetchMock,
    addApiKey: addApiKeyMock,
    updateProvider: updateProviderMock
  }),
  useProviders: () => ({ providers: enabledProvidersMock, isLoading: false })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useDefaultModel: () => selectedModelsMock,
  useModels: () => ({ models: enabledModelsMock, isLoading: false })
}))

vi.mock('@renderer/services/oauth', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  oauthWithCherryIn: (...args: unknown[]) => oauthWithCherryInMock(...args)
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args)
  }
}))

vi.mock('@renderer/components/WindowControls', () => ({
  WindowControls: () => <div data-testid="window-controls" />
}))

vi.mock('@renderer/pages/settings/ProviderSettings', () => ({
  ProviderSettingsPage: () => <div data-testid="provider-settings" />,
  useProviderModelSync: () => ({
    syncProviderModels: syncProviderModelsMock,
    isSyncingModels: false
  })
}))

vi.mock('@renderer/pages/settings/ModelSettings/ModelSettings', () => ({
  default: (props: {
    autoFillEmptyModels?: boolean
    modelFilter?: (model: { providerId: string; capabilities: string[] }) => boolean
    onDefaultModelSelected?: (model: { id: string; providerId: string }) => void | Promise<void>
    showPaintingModel?: boolean
  }) => {
    modelSettingsPropsMock(props)
    return <div data-testid="model-settings" />
  }
}))

import OnboardingPage from '../OnboardingPage'

async function openProviderSetup() {
  fireEvent.click(screen.getByRole('button', { name: /onboarding\.welcome\.other_provider/ }))
  await screen.findByTestId('provider-settings')
}

async function openModelSelection() {
  await openProviderSetup()
  fireEvent.click(screen.getByRole('button', { name: 'onboarding.provider_setup.next' }))
  await screen.findByTestId('model-settings')
}

describe('OnboardingPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    cherryInProviderMockState.isLoading = false
    cherryInProviderMockState.provider = undefined
    cherryInProviderMockState.error = undefined
    cherryInProviderRefetchMock.mockReset()
    cloudMocks.appEdition = 'global'
    cloudMocks.statusListener = undefined
    cloudMocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'analytics.experiments.decide') return 'outside'
      if (route === 'system.shell.open_external_website') return
      if (route === 'cherry_cloud.status.get') return { phase: 'signed-out', accountId: null, displayName: null }
      if (route === 'cherry_cloud.login.start') return { phase: 'authorizing', accountId: null, displayName: null }
      if (route === 'cherry_cloud.login.cancel') return { phase: 'signed-out', accountId: null, displayName: null }
      if (route === 'cherry_cloud.models.sync') {
        return {
          entitledModelIds: [],
          freeModelIds: [],
          availableModelIds: { agent: [], general: [] },
          quotaExhaustedModelIds: []
        }
      }
      throw new Error(`Unexpected IPC route: ${route}`)
    })
    if (defaultUsePreferenceImplementation) {
      mockUsePreference.mockImplementation(defaultUsePreferenceImplementation)
    }
    if (defaultUseMultiplePreferencesImplementation) {
      mockUseMultiplePreferences.mockImplementation(defaultUseMultiplePreferencesImplementation)
    }
    MockUsePreferenceUtils.resetMocks()
    i18nMock.changeLanguage.mockResolvedValue(undefined)
    oauthWithCherryInMock.mockResolvedValue('sk-test')
    addApiKeyMock.mockResolvedValue(undefined)
    updateProviderMock.mockResolvedValue(undefined)
    syncProviderModelsMock.mockResolvedValue([{ id: 'cherryin::gpt-4o-mini', providerId: 'cherryin', isEnabled: true }])
    dataApiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/assistants') return { items: [], total: 0 }
      if (path === '/agents') return { items: [], total: 0 }
      throw new Error(`Unexpected path: ${path}`)
    })
    dataApiMocks.patch.mockResolvedValue(undefined)
    enabledProvidersMock.splice(0, enabledProvidersMock.length, { id: 'openai', isEnabled: true })
    enabledModelsMock.splice(0, enabledModelsMock.length, {
      id: 'openai::gpt-4o-mini',
      providerId: 'openai',
      isEnabled: true,
      capabilities: []
    })
    selectedModelsMock.defaultModel = { id: 'default-model', providerId: 'openai', capabilities: [] }
    selectedModelsMock.quickModel = { id: 'quick-model', providerId: 'openai', capabilities: [] }
    selectedModelsMock.translateModel = { id: 'translate-model', providerId: 'openai', capabilities: [] }
    MockUsePreferenceUtils.setPreferenceValue('app.onboarding.provider_setup.status', 'pending')
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.data_collection.enabled', true)
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', LATEST_PRIVACY_POLICY_VERSION)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows provider setup when choosing another provider', async () => {
    render(<OnboardingPage />)

    await openProviderSetup()

    expect(screen.getByTestId('provider-settings')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'onboarding.provider_setup.title' })).toBeInTheDocument()
  })

  it('keeps CherryIN login disabled until the saved provider endpoint loads (#29888)', async () => {
    cherryInProviderMockState.isLoading = true
    const { rerender } = render(<OnboardingPage />)
    expect(await screen.findByRole('button', { name: 'onboarding.welcome.login_cherryin' })).toBeDisabled()

    cherryInProviderMockState.isLoading = false
    cherryInProviderMockState.provider = {
      id: 'cherryin',
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://open.cherryin.ai/v1' } }
    }
    rerender(<OnboardingPage />)

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' }))
    expect(oauthWithCherryInMock).toHaveBeenCalledWith(expect.any(Function), {
      oauthServer: 'https://open.cherryin.ai',
      apiHost: 'https://open.cherryin.ai'
    })
  })

  it('keeps CherryIN login disabled and offers a retry when the initial provider read fails (#29888)', async () => {
    // A failed initial GET (e.g. timeout) leaves isLoading false with no
    // provider data; treating that as a successful empty configuration would
    // silently authorize against the .net default for a user saved on .ai.
    cherryInProviderMockState.error = new Error('provider read timed out')
    render(<OnboardingPage />)

    const loginButton = await screen.findByRole('button', { name: 'onboarding.welcome.login_cherryin' })
    expect(loginButton).toBeDisabled()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'common.retry' }))
    expect(cherryInProviderRefetchMock).toHaveBeenCalledTimes(1)
    expect(oauthWithCherryInMock).not.toHaveBeenCalled()
  })

  it('uses the CherryIN default host after a successful empty provider read (#29888)', async () => {
    cherryInProviderMockState.provider = { id: 'cherryin', endpointConfigs: {} }
    render(<OnboardingPage />)

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' }))

    expect(oauthWithCherryInMock).toHaveBeenCalledWith(expect.any(Function), {
      oauthServer: 'https://open.cherryin.net',
      apiHost: 'https://open.cherryin.net'
    })
  })

  it('moves from provider setup to model selection and completes the flow', async () => {
    render(<OnboardingPage />)

    await openModelSelection()

    expect(screen.getByRole('heading', { name: 'onboarding.select_model.title' })).toBeInTheDocument()
    expect(screen.getByTestId('model-settings')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /onboarding\.select_model\.start/ }))

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('completed')
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe(LATEST_PRIVACY_POLICY_VERSION)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(true)
  })

  it('waits for official resources to use the selected model before completing', async () => {
    let resolveAgentUpdate: (() => void) | undefined
    dataApiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/assistants') return { items: [], total: 0 }
      if (path === '/agents') {
        return {
          items: [{ id: 'support-agent', model: null, configuration: { builtin_role: 'support' } }],
          total: 1
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    dataApiMocks.patch.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveAgentUpdate = resolve
        })
    )
    render(<OnboardingPage />)

    await openModelSelection()
    fireEvent.click(screen.getByRole('button', { name: /onboarding\.select_model\.start/ }))

    await waitFor(() => expect(dataApiMocks.patch).toHaveBeenCalledTimes(1))
    expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('pending')

    resolveAgentUpdate?.()

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('completed')
    )
  })

  it('configures official resources beyond the first page before completing', async () => {
    let resolveSupportUpdate: (() => void) | undefined
    dataApiMocks.get.mockImplementation(async (path: string, options?: { query?: { page?: number } }) => {
      if (path === '/assistants') return { items: [], total: 0 }
      if (path === '/agents' && options?.query?.page === 1) {
        return {
          items: Array.from({ length: 500 }, (_, index) => ({
            id: `ordinary-agent-${index}`,
            model: null,
            configuration: {}
          })),
          total: 501
        }
      }
      if (path === '/agents' && options?.query?.page === 2) {
        return {
          items: [{ id: 'support-agent', model: null, configuration: { builtin_role: 'support' } }],
          total: 501
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    dataApiMocks.patch.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSupportUpdate = resolve
        })
    )
    render(<OnboardingPage />)

    await openModelSelection()
    fireEvent.click(screen.getByRole('button', { name: /onboarding\.select_model\.start/ }))

    await waitFor(() =>
      expect(dataApiMocks.patch).toHaveBeenCalledWith('/agents/support-agent', {
        body: { model: 'default-model' }
      })
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('pending')

    resolveSupportUpdate?.()

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('completed')
    )
  })

  it('keeps onboarding pending when an official resource update fails and retries it', async () => {
    dataApiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/assistants') return { items: [], total: 0 }
      if (path === '/agents') {
        return {
          items: [{ id: 'assistant-agent', model: null, configuration: { builtin_role: 'assistant' } }],
          total: 1
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    dataApiMocks.patch.mockRejectedValueOnce(new Error('write failed')).mockResolvedValueOnce(undefined)
    render(<OnboardingPage />)

    await openModelSelection()
    const startButton = screen.getByRole('button', { name: /onboarding\.select_model\.start/ })
    fireEvent.click(startButton)

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('onboarding.toast.complete_failed'))
    expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('pending')
    expect(startButton).toBeEnabled()

    fireEvent.click(startButton)

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('completed')
    )
    expect(dataApiMocks.patch).toHaveBeenCalledTimes(2)
  })

  it('does not allow CherryAI to satisfy the provider setup requirements', async () => {
    enabledProvidersMock.splice(0, enabledProvidersMock.length, { id: 'cherryai', isEnabled: true })
    enabledModelsMock.splice(0, enabledModelsMock.length, {
      id: 'cherryai::qwen',
      providerId: 'cherryai',
      isEnabled: true,
      capabilities: []
    })
    render(<OnboardingPage />)

    await openProviderSetup()

    const nextButton = screen.getByRole('button', { name: 'onboarding.provider_setup.next' })
    expect(nextButton).toHaveAttribute('aria-disabled', 'true')
    nextButton.focus()
    expect(nextButton).toHaveFocus()
    fireEvent.click(nextButton)
    expect(screen.getByRole('heading', { name: 'onboarding.provider_setup.title' })).toBeInTheDocument()
    expect(nextButton.parentElement).toHaveAttribute('data-title', 'onboarding.provider_setup.missing_provider')
  })

  it('explains when an enabled provider has no enabled model', async () => {
    enabledModelsMock.splice(0)
    render(<OnboardingPage />)

    await openProviderSetup()

    const nextButton = screen.getByRole('button', { name: 'onboarding.provider_setup.next' })
    expect(nextButton).toHaveAttribute('aria-disabled', 'true')
    expect(nextButton.parentElement).toHaveAttribute('data-title', 'onboarding.provider_setup.missing_model')
  })

  it('does not allow the seeded local embedding model to satisfy provider setup', async () => {
    enabledProvidersMock.splice(0, enabledProvidersMock.length, { id: 'local-embedding', isEnabled: true })
    enabledModelsMock.splice(0, enabledModelsMock.length, {
      id: 'local-embedding::qwen3-embedding-0.6b',
      providerId: 'local-embedding',
      isEnabled: true,
      capabilities: ['embedding']
    })
    render(<OnboardingPage />)

    await openProviderSetup()

    const nextButton = screen.getByRole('button', { name: 'onboarding.provider_setup.next' })
    expect(nextButton).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(nextButton)
    expect(screen.getByRole('heading', { name: 'onboarding.provider_setup.title' })).toBeInTheDocument()
    expect(nextButton.parentElement).toHaveAttribute('data-title', 'onboarding.provider_setup.missing_model')
  })

  it('keeps the start action disabled until all three models are selected', async () => {
    selectedModelsMock.translateModel = undefined
    render(<OnboardingPage />)

    await openModelSelection()

    expect(screen.getByRole('button', { name: /onboarding\.select_model\.start/ })).toBeDisabled()
  })

  it('does not complete with a persisted model whose provider is unavailable', async () => {
    selectedModelsMock.translateModel = { id: 'legacy::model', providerId: 'legacy', capabilities: [] }
    render(<OnboardingPage />)

    await openModelSelection()

    expect(screen.getByRole('button', { name: /onboarding\.select_model\.start/ })).toBeDisabled()
  })

  it('excludes CherryAI models, hides painting, and rejects built-in selections', async () => {
    selectedModelsMock.defaultModel = { id: 'cherryai::qwen', providerId: CHERRYAI_PROVIDER_ID, capabilities: [] }
    selectedModelsMock.quickModel = { id: 'cherryai::qwen', providerId: CHERRYAI_PROVIDER_ID, capabilities: [] }
    selectedModelsMock.translateModel = { id: 'cherryai::qwen', providerId: CHERRYAI_PROVIDER_ID, capabilities: [] }
    render(<OnboardingPage />)

    await openModelSelection()

    const modelSettingsProps = modelSettingsPropsMock.mock.lastCall?.[0]

    expect(modelSettingsProps?.modelFilter?.({ providerId: CHERRYAI_PROVIDER_ID, capabilities: [] })).toBe(false)
    expect(modelSettingsProps?.modelFilter?.({ providerId: CHERRY_CLOUD_PROVIDER_ID, capabilities: [] })).toBe(false)
    expect(modelSettingsProps?.modelFilter?.({ providerId: 'openai', capabilities: [] })).toBe(true)
    expect(screen.getByRole('button', { name: /onboarding\.select_model\.start/ })).toBeDisabled()
  })

  it.each([
    ['an unconfigured seeded agent', null],
    ['a legacy CherryAI-seeded agent', CHERRYAI_DEFAULT_UNIQUE_MODEL_ID]
  ])('configures %s after the user selects a default model', async (_description, seededAgentModel) => {
    dataApiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/assistants') {
        return {
          items: [{ id: 'assistant-1', modelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID }],
          total: 1
        }
      }
      if (path === '/agents') {
        return {
          items: [
            { id: 'assistant-agent', model: seededAgentModel, configuration: { builtin_role: 'assistant' } },
            { id: 'support-agent', model: seededAgentModel, configuration: { builtin_role: 'support' } }
          ],
          total: 2
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    dataApiMocks.patch.mockResolvedValue(undefined)
    render(<OnboardingPage />)

    await openModelSelection()

    const onDefaultModelSelected = modelSettingsPropsMock.mock.lastCall?.[0]?.onDefaultModelSelected
    await act(async () => {
      await onDefaultModelSelected?.({ id: 'openai::gpt-4o', providerId: 'openai' })
    })

    expect(dataApiMocks.patch).toHaveBeenCalledWith('/assistants/assistant-1', {
      body: { modelId: 'openai::gpt-4o' }
    })
    expect(dataApiMocks.patch).toHaveBeenCalledWith('/agents/assistant-agent', {
      body: { model: 'openai::gpt-4o' }
    })
    expect(dataApiMocks.patch).toHaveBeenCalledWith('/agents/support-agent', {
      body: { model: 'openai::gpt-4o' }
    })
  })

  it('preserves assistant and agent models unless both replacement conditions match', async () => {
    dataApiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/assistants') {
        return {
          items: [
            { id: 'assistant-1', modelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID },
            { id: 'assistant-2', modelId: CHERRYAI_DEFAULT_UNIQUE_MODEL_ID }
          ],
          total: 2
        }
      }
      if (path === '/agents') {
        return {
          items: [
            { id: 'ordinary-agent', model: null, configuration: {} },
            { id: 'assistant-agent', model: 'anthropic::custom', configuration: { builtin_role: 'assistant' } },
            { id: 'support-agent', model: 'openai::custom', configuration: { builtin_role: 'support' } }
          ],
          total: 3
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    render(<OnboardingPage />)

    await openModelSelection()

    const onDefaultModelSelected = modelSettingsPropsMock.mock.lastCall?.[0]?.onDefaultModelSelected
    // A missing callback must not satisfy this negative assertion vacuously.
    expect(onDefaultModelSelected).toBeTypeOf('function')
    await act(async () => {
      await onDefaultModelSelected({ id: 'openai::gpt-4o', providerId: 'openai' })
    })
    // The replacement decision reads both collections; they must have completed
    // before the no-PATCH assertion means anything.
    await waitFor(() => {
      expect(dataApiMocks.get).toHaveBeenCalledWith('/assistants', expect.anything())
      expect(dataApiMocks.get).toHaveBeenCalledWith('/agents', expect.anything())
    })

    expect(dataApiMocks.patch).not.toHaveBeenCalled()
  })

  it('records a skipped status when the user skips onboarding', async () => {
    render(<OnboardingPage />)

    const skipButton = screen.getByRole('button', { name: 'onboarding.skip' })

    fireEvent.click(skipButton)

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('skipped')
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe(LATEST_PRIVACY_POLICY_VERSION)
  })

  it('persists the privacy choice before leaving onboarding', async () => {
    let resolvePrivacyUpdate: (() => void) | undefined
    const updatePreferences = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePrivacyUpdate = resolve
          })
      )
      .mockResolvedValueOnce(undefined)
    mockUseMultiplePreferences.mockReturnValueOnce([
      {
        providerSetupStatus: 'pending',
        dataCollectionEnabled: true,
        policyVersion: ''
      },
      updatePreferences
    ])
    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('button', { name: 'onboarding.skip' }))

    expect(updatePreferences).toHaveBeenCalledExactlyOnceWith({
      policyVersion: LATEST_PRIVACY_POLICY_VERSION
    })

    resolvePrivacyUpdate?.()

    await waitFor(() =>
      expect(updatePreferences).toHaveBeenNthCalledWith(2, {
        providerSetupStatus: 'skipped'
      })
    )
  })

  it('does not rewrite an already-current privacy agreement before leaving onboarding', async () => {
    const updatePreferences = vi.fn((updates: Record<string, unknown>) => {
      if (updates.policyVersion !== undefined) {
        return Promise.reject(new Error('privacy write unavailable'))
      }
      return Promise.resolve()
    })
    mockUseMultiplePreferences.mockReturnValueOnce([
      {
        providerSetupStatus: 'pending',
        dataCollectionEnabled: true,
        policyVersion: LATEST_PRIVACY_POLICY_VERSION
      },
      updatePreferences
    ])
    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('button', { name: 'onboarding.skip' }))

    await waitFor(() => expect(updatePreferences).toHaveBeenCalledWith({ providerSetupStatus: 'skipped' }))
    expect(updatePreferences).toHaveBeenCalledTimes(1)
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('opens provider setup without privacy acceptance and disables data collection', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', '')
    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('checkbox', { name: 'onboarding.privacy.accept_policy' }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
    )
    await openProviderSetup()

    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe('')
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
  })

  it('starts CherryIN login without privacy acceptance and disables data collection', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', '')
    oauthWithCherryInMock.mockImplementation(async (setKey: (keys: string) => Promise<void>) => {
      await setKey('sk-one')
      return 'sk-one'
    })
    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('checkbox', { name: 'onboarding.privacy.accept_policy' }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
    )
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' }))

    await waitFor(() => expect(oauthWithCherryInMock).toHaveBeenCalledTimes(1))
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe('')
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
  })

  function previewLogin(
    route: 'cherryai' | 'cherryin',
    confirmed: string | Promise<string> = route,
    ready?: Promise<void>,
    collectionEnabled = true
  ) {
    cloudMocks.appEdition = 'cn'
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.data_collection.enabled', collectionEnabled)
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', '')
    const fallback = cloudMocks.ipcRequest.getMockImplementation()!
    cloudMocks.ipcRequest.mockImplementation(async (channel: string, request?: { name: string; action?: string }) => {
      if (channel === 'analytics.experiments.decide' && request?.name === 'onboarding-login') {
        const action = request.action
        if (action === 'prepare') {
          await ready
          return 'candidate'
        }
        return action === 'decline' ? 'outside' : confirmed
      }
      if (channel === 'analytics.experiments.track') return
      return fallback(channel)
    })
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <OnboardingPage />
      </SWRConfig>
    )
  }

  const experimentEvents = () =>
    cloudMocks.ipcRequest.mock.calls
      .filter(([channel, request]) => channel === 'analytics.experiments.track' && request.name === 'onboarding-login')
      .map(([, request]) => request.event)

  it.each(['onboarding.skip', 'onboarding.welcome.other_provider'])(
    'allows %s before the preview and ignores late responses',
    async (name) => {
      const pending = Promise.withResolvers<void>()
      previewLogin('cherryai', 'cherryai', pending.promise, false)
      expect(screen.queryByRole('button', { name: /onboarding.welcome.login_/ })).toBeNull()
      expect(screen.getByRole('checkbox')).toBeEnabled()
      const button = screen.getByRole('button', { name })
      expect(button).toBeEnabled()
      fireEvent.click(button)
      await waitFor(() =>
        expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe(
          LATEST_PRIVACY_POLICY_VERSION
        )
      )
      if (name !== 'onboarding.skip') {
        await screen.findByRole('button', { name: 'onboarding.provider_setup.next' })
      }
      await act(async () => pending.resolve())
      if (name !== 'onboarding.skip') {
        fireEvent.click(screen.getAllByRole('button', { name: 'common.back' })[0])
      }
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' })).toBeEnabled()
      )
      expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
      expect(cloudMocks.ipcRequest).not.toHaveBeenCalledWith('analytics.experiments.decide', {
        name: 'onboarding-login',
        action: 'accept'
      })
      expect(experimentEvents()).toEqual([])
    }
  )

  it('allows opting out and opening CherryIN during a slow preview', async () => {
    const pending = Promise.withResolvers<void>()
    previewLogin('cherryai', 'cherryai', pending.promise)
    const user = userEvent.setup()
    await user.click(screen.getByRole('checkbox'))
    const login = screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' })
    await waitFor(() => expect(login).toBeEnabled())
    await user.click(login)
    await waitFor(() => expect(oauthWithCherryInMock).toHaveBeenCalledTimes(1))
    await act(async () => pending.resolve())
    expect(experimentEvents()).toEqual([])
  })

  it('a stale candidate cannot switch data collection back on', async () => {
    previewLogin('cherryai', 'cherryai', undefined, false)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'onboarding.provider_setup.next' }))
    await waitFor(() =>
      expect(cloudMocks.ipcRequest).toHaveBeenCalledWith('analytics.experiments.decide', {
        name: 'onboarding-login',
        action: 'decline'
      })
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
    expect(cloudMocks.ipcRequest).not.toHaveBeenCalledWith('analytics.experiments.decide', {
      name: 'onboarding-login',
      action: 'accept'
    })
    expect(experimentEvents()).toEqual([])
  })

  it('shows immediate login progress while enrollment is pending', async () => {
    const pending = Promise.withResolvers<string>()
    previewLogin('cherryai', pending.promise)
    const login = await screen.findByRole('button', { name: 'onboarding.provider_setup.next' })
    fireEvent.click(login)
    expect(login).toHaveAttribute('aria-busy', 'true')
    expect(login).toBeDisabled()
    await waitFor(() =>
      expect(cloudMocks.ipcRequest).toHaveBeenCalledWith('analytics.experiments.decide', {
        name: 'onboarding-login',
        action: 'accept'
      })
    )
    await act(async () => pending.resolve('outside'))
    expect(await screen.findByRole('button', { name: 'onboarding.welcome.login_cherryin' })).toBeEnabled()
    expect(oauthWithCherryInMock).not.toHaveBeenCalled()
  })

  it.each(['cherryin', 'cherryai'] as const)(
    'shows %s and records exposure only after the common first step',
    async (route) => {
      const user = userEvent.setup()
      previewLogin(route)
      const next = await screen.findByRole('button', { name: 'onboarding.provider_setup.next' })
      expect(screen.queryByRole('button', { name: /onboarding.welcome.login_/ })).toBeNull()
      expect(experimentEvents()).toEqual([])
      expect(cloudMocks.ipcRequest).not.toHaveBeenCalledWith('analytics.experiments.decide', {
        name: 'onboarding-login',
        action: 'accept'
      })
      await user.click(next)
      const button = await screen.findByRole('button', {
        name: route === 'cherryai' ? 'onboarding.welcome.login_cherry_cloud' : 'onboarding.welcome.login_cherryin'
      })
      await waitFor(() => expect(button).toBeEnabled())
      expect(screen.getByRole('checkbox')).toBeChecked()
      expect(screen.getByRole('button', { name: 'onboarding.welcome.other_provider' })).toBeEnabled()
      expect(screen.queryByRole('button', { name: 'onboarding.provider_setup.next' })).toBeNull()
      expect(experimentEvents()).toEqual([{ kind: 'exposure', route }])
      await user.click(button)
      await waitFor(() => expect(experimentEvents()).toContainEqual({ kind: 'click', route }))
      expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(true)
      expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe(
        LATEST_PRIVACY_POLICY_VERSION
      )
      expect(
        cloudMocks.ipcRequest.mock.calls.filter(
          ([key, request]) => key === 'analytics.experiments.decide' && request.action === 'check'
        )
      ).toHaveLength(1)
      expect(experimentEvents().slice(0, 2)).toEqual([
        { kind: 'exposure', route },
        { kind: 'click', route }
      ])
      expect(oauthWithCherryInMock).toHaveBeenCalledTimes(route === 'cherryin' ? 1 : 0)
      expect(cloudMocks.ipcRequest.mock.calls.some(([key]) => key === 'cherry_cloud.login.start')).toBe(
        route === 'cherryai'
      )
    }
  )

  it('skips without assigning or recording an unseen variant', async () => {
    const pending = Promise.withResolvers<string>()
    const user = userEvent.setup()
    previewLogin('cherryai', pending.promise)
    await screen.findByRole('button', { name: 'onboarding.provider_setup.next' })
    await user.click(screen.getByRole('button', { name: 'onboarding.skip' }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('skipped')
    )
    expect(experimentEvents()).toEqual([])
    expect(cloudMocks.ipcRequest).not.toHaveBeenCalledWith('analytics.experiments.decide', {
      name: 'onboarding-login',
      action: 'accept'
    })
  })

  it('records the first CherryIN authorization and model sync after enrollment', async () => {
    const user = userEvent.setup()
    previewLogin('cherryin')
    await user.click(await screen.findByRole('button', { name: 'onboarding.provider_setup.next' }))
    const login = await screen.findByRole('button', { name: 'onboarding.welcome.login_cherryin' })
    await waitFor(() => expect(login).toBeEnabled())
    await user.click(login)
    await waitFor(() =>
      expect(experimentEvents().map((event) => event.kind)).toEqual(['exposure', 'click', 'authorized', 'ready'])
    )
  })

  it.each([
    ['onboarding.skip', 'skip'],
    ['onboarding.welcome.other_provider', 'other_provider']
  ])('records exposure before %s without starting login', async (button, kind) => {
    const user = userEvent.setup()
    previewLogin('cherryai')
    await user.click(await screen.findByRole('button', { name: 'onboarding.provider_setup.next' }))
    await screen.findByRole('button', { name: 'onboarding.welcome.login_cherry_cloud' })
    await waitFor(() => expect(screen.getByRole('button', { name: button })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(experimentEvents()).toEqual([{ kind: 'exposure', route: 'cherryai' }, { kind }]))
    expect(cloudMocks.ipcRequest).not.toHaveBeenCalledWith('cherry_cloud.login.start')
    expect(oauthWithCherryInMock).not.toHaveBeenCalled()
  })

  it('opens the policy and lets a candidate continue without enrollment or events', async () => {
    const user = userEvent.setup()
    previewLogin('cherryai')
    await screen.findByRole('button', { name: 'onboarding.provider_setup.next' })
    await user.click(screen.getByRole('button', { name: 'onboarding.privacy.policy' }))
    expect(cloudMocks.ipcRequest).toHaveBeenCalledWith(
      'system.shell.open_external_website',
      'https://cherryai.com.cn/legal/cherrystudio/privacy'
    )
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' }))
    await waitFor(() => expect(oauthWithCherryInMock).toHaveBeenCalledTimes(1))
    expect(cloudMocks.ipcRequest).toHaveBeenCalledWith('analytics.experiments.decide', {
      name: 'onboarding-login',
      action: 'decline'
    })
    expect(cloudMocks.ipcRequest).not.toHaveBeenCalledWith('analytics.experiments.decide', {
      name: 'onboarding-login',
      action: 'accept'
    })
    expect(experimentEvents()).toEqual([])
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
  })

  it('keeps the first action anonymous if the user clears the checkbox and skips', async () => {
    const user = userEvent.setup()
    previewLogin('cherryai')
    await screen.findByRole('button', { name: 'onboarding.provider_setup.next' })
    await user.click(screen.getByRole('checkbox'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'onboarding.skip' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'onboarding.skip' }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('skipped')
    )
    expect(cloudMocks.ipcRequest).not.toHaveBeenCalledWith('analytics.experiments.decide', {
      name: 'onboarding-login',
      action: 'accept'
    })
    expect(experimentEvents()).toEqual([])
  })

  it('does not silently launch the other provider if B enrollment is refused', async () => {
    const user = userEvent.setup()
    previewLogin('cherryai', 'outside')
    await user.click(await screen.findByRole('button', { name: 'onboarding.provider_setup.next' }))
    expect(await screen.findByRole('button', { name: 'onboarding.welcome.login_cherryin' })).toBeEnabled()
    expect(experimentEvents()).toEqual([])
    expect(oauthWithCherryInMock).not.toHaveBeenCalled()
    expect(cloudMocks.ipcRequest).not.toHaveBeenCalledWith('cherry_cloud.login.start')
  })

  it('stays on the single page without enrolling when saving the choice fails', async () => {
    const user = userEvent.setup()
    mockUseMultiplePreferences.mockReturnValue([
      { providerSetupStatus: 'pending', dataCollectionEnabled: false, policyVersion: '' },
      vi.fn().mockRejectedValue(new Error('write failed'))
    ])
    previewLogin('cherryai')
    const login = await screen.findByRole('button', { name: 'onboarding.provider_setup.next' })
    await user.click(login)
    expect(toastErrorMock).toHaveBeenCalledWith('onboarding.privacy.update_failed')
    expect(cloudMocks.ipcRequest).not.toHaveBeenCalledWith('analytics.experiments.decide', {
      name: 'onboarding-login',
      action: 'accept'
    })
    expect(login).toBeEnabled()
  })

  it('uses CherryIN outside the experiment in the CN edition', async () => {
    const user = userEvent.setup()
    cloudMocks.appEdition = 'cn'
    render(<OnboardingPage />)

    await user.click(await screen.findByRole('button', { name: 'onboarding.welcome.login_cherryin' }))

    await waitFor(() => expect(oauthWithCherryInMock).toHaveBeenCalledTimes(1))
    expect(cloudMocks.ipcRequest.mock.calls).toEqual([
      ['analytics.experiments.decide', { name: 'onboarding-login', action: 'prepare' }]
    ])
  })

  it('keeps CherryIN in the global edition without checking the experiment', async () => {
    const user = userEvent.setup()
    render(<OnboardingPage />)

    await user.click(screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' }))

    await waitFor(() => expect(oauthWithCherryInMock).toHaveBeenCalledTimes(1))
    expect(cloudMocks.ipcRequest).not.toHaveBeenCalled()
  })

  function renderAssignedCherryAI() {
    const fallback = cloudMocks.ipcRequest.getMockImplementation()!
    cloudMocks.ipcRequest.mockImplementation(async (channel: string, ...args: unknown[]) => {
      if (channel === 'analytics.experiments.decide') return 'cherryai'
      if (channel === 'analytics.experiments.track') return
      return fallback(channel, ...args)
    })
    render(<OnboardingPage />)
  }

  it('uses cancellable Cherry Cloud login instead of CherryIN in the CN edition', async () => {
    const user = userEvent.setup()
    cloudMocks.appEdition = 'cn'
    renderAssignedCherryAI()

    await user.click(await screen.findByRole('button', { name: 'onboarding.welcome.login_cherry_cloud' }))

    expect(cloudMocks.ipcRequest).toHaveBeenCalledWith('cherry_cloud.login.start')
    expect(oauthWithCherryInMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'settings.provider.cherry_cloud.signing_in' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'common.cancel' }))

    expect(cloudMocks.ipcRequest).toHaveBeenCalledWith('cherry_cloud.login.cancel')
    expect(await screen.findByRole('button', { name: 'onboarding.welcome.login_cherry_cloud' })).toBeEnabled()
  })

  it('selects the first available Cherry Cloud Agent model and completes onboarding', async () => {
    const chatOnlyCloudModelId = `${CHERRY_CLOUD_PROVIDER_ID}::chat-only-model`
    const firstCloudAgentModelId = `${CHERRY_CLOUD_PROVIDER_ID}::first-agent-model`
    const secondCloudAgentModelId = `${CHERRY_CLOUD_PROVIDER_ID}::second-agent-model`
    cloudMocks.appEdition = 'cn'
    cloudMocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'cherry_cloud.status.get') return { phase: 'signed-out', accountId: null, displayName: null }
      if (route === 'cherry_cloud.models.sync') {
        return {
          entitledModelIds: [chatOnlyCloudModelId, firstCloudAgentModelId, secondCloudAgentModelId],
          freeModelIds: [firstCloudAgentModelId, secondCloudAgentModelId],
          availableModelIds: {
            agent: [firstCloudAgentModelId, secondCloudAgentModelId],
            general: [chatOnlyCloudModelId]
          },
          quotaExhaustedModelIds: []
        }
      }
      throw new Error(`Unexpected IPC route: ${route}`)
    })
    dataApiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/agents') {
        return {
          items: [
            { id: 'assistant-agent', model: null, configuration: { builtin_role: 'assistant' } },
            { id: 'support-agent', model: null, configuration: { builtin_role: 'support' } }
          ],
          total: 2
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    renderAssignedCherryAI()

    await waitFor(() => expect(cloudMocks.statusListener).toBeDefined())
    act(() => cloudMocks.statusListener?.({ phase: 'signed-in', accountId: 'account-1', displayName: 'Alice' }))

    await waitFor(() => {
      expect(dataApiMocks.patch).toHaveBeenCalledWith('/agents/assistant-agent', {
        body: { model: firstCloudAgentModelId }
      })
      expect(dataApiMocks.patch).toHaveBeenCalledWith('/agents/support-agent', {
        body: { model: firstCloudAgentModelId }
      })
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('skipped')
    })
    expect(dataApiMocks.patch).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ body: { model: secondCloudAgentModelId } })
    )
  })

  it.each([
    ['uses the catalog default', [], 'free-model'],
    ['skips an exhausted catalog default', ['free-model'], 'first-model']
  ])('%s for the built-in Agents after Cherry Cloud sign-in', async (_name, exhausted, expected) => {
    const cloudId = (id: string) => `${CHERRY_CLOUD_PROVIDER_ID}::${id}`
    const agentIds = ['first-model', 'free-model'].map(cloudId)
    cloudMocks.appEdition = 'cn'
    cloudMocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'cherry_cloud.status.get') return { phase: 'signed-out', accountId: null, displayName: null }
      if (route === 'cherry_cloud.models.sync') {
        return {
          entitledModelIds: agentIds,
          freeModelIds: [cloudId('free-model')],
          defaultModelId: cloudId('free-model'),
          availableModelIds: { agent: agentIds, general: agentIds },
          quotaExhaustedModelIds: exhausted.map(cloudId)
        }
      }
      throw new Error(`Unexpected IPC route: ${route}`)
    })
    dataApiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/agents') {
        return { items: [{ id: 'agent-1', model: null, configuration: { builtin_role: 'assistant' } }], total: 1 }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    renderAssignedCherryAI()

    await waitFor(() => expect(cloudMocks.statusListener).toBeDefined())
    act(() => cloudMocks.statusListener?.({ phase: 'signed-in', accountId: 'account-1', displayName: 'Alice' }))

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('skipped')
    )
    expect(dataApiMocks.patch.mock.calls).toEqual([['/agents/agent-1', { body: { model: cloudId(expected) } }]])
  })

  it('moves a built-in Agent off the exhausted default that sign-in adoption assigned', async () => {
    const cloudId = (id: string) => `${CHERRY_CLOUD_PROVIDER_ID}::${id}`
    const agentIds = ['first-model', 'free-model'].map(cloudId)
    cloudMocks.appEdition = 'cn'
    cloudMocks.ipcRequest.mockImplementation(async (route: string) => {
      if (route === 'cherry_cloud.status.get') return { phase: 'signed-out', accountId: null, displayName: null }
      if (route === 'cherry_cloud.models.sync') {
        return {
          entitledModelIds: agentIds,
          freeModelIds: [cloudId('free-model')],
          defaultModelId: cloudId('free-model'),
          availableModelIds: { agent: agentIds, general: agentIds },
          quotaExhaustedModelIds: [cloudId('free-model')]
        }
      }
      throw new Error(`Unexpected IPC route: ${route}`)
    })
    // Sign-in adoption reached the Agent before onboarding read it.
    dataApiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/agents') {
        return {
          items: [{ id: 'agent-1', model: cloudId('free-model'), configuration: { builtin_role: 'assistant' } }],
          total: 1
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    })
    renderAssignedCherryAI()

    await waitFor(() => expect(cloudMocks.statusListener).toBeDefined())
    act(() => cloudMocks.statusListener?.({ phase: 'signed-in', accountId: 'account-1', displayName: 'Alice' }))

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('skipped')
    )
    expect(dataApiMocks.patch.mock.calls).toEqual([['/agents/agent-1', { body: { model: cloudId('first-model') } }]])
  })

  it('gives the seeded assistant the provider model chosen after Cherry Cloud has no Agent model', async () => {
    const user = userEvent.setup()
    const cloudDefault = `${CHERRY_CLOUD_PROVIDER_ID}::free-model`
    cloudMocks.appEdition = 'cn'
    const fallback = cloudMocks.ipcRequest.getMockImplementation()!
    cloudMocks.ipcRequest.mockImplementation(async (route: string, ...args: unknown[]) => {
      if (route === 'cherry_cloud.models.sync') {
        return {
          entitledModelIds: [cloudDefault],
          freeModelIds: [cloudDefault],
          defaultModelId: cloudDefault,
          availableModelIds: { agent: [], general: [cloudDefault] },
          quotaExhaustedModelIds: []
        }
      }
      return fallback(route, ...args)
    })
    // Sign-in adoption already moved the seeded assistant to the Cloud default.
    dataApiMocks.get.mockImplementation(async (path: string) => {
      if (path === '/assistants') return { items: [{ id: 'assistant-1', modelId: cloudDefault }], total: 1 }
      if (path === '/agents') return { items: [], total: 0 }
      throw new Error(`Unexpected path: ${path}`)
    })
    renderAssignedCherryAI()

    await waitFor(() => expect(cloudMocks.statusListener).toBeDefined())
    act(() => cloudMocks.statusListener?.({ phase: 'signed-in', accountId: 'account-1', displayName: 'Alice' }))
    expect(await screen.findByText('onboarding.cloud.no_available_models')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))
    await screen.findByTestId('provider-settings')
    await user.click(screen.getByRole('button', { name: 'onboarding.provider_setup.next' }))
    await screen.findByTestId('model-settings')
    await user.click(screen.getByRole('button', { name: /onboarding\.select_model\.start/ }))

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('completed')
    )
    expect(dataApiMocks.patch.mock.calls).toEqual([['/assistants/assistant-1', { body: { modelId: 'default-model' } }]])
  })

  it('opens provider setup after the warning even when an ordinary chat model is available', async () => {
    const user = userEvent.setup()
    cloudMocks.appEdition = 'cn'
    renderAssignedCherryAI()

    await waitFor(() => expect(cloudMocks.statusListener).toBeDefined())
    act(() => cloudMocks.statusListener?.({ phase: 'signed-in', accountId: 'account-1', displayName: 'Alice' }))

    expect(await screen.findByText('onboarding.cloud.no_available_models')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'common.confirm' }))

    expect(await screen.findByTestId('provider-settings')).toBeInTheDocument()
    expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('pending')
  })

  it('skips onboarding without privacy acceptance and disables data collection', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', '')
    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('checkbox', { name: 'onboarding.privacy.accept_policy' }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
    )
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.skip' }))

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('skipped')
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe('')
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
  })

  it('persists a checked agreement only when leaving the welcome page', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', '')
    render(<OnboardingPage />)

    const agreement = screen.getByRole('checkbox', { name: 'onboarding.privacy.accept_policy' })

    expect(agreement).toBeChecked()
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe('')

    await openProviderSetup()

    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe(LATEST_PRIVACY_POLICY_VERSION)
  })

  it.each([
    ['cn', 'https://cherryai.com.cn/legal/cherrystudio/privacy'],
    ['global', 'https://cherryai.com/legal/cherrystudio/privacy']
  ] as const)('opens the %s client privacy policy externally without changing consent', async (edition, url) => {
    const user = userEvent.setup()
    cloudMocks.appEdition = edition
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', '')
    render(<OnboardingPage />)

    const agreement = await screen.findByRole('checkbox', { name: 'onboarding.privacy.accept_policy' })
    await user.click(agreement)
    await user.click(screen.getByRole('button', { name: 'onboarding.privacy.policy' }))

    expect(cloudMocks.ipcRequest).toHaveBeenCalledWith('system.shell.open_external_website', url)
    expect(agreement).not.toBeChecked()
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe('')
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
  })

  it('stays on the welcome page when saving privacy acceptance fails', async () => {
    const updatePreferences = vi.fn().mockRejectedValue(new Error('write failed'))
    mockUseMultiplePreferences.mockReturnValueOnce([
      {
        providerSetupStatus: 'pending',
        dataCollectionEnabled: true,
        policyVersion: ''
      },
      updatePreferences
    ])
    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('button', { name: 'onboarding.welcome.other_provider' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('onboarding.privacy.update_failed'))
    expect(updatePreferences).toHaveBeenCalledWith({ policyVersion: LATEST_PRIVACY_POLICY_VERSION })
    expect(screen.queryByTestId('provider-settings')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'onboarding.welcome.other_provider' })).toBeInTheDocument()
  })

  it('keeps anonymous data collection independent from required privacy acceptance', async () => {
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.policy_version', '')
    MockUsePreferenceUtils.setPreferenceValue('app.privacy.data_collection.enabled', false)
    render(<OnboardingPage />)

    const agreement = screen.getByRole('checkbox', { name: 'onboarding.privacy.accept_policy' })
    expect(agreement).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.skip' }))

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.onboarding.provider_setup.status')).toBe('skipped')
    )
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.policy_version')).toBe(
        LATEST_PRIVACY_POLICY_VERSION
      )
    )
    expect(MockUsePreferenceUtils.getPreferenceValue('app.privacy.data_collection.enabled')).toBe(false)
  })

  it('shows an error when completing onboarding fails', async () => {
    const updatePreferences = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('write failed'))
    mockUseMultiplePreferences.mockReturnValueOnce([
      {
        providerSetupStatus: 'pending',
        dataCollectionEnabled: true,
        policyVersion: ''
      },
      updatePreferences
    ])
    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('button', { name: 'onboarding.skip' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('onboarding.toast.complete_failed'))
    expect(updatePreferences).toHaveBeenNthCalledWith(1, { policyVersion: LATEST_PRIVACY_POLICY_VERSION })
    expect(updatePreferences).toHaveBeenNthCalledWith(2, { providerSetupStatus: 'skipped' })
    expect(screen.getByRole('button', { name: 'onboarding.skip' })).toBeEnabled()
  })

  it('changes the interface language and saves the preference from the top chrome', async () => {
    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('button', { name: '中文' }))

    expect(i18nMock.changeLanguage).toHaveBeenCalledWith('zh-CN')
    await waitFor(() => expect(MockUsePreferenceUtils.getPreferenceValue('app.language')).toBe('zh-CN'))
  })

  it('disables login while waiting and restores the action after timeout', async () => {
    vi.useFakeTimers()
    oauthWithCherryInMock.mockImplementation(() => new Promise<string>(() => {}))
    render(<OnboardingPage />)

    const loginButton = screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' })
    await act(async () => fireEvent.click(loginButton))

    expect(loginButton).toBeDisabled()

    await act(() => vi.advanceTimersByTime(9_999))
    expect(loginButton).toBeDisabled()

    await act(() => vi.advanceTimersByTime(1))
    expect(loginButton).toBeEnabled()
  })

  it('syncs CherryIN models before moving a fresh install to model selection', async () => {
    enabledProvidersMock.splice(0, enabledProvidersMock.length, { id: 'cherryai', isEnabled: true })
    enabledModelsMock.splice(0, enabledModelsMock.length, {
      id: 'cherryai::qwen',
      providerId: 'cherryai',
      isEnabled: true,
      capabilities: []
    })
    selectedModelsMock.defaultModel = { id: 'cherryai::qwen', providerId: CHERRYAI_PROVIDER_ID, capabilities: [] }
    selectedModelsMock.quickModel = { id: 'cherryai::qwen', providerId: CHERRYAI_PROVIDER_ID, capabilities: [] }
    selectedModelsMock.translateModel = { id: 'cherryai::qwen', providerId: CHERRYAI_PROVIDER_ID, capabilities: [] }
    oauthWithCherryInMock.mockImplementation(async (setKey: (keys: string) => Promise<void>) => {
      await setKey('sk-one, sk-two')
      return 'sk-one, sk-two'
    })

    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('button', { name: /onboarding\.welcome\.login_cherryin/ }))

    await waitFor(() => expect(screen.getByTestId('model-settings')).toBeInTheDocument())
    expect(addApiKeyMock).toHaveBeenCalledWith('sk-one', 'OAuth')
    expect(addApiKeyMock).toHaveBeenCalledWith('sk-two', 'OAuth')
    expect(updateProviderMock).toHaveBeenCalledWith({ isEnabled: true })
    expect(syncProviderModelsMock).toHaveBeenCalledTimes(1)
    expect(toastSuccessMock).toHaveBeenCalledWith('onboarding.toast.connected')
  })

  it('returns to provider setup when CherryIN sync finds no enabled model', async () => {
    syncProviderModelsMock.mockResolvedValue([])
    oauthWithCherryInMock.mockImplementation(async (setKey: (keys: string) => Promise<void>) => {
      await setKey('sk-one')
      return 'sk-one'
    })

    render(<OnboardingPage />)

    fireEvent.click(screen.getByRole('button', { name: /onboarding\.welcome\.login_cherryin/ }))

    expect(await screen.findByTestId('provider-settings')).toBeInTheDocument()
    expect(syncProviderModelsMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('model-settings')).not.toBeInTheDocument()
    expect(toastErrorMock).toHaveBeenCalledWith('onboarding.provider_setup.missing_model')
    expect(toastSuccessMock).not.toHaveBeenCalled()
  })

  it('offers API key setup after CherryIN authorization without advancing to model selection', async () => {
    oauthWithCherryInMock.mockResolvedValueOnce('')
    const user = userEvent.setup()
    render(<OnboardingPage />)

    await user.click(screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' }))
    expect(await screen.findByText('settings.provider.oauth.cherryIn.missing_keys')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'onboarding.welcome.login_cherryin' })).toBeEnabled()
    expect(screen.queryByTestId('model-settings')).not.toBeInTheDocument()
    expect(toastErrorMock).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'settings.provider.get_api_key' }))
    expect(cloudMocks.ipcRequest).toHaveBeenCalledWith(
      'system.shell.open_external_website',
      'https://open.cherryin.net/console/token'
    )
  })
})

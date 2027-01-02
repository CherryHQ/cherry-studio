import '@testing-library/jest-dom/vitest'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ToolLauncherApi } from '@renderer/components/composer/tools/types'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { type Model, MODEL_CAPABILITY } from '@shared/data/types/model'

import { bundledCatalog } from '../../../../../../../packages/provider-registry/src/bundled-catalog'
import webSearchTool from '../../definitions/webSearchTool'
import WebSearchButton from '../WebSearchButton'

const mocks = vi.hoisted(() => ({
  updateAssistantSettings: vi.fn(),
  navigate: vi.fn(),
  assistant: undefined as any,
  model: undefined as Model | undefined,
  provider: undefined as any,
  providerLookupId: undefined as string | undefined,
  getWebSearchProviderIconRef: vi.fn()
}))

const launcherApi: ToolLauncherApi = {
  registerLaunchers: vi.fn(() => vi.fn())
}
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18next>()

  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, values?: { fallbackProvider?: string; provider?: string }) => {
        if (key === 'chat.input.web_search.route.client_fallback_active') {
          return `${values?.provider} is unavailable, so the query is sent to ${values?.fallbackProvider}.`
        }
        if (key === 'chat.input.web_search.route.client_with_fallback') {
          return `Searches with ${values?.provider}. If unavailable, the query is automatically sent to ${values?.fallbackProvider}.`
        }
        return key
      }
    })
  }
})

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate
}))

vi.mock('@renderer/components/ActionIconButton', () => ({
  default: ({
    icon,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean; icon: React.ReactNode }) => {
    const buttonProps = { ...props }
    delete buttonProps.active
    return (
      <button type="button" {...buttonProps}>
        {icon}
      </button>
    )
  }
}))

vi.mock('@renderer/components/ProviderAvatar', () => ({
  ProviderAvatarPrimitive: ({
    size,
    artworkSize,
    displayContext
  }: {
    size: number
    artworkSize?: number
    displayContext?: string
  }) => (
    <span
      data-slot="provider-avatar"
      data-size={size}
      data-artwork-size={artworkSize}
      data-display-context={displayContext}
    />
  )
}))

vi.mock('@cherrystudio/ui', () => ({
  Tooltip: ({ children, content }: React.HTMLAttributes<HTMLDivElement> & { content?: React.ReactNode }) => (
    <div data-testid="tooltip" data-content={String(content)}>
      {children}
    </div>
  )
}))

vi.mock('@cherrystudio/ui/icons', () => {
  const ProviderIcon = () => <svg data-testid="web-search-provider-icon" />

  return {
    useIcon: (iconRef: unknown) => (iconRef ? ProviderIcon : undefined)
  }
})

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => ({
    assistant: mocks.assistant,
    model: mocks.model,
    updateAssistantSettings: mocks.updateAssistantSettings
  })
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderById: (providerId?: string) => {
    mocks.providerLookupId = providerId
    return { provider: mocks.provider }
  }
}))

vi.mock('@renderer/utils/api', () => ({
  splitApiKeyString: (value: string) => value.split(',').map((item) => item.trim())
}))

vi.mock('@renderer/utils/webSearchProviderMeta', () => ({
  getWebSearchProviderIconRef: mocks.getWebSearchProviderIconRef
}))

vi.mock('@renderer/utils/model', () => {
  const isFunctionCallingModel = (model?: Model) =>
    model?.capabilities.includes(MODEL_CAPABILITY.FUNCTION_CALL) ?? false
  const isServerToolModelEligible = (model?: Model) => model?.apiModelId?.startsWith('claude-') ?? false
  // Mirror the real reconcile composition, including provider-wide search.
  const hasModelBuiltinWebSearch = (
    model?: Model,
    provider?: { serverTools?: Array<{ id: string; modelScope: string }> }
  ) => {
    const tool = provider?.serverTools?.find(({ id }) => id === 'web-search')
    return tool?.modelScope === 'all-chat-models' || (!!tool && isServerToolModelEligible(model))
  }
  const canModelUseAssistantWebSearch = (
    model?: Model,
    provider?: { serverTools?: Array<{ id: string; modelScope: string }> }
  ) => hasModelBuiltinWebSearch(model, provider) || isFunctionCallingModel(model)

  return {
    canModelUseAssistantWebSearch,
    hasModelBuiltinWebSearch,
    isOpenAIWebSearchModel: () => false,
    isServerToolModelEligible
  }
})

vi.mock('@renderer/types', () => {
  const builtinMcpServerNames = {
    flomo: '@cherry/flomo',
    mcpAutoInstall: '@cherry/mcp-auto-install',
    memory: '@cherry/memory',
    sequentialThinking: '@cherry/sequentialthinking',
    braveSearch: '@cherry/brave-search',
    fetch: '@cherry/fetch',
    filesystem: '@cherry/filesystem',
    difyKnowledge: '@cherry/dify-knowledge',
    python: '@cherry/python',
    didiMCP: '@cherry/didi-mcp',
    browser: '@cherry/browser',
    nowledgeMem: '@cherry/nowledge-mem',
    hub: '@cherry/hub'
  }

  return {
    BuiltinMCPServerNames: builtinMcpServerNames,
    BuiltinMcpServerNames: builtinMcpServerNames,
    getEffectiveMcpMode: () => 'disabled'
  }
})

describe('WebSearchButton', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUseDataApiUtils.resetMocks()
    MockUseDataApiUtils.mockQueryData('/providers/:providerId/api-keys', { keys: [] })
    mocks.assistant = {
      id: 'assistant-1',
      name: 'Assistant',
      settings: {
        enableWebSearch: false,
        // Lives in `settings` — `getEffectiveMcpMode` reads it there, and its
        // fallback is `manual`, which would predict function-tool signals.
        mcpMode: 'disabled'
      },
      mcpServers: []
    }
    mocks.model = {
      id: 'anthropic::claude-3-5-sonnet',
      providerId: 'anthropic',
      apiModelId: 'claude-3-5-sonnet',
      name: 'Claude 3.5 Sonnet',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    }
    mocks.provider = undefined
    mocks.providerLookupId = undefined
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.model_tools_preferred', false)
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.provider_overrides', {})
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', null)
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_fetch_urls_provider', null)
    mocks.getWebSearchProviderIconRef.mockReturnValue({
      kind: 'provider',
      key: 'exa',
      meta: { id: 'exa', colorPrimary: '#1F40ED', colorScheme: 'color' }
    })
  })

  it.each([
    [['kb-1'], 1, true],
    [[], 1, false],
    [['kb-1'], 0, false]
  ] as const)('reconciles Gemini control for scoped KBs %j with total %s', (ids, total, disabled) => {
    mocks.assistant.knowledgeBaseIds = [...ids]
    mocks.provider = {
      id: 'gemini',
      serverTools: [{ id: 'web-search', modelScope: 'model-dependent', vendors: ['gemini'] }]
    }
    mocks.model = {
      ...mocks.model!,
      providerId: 'gemini',
      apiModelId: 'gemini-2.5-pro',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }
    MockUseDataApiUtils.mockQueryData('/knowledge-bases', { total, items: [] })
    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)
    expect(screen.getByRole('button', { name: 'chat.input.web_search.label' }).hasAttribute('disabled')).toBe(disabled)
  })

  it('disables the Gemini control when a composer-selected knowledge base adds a function tool', () => {
    mocks.assistant.knowledgeBaseIds = []
    mocks.provider = {
      id: 'gemini',
      serverTools: [{ id: 'web-search', modelScope: 'model-dependent', vendors: ['gemini'] }]
    }
    mocks.model = {
      ...mocks.model!,
      providerId: 'gemini',
      apiModelId: 'gemini-2.5-pro',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }
    MockUseDataApiUtils.mockQueryData('/knowledge-bases', { total: 1, items: [] })
    render(
      <WebSearchButton assistantId="assistant-1" launcher={launcherApi} composerKnowledgeBaseIds={['kb-composer']} />
    )
    expect(screen.getByRole('button', { name: 'chat.input.web_search.label' }).hasAttribute('disabled')).toBe(true)
  })

  it('names the fetch-only state when the flag stays on without a search route', () => {
    // A ready client fetch keeps the saved flag alive over the Gemini function-tool
    // conflict, so the control must say that only fetch is being served.
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_fetch_urls_provider', 'exa-mcp')
    mocks.assistant.knowledgeBaseIds = []
    mocks.assistant.settings = { ...mocks.assistant.settings, enableWebSearch: true }
    mocks.provider = {
      id: 'gemini',
      serverTools: [{ id: 'web-search', modelScope: 'model-dependent', vendors: ['gemini'] }]
    }
    mocks.model = {
      ...mocks.model!,
      providerId: 'gemini',
      apiModelId: 'gemini-2.5-pro',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }
    MockUseDataApiUtils.mockQueryData('/knowledge-bases', { total: 1, items: [] })
    render(
      <WebSearchButton assistantId="assistant-1" launcher={launcherApi} composerKnowledgeBaseIds={['kb-composer']} />
    )
    const [launcher] = vi.mocked(launcherApi.registerLaunchers).mock.lastCall![0]
    expect(launcher.active).toBe(true)
    expect(launcher.disabled).toBe(false)
    expect(launcher.tooltip).toBe('chat.input.web_search.route.fetch_only')
  })

  it.each([true, false])('uses submitted search eligibility when Astra is selected = %s', (selected) => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'exa-mcp')
    const unsupported = mocks.model!
    const astra: Model = {
      ...unsupported,
      id: 'openai::gpt-6.3-astra',
      providerId: 'openai',
      apiModelId: 'gpt-6.3-astra',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }
    mocks.model = selected ? unsupported : astra
    const model = selected ? astra : unsupported
    const Runtime = webSearchTool.composer!.runtime!
    const context = {
      assistant: mocks.assistant,
      model,
      launcher: launcherApi,
      state: { selectedKnowledgeBases: [] }
    } as unknown as React.ComponentProps<typeof Runtime>['context']
    render(<Runtime context={context} />)

    const [launcher] = vi.mocked(launcherApi.registerLaunchers).mock.lastCall![0]
    expect(launcher.disabled).toBe(!selected)
    expect(mocks.providerLookupId).toBe(model.providerId)
    if (selected) {
      launcher.action?.({ source: 'popover', quickPanel: {} as never })
      expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ enableWebSearch: true }, expect.any(String))
    } else {
      expect(launcher.disabledReason).toBe('chat.input.web_search.builtin.disabled_content')
    }
  })

  it('opens web search settings and restores trigger focus when external providers are missing', () => {
    vi.mocked(popup.confirm).mockResolvedValue(false)
    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    const button = screen.getByRole('button', { name: 'chat.input.web_search.label' })
    fireEvent.click(button)

    expect(popup.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'settings.tool.websearch.search_provider',
        content: 'settings.tool.websearch.search_provider_placeholder'
      })
    )
    const confirmOptions = vi.mocked(popup.confirm).mock.calls[0][0]
    confirmOptions.focusOnClose?.()

    expect(button).toHaveFocus()
    expect(mocks.updateAssistantSettings).not.toHaveBeenCalled()
  })

  it('does not restore trigger focus after confirming the missing-provider navigation', async () => {
    vi.mocked(popup.confirm).mockResolvedValue(true)
    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    const button = screen.getByRole('button', { name: 'chat.input.web_search.label' })
    fireEvent.click(button)

    const confirmOptions = vi.mocked(popup.confirm).mock.calls[0][0]
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith({ to: '/settings/websearch' }))
    confirmOptions.focusOnClose?.()

    expect(button).not.toHaveFocus()
  })

  it.each([null, 'exa-mcp'])('offers stock Qwen native search with client provider %s', async (client) => {
    const preset = bundledCatalog.providers.providers.find((p) => p.id === 'qwencloud')!
    mocks.provider = preset
    mocks.model = {
      ...mocks.model!,
      id: 'qwencloud::deepseek-v4-pro',
      providerId: 'qwencloud',
      apiModelId: 'deepseek-v4-pro',
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
      endpointTypes: ['openai-responses', 'openai-chat-completions']
    }
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.model_tools_preferred', true)
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', client)
    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)
    expect(screen.getByTestId('tooltip')).toHaveAttribute('data-content', 'chat.input.web_search.route.builtin')
    fireEvent.click(screen.getByRole('button', { name: 'chat.input.web_search.label' }))
    await waitFor(() =>
      expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ enableWebSearch: true }, expect.any(String))
    )
    expect(popup.confirm).not.toHaveBeenCalled()
  })

  it('remembers the toggle against the submitted model, not the assistant binding', async () => {
    // Multi-select lets the composer act on a model the assistant is not bound to. The remembered
    // choice has to name that model, or it lands on the bound one and is restored for the wrong model.
    mocks.provider = {
      id: 'anthropic',
      serverTools: [{ id: 'web-search', modelScope: 'all-chat-models' }]
    }
    mocks.assistant.modelId = 'anthropic::claude-a'
    // The default fixture is already the submitted model; spreading it widens `id` off its template type.
    const submitted = mocks.model!

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} model={submitted} />)
    fireEvent.click(screen.getByRole('button', { name: 'chat.input.web_search.label' }))

    await waitFor(() =>
      expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ enableWebSearch: true }, submitted.id)
    )
    expect(mocks.updateAssistantSettings).not.toHaveBeenCalledWith(expect.anything(), 'anthropic::claude-a')
  })

  it('enables model-native search when configured services are preferred but unavailable', async () => {
    mocks.provider = {
      id: 'anthropic',
      serverTools: [{ id: 'web-search', modelScope: 'all-chat-models' }]
    }

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    fireEvent.click(screen.getByRole('button', { name: 'chat.input.web_search.label' }))

    await waitFor(() =>
      expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ enableWebSearch: true }, expect.any(String))
    )
    expect(popup.confirm).not.toHaveBeenCalled()
  })

  it('disables web search when the configured provider cannot be consumed by the current model', async () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'exa-mcp')

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    const button = screen.getByRole('button', { name: 'chat.input.web_search.label' })
    expect(button).toBeDisabled()

    await waitFor(() => expect(launcherApi.registerLaunchers).toHaveBeenCalled())
    const [webSearchLauncher] = vi.mocked(launcherApi.registerLaunchers).mock.calls[0][0]
    expect(webSearchLauncher).toMatchObject({
      disabled: true,
      disabledReason: 'chat.input.web_search.builtin.disabled_content'
    })

    fireEvent.click(button)

    expect(toast.warning).not.toHaveBeenCalled()
    expect(mocks.updateAssistantSettings).not.toHaveBeenCalled()
  })

  it('enables web search with an external provider when the model can call tools', async () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'exa-mcp')
    mocks.model = {
      ...mocks.model!,
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    fireEvent.click(screen.getByRole('button', { name: 'chat.input.web_search.label' }))

    await waitFor(() =>
      expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ enableWebSearch: true }, expect.any(String))
    )
  })

  it('enables Zhipu web search with an enabled model provider API key', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'zhipu')
    MockUseDataApiUtils.mockQueryData('/providers/:providerId/api-keys', {
      keys: [{ id: 'zhipu-key', hasKey: true, maskedKey: 'sk-zhipu', isEnabled: true }]
    })
    mocks.model = {
      ...mocks.model!,
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    await user.click(screen.getByRole('button', { name: 'chat.input.web_search.label' }))

    await waitFor(() =>
      expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ enableWebSearch: true }, expect.any(String))
    )
    expect(popup.confirm).not.toHaveBeenCalled()
  })

  it('enables web search through ExaMCP when Zhipu has no enabled model provider API key', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'zhipu')
    MockUseDataApiUtils.mockQueryData('/providers/:providerId/api-keys', { keys: [] })
    mocks.model = {
      ...mocks.model!,
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    await user.click(screen.getByRole('button', { name: 'chat.input.web_search.label' }))

    await waitFor(() =>
      expect(mocks.updateAssistantSettings).toHaveBeenCalledWith({ enableWebSearch: true }, expect.any(String))
    )
    expect(popup.confirm).not.toHaveBeenCalled()
  })

  it('renders the effective ExaMCP provider icon while a keyless primary is selected', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'zhipu')
    mocks.assistant.settings.enableWebSearch = true
    mocks.model = {
      ...mocks.model!,
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }
    mocks.getWebSearchProviderIconRef.mockImplementation((providerId) =>
      providerId === 'exa-mcp'
        ? {
            kind: 'provider',
            key: 'exa',
            meta: { id: 'exa', colorPrimary: '#1F40ED', colorScheme: 'color' }
          }
        : undefined
    )

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    const button = screen.getByRole('button', { name: 'common.close' })
    expect(button.querySelector('[data-slot="provider-avatar"]')).toBeInTheDocument()
    expect(screen.getByTestId('tooltip')).toHaveAttribute(
      'data-content',
      'Zhipu is unavailable, so the query is sent to ExaMCP.'
    )
  })

  describe('DeepSeek native search follows the effective chat endpoint', () => {
    const deepseekProvider = (defaultChatEndpoint: string) => ({
      id: 'deepseek',
      presetProviderId: 'deepseek',
      defaultChatEndpoint,
      endpointConfigs: {
        'openai-chat-completions': { baseUrl: 'https://api.deepseek.com' },
        'openai-responses': { baseUrl: 'https://api.deepseek.com' }
      },
      serverTools: [{ id: 'web-search', modelScope: 'model-dependent', endpointTypes: ['openai-responses'] }]
    })

    beforeEach(() => {
      MockUsePreferenceUtils.setPreferenceValue('chat.web_search.model_tools_preferred', true)
      mocks.model = {
        ...mocks.model!,
        id: 'deepseek::deepseek-v4-pro',
        providerId: 'deepseek',
        apiModelId: 'deepseek-v4-pro',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
        endpointTypes: ['openai-responses', 'openai-chat-completions']
      }
    })

    it('claims the built-in tool when the model lists Responses first, even if the preset default is Chat Completions', () => {
      mocks.provider = deepseekProvider('openai-chat-completions')
      render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

      expect(screen.getByTestId('tooltip')).toHaveAttribute('data-content', 'chat.input.web_search.route.builtin')
    })

    it('claims the built-in tool when Responses is the effective chat endpoint', () => {
      mocks.provider = deepseekProvider('openai-responses')
      render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

      expect(screen.getByTestId('tooltip')).toHaveAttribute('data-content', 'chat.input.web_search.route.builtin')
    })
  })

  it('discloses the automatic ExaMCP fallback while the selected provider is ready', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'tavily')
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.provider_overrides', {
      tavily: { apiKeys: ['tavily-key'] }
    })
    mocks.model = { ...mocks.model!, capabilities: [MODEL_CAPABILITY.FUNCTION_CALL] }

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    expect(screen.getByTestId('tooltip')).toHaveAttribute(
      'data-content',
      'Searches with Tavily. If unavailable, the query is automatically sent to ExaMCP.'
    )
  })

  it('disables Zhipu web search while model provider API keys are loading', async () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'zhipu')
    MockUseDataApiUtils.mockQueryLoading('/providers/:providerId/api-keys')
    mocks.model = {
      ...mocks.model!,
      capabilities: [MODEL_CAPABILITY.FUNCTION_CALL]
    }

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    expect(screen.getByRole('button', { name: 'chat.input.web_search.label' })).toBeDisabled()
    await waitFor(() => expect(launcherApi.registerLaunchers).toHaveBeenCalled())
    const [webSearchLauncher] = vi.mocked(launcherApi.registerLaunchers).mock.calls.at(-1)![0]
    expect(webSearchLauncher.disabled).toBe(true)
  })

  // Both routes render the same globe, and the preference that picks between them lives in settings,
  // so the tooltip is the only place the user can see which side will serve the request.

  // The pinned toolbar renders the registered launcher, not the button, and falls back to `label`
  // when the launcher carries no tooltip — which is how the globe kept showing the plain label.

  it('uses the shared provider presentation with a lighter toolbar footprint', async () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'exa-mcp')
    mocks.model = { ...mocks.model!, capabilities: [MODEL_CAPABILITY.FUNCTION_CALL] }
    mocks.assistant.settings.enableWebSearch = true

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    const providerAvatar = document.querySelector('[data-slot="provider-avatar"]')
    expect(providerAvatar).toHaveAttribute('data-size', '18')
    expect(providerAvatar).toHaveAttribute('data-artwork-size', '14')
    expect(providerAvatar).toHaveAttribute('data-display-context', 'toolbar')
  })

  it('restores composer focus after the missing-provider confirmation closes from the tool menu', async () => {
    vi.mocked(popup.confirm).mockResolvedValue(false)
    const inputAdapter = {
      getText: vi.fn(() => ''),
      insertText: vi.fn(),
      deleteTriggerRange: vi.fn(),
      focus: vi.fn()
    }

    render(<WebSearchButton assistantId="assistant-1" launcher={launcherApi} />)

    await waitFor(() => expect(launcherApi.registerLaunchers).toHaveBeenCalled())
    const [webSearchLauncher] = vi.mocked(launcherApi.registerLaunchers).mock.calls[0][0]

    webSearchLauncher.action?.({
      inputAdapter,
      quickPanel: {} as never,
      source: 'popover'
    })

    const confirmOptions = vi.mocked(popup.confirm).mock.calls[0][0]
    confirmOptions.focusOnClose?.()

    expect(inputAdapter.focus).toHaveBeenCalledTimes(1)
  })
})

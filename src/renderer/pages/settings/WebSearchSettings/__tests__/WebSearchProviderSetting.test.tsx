import '@testing-library/jest-dom/vitest'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import type { WebSearchProviderMenuEntry } from '@renderer/utils/webSearchProviderMeta'
import type { WebSearchProvider } from '@shared/data/preference/preferenceTypes'

import { WebSearchProviderSetting } from '../components/WebSearchProviderSetting'

const navigateMock = vi.fn()
const ipcRequestMock = vi.hoisted(() => vi.fn())

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18next>()

  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key })
  }
})

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: ipcRequestMock
  }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryStudioUi>()
  const React = await import('react')
  const SelectContext = React.createContext<{ onValueChange?: (value: string) => void }>({})

  return {
    ...actual,
    Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button type="button" {...props}>
        {children}
      </button>
    ),
    ButtonGroup: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
      <div role="group" {...props}>
        {children}
      </div>
    ),
    InfoTooltip: ({ children }: React.HTMLAttributes<HTMLDivElement>) => <>{children}</>,
    Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
    Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => (
      <label {...props}>{children}</label>
    ),
    RowFlex: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    Select: ({
      children,
      onValueChange,
      value
    }: React.HTMLAttributes<HTMLDivElement> & { onValueChange?: (value: string) => void; value?: string }) => (
      <SelectContext value={{ onValueChange }}>
        <div data-testid="select" data-value={value}>
          {children}
        </div>
      </SelectContext>
    ),
    SelectContent: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    SelectItem: ({ children, value, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & { value: string }) => {
      const { onValueChange } = React.use(SelectContext)

      return (
        <button type="button" value={value} onClick={() => onValueChange?.(value)} {...props}>
          {children}
        </button>
      )
    },
    SelectTrigger: ({
      children,
      size,
      variant,
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & { size?: string; variant?: string }) => {
      return (
        <button type="button" {...props}>
          {children}
        </button>
      )
    },
    SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
    Tooltip: ({ children }: React.HTMLAttributes<HTMLDivElement>) => <>{children}</>
  }
})

vi.mock('../components/WebSearchProviderLogo', () => ({
  default: ({ providerName }: { providerName: string }) => <span aria-label={`${providerName} logo`} />
}))

vi.mock('../components/WebSearchApiKeyList', () => ({
  WebSearchApiKeyListDialog: () => null
}))

function createEntry(overrides: Partial<WebSearchProviderMenuEntry> = {}): WebSearchProviderMenuEntry {
  const provider: WebSearchProvider = overrides.provider ?? {
    id: 'tavily',
    name: 'Tavily',
    type: 'api',
    apiKeys: ['key-a'],
    capabilities: [{ feature: 'searchKeywords' as const, apiHost: 'https://api.tavily.com' }],
    engines: [],
    basicAuthUsername: '',
    basicAuthPassword: ''
  }
  const capability = overrides.capability ?? 'searchKeywords'
  const providerCapability =
    overrides.providerCapability ?? provider.capabilities.find((item) => item.feature === capability)!

  return {
    key: `${capability}:${provider.id}`,
    capability,
    provider,
    providerCapability
  }
}

function createProps(entry = createEntry()) {
  return {
    entry,
    entries: [entry],
    providerOverrides: {},
    sectionTitle: 'settings.tool.websearch.search_provider',
    onSetApiKeys: vi.fn().mockResolvedValue(undefined),
    onSetBasicAuth: vi.fn().mockResolvedValue(undefined),
    onSetCapabilityApiHost: vi.fn().mockResolvedValue(undefined),
    onSetDefaultProvider: vi.fn().mockResolvedValue(undefined),
    onUpdateProvider: vi.fn().mockResolvedValue(undefined)
  }
}

describe('WebSearchProviderSetting', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ipcRequestMock.mockImplementation(async (route, input) =>
      route === 'vault.secret.reveal'
        ? { value: input.secretKey.endsWith('k1') ? 'model-key-a' : 'model-key-b' }
        : { results: [] }
    )
  })

  it('saves a SerpApi engine and restores the default when the field is cleared', async () => {
    const entry = createEntry({
      provider: {
        ...createEntry().provider,
        id: 'serpapi',
        name: 'SerpApi',
        capabilities: [{ feature: 'searchKeywords' }]
      }
    })
    const props = createProps(entry)
    const { rerender } = render(<WebSearchProviderSetting {...props} />)
    const field = screen.getByRole('textbox', { name: 'settings.tool.websearch.engine' })
    fireEvent.change(field, { target: { value: ' bing ' } })
    fireEvent.blur(field)
    await waitFor(() => {
      expect(props.onUpdateProvider).toHaveBeenLastCalledWith('serpapi', { engines: ['bing'] })
      expect(field).toHaveValue('bing')
    })

    rerender(
      <WebSearchProviderSetting {...props} entry={{ ...entry, provider: { ...entry.provider, engines: ['bing'] } }} />
    )
    fireEvent.change(field, { target: { value: '' } })
    fireEvent.blur(field)
    await waitFor(() => expect(props.onUpdateProvider).toHaveBeenLastCalledWith('serpapi', { engines: [] }))
  })

  it('persists the current draft when the API key list button is clicked', async () => {
    const props = createProps()
    render(<WebSearchProviderSetting {...props} />)

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), {
      target: { value: 'key-a,key-b' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api.key.list.open' }))

    await waitFor(() => {
      expect(props.onSetApiKeys).toHaveBeenCalledWith('tavily', ['key-a', 'key-b'])
    })
  })

  it('shows LLM provider settings for Zhipu instead of inline API key controls', () => {
    const zhipuProvider: WebSearchProvider = {
      id: 'zhipu',
      name: 'Zhipu',
      type: 'api',
      apiKeys: [],
      capabilities: [{ feature: 'searchKeywords' as const, apiHost: 'https://open.bigmodel.cn' }],
      engines: [],
      basicAuthUsername: '',
      basicAuthPassword: ''
    }
    render(<WebSearchProviderSetting {...createProps(createEntry({ provider: zhipuProvider }))} />)

    expect(screen.queryByPlaceholderText('settings.provider.api_key.label')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /navigate.provider_settings/ }))
    expect(navigateMock).toHaveBeenCalledWith({ to: '/settings/provider', search: { id: 'zhipu' } })
  })

  describe('DeepSeek API key sync from the model provider', () => {
    const deepseekProvider: WebSearchProvider = {
      id: 'deepseek',
      name: 'DeepSeek',
      type: 'api',
      apiKeys: ['••••••••'],
      capabilities: [{ feature: 'searchKeywords' as const, apiHost: 'https://api.deepseek.com' }],
      engines: [],
      basicAuthUsername: '',
      basicAuthPassword: ''
    }

    it('replaces the web search keys and the unsaved draft with the model provider keys', async () => {
      MockUseDataApiUtils.mockQueryData('/providers/:providerId/api-keys', {
        keys: [
          { id: 'k1', hasKey: true, maskedKey: '••••••••', isEnabled: true },
          { id: 'k2', hasKey: true, maskedKey: '••••••••', isEnabled: true }
        ]
      })
      const props = createProps(createEntry({ provider: deepseekProvider }))
      render(<WebSearchProviderSetting {...props} />)

      fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), {
        target: { value: 'draft-key' }
      })
      fireEvent.click(screen.getByRole('button', { name: 'settings.tool.websearch.sync_provider_api_keys' }))

      await waitFor(() => {
        expect(ipcRequestMock).toHaveBeenCalledExactlyOnceWith('web_search.sync_deepseek_keys')
        expect(props.onSetApiKeys).not.toHaveBeenCalled()
      })
      expect(screen.getByLabelText('settings.provider.api_key.label')).toHaveValue('')
      expect(toast.success).toHaveBeenCalledWith('settings.tool.websearch.sync_provider_api_keys_success')
    })

    it('keeps the draft when saving the synced keys fails', async () => {
      MockUseDataApiUtils.mockQueryData('/providers/:providerId/api-keys', {
        keys: [{ id: 'k1', hasKey: true, maskedKey: '••••••••', isEnabled: true }]
      })
      const props = createProps(createEntry({ provider: deepseekProvider }))
      ipcRequestMock.mockRejectedValueOnce(new Error('persist failed'))
      render(<WebSearchProviderSetting {...props} />)

      fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), {
        target: { value: 'draft-key' }
      })
      fireEvent.click(screen.getByRole('button', { name: 'settings.tool.websearch.sync_provider_api_keys' }))

      await waitFor(() => {
        expect(toast.error).toHaveBeenCalledWith('settings.tool.websearch.errors.save_failed')
      })
      expect(screen.getByLabelText('settings.provider.api_key.label')).toHaveValue('draft-key')
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('hides the sync button when the model provider has no enabled keys', () => {
      MockUseDataApiUtils.mockQueryData('/providers/:providerId/api-keys', { keys: [] })
      render(<WebSearchProviderSetting {...createProps(createEntry({ provider: deepseekProvider }))} />)

      expect(screen.getByLabelText('settings.provider.api_key.label')).toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'settings.tool.websearch.sync_provider_api_keys' })
      ).not.toBeInTheDocument()
    })

    it('does not offer sync for providers without a matching model provider', () => {
      MockUseDataApiUtils.mockQueryData('/providers/:providerId/api-keys', {
        keys: [{ id: 'k1', hasKey: true, maskedKey: '••••••••', isEnabled: true }]
      })
      render(<WebSearchProviderSetting {...createProps()} />)

      expect(
        screen.queryByRole('button', { name: 'settings.tool.websearch.sync_provider_api_keys' })
      ).not.toBeInTheDocument()
    })
  })

  it('enables the basic auth password when a username is present and persists credentials', async () => {
    const searxngProvider: WebSearchProvider = {
      id: 'searxng',
      name: 'SearXNG',
      type: 'api',
      apiKeys: [],
      capabilities: [{ feature: 'searchKeywords' as const, apiHost: 'https://search.example.com' }],
      engines: [],
      basicAuthUsername: '',
      basicAuthPassword: ''
    }
    const props = createProps(createEntry({ provider: searxngProvider }))
    render(<WebSearchProviderSetting {...props} />)

    const password = screen.getByLabelText('settings.provider.basic_auth.password.label')
    expect(password).toBeDisabled()

    fireEvent.change(screen.getByLabelText('settings.provider.basic_auth.user_name.label'), {
      target: { value: ' user ' }
    })
    expect(password).toBeEnabled()
    fireEvent.change(password, {
      target: { value: ' pass ' }
    })
    fireEvent.blur(password)

    await waitFor(() => {
      expect(props.onSetBasicAuth).toHaveBeenCalledWith('searxng', { username: 'user', password: 'pass' })
    })
  })

  it.each(['password', 'user_name'])('retains saved Basic Auth after undoing %s', (action) => {
    const provider: WebSearchProvider = {
      id: 'searxng',
      name: 'SearXNG',
      type: 'api',
      apiKeys: [],
      capabilities: [{ feature: 'searchKeywords', apiHost: 'https://search.example.com' }],
      engines: [],
      basicAuthUsername: 'user',
      basicAuthPassword: '••••••••'
    }
    const props = createProps(createEntry({ provider }))
    render(<WebSearchProviderSetting {...props} />)
    const input = screen.getByLabelText('settings.provider.basic_auth.' + action + '.label')
    fireEvent.change(input, { target: { value: 'temporary' } })
    fireEvent.change(input, { target: { value: action === 'password' ? '' : 'user' } })
    fireEvent.blur(input)
    fireEvent.click(screen.getByRole('button', { name: 'settings.tool.websearch.check' }))
    expect(props.onSetBasicAuth).not.toHaveBeenCalled()
    expect(props.onUpdateProvider).not.toHaveBeenCalled()
  })
  it.each(['', 'next', 'clear'])('clears saved Basic Auth for %s', async (action) => {
    const provider: WebSearchProvider = {
      id: 'searxng',
      name: 'SearXNG',
      type: 'api',
      apiKeys: [],
      capabilities: [{ feature: 'searchKeywords', apiHost: 'https://search.example.com' }],
      engines: [],
      basicAuthUsername: 'user',
      basicAuthPassword: '••••••••'
    }
    const props = createProps(createEntry({ provider }))
    render(<WebSearchProviderSetting {...props} />)
    if (action === 'clear') fireEvent.click(screen.getByRole('button', { name: 'settings.vault.clear' }))
    else {
      const input = screen.getByLabelText('settings.provider.basic_auth.user_name.label')
      fireEvent.change(input, { target: { value: action } })
      fireEvent.blur(input)
    }
    await waitFor(() =>
      expect(props.onSetBasicAuth).toHaveBeenCalledWith('searxng', {
        username: action === 'clear' ? 'user' : action,
        password: null
      })
    )
  })
  it('uses the provider select as the default provider control', async () => {
    const entry = createEntry()
    const exaProvider: WebSearchProvider = {
      ...entry.provider,
      id: 'exa',
      name: 'Exa',
      capabilities: [{ feature: 'searchKeywords', apiHost: 'https://api.exa.ai' }]
    }
    const exaEntry = createEntry({ provider: exaProvider })
    const props = {
      ...createProps(entry),
      entries: [entry, exaEntry]
    }

    render(<WebSearchProviderSetting {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /^Exa logo Exa$/ }))

    await waitFor(() => {
      expect(props.onSetDefaultProvider).toHaveBeenCalledWith(exaProvider)
    })
  })

  it('persists API host changes for the active capability and checks fetchUrls providers', async () => {
    const jinaProvider: WebSearchProvider = {
      id: 'jina',
      name: 'Jina',
      type: 'api',
      apiKeys: ['key-a'],
      capabilities: [
        { feature: 'searchKeywords' as const, apiHost: 'https://s.jina.ai' },
        { feature: 'fetchUrls' as const, apiHost: 'https://r.jina.ai' }
      ],
      engines: [],
      basicAuthUsername: '',
      basicAuthPassword: ''
    }
    const props = createProps(
      createEntry({
        provider: jinaProvider,
        capability: 'fetchUrls',
        providerCapability: jinaProvider.capabilities[1]
      })
    )
    render(<WebSearchProviderSetting {...props} />)

    fireEvent.change(screen.getByPlaceholderText('settings.provider.api_host'), {
      target: { value: 'https://reader.example.com/' }
    })
    fireEvent.blur(screen.getByPlaceholderText('settings.provider.api_host'))

    await waitFor(() => {
      expect(props.onSetCapabilityApiHost).toHaveBeenCalledWith('jina', 'fetchUrls', 'https://reader.example.com')
    })

    fireEvent.click(screen.getByRole('button', { name: 'settings.tool.websearch.check' }))

    await waitFor(() => {
      expect(ipcRequestMock).toHaveBeenCalledWith('web_search.fetch_urls', {
        providerId: 'jina',
        urls: ['https://example.com']
      })
    })
  })

  it('does not overwrite externally added API keys when unchanged inline input blurs', async () => {
    const props = createProps()
    const { rerender } = render(<WebSearchProviderSetting {...props} />)

    const updatedEntry = createEntry({
      provider: {
        ...props.entry.provider,
        apiKeys: ['key-a', 'key-b']
      }
    })
    rerender(<WebSearchProviderSetting {...props} entry={updatedEntry} />)
    fireEvent.blur(screen.getByLabelText('settings.provider.api_key.label'))

    expect(props.onSetApiKeys).not.toHaveBeenCalled()
    expect(screen.getByLabelText('settings.provider.api_key.label')).toHaveValue('key-a, key-b')
  })

  it('keeps dirty inline API key drafts when provider updates externally', () => {
    const props = createProps()
    const { rerender } = render(<WebSearchProviderSetting {...props} />)

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), {
      target: { value: 'draft-key' }
    })

    const updatedEntry = createEntry({
      provider: {
        ...props.entry.provider,
        apiKeys: ['external-key']
      }
    })
    rerender(<WebSearchProviderSetting {...props} entry={updatedEntry} />)

    expect(screen.getByLabelText('settings.provider.api_key.label')).toHaveValue('draft-key')
  })

  it('saves dirty drafts before checking and stops the check when persistence fails', async () => {
    const props = createProps()
    props.onUpdateProvider.mockRejectedValueOnce(new Error('persist failed'))
    render(<WebSearchProviderSetting {...props} />)

    fireEvent.change(screen.getByLabelText('settings.provider.api_key.label'), {
      target: { value: 'key-b' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'settings.tool.websearch.check' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.tool.websearch.errors.save_failed')
    })
    expect(ipcRequestMock).not.toHaveBeenCalled()
  })

  it('preserves consecutive backslashes when reopening Crawl4AI key management without editing (#29407)', async () => {
    const crawl4aiProvider: WebSearchProvider = {
      id: 'crawl4ai',
      name: 'Crawl4AI',
      type: 'api',
      apiKeys: [],
      capabilities: [{ feature: 'fetchUrls' as const, apiHost: 'http://localhost:11235' }],
      engines: [],
      basicAuthUsername: '',
      basicAuthPassword: ''
    }
    const baseEntry = createEntry({
      provider: crawl4aiProvider,
      capability: 'fetchUrls',
      providerCapability: crawl4aiProvider.capabilities[0]
    })
    const props = createProps(baseEntry)
    const { rerender } = render(<WebSearchProviderSetting {...props} />)

    const updatedEntry = createEntry({
      provider: {
        ...crawl4aiProvider,
        apiKeys: ['AA\\\\BB']
      },
      capability: 'fetchUrls',
      providerCapability: crawl4aiProvider.capabilities[0]
    })
    rerender(<WebSearchProviderSetting {...props} entry={updatedEntry} entries={[updatedEntry]} />)

    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api.key.list.open' }))
    fireEvent.blur(screen.getByLabelText('settings.provider.api_key.label'))

    await waitFor(() => {
      expect(screen.getByLabelText('settings.provider.api_key.label')).toHaveValue('AA\\\\\\\\BB')
    })
    expect(props.onSetApiKeys).not.toHaveBeenCalled()
  })

  it('keeps keys containing trailing backslashes or commas clean when reopening key list or checking', async () => {
    const props = createProps(
      createEntry({
        provider: {
          ...createEntry().provider,
          apiKeys: ['key\\', 'AA,BB', 'AA\\\\BB']
        }
      })
    )
    render(<WebSearchProviderSetting {...props} />)

    fireEvent.click(screen.getByRole('button', { name: 'settings.provider.api.key.list.open' }))
    fireEvent.blur(screen.getByLabelText('settings.provider.api_key.label'))
    fireEvent.click(screen.getByRole('button', { name: 'settings.tool.websearch.check' }))

    await waitFor(() => {
      expect(ipcRequestMock).toHaveBeenCalled()
    })
    expect(props.onSetApiKeys).not.toHaveBeenCalled()
    expect(props.onUpdateProvider).not.toHaveBeenCalled()
  })
})

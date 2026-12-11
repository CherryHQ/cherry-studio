import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type * as ReactI18next from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'

import type * as WebSearchApiKeyListHook from '../hooks/useWebSearchApiKeyList'
import WebSearchSettings from '../WebSearchSettings'

const ipcRequestMock = vi.hoisted(() => vi.fn())
const mocks = vi.hoisted(() => ({
  useWebSearchApiKeyList: vi.fn()
}))

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactI18next>()

  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key })
  }
})

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn()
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
    Alert: ({ children, message, ...props }: React.HTMLAttributes<HTMLDivElement> & { message?: React.ReactNode }) => (
      <div role="alert" {...props}>
        {message}
        {children}
      </div>
    ),
    Badge: ({ children, ...props }: React.HTMLAttributes<HTMLSpanElement>) => <span {...props}>{children}</span>,
    ButtonGroup: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
      <div role="group" {...props}>
        {children}
      </div>
    ),
    Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button type="button" {...props}>
        {children}
      </button>
    ),
    Flex: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    InfoTooltip: ({ children }: React.HTMLAttributes<HTMLDivElement>) => <>{children}</>,
    Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
    Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) => (
      <label {...props}>{children}</label>
    ),
    MenuDivider: (props: React.HTMLAttributes<HTMLDivElement>) => <div role="separator" {...props} />,
    MenuItem: ({
      label,
      icon,
      suffix,
      active,
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
      label: string
      icon?: React.ReactNode
      suffix?: React.ReactNode
      active?: boolean
    }) => (
      <button type="button" data-active={active || undefined} {...props}>
        {icon}
        {label}
        {suffix}
      </button>
    ),
    MenuList: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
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
      void size
      void variant
      return (
        <button type="button" {...props}>
          {children}
        </button>
      )
    },
    SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
    Switch: ({
      checked,
      onCheckedChange,
      ...props
    }: Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
      checked?: boolean
      onCheckedChange?: (checked: boolean) => void
    }) => (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onCheckedChange?.(!checked)}
        {...props}
      />
    ),
    Textarea: {
      Input: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />
    },
    Tooltip: ({ children }: React.HTMLAttributes<HTMLDivElement>) => <>{children}</>
  }
})

vi.mock('../components/WebSearchProviderLogo', () => ({
  default: ({ providerName }: { providerName: string }) => <span aria-label={`${providerName} logo`} />
}))

vi.mock('../hooks/useWebSearchApiKeyList', async (importOriginal) => ({
  ...(await importOriginal<typeof WebSearchApiKeyListHook>()),
  useWebSearchApiKeyList: (...args: unknown[]) => mocks.useWebSearchApiKeyList(...args)
}))

describe('WebSearchSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    ipcRequestMock.mockResolvedValue({ results: [] })
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.model_tools_preferred', true)
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.provider_overrides', {})
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_search_keywords_provider', 'tavily')
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.default_fetch_urls_provider', 'fetch')
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.exclude_domains', [])
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.max_results', 5)
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.compression.method', 'none')
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.compression.cutoff_limit', 2000)
    mocks.useWebSearchApiKeyList.mockReturnValue({
      provider: undefined,
      keys: [],
      displayItems: [],
      hasPendingNewKey: false,
      addPendingKey: vi.fn(),
      updateListItem: vi.fn(),
      removeListItem: vi.fn()
    })
  })

  const getKeywordProviderSection = () => screen.getByRole('region', { name: 'settings.tool.websearch.keyword_search' })
  const getFetchProviderSection = () =>
    screen.getByRole('region', { name: 'settings.tool.websearch.fetch_urls_provider' })
  const openConfiguration = (section: HTMLElement) => {
    const trigger = within(section).queryByRole('button', { name: /^marketplace\.configure / })
    if (trigger) fireEvent.click(trigger)
    return section
  }
  const getAdvancedSettingsTrigger = () =>
    within(getKeywordProviderSection()).getByRole('button', { name: 'settings.tool.websearch.search_result_settings' })
  const openAdvancedSettings = () => {
    openConfiguration(getKeywordProviderSection())
    const trigger = getAdvancedSettingsTrigger()
    if (trigger.getAttribute('aria-expanded') !== 'true') {
      fireEvent.click(trigger)
    }
  }

  it('reveals search result settings inside the keyword search configuration', () => {
    render(<WebSearchSettings />)

    const keywordProviderSection = openConfiguration(getKeywordProviderSection())
    const advancedSettingsTrigger = getAdvancedSettingsTrigger()
    const searchResultTitle = within(keywordProviderSection).getByText(
      'settings.tool.websearch.search_max_result.label'
    )
    const blacklistTitle = within(keywordProviderSection).getByText('settings.tool.websearch.blacklist')
    const compressionControl = within(keywordProviderSection).getByRole('radiogroup', {
      name: 'settings.tool.websearch.compression.method.label',
      hidden: true
    })

    expect(advancedSettingsTrigger).toHaveAttribute('aria-expanded', 'false')
    expect(searchResultTitle).not.toBeVisible()
    expect(compressionControl).not.toBeVisible()
    expect(blacklistTitle).not.toBeVisible()

    fireEvent.click(advancedSettingsTrigger)

    expect(advancedSettingsTrigger).toHaveAttribute('aria-expanded', 'true')
    expect(searchResultTitle).toBeVisible()
    expect(compressionControl).toBeVisible()
    expect(blacklistTitle).toBeVisible()
  })

  it('keeps provider controls associated with their own settings tab', () => {
    render(
      <>
        <section aria-label="First settings tab">
          <WebSearchSettings />
        </section>
        <section aria-label="Second settings tab">
          <WebSearchSettings />
        </section>
      </>
    )
    const first = screen.getByRole('region', { name: 'First settings tab' })
    const second = screen.getByRole('region', { name: 'Second settings tab' })
    const firstButton = within(first).getAllByRole('button', { name: /marketplace.configure/ })[0]
    fireEvent.click(firstButton)
    first.hidden = true

    const secondTab = within(second)
    const configure = secondTab.getAllByRole('button', { name: /marketplace.configure/ })[0]
    const panel = document.getElementById(configure.getAttribute('aria-controls')!)
    expect(second).toContainElement(panel)
    expect(panel).not.toBeVisible()
    fireEvent.click(configure)
    expect(panel).toBeVisible()
  })

  it('persists model-native web-tool priority changes', async () => {
    render(<WebSearchSettings />)

    const prioritySwitch = screen.getByRole('switch', {
      name: 'settings.tool.websearch.model_tools_preferred.label'
    })

    fireEvent.click(prioritySwitch)

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.model_tools_preferred')).toBe(false)
    })
  })

  it('syncs clean max-result drafts from external preference changes', () => {
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    expect(screen.getByLabelText('settings.tool.websearch.search_max_result.label')).toHaveValue('5')

    MockUsePreferenceUtils.simulateExternalPreferenceChange('chat.web_search.max_results', 20)
    rerender(<WebSearchSettings />)

    expect(screen.getByLabelText('settings.tool.websearch.search_max_result.label')).toHaveValue('20')
  })

  it('keeps dirty max-result drafts when maxResults changes externally', () => {
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    fireEvent.change(screen.getByLabelText('settings.tool.websearch.search_max_result.label'), {
      target: { value: '10' }
    })
    expect(screen.getByLabelText('settings.tool.websearch.search_max_result.label')).toHaveValue('10')

    MockUsePreferenceUtils.simulateExternalPreferenceChange('chat.web_search.max_results', 20)
    rerender(<WebSearchSettings />)

    expect(screen.getByLabelText('settings.tool.websearch.search_max_result.label')).toHaveValue('10')
  })

  // The field holds its own draft while focused, so a reset that does not take the
  // focus away is undone the moment the caret leaves.
  it('resets max results even while the field has focus', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.max_results', 20)
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    await user.click(screen.getByLabelText('settings.tool.websearch.search_max_result.label'))
    await user.click(screen.getByLabelText('common.reset'))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.max_results')).toBe(5)
    })
    rerender(<WebSearchSettings />)

    await user.tab()

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.max_results')).toBe(5)
    })
  })

  it('marks max-result drafts clean after a successful commit', async () => {
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    fireEvent.change(screen.getByLabelText('settings.tool.websearch.search_max_result.label'), {
      target: { value: '10' }
    })
    fireEvent.blur(screen.getByLabelText('settings.tool.websearch.search_max_result.label'))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.max_results')).toBe(10)
    })

    MockUsePreferenceUtils.simulateExternalPreferenceChange('chat.web_search.max_results', 20)
    rerender(<WebSearchSettings />)

    await waitFor(() => {
      expect(screen.getByLabelText('settings.tool.websearch.search_max_result.label')).toHaveValue('20')
    })
  })

  it.each([
    ['1000', 100],
    ['3.9', 3],
    ['-3', 1]
  ])('normalizes max-result draft %s to %s on commit', async (value, expected) => {
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    fireEvent.change(screen.getByLabelText('settings.tool.websearch.search_max_result.label'), {
      target: { value }
    })
    fireEvent.blur(screen.getByLabelText('settings.tool.websearch.search_max_result.label'))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.max_results')).toBe(expected)
    })

    // The mocked preference hook does not re-render on write, so the field is
    // re-read explicitly to check what it now shows.
    rerender(<WebSearchSettings />)
    expect(screen.getByLabelText('settings.tool.websearch.search_max_result.label')).toHaveValue(String(expected))
  })

  // Filtering the offending characters out instead would rewrite what was
  // pasted: "abc" would reset the setting to 1.
  it('rejects a non-numeric pasted max-result draft and keeps the saved value', async () => {
    render(<WebSearchSettings />)
    openAdvancedSettings()

    const field = screen.getByLabelText('settings.tool.websearch.search_max_result.label')
    const saved = MockUsePreferenceUtils.getPreferenceValue('chat.web_search.max_results')

    fireEvent.change(field, { target: { value: 'abc' } })
    fireEvent.blur(field)

    expect(field).toHaveValue(String(saved))
    expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.max_results')).toBe(saved)
  })

  it('resets max results to the default value when customized', async () => {
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    expect(screen.queryByRole('button', { name: 'common.reset' })).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('settings.tool.websearch.search_max_result.label'), {
      target: { value: '10' }
    })
    fireEvent.blur(screen.getByLabelText('settings.tool.websearch.search_max_result.label'))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.max_results')).toBe(10)
    })

    rerender(<WebSearchSettings />)
    fireEvent.click(screen.getByRole('button', { name: 'common.reset' }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.max_results')).toBe(5)
    })

    rerender(<WebSearchSettings />)
    expect(screen.getByLabelText('settings.tool.websearch.search_max_result.label')).toHaveValue('5')
  })

  it('syncs clean blacklist drafts from external preference changes', () => {
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    const textarea = screen.getByLabelText('settings.tool.websearch.blacklist')
    expect(textarea).toHaveValue('')

    MockUsePreferenceUtils.simulateExternalPreferenceChange('chat.web_search.exclude_domains', [
      'https://example.com/*'
    ])
    rerender(<WebSearchSettings />)

    expect(screen.getByLabelText('settings.tool.websearch.blacklist')).toHaveValue('https://example.com/*')
  })

  it('keeps dirty blacklist drafts when excludeDomains changes externally', () => {
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    fireEvent.change(screen.getByLabelText('settings.tool.websearch.blacklist'), {
      target: { value: 'https://draft.example/*' }
    })

    MockUsePreferenceUtils.simulateExternalPreferenceChange('chat.web_search.exclude_domains', [
      'https://external.example/*'
    ])
    rerender(<WebSearchSettings />)

    expect(screen.getByLabelText('settings.tool.websearch.blacklist')).toHaveValue('https://draft.example/*')
  })

  it('marks blacklist drafts clean after a successful save', async () => {
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    fireEvent.change(screen.getByLabelText('settings.tool.websearch.blacklist'), {
      target: { value: 'https://saved.example/*' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.exclude_domains')).toEqual([
        'https://saved.example/*'
      ])
    })

    MockUsePreferenceUtils.simulateExternalPreferenceChange('chat.web_search.exclude_domains', [
      'https://external.example/*'
    ])
    rerender(<WebSearchSettings />)

    expect(screen.getByLabelText('settings.tool.websearch.blacklist')).toHaveValue('https://external.example/*')
  })

  it('saves default cutoff limit when cutoff input is cleared', async () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.compression.method', 'cutoff')
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.compression.cutoff_limit', 5000)
    render(<WebSearchSettings />)
    openAdvancedSettings()

    fireEvent.change(screen.getByPlaceholderText('settings.tool.websearch.compression.cutoff.limit.placeholder'), {
      target: { value: '' }
    })

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.compression.cutoff_limit')).toBe(2000)
    })
  })

  it('saves positive cutoff limit input values', async () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.compression.method', 'cutoff')
    render(<WebSearchSettings />)
    openAdvancedSettings()

    fireEvent.change(screen.getByPlaceholderText('settings.tool.websearch.compression.cutoff.limit.placeholder'), {
      target: { value: '3500' }
    })

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.compression.cutoff_limit')).toBe(3500)
    })
  })

  it('ignores invalid cutoff limit input values', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.compression.method', 'cutoff')
    MockUsePreferenceUtils.setPreferenceValue('chat.web_search.compression.cutoff_limit', 5000)
    render(<WebSearchSettings />)
    openAdvancedSettings()

    const input = screen.getByPlaceholderText('settings.tool.websearch.compression.cutoff.limit.placeholder')
    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.change(input, { target: { value: '0' } })
    fireEvent.change(input, { target: { value: '-1' } })

    expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.compression.cutoff_limit')).toBe(5000)
  })

  it('switches compression methods using flat options', async () => {
    const { rerender } = render(<WebSearchSettings />)
    openAdvancedSettings()

    const methodControl = screen.getByRole('radiogroup', {
      name: 'settings.tool.websearch.compression.method.label'
    })
    expect(
      within(methodControl).getByRole('radio', { name: 'settings.tool.websearch.compression.method.none' })
    ).toBeChecked()
    const cutoff = screen.getByPlaceholderText('settings.tool.websearch.compression.cutoff.limit.placeholder')
    expect(cutoff).toBeDisabled()

    fireEvent.click(
      within(methodControl).getByRole('radio', { name: 'settings.tool.websearch.compression.method.cutoff' })
    )

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.compression.method')).toBe('cutoff')
    })
    rerender(<WebSearchSettings />)

    expect(screen.getByRole('radio', { name: 'settings.tool.websearch.compression.method.cutoff' })).toBeChecked()
    expect(cutoff).toBeEnabled()
  })

  it('uses the selected keyword provider as the default', async () => {
    const { rerender } = render(<WebSearchSettings />)

    const section = openConfiguration(getKeywordProviderSection())
    fireEvent.click(within(section).getByRole('button', { name: /^Exa logo Exa$/ }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.default_search_keywords_provider')).toBe('exa')
    })
    rerender(<WebSearchSettings />)

    const updatedSection = getKeywordProviderSection()

    expect(within(updatedSection).getAllByText('Exa').length).toBeGreaterThan(0)

    expect(within(updatedSection).getByRole('button', { name: 'settings.tool.websearch.check' })).not.toBeDisabled()
  })

  it('saves API key drafts before checking keyword providers', async () => {
    render(<WebSearchSettings />)

    const section = openConfiguration(getKeywordProviderSection())
    fireEvent.change(within(section).getByPlaceholderText('settings.provider.api_key.label'), {
      target: { value: 'tavily-key' }
    })
    fireEvent.click(within(section).getByRole('button', { name: 'settings.tool.websearch.check' }))

    await waitFor(() => {
      expect(ipcRequestMock).toHaveBeenCalledWith('web_search.search_keywords', {
        providerId: 'tavily',
        keywords: ['Cherry Studio']
      })
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.provider_overrides')).toMatchObject({
      tavily: { apiKeys: ['tavily-key'] }
    })
    expect(toast.success).toHaveBeenCalledWith('settings.tool.websearch.check_success')
  })

  it('keeps local API key drafts when provider overrides change externally', () => {
    const { rerender } = render(<WebSearchSettings />)

    const section = openConfiguration(getKeywordProviderSection())
    fireEvent.change(within(section).getByPlaceholderText('settings.provider.api_key.label'), {
      target: { value: 'draft-tavily-key' }
    })

    MockUsePreferenceUtils.simulateExternalPreferenceChange('chat.web_search.provider_overrides', {
      zhipu: { apiKeys: ['zhipu-key'] }
    })
    rerender(<WebSearchSettings />)

    expect(within(getKeywordProviderSection()).getByPlaceholderText('settings.provider.api_key.label')).toHaveValue(
      'draft-tavily-key'
    )
  })

  it('checks the active fetchUrls capability with the fixed URL probe', async () => {
    const { rerender } = render(<WebSearchSettings />)

    const section = openConfiguration(getFetchProviderSection())
    fireEvent.click(within(section).getByRole('button', { name: /Jina/ }))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.web_search.default_fetch_urls_provider')).toBe('jina')
    })
    rerender(<WebSearchSettings />)
    fireEvent.click(within(getFetchProviderSection()).getByRole('button', { name: 'settings.tool.websearch.check' }))

    await waitFor(() => {
      expect(ipcRequestMock).toHaveBeenCalledWith('web_search.fetch_urls', {
        providerId: 'jina',
        urls: ['https://example.com']
      })
    })
    expect(ipcRequestMock).not.toHaveBeenCalledWith('web_search.search_keywords', expect.anything())
  })

  it('shows a failed check toast when the IPC request rejects', async () => {
    ipcRequestMock.mockRejectedValue(new Error('check failed'))

    render(<WebSearchSettings />)

    const section = openConfiguration(getKeywordProviderSection())
    fireEvent.click(within(section).getByRole('button', { name: 'settings.tool.websearch.check' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.tool.websearch.check_failed: check failed')
    })
  })

  it('does not check the provider when saving drafts before the check fails', async () => {
    MockUsePreferenceUtils.mockPreferenceError('chat.web_search.provider_overrides', new Error('persist failed'))

    render(<WebSearchSettings />)

    const section = openConfiguration(getKeywordProviderSection())
    fireEvent.change(within(section).getByPlaceholderText('settings.provider.api_key.label'), {
      target: { value: 'tavily-key' }
    })
    fireEvent.click(within(section).getByRole('button', { name: 'settings.tool.websearch.check' }))

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('settings.tool.websearch.errors.save_failed')
    })
    expect(ipcRequestMock).not.toHaveBeenCalled()
  })

  it('keeps an unsaved credential editable after switching to another configuration and back', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.mockPreferenceError('chat.web_search.provider_overrides', new Error('persist failed'))
    render(<WebSearchSettings />)

    const keywordSection = getKeywordProviderSection()
    const fetchSection = getFetchProviderSection()
    await user.click(within(keywordSection).getByRole('button', { name: /^marketplace\.configure / }))
    const apiKey = within(keywordSection).getByLabelText('settings.provider.api_key.label')
    await user.type(apiKey, 'local-draft')

    await user.click(within(fetchSection).getByRole('button', { name: /^marketplace\.configure / }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.tool.websearch.errors.save_failed'))
    expect(apiKey).not.toBeVisible()

    await user.click(within(keywordSection).getByRole('button', { name: /^marketplace\.configure / }))
    expect(apiKey).toBeVisible()
    expect(apiKey).toHaveValue('local-draft')
    expect(within(fetchSection).queryByRole('button', { name: /^common\.collapse / })).not.toBeInTheDocument()
  })

  it('shows a configuration warning only while the selected provider is missing required settings', () => {
    const { rerender } = render(<WebSearchSettings />)
    const warning = 'settings.tool.websearch.needs_configuration'

    expect(within(getKeywordProviderSection()).getByText(warning)).toBeVisible()
    expect(within(getFetchProviderSection()).queryByText(warning)).not.toBeInTheDocument()

    MockUsePreferenceUtils.simulateExternalPreferenceChange('chat.web_search.provider_overrides', {
      tavily: { apiKeys: ['saved-key'] }
    })
    rerender(<WebSearchSettings />)

    expect(within(getKeywordProviderSection()).queryByText(warning)).not.toBeInTheDocument()
  })

  it('shows a fallback instead of throwing when the API key list provider is missing', async () => {
    const { WebSearchApiKeyList } = await import('../components/WebSearchApiKeyList')

    expect(() => render(<WebSearchApiKeyList providerId={'missing-provider' as any} />)).not.toThrow()
    expect(screen.getByText('error.no_api_key')).toBeInTheDocument()
  })
})

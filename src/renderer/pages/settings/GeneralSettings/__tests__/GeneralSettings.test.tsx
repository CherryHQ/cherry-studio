vi.mock('@renderer/components/cherryCloud/useCherryCloudModelSelectorData', () => ({
  useCherryCloudModelSelectorData: () => mockUseModelSelectorData()
}))
vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', async () => {
  const selector = await import('@renderer/components/ModelSelector')
  return {
    CherryCloudModelSelector: selector.ModelSelector
  }
})

import { mockUsePreference, MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ButtonHTMLAttributes, HTMLAttributes, InputHTMLAttributes, ReactNode } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import type { UniqueModelId } from '@shared/data/types/model'

import GeneralSettings from '../GeneralSettings'

const mockUseModelSelectorData = vi.fn(() => ({
  resolvedSelectedModelIds: [] as UniqueModelId[],
  isLoading: false,
  modelsError: undefined as Error | undefined,
  providersError: undefined as Error | undefined,
  cloudAvailabilityReady: true,
  cloudAvailabilityError: undefined as Error | undefined
}))
const defaultPreferenceImplementation = mockUsePreference.getMockImplementation()!
const { ipcRequestMock, translationSpy } = vi.hoisted(() => ({ ipcRequestMock: vi.fn(), translationSpy: vi.fn() }))
const i18nMock = vi.hoisted(() => ({
  language: 'zh-CN',
  resolvedLanguage: 'zh-CN',
  changeLanguage: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@renderer/i18n/resolver', () => ({ default: i18nMock }))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: { address?: string; route?: string }) => {
      translationSpy(key, options)
      const translations: Record<string, string> = {
        'settings.developer.cdp.title': 'Local automation (CDP)',
        'settings.developer.cdp.description': `Local tools can connect at ${options?.address}. Requires a restart.`,
        'settings.developer.cdp.port': 'CDP port',
        'settings.developer.cdp.invalid_port': 'Enter a whole-number port from 1 to 65534.',
        'settings.developer.enable_developer_mode': 'Developer mode'
      }
      if (key === 'settings.proxy.test.success' && options?.route === 'settings.proxy.test.route.fallback')
        return key + ': ' + options.route
      return translations[key] ?? key
    }
  })
}))

vi.mock('@renderer/hooks/useTheme', () => ({
  useTheme: () => ({ theme: 'light' })
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({ setTimeoutTimer: vi.fn() })
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequestMock }
}))

vi.mock('@renderer/components/ModelSelector', async () => {
  const selection = await import('@renderer/components/ModelSelector/selection')
  return {
    ModelSelector: ({ trigger }: { trigger: ReactNode }) => trigger,
    countStaleSelectedModelIds: selection.countStaleSelectedModelIds,
    hasStaleSelectedModelIds: selection.hasStaleSelectedModelIds,
    useModelSelectorData: () => mockUseModelSelectorData()
  }
})

vi.mock('../ContextManagementSettings', () => ({
  ContextManagementSettings: () => (
    <section>
      <h2>settings.models.context_management.title</h2>
    </section>
  )
}))

vi.mock('@renderer/components/SettingsPrimitives', () => ({
  SettingDivider: () => <hr />,
  SettingDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  SettingGroup: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingRow: ({ children, ...props }: HTMLAttributes<HTMLDivElement>) => (
    <div data-testid="setting-row" {...props}>
      {children}
    </div>
  ),
  SettingRowTitle: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  SettingsContentColumn: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  SettingsPageHeader: ({ title }: { title: ReactNode }) => <h1>{title}</h1>,
  SettingTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>
}))

vi.mock('@renderer/services/popup', () => ({
  popup: { confirm: vi.fn() }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: vi.fn() }
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const { InputNumber, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } =
    await importOriginal<typeof CherryStudioUi>()
  return {
    HelpTooltip: () => null,

    Button: ({ children, loading, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean }) => (
      <button type="button" data-loading={loading || undefined} {...props}>
        {children}
      </button>
    ),
    Flex: ({ children, ...props }: HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    InfoTooltip: () => null,
    Combobox: ({
      options,
      value,
      onChange,
      'aria-label': ariaLabel
    }: {
      options: { value: string; label: string }[]
      value?: string | string[]
      onChange?: (value: string | string[]) => void
      'aria-label'?: string
    }) => (
      <select
        aria-label={ariaLabel}
        value={Array.isArray(value) ? (value[0] ?? '') : (value ?? '')}
        onChange={(event) => onChange?.(event.target.value)}>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    ),
    Input: (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
    InputNumber,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Switch: ({
      checked,
      onCheckedChange,
      ...props
    }: ButtonHTMLAttributes<HTMLButtonElement> & {
      checked?: boolean
      onCheckedChange?: (checked: boolean) => void
    }) => (
      <button type="button" role="switch" aria-checked={checked} onClick={() => onCheckedChange?.(!checked)} {...props}>
        switch
      </button>
    )
  }
})

const requestedRoutes = () => vi.mocked(window.api.ipcApi.request).mock.calls.map(([route]) => route)

beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('GeneralSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    i18nMock.language = 'zh-CN'
    i18nMock.resolvedLanguage = 'zh-CN'
    mockUsePreference.mockImplementation(defaultPreferenceImplementation)
    mockUseModelSelectorData.mockReturnValue({
      resolvedSelectedModelIds: [],
      isLoading: false,
      modelsError: undefined,
      providersError: undefined,
      cloudAvailabilityReady: true,
      cloudAvailabilityError: undefined
    })
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'BootConfig.app.remote_debugging.enabled': false,
      'BootConfig.app.remote_debugging.port': 9222,
      'app.developer_mode.enabled': false,
      'app.tray.enabled': true,
      'app.tray.on_close': true,
      'app.tray.on_launch': true,
      'feature.quick_assistant.click_tray_to_show': true
    })
    mockUseModelSelectorData.mockReset()
    ipcRequestMock.mockReset()
    ipcRequestMock.mockResolvedValue({
      target: 'https://www.gstatic.com/generate_204',
      route: 'proxy',
      success: true
    })
  })

  it('describes successful PAC fallback as automatic routing rather than certified proxy use', async () => {
    ipcRequestMock.mockResolvedValue({
      target: 'https://www.gstatic.com/generate_204',
      route: 'fallback',
      success: true
    })
    const user = userEvent.setup()
    render(<GeneralSettings />)
    await user.click(screen.getByRole('button', { name: 'settings.proxy.test.action' }))
    expect(
      await screen.findByText('settings.proxy.test.success: settings.proxy.test.route.fallback')
    ).toBeInTheDocument()
  })

  it('turns off prompt prediction from its General search result', async () => {
    const { entries } = await import('../general.search')
    const entry = entries.find(({ titleKey }) => titleKey === 'agent.input.suggestions.label')
    MockUsePreferenceUtils.setPreferenceValue('agent.input.suggestions.enabled', true)
    render(<GeneralSettings />)
    const row = document.getElementById(`setting-general-${entry?.anchorId}`)
    expect(row).toBeVisible()
    const toggle = within(row!).getByRole('switch', { name: 'agent.input.suggestions.label' })
    expect(toggle).toBeChecked()
    await userEvent.setup().click(toggle)
    expect(MockUsePreferenceUtils.getPreferenceValue('agent.input.suggestions.enabled')).toBe(false)
  })

  it('opens developer tools from its search target in General with developer mode off', async () => {
    const user = userEvent.setup()
    const { entries } = await import('../general.search')
    render(<GeneralSettings />)

    const actionRow = (anchorId: string) => {
      expect(entries).toContainEqual(
        expect.objectContaining({ anchorId, groupKey: 'settings.general.sections.developer' })
      )
      const row = document.getElementById(`setting-general-${anchorId}`)
      expect(row).toBeVisible()
      return within(row!)
    }
    await user.click(actionRow('debug-tools').getByRole('button', { name: 'settings.about.debug.open' }))
    expect(ipcRequestMock).toHaveBeenCalledWith('system.toggle_dev_tools')
  })

  it('only exposes local automation after developer mode is enabled', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<GeneralSettings />)
    expect(screen.queryByRole('switch', { name: 'Local automation (CDP)' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('CDP port')).not.toBeInTheDocument()
    await user.click(screen.getByRole('switch', { name: 'Developer mode' }))
    await waitFor(() => expect(MockUsePreferenceUtils.getPreferenceValue('app.developer_mode.enabled')).toBe(true))
    rerender(<GeneralSettings />)
    expect(screen.getByRole('switch', { name: 'Local automation (CDP)' })).toBeInTheDocument()
    expect(screen.getByLabelText('CDP port')).toBeInTheDocument()
  })

  it.each(['0', '-1', '65535', '9222.9', ''])(
    'rejects invalid port %j without changing the saved endpoint',
    async (value) => {
      MockUsePreferenceUtils.setMultiplePreferenceValues({
        'app.developer_mode.enabled': true,
        'BootConfig.app.remote_debugging.enabled': true,
        'BootConfig.app.remote_debugging.port': 9342
      })
      const user = userEvent.setup()
      render(<GeneralSettings />)
      const port = screen.getByRole('spinbutton', { name: 'CDP port' })

      await user.clear(port)
      if (value) await user.type(port, value)
      await user.tab()

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Enter a whole-number port from 1 to 65534.'))
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.port']).toBe(9342)
      expect(port).toHaveValue('9342')
    }
  )

  it.each(['1', '9342', '65534'])('saves supported port %s without changing its value', async (value) => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'app.developer_mode.enabled': true,
      'BootConfig.app.remote_debugging.enabled': true
    })
    const user = userEvent.setup()
    const { rerender } = render(<GeneralSettings />)
    const port = screen.getByRole('spinbutton', { name: 'CDP port' })

    await user.clear(port)
    await user.type(port, value)
    await user.tab()

    await waitFor(() =>
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.port']).toBe(
        Number(value)
      )
    )
    rerender(<GeneralSettings />)
    expect(port).toHaveValue(value)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('saves local automation without providing or triggering an automatic restart', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({ 'app.developer_mode.enabled': true })
    const user = userEvent.setup()
    render(<GeneralSettings />)
    const toggle = screen.getByRole('switch', { name: 'Local automation (CDP)' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText(/127\.0\.0\.1:9222/)).toBeInTheDocument()
    await user.click(toggle)
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.enabled']).toBe(true)
    )
    expect(requestedRoutes()).not.toContain('app.relaunch')
    expect(screen.queryByRole('button', { name: /restart/i })).not.toBeInTheDocument()
  })

  it('can persist disabling local automation for the next launch', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'app.developer_mode.enabled': true,
      'BootConfig.app.remote_debugging.enabled': true
    })
    const user = userEvent.setup()
    render(<GeneralSettings />)
    await user.click(screen.getByRole('switch', { name: 'Local automation (CDP)' }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.enabled']).toBe(false)
    )
    expect(requestedRoutes()).not.toContain('app.relaunch')
  })

  it('keeps the port disabled until CDP is enabled and saves a custom port on blur', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({ 'app.developer_mode.enabled': true })
    const user = userEvent.setup()
    const { rerender } = render(<GeneralSettings />)
    expect(screen.getByLabelText('CDP port')).toBeDisabled()
    await user.click(screen.getByRole('switch', { name: 'Local automation (CDP)' }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.enabled']).toBe(true)
    )
    rerender(<GeneralSettings />)
    const port = screen.getByLabelText('CDP port')
    expect(port).toBeEnabled()
    await user.clear(port)
    await user.type(port, '9342')
    await user.tab()
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.port']).toBe(9342)
    )
    rerender(<GeneralSettings />)
    expect(screen.getByText(/127\.0\.0\.1:9342/)).toBeInTheDocument()
  })

  it('disables local automation when developer mode is switched off', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'app.developer_mode.enabled': true,
      'BootConfig.app.remote_debugging.enabled': true
    })
    const user = userEvent.setup()
    const { rerender } = render(<GeneralSettings />)
    await user.click(screen.getByRole('switch', { name: 'Developer mode' }))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.enabled']).toBe(false)
      expect(MockUsePreferenceUtils.getPreferenceValue('app.developer_mode.enabled')).toBe(false)
    })
    rerender(<GeneralSettings />)
    expect(screen.queryByRole('switch', { name: 'Local automation (CDP)' })).not.toBeInTheDocument()
    expect(requestedRoutes()).not.toContain('app.relaunch')
  })

  it('prevents a pending CDP enable from racing with disabling developer mode', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({ 'app.developer_mode.enabled': true })
    let finishSave!: () => void
    const pendingSave = new Promise<void>((resolve) => {
      finishSave = resolve
    })
    mockUsePreference.mockImplementation((key, options) => {
      const [value, save] = defaultPreferenceImplementation(key, options)
      return [
        value,
        async (next) => {
          if (String(key) === 'BootConfig.app.remote_debugging.enabled') await pendingSave
          await save(next)
        }
      ]
    })
    const user = userEvent.setup()
    render(<GeneralSettings />)
    await user.click(screen.getByRole('switch', { name: 'Local automation (CDP)' }))
    expect(screen.getByRole('switch', { name: 'Developer mode' })).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'Local automation (CDP)' })).toBeDisabled()
    await user.click(screen.getByRole('switch', { name: 'Developer mode' }))
    finishSave()
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.enabled']).toBe(true)
      expect(MockUsePreferenceUtils.getPreferenceValue('app.developer_mode.enabled')).toBe(true)
      expect(screen.getByRole('switch', { name: 'Developer mode' })).toBeEnabled()
    })
    await user.click(screen.getByRole('switch', { name: 'Developer mode' }))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.enabled']).toBe(false)
      expect(MockUsePreferenceUtils.getPreferenceValue('app.developer_mode.enabled')).toBe(false)
    })
  })

  it('blocks a new CDP enable while developer mode is being disabled', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'app.developer_mode.enabled': true,
      'BootConfig.app.remote_debugging.enabled': true
    })
    let finishSave!: () => void
    const pendingSave = new Promise<void>((resolve) => {
      finishSave = resolve
    })
    mockUsePreference.mockImplementation((key, options) => {
      const [value, save] = defaultPreferenceImplementation(key, options)
      return [
        value,
        async (next) => {
          if (key === 'app.developer_mode.enabled') await pendingSave
          await save(next)
        }
      ]
    })
    const user = userEvent.setup()
    const { rerender } = render(<GeneralSettings />)
    await user.click(screen.getByRole('switch', { name: 'Developer mode' }))
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.enabled']).toBe(false)
    )
    rerender(<GeneralSettings />)
    const cdp = screen.getByRole('switch', { name: 'Local automation (CDP)' })
    expect(cdp).toBeDisabled()
    expect(screen.getByLabelText('CDP port')).toBeDisabled()
    await user.click(cdp)
    finishSave()
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('app.developer_mode.enabled')).toBe(false)
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.enabled']).toBe(false)
      expect(screen.queryByRole('switch', { name: 'Local automation (CDP)' })).not.toBeInTheDocument()
    })
  })

  it('keeps developer mode enabled and unlocks the controls when disabling CDP fails', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'app.developer_mode.enabled': true,
      'BootConfig.app.remote_debugging.enabled': true
    })
    mockUsePreference.mockImplementation((key, options) => {
      const [value, save] = defaultPreferenceImplementation(key, options)
      return [
        value,
        String(key) === 'BootConfig.app.remote_debugging.enabled'
          ? async () => {
              throw new Error('Cannot save CDP setting')
            }
          : save
      ]
    })
    const user = userEvent.setup()
    render(<GeneralSettings />)
    await user.click(screen.getByRole('switch', { name: 'Developer mode' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Cannot save CDP setting'))
    expect(MockUsePreferenceUtils.getPreferenceValue('app.developer_mode.enabled')).toBe(true)
    expect(MockUsePreferenceUtils.getAllPreferenceValues()['BootConfig.app.remote_debugging.enabled']).toBe(true)
    expect(screen.getByRole('switch', { name: 'Developer mode' })).toBeEnabled()
    expect(screen.getByRole('switch', { name: 'Local automation (CDP)' })).toBeEnabled()
  })

  it('renders model retry settings in General and persists changes', async () => {
    mockUseModelSelectorData.mockReturnValue({
      resolvedSelectedModelIds: ['openai::gpt-4o'],
      isLoading: false,
      modelsError: undefined,
      providersError: undefined,
      cloudAvailabilityReady: true,
      cloudAvailabilityError: undefined
    })
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.max_attempts': 3,
      'chat.retry.backoff_enabled': true,
      'chat.retry.fallback_model_ids': ['openai::gpt-4o'],
      'image.retry.max_attempts': 4
    })

    render(<GeneralSettings />)

    expect(screen.getByLabelText('settings.models.retry.max_attempts')).toHaveValue('3')
    expect(screen.getByLabelText('settings.models.retry.image_max_attempts')).toHaveValue('4')
    expect(screen.getByLabelText('settings.models.retry.backoff')).toBeInTheDocument()
    expect(screen.getByText('settings.models.retry.fallback_models_count')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('settings.general.retry.enabled'))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.retry.enabled')).toBe(false)
    })
  })

  it('marks persisted fallback model ids missing from the catalog as unavailable', () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.fallback_model_ids': ['openai::deleted-model']
    })

    render(<GeneralSettings />)

    const fallbackTrigger = screen.getByText('settings.models.retry.fallback_models_unavailable').closest('button')
    expect(fallbackTrigger).toBeInTheDocument()
    expect(fallbackTrigger).toHaveAttribute('aria-invalid', 'true')
  })

  it('does not mark fallback models unavailable while the model catalog is still loading', () => {
    mockUseModelSelectorData.mockReturnValue({
      resolvedSelectedModelIds: [],
      isLoading: true,
      modelsError: undefined,
      providersError: undefined,
      cloudAvailabilityReady: true,
      cloudAvailabilityError: undefined
    })
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.fallback_model_ids': ['openai::deleted-model']
    })

    render(<GeneralSettings />)

    expect(screen.getByText('settings.models.retry.fallback_models_count')).toBeInTheDocument()
    expect(screen.queryByText('settings.models.retry.fallback_models_unavailable')).not.toBeInTheDocument()
    expect(screen.getByText('settings.models.retry.fallback_models_count').closest('button')).not.toHaveAttribute(
      'aria-invalid',
      'true'
    )
  })

  it('does not mark fallback models unavailable when the model catalog request failed', () => {
    mockUseModelSelectorData.mockReturnValue({
      resolvedSelectedModelIds: [],
      isLoading: false,
      modelsError: new Error('network'),
      providersError: undefined,
      cloudAvailabilityReady: true,
      cloudAvailabilityError: undefined
    })
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.fallback_model_ids': ['openai::deleted-model']
    })

    render(<GeneralSettings />)

    expect(screen.getByText('settings.models.retry.fallback_models_count')).toBeInTheDocument()
    expect(screen.queryByText('settings.models.retry.fallback_models_unavailable')).not.toBeInTheDocument()
    expect(screen.getByText('settings.models.retry.fallback_models_count').closest('button')).not.toHaveAttribute(
      'aria-invalid',
      'true'
    )
  })

  it('does not mark fallback models unavailable when the provider catalog request failed', () => {
    mockUseModelSelectorData.mockReturnValue({
      resolvedSelectedModelIds: [],
      isLoading: false,
      modelsError: undefined,
      providersError: new Error('network'),
      cloudAvailabilityReady: true,
      cloudAvailabilityError: undefined
    })
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.fallback_model_ids': ['openai::gpt-4o']
    })

    render(<GeneralSettings />)

    expect(screen.getByText('settings.models.retry.fallback_models_count')).toBeInTheDocument()
    expect(screen.queryByText('settings.models.retry.fallback_models_unavailable')).not.toBeInTheDocument()
    expect(screen.getByText('settings.models.retry.fallback_models_count').closest('button')).not.toHaveAttribute(
      'aria-invalid',
      'true'
    )
  })

  it('defers stale fallback classification while the Cherry Cloud availability snapshot is pending', () => {
    mockUseModelSelectorData.mockReturnValue({
      resolvedSelectedModelIds: [],
      isLoading: false,
      modelsError: undefined,
      providersError: undefined,
      cloudAvailabilityReady: false,
      cloudAvailabilityError: undefined
    })
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.fallback_model_ids': ['cherryai-subscription::managed-model']
    })

    render(<GeneralSettings />)

    expect(screen.getByText('settings.models.retry.fallback_models_count')).toBeInTheDocument()
    expect(screen.queryByText('settings.models.retry.fallback_models_unavailable')).not.toBeInTheDocument()
    expect(screen.getByText('settings.models.retry.fallback_models_count').closest('button')).not.toHaveAttribute(
      'aria-invalid',
      'true'
    )
  })

  it('defers stale fallback classification when the Cherry Cloud availability sync failed', () => {
    mockUseModelSelectorData.mockReturnValue({
      resolvedSelectedModelIds: [],
      isLoading: false,
      modelsError: undefined,
      providersError: undefined,
      cloudAvailabilityReady: false,
      cloudAvailabilityError: new Error('sync failed')
    })
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.fallback_model_ids': ['cherryai-subscription::managed-model']
    })

    render(<GeneralSettings />)

    expect(screen.getByText('settings.models.retry.fallback_models_count')).toBeInTheDocument()
    expect(screen.queryByText('settings.models.retry.fallback_models_unavailable')).not.toBeInTheDocument()
  })

  it.each([
    { ready: false, error: undefined },
    { ready: false, error: new Error('sync failed') },
    { ready: true, error: new Error('refresh failed') }
  ])('still warns on known stale non-Cloud selections with Cloud state %j', ({ ready, error }) => {
    mockUseModelSelectorData.mockReturnValue({
      resolvedSelectedModelIds: [],
      isLoading: false,
      modelsError: undefined,
      providersError: undefined,
      cloudAvailabilityReady: ready,
      cloudAvailabilityError: error
    })
    const configuredIds: UniqueModelId[] = ['openai::deleted-model', 'openai::deleted-model']
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.fallback_model_ids': configuredIds
    })

    render(<GeneralSettings />)

    expect(screen.getByText('settings.models.retry.fallback_models_unavailable').closest('button')).toHaveAttribute(
      'aria-invalid',
      'true'
    )
    expect(translationSpy).toHaveBeenCalledWith('settings.models.retry.fallback_models_unavailable', { count: 1 })
    expect(MockUsePreferenceUtils.getPreferenceValue('chat.retry.fallback_model_ids')).toEqual(configuredIds)
  })

  it.each([false, true])(
    'keeps unknown Cloud IDs neutral alongside known stale IDs (resolved non-Cloud: %s)',
    (hasResolved) => {
      mockUseModelSelectorData.mockReturnValue({
        resolvedSelectedModelIds: hasResolved ? ['openai::available-model'] : [],
        isLoading: false,
        modelsError: undefined,
        providersError: undefined,
        cloudAvailabilityReady: false,
        cloudAvailabilityError: new Error('sync failed')
      })
      const configuredIds = [
        ...(hasResolved ? ['openai::available-model'] : []),
        'cherryai-subscription::managed::model',
        'cherryai-subscription::managed::model',
        'openai::deleted-model',
        'malformed-id',
        'malformed-id'
      ] as UniqueModelId[]
      MockUsePreferenceUtils.setMultiplePreferenceValues({
        'chat.retry.enabled': true,
        'chat.retry.fallback_model_ids': configuredIds
      })

      render(<GeneralSettings />)

      expect(
        screen.getByText('settings.models.retry.fallback_models_count_with_invalid').closest('button')
      ).toHaveAttribute('aria-invalid', 'true')
      expect(translationSpy).toHaveBeenCalledWith('settings.models.retry.fallback_models_count_with_invalid', {
        valid: hasResolved ? 2 : 1,
        invalid: 2
      })
      expect(screen.queryByText('settings.models.retry.fallback_models_unavailable')).not.toBeInTheDocument()
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.retry.fallback_model_ids')).toEqual(configuredIds)
    }
  )

  it('marks configured Cherry Cloud fallback models unavailable once availability is ready', () => {
    mockUseModelSelectorData.mockReturnValue({
      resolvedSelectedModelIds: [],
      isLoading: false,
      modelsError: undefined,
      providersError: undefined,
      cloudAvailabilityReady: true,
      cloudAvailabilityError: undefined
    })
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.fallback_model_ids': ['cherryai-subscription::managed-model']
    })

    render(<GeneralSettings />)

    const fallbackTrigger = screen.getByText('settings.models.retry.fallback_models_unavailable').closest('button')
    expect(fallbackTrigger).toBeInTheDocument()
    expect(fallbackTrigger).toHaveAttribute('aria-invalid', 'true')
  })

  it('turns off every tray-dependent preference when the tray is disabled', async () => {
    render(<GeneralSettings />)

    const trayRow = screen.getByText('settings.tray.show').closest<HTMLElement>('[data-testid="setting-row"]')
    expect(trayRow).not.toBeNull()
    fireEvent.click(within(trayRow!).getByRole('switch'))

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('app.tray.enabled')).toBe(false)
      expect(MockUsePreferenceUtils.getPreferenceValue('app.tray.on_close')).toBe(false)
      expect(MockUsePreferenceUtils.getPreferenceValue('app.tray.on_launch')).toBe(false)
      expect(MockUsePreferenceUtils.getPreferenceValue('feature.quick_assistant.click_tray_to_show')).toBe(false)
    })
  })

  it('shows the resolved interface language in its own module when no preference is saved', () => {
    MockUsePreferenceUtils.setPreferenceValue('app.language', null)
    render(<GeneralSettings />)

    const languageModule = screen.getByRole('heading', { name: 'common.language' }).closest('section')!
    expect(within(languageModule).getByRole('combobox', { name: '中文' })).toBeInTheDocument()
    expect(within(languageModule).queryByText('settings.general.sections.startup')).not.toBeInTheDocument()
  })

  it.each([
    ['en-US', /English$/],
    ['ko-KR', /한국어$/]
  ] as const)('persists the selected interface language %s and applies it immediately', async (language, label) => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.language', 'zh-CN')
    render(<GeneralSettings />)

    screen.getByRole('combobox', { name: '中文' }).focus()
    await user.keyboard('{Enter}')
    screen.getByRole('option', { name: label }).focus()
    await user.keyboard('{Enter}')

    await waitFor(() => expect(MockUsePreferenceUtils.getPreferenceValue('app.language')).toBe(language))
    expect(i18nMock.changeLanguage).toHaveBeenCalledWith(language)
  })

  it('renders the agent reply language row defaulting to follow conversation', () => {
    render(<GeneralSettings />)

    const preset = screen.getByRole('combobox', { name: 'settings.agent.language.combo_label' })
    expect(preset).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'settings.agent.language.custom_label' })).toHaveValue('')
    expect(screen.queryByText('settings.agent.language.description')).not.toBeInTheDocument()
  })

  it('persists the agent reply language preset', async () => {
    render(<GeneralSettings />)

    fireEvent.change(screen.getByRole('combobox', { name: 'settings.agent.language.combo_label' }), {
      target: { value: '日本語' }
    })

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('agent.language')).toBe('日本語')
    })
  })

  it('tests the edited proxy values without persisting them first', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'app.proxy.mode': 'custom',
      'app.proxy.url': 'http://saved.example:8080',
      'app.proxy.bypass_rules': 'localhost'
    })
    render(<GeneralSettings />)

    const proxyUrlInput = screen.getByDisplayValue('http://saved.example:8080')
    const bypassRulesInput = screen.getByDisplayValue('localhost')
    const testButton = screen.getByRole('button', { name: 'settings.proxy.test.action' })

    await user.clear(proxyUrlInput)
    await user.type(proxyUrlInput, 'socks5://edited.example:1080')
    await user.click(testButton)

    await waitFor(() => {
      expect(ipcRequestMock).toHaveBeenCalledWith('proxy.test_connection', {
        mode: 'custom',
        url: 'socks5://edited.example:1080',
        bypassRules: 'localhost'
      })
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('app.proxy.url')).toBe('http://saved.example:8080')

    await user.clear(bypassRulesInput)
    await user.type(bypassRulesInput, 'www.gstatic.com')
    await user.click(testButton)

    await waitFor(() => {
      expect(ipcRequestMock).toHaveBeenLastCalledWith('proxy.test_connection', {
        mode: 'custom',
        url: 'socks5://edited.example:1080',
        bypassRules: 'www.gstatic.com'
      })
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('app.proxy.bypass_rules')).toBe('localhost')
  })

  it('persists edited bypass rules when tabbing to the next setting without testing', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'app.proxy.mode': 'custom',
      'app.proxy.url': 'http://saved.example:8080',
      'app.proxy.bypass_rules': 'localhost'
    })
    render(<GeneralSettings />)

    const bypassRulesInput = screen.getByDisplayValue('localhost')

    await user.clear(bypassRulesInput)
    await user.type(bypassRulesInput, 'www.gstatic.com')
    await user.tab()

    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('app.proxy.bypass_rules')).toBe('www.gstatic.com')
    })
    expect(ipcRequestMock).not.toHaveBeenCalled()
  })

  it('ignores a deferred result after the proxy input changes and clears results when the mode changes', async () => {
    let resolveRequest: (result: { target: string; route: 'proxy'; success: true }) => void = () => undefined
    const deferredRequest = new Promise<{ target: string; route: 'proxy'; success: true }>((resolve) => {
      resolveRequest = resolve
    })
    ipcRequestMock.mockReturnValueOnce(deferredRequest)
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'app.proxy.mode': 'custom',
      'app.proxy.url': 'http://old.example:8080',
      'app.proxy.bypass_rules': 'localhost'
    })
    render(<GeneralSettings />)

    fireEvent.click(screen.getByRole('button', { name: 'settings.proxy.test.action' }))
    fireEvent.change(screen.getByDisplayValue('http://old.example:8080'), {
      target: { value: 'http://new.example:8080' }
    })
    resolveRequest({ target: 'https://www.gstatic.com/generate_204', route: 'proxy', success: true })

    await waitFor(() => expect(screen.queryByText('settings.proxy.test.success')).not.toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'settings.proxy.test.action' }))
    await waitFor(() => expect(screen.getByText('settings.proxy.test.success')).toBeInTheDocument())

    if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false
    if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = () => {}
    if (!HTMLElement.prototype.setPointerCapture) HTMLElement.prototype.setPointerCapture = () => {}
    if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {}

    const proxyModeTrigger = screen.getByRole('combobox', { name: 'settings.proxy.mode.title' })
    fireEvent.pointerDown(proxyModeTrigger)
    fireEvent.click(proxyModeTrigger)
    fireEvent.click(await screen.findByRole('option', { name: 'settings.proxy.mode.none' }))
    // Radix restores focus asynchronously after the menu closes.
    await waitFor(() => expect(proxyModeTrigger).toHaveFocus())
    expect(screen.queryByText('settings.proxy.test.success')).not.toBeInTheDocument()
  })

  it('renders tool approval wait and stream idle timeout settings and persists selections', async () => {
    if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false
    if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = () => {}
    if (!HTMLElement.prototype.setPointerCapture) HTMLElement.prototype.setPointerCapture = () => {}
    if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {}

    render(<GeneralSettings />)

    const approvalRow = document.getElementById('setting-general-tool-approval-timeout')
    expect(approvalRow).toBeVisible()
    expect(within(approvalRow!).getByText('settings.runtime.approval_timeout.description')).toBeInTheDocument()
    const approvalTrigger = within(approvalRow!).getByRole('combobox', {
      name: 'settings.runtime.approval_timeout.label'
    })
    expect(approvalTrigger).toHaveTextContent('settings.runtime.timeout.hours_2_default')

    fireEvent.pointerDown(approvalTrigger)
    fireEvent.click(approvalTrigger)
    fireEvent.click(await screen.findByRole('option', { name: 'settings.runtime.timeout.no_timeout' }))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.stream.approval_idle_timeout_minutes')).toBe(0)
    })

    const streamRow = document.getElementById('setting-general-stream-idle-timeout')
    expect(streamRow).toBeVisible()
    expect(within(streamRow!).getByText('settings.runtime.stream_idle_timeout.description')).toBeInTheDocument()
    const streamTrigger = within(streamRow!).getByRole('combobox', {
      name: 'settings.runtime.stream_idle_timeout.label'
    })
    expect(streamTrigger).toHaveTextContent('settings.runtime.timeout.hours_2_default')

    fireEvent.pointerDown(streamTrigger)
    fireEvent.click(streamTrigger)
    expect(screen.queryByRole('option', { name: 'settings.runtime.timeout.no_timeout' })).not.toBeInTheDocument()
    fireEvent.click(await screen.findByRole('option', { name: 'settings.runtime.timeout.hours_8' }))
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('chat.stream.idle_timeout_minutes')).toBe(480)
    })
  })

  it('shows an error toast when saving timeout preferences fails', async () => {
    if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false
    if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = () => {}
    if (!HTMLElement.prototype.setPointerCapture) HTMLElement.prototype.setPointerCapture = () => {}
    if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {}

    mockUsePreference.mockImplementation((key, options) => {
      const [value, save] = defaultPreferenceImplementation(key, options)
      if (String(key) === 'chat.stream.approval_idle_timeout_minutes') {
        return [
          value,
          async () => {
            throw new Error('Cannot save approval timeout')
          }
        ]
      }
      if (String(key) === 'chat.stream.idle_timeout_minutes') {
        return [
          value,
          async () => {
            throw new Error('Cannot save stream idle timeout')
          }
        ]
      }
      return [value, save]
    })

    render(<GeneralSettings />)

    const approvalRow = document.getElementById('setting-general-tool-approval-timeout')
    const approvalTrigger = within(approvalRow!).getByRole('combobox', {
      name: 'settings.runtime.approval_timeout.label'
    })
    fireEvent.pointerDown(approvalTrigger)
    fireEvent.click(approvalTrigger)
    fireEvent.click(await screen.findByRole('option', { name: 'settings.runtime.timeout.no_timeout' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Cannot save approval timeout'))

    const streamRow = document.getElementById('setting-general-stream-idle-timeout')
    const streamTrigger = within(streamRow!).getByRole('combobox', {
      name: 'settings.runtime.stream_idle_timeout.label'
    })
    fireEvent.pointerDown(streamTrigger)
    fireEvent.click(streamTrigger)
    fireEvent.click(await screen.findByRole('option', { name: 'settings.runtime.timeout.hours_8' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Cannot save stream idle timeout'))
  })
})

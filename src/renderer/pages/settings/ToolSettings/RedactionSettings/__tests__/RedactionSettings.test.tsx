import '@testing-library/jest-dom/vitest'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import { getSettingDomId } from '@renderer/pages/settings/settingsSearch/types'
import { Route as RedactionRoute } from '@renderer/routes/settings/redaction'
import { DEFAULT_REDACTION_SETTINGS, type RedactionSettings } from '@shared/data/types/redaction'

import { entries, route } from '../redaction.search'
import { RedactionSettings as RedactionSettingsPage } from '../RedactionSettings'
import { RulesConfigTab } from '../RulesConfigTab'

const { mockIpcRequest, mockToastSuccess, mockToastError, mockUseLocalModel } = vi.hoisted(() => ({
  mockIpcRequest: vi.fn(async () => ({ deletedCount: 4 })),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
  mockUseLocalModel: vi.fn()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mockIpcRequest, on: vi.fn(() => () => {}) } }))
vi.mock('@renderer/services/toast', () => ({
  toast: { success: mockToastSuccess, error: mockToastError }
}))
vi.mock('@renderer/hooks/useLocalModel', () => ({
  useLocalModel: () => mockUseLocalModel()
}))
vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({
    providers: Array.from({ length: 15 }, (_, index) => ({ id: 'id-' + index, name: 'Provider ' + index }))
  })
}))

function openPage(href = route) {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  const root = createRootRoute()
  const page = createRoute({
    getParentRoute: () => root,
    path: '/settings/redaction',
    validateSearch: RedactionRoute.options.validateSearch,
    component: RedactionSettingsPage
  })
  const router = createRouter({
    routeTree: root.addChildren([page]),
    history: createMemoryHistory({ initialEntries: [href] })
  })
  render(<RouterProvider router={router} />)
}

function Config() {
  return <RulesConfigTab controller={useRedactionSettings()} />
}

describe('RedactionSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUseLocalModel.mockReturnValue({
      status: 'not_downloaded',
      percent: 0,
      download: vi.fn(async () => true),
      cancel: vi.fn(async () => {}),
      remove: vi.fn(async () => ({ removed: true }))
    })
    MockUsePreferenceUtils.setPreferenceValue('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      layers: { ...DEFAULT_REDACTION_SETTINGS.layers },
      customRules: [],
      whitelist: [],
      exemptProviderIds: [],
      exemptModelIds: []
    })
    mockUseQuery.mockImplementation((path) => ({
      data: path === '/redaction/requests' || path === '/redaction/values' ? [] : undefined,
      isLoading: false,
      isRefreshing: false,
      refetch: vi.fn(),
      mutate: vi.fn()
    }))
  })

  it('opens overview by default, navigates to Rules & Config sub-page, and toggles master switch', async () => {
    const user = userEvent.setup()
    openPage()
    const openConfig = await screen.findByRole('button', { name: 'settings.redaction.tabs.config' })
    expect(screen.getByRole('switch', { name: 'settings.redaction.master_toggle' })).not.toBeChecked()
    await user.click(openConfig)
    const secretsSwitch = await screen.findByRole('switch', { name: 'settings.redaction.layers.secrets.title' })
    expect(secretsSwitch).toBeDisabled()
    await user.click(screen.getByRole('switch', { name: 'settings.redaction.master_toggle' }))
    await user.click(screen.getByRole('button', { name: 'common.back' }))
    expect(await screen.findByRole('button', { name: 'settings.redaction.tabs.config' })).toBeInTheDocument()
    const master = screen.getByRole('switch', { name: 'settings.redaction.master_toggle' })
    expect(master).toBeChecked()
    await user.click(master)
    await waitFor(() =>
      expect(
        (MockUsePreferenceUtils.getPreferenceValue('feature.redaction.settings') as RedactionSettings).enabled
      ).toBe(false)
    )
  })

  it('keeps the reporting period available and retries only the failed statistics when both queries fail', async () => {
    const user = userEvent.setup()
    const retryStats = vi.fn()
    const retryRecords = vi.fn()
    mockUseQuery.mockImplementation((path) => ({
      error: new Error('Unavailable'),
      isLoading: false,
      isRefreshing: false,
      refetch: path === '/redaction/overview' ? retryStats : retryRecords,
      mutate: vi.fn()
    }))
    openPage()

    const week = await screen.findByRole('radio', { name: 'settings.redaction.reliability.retention.days_7' })
    await user.click(week)
    expect(week).toBeChecked()
    const stats = within(screen.getByRole('region', { name: 'settings.redaction.tabs.overview' }))
    expect(stats.getByText('settings.redaction.overview.load_failed')).toBeInTheDocument()
    expect(screen.getByText('settings.redaction.audit.load_failed')).toBeInTheDocument()
    await user.click(stats.getByRole('button', { name: 'common.retry' }))
    expect(retryStats).toHaveBeenCalledOnce()
    expect(retryRecords).not.toHaveBeenCalled()
  })

  it('opens the settings search result at the matching configuration group', async () => {
    const target = entries.find((entry) => entry.titleKey === 'settings.redaction.whitelist.title')!
    openPage(target.panel ? route + '?panel=' + target.panel : route)
    const heading = await screen.findByRole('heading', { name: target.titleKey })
    expect(document.getElementById(getSettingDomId(route, target.anchorId))).toContainElement(heading)
  })

  it('handles local NER model download, progress cancel, ready toggle, and remove lifecycle', async () => {
    const user = userEvent.setup()
    const download = vi.fn(async () => true)
    const cancel = vi.fn(async () => {})
    const remove = vi.fn(async () => ({ removed: true }))

    MockUsePreferenceUtils.setPreferenceValue('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      layers: { ...DEFAULT_REDACTION_SETTINGS.layers, localModel: false }
    })
    mockUseLocalModel.mockReturnValue({ status: 'not_downloaded', percent: 0, download, cancel, remove })

    const { rerender } = render(<Config />)
    await user.click(screen.getByRole('button', { name: 'common.download' }))
    expect(download).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('switch', { name: 'settings.redaction.layers.local_model.title' })).toBeDisabled()

    mockUseLocalModel.mockReturnValue({ status: 'downloading', percent: 42, download, cancel, remove })
    rerender(<Config />)
    expect(screen.getAllByText('42%').length).toBeGreaterThanOrEqual(1)
    await user.click(screen.getByRole('button', { name: 'settings.dependencies.localModels.cancel' }))
    expect(cancel).toHaveBeenCalledTimes(1)

    mockUseLocalModel.mockReturnValue({ status: 'ready', percent: 100, download, cancel, remove })
    rerender(<Config />)
    const localModelSwitch = screen.getByRole('switch', { name: 'settings.redaction.layers.local_model.title' })
    expect(localModelSwitch).toBeEnabled()
    await user.click(localModelSwitch)
    await waitFor(() => {
      const saved = MockUsePreferenceUtils.getPreferenceValue('feature.redaction.settings') as RedactionSettings
      expect(saved.layers.localModel).toBe(true)
    })

    await user.click(screen.getByRole('button', { name: 'settings.redaction.layers.local_model.remove_model' }))
    await waitFor(() => {
      expect(remove).toHaveBeenCalledTimes(1)
      const saved = MockUsePreferenceUtils.getPreferenceValue('feature.redaction.settings') as RedactionSettings
      expect(saved.layers.localModel).toBe(false)
    })
  })

  it('rejects an invalid regex and saves the corrected rule with regex matching enabled', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Config />)

    await user.click(screen.getByRole('button', { name: 'settings.redaction.custom_rules.add' }))
    const nameInput = screen.getByRole('textbox', { name: 'settings.redaction.custom_rules.name_placeholder' })
    const patternInput = screen.getByRole('textbox', { name: 'settings.redaction.custom_rules.pattern_placeholder' })
    const regexToggle = screen.getByRole('radio', { name: 'settings.redaction.custom_rules.regex' })
    const addRuleButton = screen.getByRole('button', { name: 'common.add' })

    await user.type(nameInput, 'InternalID')
    await user.click(regexToggle)
    await user.type(patternInput, '[[unclosed')

    expect(screen.getByRole('alert')).toHaveTextContent('settings.redaction.custom_rules.error.invalid_regex')
    expect(addRuleButton).toBeDisabled()

    await user.clear(patternInput)
    await user.type(patternInput, 'PROJ-\\d+')
    expect(addRuleButton).toBeEnabled()
    await user.click(addRuleButton)

    await waitFor(() => {
      const saved = MockUsePreferenceUtils.getPreferenceValue('feature.redaction.settings') as RedactionSettings
      expect(saved.customRules).toHaveLength(1)
      expect(saved.customRules[0].isRegex).toBe(true)
      expect(saved.customRules[0].pattern).toBe('PROJ-\\d+')
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    rerender(<Config />)
    expect(screen.getByText('InternalID')).toBeInTheDocument()
  })

  it('adds an exact whitelist entry and prevents duplicates', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Config />)
    const open = screen.getByRole('button', { name: 'settings.redaction.whitelist.add' })
    await user.click(open)
    const field = { name: 'settings.redaction.whitelist.value_placeholder' }
    await user.type(screen.getByRole('textbox', field), 'safe-token')
    await user.click(screen.getByRole('button', { name: 'common.add' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    rerender(<Config />)
    expect(screen.getByText('safe-token')).toBeInTheDocument()
    await user.click(open)
    await user.type(screen.getByRole('textbox', field), ' safe-token ')
    expect(screen.getByRole('alert')).toHaveTextContent('settings.redaction.whitelist.exists')
    expect(screen.getByRole('button', { name: 'common.add' })).toBeDisabled()
  })

  it('lets the user exempt a provider beyond the first twelve without losing existing exemptions', async ({
    onTestFinished
  }) => {
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn()
      onTestFinished(() => {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      })
    }
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      exemptProviderIds: ['id-0']
    })
    render(<Config />)
    await user.click(screen.getByRole('combobox', { name: 'settings.redaction.exemptions.providers.title' }))
    await user.type(screen.getByPlaceholderText('settings.provider.search'), 'Provider 14')
    await user.click(await screen.findByRole('option', { name: 'Provider 14' }))
    await waitFor(() => {
      const saved = MockUsePreferenceUtils.getPreferenceValue('feature.redaction.settings') as RedactionSettings
      expect(saved.exemptProviderIds).toEqual(['id-0', 'id-14'])
    })
  })

  it('clears audit records only after confirmation', async () => {
    const user = userEvent.setup()
    render(<Config />)
    const action = { name: 'settings.redaction.reliability.clear_logs.action' }
    const open = screen.getByRole('button', action)
    await user.click(open)
    await user.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(mockIpcRequest).not.toHaveBeenCalledWith('redaction.clear_logs')
    await user.click(open)
    await user.click(within(screen.getByRole('dialog')).getByRole('button', action))
    await waitFor(() => expect(mockIpcRequest).toHaveBeenCalledWith('redaction.clear_logs'))
    expect(mockIpcRequest).toHaveBeenCalledTimes(1)
  })
})

import '@testing-library/jest-dom/vitest'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { mockDataApiService, MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import type { PropsWithChildren } from 'react'
import { I18nextProvider } from 'react-i18next'
import { SWRConfig } from 'swr'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import en from '@renderer/i18n/locales/en-us.json'
import { getSettingDomId } from '@renderer/pages/settings/settingsSearch/types'
import { Route as RedactionRoute } from '@renderer/routes/settings/redaction'
import { getProviderDisplayName } from '@renderer/utils/naming'
import { createUniqueModelId, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import {
  DEFAULT_REDACTION_SETTINGS,
  type RedactionOverviewStats,
  type RedactionSettings
} from '@shared/data/types/redaction'

import { entries, route } from '../redaction.search'
import { RedactionSettings as RedactionSettingsPage } from '../RedactionSettings'
import { RulesConfigTab } from '../RulesConfigTab'

const { mockIpcRequest, mockToastSuccess, mockToastError, mockUseLocalModel } = vi.hoisted(() => ({
  mockIpcRequest: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
  mockUseLocalModel: vi.fn()
}))

vi.unmock('@data/hooks/useDataApi')
vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mockIpcRequest, on: vi.fn(() => () => {}) } }))
vi.mock('@renderer/services/toast', () => ({
  toast: { success: mockToastSuccess, error: mockToastError }
}))
vi.mock('@renderer/hooks/useLocalModel', () => ({
  useLocalModel: () => mockUseLocalModel()
}))

const i18n = createInstance()

function Locale({ children }: PropsWithChildren) {
  return (
    <SWRConfig value={{ provider: () => new Map() }}>
      <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
    </SWRConfig>
  )
}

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
  render(<RouterProvider router={router} />, { wrapper: Locale })
}

function Config() {
  return <RulesConfigTab controller={useRedactionSettings()} />
}

describe('RedactionSettings', () => {
  beforeAll(async () => {
    await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mockIpcRequest.mockResolvedValue(undefined)
    mockUseLocalModel.mockReturnValue({
      status: 'not_downloaded',
      percent: 0,
      download: vi.fn(async () => true),
      cancel: vi.fn(async () => {}),
      remove: vi.fn(async () => ({ removed: true }))
    })
    MockUsePreferenceUtils.setPreferenceValue('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: false,
      failureMode: 'fail-open',
      retentionDays: 30
    })
    const overview: RedactionOverviewStats = {
      days: 30,
      redactedCount: 12,
      distinctValueCount: 3,
      checkedRequestCount: 5,
      redactedRequestCount: 2,
      degradedRequestCount: 0,
      restoredCount: 10,
      unrestoredCount: 2,
      secretHits: 8,
      ruleHits: 4,
      localModelHits: 0,
      timeline: [],
      sources: [],
      flowEdges: []
    }
    MockDataApiUtils.resetMocks()
    mockDataApiService.get.mockImplementation(async (path) => (path === '/redaction/overview' ? overview : []))
  })

  it('opens recorded stats while paused and sends independent edits before preferences refresh', async () => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<void>()
    mockIpcRequest.mockReturnValue(pending.promise)
    openPage()
    const config = { name: en['settings.redaction.tabs.config'] }
    const master = { name: en['settings.redaction.master_toggle'] }
    const secrets = { name: en['settings.redaction.layers.secrets.title'] }
    const stats = await screen.findByRole('region', { name: en['settings.redaction.tabs.overview'] })
    expect(mockDataApiService.get.mock.calls.some(([path]) => path === '/redaction/entries')).toBe(false)
    expect(await within(stats).findByText('12')).toBeInTheDocument()
    expect(screen.getByRole('switch', master)).not.toBeChecked()
    await user.click(screen.getByRole('button', config))
    expect(await screen.findByRole('switch', secrets)).toBeDisabled()

    await user.click(screen.getByRole('switch', master))
    await user.click(screen.getByRole('radio', { name: en['settings.redaction.reliability.failure_mode.fail_closed'] }))
    await user.click(screen.getByRole('radio', { name: en['settings.redaction.reliability.retention.days_7'] }))

    expect(mockIpcRequest).toHaveBeenCalledWith('redaction.update_settings', { action: 'enabled', value: true })
    expect(mockIpcRequest).toHaveBeenCalledWith('redaction.update_settings', {
      action: 'failureMode',
      value: 'fail-closed'
    })
    expect(mockIpcRequest).toHaveBeenCalledWith('redaction.update_settings', { action: 'retentionDays', value: 7 })

    pending.resolve()
    MockUsePreferenceUtils.simulateExternalPreferenceChange('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      failureMode: 'fail-closed',
      retentionDays: 7
    })
    await user.click(screen.getByRole('button', { name: en['common.back'] }))
    const openConfig = await screen.findByRole('button', config)
    expect(screen.getByRole('switch', master)).toBeChecked()
    await user.click(openConfig)
    expect(await screen.findByRole('switch', secrets)).toBeEnabled()
    expect(screen.getByRole('switch', { name: en['settings.redaction.layers.local_model.title'] })).toBeDisabled()
    await user.click(screen.getByRole('switch', master))
    expect(mockIpcRequest).toHaveBeenCalledWith('redaction.update_settings', { action: 'enabled', value: false })
  })

  it('reports failed strict-mode changes and keeps the saved mode selected', async () => {
    const user = userEvent.setup()
    mockIpcRequest.mockRejectedValueOnce(new Error('write failed'))
    render(<Config />, { wrapper: Locale })

    await user.click(screen.getByRole('radio', { name: en['settings.redaction.reliability.failure_mode.fail_closed'] }))

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(en['common.save_failed']))
    expect(
      screen.getByRole('radio', { name: en['settings.redaction.reliability.failure_mode.fail_open'] })
    ).toBeChecked()
  })

  it('keeps the reporting period available and retries only the failed statistics when both queries fail', async () => {
    const user = userEvent.setup()
    mockDataApiService.get.mockRejectedValue(new Error('Unavailable'))
    openPage()

    const week = { name: en['settings.redaction.reliability.retention.days_7'] }
    await screen.findByText(en['settings.redaction.overview.load_failed'])
    await user.click(screen.getByRole('radio', week))
    const stats = within(screen.getByRole('region', { name: en['settings.redaction.tabs.overview'] }))
    expect(await stats.findByText(en['settings.redaction.overview.load_failed'])).toBeInTheDocument()
    expect(stats.getByRole('radio', week)).toBeChecked()
    expect(await screen.findByText(en['settings.redaction.audit.load_failed'])).toBeInTheDocument()
    mockDataApiService.get.mockClear()
    await user.click(stats.getByRole('button', { name: en['common.retry'] }))
    expect(mockDataApiService.get.mock.calls.map(([path]) => path)).toEqual(['/redaction/overview'])
  })

  it('withholds cleared statistics while returning from configuration and recovers after a failed refresh', async () => {
    const user = userEvent.setup()
    openPage()
    const overview = { name: en['settings.redaction.tabs.overview'] }
    expect(await within(await screen.findByRole('region', overview)).findByText('12')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: en['settings.redaction.tabs.config'] }))
    mockIpcRequest.mockResolvedValueOnce({ deletedCount: 4 })
    const clear = { name: en['settings.redaction.reliability.clear_logs.action'] }
    await user.click(await screen.findByRole('button', clear))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', clear))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    const pending = Promise.withResolvers<never>()
    mockDataApiService.get.mockImplementation(async (path) => (path === '/redaction/overview' ? pending.promise : []))
    await user.click(screen.getByRole('button', { name: en['common.back'] }))
    const stats = within(await screen.findByRole('region', overview))
    expect(screen.queryAllByText('12')).toHaveLength(0)
    await act(async () => pending.reject(new Error('Unavailable')))
    expect(await stats.findByRole('alert')).toHaveTextContent(en['settings.redaction.overview.load_failed'])
    expect(screen.queryAllByText('12')).toHaveLength(0)

    mockDataApiService.get.mockResolvedValue({ redactedCount: 0, timeline: [], sources: [], flowEdges: [] })
    await user.click(stats.getByRole('button', { name: en['common.retry'] }))
    expect(await stats.findByText('0')).toBeInTheDocument()
    expect(stats.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('moves keyboard focus to Back and restores it to the configuration button on return', async () => {
    const user = userEvent.setup()
    openPage()
    const config = { name: en['settings.redaction.tabs.config'] }
    const trigger = await screen.findByRole('button', config)
    trigger.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: en['common.back'] })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('button', config)).toHaveFocus()
  })

  it.each(['layers', 'custom_rules', 'whitelist', 'exemptions', 'reliability'])(
    'opens the %s settings search result at its configuration group',
    async (group) => {
      const titleKey = `settings.redaction.${group}.title`
      const target = entries.find((entry) => entry.titleKey === titleKey)!
      openPage(target.panel ? route + '?panel=' + target.panel : route)
      const heading = await screen.findByRole('heading', { name: i18n.t(titleKey) })
      expect(document.getElementById(getSettingDomId(route, target.anchorId))).toContainElement(heading)
    }
  )

  it('handles local NER download, cancellation and activation, preserving concurrent edits on removal', async () => {
    const user = userEvent.setup()
    const download = vi.fn(async () => true)
    const cancel = vi.fn(async () => {})
    const removal = Promise.withResolvers<{ removed: boolean }>()
    const remove = vi.fn(() => removal.promise)

    MockUsePreferenceUtils.setPreferenceValue('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      retentionDays: 30,
      layers: { ...DEFAULT_REDACTION_SETTINGS.layers, localModel: false }
    })
    mockUseLocalModel.mockReturnValue({ status: 'not_downloaded', percent: 0, download, cancel, remove })

    const { rerender } = render(<Config />, { wrapper: Locale })
    await user.click(screen.getByRole('button', { name: en['common.download'] }))
    expect(download).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('switch', { name: en['settings.redaction.layers.local_model.title'] })).toBeDisabled()

    mockUseLocalModel.mockReturnValue({ status: 'downloading', percent: 42, download, cancel, remove })
    rerender(<Config />)
    expect(screen.getAllByText('42%').length).toBeGreaterThanOrEqual(1)
    await user.click(screen.getByRole('button', { name: en['settings.dependencies.localModels.cancel'] }))
    expect(cancel).toHaveBeenCalledTimes(1)

    mockUseLocalModel.mockReturnValue({ status: 'ready', percent: 100, download, cancel, remove })
    rerender(<Config />)
    const localModelSwitch = screen.getByRole('switch', { name: en['settings.redaction.layers.local_model.title'] })
    expect(localModelSwitch).toBeEnabled()
    await user.click(localModelSwitch)
    expect(mockIpcRequest).toHaveBeenCalledWith('redaction.update_settings', {
      action: 'setLayer',
      layer: 'localModel',
      enabled: true
    })
    MockUsePreferenceUtils.simulateExternalPreferenceChange('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      retentionDays: 30,
      layers: { ...DEFAULT_REDACTION_SETTINGS.layers, localModel: true }
    })

    rerender(<Config />)
    const removeButton = screen.getByRole('button', { name: en['settings.redaction.layers.local_model.remove_model'] })
    await user.click(removeButton)
    await user.click(screen.getByRole('button', { name: en['common.cancel'] }))
    expect(remove).not.toHaveBeenCalled()

    await user.click(removeButton)
    const dialog = within(screen.getByRole('dialog'))
    await user.click(dialog.getByRole('button', { name: en['settings.dependencies.localModels.uninstall'] }))
    expect(remove).toHaveBeenCalledTimes(1)
    expect(removeButton).toBeDisabled()

    // Main disables the layer using the latest settings, including another window's retention change.
    const current = MockUsePreferenceUtils.getPreferenceValue('feature.redaction.settings') as RedactionSettings
    MockUsePreferenceUtils.simulateExternalPreferenceChange('feature.redaction.settings', {
      ...current,
      retentionDays: 7,
      layers: { ...current.layers, localModel: false }
    })
    await act(async () => removal.resolve({ removed: true }))

    await waitFor(() =>
      expect(mockToastSuccess).toHaveBeenCalledWith(en['settings.redaction.layers.local_model.model_removed'])
    )
    expect(mockIpcRequest).not.toHaveBeenCalledWith('redaction.update_settings', {
      action: 'setLayer',
      layer: 'localModel',
      enabled: false
    })
    expect(MockUsePreferenceUtils.getPreferenceValue('feature.redaction.settings')).toMatchObject({
      retentionDays: 7,
      layers: { localModel: false }
    })
  })

  it('rejects invalid regex syntax and preserves corrected pattern whitespace on retry', async () => {
    const user = userEvent.setup()
    render(<Config />, { wrapper: Locale })

    await user.click(screen.getByRole('button', { name: en['settings.redaction.custom_rules.add'] }))
    const nameInput = screen.getByRole('textbox', { name: en['settings.redaction.custom_rules.name_placeholder'] })
    const patternInput = screen.getByRole('textbox', {
      name: en['settings.redaction.custom_rules.pattern_placeholder']
    })
    const regexToggle = screen.getByRole('radio', { name: en['settings.redaction.custom_rules.regex'] })
    const addRuleButton = screen.getByRole('button', { name: en['common.add'] })

    await user.type(nameInput, 'InternalID')
    await user.click(regexToggle)
    await user.type(patternInput, '[[unclosed')

    expect(screen.getByRole('alert')).toHaveTextContent(en['settings.redaction.custom_rules.error.invalid_regex'])
    expect(addRuleButton).toBeDisabled()

    await user.clear(patternInput)
    await user.type(patternInput, ' PROJ-\\d+ ')
    expect(addRuleButton).toBeEnabled()
    mockIpcRequest.mockRejectedValueOnce(new Error('write failed'))
    await user.click(addRuleButton)
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(en['common.save_failed']))
    expect(nameInput).toHaveValue('InternalID')
    expect(patternInput).toHaveValue(' PROJ-\\d+ ')
    expect(regexToggle).toBeChecked()
    expect(mockToastSuccess).not.toHaveBeenCalled()

    await user.click(addRuleButton)
    const rule = { name: 'InternalID', pattern: ' PROJ-\\d+ ', isRegex: true, category: 'custom', enabled: true }
    expect(mockIpcRequest).toHaveBeenCalledTimes(2)
    expect(mockIpcRequest).toHaveBeenLastCalledWith('redaction.update_settings', { action: 'addRule', rule })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/redaction/entries' ? { customRules: [{ ...rule, id: 'rule' }], whitelist: [] } : []
    )
    act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/redaction/entries' }]))
    expect(await screen.findByRole('switch', { name: 'InternalID' })).toBeChecked()
    expect(screen.getByText('PROJ-\\d+')).toBeInTheDocument()
  })

  it('retains both whitelist fields after a failed save, allows retry and prevents duplicates', async () => {
    const user = userEvent.setup()
    render(<Config />, { wrapper: Locale })
    const open = screen.getByRole('button', { name: en['settings.redaction.whitelist.add'] })
    await user.click(open)
    const field = { name: en['settings.redaction.whitelist.value_placeholder'] }
    const value = screen.getByRole('textbox', field)
    const note = screen.getByRole('textbox', { name: en['settings.redaction.whitelist.note_placeholder'] })
    const add = screen.getByRole('button', { name: en['common.add'] })
    await user.type(value, 'safe-token')
    await user.type(note, 'Test fixture')
    mockIpcRequest.mockRejectedValueOnce(new Error('write failed'))
    await user.click(add)
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(en['common.save_failed']))
    expect(value).toHaveValue('safe-token')
    expect(note).toHaveValue('Test fixture')
    expect(mockToastSuccess).not.toHaveBeenCalled()

    await user.click(add)
    expect(mockIpcRequest).toHaveBeenCalledTimes(2)
    expect(mockIpcRequest).toHaveBeenLastCalledWith('redaction.update_settings', {
      action: 'addWhitelistItem',
      value: 'safe-token',
      note: 'Test fixture'
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    mockDataApiService.get.mockImplementation(async (path) =>
      path === '/redaction/entries'
        ? { whitelist: [{ id: 'item', value: 'safe-token', note: 'Test fixture', createdAt: 1 }], customRules: [] }
        : []
    )
    act(() => MockDataApiUtils.emitDataChange([{ endpoint: '/redaction/entries' }]))
    expect(await screen.findByText('safe-token')).toBeInTheDocument()
    await user.click(open)
    await user.type(screen.getByRole('textbox', field), ' safe-token ')
    expect(screen.getByRole('alert')).toHaveTextContent(en['settings.redaction.whitelist.exists'])
    expect(screen.getByRole('button', { name: en['common.add'] })).toBeDisabled()
  })

  describe('exemptions', () => {
    beforeEach(({ onTestFinished }) => {
      if (!HTMLElement.prototype.scrollIntoView) {
        HTMLElement.prototype.scrollIntoView = vi.fn()
        onTestFinished(() => {
          Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
        })
      }
    })

    function mockCatalog(models: Model[] = []) {
      const providers: Provider[] = Array.from({ length: 15 }, (_, index) => ({
        id: 'id-' + index,
        name: index === 1 || index === 2 ? 'Custom' : 'Provider ' + index,
        isEnabled: true,
        reportsActualCost: false,
        apiKeys: [],
        authType: 'api-key',
        settings: {}
      }))
      mockDataApiService.get.mockImplementation(async (path) =>
        path === '/providers' ? providers : path === '/models' ? models : []
      )
    }

    it('lets the user exempt a provider beyond the first twelve without losing existing exemptions', async () => {
      mockCatalog()
      const user = userEvent.setup()
      MockUsePreferenceUtils.setPreferenceValue('feature.redaction.settings', {
        ...DEFAULT_REDACTION_SETTINGS,
        exemptProviderIds: ['id-0']
      })
      render(<Config />, { wrapper: Locale })
      await user.click(screen.getByRole('combobox', { name: en['settings.redaction.exemptions.providers.title'] }))
      const search = screen.getByPlaceholderText(en['settings.provider.search'])
      await user.type(search, 'Provider 14')
      await user.click(await screen.findByRole('option', { name: /Provider 14/ }))
      expect(mockIpcRequest).toHaveBeenCalledExactlyOnceWith('redaction.update_settings', {
        action: 'setProviderExemption',
        providerId: 'id-14',
        exempt: true
      })

      await user.clear(search)
      await user.click(await screen.findByRole('option', { name: /Provider 0/ }))
      expect(mockIpcRequest).toHaveBeenCalledTimes(2)
      expect(mockIpcRequest).toHaveBeenLastCalledWith('redaction.update_settings', {
        action: 'setProviderExemption',
        providerId: 'id-0',
        exempt: false
      })
    })

    it('labels system providers locally and matches normalized names and ids', async () => {
      const provider = {
        id: 'dashscope',
        name: 'Qianwen AI platform - CN',
        presetProviderId: 'dashscope',
        isEnabled: true,
        reportsActualCost: false,
        apiKeys: [],
        authType: 'api-key',
        settings: {}
      } as Provider
      mockDataApiService.get.mockImplementation(async (path) => (path === '/providers' ? [provider] : []))
      const label = getProviderDisplayName(provider)
      const query = label.replace(/[^\p{L}\p{N}]+/gu, '')
      const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const user = userEvent.setup()
      render(<Config />, { wrapper: Locale })
      await user.click(
        await screen.findByRole('combobox', { name: en['settings.redaction.exemptions.providers.title'] })
      )
      const search = screen.getByPlaceholderText(en['settings.provider.search'])

      await user.type(search, query)
      expect(await screen.findByRole('option', { name: new RegExp(escapedLabel) })).toBeInTheDocument()

      await user.clear(search)
      await user.type(search, 'dashscope')
      expect(await screen.findByRole('option', { name: new RegExp(escapedLabel) })).toBeInTheDocument()

      await user.clear(search)
      await user.type(search, '阿里云百炼')
      expect(await screen.findByRole('option', { name: new RegExp(escapedLabel) })).toBeInTheDocument()
    })

    it('selects and revokes only the provider-qualified model when names are identical', async () => {
      const user = userEvent.setup()
      const models: Model[] = ['id-1', 'id-2'].map((providerId) => ({
        id: createUniqueModelId(providerId, 'shared'),
        name: 'Same model',
        providerId,
        apiModelId: 'shared',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false
      }))
      mockCatalog(models)

      const { rerender } = render(<Config />, { wrapper: Locale })
      const picker = await screen.findByRole('combobox', { name: en['settings.redaction.exemptions.models.title'] })
      await user.click(picker)
      expect(await screen.findByRole('option', { name: /id-1::shared/ })).toBeInTheDocument()
      await user.click(screen.getByRole('option', { name: /id-2::shared/ }))
      expect(mockIpcRequest).toHaveBeenCalledExactlyOnceWith('redaction.update_settings', {
        action: 'setModelExemption',
        modelId: 'id-2::shared',
        exempt: true
      })

      MockUsePreferenceUtils.simulateExternalPreferenceChange('feature.redaction.settings', {
        ...DEFAULT_REDACTION_SETTINGS,
        exemptModelIds: ['id-2::shared']
      })
      rerender(<Config />)
      const selected = screen.getByRole('option', { name: /id-2::shared/ })
      expect(selected).toHaveAttribute('aria-checked', 'true')
      expect(screen.getByRole('option', { name: /id-1::shared/ })).toHaveAttribute('aria-checked', 'false')
      await user.click(selected)
      expect(mockIpcRequest).toHaveBeenCalledTimes(2)
      expect(mockIpcRequest).toHaveBeenLastCalledWith('redaction.update_settings', {
        action: 'setModelExemption',
        modelId: 'id-2::shared',
        exempt: false
      })
    })

    it.each([
      [
        en['settings.redaction.exemptions.providers.title'],
        'gone',
        { action: 'setProviderExemption', providerId: 'gone' }
      ],
      [
        en['settings.redaction.exemptions.models.title'],
        'gone::old',
        { action: 'setModelExemption', modelId: 'gone::old' }
      ]
    ] as const)('keeps missing entries removable by ID in %s even with an empty catalog', async (title, id, change) => {
      const user = userEvent.setup()
      MockUsePreferenceUtils.setPreferenceValue('feature.redaction.settings', {
        ...DEFAULT_REDACTION_SETTINGS,
        exemptProviderIds: ['gone'],
        exemptModelIds: ['gone::old']
      })

      render(<Config />, { wrapper: Locale })
      const picker = screen.getByRole('combobox', { name: title })
      expect(picker).toHaveTextContent(id)
      await user.click(picker)
      const option = await screen.findByRole('option', { name: id })
      expect(option).toHaveAttribute('aria-checked', 'true')
      await user.click(option)
      expect(mockIpcRequest).toHaveBeenCalledExactlyOnceWith('redaction.update_settings', { ...change, exempt: false })
    })
  })

  it('clears audit records only after confirmation', async () => {
    const user = userEvent.setup()
    render(<Config />, { wrapper: Locale })
    mockIpcRequest.mockResolvedValueOnce({ deletedCount: 4 })
    const action = { name: en['settings.redaction.reliability.clear_logs.action'] }
    const open = screen.getByRole('button', action)
    await user.click(open)
    await user.click(screen.getByRole('button', { name: en['common.cancel'] }))
    expect(mockIpcRequest).not.toHaveBeenCalledWith('redaction.clear_logs')
    await user.click(open)
    await user.click(within(screen.getByRole('dialog')).getByRole('button', action))
    await waitFor(() => expect(mockIpcRequest).toHaveBeenCalledWith('redaction.clear_logs'))
    expect(mockIpcRequest).toHaveBeenCalledTimes(1)
  })
})

import '@testing-library/jest-dom/vitest'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import type { PropsWithChildren } from 'react'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { useRedactionSettings } from '@renderer/hooks/useRedactionSettings'
import en from '@renderer/i18n/locales/en-us.json'
import { getSettingDomId } from '@renderer/pages/settings/settingsSearch/types'
import { Route as RedactionRoute } from '@renderer/routes/settings/redaction'
import { DEFAULT_REDACTION_SETTINGS, type RedactionSettings } from '@shared/data/types/redaction'

import { entries, route } from '../redaction.search'
import { RedactionSettings as RedactionSettingsPage } from '../RedactionSettings'
import { RulesConfigTab } from '../RulesConfigTab'

const { mockIpcRequest, mockToastSuccess, mockToastError, mockUseLocalModel } = vi.hoisted(() => ({
  mockIpcRequest: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
  mockUseLocalModel: vi.fn()
}))

vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mockIpcRequest, on: vi.fn(() => () => {}) } }))
vi.mock('@renderer/services/toast', () => ({
  toast: { success: mockToastSuccess, error: mockToastError }
}))

vi.mock('@renderer/hooks/useLocalModel', () => ({
  useLocalModel: () => mockUseLocalModel()
}))
vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: () => ({
    providers: [{ id: 'openai', name: 'OpenAI' }]
  })
}))

const i18n = createInstance()

function Locale({ children }: PropsWithChildren) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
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
    MockUseDataApiUtils.mockQueryData('/redaction/overview', {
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
    })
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

  it('sends independent edits before preferences refresh and enables layers on the committed update', async () => {
    const user = userEvent.setup()
    const pending = Promise.withResolvers<void>()
    mockIpcRequest.mockReturnValue(pending.promise)
    openPage()
    await user.click(await screen.findByRole('button', { name: en['settings.redaction.tabs.config'] }))
    const secretsSwitch = await screen.findByRole('switch', { name: en['settings.redaction.layers.secrets.title'] })
    expect(secretsSwitch).toBeDisabled()

    await user.click(screen.getByRole('switch', { name: en['settings.redaction.master_toggle'] }))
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
    await user.click(await screen.findByRole('button', { name: en['settings.redaction.tabs.config'] }))
    expect(await screen.findByRole('switch', { name: en['settings.redaction.layers.secrets.title'] })).toBeEnabled()
    expect(screen.getByRole('switch', { name: en['settings.redaction.layers.local_model.title'] })).toBeDisabled()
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
    await user.click(screen.getByRole('button', { name: en['settings.redaction.layers.local_model.download_model'] }))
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

  it('validates regex syntax and preserves pattern whitespace across a failed save and retry', async () => {
    const user = userEvent.setup()
    render(<Config />, { wrapper: Locale })
    const name = screen.getByPlaceholderText(en['settings.redaction.custom_rules.name_placeholder'])
    const pattern = screen.getByPlaceholderText(en['settings.redaction.custom_rules.pattern_placeholder'])
    const add = screen.getByRole('button', { name: en['settings.redaction.custom_rules.add'] })
    await user.type(name, 'InternalID')
    await user.click(screen.getByRole('switch', { name: en['settings.redaction.custom_rules.regex'] }))
    await user.type(pattern, '[[unclosed')
    expect(screen.getByRole('alert')).toHaveTextContent(en['settings.redaction.custom_rules.error.invalid_regex'])
    expect(add).toBeDisabled()

    await user.clear(pattern)
    await user.type(pattern, ' PROJ-\\d+ ')
    mockIpcRequest.mockRejectedValueOnce(new Error('write failed'))
    await user.click(add)
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(en['common.save_failed']))
    expect(name).toHaveValue('InternalID')
    expect(pattern).toHaveValue(' PROJ-\\d+ ')
    expect(mockToastSuccess).not.toHaveBeenCalled()

    await user.click(add)
    expect(mockIpcRequest).toHaveBeenCalledWith('redaction.update_settings', {
      action: 'addRule',
      rule: expect.objectContaining({ name: 'InternalID', pattern: ' PROJ-\\d+ ', isRegex: true })
    })
    await waitFor(() => expect(pattern).toHaveValue(''))
  })

  it('retains both whitelist fields after a failed save and allows retry', async () => {
    const user = userEvent.setup()
    render(<Config />, { wrapper: Locale })
    const value = screen.getByPlaceholderText(en['settings.redaction.whitelist.value_placeholder'])
    const note = screen.getByPlaceholderText(en['settings.redaction.whitelist.note_placeholder'])
    const add = screen.getByRole('button', { name: en['settings.redaction.whitelist.add'] })
    await user.type(value, 'safe-token')
    await user.type(note, 'Test fixture')
    mockIpcRequest.mockRejectedValueOnce(new Error('write failed'))
    await user.click(add)
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(en['common.save_failed']))
    expect(value).toHaveValue('safe-token')
    expect(note).toHaveValue('Test fixture')
    expect(mockToastSuccess).not.toHaveBeenCalled()

    await user.click(add)
    expect(mockIpcRequest).toHaveBeenCalledWith('redaction.update_settings', {
      action: 'addWhitelistItem',
      value: 'safe-token',
      note: 'Test fixture'
    })
    await waitFor(() => expect(value).toHaveValue(''))
  })

  it('clears logs and shows the recorded overview while paused', async () => {
    const user = userEvent.setup()
    mockIpcRequest.mockResolvedValueOnce({ deletedCount: 4 })
    openPage()
    await user.click(await screen.findByRole('button', { name: en['settings.redaction.tabs.config'] }))
    await user.click(
      await screen.findByRole('button', { name: en['settings.redaction.reliability.clear_logs.action'] })
    )
    expect(mockIpcRequest).toHaveBeenCalledWith('redaction.clear_logs')
    await user.click(screen.getByRole('button', { name: en['common.back'] }))
    expect((await screen.findAllByText('12')).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByRole('button', { name: en['settings.redaction.overview.enable_cta'] })).toBeEnabled()
  })
})

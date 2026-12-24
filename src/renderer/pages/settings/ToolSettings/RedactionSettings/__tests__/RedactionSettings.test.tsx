import '@testing-library/jest-dom/vitest'
import { MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DEFAULT_REDACTION_SETTINGS, type RedactionSettings } from '@shared/data/types/redaction'

import { RedactionSettings as RedactionSettingsPage } from '../RedactionSettings'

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
    providers: [{ id: 'openai', name: 'OpenAI' }]
  })
}))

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

  it('opens overview by default, navigates to Rules & Config sub-page, and toggles master switch', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<RedactionSettingsPage />)

    // Default main view shows Overview stats and CTA directly without tabs.
    expect(screen.getAllByText('12').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('settings.redaction.overview.enable_cta')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'settings.redaction.hero.open_config' }))

    const masterSwitch = screen.getByRole('switch', { name: 'settings.redaction.master_toggle' })
    const secretsSwitch = screen.getByRole('switch', { name: 'settings.redaction.layers.secrets.title' })
    expect(masterSwitch).toHaveAttribute('aria-checked', 'false')
    expect(secretsSwitch).toBeDisabled()

    await user.click(masterSwitch)
    await waitFor(() =>
      expect(
        (MockUsePreferenceUtils.getPreferenceValue('feature.redaction.settings') as RedactionSettings).enabled
      ).toBe(true)
    )
    rerender(<RedactionSettingsPage />)
    expect(secretsSwitch).toBeEnabled()

    // Local NER model stays disabled until the bundle is downloaded.
    expect(screen.getByRole('switch', { name: 'settings.redaction.layers.local_model.title' })).toBeDisabled()

    // Back returns to the overview page.
    await user.click(screen.getByRole('button', { name: 'common.back' }))
    expect(screen.getByText('settings.redaction.hero.title')).toBeInTheDocument()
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

    const { rerender } = render(<RedactionSettingsPage />)
    await user.click(screen.getByRole('button', { name: 'settings.redaction.hero.open_config' }))
    await user.click(screen.getByRole('button', { name: 'settings.redaction.layers.local_model.download_model' }))
    expect(download).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('switch', { name: 'settings.redaction.layers.local_model.title' })).toBeDisabled()

    mockUseLocalModel.mockReturnValue({ status: 'downloading', percent: 42, download, cancel, remove })
    rerender(<RedactionSettingsPage />)
    expect(screen.getAllByText('42%').length).toBeGreaterThanOrEqual(1)
    await user.click(screen.getByRole('button', { name: 'settings.dependencies.localModels.cancel' }))
    expect(cancel).toHaveBeenCalledTimes(1)

    mockUseLocalModel.mockReturnValue({ status: 'ready', percent: 100, download, cancel, remove })
    rerender(<RedactionSettingsPage />)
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

  it('validates regex custom rules, adds/removes rules and whitelist entries, and clears logs', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<RedactionSettingsPage />)
    await user.click(screen.getByRole('button', { name: 'settings.redaction.hero.open_config' }))

    const nameInput = screen.getByPlaceholderText('settings.redaction.custom_rules.name_placeholder')
    const patternInput = screen.getByPlaceholderText('settings.redaction.custom_rules.pattern_placeholder')
    const regexToggle = screen.getByRole('switch', { name: 'settings.redaction.custom_rules.regex' })
    const addRuleButton = screen.getByRole('button', { name: 'settings.redaction.custom_rules.add' })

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
      expect(saved.customRules[0].pattern).toBe('PROJ-\\d+')
    })
    rerender(<RedactionSettingsPage />)
    expect(screen.getByText('InternalID')).toBeInTheDocument()

    // Whitelist entry
    const whitelistInput = screen.getByPlaceholderText('settings.redaction.whitelist.value_placeholder')
    await user.type(whitelistInput, 'safe-token')
    await user.click(screen.getByRole('button', { name: 'settings.redaction.whitelist.add' }))
    await waitFor(() => {
      const saved = MockUsePreferenceUtils.getPreferenceValue('feature.redaction.settings') as RedactionSettings
      expect(saved.whitelist.map((item) => item.value)).toEqual(['safe-token'])
    })

    // Clear logs IPC
    await user.click(screen.getByRole('button', { name: 'settings.redaction.reliability.clear_logs.action' }))
    await waitFor(() => expect(mockIpcRequest).toHaveBeenCalledWith('redaction.clear_logs'))
  })
})

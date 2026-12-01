import { mockUsePreference, MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { TranslateSettingsPanelContent } from '@renderer/components/translate/TranslateSettings'
import { TRANSLATE_PROMPT } from '@shared/ai/prompts'

// The sibling test file replaces @cherrystudio/ui, including Popover, with inline stand-ins. The emoji trigger
// and its popover are the thing under test here, so use the real primitives.
vi.unmock('@cherrystudio/ui')

const mutations = vi.hoisted(() => ({ add: vi.fn(), update: vi.fn(), remove: vi.fn() }))
const state = vi.hoisted(() => ({ languages: [] as unknown[] }))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-us' } })
}))

vi.mock('@renderer/hooks/translate', () => ({
  useLanguages: () => ({ languages: state.languages }),
  useTranslateLanguages: () => mutations
}))

vi.mock('@renderer/components/translate/LanguagePicker', () => ({
  default: () => null
}))

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

beforeEach(() => {
  MockUsePreferenceUtils.resetMocks()
  mutations.add.mockReset().mockResolvedValue(undefined)
  mutations.update.mockReset().mockResolvedValue(undefined)
  state.languages = []
  MockUsePreferenceUtils.setPreferenceValue('feature.translate.model_prompt', TRANSLATE_PROMPT)
  mockUsePreference.mockImplementation((key: string) => [
    MockUsePreferenceUtils.getPreferenceValue(key as any),
    vi.fn().mockResolvedValue(undefined)
  ])
})

afterEach(() => {
  cleanup()
})

const openFormWithValidDraft = async (user: ReturnType<typeof userEvent.setup>) => {
  render(<TranslateSettingsPanelContent />)
  await user.click(screen.getByRole('button', { name: 'common.add common.language' }))
  await user.type(screen.getByPlaceholderText('settings.translate.custom.value.placeholder'), 'Klingon')
  await user.type(screen.getByPlaceholderText('settings.translate.custom.langCode.placeholder'), 'xk-la')
}

describe('custom language emoji trigger with the real Popover', () => {
  it('opens the grid on Enter from the closed trigger without saving the draft', async () => {
    const user = userEvent.setup()
    await openFormWithValidDraft(user)
    const trigger = screen.getByRole('button', { name: '🌐' })

    trigger.focus()
    await user.keyboard('{Enter}')

    expect(await screen.findByRole('grid', { name: 'settings.general.emoji_picker' })).toBeInTheDocument()
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(mutations.add).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('settings.translate.custom.value.placeholder')).toHaveValue('Klingon')
  })

  it('selects a cell with Enter without saving, then Escape closes the grid and keeps the draft', async () => {
    const user = userEvent.setup()
    await openFormWithValidDraft(user)
    const trigger = screen.getByRole('button', { name: '🌐' })
    trigger.focus()
    await user.keyboard('{Enter}')
    const grid = await screen.findByRole('grid', { name: 'settings.general.emoji_picker' })
    const cells = within(grid).getAllByRole('gridcell')

    cells[1].focus()
    await user.keyboard('{Enter}')
    expect(mutations.add).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('grid')).not.toBeInTheDocument())

    trigger.focus()
    await user.keyboard('{Enter}')
    await screen.findByRole('grid', { name: 'settings.general.emoji_picker' })
    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('grid')).not.toBeInTheDocument())
    expect(mutations.add).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('settings.translate.custom.value.placeholder')).toHaveValue('Klingon')
  })

  it('does not save an edited custom language when Enter opens the closed emoji trigger', async () => {
    const user = userEvent.setup()
    state.languages = [
      {
        value: 'Klingon',
        langCode: 'xk-la',
        emoji: '🖖',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z'
      }
    ]
    render(<TranslateSettingsPanelContent />)
    await user.click(screen.getByRole('button', { name: 'common.edit' }))
    const trigger = screen.getByRole('button', { name: '🖖' })

    trigger.focus()
    await user.keyboard('{Enter}')

    expect(await screen.findByRole('grid', { name: 'settings.general.emoji_picker' })).toBeInTheDocument()
    expect(mutations.update).not.toHaveBeenCalled()
  })
})

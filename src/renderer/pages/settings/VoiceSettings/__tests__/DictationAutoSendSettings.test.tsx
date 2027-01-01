import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'

import { DictationAutoSendSettings } from '../DictationAutoSendSettings'

vi.unmock('@cherrystudio/ui')

const ENABLED = 'feature.voice.dictation.auto_send_enabled'
const SILENCE_MS = 'feature.voice.dictation.auto_send_silence_ms'
const saved = () => ({
  enabled: MockUsePreferenceUtils.getPreferenceValue(ENABLED),
  silenceMs: MockUsePreferenceUtils.getPreferenceValue(SILENCE_MS)
})
const toggle = () => screen.getByRole('switch', { name: 'Send automatically when you stop speaking' })
const pause = () => screen.getByRole('spinbutton', { name: 'Pause before sending (seconds)' })

describe('automatic sending settings', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
    MockUsePreferenceUtils.resetMocks()
    // The shared mock knows only some defaults, so take the shipped ones.
    for (const key of [ENABLED, SILENCE_MS] as const) {
      MockUsePreferenceUtils.setPreferenceValue(key, DefaultPreferences.default[key])
    }
  })

  it('is off until the user turns it on', async () => {
    const user = userEvent.setup()
    const view = render(<DictationAutoSendSettings />)
    expect(toggle()).not.toBeChecked()
    expect(pause()).toBeDisabled()
    expect(pause()).toHaveValue('1.5')

    await user.click(toggle())
    await waitFor(() => expect(saved()).toEqual({ enabled: true, silenceMs: 1500 }))
    view.rerender(<DictationAutoSendSettings />)
    expect(toggle()).toBeChecked()
    expect(pause()).toBeEnabled()
  })

  it.each([
    ['2.5', 2500],
    ['0.2', 1000],
    ['60', 5000]
  ])('saves a pause of %s seconds as %i ms', async (typed, silenceMs) => {
    MockUsePreferenceUtils.setPreferenceValue(ENABLED, true)
    const user = userEvent.setup()
    render(<DictationAutoSendSettings />)
    await user.clear(pause())
    await user.type(pause(), typed)
    await user.tab()
    await waitFor(() => expect(saved().silenceMs).toBe(silenceMs))
    // The field takes up the saved value after the write; the test must not end before that.
    await waitFor(() => expect(pause()).not.toHaveAttribute('aria-busy', 'true'))
  })

  it('keeps the saved choice while speech recognition is off', () => {
    MockUsePreferenceUtils.setPreferenceValue(ENABLED, true)
    render(<DictationAutoSendSettings disabled />)
    expect(toggle()).toBeDisabled()
    expect(toggle()).toBeChecked()
    expect(pause()).toBeDisabled()
  })
})

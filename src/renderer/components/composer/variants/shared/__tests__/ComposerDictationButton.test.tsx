import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen } from '@testing-library/react'
import type * as ReactI18next from 'react-i18next'
import { afterEach, expect, it, vi } from 'vitest'

import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { dictationService } from '@renderer/services/voice'

import { ComposerDictationButton } from '../ComposerDictationButton'

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key })
}))

afterEach(() => {
  vi.restoreAllMocks()
  MockUsePreferenceUtils.resetMocks()
})

const renderAction = () => (
  <QuickPanelProvider>
    <ComposerDictationButton idleAction={<button type="button">Send draft</button>} />
  </QuickPanelProvider>
)

it('keeps the stop control available when a draft appears during recording', () => {
  const snapshot = dictationService.getSnapshot()
  const getSnapshot = vi.spyOn(dictationService, 'getSnapshot').mockReturnValue({ ...snapshot, phase: 'recording' })
  const view = render(renderAction())

  expect(screen.getByRole('button', { name: 'settings.voice.action.stop_recording' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Send draft' })).not.toBeInTheDocument()

  getSnapshot.mockReturnValue(snapshot)
  view.rerender(renderAction())

  expect(screen.getByRole('button', { name: 'Send draft' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'chat.input.dictation.action.start' })).not.toBeInTheDocument()
})

it('offers to send a draft when dictation is switched off', () => {
  MockUsePreferenceUtils.setPreferenceValue('feature.voice.recognition.model_id', 'off')
  render(renderAction())

  expect(screen.getByRole('button', { name: 'Send draft' })).toBeEnabled()
})

import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen } from '@testing-library/react'
import type * as ReactI18next from 'react-i18next'
import { afterEach, expect, it, vi } from 'vitest'

import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { dictationService, type DictationSnapshot } from '@renderer/services/voice'

import { ComposerDictationButton, ComposerDictationPreview } from '../ComposerDictationButton'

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
  expect(document.querySelector('[data-slot="bar-visualizer"]')).toBeNull()
  expect(document.querySelector('[data-slot="voice-input-icon"]')).toHaveAttribute('data-state', 'listening')

  getSnapshot.mockReturnValue(snapshot)
  view.rerender(renderAction())

  expect(screen.getByRole('button', { name: 'Send draft' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'chat.input.dictation.action.start' })).not.toBeInTheDocument()
  expect(document.querySelector('[data-slot="voice-input-icon"]')).toBeNull()
})

it('offers to send a draft when dictation is switched off', () => {
  MockUsePreferenceUtils.setPreferenceValue('feature.voice.recognition.model_id', 'off')
  render(renderAction())

  expect(screen.getByRole('button', { name: 'Send draft' })).toBeEnabled()
})

it('leaves the transcript to the composer when it is already shown at the caret', () => {
  const snapshot = dictationService.getSnapshot()
  const transcript = { revision: 1, text: '你好世界', provisionalStart: 2, final: false }
  const getSnapshot = vi
    .spyOn(dictationService, 'getSnapshot')
    .mockReturnValue({ ...snapshot, phase: 'recording', transcript })
  const view = render(renderAction())

  expect(screen.getByTitle('你好世界')).toHaveTextContent('你好世界')
  expect(screen.getByTitle('你好世界')).not.toHaveClass('sr-only')

  getSnapshot.mockReturnValue({ ...snapshot, phase: 'recording', transcript, transcriptInTarget: true })
  view.rerender(renderAction())

  expect(screen.getByTitle('你好世界')).toHaveAttribute('role', 'status')
  expect(screen.getByTitle('你好世界')).toHaveClass('sr-only')
})

it('does not cover the minimal-mode editor once the editor shows the transcript', () => {
  const snapshot = dictationService.getSnapshot()
  const transcript = { revision: 1, text: '你好世界', provisionalStart: 2, final: false }
  const getSnapshot = vi.spyOn(dictationService, 'getSnapshot')
  const status = () => screen.getByRole('status')

  getSnapshot.mockReturnValue({ ...snapshot, phase: 'recording', transcript })
  const view = render(<ComposerDictationPreview />)
  expect(status()).toHaveTextContent('你好世界')
  expect(status()).not.toHaveClass('sr-only')

  getSnapshot.mockReturnValue({ ...snapshot, phase: 'recording', transcript, transcriptInTarget: true })
  view.rerender(<ComposerDictationPreview />)
  expect(status()).toHaveTextContent('你好世界')
  expect(status()).toHaveClass('sr-only')
})

it('takes the same room in the toolbar from idle to the end of a recording, so the model selector stays put', () => {
  const idle = { phase: 'idle', elapsedMs: 0, recoveryAvailable: false } as const
  const transcript = { revision: 1, text: '你好世界', provisionalStart: 2, final: false }
  const getSnapshot = vi.spyOn(dictationService, 'getSnapshot').mockReturnValue(idle)
  const composer = () => (
    <QuickPanelProvider>
      <ComposerDictationButton />
    </QuickPanelProvider>
  )
  const view = render(composer())
  const row = view.container.firstElementChild!
  // jsdom has no layout: whatever is not positioned absolutely adds to the width of the row.
  const room = () => ({
    className: row.className,
    items: [...row.children].filter((child) => !child.matches('.absolute, .sr-only')).length
  })
  const idleRoom = room()
  expect(idleRoom.items).toBe(1)

  const states: [DictationSnapshot, string?][] = [
    [{ ...idle, phase: 'starting' }],
    [{ ...idle, phase: 'starting', preparing: true }],
    [{ ...idle, phase: 'recording' }],
    [{ ...idle, phase: 'recording', elapsedMs: 9_000 }, 'settings.voice.dictation.elapsed'],
    [{ ...idle, phase: 'recording', elapsedMs: 9_000, transcript, transcriptInTarget: true }, '你好世界'],
    [{ ...idle, phase: 'recording', elapsedMs: 9_000, transcript }, '你好世界'],
    [{ ...idle, phase: 'transcribing', elapsedMs: 9_000 }, 'settings.voice.dictation.elapsed'],
    [{ ...idle, phase: 'recorded', elapsedMs: 9_000 }],
    [{ ...idle, phase: 'recovery', recoveryAvailable: true }],
    [{ ...idle, phase: 'failed', error: 'transcription_failed', retryAvailable: true }],
    [idle]
  ]
  for (const [snapshot, feedback] of states) {
    getSnapshot.mockReturnValue(snapshot)
    view.rerender(composer())
    expect(room(), snapshot.phase).toEqual(idleRoom)
    if (feedback) expect(row).toHaveTextContent(feedback)
  }
})

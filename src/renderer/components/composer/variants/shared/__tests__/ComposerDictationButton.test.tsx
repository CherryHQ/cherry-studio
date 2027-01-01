import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen } from '@testing-library/react'
import type * as ReactI18next from 'react-i18next'
import { afterEach, expect, it, vi } from 'vitest'

import { ComposerToolRuntimeProvider } from '@renderer/components/composer/ComposerToolRuntime'
import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { dictationService, type DictationSnapshot } from '@renderer/services/voice'

import { renderAgentHomeControls, renderAgentInputControls } from '../../agent/agentComposerControls'
import {
  renderChatHomeControls,
  renderChatHomeInputControls,
  renderChatInputControls
} from '../../chat/chatComposerControls'
import { ComposerDictationButton, ComposerDictationPreview } from '../ComposerDictationButton'
import { ComposerDictationStatus } from '../ComposerDictationStatus'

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

it('shows the recording time and the caption beside the tools, and nothing outside a recording', () => {
  const idle = { phase: 'idle', elapsedMs: 0, recoveryAvailable: false } as const
  const transcript = { revision: 1, text: '你好世界', provisionalStart: 2, final: false }
  const getSnapshot = vi.spyOn(dictationService, 'getSnapshot').mockReturnValue(idle)
  const view = render(<ComposerDictationStatus />)
  const show = (snapshot: DictationSnapshot) => {
    getSnapshot.mockReturnValue(snapshot)
    view.rerender(<ComposerDictationStatus />)
    return view.container
  }
  expect(view.container).toBeEmptyDOMElement()

  const recording = { ...idle, phase: 'recording', elapsedMs: 9_000 } as const
  expect(show(recording)).toHaveTextContent('settings.voice.dictation.elapsedsettings.voice.dictation.phase.recording')
  expect(show({ ...recording, transcript })).toHaveTextContent('settings.voice.dictation.elapsed你好世界')
  // The composer already shows these words at the caret.
  expect(show({ ...recording, transcript, transcriptInTarget: true })).not.toHaveTextContent('你好世界')
  expect(show({ ...idle, phase: 'recorded', elapsedMs: 9_000 })).toBeEmptyDOMElement()
})

it.each([
  ['chat', renderChatInputControls],
  ['chat home', renderChatHomeControls],
  ['chat home input', renderChatHomeInputControls],
  ['Agent', renderAgentInputControls],
  ['Agent home', renderAgentHomeControls]
])('puts the recording time after the tools of the %s toolbar', (_name, renderControls) => {
  const snapshot = dictationService.getSnapshot()
  vi.spyOn(dictationService, 'getSnapshot').mockReturnValue({ ...snapshot, phase: 'recording', elapsedMs: 9_000 })
  const props = { topBarPortalAvailable: false, leadingControl: <button type="button">Tool</button> } as never
  render(
    <QuickPanelProvider>
      <ComposerToolRuntimeProvider actions={{ addNewTopic: vi.fn(), onTextChange: vi.fn() }}>
        {renderControls(props).renderLeftControls?.(undefined, undefined)}
      </ComposerToolRuntimeProvider>
    </QuickPanelProvider>
  )

  const tool = screen.getByRole('button', { name: 'Tool' })
  const time = screen.getByText('settings.voice.dictation.elapsed')
  expect(tool.compareDocumentPosition(time)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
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
  const button = screen.getByRole('button')
  // jsdom has no layout: whatever is not hidden from view adds to the width of the row.
  const visible = () => [...view.container.children].filter((child) => !child.matches('.sr-only'))
  expect(visible()).toHaveLength(1)

  const states: DictationSnapshot[] = [
    { ...idle, phase: 'starting' },
    { ...idle, phase: 'starting', preparing: true },
    { ...idle, phase: 'recording' },
    { ...idle, phase: 'recording', elapsedMs: 9_000 },
    { ...idle, phase: 'recording', elapsedMs: 9_000, transcript, transcriptInTarget: true },
    { ...idle, phase: 'recording', elapsedMs: 9_000, transcript },
    { ...idle, phase: 'transcribing', elapsedMs: 9_000 },
    { ...idle, phase: 'recorded', elapsedMs: 9_000 },
    { ...idle, phase: 'recovery', recoveryAvailable: true },
    { ...idle, phase: 'failed', error: 'transcription_failed', retryAvailable: true },
    idle
  ]
  for (const snapshot of states) {
    getSnapshot.mockReturnValue(snapshot)
    view.rerender(composer())
    expect(visible(), snapshot.phase).toHaveLength(1)
    expect(screen.getByRole('button'), snapshot.phase).toBe(button)
    if (snapshot.transcript) expect(view.container.querySelector('.sr-only')).toHaveTextContent('你好世界')
  }
})

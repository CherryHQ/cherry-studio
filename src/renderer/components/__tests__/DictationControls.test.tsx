import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  snapshot: { phase: 'idle', elapsedMs: 0, recoveryAvailable: false } as {
    phase: string
    elapsedMs: number
    recoveryAvailable: boolean
    preparing?: true
    analyser?: AnalyserNode
    retryAvailable?: true
    error?: string
  },
  startScoped: vi.fn(),
  stop: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
  retry: vi.fn(async () => {}),
  discard: vi.fn(async () => {}),
  transcribeRecording: vi.fn(async () => {}),
  insertRecovery: vi.fn(() => 'inserted' as const),
  copyRecovery: vi.fn(async () => true),
  markCurrent: vi.fn(() => true),
  targetSnapshot: { targetId: 'notes:test' } as { targetId: string } | null
}))

vi.mock('@renderer/services/voice', () => ({
  dictationService: {
    subscribe: (listener: () => void) => {
      mocks.listeners.add(listener)
      return () => mocks.listeners.delete(listener)
    },
    getSnapshot: () => mocks.snapshot,
    startScoped: mocks.startScoped,
    stop: mocks.stop,
    cancel: mocks.cancel,
    retry: mocks.retry,
    discard: mocks.discard,
    transcribeRecording: mocks.transcribeRecording,
    insertRecovery: mocks.insertRecovery,
    copyRecovery: mocks.copyRecovery
  },
  voiceTargetManager: {
    subscribe: () => () => {},
    getSnapshot: () => mocks.targetSnapshot,
    markCurrent: mocks.markCurrent
  }
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openSettingsTab: vi.fn()
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

import { DictationControls } from '../DictationControls'

function emitSnapshot(next: typeof mocks.snapshot) {
  act(() => {
    mocks.snapshot = next
    mocks.listeners.forEach((listener) => listener())
  })
}

describe('DictationControls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    mocks.snapshot = { phase: 'idle', elapsedMs: 0, recoveryAvailable: false }
    mocks.startScoped.mockReturnValue({ result: Promise.resolve(), cancel: mocks.cancel })
  })

  it('keeps the same VoiceInputIcon mounted from idle through recording and processing back to idle', async () => {
    const user = userEvent.setup()
    const focusInput = vi.fn()
    render(<DictationControls targetId="notes:test" disabled={false} focusInput={focusInput} />)

    const idleIcon = document.querySelector('[data-slot="voice-input-icon"]')
    expect(idleIcon).not.toBeNull()
    expect(idleIcon).toHaveAttribute('data-state', 'idle')
    expect(document.querySelector('[data-slot="bar-visualizer"]')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'chat.input.dictation.title' }))
    expect(mocks.markCurrent).toHaveBeenCalledWith('notes:test')
    expect(mocks.startScoped).toHaveBeenCalledOnce()

    emitSnapshot({ phase: 'starting', elapsedMs: 0, recoveryAvailable: false })
    const startingIcon = document.querySelector('[data-slot="voice-input-icon"]')
    expect(startingIcon).toBe(idleIcon)
    expect(startingIcon).toHaveAttribute('data-state', 'idle')
    expect(screen.getByRole('button', { name: 'chat.input.dictation.title' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'chat.input.dictation.title' })).toHaveAttribute('data-active', 'true')
    expect(document.querySelector('[data-slot="bar-visualizer"]')).toBeNull()

    emitSnapshot({ phase: 'recording', elapsedMs: 2_000, recoveryAvailable: false })
    const recordingIcon = document.querySelector('[data-slot="voice-input-icon"]')
    expect(recordingIcon).toBe(idleIcon)
    expect(recordingIcon).toHaveAttribute('data-state', 'listening')
    expect(document.querySelector('[data-slot="bar-visualizer"]')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'settings.voice.action.stop_recording' }))
    expect(mocks.stop).toHaveBeenCalledOnce()

    for (const phase of ['stopping', 'transcribing'] as const) {
      emitSnapshot({ phase, elapsedMs: 2_000, recoveryAvailable: false })
      expect(document.querySelector('[data-slot="voice-input-icon"]')).toBe(idleIcon)
      expect(idleIcon).toHaveAttribute('data-state', 'busy')
      expect(document.querySelectorAll('[class*="animate-spin"]')).toHaveLength(1)
      expect(screen.getByRole('button', { name: 'chat.input.dictation.title' })).toBeDisabled()
    }
    await user.click(screen.getByRole('button', { name: 'chat.input.dictation.action.cancel' }))
    expect(mocks.cancel).toHaveBeenCalledOnce()

    emitSnapshot({ phase: 'idle', elapsedMs: 0, recoveryAvailable: false })
    expect(document.querySelector('[data-slot="voice-input-icon"]')).toBe(idleIcon)
    expect(idleIcon).toHaveAttribute('data-state', 'idle')
    expect(document.querySelector('[data-slot="bar-visualizer"]')).toBeNull()
  })

  it('goes from the microphone to a spinner to the wave in the same button when speech files have to be prepared', async () => {
    const analyser = { fftSize: 32, getFloatTimeDomainData: vi.fn() } as unknown as AnalyserNode
    render(<DictationControls targetId="notes:test" disabled={false} focusInput={vi.fn()} />)

    emitSnapshot({ phase: 'starting', elapsedMs: 0, recoveryAvailable: false })
    expect(document.querySelector('[data-slot="voice-input-icon"]')).toHaveAttribute('data-state', 'idle')
    const icon = document.querySelector('[data-slot="voice-input-icon"]')
    const button = screen.getByRole('button', { name: 'chat.input.dictation.title' })

    emitSnapshot({ phase: 'starting', preparing: true, elapsedMs: 0, recoveryAvailable: false })
    expect(screen.getByRole('status')).toHaveTextContent('settings.voice.dictation.phase.preparing')
    expect(document.querySelector('[data-slot="voice-input-icon"]')).toBe(icon)
    expect(icon).toHaveAttribute('data-state', 'busy')
    expect(screen.getByRole('button', { name: 'chat.input.dictation.action.cancel' })).toBeEnabled()

    emitSnapshot({ phase: 'starting', elapsedMs: 0, recoveryAvailable: false })
    expect(document.querySelector('[data-slot="voice-input-icon"]')).toBe(icon)
    expect(icon).toHaveAttribute('data-state', 'busy')

    emitSnapshot({ phase: 'recording', analyser, elapsedMs: 0, recoveryAvailable: false })
    expect(document.querySelector('[data-slot="voice-input-icon"]')).toBe(icon)
    expect(icon).toHaveAttribute('data-state', 'listening')
    expect(icon?.closest('button')).toBe(button)
    await vi.waitFor(() => expect(analyser.getFloatTimeDomainData).toHaveBeenCalled())
  })
})

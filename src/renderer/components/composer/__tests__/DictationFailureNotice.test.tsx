import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import enUS from '@renderer/i18n/locales/en-us.json'
import type { DictationErrorCategory, DictationSnapshot } from '@renderer/services/voice'
import type * as VoiceModule from '@renderer/services/voice'

import { DictationFailureNotice } from '../DictationFailureNotice'

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  listeners: new Set<() => void>(),
  openSettingsTab: vi.fn(),
  snapshot: undefined as unknown
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: mocks.openSettingsTab }))

vi.mock('@renderer/services/voice', async (importOriginal) => {
  const { DICTATION_RESTART_ERRORS } = await importOriginal<typeof VoiceModule>()
  return {
    DICTATION_RESTART_ERRORS,
    voiceTargetManager: {
      markCurrent: (targetId: string) => {
        mocks.calls.push(`target ${targetId}`)
        return true
      }
    },
    dictationService: {
      subscribe: (listener: () => void) => {
        mocks.listeners.add(listener)
        return () => mocks.listeners.delete(listener)
      },
      getSnapshot: () => mocks.snapshot,
      startScoped: () => {
        mocks.calls.push('start')
        publish({ phase: 'starting', preparing: true })
        return { result: Promise.resolve(), stop: async () => {}, cancel: async () => {} }
      },
      retry: async () => {
        mocks.calls.push('retry')
        publish({ phase: 'transcribing' })
      },
      transcribeRecording: async () => {
        mocks.calls.push('transcribe')
      },
      insertRecovery: () => {
        mocks.calls.push('insert')
        return 'inserted'
      },
      discard: async () => {
        mocks.calls.push('discard')
        publish({ phase: 'idle' })
      }
    }
  }
})

const testI18n = createInstance()
await testI18n.init({ lng: 'en-US', keySeparator: false, resources: { 'en-US': { translation: enUS } } })
const translate = testI18n.t.bind(testI18n)
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }))

function publish(next: Partial<DictationSnapshot>) {
  mocks.snapshot = { phase: 'idle', elapsedMs: 0, recoveryAvailable: false, ...next }
  mocks.listeners.forEach((listener) => listener())
}

function renderNotice() {
  render(
    <QuickPanelProvider>
      <DictationFailureNotice targetId="composer:chat:topic-1" focusInput={() => screen.getByRole('textbox').focus()} />
      <textarea />
    </QuickPanelProvider>
  )
}

const fail = (error: DictationErrorCategory, retryAvailable?: true) =>
  act(() => publish({ phase: 'failed', error, retryAvailable }))

describe('DictationFailureNotice', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    mocks.calls.length = 0
    mocks.openSettingsTab.mockClear()
    publish({ phase: 'idle' })
  })

  it('shows why preparation failed without a hover and leaves the draft and its focus alone', async () => {
    const user = userEvent.setup()
    renderNotice()
    const input = screen.getByRole('textbox')
    await user.type(input, 'draft')
    expect(screen.queryByRole('status')).toBeNull()

    fail('locale_limit_reached')

    expect(screen.getByRole('status')).toHaveTextContent(enUS['settings.voice.status.locale_limit_reached'])
    await user.keyboard(' goes on')
    expect(input).toHaveValue('draft goes on')
  })

  it('retries into its own composer and returns to the input, then gives way to the new attempt', async () => {
    renderNotice()
    fail('preparation_failed')

    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))

    expect(mocks.calls).toEqual(['target composer:chat:topic-1', 'start'])
    expect(screen.getByRole('textbox')).toHaveFocus()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('retries a kept recording instead of recording again', async () => {
    renderNotice()
    fail('transcription_failed', true)

    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry transcription' }))

    expect(mocks.calls).toEqual(['retry'])
  })

  it.each([
    [{ phase: 'recorded' }, 'Ready to transcribe', 'Transcribe', ['target composer:chat:topic-1', 'transcribe']],
    [
      { phase: 'recovery', recoveryAvailable: true },
      'Transcript ready to recover',
      'Insert transcript',
      ['target composer:chat:topic-1', 'insert']
    ]
  ] as const)('goes on with or discards what $phase kept, by keyboard', async (state, reason, name, calls) => {
    const user = userEvent.setup()
    renderNotice()
    act(() => publish(state))

    expect(screen.getByRole('status')).toHaveTextContent(reason)
    await user.tab()
    expect(screen.getByRole('button', { name })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(mocks.calls).toEqual(calls)

    mocks.calls.length = 0
    act(() => screen.getByRole('button', { name }).focus())
    await user.tab()
    expect(screen.getByRole('button', { name: 'Discard' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(mocks.calls).toEqual(['discard'])
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('can be dismissed', async () => {
    renderNotice()
    fail('asset_required')

    await userEvent.setup().click(screen.getByRole('button', { name: 'Discard' }))

    expect(mocks.calls).toEqual(['discard'])
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole('textbox')).toHaveFocus()
  })

  it.each([
    ['locale_limit_reached', 'Open Voice Settings', '/settings/voice', true],
    ['microphone_permission', 'Open Voice Settings', '/settings/voice', false],
    ['model_required', enUS['settings.dependencies.localModels.title'], '/settings/local-models', false]
  ] as const)('sends %s to %s', async (error, name, path, canRetry) => {
    renderNotice()
    fail(error)

    expect(screen.queryByRole('button', { name: 'Retry' }) !== null).toBe(canRetry)
    await userEvent.setup().click(screen.getByRole('button', { name }))

    expect(mocks.openSettingsTab).toHaveBeenCalledWith(path)
  })

  it('offers no settings for a failure that settings cannot fix', () => {
    renderNotice()
    fail('preparation_failed')

    expect(screen.queryByRole('button', { name: 'Open Voice Settings' })).toBeNull()
  })

  it('stays away while dictation is Off', () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.recognition.model_id', 'off')
    renderNotice()
    fail('preparation_failed')

    expect(screen.queryByRole('status')).toBeNull()
  })
})

import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, renderHook } from '@testing-library/react'
import i18n from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { APPLE_ASR_MODEL_ID, FUNASR_BUNDLE_ID } from '@shared/ai/localVoice'
import { LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

import {
  RECOGNITION_LANGUAGE_PREPARATION_DELAY_MS,
  useRecognitionLanguagePreparation
} from '../useRecognitionLanguagePreparation'

const prepare = vi.hoisted(() => vi.fn())
vi.mock('@renderer/services/voice', () => ({ voiceService: { prepareTranscriptionLanguage: prepare } }))

function settle() {
  act(() => {
    vi.advanceTimersByTime(RECOGNITION_LANGUAGE_PREPARATION_DELAY_MS)
  })
}

describe('useRecognitionLanguagePreparation', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en-US')
    vi.useFakeTimers()
    prepare.mockReset().mockResolvedValue('preparing')
    MockUsePreferenceUtils.resetMocks()
    MockUseCacheUtils.resetMocks()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'app.onboarding.provider_setup.status': 'completed',
      'feature.voice.recognition.model_id': '',
      'feature.voice.recognition.language': ''
    })
  })

  afterEach(async () => {
    vi.useRealTimers()
    await i18n.changeLanguage('en-US')
  })

  it('sends nothing during onboarding and one request once onboarding is over', () => {
    MockUsePreferenceUtils.setPreferenceValue('app.onboarding.provider_setup.status', 'pending')
    const { rerender } = renderHook(() => useRecognitionLanguagePreparation())
    settle()
    expect(prepare).not.toHaveBeenCalled()

    MockUsePreferenceUtils.setPreferenceValue('app.onboarding.provider_setup.status', 'skipped')
    rerender()
    settle()

    expect(prepare).toHaveBeenCalledTimes(1)
  })

  it.each<[string, (rerender: () => void) => void | Promise<void>]>([
    [
      'the recognition model',
      (rerender) => {
        MockUsePreferenceUtils.setPreferenceValue('feature.voice.recognition.model_id', APPLE_ASR_MODEL_ID)
        rerender()
      }
    ],
    [
      'the recognition language',
      (rerender) => {
        MockUsePreferenceUtils.setPreferenceValue('feature.voice.recognition.language', 'ja-JP')
        rerender()
      }
    ],
    [
      'the interface language',
      () =>
        act(async () => {
          await i18n.changeLanguage('zh-CN')
        })
    ],
    [
      'a local recognition model status',
      (rerender) => {
        MockUseCacheUtils.setSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY, {
          [FUNASR_BUNDLE_ID]: { status: 'ready', percent: 100 }
        })
        rerender()
      }
    ],
    ['the network connection', () => act(() => void window.dispatchEvent(new Event('online')))]
  ])('sends another request after a change of %s', async (_name, change) => {
    const { rerender } = renderHook(() => useRecognitionLanguagePreparation())
    settle()
    expect(prepare).toHaveBeenCalledTimes(1)

    await change(rerender)
    settle()

    expect(prepare).toHaveBeenCalledTimes(2)
  })

  it('sends nothing while recognition is Off, also when the network returns', () => {
    MockUsePreferenceUtils.setPreferenceValue('feature.voice.recognition.model_id', 'off')
    renderHook(() => useRecognitionLanguagePreparation())
    settle()
    act(() => void window.dispatchEvent(new Event('online')))
    settle()

    expect(prepare).not.toHaveBeenCalled()
  })
})

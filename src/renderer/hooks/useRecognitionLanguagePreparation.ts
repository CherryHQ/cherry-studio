import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'

import { useSharedCacheSelector } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { voiceService } from '@renderer/services/voice'
import { isVoiceRecognitionOff } from '@renderer/utils/voiceRecognitionPreference'
import { DOWNLOADABLE_TRANSCRIPTION_BUNDLES } from '@shared/ai/localVoice'
import { LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

const logger = loggerService.withContext('useRecognitionLanguagePreparation')

// Startup work and quick setting changes settle before the system helper is asked to download.
export const RECOGNITION_LANGUAGE_PREPARATION_DELAY_MS = 3_000

/**
 * Asks main to install the language asset that on-device recognition will use, so the
 * first dictation does not stop on a missing asset. Main decides whether anything is missing.
 */
export function useRecognitionLanguagePreparation(): void {
  const [onboardingStatus] = usePreference('app.onboarding.provider_setup.status')
  const [recognitionModel] = usePreference('feature.voice.recognition.model_id')
  const [recognitionLanguage] = usePreference('feature.voice.recognition.language')
  const { i18n } = useTranslation()
  const interfaceLanguage = i18n.resolvedLanguage ?? i18n.language
  // A local model finishing or losing its download can change which model Auto resolves to.
  const asrModelStatus = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([snapshots]) =>
    Object.values(DOWNLOADABLE_TRANSCRIPTION_BUNDLES)
      .map((id) => snapshots?.[id]?.status)
      .join(',')
  )

  useEffect(() => {
    if (onboardingStatus === 'pending' || isVoiceRecognitionOff(recognitionModel)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        voiceService.prepareTranscriptionLanguage().catch((error: unknown) => {
          logger.warn('Recognition language preparation request failed', error as Error)
        })
      }, RECOGNITION_LANGUAGE_PREPARATION_DELAY_MS)
    }
    schedule()
    // A download that failed offline is retried when the network returns.
    window.addEventListener('online', schedule)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('online', schedule)
    }
  }, [onboardingStatus, recognitionModel, recognitionLanguage, interfaceLanguage, asrModelStatus])
}

import { useEffect } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { isVoiceRecognitionOff } from '@renderer/utils/voiceRecognitionPreference'
import { isCloudVoiceModelId } from '@shared/ai/voice'

export function useDictationEnabled(): boolean {
  const [modelId] = usePreference('feature.voice.recognition.model_id')
  useEffect(() => {
    void preferenceService.ensureFreshSubscription('feature.voice.recognition.model_id').catch(() => undefined)
  }, [])
  return !isVoiceRecognitionOff(modelId)
}

export function useDictationTitleKey(): 'chat.input.dictation.title' | 'chat.input.dictation.cloud_title' {
  const [modelId] = usePreference('feature.voice.recognition.model_id')
  return modelId && isCloudVoiceModelId(modelId) ? 'chat.input.dictation.cloud_title' : 'chat.input.dictation.title'
}

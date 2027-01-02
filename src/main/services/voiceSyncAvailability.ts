import { voiceLanguageKeys, type VoiceSyncLanguages, type VoiceSyncSettings } from '@data/preferenceSyncReferences'
import { resolveSpeechConfiguration, resolveTranscriptionConfiguration } from '@main/ai/voice/localAdapters'
import { isSpeechModelId, isTranscriptionModelId, TranscriptionLanguageSource } from '@shared/ai/localVoice'

async function recognitionReady(settings: VoiceSyncSettings, locale: string, signal: AbortSignal): Promise<boolean> {
  const raw = settings.recognitionModel
  if (typeof raw !== 'string') return false
  const modelId = raw.trim()
  if (modelId && !isTranscriptionModelId(modelId)) return false
  const resolved = await resolveTranscriptionConfiguration(
    {
      ...(isTranscriptionModelId(modelId) ? { modelId } : {}),
      language: { source: TranscriptionLanguageSource.Explicit, locale }
    },
    signal
  )
  return (
    resolved.status.status === 'ready' &&
    resolved.language?.source === TranscriptionLanguageSource.Explicit &&
    resolved.language.locale === locale
  )
}

async function speechReady(settings: VoiceSyncSettings, language: string, signal: AbortSignal): Promise<boolean> {
  if (typeof settings.speechModel !== 'string' || typeof settings.speechVoice !== 'string') return false
  const modelId = settings.speechModel.trim()
  if (modelId && !isSpeechModelId(modelId)) return false
  const voice = settings.speechVoice.trim()
  const resolved = await resolveSpeechConfiguration(
    {
      ...(isSpeechModelId(modelId) ? { modelId } : {}),
      ...(voice ? { voice } : {}),
      language
    },
    signal
  )
  return resolved.status.status === 'ready' && resolved.language === language
}

function finishVoiceProbe(probe: Promise<boolean>, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (available: boolean) => {
      signal.removeEventListener('abort', abort)
      resolve(available)
    }
    const abort = () => finish(false)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    void probe.then(finish, abort)
  })
}

export async function probeVoiceSyncAvailability(
  settings: VoiceSyncSettings,
  targets: VoiceSyncLanguages,
  signal: AbortSignal
): Promise<VoiceSyncLanguages> {
  signal.throwIfAborted()
  const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(2_000)])
  const recognition = targets[voiceLanguageKeys.recognition]
  const speech = targets[voiceLanguageKeys.speech]
  const [asrReady, ttsReady] = await Promise.all([
    recognition ? finishVoiceProbe(recognitionReady(settings, recognition, probeSignal), probeSignal) : false,
    speech ? finishVoiceProbe(speechReady(settings, speech, probeSignal), probeSignal) : false
  ])
  signal.throwIfAborted()
  return {
    ...(asrReady && recognition ? { [voiceLanguageKeys.recognition]: recognition } : {}),
    ...(ttsReady && speech ? { [voiceLanguageKeys.speech]: speech } : {})
  }
}

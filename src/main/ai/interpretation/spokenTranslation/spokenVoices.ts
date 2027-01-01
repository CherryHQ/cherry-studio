import { listLocalVoices, resolveSpeechConfiguration } from '@main/ai/voice/localAdapters'
import { VoiceRuntimeError } from '@main/ai/voice/VoiceRuntimeError'
import { isSpeechModelId, type LocalSpeechModelId } from '@shared/ai/localVoice'
import type { InterpretationVoice } from '@shared/data/preference/preferenceTypes'
import { localeToRead, voiceLocale } from '@shared/utils/interpretationVoices'

/** Everything a voice adapter needs to read one language. */
export interface SpokenVoice {
  readonly modelId: LocalSpeechModelId
  readonly voice: string
  readonly language: string
}

/** Rejects with `voice_unavailable` instead of taking a voice that nobody chose. */
export async function resolveSpokenVoice(
  language: string,
  choice: InterpretationVoice | undefined,
  signal: AbortSignal
): Promise<SpokenVoice> {
  return choice ? chosenVoice(language, choice, signal) : systemVoice(language, signal)
}

async function chosenVoice(language: string, choice: InterpretationVoice, signal: AbortSignal): Promise<SpokenVoice> {
  const { modelId } = choice
  if (!isSpeechModelId(modelId)) throw new VoiceRuntimeError('voice_unavailable')
  const voice = (await listLocalVoices(modelId, signal)).find(({ id }) => id === choice.voice)
  const locale = voice && localeToRead(language, voice.languages ?? [voice.locale])
  if (!locale) throw new VoiceRuntimeError('voice_unavailable')
  return { modelId, voice: voice.id, language: locale }
}

async function systemVoice(language: string, signal: AbortSignal): Promise<SpokenVoice> {
  const usual = await resolveSpeechConfiguration({ language: voiceLocale(language) }, signal)
  const { modelId } = usual
  if (!modelId) throw new VoiceRuntimeError('voice_unavailable')
  if (usual.voice && usual.language) return { modelId, voice: usual.voice, language: usual.language }
  // The system may have this language only for another region, such as Portuguese for Portugal.
  for (const { id, locale, languages } of await listLocalVoices(modelId, signal)) {
    const other = localeToRead(language, languages ?? [locale])
    if (other) return { modelId, voice: id, language: other }
  }
  throw new VoiceRuntimeError('voice_unavailable')
}

import { application } from '@application'
import { describeVoiceModel } from '@main/ai/voice/localAdapters'
import type { InterpretationDirection, InterpretationEngineStatus } from '@shared/ai/interpretation'
import { LOCAL_TRANSLATION_MODELS } from '@shared/ai/localTranslation'
import { DOWNLOADABLE_TRANSCRIPTION_BUNDLES, LOCAL_VOICE_MODELS } from '@shared/ai/localVoice'
import { checkTranscriptionModel, coversLanguages } from '@shared/ai/modelSuitability'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

/** The engine tells these two apart, so a recogniser has to know both, whoever speaks. */
const SPOKEN_LANGUAGES = ['zh', 'en']

export interface LocalInterpretationModels {
  readonly recognition: LocalModelBundleId
  readonly translation: LocalModelBundleId
}

export interface LocalReadiness {
  readonly status: InterpretationEngineStatus
  readonly name: string
  readonly languages: readonly InterpretationDirection[]
  /** Absent when one of them cannot be used here. */
  readonly models?: LocalInterpretationModels
}

const isKeyOf = <T extends object>(value: PropertyKey, object: T): value is keyof T => Object.hasOwn(object, value)

function installation(id: LocalModelBundleId): InterpretationEngineStatus {
  switch (application.get('LocalModelService').refreshStatus(id).status) {
    case 'ready':
      return 'ready'
    case 'downloading':
      return 'installing'
    case 'unsupported':
      return 'unsupported'
    default:
      return 'needs-download'
  }
}

/** Looks at the two chosen models only: a missing one is reported and never replaced by another. */
export function localReadiness(): LocalReadiness {
  const preferences = application.get('PreferenceService')
  const recognitionId = preferences.get('feature.interpretation.local.recognition_model')
  const translationId = preferences.get('feature.interpretation.local.translation_model')
  const recogniser = LOCAL_VOICE_MODELS.find(({ id }) => id === recognitionId)
  const translator = LOCAL_TRANSLATION_MODELS.find(({ id }) => id === translationId)
  const name = [recogniser?.name ?? recognitionId, translator?.name ?? translationId].join(' + ')
  const heard = recogniser?.transcription?.languages
  const languages = (translator?.measured ?? [])
    .filter(({ from }) => Array.isArray(heard) && coversLanguages(heard, [from]))
    .map(({ from, to }) => ({ source: from, target: to }))
  const suitable =
    checkTranscriptionModel(describeVoiceModel(recognitionId), { live: true, languages: SPOKEN_LANGUAGES }).suitable &&
    languages.some(
      ({ source: from, target: to }) =>
        application.get('TranslationInferenceService').checkModel(translationId, { from, to }).suitable
    )
  if (!suitable || !translator || !isKeyOf(recognitionId, DOWNLOADABLE_TRANSCRIPTION_BUNDLES)) {
    return { status: 'unsupported', name, languages }
  }
  const models: LocalInterpretationModels = {
    recognition: DOWNLOADABLE_TRANSCRIPTION_BUNDLES[recognitionId],
    translation: translator.id
  }
  const states = [installation(models.recognition), installation(models.translation)]
  const status = (['unsupported', 'needs-download', 'installing'] as const).find((state) => states.includes(state))
  return { status: status ?? 'ready', name, languages, models }
}

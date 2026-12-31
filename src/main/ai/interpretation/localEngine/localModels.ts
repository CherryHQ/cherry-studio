import { application } from '@application'
import { describeVoiceModel } from '@main/ai/voice/localAdapters'
import type {
  InterpretationDirection,
  InterpretationEngineStatus,
  InterpretationModelChoice
} from '@shared/ai/interpretation'
import { LOCAL_TRANSLATION_MODELS } from '@shared/ai/localTranslation'
import { DOWNLOADABLE_TRANSCRIPTION_BUNDLES, LOCAL_VOICE_MODELS, X_ASR_MODEL_ID } from '@shared/ai/localVoice'
import {
  checkTranscriptionModel,
  coversLanguages,
  type ModelSuitability,
  type UnsuitableReason
} from '@shared/ai/modelSuitability'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'

/** The engine tells these two apart, so a recogniser has to know both, whoever speaks. */
const SPOKEN_LANGUAGES = ['zh', 'en'] as const

const RECOGNITION_PREFERENCE = 'feature.interpretation.local.recognition_model'
const TRANSLATION_PREFERENCE = 'feature.interpretation.local.translation_model'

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

const reasonsAgainst = (result: ModelSuitability): readonly UnsuitableReason[] =>
  result.suitable ? [] : result.reasons

const againstRecogniser = (modelId: string) =>
  reasonsAgainst(checkTranscriptionModel(describeVoiceModel(modelId), { live: true, languages: SPOKEN_LANGUAGES }))

function againstTranslator(modelId: LocalModelBundleId) {
  const [from, to] = SPOKEN_LANGUAGES
  return reasonsAgainst(application.get('TranslationInferenceService').checkModel(modelId, { from, to }))
}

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
  const recognitionId = preferences.get(RECOGNITION_PREFERENCE)
  const translationId = preferences.get(TRANSLATION_PREFERENCE)
  const recogniser = LOCAL_VOICE_MODELS.find(({ id }) => id === recognitionId)
  const translator = LOCAL_TRANSLATION_MODELS.find(({ id }) => id === translationId)
  const recognition = Object.entries(DOWNLOADABLE_TRANSCRIPTION_BUNDLES).find(([id]) => id === recognitionId)?.[1]
  const name = [recogniser?.name ?? recognitionId, translator?.name ?? translationId].join(' + ')
  const heard = recogniser?.transcription?.languages
  const languages = (translator?.measured ?? [])
    .filter(({ from }) => Array.isArray(heard) && coversLanguages(heard, [from]))
    .map(({ from, to }) => ({ source: from, target: to }))
  if (
    !recognition ||
    !translator ||
    !languages.length ||
    againstRecogniser(recognitionId).length ||
    againstTranslator(translator.id).length
  ) {
    return { status: 'unsupported', name, languages }
  }
  const models: LocalInterpretationModels = { recognition, translation: translator.id }
  const states = [installation(models.recognition), installation(models.translation)]
  const status = (['unsupported', 'needs-download', 'installing'] as const).find((state) => states.includes(state))
  return { status: status ?? 'ready', name, languages, models }
}

/** Recognisers of the operating system are left out, because the engine only loads installed models. */
export function listLocalModels(): Omit<InterpretationModelChoice, 'engineId'>[] {
  const preferences = application.get('PreferenceService')
  const describe = (
    preference: typeof RECOGNITION_PREFERENCE | typeof TRANSLATION_PREFERENCE,
    model: Pick<InterpretationModelChoice, 'role' | 'modelId' | 'name' | 'bundleId' | 'languages' | 'measured'>,
    unusable: readonly UnsuitableReason[]
  ) => ({
    ...model,
    selected: preferences.get(preference) === model.modelId,
    recommended: DefaultPreferences.default[preference] === model.modelId,
    ...(unusable.length && { unusable })
  })
  const recognisers = Object.entries(DOWNLOADABLE_TRANSCRIPTION_BUNDLES).flatMap(([modelId, bundleId]) => {
    const facts = LOCAL_VOICE_MODELS.find(({ id }) => id === modelId)
    const languages = facts?.transcription?.languages
    if (!facts || !Array.isArray(languages)) return []
    const measured = modelId === X_ASR_MODEL_ID
    return describe(
      RECOGNITION_PREFERENCE,
      { role: 'recognition', modelId, name: facts.name, bundleId, languages, measured },
      againstRecogniser(modelId)
    )
  })
  const translators = LOCAL_TRANSLATION_MODELS.map(({ id, name, languages, measured }) =>
    describe(
      TRANSLATION_PREFERENCE,
      {
        role: 'translation',
        modelId: id,
        name,
        bundleId: id,
        languages: Object.keys(languages),
        measured: measured.length > 0
      },
      againstTranslator(id)
    )
  )
  return [...recognisers, ...translators]
}

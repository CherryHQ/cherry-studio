import {
  DEFAULT_SPEECH_SPEED,
  TranscriptionLanguageSource,
  VoiceModelSupport,
  VoiceResourceOperation,
  type LocalSpeechModelId,
  type LocalVoiceModelDescriptor,
  type LocalTranscriptionModelId,
  type LocalVoiceModelId,
  type VoiceModelLookup
} from '@shared/ai/localVoice'
import type { InputFor, OutputFor } from '@shared/ipc/types'

import { appleSpeechDefinition, appleTranscriptionDefinition } from './localAdapters/apple'
import { funAsrTranscriptionDefinition } from './localAdapters/funasr'
import { kokoroSpeechDefinition } from './localAdapters/kokoroTts'
import { qwen3AsrTranscriptionDefinition } from './localAdapters/qwen3Asr'
import { qwen3SpeechDefinition } from './localAdapters/qwen3Tts'
import { windowsSpeechDefinition, windowsTranscriptionDefinition } from './localAdapters/windows'
import { xAsrTranscriptionDefinition } from './localAdapters/xAsr'
import type { LocalVoiceStatus, SpeechModelDefinition, TranscriptionModelDefinition } from './voiceModelTypes'
import {
  getVoiceEnvironment,
  resolveDefaultAsrModel,
  resolveDefaultSpeechModel,
  type VoiceEnvironment
} from './voicePlatform'
import { VoiceRuntimeError } from './VoiceRuntimeError'

export { voiceAudioProcess } from './localAdapters/voiceAudioProcess'
export type { LocalVoiceStatus } from './voiceModelTypes'

/** Automatic selection takes the first ready model, so a new one goes last. */
const transcriptionDefinitions: readonly TranscriptionModelDefinition[] = [
  appleTranscriptionDefinition,
  windowsTranscriptionDefinition,
  funAsrTranscriptionDefinition,
  qwen3AsrTranscriptionDefinition,
  xAsrTranscriptionDefinition
]
const speechDefinitions: readonly SpeechModelDefinition[] = [
  appleSpeechDefinition,
  windowsSpeechDefinition,
  qwen3SpeechDefinition,
  kokoroSpeechDefinition
]
const definitions = [...transcriptionDefinitions, ...speechDefinitions]

function describeDefinition(
  definition: SpeechModelDefinition | TranscriptionModelDefinition,
  environment: VoiceEnvironment
): LocalVoiceModelDescriptor {
  const voiceCapabilities =
    'speechOperations' in definition
      ? { speech: definition.speechOperations.map(({ input, output }) => ({ input, output })) }
      : {
          transcription: definition.transcriptionOperations(environment).map(({ input, output }) => ({ input, output }))
        }
  return { ...definition.describe(environment), voiceCapabilities }
}

export function describeVoiceModel(modelId: string, environment = getVoiceEnvironment()): VoiceModelLookup {
  const definition = definitions.find((model) => model.id === modelId)
  return definition
    ? { support: definition.support(environment), model: describeDefinition(definition, environment) }
    : { support: VoiceModelSupport.UnknownModel, model: null }
}

export function listVoiceModels(environment = getVoiceEnvironment()) {
  return {
    models: definitions
      .filter((model) => model.support(environment) === VoiceModelSupport.Supported)
      .map((model) => describeDefinition(model, environment)),
    defaultAsrModelId: resolveDefaultAsrModel(environment),
    defaultSpeechModelId: resolveDefaultSpeechModel(environment)
  }
}

function transcriptionDefinition(modelId: LocalTranscriptionModelId) {
  const definition = transcriptionDefinitions.find((model) => model.id === modelId)
  if (!definition) throw new VoiceRuntimeError('unsupported')
  return definition
}

function speechDefinition(modelId: LocalSpeechModelId) {
  const definition = speechDefinitions.find((model) => model.id === modelId)
  if (!definition) throw new VoiceRuntimeError('unsupported')
  return definition
}

function requireSupport(
  definition: TranscriptionModelDefinition | SpeechModelDefinition,
  environment = getVoiceEnvironment()
) {
  if (definition.support(environment) !== VoiceModelSupport.Supported) throw new VoiceRuntimeError('unsupported')
}

export function getVoiceAdapterId(modelId: LocalVoiceModelId): string {
  const definition = definitions.find((model) => model.id === modelId)
  if (!definition) throw new VoiceRuntimeError('unsupported')
  return definition.adapterId
}

export function resolveTranscriptionRequest(
  input: Pick<InputFor<'ai.transcription.generate'>, 'modelId' | 'language'>,
  environment: VoiceEnvironment = getVoiceEnvironment()
) {
  const modelId = input.modelId ?? resolveDefaultAsrModel(environment)
  if (!modelId) throw new VoiceRuntimeError('unsupported')
  const definition = transcriptionDefinition(modelId)
  requireSupport(definition, environment)
  const { localeSelection } = definition.describe(environment)
  const selection = input.language
  if (!localeSelection && selection?.source === TranscriptionLanguageSource.Explicit)
    throw new VoiceRuntimeError('invalid_request')
  const language = localeSelection
    ? !selection || selection.source === TranscriptionLanguageSource.ModelDefault
      ? localeSelection.defaultLocale
      : selection.locale
    : undefined
  return { modelId, adapterId: definition.adapterId, options: { language } }
}

export function resolveSpeechRequest(
  input: Pick<InputFor<'ai.speech.generate'>, 'modelId' | 'voice' | 'language' | 'speed'>,
  environment = getVoiceEnvironment()
) {
  const modelId = input.modelId ?? resolveDefaultSpeechModel(environment)
  if (!modelId) throw new VoiceRuntimeError('unsupported')
  const definition = speechDefinition(modelId)
  requireSupport(definition, environment)
  return {
    modelId,
    options: { voice: input.voice, language: input.language, speed: input.speed ?? DEFAULT_SPEECH_SPEED }
  }
}

export function getSpeechOperations(modelId: LocalSpeechModelId) {
  const definition = speechDefinition(modelId)
  requireSupport(definition)
  return definition.speechOperations
}

export function getTranscriptionOperations(modelId: LocalTranscriptionModelId) {
  const definition = transcriptionDefinition(modelId)
  requireSupport(definition)
  return definition.transcriptionOperations(getVoiceEnvironment())
}

export async function getLocalVoiceStatus(
  modelId: LocalVoiceModelId,
  options: { language?: string; voice?: string } = {},
  signal?: AbortSignal
): Promise<LocalVoiceStatus> {
  if (signal?.aborted) throw new VoiceRuntimeError('aborted')
  const definition = definitions.find((model) => model.id === modelId)
  if (!definition) throw new VoiceRuntimeError('unsupported')
  if (definition.support(getVoiceEnvironment()) !== VoiceModelSupport.Supported)
    return { status: 'unsupported', reason: 'unsupported' }
  return definition.status(options, signal)
}

export function listLocalVoices(modelId: LocalSpeechModelId, signal?: AbortSignal) {
  const definition = speechDefinition(modelId)
  requireSupport(definition)
  return definition.voices(signal)
}

export function listLocalAsrLocales(modelId: LocalTranscriptionModelId, signal?: AbortSignal) {
  const definition = transcriptionDefinition(modelId)
  requireSupport(definition)
  return definition.locales(signal)
}

export function installVoiceLocale(modelId: LocalTranscriptionModelId, language: string, signal?: AbortSignal) {
  const definition = transcriptionDefinition(modelId)
  requireSupport(definition)
  if (
    !definition.installLocale ||
    !definition.describe(getVoiceEnvironment()).resourceOperations.includes(VoiceResourceOperation.InstallLocale)
  )
    throw new VoiceRuntimeError('unsupported')
  return definition.installLocale(language, signal)
}

export function downloadVoiceModel(modelId: LocalVoiceModelId) {
  const definition = definitions.find((model) => model.id === modelId)
  if (!definition) throw new VoiceRuntimeError('unsupported')
  requireSupport(definition)
  if (!definition.download) throw new VoiceRuntimeError('unsupported')
  return definition.download()
}

export function cancelVoiceModelDownload(modelId: LocalVoiceModelId) {
  const definition = definitions.find((model) => model.id === modelId)
  if (!definition) throw new VoiceRuntimeError('unsupported')
  requireSupport(definition)
  if (!definition.cancelDownload) throw new VoiceRuntimeError('unsupported')
  return definition.cancelDownload()
}

export function removeVoiceModel(modelId: LocalVoiceModelId) {
  const definition = definitions.find((model) => model.id === modelId)
  if (!definition) throw new VoiceRuntimeError('unsupported')
  requireSupport(definition)
  if (!definition.remove) throw new VoiceRuntimeError('unsupported')
  return definition.remove()
}

/** Resolve automatic selection without downloading or replacing an explicit choice. */
export async function resolveTranscriptionConfiguration(
  input: InputFor<'ai.voice.transcription.resolve'>,
  signal?: AbortSignal,
  environment = getVoiceEnvironment()
): Promise<OutputFor<'ai.voice.transcription.resolve'>> {
  const candidates = input.modelId
    ? [input.modelId]
    : transcriptionDefinitions
        .filter((model) => model.support(environment) === VoiceModelSupport.Supported)
        .map((model) => model.id)
  let fallback: OutputFor<'ai.voice.transcription.resolve'> | undefined
  for (const modelId of candidates) {
    signal?.throwIfAborted()
    try {
      const plan = resolveTranscriptionRequest({ ...input, modelId }, environment)
      const status = await transcriptionDefinition(modelId).status(plan.options, signal)
      const selection = {
        capabilities: {
          transcription: transcriptionDefinition(modelId)
            .transcriptionOperations(environment)
            .map(({ input, output }) => ({
              input,
              output
            }))
        },
        modelId,
        language: plan.options.language
          ? { source: TranscriptionLanguageSource.Explicit, locale: plan.options.language }
          : { source: TranscriptionLanguageSource.ModelDefault },
        status
      }
      fallback ??= selection
      if (status.status === 'ready' || input.modelId) return selection
    } catch (error) {
      if (signal?.aborted) throw error
      const reason = error instanceof VoiceRuntimeError ? error.reason : 'operation_failed'
      const status: LocalVoiceStatus = {
        status: reason === 'unsupported' ? 'unsupported' : 'failed',
        reason
      }
      fallback ??= { modelId, language: input.language, status }
      if (input.modelId) return fallback
    }
  }
  return fallback ?? { status: { status: 'unsupported', reason: 'unsupported' } }
}

export async function resolveSpeechConfiguration(
  input: InputFor<'ai.voice.speech.resolve'>,
  signal?: AbortSignal,
  environment = getVoiceEnvironment()
): Promise<OutputFor<'ai.voice.speech.resolve'>> {
  const modelId = input.modelId ?? resolveDefaultSpeechModel(environment)
  const selection = { ...input, modelId, speed: input.speed ?? DEFAULT_SPEECH_SPEED }
  if (!modelId || speechDefinition(modelId).support(environment) !== VoiceModelSupport.Supported)
    return { ...selection, status: { status: 'unsupported', reason: 'unsupported' } }
  const definition = speechDefinition(modelId)
  const voice = input.voice
    ? (await definition.voices(signal)).find((voice) => voice.id === input.voice)
    : await definition.getDefaultVoice(input.language, signal)
  signal?.throwIfAborted()
  const language = input.language
    ? (voice?.languages ?? (voice ? [voice.locale] : [])).find(
        (locale) => locale.toLowerCase() === input.language!.toLowerCase()
      )
    : voice?.locale
  if (!voice || !language) return { ...selection, status: { status: 'not_installed', reason: 'voice_unavailable' } }
  const resolved = { ...selection, voice: voice.id, language }
  return { ...resolved, status: await definition.status(resolved, signal) }
}

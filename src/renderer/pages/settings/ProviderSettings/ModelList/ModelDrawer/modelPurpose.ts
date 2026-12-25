import {
  ENDPOINT_TYPE,
  type EndpointType,
  MODALITY,
  type Modality,
  MODEL_CAPABILITY,
  type ModelCapability
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { matchesPreset } from '@shared/utils/provider'
import { isSystemProviderId } from '@shared/utils/systemProviderId'

import type { ModelDrawerMode } from './types'

export type ModelPurpose = 'chat' | 'image-generation' | 'image-edit' | 'video-generation'

export const MODEL_CHAT_ENDPOINT_TYPES = [
  ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  ENDPOINT_TYPE.OPENAI_RESPONSES,
  ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
] as const

export type ModelChatEndpointType = (typeof MODEL_CHAT_ENDPOINT_TYPES)[number]

export interface ModelPurposeFields {
  endpointTypes?: readonly EndpointType[]
  capabilities?: readonly ModelCapability[]
  inputModalities?: readonly Modality[]
  outputModalities?: readonly Modality[]
}

export interface AppliedModelPurposeFields {
  endpointTypes: EndpointType[]
  capabilities: ModelCapability[]
  inputModalities?: Modality[]
  outputModalities?: Modality[]
}

export interface ApplyModelPurposeOptions {
  chatEndpointType?: ModelChatEndpointType
  previousPurpose?: ModelPurpose
}

type ModelDrawerProvider = Pick<Provider, 'id' | 'presetProviderId'>
type ProviderChatEndpoints = Pick<Provider, 'defaultChatEndpoint' | 'endpointConfigs'>

function isModelChatEndpointType(endpointType: string | undefined): endpointType is ModelChatEndpointType {
  return MODEL_CHAT_ENDPOINT_TYPES.some((candidate) => candidate === endpointType)
}

function addUnique<T>(items: readonly T[] | undefined, item: T): T[] {
  const next = [...(items ?? [])]
  if (!next.includes(item)) {
    next.push(item)
  }
  return next
}

function removeItem<T>(items: readonly T[] | undefined, item: T): T[] | undefined {
  return items?.filter((candidate) => candidate !== item)
}

export function getModelDrawerMode(provider: ModelDrawerProvider): ModelDrawerMode {
  if (matchesPreset(provider, 'new-api') || matchesPreset(provider, 'cherryin') || matchesPreset(provider, 'aionly')) {
    return 'endpoint-types'
  }
  if (provider.presetProviderId == null && !isSystemProviderId(provider.id)) {
    return 'purpose'
  }
  return 'legacy'
}

export function getProviderChatEndpointTypes(provider: ProviderChatEndpoints): ModelChatEndpointType[] {
  const endpointTypes: ModelChatEndpointType[] = []

  if (isModelChatEndpointType(provider.defaultChatEndpoint)) {
    endpointTypes.push(provider.defaultChatEndpoint)
  }

  for (const endpointType of Object.keys(provider.endpointConfigs ?? {})) {
    if (isModelChatEndpointType(endpointType) && !endpointTypes.includes(endpointType)) {
      endpointTypes.push(endpointType)
    }
  }

  return endpointTypes
}

export function inferModelPurpose(fields: ModelPurposeFields): ModelPurpose {
  const primaryEndpointType = fields.endpointTypes?.[0]

  if (primaryEndpointType === ENDPOINT_TYPE.OPENAI_VIDEO_GENERATION) {
    return 'video-generation'
  }
  if (primaryEndpointType === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT) {
    return 'image-edit'
  }
  if (primaryEndpointType === ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION) {
    return 'image-generation'
  }
  if (!primaryEndpointType && fields.capabilities?.includes(MODEL_CAPABILITY.VIDEO_GENERATION)) {
    return 'video-generation'
  }
  if (!primaryEndpointType && fields.capabilities?.includes(MODEL_CAPABILITY.IMAGE_GENERATION)) {
    return 'image-generation'
  }
  return 'chat'
}

const PURPOSE_EXCLUSION_TOKENS = new Set([
  'chat',
  'vl',
  'vision',
  'omni',
  'understand',
  'understanding',
  'instruct',
  'reasoning',
  'think',
  'thinking',
  'coder',
  'code',
  'embed',
  'embedding',
  'rerank',
  'reranker',
  'asr',
  'tts',
  'whisper',
  'transcribe',
  'speech',
  'audio',
  'llm',
  'vlm'
])

const VIDEO_GENERATION_TOKENS = new Set([
  'video',
  't2v',
  'i2v',
  'r2v',
  'v2v',
  'text2video',
  'img2video',
  'image2video',
  'sora',
  'veo',
  'kling',
  'seedance',
  'vidu'
])

const IMAGE_EDIT_TOKENS = new Set(['inpaint', 'i2i', 'img2img', 'image2image'])

const IMAGE_GENERATION_TOKENS = new Set([
  'image',
  'images',
  't2i',
  'text2img',
  'text2image',
  'imagen',
  'flux',
  'dall',
  'dalle',
  'sdxl',
  'midjourney',
  'seedream',
  'kolors',
  'ideogram',
  'recraft'
])

/**
 * Conservative Add Model form preselection from a raw model ID.
 * Never used for runtime `isNonChatModel` checks or silent persistence.
 */
export function suggestModelPurposeFromId(modelId: string): ModelPurpose | null {
  const trimmed = modelId.trim()
  if (!trimmed || trimmed.includes(',') || trimmed.includes('，')) {
    return null
  }
  const baseName = (trimmed.split('/').pop() ?? trimmed).toLowerCase()
  const tokens = baseName.split(/[-_.:/\s]+/).filter(Boolean)
  if (tokens.some((token) => PURPOSE_EXCLUSION_TOKENS.has(token))) {
    return null
  }
  if (tokens.some((token) => VIDEO_GENERATION_TOKENS.has(token))) {
    return 'video-generation'
  }
  const hasImageToken = tokens.some((token) => token === 'image' || token === 'images')
  if (tokens.some((token) => IMAGE_EDIT_TOKENS.has(token)) || (hasImageToken && tokens.includes('edit'))) {
    return 'image-edit'
  }
  if (tokens.some((token) => IMAGE_GENERATION_TOKENS.has(token))) {
    return 'image-generation'
  }
  return null
}

export function getInitialChatEndpointType(
  fields: ModelPurposeFields,
  fallback: ModelChatEndpointType = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
): ModelChatEndpointType {
  return fields.endpointTypes?.find(isModelChatEndpointType) ?? fallback
}

export function applyModelPurpose(
  fields: ModelPurposeFields,
  purpose: ModelPurpose,
  options: ApplyModelPurposeOptions = {}
): AppliedModelPurposeFields {
  const previousPurpose = options.previousPurpose ?? inferModelPurpose(fields)
  let capabilities = [...(fields.capabilities ?? [])]
  let inputModalities = fields.inputModalities ? [...fields.inputModalities] : undefined
  let outputModalities = fields.outputModalities ? [...fields.outputModalities] : undefined

  if (previousPurpose !== 'chat') {
    if (previousPurpose === 'video-generation') {
      capabilities = capabilities.filter((capability) => capability !== MODEL_CAPABILITY.VIDEO_GENERATION)
      outputModalities = removeItem(outputModalities, MODALITY.VIDEO)
    } else {
      capabilities = capabilities.filter((capability) => capability !== MODEL_CAPABILITY.IMAGE_GENERATION)
      outputModalities = removeItem(outputModalities, MODALITY.IMAGE)

      if (previousPurpose === 'image-edit' && !capabilities.includes(MODEL_CAPABILITY.IMAGE_RECOGNITION)) {
        inputModalities = removeItem(inputModalities, MODALITY.IMAGE)
      }
    }
  }

  if (purpose === 'chat') {
    return {
      endpointTypes: [
        options.chatEndpointType ?? getInitialChatEndpointType(fields, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
      ],
      capabilities,
      inputModalities,
      outputModalities
    }
  }

  if (purpose === 'video-generation') {
    capabilities = addUnique(capabilities, MODEL_CAPABILITY.VIDEO_GENERATION)
    outputModalities = addUnique(outputModalities, MODALITY.VIDEO)

    return {
      endpointTypes: [ENDPOINT_TYPE.OPENAI_VIDEO_GENERATION],
      capabilities,
      inputModalities,
      outputModalities
    }
  }

  capabilities = addUnique(capabilities, MODEL_CAPABILITY.IMAGE_GENERATION)
  outputModalities = addUnique(outputModalities, MODALITY.IMAGE)

  if (purpose === 'image-edit') {
    inputModalities = addUnique(inputModalities, MODALITY.IMAGE)
  }

  return {
    endpointTypes: [purpose === 'image-edit' ? ENDPOINT_TYPE.OPENAI_IMAGE_EDIT : ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
    capabilities,
    inputModalities,
    outputModalities
  }
}

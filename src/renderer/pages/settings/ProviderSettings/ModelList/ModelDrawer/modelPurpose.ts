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

import type { ModelDrawerMode } from './types'

export type ModelPurpose = 'chat' | 'image-generation' | 'image-edit' | 'image-generation-and-edit'

const IMAGE_ENDPOINTS: Record<Exclude<ModelPurpose, 'chat'>, EndpointType[]> = {
  'image-generation': [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
  'image-edit': [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
  'image-generation-and-edit': [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]
}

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
  explicitVision?: boolean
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
  // A pre-existing custom row that collides with a later preset id (e.g. `modelrush`
  // created before the preset shipped) keeps custom behavior: only rows with persisted
  // preset identity are treated as system/legacy. Mirrors `getProviderDisplayName`.
  if (provider.presetProviderId == null) {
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

  if (primaryEndpointType === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT) {
    return fields.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION)
      ? 'image-generation-and-edit'
      : 'image-edit'
  }
  if (primaryEndpointType === ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION) {
    return fields.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_IMAGE_EDIT)
      ? 'image-generation-and-edit'
      : 'image-generation'
  }
  if (!primaryEndpointType && fields.capabilities?.includes(MODEL_CAPABILITY.IMAGE_GENERATION)) {
    return 'image-generation'
  }
  return 'chat'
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
    capabilities = capabilities.filter((capability) => capability !== MODEL_CAPABILITY.IMAGE_GENERATION)
    outputModalities = removeItem(outputModalities, MODALITY.IMAGE)

    if (
      IMAGE_ENDPOINTS[previousPurpose].includes(ENDPOINT_TYPE.OPENAI_IMAGE_EDIT) &&
      !capabilities.includes(MODEL_CAPABILITY.IMAGE_RECOGNITION)
    ) {
      inputModalities = removeItem(inputModalities, MODALITY.IMAGE)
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

  capabilities = addUnique(capabilities, MODEL_CAPABILITY.IMAGE_GENERATION)
  outputModalities = addUnique(outputModalities, MODALITY.IMAGE)

  const endpointTypes = [...IMAGE_ENDPOINTS[purpose]]
  if (endpointTypes.includes(ENDPOINT_TYPE.OPENAI_IMAGE_EDIT)) {
    // Editing always needs image input. Record Vision separately so it survives reopening the drawer.
    if (options.explicitVision) capabilities = addUnique(capabilities, MODEL_CAPABILITY.IMAGE_RECOGNITION)
    inputModalities = addUnique(inputModalities, MODALITY.IMAGE)
  }

  return {
    endpointTypes,
    capabilities,
    inputModalities,
    outputModalities
  }
}

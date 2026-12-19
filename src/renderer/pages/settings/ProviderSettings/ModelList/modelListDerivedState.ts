import { sortBy } from 'es-toolkit/compat'

import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE, parseUniqueModelId } from '@shared/data/types/model'
import {
  deriveModelGroupName,
  isEmbeddingModel,
  isGenerateAudioModel,
  isGenerateImageModel,
  isGenerateVideoModel,
  isNonChatModel,
  isRerankModel,
  isSpeechToTextModel
} from '@shared/utils/model'

import { normalizeModelGroupName } from './grouping'
import { isOfficiallyFreeModel } from './modelPricingStatus'
import { filterProviderSettingModelsByKeywords, getDuplicateProviderSettingModelNames } from './utils'

export type ModelGroups = Record<string, Model[]>
interface GroupModelsOptions {
  preferModelGroup?: boolean
}

// The manage/pull drawer filters by model TYPE (primary purpose), not by the
// overlapping capability flags. Order mirrors the drawer's tab row.
export const MODEL_LIST_CAPABILITY_FILTERS = [
  'all',
  'text',
  'image',
  'embedding',
  'audio',
  'video',
  'rerank',
  'speech',
  'transcription'
] as const

export type ModelListCapabilityFilter = (typeof MODEL_LIST_CAPABILITY_FILTERS)[number]
export type ModelListFilter = ModelListCapabilityFilter | 'failed'
export type ModelListCapabilityCounts = Record<ModelListCapabilityFilter, number>

export type ModelListDerivedState = {
  filteredModels: Model[]
  capabilityOptions: readonly ModelListCapabilityFilter[]
  capabilityModelCounts: ModelListCapabilityCounts
  freeModelCount: number
  totalFailedModelCount: number
  failedModelCount: number
  duplicateModelNames: Set<string>
  modelCount: number
  hasVisibleModels: boolean
  hasNoModels: boolean
}

type CalculateModelListDerivedStateInput = {
  models: Model[]
  searchText: string
  freeOnly?: boolean
  selectedFilter: ModelListFilter
  failedModelIds: ReadonlySet<string>
}

function getModelIdGroupName(model: Model): string | undefined {
  const modelId = model.apiModelId ?? parseUniqueModelId(model.id).modelId
  return deriveModelGroupName(modelId)
}

/**
 * Groups in an explicit order: first appearance in `models`, or alphabetical
 * when `preserveGroupOrder` is false.
 *
 * This is the order-preserving view, and a `ModelGroups` record cannot carry
 * that order. JavaScript enumerates integer-like keys in ascending numeric
 * order ahead of insertion order, so a group named `10` always surfaces before
 * `2` no matter which order the models were in. Group names come from
 * `model.group`, which is free text, so `10` and `2` are names a user can
 * genuinely create. Callers that render an ordered list must read this rather
 * than `Object.keys(groupModels(...))`.
 */
export const groupModelEntries = (
  models: Model[],
  preserveGroupOrder = false,
  options: GroupModelsOptions = {}
): Array<[string, Model[]]> => {
  const grouped = new Map<string, Model[]>()
  for (const model of models) {
    const inferredGroup = getModelIdGroupName(model)
    const hasLegacyProviderGroup = inferredGroup !== undefined && model.group?.trim() === model.providerId
    const shouldPreferStoredGroup = options.preferModelGroup && !hasLegacyProviderGroup
    const preferredGroup = shouldPreferStoredGroup ? model.group : inferredGroup
    const fallbackGroup = shouldPreferStoredGroup ? inferredGroup : model.group
    const groupName = normalizeModelGroupName(preferredGroup, fallbackGroup ?? model.providerId)
    const bucket = grouped.get(groupName)
    if (bucket) {
      bucket.push(model)
    } else {
      grouped.set(groupName, [model])
    }
  }

  const entries = Array.from(grouped.entries())
  return preserveGroupOrder ? entries : sortBy(entries, [0])
}

/**
 * The same grouping as a plain record, for callers that only look a group up by
 * name or count its members. Consumers that render an ordered list need
 * {@link groupModelEntries} instead.
 */
export const groupModels = (
  models: Model[],
  preserveGroupOrder = false,
  options: GroupModelsOptions = {}
): ModelGroups =>
  groupModelEntries(models, preserveGroupOrder, options).reduce((acc, [key, value]) => {
    acc[key] = value
    return acc
  }, {} as ModelGroups)

// Text-to-speech is the only audio-output sub-kind we can single out from
// generic audio generation today (the `AUDIO_GENERATION` capability backs
// both); the dedicated endpoint is the distinguishing signal.
const isTextToSpeechModel = (model: Model): boolean =>
  model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH) ?? false

export const matchesCapabilityFilter = (model: Model, selectedCapabilityFilter: ModelListCapabilityFilter): boolean => {
  switch (selectedCapabilityFilter) {
    case 'text':
      return !isNonChatModel(model)
    case 'image':
      return isGenerateImageModel(model)
    case 'embedding':
      return isEmbeddingModel(model)
    case 'audio':
      // "Generate audio", excluding text-to-speech (which has its own tab).
      return isGenerateAudioModel(model) && !isTextToSpeechModel(model)
    case 'video':
      return isGenerateVideoModel(model)
    case 'rerank':
      return isRerankModel(model)
    case 'speech':
      return isTextToSpeechModel(model)
    case 'transcription':
      return isSpeechToTextModel(model)
    default:
      return true
  }
}

export const applyModelFilters = (
  models: Model[],
  searchText: string,
  selectedCapabilityFilter: ModelListCapabilityFilter
): Model[] => {
  const searchedModels = searchText ? filterProviderSettingModelsByKeywords(searchText, models) : models
  if (selectedCapabilityFilter === 'all') {
    return searchedModels
  }

  return searchedModels.filter((model) => matchesCapabilityFilter(model, selectedCapabilityFilter))
}

export const countModelsInGroups = (groups: ModelGroups | ReadonlyArray<readonly [string, Model[]]>): number => {
  const buckets = Array.isArray(groups) ? groups.map(([, models]) => models) : Object.values(groups)
  return buckets.reduce((acc, group) => acc + group.length, 0)
}

export const getCapabilityModelCounts = (models: Model[]): ModelListCapabilityCounts => {
  const counts = Object.fromEntries(
    MODEL_LIST_CAPABILITY_FILTERS.map((filter) => [filter, 0])
  ) as ModelListCapabilityCounts
  counts.all = models.length

  for (const model of models) {
    for (const filter of MODEL_LIST_CAPABILITY_FILTERS) {
      if (filter !== 'all' && matchesCapabilityFilter(model, filter)) {
        counts[filter] += 1
      }
    }
  }

  return counts
}

export const calculateModelListDerivedState = ({
  models,
  searchText,
  selectedFilter,
  freeOnly = false,
  failedModelIds
}: CalculateModelListDerivedStateInput): ModelListDerivedState => {
  const searchedModels = applyModelFilters(models, searchText, 'all')
  const freeModels = searchedModels.filter(isOfficiallyFreeModel)
  const pricedModels = freeOnly ? freeModels : searchedModels
  const totalFailedModelCount = searchedModels.filter((model) => failedModelIds.has(model.id)).length
  const capabilityFilteredModels =
    selectedFilter === 'failed' ? pricedModels : applyModelFilters(pricedModels, '', selectedFilter)
  const filteredModels =
    selectedFilter === 'failed'
      ? capabilityFilteredModels.filter((model) => failedModelIds.has(model.id))
      : capabilityFilteredModels

  return {
    filteredModels,
    freeModelCount: freeModels.length,
    capabilityOptions: MODEL_LIST_CAPABILITY_FILTERS,
    capabilityModelCounts: getCapabilityModelCounts(pricedModels),
    totalFailedModelCount,
    failedModelCount: freeOnly
      ? freeModels.filter((model) => failedModelIds.has(model.id)).length
      : totalFailedModelCount,
    duplicateModelNames: getDuplicateProviderSettingModelNames(models),
    modelCount: filteredModels.length,
    hasVisibleModels: filteredModels.length > 0,
    hasNoModels: models.length === 0
  }
}

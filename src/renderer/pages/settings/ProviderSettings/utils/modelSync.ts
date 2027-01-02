import { isEmpty } from 'es-toolkit/compat'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { CreateModelDto, ProviderReasoningDto } from '@shared/data/api/schemas/models'
import type { ConcreteApiPaths } from '@shared/data/api/types'
import {
  type EndpointType as RuntimeEndpointType,
  type ListedModels,
  MODALITY,
  type Modality,
  type Model,
  parseUniqueModelId,
  type RuntimeModelPricing,
  RuntimeModelPricingSchema,
  type RuntimeReasoning
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isNewApiProvider, matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

const logger = loggerService.withContext('ProviderModelSync')

export type ModelSyncErrorCode = 'NO_ENABLED_API_KEY'

export class ModelSyncError extends Error {
  constructor(
    message: string,
    public readonly code: ModelSyncErrorCode,
    public readonly meta?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'ModelSyncError'
  }
}

type ProviderResolveModelsPath = Extract<ConcreteApiPaths, `/providers/${string}/models:resolve`>
type ModelSyncProviderEndpointSource = Pick<Provider, 'id' | 'presetProviderId' | 'defaultChatEndpoint'>

const resolveModelsPath = (providerId: string): ProviderResolveModelsPath => `/providers/${providerId}/models:resolve`

/** Extract intrinsic provider controls only; catalog defaultEffort must never become a user override. */
export function toProviderReasoningDto(
  reasoning: Pick<RuntimeReasoning, 'controls' | 'thinkingTokenLimits'> | undefined
): ProviderReasoningDto | undefined {
  if (!reasoning?.controls?.length) {
    return undefined
  }
  return {
    controls: reasoning.controls,
    ...(reasoning.thinkingTokenLimits ? { thinkingTokenLimits: reasoning.thinkingTokenLimits } : {})
  }
}

export function resolveCreateModelEndpointTypes(
  provider: ModelSyncProviderEndpointSource | null | undefined,
  model: Pick<Model, 'endpointTypes'>
): RuntimeEndpointType[] | undefined {
  if (model.endpointTypes?.length) {
    return [...model.endpointTypes]
  }

  if (!provider || !isNewApiProvider(provider as Provider)) {
    return undefined
  }

  return provider.defaultChatEndpoint ? [provider.defaultChatEndpoint] : undefined
}

function getRawModelId(model: Pick<Partial<Model>, 'apiModelId' | 'id'>): string {
  return model.apiModelId ?? (model.id ? parseUniqueModelId(model.id).modelId : '')
}

const MODALITY_SET: ReadonlySet<string> = new Set(Object.values(MODALITY))

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function sanitizeModalities(modalities: readonly Modality[] | undefined): Modality[] | undefined {
  if (!modalities?.length) return undefined
  const valid = modalities.filter((modality): modality is Modality => MODALITY_SET.has(modality))
  return valid.length > 0 ? [...new Set(valid)] : undefined
}

function sanitizeRuntimePricing(pricing: Model['pricing']): RuntimeModelPricing | undefined {
  if (!pricing) return undefined
  const parsed = RuntimeModelPricingSchema.safeParse(pricing)
  return parsed.success ? parsed.data : undefined
}

export function toCreateModelDto(
  providerId: string,
  model: Model,
  endpointTypes?: RuntimeEndpointType[]
): CreateModelDto {
  const modelId = getRawModelId(model)
  const resolvedEndpointTypes = endpointTypes?.length ? endpointTypes : model.endpointTypes
  const capabilities = !model.presetModelId && model.capabilities?.length ? model.capabilities : undefined
  const providerReasoning = !model.presetModelId ? toProviderReasoningDto(model.reasoning) : undefined
  const inputModalities = sanitizeModalities(model.inputModalities)
  const outputModalities = sanitizeModalities(model.outputModalities)
  const pricing = sanitizeRuntimePricing(model.pricing)

  return {
    providerId,
    modelId,
    name: model.name,
    group: model.group,
    ...(capabilities ? { capabilities: [...capabilities] } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(resolvedEndpointTypes?.length ? { endpointTypes: [...resolvedEndpointTypes] } : {}),
    // Preserve discovered limits and offer metadata (e.g. Ollama `/api/show`, oMLX, UncensoredLabs
    // `/v1/models`) through creation; for preset-backed models matching the registry baseline,
    // ModelService strips baseline-equal fields from the stored delta so registry defaults stay inherited.
    ...(isPositiveSafeInteger(model.contextWindow) ? { contextWindow: model.contextWindow } : {}),
    ...(isPositiveSafeInteger(model.maxInputTokens) ? { maxInputTokens: model.maxInputTokens } : {}),
    ...(isPositiveSafeInteger(model.maxOutputTokens) ? { maxOutputTokens: model.maxOutputTokens } : {}),
    ...(model.supportsStreaming === false ? { supportsStreaming: false } : {}),
    ...(pricing ? { pricing } : {}),
    ...(providerReasoning ? { providerReasoning } : {})
  }
}

/** How long optional OpenRouter catalog enrichment may delay a manual add before being skipped. */
export const PROVIDER_REASONING_LOOKUP_TIMEOUT_MS = 2000

/**
 * Resolve provider-declared intrinsic reasoning controls for manually added models on providers
 * whose model listing publishes inline reasoning metadata (OpenRouter). Non-OpenRouter providers
 * return immediately with zero network traffic so manual add never stalls unrelated gateways.
 */
export async function resolveProviderReasoningForManualAdd(
  provider: Pick<Provider, 'id' | 'presetProviderId'>,
  modelIds: readonly string[]
): Promise<Map<string, ProviderReasoningDto>> {
  const reasonings = new Map<string, ProviderReasoningDto>()
  if (!matchesPreset(provider, SystemProviderIds.openrouter)) {
    return reasonings
  }

  const ids = [...new Set(modelIds.filter(Boolean))]
  if (ids.length === 0) {
    return reasonings
  }

  const unresolved: string[] = []
  try {
    const resolved = (await dataApiService.get(resolveModelsPath(provider.id), { query: { ids } })) as Model[]
    const resolvedById = new Map(resolved.map((model) => [model.apiModelId ?? '', model]))
    for (const id of ids) {
      if (resolvedById.get(id)?.presetModelId) {
        continue
      }
      unresolved.push(id)
    }
  } catch (error) {
    logger.warn('Registry resolve failed for a manual model add; falling back to provider metadata', {
      providerId: provider.id,
      error
    })
    unresolved.push(...ids)
  }

  if (unresolved.length === 0) {
    return reasonings
  }

  try {
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const { models } = await Promise.race([
      ipcApi.request('ai.provider.model.list', { providerId: provider.id }),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error('provider catalog lookup timed out')),
          PROVIDER_REASONING_LOOKUP_TIMEOUT_MS
        )
      })
    ]).finally(() => clearTimeout(timeoutId))

    const modelsById = new Map(models.map((model) => [model.apiModelId ?? '', model]))
    for (const id of unresolved) {
      const dto = toProviderReasoningDto(modelsById.get(id)?.reasoning)
      if (dto) {
        reasonings.set(id, dto)
      }
    }
  } catch (error) {
    logger.warn('Provider model lookup failed for a manual model add; storing without provider reasoning', {
      providerId: provider.id,
      error
    })
  }

  return reasonings
}

/**
 * Enrich raw v2 models from `ipcApi.request('ai.provider.model.list', …)` with registry
 * metadata fetched via `/providers/:id/models:resolve`. The IPC already
 * returns v2 `Partial<Model>` (with `apiModelId`, `endpointTypes`, etc.)
 * — this layer overlays preset capabilities/limits/pricing that aren't
 * available from the upstream provider SDK.
 */
async function enrichFetchedModels(providerId: string, fetchedModels: Partial<Model>[]): Promise<Model[]> {
  const filteredModels = fetchedModels.filter((model) => !isEmpty(model.name))
  if (filteredModels.length === 0) {
    return []
  }

  const resolved = (await dataApiService.get(resolveModelsPath(providerId), {
    query: {
      ids: filteredModels.map((model) => model.apiModelId ?? '').filter(Boolean)
    }
  })) as Model[]

  const resolvedMap = new Map<string, Model>()
  for (const model of resolved) {
    const key = model.apiModelId ?? parseUniqueModelId(model.id).modelId
    if (!resolvedMap.has(key)) {
      resolvedMap.set(key, model)
    }
  }

  const REGISTRY_FIELDS = [
    'name',
    'presetModelId',
    'description',
    'group',
    'capabilities',
    'inputModalities',
    'outputModalities',
    'endpointTypes',
    'contextWindow',
    'maxOutputTokens',
    'maxInputTokens',
    'reasoning',
    'pricing',
    'family',
    'ownedBy'
  ] as const

  return filteredModels.map((fetched) => {
    const base = fetched as Model
    const apiId = fetched.apiModelId ?? ''
    // `resolveModels` keys every result by the exact raw id it was sent, so an exact lookup always hits —
    // no fuzzy fallback needed (a slash/dot-stripping fallback used to overlay siblings onto one canonical
    // row, collapsing their distinct display names).
    const registry = resolvedMap.get(apiId)

    if (!registry) {
      return base
    }

    const merged = { ...base }
    // Fetchers use the raw id when the API has no display name; only then use the registry name.
    const keepFetchedName = !!base.name && base.name !== base.apiModelId

    for (const field of REGISTRY_FIELDS) {
      if (field === 'endpointTypes' && base.endpointTypes?.length) {
        continue
      }
      if (field === 'name' && keepFetchedName) {
        continue
      }
      // Without a preset match, registry reasoning is an id-heuristic guess; prefer provider metadata.
      // UncensoredLabs also serves live per-model `reasoning_efforts` directly from `/v1/models`.
      if (
        field === 'reasoning' &&
        ((!registry.presetModelId && base.reasoning) ||
          (providerId === SystemProviderIds.uncensoredlabs && base.reasoning?.controls?.length))
      ) {
        continue
      }
      if (
        (field === 'contextWindow' || field === 'maxInputTokens' || field === 'maxOutputTokens') &&
        isPositiveSafeInteger(base[field])
      ) {
        continue
      }
      if (field === 'pricing' && sanitizeRuntimePricing(base.pricing) !== undefined) {
        continue
      }
      if (field === 'inputModalities' && sanitizeModalities(base.inputModalities) !== undefined) {
        continue
      }
      if (field === 'outputModalities' && sanitizeModalities(base.outputModalities) !== undefined) {
        continue
      }
      const value = registry[field]
      if (value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0)) {
        ;(merged as Record<string, unknown>)[field] = value
      }
    }

    return merged
  })
}

/**
 * Sync provider models: ask main to list upstream models (main reads keys
 * from DB), then enrich via the registry-resolve endpoint. `throwOnError`
 * surfaces upstream failures so the UI can show a real reason rather than
 * a silent empty list.
 */
export async function fetchResolvedProviderModels(providerId: string): Promise<ListedModels<Model>> {
  try {
    logger.info('Fetching provider models via IPC', { providerId })
    const {
      models: fetched,
      skippedModels,
      isPartial
    } = await ipcApi.request('ai.provider.model.list', {
      providerId,
      throwOnError: true
    })
    logger.info('Fetched provider models', { providerId, fetchedModelCount: fetched.length })
    // Enrichment rebuilds the array, so the notice and completeness flag main
    // reported alongside the models are carried onto the result.
    const models = await enrichFetchedModels(providerId, fetched)
    return {
      models,
      ...(skippedModels ? { skippedModels } : {}),
      ...(isPartial ? { isPartial: true } : {})
    }
  } catch (error) {
    logger.error('Failed to fetch and resolve provider models', {
      providerId,
      errorType: error instanceof Error ? error.name : typeof error
    })
    throw error
  }
}

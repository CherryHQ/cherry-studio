import { isUndefined, omitBy } from 'es-toolkit/compat'
import { useCallback } from 'react'
import type { SWRConfiguration } from 'swr'

import { useMutation, useQuery } from '@data/hooks/useDataApi'
import { useDataChange } from '@data/hooks/useDataChange'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type {
  BulkUpdateModelsDto,
  CreateModelDto,
  CreateModelsDto,
  ListModelsQuery,
  UpdateModelDto
} from '@shared/data/api/schemas/models'
import type { ConcreteApiPaths } from '@shared/data/api/types'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import { createUniqueModelId } from '@shared/data/types/model'

const logger = loggerService.withContext('useModels')

const EMPTY_MODELS: readonly Model[] = Object.freeze([])
const MODEL_REFRESH_PATHS: ConcreteApiPaths[] = ['/models', '/models/*']

/**
 * Reactive read of the user's default / quick / translate / painting models.
 * Each id lives in Preference; the Model record lives in DataApi. Quick /
 * translate fall back to the default-model id when their dedicated preference
 * is unset; painting does not — it needs an image-generation model, which the
 * chat default is not, so it stays empty (and out of the cascade) until the
 * user picks one.
 */
export function useDefaultModel(options: { enabled?: boolean } = {}) {
  const enabled = options.enabled ?? true
  const [defaultModelId, setDefaultModelId] = usePreference('chat.default_model_id')
  const [quickModelId, setQuickModelId] = usePreference('feature.quick_assistant.model_id')
  const [translateModelId, setTranslateModelId] = usePreference('feature.translate.model_id')
  const [paintingModelId, setPaintingModelId] = usePreference('feature.paintings.default_model_id')

  const { model: defaultModel, isLoading: isDefaultModelLoading } = useModelById(
    enabled ? (defaultModelId as UniqueModelId) : null
  )
  const { model: quickModel } = useModelById(enabled ? ((quickModelId as UniqueModelId) ?? defaultModelId) : null)
  const { model: translateModel } = useModelById(
    enabled ? ((translateModelId as UniqueModelId) ?? defaultModelId) : null
  )
  const { model: paintingModel } = useModelById(enabled ? (paintingModelId as UniqueModelId) : null)

  return {
    defaultModel,
    // True only while the default-model record query is in flight. Undefined data during that
    // window is not the same as a settled miss.
    isDefaultModelLoading,
    quickModel,
    translateModel,
    paintingModel,
    // v2 Model.id is already the UniqueModelId — store it directly.
    setDefaultModel: async (next: { id: UniqueModelId }, options?: { forceCascade?: boolean }) => {
      await setDefaultModelId(next.id)
      await Promise.all([
        options?.forceCascade || !quickModelId ? setQuickModelId(next.id) : Promise.resolve(),
        options?.forceCascade || !translateModelId ? setTranslateModelId(next.id) : Promise.resolve()
      ])
    },
    setQuickModel: (next: { id: UniqueModelId }) => setQuickModelId(next.id),
    setTranslateModel: (next: { id: UniqueModelId }) => setTranslateModelId(next.id),
    setPaintingModel: (next: { id: UniqueModelId }) => setPaintingModelId(next.id)
  }
}

// ─── Layer 1: List ────────────────────────────────────────────────────
export function useModels(
  query?: ListModelsQuery,
  options?: { fetchEnabled?: boolean; swrOptions?: SWRConfiguration }
) {
  const filtered = query ? (omitBy(query, isUndefined) as ListModelsQuery) : undefined
  const hasQuery = filtered && Object.keys(filtered).length > 0
  const fetchEnabledFlag = options?.fetchEnabled
  const hasEnabled = fetchEnabledFlag !== undefined

  const { data, isLoading, error, refetch } = useQuery(
    '/models',
    hasQuery || hasEnabled
      ? {
          ...(hasQuery && { query: filtered }),
          ...(hasEnabled && { enabled: fetchEnabledFlag }),
          ...(options?.swrOptions && { swrOptions: options.swrOptions })
        }
      : options?.swrOptions
        ? { swrOptions: options.swrOptions }
        : undefined
  )
  useDataChange('/models', () => void refetch())

  const models = data ?? EMPTY_MODELS

  return { models, isLoading, error, refetch }
}

// ─── Layer 2: Mutations ───────────────────────────────────────────────
export function useModelMutations() {
  const {
    trigger: createTrigger,
    isLoading: isCreating,
    error: createError
  } = useMutation('POST', '/models', {
    refresh: MODEL_REFRESH_PATHS
  })

  const {
    trigger: deleteTrigger,
    isLoading: isDeleting,
    error: deleteError
  } = useMutation('DELETE', '/models/:uniqueModelId*', { refresh: MODEL_REFRESH_PATHS })

  const {
    trigger: bulkDeleteTrigger,
    isLoading: isBulkDeleting,
    error: bulkDeleteError
  } = useMutation('DELETE', '/models', { refresh: MODEL_REFRESH_PATHS })

  const {
    trigger: updateTrigger,
    isLoading: isUpdating,
    error: updateError
  } = useMutation('PATCH', '/models/:uniqueModelId*', { refresh: MODEL_REFRESH_PATHS })

  const {
    trigger: bulkUpdateTrigger,
    isLoading: isBulkUpdating,
    error: bulkUpdateError
  } = useMutation('PATCH', '/models', { refresh: MODEL_REFRESH_PATHS })

  const createModel = useCallback(
    async (dto: CreateModelDto) => {
      try {
        // Service/DataApi create is intentionally array-based. This wrapper keeps
        // the old single-model ergonomics at the renderer boundary.
        const [created] = await createTrigger({ body: [dto] })
        return created
      } catch (error) {
        logger.error('Failed to create model', { providerId: dto.providerId, modelId: dto.modelId, error })
        throw error
      }
    },
    [createTrigger]
  )

  const createModels = useCallback(
    async (dtos: CreateModelsDto) => {
      try {
        // Batch callers already match the transport contract, so this path
        // forwards the array verbatim and passes the typed response through.
        return await createTrigger({ body: dtos })
      } catch (error) {
        logger.error('Failed to create models', { count: dtos.length, error })
        throw error
      }
    },
    [createTrigger]
  )

  const deleteModel = useCallback(
    async (providerId: string, modelId: string) => {
      try {
        await deleteTrigger({ params: { uniqueModelId: createUniqueModelId(providerId, modelId) } })
      } catch (error) {
        logger.error('Failed to delete model', { providerId, modelId, error })
        throw error
      }
    },
    [deleteTrigger]
  )

  const deleteModels = useCallback(
    async (uniqueModelIds: UniqueModelId[]) => {
      try {
        await bulkDeleteTrigger({ query: { ids: uniqueModelIds } })
      } catch (error) {
        logger.error('Failed to bulk delete models', { count: uniqueModelIds.length, error })
        throw error
      }
    },
    [bulkDeleteTrigger]
  )

  const updateModel = useCallback(
    async (providerId: string, modelId: string, updates: UpdateModelDto) => {
      try {
        await updateTrigger({ params: { uniqueModelId: createUniqueModelId(providerId, modelId) }, body: updates })
      } catch (error) {
        logger.error('Failed to update model', { providerId, modelId, error })
        throw error
      }
    },
    [updateTrigger]
  )

  /**
   * Atomic batch update via `PATCH /models`.
   *
   * One IPC + one DB transaction + one `/models` revalidation. Per-item field
   * semantics match `updateModel` (only fields present in `patch` are written;
   * other columns and sparse preset deltas are preserved). On any failure
   * the whole batch rolls back — there is no partial-success state for
   * callers to reason about.
   */
  const updateModels = useCallback(
    async (items: BulkUpdateModelsDto) => {
      try {
        return await bulkUpdateTrigger({ body: items })
      } catch (error) {
        logger.error('Failed to bulk update models', { count: items.length, error })
        throw error
      }
    },
    [bulkUpdateTrigger]
  )

  return {
    createModel,
    createModels,
    isCreating,
    createError,
    deleteModel,
    isDeleting,
    deleteError,
    deleteModels,
    isBulkDeleting,
    bulkDeleteError,
    updateModel,
    isUpdating,
    updateError,
    updateModels,
    isBulkUpdating,
    bulkUpdateError
  }
}

// ─── Layer 3: Single-model lookups ────────────────────────────────────

export function useResolvedProviderModel(
  providerId: string | null | undefined,
  modelId: string | null | undefined,
  options?: { enabled?: boolean }
) {
  const { data, isLoading, error, refetch } = useQuery('/providers/:providerId/models:resolve', {
    params: { providerId: providerId ?? '' },
    query: { ids: modelId ?? '' },
    enabled: Boolean(providerId && modelId) && (options?.enabled ?? true),
    swrOptions: { keepPreviousData: false }
  })
  useDataChange('/providers/:providerId/models:resolve', () => void refetch())

  return { resolvedModel: data?.[0] ?? null, isLoading, error }
}

/**
 * Single-model read backed by DataApi (`/models/:uniqueModelId*`). Returns
 * the canonical v2 {@link Model} shape; consumers that need a bare modelId
 * should use `parseUniqueModelId(model.id)`.
 */
export function useModelById(uniqueModelId: UniqueModelId | null | undefined) {
  const modelKey = uniqueModelId ?? ''
  const { data, isLoading, error, refetch, mutate } = useQuery(`/models/${modelKey}`, {
    enabled: !!modelKey,
    swrOptions: { keepPreviousData: false }
  })
  useDataChange(['/models', '/models/:uniqueModelId*'], (effects) => {
    if (modelKey && effects.some((effect) => !effect.entityIds || effect.entityIds.includes(modelKey))) {
      void refetch()
    }
  })

  return {
    model: isDataApiNotFoundError(error) ? undefined : data,
    isLoading,
    error,
    refetch,
    mutate
  }
}

/**
 * Assistant data layer — three tiers in one module:
 *
 *  1. DataApi tier — raw SQLite-backed queries/mutations
 *     (`useAssistantsApi` / `useAssistantApiById` / `useAssistantMutations`).
 *  2. Composed hooks — `useAssistants` / `useAssistant`.
 *
 * Returns the canonical {@link Assistant} entity straight from SQLite via
 * `/assistants`. No v1 shape adaptation — consumers use the v2 shape
 * directly (`modelId`, `mcpServerIds`, `knowledgeBaseIds`).
 *
 * Companion hooks for the entities Assistant references:
 *  - {@link import('./useTopic').useTopicsByAssistant} for topics
 *  - {@link import('./useModel').useModelById} for the model
 *  - {@link import('./useMcpServer').useMcpServer} for MCP servers
 *  - {@link import('./useKnowledgeBase').useKnowledgeBases} for KBs
 */

import { useCallback, useRef } from 'react'

import { useDataChange, useInvalidateCache, useMutation, useQuery } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { useModelById } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { ipcApi } from '@renderer/ipc'
import type { Assistant, AssistantSettings } from '@renderer/types/assistant'
import { reconcileReasoningEffortForModel, reconcileWebSearchForModel } from '@renderer/utils/model'
import type { CreateAssistantDto, DeleteAssistantResult, UpdateAssistantDto } from '@shared/data/api/schemas/assistants'
import type { ConcreteApiPaths } from '@shared/data/api/types'
import type { Model } from '@shared/data/types/model'
import { type UniqueModelId } from '@shared/data/types/model'

const logger = loggerService.withContext('useAssistant')

// ─── Tier 1: raw DataApi queries/mutations ────────────────────────────────

const ASSISTANTS_LIST_LIMIT = 500

const EMPTY_ASSISTANTS: readonly Assistant[] = Object.freeze([])

const ASSISTANTS_REFRESH_KEYS: ConcreteApiPaths[] = ['/assistants', '/assistants/*']

/**
 * List all assistants from SQLite via DataApi.
 *
 * Returns up to {@link ASSISTANTS_LIST_LIMIT} assistants in a single fetch
 * (matches the schema's hard cap). Paginated UI would need a different
 * consumer.
 */
export function useAssistantsApi(options: { enabled?: boolean } = {}) {
  const enabled = options.enabled ?? true
  const invalidate = useInvalidateCache()
  const { data, isLoading, isRefreshing, error, refetch, mutate } = useQuery('/assistants', {
    enabled,
    query: { limit: ASSISTANTS_LIST_LIMIT }
  })
  // Assistants created in main (e.g. by an Agent's create tool) announce themselves here;
  // refresh every list variant so a searched or grouped library picks them up too.
  useDataChange(enabled ? '/assistants' : [], () => void invalidate('/assistants'))

  return {
    assistants: data?.items ?? EMPTY_ASSISTANTS,
    total: data?.total ?? 0,
    hasLoaded: data !== undefined,
    isLoading,
    isRefreshing,
    error,
    refetch,
    mutate
  }
}

/**
 * Fetch a single assistant by id from SQLite via DataApi.
 */
export function useAssistantApiById(id: string | undefined) {
  const { data, isLoading, error, refetch, mutate } = useQuery('/assistants/:id', {
    params: { id: id ?? '' },
    enabled: !!id,
    swrOptions: { keepPreviousData: false }
  })
  useDataChange(
    id ? '/assistants/:id' : [],
    (effects) => {
      if (effects.some((effect) => !effect.entityIds || (id && effect.entityIds.includes(id)))) void refetch()
    },
    { routeParams: id ? { id } : undefined }
  )

  return {
    assistant: data,
    isLoading,
    error,
    refetch,
    mutate
  }
}

/**
 * Assistant mutations backed by DataApi, with archive commands routed through IpcApi.
 */
export function useAssistantMutations() {
  const invalidate = useInvalidateCache()
  const { trigger: createTrigger, isLoading: isCreating } = useMutation('POST', '/assistants', {
    refresh: ASSISTANTS_REFRESH_KEYS
  })
  const { trigger: updateTrigger, isLoading: isUpdating } = useMutation('PATCH', '/assistants/:id', {
    refresh: ASSISTANTS_REFRESH_KEYS
  })
  const { trigger: restoreTrigger } = useMutation('POST', '/assistants/:id/restore', {
    refresh: ASSISTANTS_REFRESH_KEYS
  })
  const createTriggerRef = useRef(createTrigger)
  const updateTriggerRef = useRef(updateTrigger)
  const restoreTriggerRef = useRef(restoreTrigger)
  createTriggerRef.current = createTrigger
  updateTriggerRef.current = updateTrigger
  restoreTriggerRef.current = restoreTrigger

  const createAssistant = useCallback(async (dto: CreateAssistantDto): Promise<Assistant> => {
    const created = await createTriggerRef.current({ body: dto })
    logger.info('Created assistant', { id: created.id })
    return created
  }, [])

  const updateAssistant = useCallback(
    async (
      id: string,
      dto: UpdateAssistantDto,
      metadata?: { source?: string; operationId?: string }
    ): Promise<Assistant> => {
      if (!id) {
        throw new Error('updateAssistant called with empty id; refusing to issue PATCH /assistants/')
      }
      const updated = metadata
        ? await updateTriggerRef.current({ params: { id }, body: dto, metadata })
        : await updateTriggerRef.current({ params: { id }, body: dto })
      logger.info('Updated assistant', { id })
      return updated
    },
    []
  )

  const deleteAssistant = useCallback(
    async (
      id: string,
      options: { deleteTopics?: boolean; permanent?: boolean } = {}
    ): Promise<DeleteAssistantResult> => {
      const deleteTopics = options.deleteTopics === true
      // Deleting the assistant drops its pin; kept children move to the unassociated
      // list and cascaded children take their pins with them, so both lists refresh.
      const refreshKeys = [...ASSISTANTS_REFRESH_KEYS, '/pins', '/topics']
      const refreshAfterDelete = (phase: 'failed' | 'completed') =>
        invalidate(refreshKeys).catch((refreshError) => {
          logger.warn(
            phase === 'failed'
              ? 'Failed to refresh assistants after delete failed'
              : 'Failed to refresh assistants after delete succeeded',
            refreshError as Error,
            { assistantId: id }
          )
        })

      let result: DeleteAssistantResult
      try {
        result = await ipcApi.request(
          options.permanent ? 'trash.assistant.delete_permanently' : 'trash.assistant.archive',
          { assistantId: id, deleteTopics }
        )
      } catch (error) {
        await refreshAfterDelete('failed')
        throw error
      }

      await refreshAfterDelete('completed')
      logger.info('Deleted assistant', { id, deleteTopics, deleted: result.deleted })
      return result
    },
    [invalidate]
  )

  const restoreAssistant = useCallback(async (id: string): Promise<Assistant> => {
    const restored = await restoreTriggerRef.current({ params: { id } })
    logger.info('Restored assistant', { id })
    return restored
  }, [])

  return {
    createAssistant,
    updateAssistant,
    deleteAssistant,
    restoreAssistant,
    isCreating,
    isUpdating,
    isDeleting: false
  }
}

// ─── Tier 2: composed hooks ───────────────────────────────────────────────

export function useAssistants() {
  const { assistants, hasLoaded, isLoading, isRefreshing, error, refetch } = useAssistantsApi()
  const { createAssistant, deleteAssistant, updateAssistant } = useAssistantMutations()

  return {
    assistants,
    hasLoaded,
    isLoading,
    isRefreshing,
    error,
    refetch,
    addAssistant: (dto: CreateAssistantDto) => createAssistant(dto),
    removeAssistant: (id: string) => deleteAssistant(id),
    updateAssistant: (id: string, patch: UpdateAssistantDto) => updateAssistant(id, patch)
  }
}

/**
 * Hook for a single persisted assistant. Returns `assistant: undefined` when
 * `id` is empty / null — callers should fall back to UI defaults (e.g.
 * `assistant?.name ?? t('chat.default.name')`) rather than receiving a
 * synthesised default Assistant. There is no special-case branch for the
 * "default assistant" — a topic with no assistant carries
 * `assistantId: undefined`, not a sentinel.
 *
 * Model contract:
 * - no assistant id: use the runtime default model preference;
 * - persisted assistant id: use only that assistant's `modelId`.
 *
 * Do not fall back from a persisted assistant with an empty `modelId` to the
 * runtime default model. The main send path rejects that state, so the
 * renderer must expose it as "select model" instead of masking it.
 *
 * Single-assistant identity switches opt out of DataApi's default
 * `keepPreviousData` behavior at the query boundary, so this hook only exposes
 * the source data for the current id.
 */
export function useAssistant(id: string | null | undefined, options: { loadDefaultModel?: boolean } = {}) {
  const { assistant, isLoading, error } = useAssistantApiById(id ?? undefined)
  const { updateAssistant: patchAssistant } = useAssistantMutations()
  const [defaultModelId] = usePreference('chat.default_model_id')
  const shouldLoadDefaultModel = options.loadDefaultModel ?? true
  const { providers } = useProviders()
  const idRef = useRef(id)
  const assistantRef = useRef(assistant)
  const patchAssistantRef = useRef(patchAssistant)
  const providersRef = useRef(providers)
  idRef.current = id
  assistantRef.current = assistant
  patchAssistantRef.current = patchAssistant
  providersRef.current = providers

  const modelId =
    assistant?.modelId ?? (!id && shouldLoadDefaultModel ? (defaultModelId as UniqueModelId | null) : undefined)
  const { model, isLoading: isModelLoading } = useModelById(modelId)
  const isModelPending = (!!id && isLoading) || (!!modelId && isModelLoading)
  const isModelMissing = !isModelPending && !model

  const updateAssistantSettings = useCallback((settings: Partial<AssistantSettings>) => {
    const currentId = idRef.current
    const currentAssistant = assistantRef.current
    if (!currentId || !currentAssistant) return Promise.resolve(undefined)
    return patchAssistantRef.current(currentId, { settings })
  }, [])

  const setModel = useCallback((next: Model, extraSettings?: Partial<AssistantSettings>) => {
    const currentId = idRef.current
    const currentAssistant = assistantRef.current
    if (!currentId || !currentAssistant) return
    // reconcile* are v2-native; next.id is the UniqueModelId.
    const reasoning = reconcileReasoningEffortForModel(next, currentAssistant.settings.reasoning_effort)
    const nextProvider = providersRef.current.find((provider) => provider.id === next.providerId)
    const webSearch = reconcileWebSearchForModel(next, currentAssistant.settings, nextProvider)
    const settingsPatch = { ...reasoning, ...webSearch, ...extraSettings }
    return patchAssistantRef.current(
      currentId,
      Object.keys(settingsPatch).length ? { modelId: next.id, settings: settingsPatch } : { modelId: next.id }
    )
  }, [])

  const updateAssistant = useCallback((patch: UpdateAssistantDto) => {
    const currentId = idRef.current
    if (!currentId) return Promise.resolve(undefined)
    return patchAssistantRef.current(currentId, patch)
  }, [])

  return {
    assistant,
    isLoading,
    error,
    model,
    isModelPending,
    isModelMissing,
    setModel,
    updateAssistant,
    updateAssistantSettings
  }
}

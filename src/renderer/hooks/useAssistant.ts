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

import { useCallback, useLayoutEffect, useRef } from 'react'

import { useDataChange, useInvalidateCache, useMutation, useQuery } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import { useActiveMcpServers } from '@renderer/hooks/useMcpServer'
import { useModelById } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useScopedKnowledgeToolSignals } from '@renderer/hooks/useScopedKnowledgeToolSignals'
import { useWebSearchProviders } from '@renderer/hooks/useWebSearch'
import { ipcApi } from '@renderer/ipc'
import type { Assistant, AssistantSettings } from '@renderer/types/assistant'
import { hasMcpToolSignals } from '@renderer/utils/mcp'
import { resolveModelSwitchSettings } from '@renderer/utils/model'
import type { CreateAssistantDto, DeleteAssistantResult, UpdateAssistantDto } from '@shared/data/api/schemas/assistants'
import type { ConcreteApiPaths } from '@shared/data/api/types'
import type { ChatModelSetting } from '@shared/data/preference/preferenceTypes'
import type { Model } from '@shared/data/types/model'
import { type UniqueModelId } from '@shared/data/types/model'
import { resolveReadyWebSearchProvider } from '@shared/utils/webSearch'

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

  const updateAssistant = useCallback(async (id: string, dto: UpdateAssistantDto): Promise<Assistant> => {
    if (!id) {
      throw new Error('updateAssistant called with empty id; refusing to issue PATCH /assistants/')
    }
    const updated = await updateTriggerRef.current({ params: { id }, body: dto })
    logger.info('Updated assistant', { id })
    return updated
  }, [])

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
  const [modelSettings] = usePreference('chat.model_settings')
  const { providers } = useProviders()
  const {
    providers: webSearchProviders,
    defaultSearchKeywordsProvider,
    defaultFetchUrlsProvider
  } = useWebSearchProviders()
  const scopedKnowledgeTools = useScopedKnowledgeToolSignals(assistant?.knowledgeBaseIds)
  const scopedKnowledgeToolsRef = useRef(scopedKnowledgeTools)
  const idRef = useRef(id)
  const assistantRef = useRef(assistant)
  const patchAssistantRef = useRef(patchAssistant)
  const providersRef = useRef(providers)
  idRef.current = id
  assistantRef.current = assistant
  patchAssistantRef.current = patchAssistant
  providersRef.current = providers
  const modelSettingsRef = useRef(modelSettings)
  // A ready client search provider keeps the (search on, builtin-incompatible
  // effort) pair servable — model-switch reconciliation must not drop the
  // flag while that route exists (mirrors `resolveWebToolRoutes`).
  const clientSearchAvailableRef = useRef(false)
  const activeMcpServers = useActiveMcpServers()
  const activeMcpServersRef = useRef<ReturnType<typeof useActiveMcpServers>>(undefined)
  const clientFetchAvailableRef = useRef(false)
  const clientSearchProviderReady = Boolean(
    resolveReadyWebSearchProvider(webSearchProviders, defaultSearchKeywordsProvider, 'searchKeywords')
  )
  const clientFetchProviderReady = Boolean(
    resolveReadyWebSearchProvider(webSearchProviders, defaultFetchUrlsProvider, 'fetchUrls')
  )
  // These refs feed callbacks that run after commit, so they are synced after commit:
  // mutating them during render can corrupt committed state under concurrent rendering.
  useLayoutEffect(() => {
    scopedKnowledgeToolsRef.current = scopedKnowledgeTools
    modelSettingsRef.current = modelSettings
    clientSearchAvailableRef.current = clientSearchProviderReady
    clientFetchAvailableRef.current = clientFetchProviderReady
    activeMcpServersRef.current = activeMcpServers
  }, [scopedKnowledgeTools, modelSettings, clientSearchProviderReady, clientFetchProviderReady, activeMcpServers])

  const modelId =
    assistant?.modelId ?? (!id && shouldLoadDefaultModel ? (defaultModelId as UniqueModelId | null) : undefined)
  const { model, isLoading: isModelLoading } = useModelById(modelId)
  const isModelPending = (!!id && isLoading) || (!!modelId && isModelLoading)
  const isModelMissing = !isModelPending && !model

  // Remember the user's web search / reasoning effort choice for the active model so it is
  // restored when they switch back to it.
  const rememberModelSettings = useCallback(
    (settings: Partial<AssistantSettings> | undefined, ownerModelId?: string) => {
      // `ownerModelId` is the model whose controls produced the change (the composer's single
      // selected model in multi-select); it defaults to the assistant's own model.
      const activeModelId = ownerModelId ?? assistantRef.current?.modelId
      if (!activeModelId || !settings) return
      const remembered: ChatModelSetting = {}
      if (settings.enableWebSearch !== undefined) remembered.enableWebSearch = settings.enableWebSearch
      if (settings.reasoning_effort !== undefined) remembered.reasoning_effort = settings.reasoning_effort
      if (Object.keys(remembered).length === 0) return
      const all = modelSettingsRef.current ?? {}
      const next = { ...all, [activeModelId]: { ...all[activeModelId], ...remembered } }
      modelSettingsRef.current = next
      void preferenceService.updateModelSettings(activeModelId, remembered).catch((error) => {
        logger.warn('Failed to persist per-model settings', { error })
      })
    },
    []
  )

  const updateAssistantSettings = useCallback(
    (settings: Partial<AssistantSettings>, ownerModelId?: string) => {
      const currentId = idRef.current
      const currentAssistant = assistantRef.current
      if (!currentId || !currentAssistant) return Promise.resolve(undefined)
      rememberModelSettings(settings, ownerModelId)
      return patchAssistantRef.current(currentId, { settings })
    },
    [rememberModelSettings]
  )

  // The settings patch a switch to `next` would write (restored + reconciled), or
  // undefined when nothing needs writing. The composer uses it to show/submit the
  // target's effort while the switch PATCH is still pending.
  const previewModelSwitch = useCallback((next: Model, extraSettings?: Partial<AssistantSettings>) => {
    const currentAssistant = assistantRef.current
    if (!currentAssistant) return undefined
    // Shared model-switch operation (also used by the assistant edit dialog):
    // restores the target model's remembered choices and reconciles the pair
    // against the target model; next.id is the UniqueModelId.
    return resolveModelSwitchSettings({
      next,
      nextProvider: providersRef.current.find((provider) => provider.id === next.providerId),
      currentModelId: currentAssistant.modelId,
      currentSettings: currentAssistant.settings,
      remembered: modelSettingsRef.current?.[next.id],
      extraSettings,
      clientSearchAvailable: clientSearchAvailableRef.current,
      clientFetchAvailable: clientFetchAvailableRef.current,
      // Include scoped KB tools as well as MCP when predicting the Gemini conflict.
      hasFunctionToolSignals:
        hasMcpToolSignals(currentAssistant, activeMcpServersRef.current) || scopedKnowledgeToolsRef.current
    })
  }, [])

  const setModel = useCallback(
    (next: Model, extraSettings?: Partial<AssistantSettings>) => {
      const currentId = idRef.current
      if (!currentId || !assistantRef.current) return
      const settingsPatch = previewModelSwitch(next, extraSettings)
      return patchAssistantRef.current(
        currentId,
        settingsPatch ? { modelId: next.id, settings: settingsPatch } : { modelId: next.id }
      )
    },
    [previewModelSwitch]
  )

  const updateAssistant = useCallback(
    (patch: UpdateAssistantDto) => {
      const currentId = idRef.current
      if (!currentId) return Promise.resolve(undefined)
      rememberModelSettings(patch.settings)
      return patchAssistantRef.current(currentId, patch)
    },
    [rememberModelSettings]
  )

  return {
    assistant,
    isLoading,
    error,
    model,
    isModelPending,
    isModelMissing,
    setModel,
    previewModelSwitch,
    updateAssistant,
    updateAssistantSettings
  }
}

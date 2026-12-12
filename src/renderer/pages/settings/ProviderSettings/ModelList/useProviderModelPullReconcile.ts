import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useMutation } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { useModelMutations, useModels } from '@renderer/hooks/useModel'
import { useProvider } from '@renderer/hooks/useProvider'
import {
  fetchResolvedProviderModels,
  hasVoiceClassification,
  resolveCreateModelEndpointTypes,
  toCreateModelDto
} from '@renderer/pages/settings/ProviderSettings/utils/modelSync'
import { enableProviderWhenModelsAvailable } from '@renderer/pages/settings/ProviderSettings/utils/providerEnablement'
import { toast } from '@renderer/services/toast'
import { serializeHealthCheckError } from '@renderer/utils/error'
import { classifyError } from '@renderer/utils/errorClassifier'
import { MODELS_BATCH_MAX_ITEMS } from '@shared/data/api/schemas/models'
import type { EndpointType as RuntimeEndpointType, Model, UniqueModelId } from '@shared/data/types/model'

import { chunkArray } from '../utils/chunkArray'
import { getModelInUseAsDefaultUniqueModelId } from './errorMessage'

const logger = loggerService.withContext('ProviderModelManageDrawer')

function sameStringSet(a?: readonly string[] | null, b?: readonly string[] | null): boolean {
  const left = a ?? []
  const right = b ?? []
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function buildVoiceMetadataPatches(
  fetchedModels: Model[],
  existingModels: readonly Model[],
  provider: ReturnType<typeof useProvider>['provider']
) {
  const existingById = new Map(existingModels.map((model) => [model.id, model]))
  const updates: Array<{
    uniqueModelId: UniqueModelId
    patch: {
      capabilities?: Model['capabilities']
      endpointTypes?: RuntimeEndpointType[]
      inputModalities?: Model['inputModalities']
      outputModalities?: Model['outputModalities']
      supportsStreaming?: Model['supportsStreaming']
    }
  }> = []

  for (const model of uniqueById(fetchedModels)) {
    if (!hasVoiceClassification?.(model)) continue
    const existing = existingById.get(model.id)
    if (!existing) continue
    const nextEndpointTypes = resolveCreateModelEndpointTypes(provider, model) ?? model.endpointTypes
    const changed =
      !sameStringSet(existing.capabilities, model.capabilities) ||
      !sameStringSet(existing.endpointTypes, nextEndpointTypes) ||
      !sameStringSet(existing.inputModalities, model.inputModalities) ||
      !sameStringSet(existing.outputModalities, model.outputModalities) ||
      existing.supportsStreaming !== model.supportsStreaming
    if (!changed) continue
    updates.push({
      uniqueModelId: existing.id,
      patch: {
        ...(model.capabilities ? { capabilities: [...model.capabilities] } : {}),
        ...(nextEndpointTypes ? { endpointTypes: [...nextEndpointTypes] } : {}),
        ...(model.inputModalities ? { inputModalities: [...model.inputModalities] } : {}),
        ...(model.outputModalities ? { outputModalities: [...model.outputModalities] } : {}),
        ...(model.supportsStreaming !== undefined ? { supportsStreaming: model.supportsStreaming } : {})
      }
    })
  }
  return updates
}

function uniqueById(models: Model[]): Model[] {
  const result = new Map<string, Model>()
  for (const model of models) {
    if (!result.has(model.id)) {
      result.set(model.id, model)
    }
  }
  return Array.from(result.values())
}

interface ProviderModelLoadResult {
  models: Model[]
  error: unknown | null
}

async function deleteModelsSkippingDefaults(
  uniqueIds: UniqueModelId[],
  deleteModels: (ids: UniqueModelId[]) => Promise<void>
) {
  let remainingIds = uniqueIds
  const skippedIds = new Set<UniqueModelId>()

  while (remainingIds.length > 0) {
    try {
      await deleteModels(remainingIds)
      return skippedIds
    } catch (error) {
      const blockedId = getModelInUseAsDefaultUniqueModelId(error)
      if (!blockedId || !remainingIds.includes(blockedId)) {
        throw error
      }

      skippedIds.add(blockedId)
      remainingIds = remainingIds.filter((id) => id !== blockedId)
    }
  }

  return skippedIds
}

/**
 * Owns the manual provider model management drawer.
 *
 * v1 opened a model-management popup and immediately loaded the provider list;
 * this hook keeps the same semantics while using v2 DataApi-backed model CRUD.
 */
export function useProviderModelPullReconcile(providerId: string) {
  const { t } = useTranslation()
  const [pullReconcileDrawerOpen, setPullReconcileDrawerOpen] = useState(false)
  const [fetchedModels, setFetchedModels] = useState<Model[]>([])
  const [isLoadingModels, setIsLoadingModels] = useState(false)
  const [hasLoadedCompleteRemoteModels, setHasLoadedCompleteRemoteModels] = useState(false)
  const [loadErrorMessage, setLoadErrorMessage] = useState<string | null>(null)
  const loadModelsSequenceRef = useRef(0)
  const [defaultModelId] = usePreference('chat.default_model_id')
  const [quickAssistantModelId] = usePreference('feature.quick_assistant.model_id')
  const [translateModelId] = usePreference('feature.translate.model_id')
  const { provider, enableProvider } = useProvider(providerId)
  const { models } = useModels({ providerId })
  const { createModels, deleteModels, updateModels, isCreating, isDeleting, isBulkDeleting, isBulkUpdating } =
    useModelMutations()
  const { trigger: reconcileModels, isLoading: isReconciling } = useMutation(
    'POST',
    '/providers/:providerId/models:reconcile',
    { refresh: ['/models'] }
  )

  const allModels = useMemo(() => uniqueById([...fetchedModels, ...models]), [fetchedModels, models])
  const remoteModelIds = useMemo(() => new Set(fetchedModels.map((model) => model.id)), [fetchedModels])
  const defaultModelIds = useMemo(
    () =>
      new Set(
        [defaultModelId, quickAssistantModelId, translateModelId].filter(
          (modelId): modelId is UniqueModelId => modelId != null
        )
      ),
    [defaultModelId, quickAssistantModelId, translateModelId]
  )
  const removableModelIds = useMemo(
    () => models.filter((model) => !defaultModelIds.has(model.id)).map((model) => model.id),
    [defaultModelIds, models]
  )
  const staleModels = useMemo(() => {
    if (!hasLoadedCompleteRemoteModels) {
      return []
    }

    return models.filter(
      (model) => !remoteModelIds.has(model.id) && model.presetModelId != null && model.presetModelId !== ''
    )
  }, [hasLoadedCompleteRemoteModels, models, remoteModelIds])
  const defaultModelIdList = useMemo(() => [...defaultModelIds], [defaultModelIds])
  const staleModelIds = useMemo(() => staleModels.map((model) => model.id), [staleModels])

  const loadModels = useCallback(async (): Promise<ProviderModelLoadResult | null> => {
    const sequence = ++loadModelsSequenceRef.current
    const isLatestLoad = () => sequence === loadModelsSequenceRef.current
    setIsLoadingModels(true)
    setHasLoadedCompleteRemoteModels(false)
    setLoadErrorMessage(null)
    try {
      const { models: remoteModels, skippedModels = [] } = await fetchResolvedProviderModels(providerId)
      if (!isLatestLoad()) return null

      const fetched = remoteModels.filter((model) => model.name?.trim())
      if (skippedModels.length > 0) {
        toast.warning({
          title: t('settings.models.manage.models_not_listed', { count: skippedModels.length }),
          description: skippedModels.join(', ')
        })
      }
      setFetchedModels(fetched)
      setHasLoadedCompleteRemoteModels(true)
      const voicePatches = buildVoiceMetadataPatches(fetched, models, provider)
      if (voicePatches.length > 0 && typeof updateModels === 'function') {
        try {
          await updateModels(voicePatches)
        } catch (error) {
          logger.warn('Failed to refresh voice metadata for existing provider models', {
            providerId,
            count: voicePatches.length,
            error
          })
        }
      }
      return { models: uniqueById(fetched), error: null }
    } catch (error) {
      if (!isLatestLoad()) return null

      const classification = classifyError(serializeHealthCheckError(error), providerId)
      logger.error('Failed to load provider models for manage drawer', {
        providerId,
        category: classification.category
      })
      setFetchedModels([])
      setLoadErrorMessage(
        t(classification.category === 'unknown' ? 'settings.models.manage.sync_pull_failed' : classification.i18nKey)
      )
      return { models: [], error }
    } finally {
      if (isLatestLoad()) setIsLoadingModels(false)
    }
  }, [models, provider, providerId, t, updateModels])

  const openPullReconcile = useCallback(() => {
    setPullReconcileDrawerOpen(true)
    void loadModels()
  }, [loadModels])

  const closePullReconcile = useCallback(() => {
    setPullReconcileDrawerOpen(false)
  }, [])

  const addModels = useCallback(
    async (nextModels: Model[]) => {
      const voicePatches = buildVoiceMetadataPatches(nextModels, models, provider)
      if (voicePatches.length > 0 && typeof updateModels === 'function') {
        try {
          await updateModels(voicePatches)
        } catch (error) {
          logger.warn('Failed to refresh voice metadata while adding provider models', {
            providerId,
            count: voicePatches.length,
            error
          })
        }
      }
      const currentIds = new Set(models.map((model) => model.id))
      const toAdd = uniqueById(nextModels).filter((model) => !currentIds.has(model.id))
      if (toAdd.length === 0) {
        return
      }

      const chunks = chunkArray(
        toAdd.map((model) => toCreateModelDto(providerId, model, resolveCreateModelEndpointTypes(provider, model))),
        MODELS_BATCH_MAX_ITEMS
      )
      // A batch that lands commits and cannot be undone here, so the batches after
      // it stay worth sending: add what can be added, then report what actually
      // happened. A retry only fills the gaps — `toAdd` above drops existing rows.
      let addedCount = 0
      let failedCount = 0
      for (const chunk of chunks) {
        try {
          await createModels(chunk)
          addedCount += chunk.length
        } catch (error) {
          failedCount += chunk.length
          logger.error('Failed to add a batch of provider models from manage drawer', {
            providerId,
            batchSize: chunk.length,
            addedCount,
            failedCount,
            error
          })
        }
      }

      if (addedCount === 0) {
        toast.error(t('settings.models.manage.operation_failed'))
        return
      }
      if (failedCount > 0) {
        // The provider is turned on for the model set the user asked for, not for
        // part of it: a half-added library stays off until a retry completes it.
        toast.warning(t('settings.models.manage.add_partial_failure', { added: addedCount, failed: failedCount }))
        return
      }

      try {
        await enableProviderWhenModelsAvailable(
          provider,
          enableProvider,
          models.length + addedCount,
          'model_manage_add'
        )
      } catch (error) {
        logger.error('Models were added but provider enablement failed', {
          providerId,
          count: addedCount,
          error
        })
        toast.warning(t('settings.models.manage.add_success_enable_failed'))
      }
    },
    [createModels, enableProvider, models, provider, providerId, t, updateModels]
  )

  const removeModels = useCallback(
    async (uniqueModelIds: UniqueModelId[]) => {
      const uniqueIds = Array.from(new Set(uniqueModelIds))
      if (uniqueIds.length === 0) {
        return
      }

      try {
        const skippedIds = await deleteModelsSkippingDefaults(uniqueIds, deleteModels)
        if (skippedIds.size > 0) {
          toast.warning(t('settings.models.manage.remove_skipped_default_in_use', { count: skippedIds.size }))
        }
      } catch (error) {
        logger.error('Failed to remove provider models from manage drawer', {
          providerId,
          count: uniqueIds.length,
          error
        })
        toast.error(t('settings.models.manage.operation_failed'))
      }
    },
    [deleteModels, providerId, t]
  )

  const cleanStaleModels = useCallback(async () => {
    const uniqueIds = Array.from(new Set(staleModels.map((model) => model.id)))
    if (uniqueIds.length === 0) return

    try {
      const reconciled = await reconcileModels({
        params: { providerId },
        body: { toAdd: [], toRemove: uniqueIds }
      })
      const survivors = new Set(reconciled.map((model) => model.id))
      const removedCount = uniqueIds.filter((id) => !survivors.has(id)).length
      const skippedCount = uniqueIds.length - removedCount
      if (removedCount > 0) {
        toast.success(t('settings.models.manage.clean_stale_success', { count: removedCount }))
      }
      if (skippedCount > 0) {
        toast.warning(t('settings.models.manage.remove_skipped_default_in_use', { count: skippedCount }))
      }
    } catch (error) {
      logger.error('Failed to clean stale provider models from manage drawer', {
        providerId,
        count: uniqueIds.length,
        error
      })
      toast.error(t('settings.models.manage.operation_failed'))
    }
  }, [providerId, reconcileModels, staleModels, t])

  return {
    allModels,
    provider,
    localModels: models,
    removableModelIds,
    defaultModelIds: defaultModelIdList,
    staleModelCount: staleModels.length,
    staleModelIds,
    openPullReconcile,
    closePullReconcile,
    reloadModels: loadModels,
    pullReconcileDrawerOpen,
    addModels,
    removeModels,
    cleanStaleModels,
    isLoadingModels,
    loadErrorMessage,
    isApplyingPullReconcile: isCreating || isDeleting || isBulkDeleting || isReconciling || Boolean(isBulkUpdating),
    isBusy: isLoadingModels || isCreating || isDeleting || isBulkDeleting || isReconciling || Boolean(isBulkUpdating)
  }
}

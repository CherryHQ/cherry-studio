import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import { useModelMutations, useModels } from '@renderer/hooks/useModel'
import { isModelCompletelyFailed } from '@renderer/pages/settings/ProviderSettings/utils/healthCheck'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import { parseUniqueModelId } from '@shared/data/types/model'

import { PROVIDER_SETTINGS_MODEL_SWR_OPTIONS } from '../hooks/providerSetting/constants'
import {
  calculateModelListDerivedState,
  countModelsInGroups,
  groupModelEntries,
  type ModelListCapabilityCounts,
  type ModelListFilter
} from './modelListDerivedState'
import { useModelListHealthRun } from './modelListHealthContext'

export interface ModelListGroupItem {
  model: Model
}

export interface ModelListGroupSection {
  groupName: string
  items: ModelListGroupItem[]
}

export interface ProviderModelListHeaderSurface {
  modelCount: number
  hasVisibleModels: boolean
  hasNoModels: boolean
  searchText: string
  setSearchText: (text: string) => void
  selectedFilter: ModelListFilter
  setSelectedFilter: (filter: ModelListFilter) => void
  typeCounts: ModelListCapabilityCounts
  failedModelCount: number
}

export interface ProviderModelListSectionsSurface {
  isLoading: boolean
  hasNoModels: boolean
  hasVisibleModels: boolean
  displayEnabledModelCount: number
  enabledSections: ModelListGroupSection[]
  /**
   * The provider's full model list in persisted order, exactly as cached.
   * Group reordering needs it to move a whole group as a block: the reorder
   * hook diffs the list it is given against this one, so anything shorter —
   * such as the filtered sections — would produce wrong moves.
   */
  orderedModels: readonly Model[]
  disabled: boolean
  pendingModelIds: Set<string>
  defaultModelIds: Set<UniqueModelId>
  onEditModel: (model: Model) => void
  onDeleteModel: (model: Model) => Promise<void>
  onDeleteModels: (models: Model[]) => Promise<void>
}

interface UseProviderModelListArgs {
  providerId: string
  /** Parent-owned coordination input for the single effect of disabling list interactions. */
  disabled?: boolean
}

type DisplayedSectionState = {
  /** Ordered pairs rather than a record: see `groupModelEntries`. */
  groupEntries: ReadonlyArray<readonly [string, Model[]]>
  displayEnabledModelCount: number
}

const toGroupSections = (groupEntries: ReadonlyArray<readonly [string, Model[]]>): ModelListGroupSection[] => {
  return groupEntries.map(([groupName, models]) => ({
    groupName,
    items: models.map((model) => ({ model }))
  }))
}

const withPrunedModelIds = <T>(entries: Record<string, T>, validIds: Set<string>) => {
  let changed = false
  const next: Record<string, T> = {}

  for (const [modelId, value] of Object.entries(entries)) {
    if (!validIds.has(modelId)) {
      changed = true
      continue
    }

    next[modelId] = value
  }

  return changed ? next : entries
}

export function useProviderModelList({ providerId, disabled = false }: UseProviderModelListArgs) {
  const {
    models,
    isLoading: isModelsLoading,
    refetch: refetchModels
  } = useModels({ providerId }, { swrOptions: PROVIDER_SETTINGS_MODEL_SWR_OPTIONS })
  const { deleteModel, deleteModels } = useModelMutations()
  const [defaultModelId] = usePreference('chat.default_model_id')
  const [quickAssistantModelId] = usePreference('feature.quick_assistant.model_id')
  const [translateModelId] = usePreference('feature.translate.model_id')
  const [searchInputText, setSearchInputText] = useState('')
  const searchText = useDeferredValue(searchInputText)
  const [selectedFilter, setSelectedFilter] = useState<ModelListFilter>('all')
  const [editingModel, setEditingModel] = useState<Model | null>(null)
  const [optimisticDeletedByModelId, setOptimisticDeletedByModelId] = useState<Record<string, true>>({})
  const [pendingModelIdMap, setPendingModelIdMap] = useState<Record<string, true>>({})
  const defaultModelIds = useMemo(
    () =>
      new Set(
        [defaultModelId, quickAssistantModelId, translateModelId].filter(
          (modelId): modelId is UniqueModelId => modelId != null
        )
      ),
    [defaultModelId, quickAssistantModelId, translateModelId]
  )

  const optimisticModels = useMemo(
    () => models.filter((model) => !optimisticDeletedByModelId[model.id]),
    [models, optimisticDeletedByModelId]
  )

  const modelStatuses = useModelListHealthRun().completedModelStatuses
  const fullyFailedModelIds = useMemo(
    () => new Set(modelStatuses.filter(isModelCompletelyFailed).map((status) => status.model.id)),
    [modelStatuses]
  )

  const derivedState = useMemo(
    () =>
      calculateModelListDerivedState({
        models: optimisticModels,
        searchText,
        selectedFilter,
        failedModelIds: fullyFailedModelIds
      }),
    [fullyFailedModelIds, optimisticModels, searchText, selectedFilter]
  )

  useEffect(() => {
    if (selectedFilter === 'failed' && derivedState.failedModelCount === 0) {
      setSelectedFilter('all')
    }
  }, [derivedState.failedModelCount, selectedFilter])

  useEffect(() => {
    const validModelIds = new Set(models.map((model) => model.id))

    setPendingModelIdMap((current) => withPrunedModelIds(current, validModelIds))
    setOptimisticDeletedByModelId((current) => withPrunedModelIds(current, validModelIds))
  }, [models])

  const displayState = useMemo<DisplayedSectionState>(() => {
    // Group order follows model order rather than the group name, so a group
    // can be moved by reordering its models. Alphabetical group order would
    // make a manual group arrangement meaningless, and the alternative — a
    // persisted group order that only applies once the user has touched it —
    // is the dual-mode sort the ordering guide explicitly rules out.
    // The order lives in the entries, not a record: a group named like a number
    // (`10`, `2`) is reordered by JavaScript's integer-key rule the moment it
    // becomes an object key, which would discard the order the models arrived in.
    const groupEntries = groupModelEntries(derivedState.filteredModels, true, {
      preferModelGroup: true
    })

    return {
      groupEntries,
      displayEnabledModelCount: countModelsInGroups(groupEntries)
    }
  }, [derivedState.filteredModels])

  const openEditModelDrawer = useCallback(
    (model: Model) => {
      if (!disabled) setEditingModel(model)
    },
    [disabled]
  )

  const closeEditModelDrawer = useCallback(() => {
    setEditingModel(null)
  }, [])

  const confirmModelsDeleted = useCallback(
    async (modelIds: readonly UniqueModelId[]) => {
      try {
        const refreshedModels = (await refetchModels()) as readonly Model[] | undefined
        if (!refreshedModels) return false

        const refreshedModelIds = new Set(refreshedModels.map((model) => model.id))
        return modelIds.every((modelId) => !refreshedModelIds.has(modelId))
      } catch {
        return false
      }
    },
    [refetchModels]
  )

  const onDeleteModel = useCallback(
    async (model: Model) => {
      if (disabled) return
      if (defaultModelIds.has(model.id)) {
        return
      }

      const { modelId } = parseUniqueModelId(model.id)

      setOptimisticDeletedByModelId((current) => ({ ...current, [model.id]: true }))
      setPendingModelIdMap((current) => ({ ...current, [model.id]: true }))

      try {
        await deleteModel(model.providerId, modelId)
      } catch (error) {
        const deletionConfirmed = await confirmModelsDeleted([model.id])

        setOptimisticDeletedByModelId((current) => {
          const next = { ...current }
          delete next[model.id]
          return next
        })

        if (!deletionConfirmed) throw error
      } finally {
        setPendingModelIdMap((current) => {
          const next = { ...current }
          delete next[model.id]
          return next
        })
      }
    },
    [confirmModelsDeleted, defaultModelIds, deleteModel, disabled]
  )

  const onDeleteModels = useCallback(
    async (modelsToDelete: Model[]) => {
      if (disabled) return
      const deletableModels = modelsToDelete.filter((model) => !defaultModelIds.has(model.id))
      if (deletableModels.length === 0) {
        return
      }
      const deletableModelIds = deletableModels.map((model) => model.id)

      setOptimisticDeletedByModelId((current) => {
        const next = { ...current }

        for (const model of deletableModels) {
          next[model.id] = true
        }

        return next
      })
      setPendingModelIdMap((current) => {
        const next = { ...current }

        for (const model of deletableModels) {
          next[model.id] = true
        }

        return next
      })

      try {
        await deleteModels(deletableModelIds)
      } catch (error) {
        const deletionConfirmed = await confirmModelsDeleted(deletableModelIds)

        setOptimisticDeletedByModelId((current) => {
          const next = { ...current }

          for (const modelId of deletableModelIds) {
            delete next[modelId]
          }

          return next
        })

        if (!deletionConfirmed) throw error
      } finally {
        setPendingModelIdMap((current) => {
          const next = { ...current }

          for (const model of deletableModels) {
            delete next[model.id]
          }

          return next
        })
      }
    },
    [confirmModelsDeleted, defaultModelIds, deleteModels, disabled]
  )

  const enabledSections = useMemo(() => toGroupSections(displayState.groupEntries), [displayState.groupEntries])
  const pendingModelIds = useMemo(() => new Set(Object.keys(pendingModelIdMap)), [pendingModelIdMap])

  const header: ProviderModelListHeaderSurface = {
    modelCount: derivedState.modelCount,
    hasVisibleModels: derivedState.hasVisibleModels,
    hasNoModels: derivedState.hasNoModels,
    searchText: searchInputText,
    setSearchText: setSearchInputText,
    selectedFilter,
    setSelectedFilter,
    typeCounts: derivedState.capabilityModelCounts,
    failedModelCount: derivedState.failedModelCount
  }

  const sections: ProviderModelListSectionsSurface = {
    isLoading: isModelsLoading && models.length === 0,
    hasNoModels: derivedState.hasNoModels,
    hasVisibleModels: derivedState.hasVisibleModels,
    displayEnabledModelCount: displayState.displayEnabledModelCount,
    enabledSections,
    orderedModels: models,
    disabled,
    pendingModelIds,
    defaultModelIds,
    onEditModel: openEditModelDrawer,
    onDeleteModel,
    onDeleteModels
  }

  return {
    header,
    sections,
    editDrawer: {
      open: editingModel !== null,
      model: editingModel,
      onClose: closeEditModelDrawer
    }
  }
}

export type ProviderModelListSurface = ReturnType<typeof useProviderModelList>

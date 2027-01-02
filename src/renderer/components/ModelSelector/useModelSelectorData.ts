import { sortBy } from 'es-toolkit/compat'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { getModelDisplayTags } from '@renderer/components/tags/Model'
import { useModels } from '@renderer/hooks/useModel'
import { usePins } from '@renderer/hooks/usePins'
import { useProviders } from '@renderer/hooks/useProvider'
import { getSearchMatchScore } from '@renderer/utils/model'
import { getProviderSearchAliases } from '@renderer/utils/providerAliases'
import { isProviderSettingsListVisibleProvider } from '@renderer/utils/providerSettings'
import { isUniqueModelId, type Model, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isExternalCliProvider } from '@shared/utils/provider'

import { MODEL_SELECTOR_TAGS, type ModelSelectorTag, useModelTagFilter } from './filters'
import { computePinnedModelReorder } from './pinnedOrder'
import { resolveSelectedModelIds } from './selection'
import type {
  FlatListItem,
  ModelSelectorModelItem,
  ModelSelectorActionItem,
  ModelSelectorNavigableItem,
  UseModelSelectorDataOptions,
  UseModelSelectorDataResult
} from './types'
import { getProviderDisplayName } from './utils'

const EMPTY_TAGS: ModelSelectorTag[] = []
const EMPTY_MODEL_IDS: UniqueModelId[] = []
const EMPTY_PROVIDER_IDS: string[] = []
const EMPTY_MODELS_BY_PROVIDER = new Map<string, Model[]>()
const EMPTY_CATALOG_LISTS = {
  listItems: [] as FlatListItem[],
  modelItems: [] as ModelSelectorModelItem[],
  navigableItems: [] as ModelSelectorNavigableItem[]
}

type ProviderModelSearchEntry = { model: Model; searchScore?: number }
type DisplayGroupModel = { model: Model; provider: Provider; searchScore?: number }
type DisplayGroupAction = { item: ModelSelectorActionItem; searchScore?: number }
type DisplayGroup = {
  id: string
  provider: Provider
  models: DisplayGroupModel[]
  actions: DisplayGroupAction[]
  bestScore: number
}
function getModelSearchScore(
  keywords: string,
  model: Model,
  provider: Provider,
  providerDisplayName: string,
  providerAliases: string
) {
  return getSearchMatchScore(keywords, [
    { value: model.name, weight: 0, allowAbbreviation: true },
    { value: model.apiModelId, weight: 1, allowAbbreviation: true },
    { value: model.id, weight: 1, allowAbbreviation: true },
    { value: provider.name, weight: 2, allowAbbreviation: false, allowPinyin: true },
    { value: provider.id, weight: 2, allowAbbreviation: false },
    { value: provider.presetProviderId, weight: 2, allowAbbreviation: false },
    // UI 展示的 provider 名（内置 provider 走 i18n 翻译），确保用户按界面上看到的名字搜索能命中
    { value: providerDisplayName, weight: 2, allowAbbreviation: false, allowPinyin: true },
    { value: providerAliases, weight: 2, allowAbbreviation: false, allowPinyin: true }
  ])
}

function getDuplicateModelNames<T extends Pick<Model, 'name'>>(models: T[]): Set<string> {
  const nameCounts = new Map<string, number>()

  for (const model of models) {
    nameCounts.set(model.name, (nameCounts.get(model.name) ?? 0) + 1)
  }

  return new Set([...nameCounts.entries()].filter(([, count]) => count > 1).map(([name]) => name))
}

function sortModels(models: Model[]) {
  return sortBy(models, ['group', 'name'])
}

function getModelIdentifier(model: Model) {
  return model.apiModelId ?? parseUniqueModelId(model.id).modelId
}

function sortProvidersByPriority(providers: Provider[], prioritizedProviderIds: readonly string[]) {
  const providerById = new Map(providers.map((provider) => [provider.id, provider]))
  const prioritized = [...new Set(prioritizedProviderIds)]
    .map((providerId) => providerById.get(providerId))
    .filter((provider): provider is Provider => Boolean(provider))
  const prioritizedIds = new Set(prioritized.map((provider) => provider.id))
  const remaining = providers.filter((provider) => !prioritizedIds.has(provider.id))

  return [...prioritized, ...remaining]
}

export function useModelSelectorData({
  enabled = true,
  includeAgentOnlyModels = false,
  selectedModelIds = EMPTY_MODEL_IDS,
  maxSelectedCount,
  searchText,
  filter,
  visibilityFilter,
  showTagFilter = true,
  showPinnedModels = true,
  prioritizedProviderIds = EMPTY_PROVIDER_IDS,
  composition,
  actionVisibilityFilter
}: UseModelSelectorDataOptions): UseModelSelectorDataResult {
  const {
    providers,
    isLoading: isProvidersLoading,
    error: providersError,
    refetch: refetchProviders
  } = useProviders({ enabled: true }, { enabled })
  const {
    models,
    isLoading: isModelsLoading,
    error: modelsError,
    refetch: refetchModels
  } = useModels({ enabled: true }, { fetchEnabled: enabled })
  const {
    isLoading: isPinsLoading,
    isRefreshing: isPinsRefreshing,
    isMutating: isPinsMutating,
    pinnedIds: rawPinnedIds,
    refetch: refetchPinnedModels,
    togglePin: toggleModelPin,
    pinIdByEntityId,
    reorderPin
  } = usePins('model', { enabled })
  const getModelPresentation = useCallback(
    (model: Model, provider: Provider) =>
      composition?.getModelPresentation?.(model, provider) ?? {
        tags: getModelDisplayTags(model, undefined, provider)
      },
    [composition]
  )
  const getModelTags = useCallback(
    (model: Model, provider?: Provider) =>
      provider ? getModelPresentation(model, provider).tags : getModelDisplayTags(model),
    [getModelPresentation]
  )
  const { tagSelection, selectedTags, tagFilter, toggleTag, resetTags } = useModelTagFilter(getModelTags)
  const getDisplayGroupId = useCallback(
    (providerId: string) =>
      composition?.providerGroups?.find((group) => group.providerIds.includes(providerId))?.id ?? providerId,
    [composition]
  )
  const pinnedIds = useMemo(() => rawPinnedIds.filter(isUniqueModelId), [rawPinnedIds])

  const [optimisticPinnedIds, setOptimisticPinnedIds] = useState<readonly UniqueModelId[] | null>(null)
  const optimisticRequestIdRef = useRef(0)
  const effectivePinnedIds = optimisticPinnedIds ?? pinnedIds
  const pinnedSignature = pinnedIds.join('\0')
  useEffect(() => {
    optimisticRequestIdRef.current++
    setOptimisticPinnedIds(null)
  }, [enabled, pinnedSignature])
  const togglePin = useCallback(
    (modelId: UniqueModelId) => {
      optimisticRequestIdRef.current++
      setOptimisticPinnedIds(null)
      return toggleModelPin(modelId)
    },
    [toggleModelPin]
  )

  const baseModelFilter = useCallback(
    (model: Model, provider?: Provider) => filter?.(model, provider) ?? true,
    [filter]
  )

  const agentOnlyProviderIds = useMemo(() => {
    return new Set(providers.filter(isExternalCliProvider).map((provider) => provider.id))
  }, [providers])

  const sortedProviders = useMemo(
    () => sortProvidersByPriority(providers, prioritizedProviderIds),
    [prioritizedProviderIds, providers]
  )

  // 交叉过滤：Provider.isEnabled 与 Model.isEnabled 互不联动，禁用 provider 下可能仍有启用 model。
  // 这里必须剔除孤儿 model，保证每条 model 都能找到对应分组。
  const modelsByProvider = useMemo(() => {
    if (!enabled) {
      return EMPTY_MODELS_BY_PROVIDER
    }
    const providerById = new Map(sortedProviders.map((provider) => [provider.id, provider]))
    const grouped = new Map<string, Model[]>()

    for (const model of models) {
      const provider = providerById.get(model.providerId)
      if (!provider || !baseModelFilter(model, provider)) {
        continue
      }

      if (!includeAgentOnlyModels && agentOnlyProviderIds.has(model.providerId)) {
        continue
      }

      const existingModels = grouped.get(model.providerId)
      if (existingModels) {
        existingModels.push(model)
      } else {
        grouped.set(model.providerId, [model])
      }
    }

    return grouped
  }, [agentOnlyProviderIds, baseModelFilter, enabled, includeAgentOnlyModels, models, sortedProviders])

  const availableTags = useMemo(() => {
    if (!enabled) {
      return EMPTY_TAGS
    }
    const providerIds = new Set(sortedProviders.map((provider) => provider.id))
    const providerByIdHasAction = (action: ModelSelectorActionItem) =>
      providerIds.has(action.providerId) ||
      Boolean(
        action.groupId &&
        composition?.providerGroups?.some(
          (group) => group.id === action.groupId && group.providerIds.some((id) => providerIds.has(id))
        )
      )
    if (modelsByProvider.size === 0 && !composition?.actions?.length) return EMPTY_TAGS

    return MODEL_SELECTOR_TAGS.filter(
      (tag) =>
        sortedProviders.some((provider) =>
          (modelsByProvider.get(provider.id) ?? []).some(
            (model) => (visibilityFilter?.(model, provider) ?? true) && getModelTags(model, provider).includes(tag)
          )
        ) ||
        (composition?.actions ?? []).some(
          (action) =>
            providerByIdHasAction(action) && (actionVisibilityFilter?.(action) ?? true) && action.tags.includes(tag)
        )
    )
  }, [actionVisibilityFilter, composition, enabled, getModelTags, modelsByProvider, sortedProviders, visibilityFilter])

  const selectableModelsById = useMemo(() => {
    const entries = [...modelsByProvider.values()].flat().map((model) => [model.id, model] as const)
    return new Map(entries)
  }, [modelsByProvider])

  // 只做去重 + 剔除不可选的脏 ID，不做数量截断。
  // 截断只影响 UI 的"显示为选中"态，不能让截断污染到对外回传的业务数据。
  const resolvedSelectedModelIds = useMemo(
    () => resolveSelectedModelIds(selectedModelIds, selectableModelsById),
    [selectableModelsById, selectedModelIds]
  )

  // 仅用于 UI 展示：受 maxSelectedCount 约束（例如单选时只让第一个显示"已选"态）
  const visibleSelectedModelIdSet = useMemo(() => {
    if (maxSelectedCount == null) {
      return new Set(resolvedSelectedModelIds)
    }

    return new Set(resolvedSelectedModelIds.slice(0, maxSelectedCount))
  }, [maxSelectedCount, resolvedSelectedModelIds])

  const providerAliasesById = useMemo(
    () => new Map(sortedProviders.map((provider) => [provider.id, getProviderSearchAliases(provider).join(' ')])),
    [sortedProviders]
  )

  const searchFilter = useCallback(
    (provider: Provider): ProviderModelSearchEntry[] => {
      const providerModels = (modelsByProvider.get(provider.id) ?? []).filter(
        (model) => visibilityFilter?.(model, provider) ?? true
      )

      if (searchText.trim()) {
        const providerDisplayName = getProviderDisplayName(provider)
        const providerAliases = providerAliasesById.get(provider.id) ?? ''
        return sortBy(
          providerModels.flatMap((model) => {
            const searchScore = getModelSearchScore(searchText, model, provider, providerDisplayName, providerAliases)
            return searchScore === null ? [] : [{ model, searchScore }]
          }),
          ['searchScore', 'model.group', 'model.name']
        )
      }

      return sortModels(providerModels).map((model) => ({ model }))
    },
    [modelsByProvider, providerAliasesById, searchText, visibilityFilter]
  )

  const createModelItem = useCallback(
    (
      model: Model,
      provider: Provider,
      groupKind: ModelSelectorModelItem['groupKind'],
      isPinned: boolean,
      showIdentifier: boolean
    ): ModelSelectorModelItem => {
      const modelId = model.id

      return {
        key: `${groupKind}:${modelId}`,
        type: 'model',
        groupKind,
        model,
        provider,
        modelId,
        modelIdentifier: getModelIdentifier(model),
        isPinned,
        showIdentifier
      }
    },
    []
  )

  const { listItems, modelItems, navigableItems } = useMemo(() => {
    if (!enabled) {
      return EMPTY_CATALOG_LISTS
    }
    const items: FlatListItem[] = []
    const pinnedIdSet = new Set(pinnedIds)
    const providerById = new Map(sortedProviders.map((provider) => [provider.id, provider]))
    const finalModelFilter = (model: Model) => {
      const provider = providerById.get(model.providerId)
      return (
        (!showTagFilter || tagFilter(model, provider)) &&
        baseModelFilter(model, provider) &&
        (visibilityFilter?.(model, provider) ?? true)
      )
    }
    const hasSearch = searchText.trim().length > 0
    // `searchFilter(provider)` runs fuzzy scoring + sort per provider; cache the tag-filtered
    // result so global duplicate-name detection and the list below share one pass.
    const filteredEntriesByProvider = new Map<string, ProviderModelSearchEntry[]>(
      sortedProviders.map((provider) => [
        provider.id,
        searchFilter(provider).filter(({ model }) => (!showTagFilter ? true : tagFilter(model, provider)))
      ])
    )
    const tagFilteredModelsByProvider = new Map<string, Model[]>(
      [...filteredEntriesByProvider].map(([providerId, entries]) => [providerId, entries.map(({ model }) => model)])
    )
    const displayGroupsById = new Map<string, DisplayGroup>()
    for (const provider of sortedProviders) {
      const entries = filteredEntriesByProvider.get(provider.id) ?? []
      const groupId = getDisplayGroupId(provider.id)
      const group = displayGroupsById.get(groupId)
      const modelsWithProvider = entries.map(({ model, searchScore }) => ({ model, provider, searchScore }))

      if (group) {
        group.models.push(...modelsWithProvider)
        for (const entry of modelsWithProvider) {
          if (entry.searchScore != null) group.bestScore = Math.min(group.bestScore, entry.searchScore)
        }
      } else {
        let bestScore = Infinity
        for (const entry of modelsWithProvider) {
          if (entry.searchScore != null) bestScore = Math.min(bestScore, entry.searchScore)
        }
        displayGroupsById.set(groupId, { id: groupId, provider, models: modelsWithProvider, actions: [], bestScore })
      }
    }
    for (const action of composition?.actions ?? []) {
      if (!(actionVisibilityFilter?.(action) ?? true)) continue
      if (showTagFilter && !selectedTags.every((tag) => action.tags.includes(tag))) continue
      const groupId = action.groupId ?? getDisplayGroupId(action.providerId)
      const provider = providerById.get(action.providerId) ?? displayGroupsById.get(groupId)?.provider
      if (!provider) continue
      let actionScore: number | undefined
      if (hasSearch) {
        const score = getSearchMatchScore(searchText, [
          { value: action.label, weight: 0, allowAbbreviation: true },
          { value: action.searchId, weight: 1, allowAbbreviation: true },
          { value: provider.name, weight: 2, allowAbbreviation: false, allowPinyin: true },
          { value: provider.id, weight: 2, allowAbbreviation: false },
          { value: provider.presetProviderId, weight: 2, allowAbbreviation: false },
          { value: getProviderDisplayName(provider), weight: 2, allowAbbreviation: false, allowPinyin: true },
          {
            value: providerAliasesById.get(provider.id) ?? '',
            weight: 2,
            allowAbbreviation: false,
            allowPinyin: true
          }
        ])
        if (score === null) continue
        actionScore = score
      }
      const group = displayGroupsById.get(groupId)
      if (!group) continue
      group.actions.push({ item: action, searchScore: actionScore })
      if (actionScore != null) group.bestScore = Math.min(group.bestScore, actionScore)
    }
    const displayGroups = [...displayGroupsById.values()]
    if (hasSearch) {
      displayGroups.sort((a, b) => {
        if (a.bestScore === b.bestScore) return 0
        return a.bestScore - b.bestScore
      })
    }
    // Favorites and all providers share one list, so matching names need labels across sections.
    const duplicateModelNames = getDuplicateModelNames([...tagFilteredModelsByProvider.values()].flat())

    if (searchText.length === 0 && showPinnedModels && pinnedIdSet.size > 0) {
      const pinnedItems = effectivePinnedIds.flatMap((modelId) => {
        const model = selectableModelsById.get(modelId)
        const provider = model ? providerById.get(model.providerId) : undefined
        if (!model || !provider || !finalModelFilter(model)) {
          return []
        }

        return [createModelItem(model, provider, 'pinned', true, duplicateModelNames.has(model.name))]
      })

      if (pinnedItems.length > 0) {
        items.push({
          key: 'pinned-group',
          type: 'group',
          groupKind: 'pinned'
        })
        items.push(...pinnedItems)
      }
    }

    displayGroups.forEach((group) => {
      const scoredRows: Array<{ item: ModelSelectorNavigableItem; searchScore?: number; order: number }> = [
        ...group.models.map(({ model, provider, searchScore }, index) => ({
          item: createModelItem(
            model,
            provider,
            'provider',
            showPinnedModels && pinnedIdSet.has(model.id),
            duplicateModelNames.has(model.name)
          ),
          searchScore,
          order: index
        })),
        ...group.actions.map(({ item, searchScore }, index) => ({
          item,
          searchScore,
          order: group.models.length + index
        }))
      ]
      if (scoredRows.length === 0) return
      const rows = hasSearch
        ? [...scoredRows]
            .sort((a, b) => {
              const aScore = a.searchScore ?? Infinity
              const bScore = b.searchScore ?? Infinity
              if (aScore === bScore) return a.order - b.order
              return aScore - bScore
            })
            .map(({ item }) => item)
        : scoredRows.map(({ item }) => item)
      const groupPresentation = composition?.providerGroups?.find((entry) => entry.id === group.id)
      items.push({
        key: `provider-${group.id}`,
        type: 'group',
        groupKind: 'provider',
        provider: group.provider,
        canNavigateToSettings: isProviderSettingsListVisibleProvider(group.provider),
        titleAction: groupPresentation?.titleAction,
        trailing: groupPresentation?.trailing
      })
      items.push(
        ...(searchText.length === 0
          ? sortBy(
              rows,
              (item) =>
                (item.type === 'model' ? getModelPresentation(item.model, item.provider).priority : item.priority) ?? 0
            )
          : rows)
      )
    })

    const selectableModelItems = items.filter((item): item is ModelSelectorModelItem => item.type === 'model')
    return {
      listItems: items,
      modelItems: selectableModelItems,
      navigableItems: items.filter((item): item is ModelSelectorNavigableItem => item.type !== 'group')
    }
  }, [
    baseModelFilter,
    createModelItem,
    composition,
    actionVisibilityFilter,
    enabled,
    selectedTags,
    getDisplayGroupId,
    getModelPresentation,
    pinnedIds,
    effectivePinnedIds,
    providerAliasesById,
    searchFilter,
    selectableModelsById,
    searchText,
    showPinnedModels,
    showTagFilter,
    sortedProviders,
    tagFilter,
    visibilityFilter
  ])

  const isPinActionDisabled = isPinsLoading || isPinsRefreshing || isPinsMutating
  const visiblePinnedIds = useMemo(
    () => modelItems.filter((item) => item.groupKind === 'pinned').map((item) => item.modelId),
    [modelItems]
  )
  const canReorderPinned = showPinnedModels && searchText.length === 0 && visiblePinnedIds.length >= 2
  const reorderPinnedModel = useCallback<UseModelSelectorDataResult['reorderPinnedModel']>(
    async (activeModelId, targetModelId, side) => {
      if (
        !canReorderPinned ||
        isPinActionDisabled ||
        !visiblePinnedIds.includes(activeModelId) ||
        !visiblePinnedIds.includes(targetModelId)
      ) {
        return false
      }
      const result = computePinnedModelReorder({
        pinnedIds: effectivePinnedIds,
        pinIdByEntityId,
        activeModelId,
        targetModelId,
        side
      })
      if (!result) return false
      const requestId = ++optimisticRequestIdRef.current
      setOptimisticPinnedIds(result.nextPinnedIds)
      try {
        await reorderPin(activeModelId, result.anchor)
        return true
      } finally {
        if (optimisticRequestIdRef.current === requestId) setOptimisticPinnedIds(null)
      }
    },
    [canReorderPinned, isPinActionDisabled, visiblePinnedIds, effectivePinnedIds, pinIdByEntityId, reorderPin]
  )

  return {
    canReorderPinned,
    reorderPinnedModel,
    availableTags,
    getModelPresentation,
    isLoading: isProvidersLoading || isModelsLoading || isPinsLoading,
    modelsError,
    providersError,
    isPinActionDisabled,
    listItems,
    modelItems,
    navigableItems,
    pinnedIds,
    refetchModels,
    refetchPinnedModels,
    refetchProviders,
    resetTags,
    resolvedSelectedModelIds,
    selectableModelsById,
    selectedTags,
    sortedProviders,
    tagSelection,
    togglePin,
    toggleTag,
    visibleSelectedModelIdSet
  }
}

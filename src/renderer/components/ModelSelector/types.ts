import type { ReactNode } from 'react'

import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { CommandId } from '@shared/utils/command'

import type { ModelSelectorTag } from './filters'

export type ModelSelectorSide = 'top' | 'right' | 'bottom' | 'left'
export type ModelSelectorAlign = 'start' | 'center' | 'end'
export type ModelSelectorSelectionType = 'model' | 'id'
export type ModelSelectorMountStrategy = 'destroy' | 'lazy-keep'
export type ModelSelectorFilter = (model: Model, provider?: Provider) => boolean

interface ModelSelectorCommonProps {
  trigger: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  filter?: ModelSelectorFilter
  /**
   * Display-only narrowing: hides rows, pins and tags without changing
   * selectable models or the emitted selection. Combined with the internal
   * recovery filter before reaching the data hook.
   */
  visibilityFilter?: ModelSelectorFilter
  showTagFilter?: boolean
  showPinnedModels?: boolean
  showPinActions?: boolean
  isModelDisabled?: ModelSelectorFilter
  includeAgentOnlyModels?: boolean
  prioritizedProviderIds?: readonly string[]
  side?: ModelSelectorSide
  align?: ModelSelectorAlign
  sideOffset?: number
  contentClassName?: string
  portalContainer?: HTMLElement | null
  allowPresentationSwitch?: boolean
  mountStrategy?: ModelSelectorMountStrategy
  multiSelectMode?: boolean
  defaultMultiSelectMode?: boolean
  onMultiSelectModeChange?: (enabled: boolean) => void
  onSettingsNavigate?: (navigate: () => void) => void
  shortcut?: CommandId
  composition?: ModelSelectorComposition
}

export interface ModelSelectorSingleModelProps extends ModelSelectorCommonProps {
  // Required literal: making `multiple` optional would leave the discriminated
  // union undiscriminated (undefined satisfies every branch) and force every
  // downstream narrowing site to re-widen with an `as ModelSelectorValue` cast.
  multiple: false
  selectionType?: 'model'
  value?: Model
  noneOptionLabel?: string
  onSelect: (model: Model | undefined) => void
}

export interface ModelSelectorSingleIdProps extends ModelSelectorCommonProps {
  multiple: false
  selectionType: 'id'
  value?: UniqueModelId
  noneOptionLabel?: string
  onSelect: (modelId: UniqueModelId | undefined) => void
}

export interface ModelSelectorMultiModelProps extends ModelSelectorCommonProps {
  multiple: true
  selectionType?: 'model'
  value?: Model[]
  onSelect: (models: Model[]) => void
}

export interface ModelSelectorMultiIdProps extends ModelSelectorCommonProps {
  multiple: true
  selectionType: 'id'
  value?: UniqueModelId[]
  onSelect: (modelIds: UniqueModelId[]) => void
}

export type ModelSelectorProps =
  | ModelSelectorSingleModelProps
  | ModelSelectorSingleIdProps
  | ModelSelectorMultiModelProps
  | ModelSelectorMultiIdProps

export interface ModelSelectorGroupItem {
  key: string
  type: 'group'
  groupKind: 'pinned' | 'provider'
  provider?: Provider
  canNavigateToSettings?: boolean
  titleAction?: ReactNode
  trailing?: ReactNode
}

export interface ModelSelectorModelItem {
  key: string
  type: 'model'
  groupKind: 'pinned' | 'provider'
  model: Model
  provider: Provider
  modelId: UniqueModelId
  modelIdentifier: string
  isPinned: boolean
  showIdentifier: boolean
}

export interface ModelSelectorActionItem {
  key: string
  type: 'action'
  groupId?: string
  providerId: string
  label: string
  searchId: string
  tags: readonly ModelSelectorTag[]
  leading?: ReactNode
  trailing?: ReactNode
  detail?: ReactNode
  /** Same rank as `ModelSelectorPresentation.priority`: higher sorts later in its group. */
  priority?: number
  onAction: () => void
}

export interface ModelSelectorPresentation {
  tags: readonly ModelSelectorTag[]
  /** Rendered ahead of the tags, e.g. what the user must do before the model works. */
  badge?: ReactNode
  /** Rendered after the tags at the row's end, e.g. the plan that includes the model. */
  endBadge?: ReactNode
  description?: ReactNode
  disabled?: boolean
  priority?: number
  /** Runs instead of selecting the row, as an action row does, e.g. to sign in first. */
  onAction?: () => void
}

export interface ModelSelectorComposition {
  providerGroups?: readonly {
    id: string
    providerIds: readonly string[]
    titleAction?: ReactNode
    trailing?: ReactNode
  }[]
  actions?: readonly ModelSelectorActionItem[]
  getModelPresentation?: (model: Model, provider: Provider) => ModelSelectorPresentation
  emptyContent?: ReactNode
}

export type ModelSelectorNavigableItem = ModelSelectorModelItem | ModelSelectorActionItem
export type FlatListItem = ModelSelectorGroupItem | ModelSelectorNavigableItem

export interface UseModelSelectorDataOptions {
  enabled?: boolean
  includeAgentOnlyModels?: boolean
  selectedModelIds?: readonly UniqueModelId[]
  maxSelectedCount?: number
  searchText: string
  filter?: ModelSelectorFilter
  /** Limits visible rows and tags without changing selectable models. */
  visibilityFilter?: ModelSelectorFilter
  showTagFilter?: boolean
  showPinnedModels?: boolean
  prioritizedProviderIds?: readonly string[]
  composition?: ModelSelectorComposition
  actionVisibilityFilter?: (action: ModelSelectorActionItem) => boolean
}

export interface UseModelSelectorDataResult {
  availableTags: ModelSelectorTag[]
  getModelPresentation: (model: Model, provider: Provider) => ModelSelectorPresentation
  isLoading: boolean
  modelsError?: Error
  providersError?: Error
  isPinActionDisabled: boolean
  canReorderPinned: boolean
  reorderPinnedModel: (
    activeModelId: UniqueModelId,
    targetModelId: UniqueModelId,
    side: 'before' | 'after'
  ) => Promise<boolean>
  listItems: FlatListItem[]
  modelItems: ModelSelectorModelItem[]
  navigableItems: ModelSelectorNavigableItem[]
  pinnedIds: readonly UniqueModelId[]
  refetchModels: () => Promise<unknown>
  refetchPinnedModels: () => Promise<unknown>
  refetchProviders: () => Promise<unknown>
  resetTags: () => void
  resolvedSelectedModelIds: UniqueModelId[]
  selectableModelsById: ReadonlyMap<UniqueModelId, Model>
  selectedTags: ModelSelectorTag[]
  sortedProviders: Provider[]
  tagSelection: Record<ModelSelectorTag, boolean>
  togglePin: (modelId: UniqueModelId) => Promise<void>
  toggleTag: (tag: ModelSelectorTag) => void
  visibleSelectedModelIdSet: ReadonlySet<UniqueModelId>
}

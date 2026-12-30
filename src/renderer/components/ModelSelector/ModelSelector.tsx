import {
  DragOverlay,
  useDragDropManager,
  type DragMoveEvent,
  type DragEndEvent,
  type DragStartEvent
} from '@dnd-kit/react'
import { useComputed } from '@dnd-kit/react/hooks'
import { useSortable } from '@dnd-kit/react/sortable'
import { first } from 'es-toolkit/compat'
import { CircleSlash, GripVertical, ListFilter, Star, Settings2 } from 'lucide-react'
import {
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEventHandler,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import {
  Avatar,
  AvatarFallback,
  Button,
  Checkbox,
  DragDropRoot,
  Selector,
  type SelectorLayout,
  Tooltip,
  useSelectorLayout
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { usePersistCache } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { useModelLogo } from '@renderer/components/icons/useModelLogo'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { ModelTag } from '@renderer/components/tags/Model'
import { DynamicVirtualList, type DynamicVirtualListRef } from '@renderer/components/VirtualList'
import { useCommandHandler } from '@renderer/hooks/command'
import { useTextOverflow } from '@renderer/hooks/useTextOverflow'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { getInsertionSide } from '@renderer/utils/dragDrop'
import { isDev } from '@renderer/utils/platform'
import { isUniqueModelId, type Model, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { SettingsPath } from '@shared/data/types/settingsPath'

import type { ModelSelectorTag } from './filters'
import { ModelSelectorDetailCard, ModelSelectorHoverCard } from './ModelSelectorDetailCard'
import { ModelSelectorRow, ModelSelectorRowActionButton } from './ModelSelectorRow'
import { computeCollapsedSelection, computeToggledSelection } from './selection'
import type {
  FlatListItem,
  ModelSelectorActionItem,
  ModelSelectorFilter,
  ModelSelectorModelItem,
  ModelSelectorNavigableItem,
  ModelSelectorProps,
  ModelSelectorSelectionType
} from './types'
import { useModelListKeyboardNav } from './useModelListKeyboardNav'
import { useModelSelectorData } from './useModelSelectorData'
import { getProviderDisplayName } from './utils'

const logger = loggerService.withContext('ModelSelector')

const ITEM_HEIGHT = 36
const GROUP_HEADER_HEIGHT = 28
const SCROLL_IDLE_MS = 150
const MODEL_SELECTOR_LIST_VERTICAL_PADDING = 8
const ROW_TAG_SIZE = 9
const FILTER_TAG_SIZE = 10
const FILTER_TAG_FADE_WIDTH_PX = 24
export const MODEL_SELECTOR_CONTENT_HEIGHT = 440
export const MODEL_SELECTOR_WIDTH = 400
const MODEL_SELECTOR_DIALOG_WIDTH = 560
const MODEL_SELECTOR_DIALOG_HEIGHT = 560
const DEFAULT_PRIORITIZED_PROVIDER_IDS: readonly string[] = []
const MODEL_SELECTOR_NAVIGATION_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Enter'])
const DEFAULT_MODEL_SELECTOR_KEYBOARD_PAGE_SIZE = Math.max(1, Math.floor(MODEL_SELECTOR_CONTENT_HEIGHT / ITEM_HEIGHT))

function getLeadingPinnedSectionHeight(items: readonly FlatListItem[]): number {
  let height = 0
  for (const item of items) {
    if (item.type === 'action' || item.groupKind !== 'pinned') break
    height += ITEM_HEIGHT
  }
  return height
}

const estimateModelSelectorItemSize = () => ITEM_HEIGHT
type ModelSelectorScrollAlign = NonNullable<Parameters<DynamicVirtualListRef['scrollToIndex']>[1]>['align']

function getModelSelectorOptionDomId(listboxId: string, itemKey: string) {
  return `${listboxId}-option-${encodeURIComponent(itemKey)}`
}

type ModelSelectorValue = Model | UniqueModelId | Model[] | UniqueModelId[] | undefined
type ModelSelectorSelectionSnapshot = {
  multiple: boolean
  selectionType?: ModelSelectorSelectionType
  value: ModelSelectorValue
}

function dedupeSelectedIds(ids: readonly UniqueModelId[]): UniqueModelId[] {
  const nextSelectedIds: UniqueModelId[] = []
  const seen = new Set<UniqueModelId>()

  for (const modelId of ids) {
    if (seen.has(modelId)) {
      continue
    }

    seen.add(modelId)
    nextSelectedIds.push(modelId)
  }

  return nextSelectedIds
}

function getMalformedSelectionWarning({
  multiple,
  selectionType,
  value
}: ModelSelectorSelectionSnapshot): { message: string; context: Record<string, unknown> } | null {
  if (multiple) {
    if (selectionType === 'id') {
      return value !== undefined && !Array.isArray(value)
        ? {
            message: 'normalizeSelectedIdsFromValue: multiple=true but value is not an array; coercing to []',
            context: { selectionType: 'id', valueType: typeof value }
          }
        : null
    }

    return value !== undefined && !Array.isArray(value)
      ? {
          message: 'normalizeSelectedIdsFromValue: multiple=true but value is not an array; coercing to []',
          context: { selectionType: 'model', valueType: typeof value }
        }
      : null
  }

  if (selectionType === 'id') {
    return value !== undefined && Array.isArray(value)
      ? {
          message: 'normalizeSelectedIdsFromValue: multiple=false but value is an array; coercing to []',
          context: { selectionType: 'id', valueLength: value.length }
        }
      : null
  }

  return value !== undefined && Array.isArray(value)
    ? {
        message: 'normalizeSelectedIdsFromValue: multiple=false but value is an array; coercing to []',
        context: { selectionType: 'model', valueLength: value.length }
      }
    : null
}

function normalizeSelectedIdsFromValue({
  multiple,
  selectionType,
  value
}: ModelSelectorSelectionSnapshot): UniqueModelId[] {
  if (multiple) {
    if (selectionType === 'id') {
      const ids = Array.isArray(value)
        ? value.filter((modelId): modelId is UniqueModelId => typeof modelId === 'string' && isUniqueModelId(modelId))
        : []
      return dedupeSelectedIds(ids)
    }

    const modelValues = Array.isArray(value) ? value : []
    const ids = modelValues.flatMap((candidate) =>
      typeof candidate === 'object' && candidate?.id ? [candidate.id] : []
    )
    return dedupeSelectedIds(ids)
  }

  if (selectionType === 'id') {
    return typeof value === 'string' && isUniqueModelId(value) ? dedupeSelectedIds([value]) : []
  }

  return typeof value === 'object' && !Array.isArray(value) && value?.id ? dedupeSelectedIds([value.id]) : []
}

function modelsFromSelectedIds(
  selectedIds: readonly UniqueModelId[],
  selectableModelsById: ReadonlyMap<UniqueModelId, Model>
) {
  return selectedIds.flatMap((modelId) => {
    const model = selectableModelsById.get(modelId)
    return model ? [model] : []
  })
}

// Virtual rows use transforms, so the stock keyboard plugin cannot scroll by offsetTop.
const PINNED_SORTABLE_PLUGINS: never[] = []

function keyboardInsertionSide(sourceIndex: number, targetIndex: number) {
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) return null
  return targetIndex < sourceIndex ? 'before' : 'after'
}

function PinnedDragController({ active, target }: { active: boolean; target: UniqueModelId | null }) {
  const manager = useDragDropManager()
  useLayoutEffect(() => {
    if (!manager || active) return
    // A lazy-keep popover retains the document-level sensor listeners while hidden.
    if (!manager.dragOperation.status.idle) manager.actions.stop({ canceled: true })
    manager.sensors.forEach((sensor) => sensor.destroy())
  }, [active, manager])

  useEffect(() => {
    if (!active || !manager || !target) return
    const id = `pinned:${target}`
    const droppable = manager.registry.droppables.get(id)
    if (!droppable) return
    void manager.actions.setDropTarget(id)
    const rect = droppable.element?.getBoundingClientRect()
    const shape = manager.dragOperation.shape?.current
    if (rect?.height && shape) {
      const y = rect.top + rect.height / 2 - shape.center.y
      manager.actions.move({ by: { x: 0, y }, propagate: false })
    }
  }, [active, manager, target])
  return null
}

function SortablePinnedModelRow({
  item,
  index,
  keyboardSide,
  disabled,
  children
}: {
  item: ModelSelectorModelItem
  index: number
  keyboardSide?: 'before' | 'after' | null
  disabled?: boolean
  children: ReactNode
}) {
  const id = `pinned:${item.modelId}`
  const { ref, isDragSource } = useSortable({
    id,
    index,
    disabled,
    type: 'pinned-model',
    accept: 'pinned-model',
    data: { modelId: item.modelId },
    plugins: PINNED_SORTABLE_PLUGINS,
    transition: null
  })
  const manager = useDragDropManager()
  const dropSide = useComputed(() => {
    const operation = manager?.dragOperation
    if (operation?.target?.id !== id) return null
    return keyboardSide === undefined ? getInsertionSide(operation) : keyboardSide
  }, [manager, id, keyboardSide]).value
  // A dedicated wrapper unmounts with the sortable, taking dnd-kit attributes with it.
  return (
    <div
      ref={ref}
      className={cn(
        'group/pin relative cursor-grab px-1 py-0.5',
        isDragSource && 'opacity-30',
        dropSide === 'before' && 'before:absolute before:inset-x-2 before:top-0 before:h-0.5 before:bg-primary',
        dropSide === 'after' && 'after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:bg-primary'
      )}>
      {children}
      <GripVertical
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 left-0 size-3 -translate-y-1/2 text-muted-foreground opacity-0 group-focus-within/pin:opacity-100 group-hover/pin:opacity-100"
      />
    </div>
  )
}

function ModelRow({
  isDraggingPinned,
  item,
  disabled,
  badge,
  endBadge,
  onNavigateToWebSearchSettings,
  description,
  tags,
  optionId,
  isFocused,
  onMouseEnter,
  onPin,
  onSelect,
  showCheckbox,
  showPinActions,
  isPinActionDisabled,
  isSelected,
  ariaSelected = isSelected,
  detailPortalContainer,
  t
}: {
  isDraggingPinned: boolean
  item: ModelSelectorModelItem
  disabled: boolean
  badge?: ReactNode
  endBadge?: ReactNode
  onNavigateToWebSearchSettings: () => void
  description?: ReactNode
  tags: readonly ModelSelectorTag[]
  optionId: string
  isFocused: boolean
  onMouseEnter: MouseEventHandler<HTMLDivElement>
  onPin: (modelId: UniqueModelId, itemKey: string, groupKind: ModelSelectorModelItem['groupKind']) => void
  onSelect: (item: ModelSelectorModelItem) => void
  showCheckbox: boolean
  showPinActions: boolean
  isPinActionDisabled: boolean
  isSelected: boolean
  ariaSelected?: boolean
  detailPortalContainer?: SelectorLayout['portalContainer']
  t: (key: string) => string
}) {
  const icon = useModelLogo(item.model, item.provider.id)
  const [nameRef, isNameOverflowing] = useTextOverflow<HTMLSpanElement>(item.model.name)
  const providerName = getProviderDisplayName(item.provider)
  // Two providers can serve the same model under the same API identifier.
  const disambiguationLabel = item.showIdentifier
    ? `${providerName} · ${item.modelIdentifier}`
    : item.groupKind === 'pinned'
      ? providerName
      : undefined
  const hasDescription = description != null && description !== '' && typeof description !== 'boolean'
  const descriptionId = hasDescription ? `${optionId}-description` : undefined

  const leading = icon ? (
    <icon.Avatar size={24} className="border border-border" />
  ) : (
    <Avatar size="sm" className="border border-border">
      <AvatarFallback>{first(item.model.name) || 'M'}</AvatarFallback>
    </Avatar>
  )

  const checkbox = showCheckbox ? (
    <Checkbox
      checked={isSelected}
      size="sm"
      tabIndex={-1}
      aria-hidden="true"
      className="ml-1"
      data-testid={`model-selector-checkbox-${item.modelId}`}
    />
  ) : null

  const orderedTags = tags.includes('free') ? [...tags.filter((tag) => tag !== 'free'), 'free' as const] : tags
  const trailing =
    badge || endBadge || tags.length > 0 ? (
      <div className="ml-2 flex h-[18px] max-w-[65%] shrink-0 items-center justify-end gap-1 overflow-hidden">
        {badge}
        {orderedTags.map((tag) => (
          <ModelTag
            key={`${item.key}-${tag}`}
            tag={tag}
            size={ROW_TAG_SIZE}
            showLabel={false}
            showTooltip
            className="h-full items-center"
          />
        ))}
        {endBadge}
      </div>
    ) : null

  const pinAction = !showPinActions ? null : (
    <ModelSelectorRowActionButton
      disabled={isPinActionDisabled}
      aria-label={t(item.isPinned ? 'models.action.unpin' : 'models.action.pin')}
      className="size-4 rounded-sm hover:bg-transparent"
      pinned={item.isPinned}
      selected={isSelected}
      onClick={() => onPin(item.modelId, item.key, item.groupKind)}>
      <Star className={cn('size-3', item.isPinned && 'lucide-custom fill-warning text-warning')} aria-hidden="true" />
    </ModelSelectorRowActionButton>
  )
  const actions =
    pinAction || hasDescription ? (
      <>
        {pinAction}
        {hasDescription ? (
          <span id={descriptionId} className="sr-only">
            {description}
          </span>
        ) : null}
      </>
    ) : null

  return (
    <ModelSelectorDetailCard
      disabled={isDraggingPinned}
      item={item}
      provider={item.provider}
      portalContainer={detailPortalContainer}
      description={description}
      onNavigateToWebSearchSettings={onNavigateToWebSearchSettings}
      tags={tags}>
      <ModelSelectorRow
        disabled={disabled}
        selected={isSelected}
        focused={isFocused}
        showSelectedIndicator={!showCheckbox && isSelected}
        checkbox={checkbox}
        leading={leading}
        trailing={trailing}
        actions={actions}
        onMouseEnter={onMouseEnter}
        onSelect={() => onSelect(item)}
        rootProps={{ className: 'pr-0.5', 'data-model-selector-item-key': item.key }}
        optionProps={{
          id: optionId,
          'aria-describedby': descriptionId,
          'aria-selected': ariaSelected,
          'data-testid':
            item.groupKind === 'pinned'
              ? `model-selector-item-pinned-${item.modelId}`
              : `model-selector-item-${item.modelId}`
        }}>
        <Tooltip content={item.model.name} delay={300} isDisabled={!isNameOverflowing} asChild>
          <span ref={nameRef} className="max-w-full min-w-0 shrink-0 truncate">
            {item.model.name}
          </span>
        </Tooltip>
        {disambiguationLabel && (
          <span className="min-w-0 flex-[1_999_0%] truncate text-xs text-muted-foreground" title={disambiguationLabel}>
            | {disambiguationLabel}
          </span>
        )}
      </ModelSelectorRow>
    </ModelSelectorDetailCard>
  )
}

export function ModelSelectorFilterTags({
  tags,
  tagSelection,
  onToggleTag
}: {
  tags: readonly ModelSelectorTag[]
  tagSelection: Record<ModelSelectorTag, boolean>
  onToggleTag: (tag: ModelSelectorTag) => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [fadeState, setFadeState] = useState({ left: false, right: false })

  const updateFadeState = useCallback(() => {
    const element = scrollRef.current
    if (!element) return

    // 容差 1px:缩放下 scrollWidth/clientWidth 有亚像素误差,精确等式会让右侧渐隐永不消失
    const left = element.scrollLeft > 0
    const right = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
    setFadeState((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [])

  useEffect(() => {
    updateFadeState()
  }, [tags, updateFadeState])

  useEffect(() => {
    const element = scrollRef.current
    if (!element || typeof ResizeObserver === 'undefined') {
      return undefined
    }

    const observer = new ResizeObserver(updateFadeState)
    observer.observe(element)
    return () => observer.disconnect()
  }, [updateFadeState])

  const maskImage =
    fadeState.left && fadeState.right
      ? `linear-gradient(to right, transparent, black ${FILTER_TAG_FADE_WIDTH_PX}px, black calc(100% - ${FILTER_TAG_FADE_WIDTH_PX}px), transparent)`
      : fadeState.right
        ? `linear-gradient(to right, black calc(100% - ${FILTER_TAG_FADE_WIDTH_PX}px), transparent)`
        : fadeState.left
          ? `linear-gradient(to right, transparent, black ${FILTER_TAG_FADE_WIDTH_PX}px)`
          : undefined

  return (
    <div
      ref={scrollRef}
      onScroll={updateFadeState}
      style={maskImage ? { maskImage } : undefined}
      className="flex min-w-0 flex-1 [scrollbar-width:none] flex-nowrap items-center gap-1.5 overflow-x-auto [&::-webkit-scrollbar]:hidden"
      data-testid="model-selector-filter-tags">
      {tags.map((tag) => (
        <ModelTag
          key={`filter-${tag}`}
          tag={tag}
          size={FILTER_TAG_SIZE}
          showLabel
          inactive={!tagSelection[tag]}
          aria-pressed={Boolean(tagSelection[tag])}
          onClick={() => onToggleTag(tag)}
          className="h-5 shrink-0 items-center transition-colors"
        />
      ))}
    </div>
  )
}

export function ModelSelectorFilterToggleButton({
  expanded,
  activeCount,
  onToggle
}: {
  expanded: boolean
  activeCount: number
  onToggle: () => void
}) {
  const { t } = useTranslation()
  const hasActiveFilters = activeCount > 0

  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label={t('models.filter')}
      aria-expanded={expanded}
      aria-pressed={expanded || hasActiveFilters}
      data-testid="model-selector-filter-toggle"
      className={cn(
        'h-6 min-h-6 shrink-0 rounded-md text-xs',
        hasActiveFilters
          ? 'gap-1 bg-primary/12 px-1.5 font-medium text-primary hover:bg-primary/16 hover:text-primary'
          : expanded
            ? 'w-6 justify-center bg-accent px-0 text-accent-foreground hover:bg-accent'
            : 'w-6 justify-center px-0 text-muted-foreground hover:bg-accent/60 hover:text-foreground'
      )}
      onClick={onToggle}>
      <ListFilter className="size-3.5 shrink-0" aria-hidden="true" />
      {hasActiveFilters ? <span className="tabular-nums">{activeCount}</span> : null}
    </Button>
  )
}

function isModelSelectionDisabled(
  model: Model,
  provider: Provider | undefined,
  getModelPresentation: ReturnType<typeof useModelSelectorData>['getModelPresentation'],
  isModelDisabled?: ModelSelectorProps['isModelDisabled']
) {
  return (
    Boolean(provider && getModelPresentation(model, provider).disabled) || Boolean(isModelDisabled?.(model, provider))
  )
}

interface ModelSelectorActionDeps {
  deferredSearchText: string
  focusScrollFrameRef: RefObject<number | null>
  getModelPresentation: ReturnType<typeof useModelSelectorData>['getModelPresentation']
  hasActiveTagFilterRef: RefObject<boolean>
  ignoreNextMultiSelectCloseRef: RefObject<boolean>
  ignoreNextMultiSelectCloseTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  isDraggingPinned: boolean
  isFilterExpanded: boolean
  isModelDisabled?: ModelSelectorProps['isModelDisabled']
  isPinActionDisabled: boolean
  isProgrammaticScrollRef: RefObject<boolean>
  isScrollingRef: RefObject<boolean>
  keyboardTargetRef: RefObject<UniqueModelId | null>
  lastPointerRef: RefObject<{ x: number; y: number } | null>
  listItems: FlatListItem[]
  mountStrategy: NonNullable<ModelSelectorProps['mountStrategy']>
  multiple: boolean
  multiSelectModeProp: ModelSelectorProps['multiSelectMode']
  multiSelectModeRef: RefObject<boolean>
  navigableItems: ModelSelectorNavigableItem[]
  needsFocusScrollRef: RefObject<boolean>
  onMultiSelectModeChange?: ModelSelectorProps['onMultiSelectModeChange']
  onOpenChange?: ModelSelectorProps['onOpenChange']
  onSettingsNavigate?: ModelSelectorProps['onSettingsNavigate']
  open: boolean
  openProp: ModelSelectorProps['open']
  pendingCloseActionRef: RefObject<(() => void) | null>
  pinnedIndexes: ReadonlyMap<UniqueModelId, number>
  pinScrollAnchorRef: RefObject<{
    anchorKey: string
    scrollTopBefore: number
    anchorViewportOffset: number | null
    pinnedSectionHeightBefore: number
  } | null>
  programmaticScrollTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  props: ModelSelectorProps
  rawSelectedModelIds: UniqueModelId[]
  reorderPinnedModel: ReturnType<typeof useModelSelectorData>['reorderPinnedModel']
  resetSuppressionTimer: RefObject<number | undefined>
  resolvedSelectedModelIds: UniqueModelId[]
  scrollIdleTimerRef: RefObject<ReturnType<typeof setTimeout> | null>
  searchText: string
  selectableModelsById: ReadonlyMap<UniqueModelId, Model>
  setActiveDraggedPinnedId: Dispatch<SetStateAction<UniqueModelId | null>>
  setFilterExpandedOverride: Dispatch<SetStateAction<boolean | null>>
  setFocusedItemKeyRaw: Dispatch<SetStateAction<string>>
  setInternalMultiSelectMode: Dispatch<SetStateAction<boolean>>
  setInternalOpen: Dispatch<SetStateAction<boolean>>
  setKeyboardTarget: Dispatch<SetStateAction<UniqueModelId | null>>
  setRecoveryProviderId: Dispatch<SetStateAction<string | undefined>>
  setShellKey: Dispatch<SetStateAction<number>>
  shouldSyncPointerOnScrollIdleRef: RefObject<boolean>
  showPinnedModels: boolean
  suppressSelectAfterDragRef: RefObject<boolean>
  t: (key: string) => string
  togglePin: ReturnType<typeof useModelSelectorData>['togglePin']
  virtualList: DynamicVirtualListRef | null
  visiblePinnedIds: UniqueModelId[]
}

function createModelSelectorActions(depsRef: { current: ModelSelectorActionDeps }) {
  // 用 startTransition 包裹：滚动时虚拟列表内部可能已进入 layout lifecycle（flushSync），
  // 此时 onMouseEnter 同步 setState 会与之冲突，转为 transition 避免竞争。
  const setFocusedItemKey = (key: string) => {
    startTransition(() => depsRef.current.setFocusedItemKeyRaw(key))
  }

  const clearProgrammaticScroll = () => {
    const { isProgrammaticScrollRef, programmaticScrollTimerRef } = depsRef.current
    if (programmaticScrollTimerRef.current) clearTimeout(programmaticScrollTimerRef.current)
    programmaticScrollTimerRef.current = null
    isProgrammaticScrollRef.current = false
  }

  const markProgrammaticScroll = () => {
    const { isProgrammaticScrollRef, programmaticScrollTimerRef, shouldSyncPointerOnScrollIdleRef } = depsRef.current
    clearProgrammaticScroll()
    isProgrammaticScrollRef.current = true
    shouldSyncPointerOnScrollIdleRef.current = false
    programmaticScrollTimerRef.current = setTimeout(clearProgrammaticScroll, SCROLL_IDLE_MS)
  }

  const endScroll = () => {
    const { isScrollingRef, scrollIdleTimerRef, shouldSyncPointerOnScrollIdleRef } = depsRef.current
    if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current)
    scrollIdleTimerRef.current = null
    isScrollingRef.current = false
    shouldSyncPointerOnScrollIdleRef.current = false
  }

  const resetScroll = () => {
    const { focusScrollFrameRef, lastPointerRef } = depsRef.current
    endScroll()
    clearProgrammaticScroll()
    lastPointerRef.current = null
    if (focusScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(focusScrollFrameRef.current)
      focusScrollFrameRef.current = null
    }
  }

  const disposeTimers = () => {
    const { ignoreNextMultiSelectCloseTimerRef } = depsRef.current
    resetScroll()
    if (ignoreNextMultiSelectCloseTimerRef.current) clearTimeout(ignoreNextMultiSelectCloseTimerRef.current)
  }

  const setOpen = (nextOpen: boolean) => {
    const {
      ignoreNextMultiSelectCloseRef,
      ignoreNextMultiSelectCloseTimerRef,
      onOpenChange,
      openProp,
      setInternalOpen
    } = depsRef.current
    if (!nextOpen && ignoreNextMultiSelectCloseRef.current) {
      ignoreNextMultiSelectCloseRef.current = false
      if (ignoreNextMultiSelectCloseTimerRef.current) {
        clearTimeout(ignoreNextMultiSelectCloseTimerRef.current)
        ignoreNextMultiSelectCloseTimerRef.current = null
      }
      return
    }

    if (openProp === undefined) {
      setInternalOpen(nextOpen)
    }
    onOpenChange?.(nextOpen)
  }

  const handleShortcut = (args?: unknown) => {
    depsRef.current.setRecoveryProviderId(
      typeof args === 'object' && args !== null && 'providerId' in args && typeof args.providerId === 'string'
        ? args.providerId
        : undefined
    )
    setOpen(true)
  }

  const setMultiSelectMode = (nextEnabled: boolean) => {
    const { multiple, multiSelectModeProp, multiSelectModeRef, onMultiSelectModeChange, setInternalMultiSelectMode } =
      depsRef.current
    if (!multiple) {
      return
    }

    multiSelectModeRef.current = nextEnabled
    if (multiSelectModeProp === undefined) {
      setInternalMultiSelectMode(nextEnabled)
    }
    onMultiSelectModeChange?.(nextEnabled)
  }

  const resetKeyboardDrag = () => {
    const { keyboardTargetRef, setKeyboardTarget } = depsRef.current
    keyboardTargetRef.current = null
    setKeyboardTarget(null)
  }

  const revealPin = (id: UniqueModelId) => {
    const { pinnedIndexes, virtualList } = depsRef.current
    const index = pinnedIndexes.get(id)
    if (index === undefined) return
    markProgrammaticScroll()
    virtualList?.scrollToIndex(index, { align: 'auto' })
  }

  const handleDragStart = ({ operation }: DragStartEvent) => {
    const { resetSuppressionTimer, setActiveDraggedPinnedId, suppressSelectAfterDragRef } = depsRef.current
    const modelId = operation.source?.data.modelId
    if (!isUniqueModelId(modelId)) return
    window.clearTimeout(resetSuppressionTimer.current)
    resetKeyboardDrag()
    const keyboard = operation.activatorEvent instanceof KeyboardEvent
    suppressSelectAfterDragRef.current = !keyboard
    setActiveDraggedPinnedId(modelId)
    if (keyboard) revealPin(modelId)
  }

  const handleDragMove = (event: DragMoveEvent) => {
    const { keyboardTargetRef, setKeyboardTarget, visiblePinnedIds } = depsRef.current
    if (!(event.nativeEvent instanceof KeyboardEvent) || !event.by) return
    event.preventDefault()
    const current = keyboardTargetRef.current ?? event.operation.source?.data.modelId
    if (!event.by.y || !isUniqueModelId(current)) return
    const index = visiblePinnedIds.indexOf(current)
    if (index < 0) return
    const next = visiblePinnedIds[index + Math.sign(event.by.y)] ?? current
    keyboardTargetRef.current = next
    setKeyboardTarget(next)
    revealPin(next)
  }

  const handleDragEnd = ({ operation, canceled }: DragEndEvent) => {
    const {
      keyboardTargetRef,
      pinnedIndexes,
      reorderPinnedModel,
      resetSuppressionTimer,
      setActiveDraggedPinnedId,
      suppressSelectAfterDragRef,
      t
    } = depsRef.current
    const stepTarget = keyboardTargetRef.current
    resetKeyboardDrag()
    setActiveDraggedPinnedId(null)
    window.clearTimeout(resetSuppressionTimer.current)
    if (canceled || operation.activatorEvent instanceof KeyboardEvent) {
      suppressSelectAfterDragRef.current = false
    } else {
      resetSuppressionTimer.current = window.setTimeout(() => {
        suppressSelectAfterDragRef.current = false
      }, 250)
    }
    if (canceled) return
    const source = operation.source?.data.modelId
    const target = stepTarget ?? operation.target?.data.modelId
    if (!isUniqueModelId(source) || !isUniqueModelId(target)) return
    const side = stepTarget
      ? keyboardInsertionSide(pinnedIndexes.get(source) ?? -1, pinnedIndexes.get(target) ?? -1)
      : getInsertionSide(operation)
    if (!side) return
    reorderPinnedModel(source, target, side).catch((error) => {
      logger.error('Failed to reorder pinned model', error as Error, { source, target })
      toast.error(t('common.error'))
    })
  }

  const emitSelection = (nextSelectedIds: UniqueModelId[]) => {
    const { props, selectableModelsById } = depsRef.current
    // Switch on the discriminator pair; TS narrows `props` (and therefore
    // `props.onSelect`) to the matching variant in each branch. No casts.
    if (props.multiple) {
      if (props.selectionType === 'id') {
        props.onSelect(nextSelectedIds)
        return
      }

      props.onSelect(modelsFromSelectedIds(nextSelectedIds, selectableModelsById))
      return
    }

    const nextSelectedId = nextSelectedIds[0]
    if (props.selectionType === 'id') {
      props.onSelect(nextSelectedId)
      return
    }

    props.onSelect(nextSelectedId ? selectableModelsById.get(nextSelectedId) : undefined)
  }

  const focusItem = (key: string, align: ModelSelectorScrollAlign = 'auto') => {
    const { focusScrollFrameRef, listItems, virtualList } = depsRef.current
    setFocusedItemKey(key)
    const index = listItems.findIndex((item) => item.key === key)
    if (index >= 0) {
      if (focusScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(focusScrollFrameRef.current)
      }
      markProgrammaticScroll()
      focusScrollFrameRef.current = window.requestAnimationFrame(() => {
        focusScrollFrameRef.current = null
        markProgrammaticScroll()
        virtualList?.scrollToIndex(index, { align })
      })
    }
  }

  const focusItemBeforePaint = (key: string, align: ModelSelectorScrollAlign = 'auto') => {
    const { focusScrollFrameRef, listItems, virtualList } = depsRef.current
    setFocusedItemKey(key)
    const index = listItems.findIndex((item) => item.key === key)
    if (index < 0) return

    if (focusScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(focusScrollFrameRef.current)
      focusScrollFrameRef.current = null
    }
    markProgrammaticScroll()
    virtualList?.scrollToIndex(index, { align })
  }

  const handleSelectItem = (item: ModelSelectorNavigableItem) => {
    const {
      getModelPresentation,
      ignoreNextMultiSelectCloseRef,
      ignoreNextMultiSelectCloseTimerRef,
      isDraggingPinned,
      isModelDisabled,
      multiple,
      multiSelectModeRef,
      rawSelectedModelIds,
      resetSuppressionTimer,
      suppressSelectAfterDragRef
    } = depsRef.current
    if (isDraggingPinned) return
    if (suppressSelectAfterDragRef.current) {
      suppressSelectAfterDragRef.current = false
      window.clearTimeout(resetSuppressionTimer.current)
      return
    }
    if (item.type === 'action') {
      setOpen(false)
      item.onAction()
      return
    }
    if (isModelSelectionDisabled(item.model, item.provider, getModelPresentation, isModelDisabled)) return
    const { onAction } = getModelPresentation(item.model, item.provider)
    if (onAction) {
      setOpen(false)
      onAction()
      return
    }

    if (multiple && multiSelectModeRef.current) {
      ignoreNextMultiSelectCloseRef.current = true
      if (ignoreNextMultiSelectCloseTimerRef.current) {
        clearTimeout(ignoreNextMultiSelectCloseTimerRef.current)
      }
      ignoreNextMultiSelectCloseTimerRef.current = setTimeout(() => {
        ignoreNextMultiSelectCloseRef.current = false
        ignoreNextMultiSelectCloseTimerRef.current = null
      }, 0)
      emitSelection(computeToggledSelection(rawSelectedModelIds, item.modelId))
      return
    }

    emitSelection([item.modelId])
    setOpen(false)
  }

  const handleClose = () => {
    setOpen(false)
  }

  const runPendingCloseAction = () => {
    const { pendingCloseActionRef } = depsRef.current
    const action = pendingCloseActionRef.current
    if (!action) return

    pendingCloseActionRef.current = null
    action()
  }

  const closeBeforeAction = (action: () => void) => {
    const { hasActiveTagFilterRef, mountStrategy, open, pendingCloseActionRef, setShellKey } = depsRef.current
    pendingCloseActionRef.current = action
    if (!open) {
      setShellKey((key) => key + 1)
      runPendingCloseAction()
      return
    }

    if (mountStrategy !== 'lazy-keep' || !hasActiveTagFilterRef.current) {
      setShellKey((key) => key + 1)
    }
    setOpen(false)
  }

  const closeBeforeSettingsNavigation = (path: SettingsPath) => {
    const { onSettingsNavigate } = depsRef.current
    closeBeforeAction(() => {
      const navigate = () => openSettingsTab(path)
      if (onSettingsNavigate) {
        onSettingsNavigate(navigate)
        return
      }

      navigate()
    })
  }

  const handleNavigateToProviderSettings = (providerId: string) => {
    closeBeforeSettingsNavigation(`/settings/provider?id=${encodeURIComponent(providerId)}`)
  }

  const handleNavigateToWebSearchSettings = () => {
    closeBeforeSettingsNavigation('/settings/websearch')
  }

  const handleNavigateToCustomModelSettings = () => {
    closeBeforeSettingsNavigation('/settings/provider')
  }

  const handleSelectNone = () => {
    emitSelection([])
    setOpen(false)
  }

  const handleTogglePin = (modelId: UniqueModelId, itemKey: string, groupKind: ModelSelectorModelItem['groupKind']) => {
    const {
      deferredSearchText,
      isPinActionDisabled,
      listItems,
      pinScrollAnchorRef,
      searchText,
      showPinnedModels,
      t,
      togglePin,
      virtualList
    } = depsRef.current
    if (isPinActionDisabled) {
      return
    }

    const scrollEl = virtualList?.scrollElement?.()
    if (
      groupKind === 'provider' &&
      scrollEl &&
      showPinnedModels &&
      searchText.length === 0 &&
      deferredSearchText.length === 0
    ) {
      const anchorIndex = listItems.findIndex((entry) => entry.key === itemKey)
      const virtualRow = virtualList?.getVirtualItems?.().find((entry) => entry.index === anchorIndex)
      pinScrollAnchorRef.current = {
        anchorKey: itemKey,
        scrollTopBefore: scrollEl.scrollTop,
        anchorViewportOffset: virtualRow ? virtualRow.start - scrollEl.scrollTop : null,
        pinnedSectionHeightBefore: getLeadingPinnedSectionHeight(listItems)
      }
    } else {
      pinScrollAnchorRef.current = null
    }

    togglePin(modelId).catch((error) => {
      pinScrollAnchorRef.current = null
      logger.error('Failed to toggle model pin', error as Error, { modelId })
      toast.error(t('common.error'))
    })
  }

  const handleMultiSelectModeChange = (nextEnabled: boolean) => {
    const { multiple, rawSelectedModelIds, resolvedSelectedModelIds } = depsRef.current
    if (!multiple) {
      return
    }

    setMultiSelectMode(nextEnabled)

    // 只在关闭方向回写业务 value：塌缩到首个有效 ID，保证 UI 和 value 一致（稳定性诉求）。
    // 打开方向不 emit —— 业务 value 保持原样，由 visibleSelectedModelIdSet 自行决定 UI 显示。
    if (nextEnabled) {
      return
    }

    const collapsed = computeCollapsedSelection(resolvedSelectedModelIds, rawSelectedModelIds)
    if (collapsed !== null) {
      emitSelection(collapsed)
    }
  }

  const isListItemIndexVisible = (index: number) => {
    const { listItems, virtualList } = depsRef.current
    const scrollEl = virtualList?.scrollElement?.()
    const virtualItems = virtualList?.getVirtualItems?.()
    if (!scrollEl || !virtualItems || scrollEl.clientHeight <= 0) return true
    const row = virtualItems.find((entry) => entry.index === index)
    if (!row) return false

    // The active row stays mounted for aria-activedescendant even behind the sticky header or outside the viewport.
    const hasPrecedingGroup = listItems.slice(0, index).some((entry) => entry.type === 'group')
    const visibleTop = scrollEl.scrollTop + (hasPrecedingGroup ? GROUP_HEADER_HEIGHT : 0)
    const visibleBottom = scrollEl.scrollTop + scrollEl.clientHeight
    const overlap = Math.min(row.end, visibleBottom) - Math.max(row.start, visibleTop)
    return overlap >= Math.min(row.size / 2, Math.max(1, (visibleBottom - visibleTop) / 2))
  }

  const resolvePointerNavigableItem = (): ModelSelectorNavigableItem | null => {
    const { lastPointerRef, listItems, navigableItems, virtualList } = depsRef.current
    const scrollEl = virtualList?.scrollElement?.()
    if (!scrollEl) return null
    const pointer = lastPointerRef.current
    let row: HTMLElement | null
    if (pointer && typeof document.elementFromPoint === 'function') {
      const hit = document.elementFromPoint(pointer.x, pointer.y)
      if (!hit || !scrollEl.contains(hit)) return null
      row = hit.closest<HTMLElement>('[data-model-selector-item-key]')
    } else {
      try {
        row = scrollEl.querySelector<HTMLElement>('[data-model-selector-item-key]:hover')
      } catch {
        return null
      }
    }
    if (!row || !scrollEl.contains(row)) return null
    const key = row.dataset.modelSelectorItemKey
    const item = navigableItems.find((entry) => entry.key === key)
    if (!item) return null
    const index = listItems.findIndex((entry) => entry.key === key)
    return isListItemIndexVisible(index) ? item : null
  }

  const handleListScroll = () => {
    const {
      isProgrammaticScrollRef,
      isScrollingRef,
      needsFocusScrollRef,
      scrollIdleTimerRef,
      shouldSyncPointerOnScrollIdleRef
    } = depsRef.current
    isScrollingRef.current = true
    if (!isProgrammaticScrollRef.current) {
      needsFocusScrollRef.current = false
      shouldSyncPointerOnScrollIdleRef.current = true
    }
    if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current)
    scrollIdleTimerRef.current = setTimeout(() => {
      const syncPointer = shouldSyncPointerOnScrollIdleRef.current
      endScroll()
      if (!syncPointer) return
      const hoveredItem = resolvePointerNavigableItem()
      if (hoveredItem) setFocusedItemKey(hoveredItem.key)
    }, SCROLL_IDLE_MS)
  }

  const handleKeyboardSelectItem = (item: ModelSelectorNavigableItem) => {
    const { listItems, setFocusedItemKeyRaw, shouldSyncPointerOnScrollIdleRef } = depsRef.current
    if (shouldSyncPointerOnScrollIdleRef.current) {
      endScroll()
      const pointerItem = resolvePointerNavigableItem()
      if (pointerItem) {
        setFocusedItemKeyRaw(pointerItem.key)
        handleSelectItem(pointerItem)
        return
      }
    }
    const index = listItems.findIndex((entry) => entry.key === item.key)
    if (!isListItemIndexVisible(index)) {
      focusItemBeforePaint(item.key, 'center')
      return
    }
    handleSelectItem(item)
  }

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (MODEL_SELECTOR_NAVIGATION_KEYS.has(event.key)) {
      event.preventDefault()
    }
  }

  const handleToggleFilterExpanded = () => {
    const { isFilterExpanded, setFilterExpandedOverride } = depsRef.current
    setFilterExpandedOverride(!isFilterExpanded)
  }

  return {
    clearProgrammaticScroll,
    disposeTimers,
    focusItem,
    focusItemBeforePaint,
    handleClose,
    handleDragEnd,
    handleDragMove,
    handleDragStart,
    handleKeyboardSelectItem,
    handleListScroll,
    handleMultiSelectModeChange,
    handleNavigateToCustomModelSettings,
    handleNavigateToProviderSettings,
    handleNavigateToWebSearchSettings,
    handleSearchKeyDown,
    handleSelectItem,
    handleSelectNone,
    handleShortcut,
    handleToggleFilterExpanded,
    handleTogglePin,
    markProgrammaticScroll,
    resetKeyboardDrag,
    resetScroll,
    runPendingCloseAction,
    setFocusedItemKey,
    setOpen
  }
}

export function ModelSelector(props: ModelSelectorProps) {
  const {
    trigger,
    open: openProp,
    onOpenChange,
    filter,
    showTagFilter = true,
    showPinnedModels = true,
    showPinActions = true,
    isModelDisabled,
    includeAgentOnlyModels = false,
    prioritizedProviderIds = DEFAULT_PRIORITIZED_PROVIDER_IDS,
    side = 'bottom',
    align = 'start',
    sideOffset = 4,
    contentClassName,
    portalContainer,
    mountStrategy = 'destroy',
    allowPresentationSwitch = false,
    multiSelectMode: multiSelectModeProp,
    defaultMultiSelectMode = false,
    onMultiSelectModeChange,
    onSettingsNavigate,
    shortcut,
    composition
  } = props
  const { t } = useTranslation()
  const [savedPresentation, setPresentation] = usePersistCache('ui.model_selector.presentation')
  const presentation = allowPresentationSwitch ? savedPresentation : 'popover'
  const presentationRef = useRef(presentation)
  const isDialog = presentation === 'dialog'
  const [filterExpandedOverride, setFilterExpandedOverride] = useState<boolean | null>(null)
  const isFilterExpanded = filterExpandedOverride ?? isDialog

  const listboxId = useId()
  // `multiple` is required-literal on the union, so reading it directly gives
  // a proper boolean for conditional UI branches. Narrowing to the specific
  // variant happens at the `onSelect` / `value` touchpoints below (see
  // `emitSelection` / `normalizeSelectedIdsFromValue`).
  const multiple = props.multiple
  const noneOptionLabel = props.multiple ? undefined : props.noneOptionLabel
  const selectionType = props.selectionType
  const selectedValue = props.value
  const [internalOpen, setInternalOpen] = useState(false)
  const [internalMultiSelectMode, setInternalMultiSelectMode] = useState(defaultMultiSelectMode)
  const [shellKey, setShellKey] = useState(0)
  const [searchText, setSearchText] = useState('')
  const deferredSearchText = useDeferredValue(searchText)
  const [focusedItemKey, _setFocusedItemKey] = useState('')
  const [hasActivatedLazyData, setHasActivatedLazyData] = useState(openProp === true && mountStrategy === 'lazy-keep')
  const inputRef = useRef<HTMLInputElement>(null)
  const [virtualList, setVirtualList] = useState<DynamicVirtualListRef | null>(null)
  const needsFocusScrollRef = useRef(true)
  const prevScrollTriggerRef = useRef<{
    open: boolean
    deferredSearchText: string
    selectedTagsKey: string
    virtualList: DynamicVirtualListRef | null
  } | null>(null)
  const pinScrollAnchorRef = useRef<{
    anchorKey: string
    scrollTopBefore: number
    anchorViewportOffset: number | null
    pinnedSectionHeightBefore: number
  } | null>(null)
  const ignoreNextMultiSelectCloseRef = useRef(false)
  const ignoreNextMultiSelectCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const focusScrollFrameRef = useRef<number | null>(null)
  const malformedSelectionWarningKeyRef = useRef<string | null>(null)
  const hasActiveTagFilterRef = useRef(false)
  const [renderedOpen, setRenderedOpen] = useState(false)
  // 标记列表是否正在滚动：滚动期间 onMouseEnter 跳过 setFocusedItemKey，
  // 避免与 virtualizer measureElement 的 flushSync 在同一 commit phase 冲突。
  const isScrollingRef = useRef(false)
  const scrollIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const isProgrammaticScrollRef = useRef(false)
  const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const shouldSyncPointerOnScrollIdleRef = useRef(false)
  const pendingCloseActionRef = useRef<(() => void) | null>(null)

  const open = openProp ?? internalOpen
  const dataEnabled = open || (mountStrategy === 'lazy-keep' && hasActivatedLazyData)

  // A lazy-kept filtered list still owns Radix hover-card anchors. Adjusting the key while
  // rendering the open->closed transition unmounts it in that same commit, so the closed-state
  // effect below can never reset the tags on the stale rows.
  if (renderedOpen !== open) {
    setRenderedOpen(open)
    if (!open && mountStrategy === 'lazy-keep' && hasActiveTagFilterRef.current) {
      setShellKey((key) => key + 1)
    }
  }

  const multiSelectMode = multiple ? (multiSelectModeProp ?? internalMultiSelectMode) : false
  const multiSelectModeRef = useRef(multiSelectMode)
  const wasDataEnabledRef = useRef(false)

  const [recoveryProviderId, setRecoveryProviderId] = useState<string>()
  useEffect(() => {
    if (!open) setRecoveryProviderId(undefined)
  }, [open])
  const recoveryFilter = useCallback<ModelSelectorFilter>(
    (model) => !recoveryProviderId || model.providerId === recoveryProviderId,
    [recoveryProviderId]
  )

  const rawSelectedModelIds = useMemo(
    () => normalizeSelectedIdsFromValue({ multiple, selectionType, value: selectedValue }),
    [multiple, selectionType, selectedValue]
  )

  const actionVisibilityFilter = useCallback(
    (action: ModelSelectorActionItem) => !recoveryProviderId || action.providerId === recoveryProviderId,
    [recoveryProviderId]
  )
  const {
    availableTags,
    canReorderPinned,
    reorderPinnedModel,
    getModelPresentation,
    isLoading,
    isPinActionDisabled,
    listItems,
    navigableItems,
    refetchModels,
    refetchPinnedModels,
    refetchProviders,
    resetTags,
    resolvedSelectedModelIds,
    selectableModelsById,
    selectedTags,
    tagSelection,
    togglePin,
    toggleTag,
    visibleSelectedModelIdSet
  } = useModelSelectorData({
    enabled: dataEnabled,
    includeAgentOnlyModels,
    selectedModelIds: rawSelectedModelIds,
    maxSelectedCount: multiple && multiSelectMode ? undefined : 1,
    searchText: deferredSearchText,
    filter,
    visibilityFilter: recoveryFilter,
    prioritizedProviderIds,
    showPinnedModels,
    showTagFilter,
    composition,
    actionVisibilityFilter
  })
  const navigableItemsRef = useRef(navigableItems)
  const visibleSelectedModelIdSetRef = useRef(visibleSelectedModelIdSet)

  const listHeight = useMemo(
    () => MODEL_SELECTOR_LIST_VERTICAL_PADDING + Math.max(1, listItems.length) * ITEM_HEIGHT,
    [listItems.length]
  )
  const pageSize = DEFAULT_MODEL_SELECTOR_KEYBOARD_PAGE_SIZE
  const navigableKeys = navigableItems.map((item) => item.key).join('\0')
  const selectedTagsKey = useMemo(() => selectedTags.join('|'), [selectedTags])
  const getListItemKey = useCallback((index: number) => listItems[index].key, [listItems])
  const isStickyListItem = useCallback((index: number) => listItems[index].type === 'group', [listItems])
  const focusedListItemIndex = useMemo(
    () => listItems.findIndex((item) => item.key === focusedItemKey),
    [focusedItemKey, listItems]
  )
  const [activeDraggedPinnedId, setActiveDraggedPinnedId] = useState<UniqueModelId | null>(null)
  const isDraggingPinned = activeDraggedPinnedId !== null
  // A synthetic click can follow the drop and select the row under the pointer.
  const suppressSelectAfterDragRef = useRef(false)
  const resetSuppressionTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(resetSuppressionTimer.current), [])
  const [keyboardTarget, setKeyboardTarget] = useState<UniqueModelId | null>(null)
  const keyboardTargetRef = useRef<UniqueModelId | null>(null)

  const pinnedIndexes = useMemo(() => {
    const indexes = new Map<UniqueModelId, number>()
    listItems.forEach((item, index) => {
      if (item.type === 'model' && item.groupKind === 'pinned') indexes.set(item.modelId, index)
    })
    return indexes
  }, [listItems])
  const visiblePinnedIds = useMemo(() => Array.from(pinnedIndexes.keys()), [pinnedIndexes])
  const draggedIndex = activeDraggedPinnedId ? (pinnedIndexes.get(activeDraggedPinnedId) ?? -1) : -1
  const targetIndex = keyboardTarget ? (pinnedIndexes.get(keyboardTarget) ?? -1) : -1
  const draggedItem = listItems[draggedIndex]
  const keepMountedIndexes = useMemo(() => {
    return [...new Set([focusedListItemIndex, draggedIndex, targetIndex].filter((index) => index >= 0))]
  }, [focusedListItemIndex, draggedIndex, targetIndex])

  const [depsRef] = useState<{ current: ModelSelectorActionDeps }>(() => ({
    current: {
      deferredSearchText,
      focusScrollFrameRef,
      getModelPresentation,
      hasActiveTagFilterRef,
      ignoreNextMultiSelectCloseRef,
      ignoreNextMultiSelectCloseTimerRef,
      isDraggingPinned,
      isFilterExpanded,
      isModelDisabled,
      isPinActionDisabled,
      isProgrammaticScrollRef,
      isScrollingRef,
      keyboardTargetRef,
      lastPointerRef,
      listItems,
      mountStrategy,
      multiple,
      multiSelectModeProp,
      multiSelectModeRef,
      navigableItems,
      needsFocusScrollRef,
      onMultiSelectModeChange,
      onOpenChange,
      onSettingsNavigate,
      open,
      openProp,
      pendingCloseActionRef,
      pinnedIndexes,
      pinScrollAnchorRef,
      programmaticScrollTimerRef,
      props,
      rawSelectedModelIds,
      reorderPinnedModel,
      resetSuppressionTimer,
      resolvedSelectedModelIds,
      scrollIdleTimerRef,
      searchText,
      selectableModelsById,
      setActiveDraggedPinnedId,
      setFilterExpandedOverride,
      setFocusedItemKeyRaw: _setFocusedItemKey,
      setInternalMultiSelectMode,
      setInternalOpen,
      setKeyboardTarget,
      setRecoveryProviderId,
      setShellKey,
      shouldSyncPointerOnScrollIdleRef,
      showPinnedModels,
      suppressSelectAfterDragRef,
      t,
      togglePin,
      virtualList,
      visiblePinnedIds
    }
  }))
  useLayoutEffect(() => {
    presentationRef.current = presentation
    multiSelectModeRef.current = multiSelectMode
    navigableItemsRef.current = navigableItems
    visibleSelectedModelIdSetRef.current = visibleSelectedModelIdSet
    hasActiveTagFilterRef.current = selectedTags.length > 0
    depsRef.current = {
      deferredSearchText,
      focusScrollFrameRef,
      getModelPresentation,
      hasActiveTagFilterRef,
      ignoreNextMultiSelectCloseRef,
      ignoreNextMultiSelectCloseTimerRef,
      isDraggingPinned,
      isFilterExpanded,
      isModelDisabled,
      isPinActionDisabled,
      isProgrammaticScrollRef,
      isScrollingRef,
      keyboardTargetRef,
      lastPointerRef,
      listItems,
      mountStrategy,
      multiple,
      multiSelectModeProp,
      multiSelectModeRef,
      navigableItems,
      needsFocusScrollRef,
      onMultiSelectModeChange,
      onOpenChange,
      onSettingsNavigate,
      open,
      openProp,
      pendingCloseActionRef,
      pinnedIndexes,
      pinScrollAnchorRef,
      programmaticScrollTimerRef,
      props,
      rawSelectedModelIds,
      reorderPinnedModel,
      resetSuppressionTimer,
      resolvedSelectedModelIds,
      scrollIdleTimerRef,
      searchText,
      selectableModelsById,
      setActiveDraggedPinnedId,
      setFilterExpandedOverride,
      setFocusedItemKeyRaw: _setFocusedItemKey,
      setInternalMultiSelectMode,
      setInternalOpen,
      setKeyboardTarget,
      setRecoveryProviderId,
      setShellKey,
      shouldSyncPointerOnScrollIdleRef,
      showPinnedModels,
      suppressSelectAfterDragRef,
      t,
      togglePin,
      virtualList,
      visiblePinnedIds
    }
  }, [
    depsRef,
    deferredSearchText,
    getModelPresentation,
    isDraggingPinned,
    isFilterExpanded,
    isModelDisabled,
    isPinActionDisabled,
    listItems,
    mountStrategy,
    multiple,
    multiSelectMode,
    multiSelectModeProp,
    navigableItems,
    onMultiSelectModeChange,
    onOpenChange,
    onSettingsNavigate,
    open,
    openProp,
    pinnedIndexes,
    presentation,
    props,
    rawSelectedModelIds,
    reorderPinnedModel,
    resolvedSelectedModelIds,
    searchText,
    selectableModelsById,
    selectedTags.length,
    showPinnedModels,
    t,
    togglePin,
    virtualList,
    visiblePinnedIds,
    visibleSelectedModelIdSet
  ])
  const [actions] = useState(() => createModelSelectorActions(depsRef))
  const {
    clearProgrammaticScroll,
    disposeTimers,
    focusItem,
    focusItemBeforePaint,
    handleClose,
    handleDragEnd,
    handleDragMove,
    handleDragStart,
    handleKeyboardSelectItem,
    handleListScroll,
    handleMultiSelectModeChange,
    handleNavigateToCustomModelSettings,
    handleNavigateToProviderSettings,
    handleNavigateToWebSearchSettings,
    handleSearchKeyDown,
    handleSelectItem,
    handleSelectNone,
    handleShortcut,
    handleToggleFilterExpanded,
    handleTogglePin,
    markProgrammaticScroll,
    resetKeyboardDrag,
    resetScroll,
    runPendingCloseAction,
    setFocusedItemKey,
    setOpen
  } = actions

  useEffect(() => {
    return () => {
      disposeTimers()
    }
  }, [disposeTimers])

  useModelListKeyboardNav({
    open: open && !isDraggingPinned,
    focusedItemKey,
    items: navigableItems,
    onClose: handleClose,
    onFocusItem: focusItem,
    onSelectItem: handleKeyboardSelectItem,
    pageSize
  })

  useEffect(() => {
    if (!isDev) {
      return
    }

    const warning = getMalformedSelectionWarning({ multiple, selectionType, value: selectedValue })
    if (!warning) {
      return
    }

    const warningKey = `${warning.message}:${JSON.stringify(warning.context)}`
    if (malformedSelectionWarningKeyRef.current === warningKey) {
      return
    }

    malformedSelectionWarningKeyRef.current = warningKey
    logger.warn(warning.message, warning.context)
  }, [multiple, selectionType, selectedValue])

  useEffect(() => {
    if (!open) {
      return undefined
    }
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [open])

  useEffect(() => {
    if (open && mountStrategy === 'lazy-keep') {
      setHasActivatedLazyData(true)
    }
  }, [mountStrategy, open])

  useEffect(() => {
    const wasDataEnabled = wasDataEnabledRef.current
    wasDataEnabledRef.current = dataEnabled

    // Enabling a deferred query already triggers SWR's initial fetch. Only
    // refresh when lazy-kept data stayed active between two openings.
    if (!open || !wasDataEnabled) {
      return
    }

    void refetchModels()
    void refetchProviders()

    if (showPinnedModels) {
      void refetchPinnedModels()
    }
  }, [dataEnabled, open, refetchModels, refetchPinnedModels, refetchProviders, showPinnedModels])

  useEffect(() => {
    if (!open) {
      resetScroll()
      resetKeyboardDrag()
      setActiveDraggedPinnedId(null)
      suppressSelectAfterDragRef.current = false
      window.clearTimeout(resetSuppressionTimer.current)
      needsFocusScrollRef.current = true
      pinScrollAnchorRef.current = null
      setSearchText('')
      setFocusedItemKey('')
      setFilterExpandedOverride(null)
      resetTags()
    }
  }, [open, resetKeyboardDrag, resetScroll, resetTags, setFocusedItemKey])

  useEffect(() => {
    if (open) {
      return undefined
    }

    const frameId = window.requestAnimationFrame(runPendingCloseAction)
    return () => window.cancelAnimationFrame(frameId)
  }, [open, runPendingCloseAction])

  useLayoutEffect(() => {
    const prev = prevScrollTriggerRef.current
    if (
      !prev ||
      prev.open !== open ||
      prev.deferredSearchText !== deferredSearchText ||
      prev.selectedTagsKey !== selectedTagsKey ||
      prev.virtualList !== virtualList
    ) {
      prevScrollTriggerRef.current = { open, deferredSearchText, selectedTagsKey, virtualList }
      needsFocusScrollRef.current = true
      pinScrollAnchorRef.current = null
    }

    const currentNavigableItems = navigableItemsRef.current
    if (!open || isLoading || currentNavigableItems.length === 0 || !virtualList) {
      return
    }

    if (!needsFocusScrollRef.current) {
      return
    }

    needsFocusScrollRef.current = false

    const targetKey =
      deferredSearchText || selectedTagsKey.length > 0
        ? currentNavigableItems[0]?.key
        : (currentNavigableItems.find(
            (item) => item.type === 'model' && visibleSelectedModelIdSetRef.current.has(item.modelId)
          )?.key ?? currentNavigableItems[0]?.key)

    if (targetKey) {
      // Position the virtual list before paint so opening does not briefly show
      // the first rows before jumping to the selected model on the next frame.
      focusItemBeforePaint(targetKey, 'start')
    }
  }, [deferredSearchText, focusItemBeforePaint, isLoading, navigableKeys, open, selectedTagsKey, virtualList])

  useLayoutEffect(() => {
    const anchor = pinScrollAnchorRef.current
    if (!open || !anchor || !virtualList) return

    const pinnedSectionHeightAfter = getLeadingPinnedSectionHeight(listItems)
    const heightDelta = pinnedSectionHeightAfter - anchor.pinnedSectionHeightBefore
    if (heightDelta === 0) return

    const scrollEl = virtualList.scrollElement?.()
    if (!scrollEl) {
      pinScrollAnchorRef.current = null
      return
    }

    const anchorIndexAfter = listItems.findIndex((entry) => entry.key === anchor.anchorKey)
    const nextVirtualRow =
      anchorIndexAfter >= 0
        ? virtualList.getVirtualItems?.().find((entry) => entry.index === anchorIndexAfter)
        : undefined
    const targetScrollTop =
      anchor.anchorViewportOffset !== null && nextVirtualRow
        ? Math.max(0, nextVirtualRow.start - anchor.anchorViewportOffset)
        : Math.max(0, anchor.scrollTopBefore + heightDelta)

    markProgrammaticScroll()
    scrollEl.scrollTo({ top: targetScrollTop, behavior: 'auto' })
    setFocusedItemKey(anchor.anchorKey)
    pinScrollAnchorRef.current = null
  }, [listItems, markProgrammaticScroll, open, setFocusedItemKey, virtualList])

  const rowRenderer = useCallback(
    (item: FlatListItem, index: number, detailPortalContainer?: SelectorLayout['portalContainer']) => {
      if (item.type === 'group') {
        const groupTitle =
          item.groupKind === 'pinned' ? t('models.pinned') : item.provider ? getProviderDisplayName(item.provider) : ''
        // Ends where the row tags end: rows keep a pin slot plus gap (20px) inside 6px of padding.
        const groupActionInset = showPinActions && 'mr-2.5'

        return (
          <div className="group flex h-7 items-center gap-1 bg-popover px-4 text-[11px] text-muted-foreground">
            <span className="flex h-4 items-center truncate leading-4">{groupTitle}</span>
            {item.titleAction}
            {item.provider && item.canNavigateToSettings && (
              <Tooltip content={t('navigate.provider_settings')} delay={500}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('navigate.provider_settings')}
                  className="size-4 shrink-0 translate-y-[2px] p-0 text-muted-foreground opacity-0 transition group-hover:opacity-60 hover:opacity-100! focus-visible:opacity-100"
                  onClick={(event) => {
                    event.stopPropagation()
                    handleNavigateToProviderSettings(item.provider!.id)
                  }}>
                  <Settings2 className="block size-3" />
                </Button>
              </Tooltip>
            )}
            {item.trailing ? <div className={cn('ml-auto', groupActionInset)}>{item.trailing}</div> : null}
          </div>
        )
      }

      const handleMouseEnter: MouseEventHandler<HTMLDivElement> = ({ clientX, clientY }) => {
        if (isDraggingPinned) return
        if (clientX || clientY) lastPointerRef.current = { x: clientX, y: clientY }
        // 滚动期间延迟同步焦点，避免与 virtualizer flushSync 竞争。
        if (!isScrollingRef.current) setFocusedItemKey(item.key)
      }

      if (item.type === 'action') {
        const row = (
          <ModelSelectorRow
            selected={false}
            focused={focusedItemKey === item.key}
            leading={item.leading}
            trailing={item.trailing}
            actions={showPinActions ? <span aria-hidden="true" className="size-4 shrink-0" /> : undefined}
            onMouseEnter={handleMouseEnter}
            onSelect={() => handleSelectItem(item)}
            rootProps={{ className: 'pr-0.5', 'data-model-selector-item-key': item.key }}
            optionProps={{ id: getModelSelectorOptionDomId(listboxId, item.key) }}>
            <OverflowTitle title={item.label}>
              <span className="max-w-full min-w-0 shrink-0 truncate">{item.label}</span>
            </OverflowTitle>
          </ModelSelectorRow>
        )
        return (
          <div className="px-1 py-0.5">
            {item.detail ? (
              <ModelSelectorHoverCard
                disabled={isDraggingPinned}
                content={item.detail}
                portalContainer={detailPortalContainer}>
                {row}
              </ModelSelectorHoverCard>
            ) : (
              row
            )}
          </div>
        )
      }
      const presentation = getModelPresentation(item.model, item.provider)
      const isSelected = visibleSelectedModelIdSet.has(item.modelId)
      const isAriaSelected =
        isSelected && ((multiple && multiSelectMode) || item.groupKind === 'pinned' || !pinnedIndexes.has(item.modelId))
      const row = (
        <ModelRow
          isDraggingPinned={isDraggingPinned}
          item={item}
          disabled={isModelSelectionDisabled(item.model, item.provider, getModelPresentation, isModelDisabled)}
          badge={presentation.badge}
          endBadge={presentation.endBadge}
          onNavigateToWebSearchSettings={handleNavigateToWebSearchSettings}
          description={presentation.description}
          tags={presentation.tags}
          optionId={getModelSelectorOptionDomId(listboxId, item.key)}
          isFocused={focusedItemKey === item.key}
          isPinActionDisabled={isPinActionDisabled}
          isSelected={isSelected}
          ariaSelected={isAriaSelected}
          onMouseEnter={handleMouseEnter}
          onPin={handleTogglePin}
          onSelect={handleSelectItem}
          showCheckbox={multiple && multiSelectMode}
          showPinActions={showPinActions}
          detailPortalContainer={detailPortalContainer}
          t={t}
        />
      )
      return canReorderPinned && item.groupKind === 'pinned' ? (
        <SortablePinnedModelRow
          item={item}
          index={index - 1}
          keyboardSide={index === targetIndex ? keyboardInsertionSide(draggedIndex, targetIndex) : undefined}
          disabled={isPinActionDisabled}>
          {row}
        </SortablePinnedModelRow>
      ) : (
        <div className="px-1 py-0.5">{row}</div>
      )
    },
    [
      canReorderPinned,
      draggedIndex,
      targetIndex,
      isDraggingPinned,
      focusedItemKey,
      handleNavigateToProviderSettings,
      handleNavigateToWebSearchSettings,
      handleSelectItem,
      handleTogglePin,
      getModelPresentation,
      isModelDisabled,
      isPinActionDisabled,
      listboxId,
      multiple,
      multiSelectMode,
      pinnedIndexes,
      setFocusedItemKey,
      showPinActions,
      t,
      visibleSelectedModelIdSet
    ]
  )

  const initialListHeight = Math.min(listHeight, MODEL_SELECTOR_CONTENT_HEIGHT)

  const surfaceBody = (
    <>
      <Selector.Search
        inputRef={inputRef}
        value={searchText}
        onChange={setSearchText}
        placeholder={t('models.search.placeholder')}
        clearLabel={t('common.clear')}
        ariaControls={navigableItems.length > 0 ? listboxId : undefined}
        activeDescendant={
          open && navigableItems.some((item) => item.key === focusedItemKey)
            ? getModelSelectorOptionDomId(listboxId, focusedItemKey)
            : undefined
        }
        dataTestId="model-selector-search"
        onKeyDown={handleSearchKeyDown}>
        {showTagFilter && availableTags.length > 0 ? (
          <ModelSelectorFilterToggleButton
            expanded={isFilterExpanded}
            activeCount={selectedTags.length}
            onToggle={handleToggleFilterExpanded}
          />
        ) : null}
        {multiple ? (
          <Tooltip content={t('models.multi_select.tooltip')} delay={1500}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              aria-pressed={multiSelectMode}
              aria-label={t('models.multi_select.label')}
              data-testid="model-selector-multi-select-switch"
              className={cn(
                'h-6 min-h-6 shrink-0 rounded-md px-2 text-xs',
                multiSelectMode
                  ? 'bg-accent text-accent-foreground hover:bg-accent'
                  : 'bg-secondary/60 hover:bg-secondary'
              )}
              onClick={() => handleMultiSelectModeChange(!multiSelectMode)}>
              {t('models.multi_select.label')}
            </Button>
          </Tooltip>
        ) : null}
        {allowPresentationSwitch ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto min-h-6 max-w-36 shrink-0 rounded-md px-1.5 py-0.5 text-xs leading-tight whitespace-normal text-muted-foreground hover:bg-accent/60 hover:text-foreground"
            onClick={() => {
              setFilterExpandedOverride(null)
              setPresentation(isDialog ? 'popover' : 'dialog')
            }}>
            {t(isDialog ? 'models.action.switch_to_dropdown' : 'models.action.switch_to_dialog')}
          </Button>
        ) : null}
      </Selector.Search>

      {showTagFilter && availableTags.length > 0 && isFilterExpanded ? (
        <Selector.Filter>
          <ModelSelectorFilterTags tags={availableTags} tagSelection={tagSelection} onToggleTag={toggleTag} />
        </Selector.Filter>
      ) : null}

      <Selector.Body>
        <ModelSelectorListBody
          initialListHeight={initialListHeight}
          listItems={listItems}
          listboxId={listboxId}
          open={open}
          multiple={multiple}
          multiSelectMode={multiSelectMode}
          canReorderPinned={canReorderPinned}
          keyboardTarget={keyboardTarget}
          draggedItem={draggedItem}
          searchText={searchText}
          emptyContent={composition?.emptyContent}
          noMatchesLabel={t('models.no_matches')}
          setVirtualList={setVirtualList}
          getListItemKey={getListItemKey}
          isStickyListItem={isStickyListItem}
          keepMountedIndexes={keepMountedIndexes}
          handleListScroll={handleListScroll}
          handleDragStart={handleDragStart}
          handleDragMove={handleDragMove}
          handleDragEnd={handleDragEnd}
          clearProgrammaticScroll={clearProgrammaticScroll}
          lastPointerRef={lastPointerRef}
          rowRenderer={rowRenderer}
        />
      </Selector.Body>

      <Selector.Footer className="p-1">
        <Selector.Action icon={<Settings2 className="size-3.5" />} onClick={handleNavigateToCustomModelSettings}>
          {t('models.action.configure_custom')}
        </Selector.Action>
        {noneOptionLabel ? (
          <Selector.SelectableAction
            icon={<CircleSlash className="size-3.5" />}
            selected={rawSelectedModelIds.length === 0}
            onClick={handleSelectNone}>
            {noneOptionLabel}
          </Selector.SelectableAction>
        ) : null}
      </Selector.Footer>
    </>
  )

  return (
    <>
      {shortcut ? <ShortcutBinding shortcut={shortcut} onTrigger={handleShortcut} /> : null}
      {isDialog ? (
        <Selector.DialogRoot key={shellKey} open={open} onOpenChange={setOpen}>
          <Selector.Trigger>{trigger}</Selector.Trigger>
          <Selector.DialogContent
            label={t('button.select_model')}
            width={MODEL_SELECTOR_DIALOG_WIDTH}
            contentHeight={MODEL_SELECTOR_DIALOG_HEIGHT}
            className={contentClassName}
            onEscapeKeyDown={(event) => {
              if (isDraggingPinned) event.preventDefault()
            }}
            onCloseAutoFocus={(event) => {
              if (presentationRef.current !== 'dialog') event.preventDefault()
            }}
            data-testid="model-selector-content">
            {surfaceBody}
          </Selector.DialogContent>
        </Selector.DialogRoot>
      ) : (
        <Selector.Root key={shellKey} open={open} onOpenChange={setOpen}>
          <Selector.Trigger>{trigger}</Selector.Trigger>
          <Selector.Content
            width={MODEL_SELECTOR_WIDTH}
            side={side}
            align={align}
            sideOffset={sideOffset}
            portalContainer={portalContainer}
            className={contentClassName}
            mountStrategy={mountStrategy}
            contentHeight={MODEL_SELECTOR_CONTENT_HEIGHT}
            onEscapeKeyDown={(event) => {
              if (isDraggingPinned) event.preventDefault()
            }}
            onCloseAutoFocus={(event) => {
              if (presentationRef.current !== 'popover') event.preventDefault()
            }}
            data-testid="model-selector-content">
            {surfaceBody}
          </Selector.Content>
        </Selector.Root>
      )}
    </>
  )
}

function ModelSelectorListBody({
  initialListHeight,
  listItems,
  listboxId,
  open,
  multiple,
  multiSelectMode,
  canReorderPinned,
  keyboardTarget,
  draggedItem,
  searchText,
  emptyContent,
  noMatchesLabel,
  setVirtualList,
  getListItemKey,
  isStickyListItem,
  keepMountedIndexes,
  handleListScroll,
  handleDragStart,
  handleDragMove,
  handleDragEnd,
  clearProgrammaticScroll,
  lastPointerRef,
  rowRenderer
}: {
  initialListHeight: number
  listItems: FlatListItem[]
  listboxId: string
  open: boolean
  multiple: boolean
  multiSelectMode: boolean
  canReorderPinned: boolean
  keyboardTarget: UniqueModelId | null
  draggedItem: FlatListItem | undefined
  searchText: string
  emptyContent?: ReactNode
  noMatchesLabel: string
  setVirtualList: (instance: DynamicVirtualListRef | null) => void
  getListItemKey: (index: number) => string
  isStickyListItem: (index: number) => boolean
  keepMountedIndexes: number[]
  handleListScroll: () => void
  handleDragStart: (event: DragStartEvent) => void
  handleDragMove: (event: DragMoveEvent) => void
  handleDragEnd: (event: DragEndEvent) => void
  clearProgrammaticScroll: () => void
  lastPointerRef: React.RefObject<{ x: number; y: number } | null>
  rowRenderer: (
    item: FlatListItem,
    index: number,
    detailPortalContainer?: SelectorLayout['portalContainer']
  ) => ReactNode
}) {
  const { availableListHeight, portalContainer: detailPortalContainer } = useSelectorLayout()
  const visibleListHeight = availableListHeight === undefined ? initialListHeight : availableListHeight
  const virtualListHeight = Math.max(0, visibleListHeight - MODEL_SELECTOR_LIST_VERTICAL_PADDING)

  return listItems.length > 0 ? (
    <div
      id={listboxId}
      className="py-1"
      role="listbox"
      onPointerMove={({ clientX, clientY }) => {
        lastPointerRef.current = { x: clientX, y: clientY }
      }}
      onPointerLeave={() => {
        lastPointerRef.current = null
      }}
      onPointerDown={clearProgrammaticScroll}
      onWheel={({ clientX, clientY }) => {
        clearProgrammaticScroll()
        if (clientX || clientY) lastPointerRef.current = { x: clientX, y: clientY }
      }}
      aria-multiselectable={multiple && multiSelectMode}
      style={{ height: visibleListHeight }}>
      <DragDropRoot
        onCollision={(event, manager) => {
          // Scrolling can move another row under the keyboard drag's initial coordinates.
          if (manager.dragOperation.activatorEvent instanceof KeyboardEvent) event.preventDefault()
        }}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        onDragEnd={handleDragEnd}>
        <DynamicVirtualList
          ref={setVirtualList}
          enabled={open}
          list={listItems}
          size={virtualListHeight}
          estimateSize={estimateModelSelectorItemSize}
          getItemKey={getListItemKey}
          isSticky={isStickyListItem}
          keepMountedIndexes={keepMountedIndexes}
          scrollPaddingStart={GROUP_HEADER_HEIGHT}
          onScroll={handleListScroll}
          autoHideScrollbar
          overscan={6}>
          {(item, index) => rowRenderer(item, index, detailPortalContainer)}
        </DynamicVirtualList>
        <PinnedDragController active={open && canReorderPinned} target={keyboardTarget} />
        {createPortal(
          <DragOverlay dropAnimation={null}>
            {draggedItem?.type === 'model' ? (
              <div
                aria-hidden="true"
                className="pointer-events-none flex h-8 items-center gap-2 rounded-[10px] bg-popover px-2 text-xs text-popover-foreground shadow-md">
                <GripVertical className="size-3 shrink-0" />
                <span className="truncate">{draggedItem.model.name}</span>
              </div>
            ) : null}
          </DragOverlay>,
          detailPortalContainer ?? document.body
        )}
      </DragDropRoot>
    </div>
  ) : (
    <div
      className="flex flex-col items-center justify-center gap-2 px-3 py-4 text-xs text-muted-foreground"
      style={{ height: visibleListHeight }}
      data-testid="model-selector-empty">
      {noMatchesLabel}
      {searchText.length === 0 ? emptyContent : null}
    </div>
  )
}

/**
 * Renders nothing — its only job is to register a shortcut for the parent
 * ModelSelector. Extracted as a sub-component so the hook is only called when
 * `shortcut` is set (extracting it via a conditional return inside ModelSelector
 * itself would violate the rules-of-hooks).
 */
function ShortcutBinding({
  shortcut,
  onTrigger
}: {
  shortcut: NonNullable<ModelSelectorProps['shortcut']>
  onTrigger: (args?: unknown) => void
}) {
  useCommandHandler(shortcut, onTrigger)
  return null
}

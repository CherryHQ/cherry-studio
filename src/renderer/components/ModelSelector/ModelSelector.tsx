import { first } from 'es-toolkit/compat'
import { CircleSlash, Maximize2, Minimize2, Pin, Settings2 } from 'lucide-react'
import {
  type KeyboardEvent,
  type ReactNode,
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
import { useTranslation } from 'react-i18next'

import { Avatar, AvatarFallback, Button, Checkbox, Tooltip } from '@cherrystudio/ui'
import { resolveProviderIconRef, useIcon } from '@cherrystudio/ui/icons'
import { cn } from '@cherrystudio/ui/lib/utils'
import { usePersistCache } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { ModelTag } from '@renderer/components/tags/Model'
import { DynamicVirtualList, type DynamicVirtualListRef } from '@renderer/components/VirtualList'
import { useCommandHandler } from '@renderer/hooks/command'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { getModelLogoRef } from '@renderer/utils/model'
import { isDev } from '@renderer/utils/platform'
import { isUniqueModelId, type Model, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { SettingsPath } from '@shared/data/types/settingsPath'

import { ProviderAvatarPrimitive } from '../ProviderAvatar'
import type { SelectorShellBottomAction, SelectorShellLayout } from '../SelectorShell'
import { SelectorShell } from '../SelectorShell'
import type { ModelSelectorTag } from './filters'
import { ModelSelectorDetailCard, ModelSelectorHoverCard } from './ModelSelectorDetailCard'
import { ModelSelectorRow, ModelSelectorRowActionButton } from './ModelSelectorRow'
import { computeCollapsedSelection, computeToggledSelection } from './selection'
import type {
  FlatListItem,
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

const PROVIDER_QUICK_JUMP_STRIP_HEIGHT = 32
const ITEM_HEIGHT = 36
export const GROUP_HEADER_HEIGHT = 28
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

const estimateModelSelectorItemSize = () => ITEM_HEIGHT
type ModelSelectorScrollAlign = NonNullable<Parameters<DynamicVirtualListRef['scrollToIndex']>[1]>['align']

function resolveProviderLabel(provider: Provider, fallback: string) {
  const displayName = getProviderDisplayName(provider)
  return typeof displayName === 'string' && displayName.trim() ? displayName : provider.id.trim() || fallback
}

function ProviderQuickJumpAvatar({ provider, name }: { provider: Provider; name: string }) {
  const systemIconRef = resolveProviderIconRef(provider.id)
  const systemIcon = useIcon(systemIconRef)
  const customLogo = systemIconRef ? undefined : (provider.logo ?? provider.logoSrc)
  return (
    <ProviderAvatarPrimitive
      providerId={provider.id}
      providerName={name}
      logo={systemIconRef ? systemIcon : customLogo || undefined}
      size={22}
      displayContext="toolbar"
    />
  )
}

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

/** Rows clip long model names, so a tooltip is only worth showing when the text actually overflows. */
function useTextOverflow<T extends HTMLElement>() {
  const [element, setElement] = useState<T | null>(null)
  const [overflowing, setOverflowing] = useState(false)

  useLayoutEffect(() => {
    if (!element) return undefined

    const update = () => setOverflowing(element.scrollWidth > element.clientWidth + 1)
    update()

    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(update)
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])

  return [setElement, overflowing] as const
}

function ModelRow({
  item,
  disabled,
  badge,
  description,
  tags,
  optionId,
  isFocused,
  onPin,
  onSelect,
  showCheckbox,
  showPinActions,
  isPinActionDisabled,
  isSelected,
  detailPortalContainer,
  t
}: {
  item: ModelSelectorModelItem
  disabled: boolean
  badge?: ReactNode
  description?: ReactNode
  tags: readonly ModelSelectorTag[]
  optionId: string
  isFocused: boolean
  onPin: (modelId: UniqueModelId) => void
  onSelect: (item: ModelSelectorModelItem) => void
  showCheckbox: boolean
  showPinActions: boolean
  isPinActionDisabled: boolean
  isSelected: boolean
  detailPortalContainer?: SelectorShellLayout['portalContainer']
  t: (key: string) => string
}) {
  const icon = useIcon(getModelLogoRef(item.model, item.provider.id))
  const [nameRef, isNameOverflowing] = useTextOverflow<HTMLSpanElement>()
  const providerName = getProviderDisplayName(item.provider)
  // Cross-provider duplicates can share both name and identifier (the same
  // apiModelId served by two vendors), so the provider is always part of the
  // disambiguation label once showIdentifier is set.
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

  const trailing =
    badge || tags.length > 0 ? (
      <div className="ml-2 flex h-[18px] max-w-[65%] shrink-0 items-center justify-end gap-1 overflow-hidden">
        {badge}
        {tags.map((tag) => (
          <ModelTag
            key={`${item.key}-${tag}`}
            tag={tag}
            size={ROW_TAG_SIZE}
            showLabel={false}
            showTooltip
            className="h-full items-center"
          />
        ))}
      </div>
    ) : null

  const pinAction = !showPinActions ? null : (
    <ModelSelectorRowActionButton
      disabled={isPinActionDisabled}
      aria-label={t(item.isPinned ? 'models.action.unpin' : 'models.action.pin')}
      className="size-4 rounded-sm hover:bg-transparent"
      pinned={item.isPinned}
      selected={isSelected}
      onClick={() => onPin(item.modelId)}>
      <Pin className="size-3" />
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
      item={item}
      provider={item.provider}
      portalContainer={detailPortalContainer}
      description={description}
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
        onSelect={() => onSelect(item)}
        rootProps={{ className: 'pr-0.5' }}
        optionProps={{
          id: optionId,
          'aria-describedby': descriptionId,
          'data-testid': `model-selector-item-${item.modelId}`
        }}>
        <Tooltip content={item.model.name} delay={300} isDisabled={!isNameOverflowing} asChild>
          <span ref={nameRef} className="min-w-0 max-w-full shrink-0 truncate">
            {item.model.name}
          </span>
        </Tooltip>
        {disambiguationLabel && (
          <span className="min-w-0 flex-[1_999_0%] truncate text-muted-foreground text-xs" title={disambiguationLabel}>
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

  useLayoutEffect(() => {
    updateFadeState()
  })

  useLayoutEffect(() => {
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
      className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
  const isDialog = presentation === 'dialog'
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
  const [highlightedGroupKey, setHighlightedGroupKey] = useState<string | null>(null)
  const jumpFrameRef = useRef<number | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [focusedItemKey, _setFocusedItemKey] = useState('')
  const [hasActivatedLazyData, setHasActivatedLazyData] = useState(openProp === true && mountStrategy === 'lazy-keep')
  // 用 startTransition 包裹：滚动时虚拟列表内部可能已进入 layout lifecycle（flushSync），
  // 此时 onMouseEnter 同步 setState 会与之冲突，转为 transition 避免竞争。
  const setFocusedItemKey = useCallback((key: string) => {
    startTransition(() => _setFocusedItemKey(key))
  }, [])
  const inputRef = useRef<HTMLInputElement>(null)
  const [virtualList, setVirtualList] = useState<DynamicVirtualListRef | null>(null)
  const skipNextFocusScroll = useRef(false)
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

  const handleListScroll = useCallback(() => {
    isScrollingRef.current = true
    if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current)
    scrollIdleTimerRef.current = setTimeout(() => {
      isScrollingRef.current = false
    }, 150)
  }, [])

  useEffect(() => {
    return () => {
      if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current)
      if (ignoreNextMultiSelectCloseTimerRef.current) clearTimeout(ignoreNextMultiSelectCloseTimerRef.current)
      if (focusScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(focusScrollFrameRef.current)
      }
    }
  }, [])

  const open = openProp ?? internalOpen
  const openRef = useRef(open)
  useLayoutEffect(() => {
    openRef.current = open
  }, [open])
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
  multiSelectModeRef.current = multiSelectMode

  const setOpen = useCallback(
    (nextOpen: boolean) => {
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
    },
    [onOpenChange, openProp]
  )

  const [recoveryProviderId, setRecoveryProviderId] = useState<string>()
  const handleShortcut = useCallback(
    (args?: unknown) => {
      setRecoveryProviderId(
        typeof args === 'object' && args !== null && 'providerId' in args && typeof args.providerId === 'string'
          ? args.providerId
          : undefined
      )
      setOpen(true)
    },
    [setOpen]
  )
  useEffect(() => {
    if (!open) setRecoveryProviderId(undefined)
  }, [open])
  const recoveryFilter = useCallback<ModelSelectorFilter>(
    (model) => !recoveryProviderId || model.providerId === recoveryProviderId,
    [recoveryProviderId]
  )

  const setMultiSelectMode = useCallback(
    (nextEnabled: boolean) => {
      if (!multiple) {
        return
      }

      multiSelectModeRef.current = nextEnabled
      if (multiSelectModeProp === undefined) {
        setInternalMultiSelectMode(nextEnabled)
      }
      onMultiSelectModeChange?.(nextEnabled)
    },
    [multiSelectModeProp, multiple, onMultiSelectModeChange]
  )

  const rawSelectedModelIds = useMemo(
    () => normalizeSelectedIdsFromValue({ multiple, selectionType, value: selectedValue }),
    [multiple, selectionType, selectedValue]
  )

  const {
    availableTags,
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
    actionVisibilityFilter: (action) => !recoveryProviderId || action.providerId === recoveryProviderId
  })
  const providerJumpEntries = useMemo(
    () =>
      listItems.flatMap((item) =>
        item.type === 'group' && item.groupKind === 'provider' && item.provider
          ? [{ key: item.key, provider: item.provider }]
          : []
      ),
    [listItems]
  )
  const clearProviderJump = useCallback(() => {
    if (jumpFrameRef.current !== null) window.cancelAnimationFrame(jumpFrameRef.current)
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current)
    jumpFrameRef.current = null
    highlightTimerRef.current = null
  }, [])

  useLayoutEffect(() => {
    if (
      !open ||
      (highlightedGroupKey !== null && !providerJumpEntries.some((item) => item.key === highlightedGroupKey))
    ) {
      clearProviderJump()
      setHighlightedGroupKey(null)
    }
  }, [clearProviderJump, highlightedGroupKey, open, providerJumpEntries])

  useEffect(() => clearProviderJump, [clearProviderJump])

  const isSelectionDisabled = useCallback(
    (model: Model, provider?: Provider) =>
      Boolean(provider && getModelPresentation(model, provider).disabled) ||
      Boolean(isModelDisabled?.(model, provider)),
    [getModelPresentation, isModelDisabled]
  )
  const listItemsForJumpRef = useRef(listItems)
  useLayoutEffect(() => {
    listItemsForJumpRef.current = listItems
  }, [listItems])

  const listItemsRef = useRef(listItems)
  const navigableItemsRef = useRef(navigableItems)
  const visibleSelectedModelIdSetRef = useRef(visibleSelectedModelIdSet)
  listItemsRef.current = listItems
  navigableItemsRef.current = navigableItems
  visibleSelectedModelIdSetRef.current = visibleSelectedModelIdSet
  hasActiveTagFilterRef.current = selectedTags.length > 0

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
  const keepMountedIndexes = useMemo(
    () => (focusedListItemIndex >= 0 ? [focusedListItemIndex] : []),
    [focusedListItemIndex]
  )

  const emitSelection = useCallback(
    (nextSelectedIds: UniqueModelId[]) => {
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
    },
    // Narrow deps to the actual reads — `props` as a whole is a fresh
    // object reference every render, which would cancel memoisation.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional narrow
    [props.multiple, props.selectionType, props.onSelect, selectableModelsById]
  )

  const focusItem = useCallback(
    (key: string, align: ModelSelectorScrollAlign = 'auto') => {
      setFocusedItemKey(key)
      const index = listItemsRef.current.findIndex((item) => item.key === key)
      if (index >= 0) {
        if (focusScrollFrameRef.current !== null) {
          window.cancelAnimationFrame(focusScrollFrameRef.current)
        }
        focusScrollFrameRef.current = window.requestAnimationFrame(() => {
          focusScrollFrameRef.current = null
          virtualList?.scrollToIndex(index, { align })
        })
      }
    },
    [setFocusedItemKey, virtualList]
  )

  const focusItemBeforePaint = useCallback(
    (key: string, align: ModelSelectorScrollAlign = 'auto') => {
      setFocusedItemKey(key)
      const index = listItemsRef.current.findIndex((item) => item.key === key)
      if (index < 0) return

      if (focusScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(focusScrollFrameRef.current)
        focusScrollFrameRef.current = null
      }
      virtualList?.scrollToIndex(index, { align })
    },
    [setFocusedItemKey, virtualList]
  )

  const jumpToProviderGroup = useCallback(
    (groupKey: string): void => {
      if (jumpFrameRef.current !== null) window.cancelAnimationFrame(jumpFrameRef.current)
      jumpFrameRef.current = null
      const isTarget = (item: FlatListItem) =>
        item.key === groupKey && item.type === 'group' && item.groupKind === 'provider' && Boolean(item.provider)
      if (!openRef.current || !listItemsForJumpRef.current.some(isTarget)) return

      if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current)
      setHighlightedGroupKey(groupKey)
      highlightTimerRef.current = setTimeout(() => {
        clearProviderJump()
        setHighlightedGroupKey(null)
      }, 1600)
      jumpFrameRef.current = window.requestAnimationFrame(() => {
        jumpFrameRef.current = null
        const index = listItemsForJumpRef.current.findIndex(isTarget)
        if (openRef.current && index >= 0) virtualList?.scrollToIndex(index, { align: 'start' })
      })
    },
    [clearProviderJump, virtualList]
  )

  const handleSelectItem = useCallback(
    (item: ModelSelectorNavigableItem) => {
      if (item.type === 'action') {
        setOpen(false)
        item.onAction()
        return
      }
      if (isSelectionDisabled(item.model, item.provider)) return
      const { onAction } = getModelPresentation(item.model, item.provider)
      if (onAction) {
        setOpen(false)
        onAction()
        return
      }
      skipNextFocusScroll.current = true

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
    },
    [emitSelection, getModelPresentation, isSelectionDisabled, multiple, rawSelectedModelIds, setOpen]
  )

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [setOpen])

  const pendingCloseActionRef = useRef<(() => void) | null>(null)
  const runPendingCloseAction = useCallback(() => {
    const action = pendingCloseActionRef.current
    if (!action) return

    pendingCloseActionRef.current = null
    action()
  }, [])
  const closeBeforeAction = useCallback(
    (action: () => void) => {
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
    },
    [mountStrategy, open, runPendingCloseAction, setOpen]
  )

  const closeBeforeSettingsNavigation = useCallback(
    (path: SettingsPath) => {
      closeBeforeAction(() => {
        const navigate = () => openSettingsTab(path)
        if (onSettingsNavigate) {
          onSettingsNavigate(navigate)
          return
        }

        navigate()
      })
    },
    [closeBeforeAction, onSettingsNavigate]
  )

  const handleNavigateToProviderSettings = useCallback(
    (providerId: string) => {
      closeBeforeSettingsNavigation(`/settings/provider?id=${encodeURIComponent(providerId)}`)
    },
    [closeBeforeSettingsNavigation]
  )

  const handleNavigateToCustomModelSettings = useCallback(() => {
    closeBeforeSettingsNavigation('/settings/provider')
  }, [closeBeforeSettingsNavigation])

  const handleSelectNone = useCallback(() => {
    emitSelection([])
    setOpen(false)
  }, [emitSelection, setOpen])

  const handleTogglePin = useCallback(
    (modelId: UniqueModelId) => {
      if (isPinActionDisabled) {
        return
      }

      skipNextFocusScroll.current = true
      togglePin(modelId).catch((error) => {
        logger.error('Failed to toggle model pin', error as Error, { modelId })
        toast.error(t('common.error'))
      })
    },
    [isPinActionDisabled, t, togglePin]
  )

  const handleMultiSelectModeChange = useCallback(
    (nextEnabled: boolean) => {
      if (!multiple) {
        return
      }

      skipNextFocusScroll.current = true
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
    },
    [emitSelection, multiple, rawSelectedModelIds, resolvedSelectedModelIds, setMultiSelectMode]
  )

  useModelListKeyboardNav({
    open,
    focusedItemKey,
    items: navigableItems,
    onClose: handleClose,
    onFocusItem: focusItem,
    onSelectItem: handleSelectItem,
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
      skipNextFocusScroll.current = false
      setSearchText('')
      setFocusedItemKey('')
      resetTags()
    }
  }, [open, resetTags, setFocusedItemKey])

  useEffect(() => {
    if (open) {
      return undefined
    }

    const frameId = window.requestAnimationFrame(runPendingCloseAction)
    return () => window.cancelAnimationFrame(frameId)
  }, [open, runPendingCloseAction])

  useLayoutEffect(() => {
    const currentNavigableItems = navigableItemsRef.current
    if (!open || isLoading || currentNavigableItems.length === 0) {
      return
    }

    if (skipNextFocusScroll.current) {
      skipNextFocusScroll.current = false
      return
    }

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
  }, [deferredSearchText, focusItemBeforePaint, isLoading, navigableKeys, open, selectedTagsKey])

  const rowRenderer = useCallback(
    (item: FlatListItem, detailPortalContainer?: SelectorShellLayout['portalContainer']) => {
      if (item.type === 'group') {
        const groupTitle =
          item.groupKind === 'pinned'
            ? t('models.pinned')
            : item.provider
              ? resolveProviderLabel(item.provider, t('models.detail.provider'))
              : ''
        // Ends where the row tags end: rows keep a pin slot plus gap (20px) inside 6px of padding.
        const groupActionInset = showPinActions && 'mr-2.5'

        return (
          <div
            data-provider-jump-highlighted={
              item.groupKind === 'provider' && highlightedGroupKey === item.key ? 'true' : undefined
            }
            className={cn(
              'group flex h-7 items-center gap-1 px-4 text-[11px] text-muted-foreground',
              item.groupKind === 'provider' && highlightedGroupKey === item.key ? 'bg-accent' : 'bg-popover'
            )}>
            <span className="flex h-4 items-center truncate leading-4">{groupTitle}</span>
            {item.titleAction}
            {item.provider && item.canNavigateToSettings && (
              <Tooltip content={t('navigate.provider_settings')} delay={500}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t('navigate.provider_settings')}
                  className="size-4 shrink-0 translate-y-[2px] p-0 text-muted-foreground opacity-0 transition hover:opacity-100! group-hover:opacity-60"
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

      if (item.type === 'action') {
        const row = (
          <ModelSelectorRow
            selected={false}
            focused={focusedItemKey === item.key}
            leading={item.leading}
            trailing={item.trailing}
            actions={showPinActions ? <span aria-hidden="true" className="size-4 shrink-0" /> : undefined}
            onSelect={() => handleSelectItem(item)}
            rootProps={{ className: 'pr-0.5' }}
            optionProps={{ id: getModelSelectorOptionDomId(listboxId, item.key) }}>
            <span className="min-w-0 max-w-full shrink-0 truncate" title={item.label}>
              {item.label}
            </span>
          </ModelSelectorRow>
        )
        return (
          <div
            className="px-1 py-0.5"
            onMouseEnter={() => {
              if (!isScrollingRef.current) setFocusedItemKey(item.key)
            }}>
            {item.detail ? (
              <ModelSelectorHoverCard content={item.detail} portalContainer={detailPortalContainer}>
                {row}
              </ModelSelectorHoverCard>
            ) : (
              row
            )}
          </div>
        )
      }
      const presentation = getModelPresentation(item.model, item.provider)
      return (
        // 静态时 onMouseEnter 同步 focusedItemKey（让 Enter 命中鼠标所在行）。
        // 滚动中通过 isScrollingRef 跳过 setState，避免与 virtualizer flushSync 竞争。
        <div
          className="px-1 py-0.5"
          onMouseEnter={() => {
            if (isScrollingRef.current) return
            setFocusedItemKey(item.key)
          }}>
          <ModelRow
            item={item}
            disabled={isSelectionDisabled(item.model, item.provider)}
            badge={presentation.badge}
            description={presentation.description}
            tags={presentation.tags}
            optionId={getModelSelectorOptionDomId(listboxId, item.key)}
            isFocused={focusedItemKey === item.key}
            isPinActionDisabled={isPinActionDisabled}
            isSelected={visibleSelectedModelIdSet.has(item.modelId)}
            onPin={handleTogglePin}
            onSelect={handleSelectItem}
            showCheckbox={multiple && multiSelectMode}
            showPinActions={showPinActions}
            detailPortalContainer={detailPortalContainer}
            t={t}
          />
        </div>
      )
    },
    [
      focusedItemKey,
      highlightedGroupKey,
      handleNavigateToProviderSettings,
      handleSelectItem,
      handleTogglePin,
      getModelPresentation,
      isPinActionDisabled,
      isSelectionDisabled,
      listboxId,
      multiple,
      multiSelectMode,
      setFocusedItemKey,
      showPinActions,
      t,
      visibleSelectedModelIdSet
    ]
  )

  const handleSearchKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (MODEL_SELECTOR_NAVIGATION_KEYS.has(event.key)) {
      event.preventDefault()
    }
  }, [])

  const searchConfig = useMemo(
    () => ({
      inputRef,
      value: searchText,
      onChange: setSearchText,
      placeholder: t('models.search.placeholder'),
      ariaControls: navigableItems.length > 0 ? listboxId : undefined,
      activeDescendant:
        open && navigableItems.some((item) => item.key === focusedItemKey)
          ? getModelSelectorOptionDomId(listboxId, focusedItemKey)
          : undefined,
      dataTestId: 'model-selector-search',
      onKeyDown: handleSearchKeyDown
    }),
    [focusedItemKey, handleSearchKeyDown, listboxId, navigableItems, open, searchText, t]
  )

  const filterContent = useMemo(() => {
    if (!showTagFilter || availableTags.length === 0) {
      return undefined
    }

    return <ModelSelectorFilterTags tags={availableTags} tagSelection={tagSelection} onToggleTag={toggleTag} />
  }, [availableTags, showTagFilter, tagSelection, toggleTag])

  const multiSelectConfig = useMemo(
    () =>
      multiple
        ? {
            label: t('models.multi_select.label'),
            ariaLabel: t('models.multi_select.label'),
            tooltip: t('models.multi_select.tooltip'),
            checked: multiSelectMode,
            placement: 'search-badge' as const,
            onCheckedChange: handleMultiSelectModeChange,
            dataTestId: 'model-selector-multi-select-switch',
            rowTestId: 'model-selector-multi-select-row'
          }
        : undefined,
    [handleMultiSelectModeChange, multiSelectMode, multiple, t]
  )

  const bottomActions = useMemo<SelectorShellBottomAction[]>(() => {
    const actions: SelectorShellBottomAction[] = [
      {
        icon: <Settings2 className="size-3.5" />,
        label: t('models.action.configure_custom'),
        onClick: handleNavigateToCustomModelSettings
      }
    ]

    if (noneOptionLabel) {
      actions.push({
        type: 'selectable',
        icon: <CircleSlash className="size-3.5" />,
        label: noneOptionLabel,
        selected: rawSelectedModelIds.length === 0,
        onClick: handleSelectNone
      })
    }

    return actions
  }, [handleNavigateToCustomModelSettings, handleSelectNone, noneOptionLabel, rawSelectedModelIds.length, t])

  const initialListHeight = Math.min(listHeight, MODEL_SELECTOR_CONTENT_HEIGHT)

  return (
    <>
      {shortcut ? <ShortcutBinding shortcut={shortcut} onTrigger={handleShortcut} /> : null}
      <SelectorShell
        key={shellKey}
        trigger={trigger}
        open={open}
        onOpenChange={setOpen}
        search={searchConfig}
        filterContent={filterContent}
        multiSelect={multiSelectConfig}
        presentation={presentation}
        dialogLabel={t('button.select_model')}
        width={isDialog ? MODEL_SELECTOR_DIALOG_WIDTH : MODEL_SELECTOR_WIDTH}
        footerEnd={
          allowPresentationSwitch ? (
            <Tooltip content={t(isDialog ? 'models.action.switch_to_dropdown' : 'models.action.switch_to_dialog')}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                aria-label={t(isDialog ? 'models.action.switch_to_dropdown' : 'models.action.switch_to_dialog')}
                onClick={() => setPresentation(isDialog ? 'popover' : 'dialog')}>
                {isDialog ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              </Button>
            </Tooltip>
          ) : undefined
        }
        side={side}
        align={align}
        sideOffset={sideOffset}
        portalContainer={portalContainer}
        contentClassName={contentClassName}
        mountStrategy={mountStrategy}
        contentHeight={isDialog ? MODEL_SELECTOR_DIALOG_HEIGHT : MODEL_SELECTOR_CONTENT_HEIGHT}
        bottomAction={bottomActions}
        data-testid="model-selector-content">
        {({ availableListHeight, portalContainer: detailPortalContainer }) => {
          const stripHeight = providerJumpEntries.length >= 2 ? PROVIDER_QUICK_JUMP_STRIP_HEIGHT : 0
          const visibleListHeight = Math.max(
            0,
            (availableListHeight === undefined ? initialListHeight : availableListHeight) - stripHeight
          )
          const virtualListHeight = Math.max(0, visibleListHeight - MODEL_SELECTOR_LIST_VERTICAL_PADDING)

          return listItems.length > 0 ? (
            <>
              {providerJumpEntries.length >= 2 && (
                <div
                  role="group"
                  aria-label={t('models.detail.provider')}
                  className="flex h-8 shrink-0 flex-nowrap items-center gap-1 overflow-x-auto overflow-y-hidden px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                  style={{ height: PROVIDER_QUICK_JUMP_STRIP_HEIGHT }}>
                  {providerJumpEntries.map(({ key, provider }) => {
                    const label = resolveProviderLabel(provider, t('models.detail.provider'))
                    return (
                      <Tooltip key={key} content={label}>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="size-7 shrink-0"
                          aria-label={label}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => jumpToProviderGroup(key)}>
                          <span aria-hidden="true">
                            <ProviderQuickJumpAvatar provider={provider} name={label} />
                          </span>
                        </Button>
                      </Tooltip>
                    )
                  })}
                </div>
              )}
              <div
                id={listboxId}
                className="py-1"
                role="listbox"
                aria-multiselectable={multiple && multiSelectMode}
                style={{ height: visibleListHeight }}>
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
                  {(item) => rowRenderer(item, detailPortalContainer)}
                </DynamicVirtualList>
              </div>
            </>
          ) : (
            <div
              className="flex flex-col items-center justify-center gap-2 px-3 py-4 text-muted-foreground text-xs"
              style={{ height: visibleListHeight }}
              data-testid="model-selector-empty">
              {t('models.no_matches')}
              {searchText.length === 0 ? composition?.emptyContent : null}
            </div>
          )
        }}
      </SelectorShell>
    </>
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

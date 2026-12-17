import { first } from 'es-toolkit/compat'
import type { TFunction } from 'i18next'
import { CircleSlash, ListFilter, Maximize2, Minimize2, Plus, Settings2, Star } from 'lucide-react'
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

import { Avatar, AvatarFallback, Button, Checkbox, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { resolveProviderIconRef, useIcon } from '@cherrystudio/ui/icons'
import { cn } from '@cherrystudio/ui/lib/utils'
import { usePersistCache } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import { resolveSupportedReasoningEffort } from '@renderer/components/ModelSpeedControl'
import { ProviderAvatarPrimitive } from '@renderer/components/ProviderAvatar'
import { ModelTag } from '@renderer/components/tags/Model'
import { DynamicVirtualList, type DynamicVirtualListRef } from '@renderer/components/VirtualList'
import { useCommandHandler } from '@renderer/hooks/command'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { ThinkingOption } from '@renderer/types/reasoning'
import { getModelLogoRef } from '@renderer/utils/model'
import { isDev } from '@renderer/utils/platform'
import { getOrderedThinkingOptions } from '@renderer/utils/reasoning'
import { isUniqueModelId, type Model, type UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { SettingsPath } from '@shared/data/types/settingsPath'

import type { SelectorShellBottomAction } from '../SelectorShell'
import { SelectorShell } from '../SelectorShell'
import type { ModelSelectorTag } from './filters'
import {
  ModelSelectorDetailCardContent,
  type ModelSelectorDetailReasoningSelection,
  ModelSelectorDetailSidePanel
} from './ModelSelectorDetailCard'
import { ModelSelectorGroupRail, type ModelSelectorGroupRailItem } from './ModelSelectorGroupRail'
import { ModelSelectorRow, ModelSelectorRowActionButton } from './ModelSelectorRow'
import { computeCollapsedSelection, computeToggledSelection } from './selection'
import type {
  FlatListItem,
  ModelSelectorActionItem,
  ModelSelectorFilter,
  ModelSelectorGroupItem,
  ModelSelectorModelItem,
  ModelSelectorNavigableItem,
  ModelSelectorProps,
  ModelSelectorSelectionType
} from './types'
import { useModelListKeyboardNav } from './useModelListKeyboardNav'
import { useModelSelectorData } from './useModelSelectorData'
import { getProviderDisplayName } from './utils'
import { resolveWebSearchCapabilityState } from './webSearchCapability'

const logger = loggerService.withContext('ModelSelector')

const ITEM_HEIGHT = 36
const GROUP_HEADER_HEIGHT = 28
const MODEL_SELECTOR_LIST_VERTICAL_PADDING = 8
const ROW_TAG_SIZE = 9
const FILTER_TAG_SIZE = 10
const FILTER_TAG_FADE_WIDTH_PX = 24
const DETAIL_HOVER_OPEN_DELAY_MS = 180
const DETAIL_HOVER_CLOSE_DELAY_MS = 140
const PREVIEW_AIM_INTENT_DELAY_MS = 140
const PREVIEW_AIM_PADDING_PX = 24
export const MODEL_SELECTOR_CONTENT_HEIGHT = 440
export const MODEL_SELECTOR_WIDTH = 400
export const MODEL_SELECTOR_GROUPED_WIDTH = 456
const MODEL_SELECTOR_DIALOG_WIDTH = 560
const MODEL_SELECTOR_DIALOG_GROUPED_WIDTH = 608
const MODEL_SELECTOR_DIALOG_HEIGHT = 560
const DEFAULT_PRIORITIZED_PROVIDER_IDS: readonly string[] = []
const MODEL_SELECTOR_NAVIGATION_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Enter'])
const DEFAULT_MODEL_SELECTOR_KEYBOARD_PAGE_SIZE = Math.max(1, Math.floor(MODEL_SELECTOR_CONTENT_HEIGHT / ITEM_HEIGHT))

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

function isPointInAimCone(prev: { x: number; y: number }, cur: { x: number; y: number }, panelRect: DOMRect) {
  const movingRight = panelRect.left >= cur.x && cur.x > prev.x
  const movingLeft = panelRect.right <= cur.x && cur.x < prev.x
  if (!movingRight && !movingLeft) {
    return false
  }

  const edgeX = movingRight ? panelRect.left : panelRect.right
  const topY = panelRect.top - PREVIEW_AIM_PADDING_PX
  const bottomY = panelRect.bottom + PREVIEW_AIM_PADDING_PX

  const cross = (ax: number, ay: number, bx: number, by: number, px: number, py: number) =>
    (bx - ax) * (py - ay) - (by - ay) * (px - ax)

  const d1 = cross(prev.x, prev.y, edgeX, topY, cur.x, cur.y)
  const d2 = cross(edgeX, topY, edgeX, bottomY, cur.x, cur.y)
  const d3 = cross(edgeX, bottomY, prev.x, prev.y, cur.x, cur.y)

  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0
  return !(hasNeg && hasPos)
}

function ModelSelectorProviderAvatar({ provider, size = 20 }: { provider: Provider; size?: number }) {
  const systemIconRef = resolveProviderIconRef(provider.id)
  const systemIcon = useIcon(systemIconRef)
  const customLogo = systemIconRef ? undefined : (provider.logo ?? provider.logoSrc)
  const providerName = getProviderDisplayName(provider) || provider.name || provider.id || 'P'

  return (
    <ProviderAvatarPrimitive
      providerId={provider.id}
      providerName={providerName}
      logo={systemIconRef ? systemIcon : customLogo || undefined}
      size={size}
      className="shrink-0"
      displayContext="sidebar"
    />
  )
}

function ModelRow({
  item,
  disabled,
  badge,
  endBadge,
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
  onNavigateToWebSearchSettings,
  t
}: {
  item: ModelSelectorModelItem
  disabled: boolean
  badge?: ReactNode
  endBadge?: ReactNode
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
  onNavigateToWebSearchSettings?: () => void
  t: TFunction
}) {
  const icon = useIcon(getModelLogoRef(item.model, item.provider.id))
  const [nameRef, isNameOverflowing] = useTextOverflow<HTMLSpanElement>()
  const providerName = getProviderDisplayName(item.provider)
  const hasDistinctIdentifier = item.modelIdentifier !== item.model.name
  const disambiguationLabel =
    item.groupKind === 'pinned'
      ? item.showIdentifier && hasDistinctIdentifier
        ? `${providerName} · ${item.modelIdentifier}`
        : providerName
      : item.showIdentifier && hasDistinctIdentifier
        ? item.modelIdentifier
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

  // Free sits last, where a subscribed model shows its plan, so both line up at the row's end.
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
      tabIndex={isFocused ? 0 : -1}
      aria-label={t(item.isPinned ? 'models.action.unpin' : 'models.action.pin')}
      className="size-4 rounded-sm hover:bg-transparent focus-visible:opacity-100"
      pinned={item.isPinned}
      selected={isSelected}
      onClick={() => onPin(item.modelId)}>
      <Star className={cn('size-3', item.isPinned && 'fill-warning text-warning')} aria-hidden="true" />
    </ModelSelectorRowActionButton>
  )
  // Keyboard-reachable shortcut for the external web-search path. The detail
  // card's settings button lives inside a HoverCard portal whose Radix content
  // sets tabindex="-1" on focusable descendants, so Tab skips it — this row
  // button stays in the listbox tab order and opens the same settings tab.
  const webSearchState = useMemo(
    () => resolveWebSearchCapabilityState(item.model, item.provider),
    [item.model, item.provider]
  )
  const webSearchSettingsAction =
    webSearchState === 'external' && onNavigateToWebSearchSettings ? (
      <ModelSelectorRowActionButton
        aria-label={t('models.detail.web_search_open_settings')}
        className="size-4 rounded-sm hover:bg-transparent"
        pinned={false}
        selected={isSelected}
        onClick={(event) => {
          event.stopPropagation()
          onNavigateToWebSearchSettings()
        }}>
        <Settings2 className="size-3" />
      </ModelSelectorRowActionButton>
    ) : null
  const actions =
    pinAction || webSearchSettingsAction || hasDescription ? (
      <>
        {pinAction}
        {webSearchSettingsAction}
        {hasDescription ? (
          <span id={descriptionId} className="sr-only">
            {description}
          </span>
        ) : null}
      </>
    ) : null

  return (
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
    <Tooltip content={t('models.filter')} delay={600}>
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
    </Tooltip>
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
    composition,
    reasoning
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
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null)
  const [filterExpandedOverride, setFilterExpandedOverride] = useState<boolean | null>(null)
  const isFilterExpanded = filterExpandedOverride ?? isDialog
  const [hoveredDetail, setHoveredDetail] = useState<{ key: string; rowElement: HTMLElement } | null>(null)
  const deferredSearchText = useDeferredValue(searchText)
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
  const pendingDetailFocusKeyRef = useRef<string | null>(null)
  const malformedSelectionWarningKeyRef = useRef<string | null>(null)
  const hasActiveTagFilterRef = useRef(false)
  const [renderedOpen, setRenderedOpen] = useState(false)
  const sidePanelRef = useRef<HTMLDivElement | null>(null)
  const hoveredDetailKey = hoveredDetail?.key ?? null
  const hoveredDetailKeyRef = useRef<string | null>(null)
  hoveredDetailKeyRef.current = hoveredDetailKey
  const hoveredRowCandidateRef = useRef<{ key: string; rowElement: HTMLElement } | null>(null)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const detailOpenTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const detailCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingPreviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 标记列表是否正在滚动：滚动期间 onMouseEnter 跳过 setFocusedItemKey，
  // 避免与 virtualizer measureElement 的 flushSync 在同一 commit phase 冲突。
  const isScrollingRef = useRef(false)
  const scrollIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearDetailOpenTimer = useCallback(() => {
    if (detailOpenTimerRef.current) {
      clearTimeout(detailOpenTimerRef.current)
      detailOpenTimerRef.current = null
    }
  }, [])

  const clearDetailCloseTimer = useCallback(() => {
    if (detailCloseTimerRef.current) {
      clearTimeout(detailCloseTimerRef.current)
      detailCloseTimerRef.current = null
    }
  }, [])

  const clearPendingPreviewTimer = useCallback(() => {
    if (pendingPreviewTimerRef.current) {
      clearTimeout(pendingPreviewTimerRef.current)
      pendingPreviewTimerRef.current = null
    }
  }, [])

  const closeDetailHoverNow = useCallback(() => {
    pendingDetailFocusKeyRef.current = null
    clearDetailOpenTimer()
    clearDetailCloseTimer()
    clearPendingPreviewTimer()
    if (hoveredDetailKeyRef.current !== null) {
      setHoveredDetail(null)
    }
  }, [clearDetailCloseTimer, clearDetailOpenTimer, clearPendingPreviewTimer])

  const scheduleDetailClose = useCallback(() => {
    clearDetailOpenTimer()
    clearPendingPreviewTimer()
    if (hoveredDetailKeyRef.current === null || detailCloseTimerRef.current !== null) {
      return
    }
    detailCloseTimerRef.current = setTimeout(() => {
      detailCloseTimerRef.current = null
      setHoveredDetail(null)
    }, DETAIL_HOVER_CLOSE_DELAY_MS)
  }, [clearDetailOpenTimer, clearPendingPreviewTimer])

  const handleSidePanelPointerEnter = useCallback(() => {
    clearDetailOpenTimer()
    clearDetailCloseTimer()
    clearPendingPreviewTimer()
  }, [clearDetailCloseTimer, clearDetailOpenTimer, clearPendingPreviewTimer])

  const handleListScroll = useCallback(() => {
    isScrollingRef.current = true
    closeDetailHoverNow()
    if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current)
    scrollIdleTimerRef.current = setTimeout(() => {
      isScrollingRef.current = false
      const candidate = hoveredRowCandidateRef.current
      if (!candidate || !candidate.rowElement.isConnected) {
        hoveredRowCandidateRef.current = null
        return
      }
      let isStillHovered = true
      try {
        isStillHovered = candidate.rowElement.matches(':hover')
      } catch {
        isStillHovered = false
      }
      if (!isStillHovered) {
        hoveredRowCandidateRef.current = null
        return
      }
      setFocusedItemKey(candidate.key)
      if (hoveredDetailKeyRef.current !== candidate.key) {
        clearDetailOpenTimer()
        detailOpenTimerRef.current = setTimeout(() => {
          detailOpenTimerRef.current = null
          if (hoveredRowCandidateRef.current?.key !== candidate.key) {
            return
          }
          setHoveredDetail(candidate)
        }, DETAIL_HOVER_OPEN_DELAY_MS)
      }
    }, 150)
  }, [clearDetailOpenTimer, closeDetailHoverNow, setFocusedItemKey])

  useEffect(() => {
    return () => {
      clearDetailOpenTimer()
      clearDetailCloseTimer()
      clearPendingPreviewTimer()
      if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current)
      if (ignoreNextMultiSelectCloseTimerRef.current) clearTimeout(ignoreNextMultiSelectCloseTimerRef.current)
      if (focusScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(focusScrollFrameRef.current)
      }
    }
  }, [clearDetailCloseTimer, clearDetailOpenTimer, clearPendingPreviewTimer])

  useEffect(() => {
    if (!hoveredDetailKey || pendingDetailFocusKeyRef.current !== hoveredDetailKey) {
      return
    }
    pendingDetailFocusKeyRef.current = null
    const targetControl =
      sidePanelRef.current?.querySelector<HTMLElement>(
        '[role="radio"][tabindex="0"]:not(:disabled), [role="radio"]:not(:disabled), button:not(:disabled)'
      ) ?? null
    targetControl?.focus()
  }, [hoveredDetailKey])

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

  const actionVisibilityFilter = useCallback(
    (action: ModelSelectorActionItem) => !recoveryProviderId || action.providerId === recoveryProviderId,
    [recoveryProviderId]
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
    actionVisibilityFilter
  })
  const isSelectionDisabled = useCallback(
    (model: Model, provider?: Provider) =>
      Boolean(provider && getModelPresentation(model, provider).disabled) ||
      Boolean(isModelDisabled?.(model, provider)),
    [getModelPresentation, isModelDisabled]
  )
  const groupSections = useMemo(() => {
    const sections: Array<{
      key: string
      header: ModelSelectorGroupItem
      items: FlatListItem[]
      navigableCount: number
    }> = []
    let current: (typeof sections)[number] | null = null

    for (const item of listItems) {
      if (item.type === 'group') {
        current = { key: item.key, header: item, items: [item], navigableCount: 0 }
        sections.push(current)
        continue
      }

      if (current) {
        current.items.push(item)
        current.navigableCount += 1
      }
    }

    return sections
  }, [listItems])

  const showGroupSidebar = groupSections.length >= 1
  const isGlobalFilterMode = deferredSearchText.trim().length > 0 || selectedTags.length > 0
  const defaultGroupKey = useMemo(() => {
    const selectedSection = groupSections.find((section) =>
      section.items.some((item) => item.type === 'model' && visibleSelectedModelIdSet.has(item.modelId))
    )
    return selectedSection?.key ?? groupSections[0]?.key ?? ''
  }, [groupSections, visibleSelectedModelIdSet])
  const effectiveGroupKey =
    selectedGroupKey && groupSections.some((section) => section.key === selectedGroupKey)
      ? selectedGroupKey
      : isGlobalFilterMode
        ? ''
        : defaultGroupKey
  const displayedListItems = useMemo(
    () =>
      !effectiveGroupKey
        ? listItems
        : (groupSections.find((section) => section.key === effectiveGroupKey)?.items ?? listItems),
    [effectiveGroupKey, groupSections, listItems]
  )
  const displayedNavigableItems = useMemo(
    () =>
      !effectiveGroupKey
        ? navigableItems
        : displayedListItems.filter((item): item is ModelSelectorNavigableItem => item.type !== 'group'),
    [displayedListItems, effectiveGroupKey, navigableItems]
  )

  const listItemsRef = useRef(displayedListItems)
  const navigableItemsRef = useRef(displayedNavigableItems)
  const visibleSelectedModelIdSetRef = useRef(visibleSelectedModelIdSet)
  listItemsRef.current = displayedListItems
  navigableItemsRef.current = displayedNavigableItems
  visibleSelectedModelIdSetRef.current = visibleSelectedModelIdSet
  hasActiveTagFilterRef.current = selectedTags.length > 0

  const listHeight = useMemo(
    () => MODEL_SELECTOR_LIST_VERTICAL_PADDING + Math.max(1, displayedListItems.length) * ITEM_HEIGHT,
    [displayedListItems.length]
  )
  const pageSize = DEFAULT_MODEL_SELECTOR_KEYBOARD_PAGE_SIZE
  const navigableKeys = displayedNavigableItems.map((item) => item.key).join('\0')
  const selectedTagsKey = useMemo(() => selectedTags.join('|'), [selectedTags])
  const getListItemKey = useCallback((index: number) => displayedListItems[index].key, [displayedListItems])
  const isStickyListItem = useCallback(
    (index: number) => displayedListItems[index].type === 'group',
    [displayedListItems]
  )
  const focusedListItemIndex = useMemo(
    () => displayedListItems.findIndex((item) => item.key === focusedItemKey),
    [displayedListItems, focusedItemKey]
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

  const clearPendingScrollIdleFocus = useCallback(() => {
    hoveredRowCandidateRef.current = null
    isScrollingRef.current = false
    if (scrollIdleTimerRef.current) {
      clearTimeout(scrollIdleTimerRef.current)
      scrollIdleTimerRef.current = null
    }
  }, [])

  const focusItem = useCallback(
    (key: string, align: ModelSelectorScrollAlign = 'auto') => {
      inputRef.current?.focus({ preventScroll: true })
      clearPendingScrollIdleFocus()
      closeDetailHoverNow()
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
    [clearPendingScrollIdleFocus, closeDetailHoverNow, setFocusedItemKey, virtualList]
  )

  const focusItemBeforePaint = useCallback(
    (key: string, align: ModelSelectorScrollAlign = 'auto') => {
      clearPendingScrollIdleFocus()
      closeDetailHoverNow()
      setFocusedItemKey(key)
      const index = listItemsRef.current.findIndex((item) => item.key === key)
      if (index < 0) return

      if (focusScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(focusScrollFrameRef.current)
        focusScrollFrameRef.current = null
      }
      virtualList?.scrollToIndex(index, { align })
    },
    [clearPendingScrollIdleFocus, closeDetailHoverNow, setFocusedItemKey, virtualList]
  )

  const handleSelectItem = useCallback(
    (item: ModelSelectorNavigableItem) => {
      closeDetailHoverNow()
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
    [
      closeDetailHoverNow,
      emitSelection,
      getModelPresentation,
      isSelectionDisabled,
      multiple,
      rawSelectedModelIds,
      setOpen
    ]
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

  const handleNavigateToWebSearchSettings = useCallback(() => {
    closeBeforeSettingsNavigation('/settings/websearch')
  }, [closeBeforeSettingsNavigation])

  const handleSelectNone = useCallback(() => {
    emitSelection([])
    setOpen(false)
  }, [emitSelection, setOpen])

  const handleTogglePin = useCallback(
    (modelId: UniqueModelId) => {
      clearPendingPreviewTimer()
      if (isPinActionDisabled) {
        return
      }

      skipNextFocusScroll.current = true
      togglePin(modelId).catch((error) => {
        logger.error('Failed to toggle model pin', error as Error, { modelId })
        toast.error(t('common.error'))
      })
    },
    [clearPendingPreviewTimer, isPinActionDisabled, t, togglePin]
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

  const handleSelectGroup = useCallback(
    (groupKey: string) => {
      setSelectedGroupKey(groupKey)
      closeDetailHoverNow()
      clearPendingScrollIdleFocus()
      const targetItems = groupSections.find((section) => section.key === groupKey)?.items ?? listItems
      const targetNavigableItems = targetItems.filter((item) => item.type !== 'group')
      const targetKeys = targetNavigableItems.map((item) => item.key).join('\0')
      setFocusedItemKey(targetNavigableItems[0]?.key ?? '')
      skipNextFocusScroll.current = targetNavigableItems.length > 0 && targetKeys !== navigableKeys
      if (focusScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(focusScrollFrameRef.current)
      }
      focusScrollFrameRef.current = window.requestAnimationFrame(() => {
        focusScrollFrameRef.current = null
        virtualList?.scrollToIndex(0, { align: 'start' })
      })
      inputRef.current?.focus()
    },
    [
      clearPendingScrollIdleFocus,
      closeDetailHoverNow,
      groupSections,
      listItems,
      navigableKeys,
      setFocusedItemKey,
      virtualList
    ]
  )

  const handleRowPointerEnter = useCallback(
    (itemKey: string, rowElement: HTMLElement, clientX: number, clientY: number) => {
      hoveredRowCandidateRef.current = { key: itemKey, rowElement }
      if (isScrollingRef.current) {
        return
      }

      setFocusedItemKey(itemKey)
      clearDetailCloseTimer()

      const activeKey = hoveredDetailKeyRef.current
      if (activeKey === null) {
        clearPendingPreviewTimer()
        clearDetailOpenTimer()
        detailOpenTimerRef.current = setTimeout(() => {
          detailOpenTimerRef.current = null
          if (hoveredRowCandidateRef.current?.key !== itemKey) {
            return
          }
          setHoveredDetail({ key: itemKey, rowElement })
        }, DETAIL_HOVER_OPEN_DELAY_MS)
        return
      }

      if (activeKey === itemKey) {
        clearDetailOpenTimer()
        clearPendingPreviewTimer()
        return
      }

      const panelRect = sidePanelRef.current?.getBoundingClientRect()
      const prevPointer = lastPointerRef.current
      if (
        panelRect &&
        panelRect.width > 0 &&
        prevPointer &&
        isPointInAimCone(prevPointer, { x: clientX, y: clientY }, panelRect)
      ) {
        clearPendingPreviewTimer()
        pendingPreviewTimerRef.current = setTimeout(() => {
          pendingPreviewTimerRef.current = null
          if (hoveredRowCandidateRef.current?.key !== itemKey) {
            return
          }
          setHoveredDetail({ key: itemKey, rowElement })
        }, PREVIEW_AIM_INTENT_DELAY_MS)
        return
      }

      clearDetailOpenTimer()
      clearPendingPreviewTimer()
      setHoveredDetail({ key: itemKey, rowElement })
    },
    [clearDetailCloseTimer, clearDetailOpenTimer, clearPendingPreviewTimer, setFocusedItemKey]
  )

  const handleRowPointerLeave = useCallback(
    (itemKey: string) => {
      if (hoveredRowCandidateRef.current?.key === itemKey) {
        hoveredRowCandidateRef.current = null
        if (hoveredDetailKeyRef.current === null) {
          clearDetailOpenTimer()
        }
        clearPendingPreviewTimer()
      }
    },
    [clearDetailOpenTimer, clearPendingPreviewTimer]
  )

  useEffect(() => {
    if (!hoveredDetailKey) {
      return undefined
    }

    let prevDocPointer: { x: number; y: number } | null = lastPointerRef.current
    const handlePointerMove = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      const nextPointer = { x: event.clientX, y: event.clientY }
      const panelRect = sidePanelRef.current?.getBoundingClientRect()
      const movingTowardPanel =
        panelRect &&
        panelRect.width > 0 &&
        prevDocPointer !== null &&
        isPointInAimCone(prevDocPointer, nextPointer, panelRect)
      prevDocPointer = nextPointer

      if (target?.closest('[data-selector-shell-side-panel="true"]')) {
        clearDetailCloseTimer()
        return
      }
      if (
        target?.closest('[data-model-selector-detail-list="true"]') &&
        (target.closest('[role="option"]') || hoveredRowCandidateRef.current !== null || movingTowardPanel)
      ) {
        clearDetailCloseTimer()
        return
      }
      scheduleDetailClose()
    }

    const handleDocumentMouseLeave = () => {
      scheduleDetailClose()
    }

    document.addEventListener('pointermove', handlePointerMove, { passive: true })
    document.documentElement.addEventListener('mouseleave', handleDocumentMouseLeave)
    window.addEventListener('blur', closeDetailHoverNow)

    return () => {
      document.removeEventListener('pointermove', handlePointerMove)
      document.documentElement.removeEventListener('mouseleave', handleDocumentMouseLeave)
      window.removeEventListener('blur', closeDetailHoverNow)
    }
  }, [clearDetailCloseTimer, closeDetailHoverNow, hoveredDetailKey, scheduleDetailClose])

  const handleSelectModelWithReasoning = useCallback(
    (model: Model, effort: ThinkingOption) => {
      if (!reasoning || reasoning.disabled) return
      closeDetailHoverNow()
      reasoning.onSelect(model, effort)
      setOpen(false)
    },
    [closeDetailHoverNow, reasoning, setOpen]
  )

  useModelListKeyboardNav({
    open,
    focusedItemKey,
    items: displayedNavigableItems,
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
      setSelectedGroupKey(null)
      setFilterExpandedOverride(null)
      hoveredRowCandidateRef.current = null
      lastPointerRef.current = null
      closeDetailHoverNow()
      setFocusedItemKey('')
      resetTags()
    }
  }, [closeDetailHoverNow, open, resetTags, setFocusedItemKey])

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
    (item: FlatListItem) => {
      if (item.type === 'group') {
        const groupTitle =
          item.groupKind === 'pinned' ? t('models.pinned') : item.provider ? getProviderDisplayName(item.provider) : ''
        // Ends where the row tags end: rows keep action slots inside row padding.
        const groupActionInset = cn(showPinActions && 'mr-2.5')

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
                  className="size-4 shrink-0 translate-y-[2px] p-0 text-muted-foreground opacity-0 transition hover:opacity-100! group-hover:opacity-60 focus-visible:opacity-100"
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
        const actionRowReservedActions = showPinActions ? (
          <span aria-hidden="true" className="size-4 shrink-0" />
        ) : undefined
        return (
          <div
            className="px-1 py-0.5"
            onMouseEnter={(event) => handleRowPointerEnter(item.key, event.currentTarget, event.clientX, event.clientY)}
            onMouseLeave={() => handleRowPointerLeave(item.key)}>
            <ModelSelectorRow
              selected={false}
              focused={focusedItemKey === item.key}
              leading={item.leading}
              trailing={item.trailing}
              actions={actionRowReservedActions}
              onSelect={() => handleSelectItem(item)}
              rootProps={{ className: 'pr-0.5' }}
              optionProps={{ id: getModelSelectorOptionDomId(listboxId, item.key) }}>
              <span className="min-w-0 max-w-full shrink-0 truncate" title={item.label}>
                {item.label}
              </span>
            </ModelSelectorRow>
          </div>
        )
      }
      const presentation = getModelPresentation(item.model, item.provider)
      return (
        // 静态时 onMouseEnter 同步 focusedItemKey（让 Enter 命中鼠标所在行）。
        // 滚动中通过 isScrollingRef 跳过 setState，避免与 virtualizer flushSync 竞争。
        <div
          className="px-1 py-0.5"
          onMouseEnter={(event) => handleRowPointerEnter(item.key, event.currentTarget, event.clientX, event.clientY)}
          onMouseLeave={() => handleRowPointerLeave(item.key)}>
          <ModelRow
            item={item}
            disabled={isSelectionDisabled(item.model, item.provider)}
            badge={presentation.badge}
            endBadge={presentation.endBadge}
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
            onNavigateToWebSearchSettings={handleNavigateToWebSearchSettings}
            t={t}
          />
        </div>
      )
    },
    [
      focusedItemKey,
      getModelPresentation,
      handleNavigateToProviderSettings,
      handleNavigateToWebSearchSettings,
      handleRowPointerEnter,
      handleRowPointerLeave,
      handleSelectItem,
      handleTogglePin,
      isPinActionDisabled,
      isSelectionDisabled,
      listboxId,
      multiple,
      multiSelectMode,
      showPinActions,
      t,
      visibleSelectedModelIdSet
    ]
  )

  const handleSearchChange = useCallback(
    (value: string) => {
      setSearchText(value)
      setSelectedGroupKey(null)
      closeDetailHoverNow()
    },
    [closeDetailHoverNow]
  )

  const handleSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (MODEL_SELECTOR_NAVIGATION_KEYS.has(event.key)) {
        event.preventDefault()
        return
      }

      if (
        event.key === 'ArrowRight' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        event.currentTarget.selectionStart === event.currentTarget.value.length &&
        event.currentTarget.selectionEnd === event.currentTarget.value.length &&
        focusedItemKey
      ) {
        const focusedItem = navigableItemsRef.current.find((item) => item.key === focusedItemKey)
        if (focusedItem && (focusedItem.type === 'model' || Boolean(focusedItem.detail))) {
          const rowElement = document.getElementById(getModelSelectorOptionDomId(listboxId, focusedItem.key))
          if (rowElement) {
            event.preventDefault()
            clearDetailOpenTimer()
            clearDetailCloseTimer()
            clearPendingPreviewTimer()
            hoveredRowCandidateRef.current = null
            if (hoveredDetailKeyRef.current === focusedItem.key) {
              const targetControl =
                sidePanelRef.current?.querySelector<HTMLElement>(
                  '[role="radio"][tabindex="0"]:not(:disabled), [role="radio"]:not(:disabled), button:not(:disabled)'
                ) ?? null
              targetControl?.focus()
            } else {
              pendingDetailFocusKeyRef.current = focusedItem.key
              setHoveredDetail({ key: focusedItem.key, rowElement })
            }
          }
        }
      }
    },
    [clearDetailCloseTimer, clearDetailOpenTimer, clearPendingPreviewTimer, focusedItemKey, listboxId]
  )

  const searchConfig = useMemo(
    () => ({
      inputRef,
      value: searchText,
      onChange: handleSearchChange,
      placeholder: t('models.search.placeholder'),
      ariaControls: displayedNavigableItems.length > 0 ? listboxId : undefined,
      activeDescendant:
        open && displayedNavigableItems.some((item) => item.key === focusedItemKey)
          ? getModelSelectorOptionDomId(listboxId, focusedItemKey)
          : undefined,
      dataTestId: 'model-selector-search',
      onKeyDown: handleSearchKeyDown
    }),
    [displayedNavigableItems, focusedItemKey, handleSearchChange, handleSearchKeyDown, listboxId, open, searchText, t]
  )

  const handleToggleTag = useCallback(
    (tag: ModelSelectorTag) => {
      closeDetailHoverNow()
      setSelectedGroupKey(null)
      toggleTag(tag)
    },
    [closeDetailHoverNow, toggleTag]
  )

  const handleToggleFilterExpanded = useCallback(() => {
    closeDetailHoverNow()
    setFilterExpandedOverride(!isFilterExpanded)
  }, [closeDetailHoverNow, isFilterExpanded])

  const searchEnd = useMemo(() => {
    if (!showTagFilter || availableTags.length === 0) {
      return undefined
    }

    return (
      <ModelSelectorFilterToggleButton
        expanded={isFilterExpanded}
        activeCount={selectedTags.length}
        onToggle={handleToggleFilterExpanded}
      />
    )
  }, [availableTags.length, handleToggleFilterExpanded, isFilterExpanded, selectedTags.length, showTagFilter])

  const filterContent = useMemo(() => {
    if (!showTagFilter || availableTags.length === 0 || !isFilterExpanded) {
      return undefined
    }

    return <ModelSelectorFilterTags tags={availableTags} tagSelection={tagSelection} onToggleTag={handleToggleTag} />
  }, [availableTags, handleToggleTag, isFilterExpanded, showTagFilter, tagSelection])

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
    const actions: SelectorShellBottomAction[] = []

    if (!showGroupSidebar) {
      actions.push({
        icon: <Settings2 className="size-3.5" />,
        label: t('models.action.configure_custom'),
        onClick: handleNavigateToCustomModelSettings
      })
    }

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
  }, [
    handleNavigateToCustomModelSettings,
    handleSelectNone,
    noneOptionLabel,
    rawSelectedModelIds.length,
    showGroupSidebar,
    t
  ])

  const activeDetailItem = useMemo(
    () => (hoveredDetailKey ? displayedNavigableItems.find((item) => item.key === hoveredDetailKey) : undefined),
    [displayedNavigableItems, hoveredDetailKey]
  )

  const handleCloseDetailSidePanel = useCallback(() => {
    closeDetailHoverNow()
    inputRef.current?.focus()
  }, [closeDetailHoverNow])

  const renderSideContent = useCallback(
    ({ contentElement }: { contentElement?: HTMLDivElement | null }) => {
      if (!open || !activeDetailItem) {
        return null
      }

      if (activeDetailItem.type === 'action') {
        if (!activeDetailItem.detail) {
          return null
        }

        return (
          <ModelSelectorDetailSidePanel
            anchorElement={contentElement ?? null}
            targetElement={hoveredDetail?.rowElement ?? null}
            open={open}
            panelRef={sidePanelRef}
            onPointerEnter={handleSidePanelPointerEnter}
            onPointerLeave={scheduleDetailClose}
            onEscape={handleCloseDetailSidePanel}>
            <div className="flex max-h-full min-h-0 flex-col">
              <ScrollArea className="min-h-0 flex-1" viewportProps={{ className: 'max-h-[340px] overflow-x-hidden' }}>
                {activeDetailItem.detail}
              </ScrollArea>
            </div>
          </ModelSelectorDetailSidePanel>
        )
      }

      const presentation = getModelPresentation(activeDetailItem.model, activeDetailItem.provider)
      const disabled = isSelectionDisabled(activeDetailItem.model, activeDetailItem.provider)
      const isSelected = visibleSelectedModelIdSet.has(activeDetailItem.modelId)
      const thinkingOptions =
        reasoning && !reasoning.disabled && !(multiple && multiSelectMode) && !disabled && !presentation.onAction
          ? getOrderedThinkingOptions(activeDetailItem.model)
          : []
      const reasoningSelection: ModelSelectorDetailReasoningSelection | undefined =
        thinkingOptions.length > 1
          ? {
              options: thinkingOptions,
              currentValue: isSelected
                ? resolveSupportedReasoningEffort(activeDetailItem.model, reasoning!.value)
                : undefined,
              isModelSelected: isSelected,
              onSelect: (effort) => handleSelectModelWithReasoning(activeDetailItem.model, effort)
            }
          : undefined
      const webSearchState = resolveWebSearchCapabilityState(activeDetailItem.model, activeDetailItem.provider)

      return (
        <ModelSelectorDetailSidePanel
          anchorElement={contentElement ?? null}
          targetElement={hoveredDetail?.rowElement ?? null}
          open={open}
          panelRef={sidePanelRef}
          onPointerEnter={handleSidePanelPointerEnter}
          onPointerLeave={scheduleDetailClose}
          onEscape={handleCloseDetailSidePanel}>
          <ModelSelectorDetailCardContent
            layout="panel"
            name={activeDetailItem.model.name}
            modelIdentifier={activeDetailItem.modelIdentifier}
            providerName={getProviderDisplayName(activeDetailItem.provider)}
            tags={presentation.tags}
            model={activeDetailItem.model}
            description={presentation.description}
            reasoningSelection={reasoningSelection}
            webSearchState={webSearchState}
            onNavigateToWebSearchSettings={handleNavigateToWebSearchSettings}
          />
        </ModelSelectorDetailSidePanel>
      )
    },
    [
      activeDetailItem,
      getModelPresentation,
      handleCloseDetailSidePanel,
      handleNavigateToWebSearchSettings,
      handleSelectModelWithReasoning,
      handleSidePanelPointerEnter,
      hoveredDetail,
      isSelectionDisabled,
      multiSelectMode,
      multiple,
      open,
      reasoning,
      scheduleDetailClose,
      visibleSelectedModelIdSet
    ]
  )

  const initialListHeight = Math.min(listHeight, MODEL_SELECTOR_CONTENT_HEIGHT)

  return (
    <>
      {shortcut ? <ShortcutBinding shortcut={shortcut} onTrigger={handleShortcut} /> : null}
      <SelectorShell
        key={shellKey}
        trigger={trigger}
        open={open}
        onOpenChange={setOpen}
        contentProps={{
          onEscapeKeyDown: (event) => {
            // Radix handles Escape during capture, before the detail panel can close itself and refocus search.
            if (open && event.target instanceof Node && sidePanelRef.current?.contains(event.target)) {
              event.preventDefault()
            }
          }
        }}
        search={searchConfig}
        searchEnd={searchEnd}
        headerEnd={
          allowPresentationSwitch ? (
            <Tooltip
              content={t(isDialog ? 'models.action.switch_to_dropdown' : 'models.action.switch_to_dialog')}
              delay={600}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 min-h-6 w-6 shrink-0 justify-center rounded-md px-0 text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                aria-label={t(isDialog ? 'models.action.switch_to_dropdown' : 'models.action.switch_to_dialog')}
                onClick={() => {
                  setFilterExpandedOverride(null)
                  setPresentation(isDialog ? 'popover' : 'dialog')
                }}>
                {isDialog ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
              </Button>
            </Tooltip>
          ) : undefined
        }
        filterContent={filterContent}
        multiSelect={multiSelectConfig}
        presentation={presentation}
        dialogLabel={t('button.select_model')}
        width={
          isDialog
            ? showGroupSidebar
              ? MODEL_SELECTOR_DIALOG_GROUPED_WIDTH
              : MODEL_SELECTOR_DIALOG_WIDTH
            : showGroupSidebar
              ? MODEL_SELECTOR_GROUPED_WIDTH
              : MODEL_SELECTOR_WIDTH
        }
        side={side}
        align={align}
        sideOffset={sideOffset}
        portalContainer={portalContainer}
        contentClassName={contentClassName}
        mountStrategy={mountStrategy}
        contentHeight={isDialog ? MODEL_SELECTOR_DIALOG_HEIGHT : MODEL_SELECTOR_CONTENT_HEIGHT}
        sideContent={renderSideContent}
        bottomAction={bottomActions.length > 0 ? bottomActions : undefined}
        data-testid="model-selector-content">
        {({ availableListHeight, portalContainer: detailPortalContainer }) => {
          const visibleListHeight = availableListHeight === undefined ? initialListHeight : availableListHeight
          const virtualListHeight = Math.max(0, visibleListHeight - MODEL_SELECTOR_LIST_VERTICAL_PADDING)

          if (displayedListItems.length === 0) {
            return (
              <div
                className="flex flex-col items-center justify-center gap-2 px-3 py-4 text-muted-foreground text-xs"
                style={{ height: visibleListHeight }}
                data-testid="model-selector-empty">
                {t('models.no_matches')}
                {searchText.length === 0 ? composition?.emptyContent : null}
              </div>
            )
          }

          const listElement = (
            <div
              id={listboxId}
              data-model-selector-detail-list="true"
              className={cn('py-1', showGroupSidebar && 'min-w-0 flex-1')}
              role="listbox"
              aria-multiselectable={multiple && multiSelectMode}
              style={{ height: visibleListHeight }}
              onPointerMove={(event) => {
                lastPointerRef.current = { x: event.clientX, y: event.clientY }
              }}
              onPointerLeave={() => {
                hoveredRowCandidateRef.current = null
                lastPointerRef.current = null
                scheduleDetailClose()
              }}>
              <DynamicVirtualList
                ref={setVirtualList}
                enabled={open}
                list={displayedListItems}
                size={virtualListHeight}
                estimateSize={estimateModelSelectorItemSize}
                getItemKey={getListItemKey}
                isSticky={isStickyListItem}
                keepMountedIndexes={keepMountedIndexes}
                scrollPaddingStart={GROUP_HEADER_HEIGHT}
                onScroll={handleListScroll}
                autoHideScrollbar
                overscan={6}>
                {(item) => rowRenderer(item)}
              </DynamicVirtualList>
            </div>
          )

          if (!showGroupSidebar) {
            return listElement
          }

          const railItems: ModelSelectorGroupRailItem[] = groupSections.map((section) => {
            const isPinnedGroup = section.header.groupKind === 'pinned'
            const label = isPinnedGroup
              ? t('models.pinned')
              : section.header.provider
                ? getProviderDisplayName(section.header.provider)
                : ''
            const isActive = effectiveGroupKey === section.key

            return {
              key: section.key,
              label,
              count: section.navigableCount,
              testId: `model-selector-group-${section.key}`,
              icon: isPinnedGroup ? (
                <Star className={cn('size-4 shrink-0', isActive && 'fill-warning text-warning')} aria-hidden="true" />
              ) : section.header.provider ? (
                <ModelSelectorProviderAvatar provider={section.header.provider} size={20} />
              ) : null
            }
          })

          return (
            <div className="flex min-h-0" style={{ height: visibleListHeight }}>
              <ModelSelectorGroupRail
                items={railItems}
                activeKey={effectiveGroupKey}
                onSelect={handleSelectGroup}
                ariaLabel={t('models.detail.provider')}
                testId="model-selector-group-sidebar"
                className={isDialog ? 'w-12' : 'w-11'}
                portalContainer={detailPortalContainer ?? undefined}
                footer={
                  <Tooltip
                    placement="left"
                    sideOffset={8}
                    delay={150}
                    portalContainer={detailPortalContainer ?? undefined}
                    content={t('models.action.configure_custom')}>
                    <button
                      type="button"
                      aria-label={t('models.action.configure_custom')}
                      data-testid="model-selector-configure-custom"
                      onClick={handleNavigateToCustomModelSettings}
                      className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors duration-150 hover:bg-accent/60 hover:text-foreground">
                      <Plus className="size-4 shrink-0" aria-hidden="true" />
                    </button>
                  </Tooltip>
                }
              />
              {listElement}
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

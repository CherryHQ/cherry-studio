import { t } from 'i18next'
import { Loader2 } from 'lucide-react'
import React, {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'

import { DynamicVirtualList, type DynamicVirtualListRef } from '@renderer/components/VirtualList'
import { isMac } from '@renderer/utils/platform'
import { classNames } from '@renderer/utils/style'

import { defaultFilterFn, defaultSortFn } from './defaultStrategies'
import {
  getQuickPanelBodyVerticalSpace,
  getQuickPanelHeights,
  getQuickPanelListContentHeight,
  QUICK_PANEL_ITEM_HEIGHT,
  QUICK_PANEL_LIST_PADDING,
  QUICK_PANEL_SAFE_MARGIN
} from './heights'
import {
  firstQuickPanelSelectableIndex,
  initialQuickPanelFocusIndex,
  moveQuickPanelSelectableIndex,
  QuickPanelFooter,
  QuickPanelReadOnlyHeader,
  QuickPanelRow
} from './list'
import { QuickPanelContext } from './QuickPanelProvider'
import {
  type QuickPanelCallBackOptions,
  type QuickPanelCloseAction,
  type QuickPanelFooterAction,
  type QuickPanelInputAdapter,
  type QuickPanelKeyDownEvent,
  type QuickPanelListItem,
  type QuickPanelOpenOptions,
  type QuickPanelScrollTrigger,
  type QuickPanelTriggerInfo
} from './types'

const MemoizedQuickPanelFooter = React.memo(QuickPanelFooter)
const ITEM_STYLE = { height: QUICK_PANEL_ITEM_HEIGHT }
const estimateSize = () => QUICK_PANEL_ITEM_HEIGHT

const INPUT_QUERY_TERMINATOR_REGEX = /\s/

function isInputQueryAnchorAllowed(text: string, queryAnchor: number) {
  if (queryAnchor === 0) return true
  return /\s/.test(text.slice(queryAnchor - 1, queryAnchor))
}

function isInputQueryTerminated(searchText: string) {
  return INPUT_QUERY_TERMINATOR_REGEX.test(searchText.slice(1))
}

function isInputQueryRestarted(searchText: string, triggerSymbol?: string) {
  return Boolean(triggerSymbol && searchText.slice(triggerSymbol.length).includes(triggerSymbol))
}

function isInputQueryCursorAtEnd(text: string, cursorOffset: number) {
  const nextChar = text.slice(cursorOffset, cursorOffset + 1)
  return nextChar.length === 0 || /\s/.test(nextChar)
}

function getInputQueryText(searchText: string, triggerSymbol?: string) {
  if (!triggerSymbol) return searchText
  return searchText.startsWith(triggerSymbol) ? searchText.slice(triggerSymbol.length) : searchText
}

function getTrackedInputSearchText(options: {
  triggerType?: QuickPanelTriggerInfo['type']
  inputSearchText: string
  initialSearchText?: string
}) {
  if (options.triggerType === 'button' && options.inputSearchText.length === 0 && options.initialSearchText) {
    return options.initialSearchText
  }
  return options.inputSearchText
}

function getButtonTrackedSearchText(
  text: string,
  queryAnchor: number,
  cursorOffset: number,
  leftoverSuffix: string
): string | undefined {
  // Draft after the caret at open is leftover, not live-filter text to consume.
  if (leftoverSuffix.length === 0) {
    return text.slice(queryAnchor, cursorOffset)
  }

  const afterAnchor = text.slice(queryAnchor)
  if (!afterAnchor.endsWith(leftoverSuffix)) {
    return undefined
  }

  return afterAnchor.slice(0, afterAnchor.length - leftoverSuffix.length)
}

interface Props {
  inputAdapter?: QuickPanelInputAdapter
}

type QuickPanelContextValue = NonNullable<React.ContextType<typeof QuickPanelContext>>

interface QuickPanelViewActionDeps {
  activeIndex: number
  activeSearchQuery: string
  closePanel: QuickPanelContextValue['close']
  consumableSearchQueryRef: RefObject<string>
  ctx: QuickPanelContextValue
  footerActions: QuickPanelFooterAction[]
  footerRef: RefObject<HTMLDivElement | null>
  inputAdapter?: QuickPanelInputAdapter
  inputQueryConsumedRef: RefObject<boolean>
  inputTriggerConsumedRef: RefObject<boolean>
  inputTriggerSymbol?: string
  isMouseOver: boolean
  isPanelVisible: boolean
  isTrackedInputPanel: boolean
  leftoverSuffixRef: RefObject<string>
  list: QuickPanelListItem[]
  navigationItems: QuickPanelListItem[]
  openedWithPlaceholderRef: RefObject<boolean>
  openingSelectionRef: RefObject<{ text: string; from: number; to: number } | undefined>
  queryAnchorRef: RefObject<number | undefined>
  readOnlyHeaderRef: RefObject<HTMLDivElement | null>
  scrollTriggerRef: RefObject<QuickPanelScrollTrigger>
  setActiveIndex: Dispatch<SetStateAction<number>>
  setInputSearchText: Dispatch<SetStateAction<string>>
  setIsAssistiveKeyPressed: Dispatch<SetStateAction<boolean>>
  setIsKeyboardNavigating: Dispatch<SetStateAction<boolean>>
  setIsMouseOver: Dispatch<SetStateAction<boolean>>
}

function createQuickPanelViewActions(depsRef: { current: QuickPanelViewActionDeps }) {
  const consumeInputQuery = () => {
    const { consumableSearchQueryRef, ctx, inputAdapter, isTrackedInputPanel, queryAnchorRef } = depsRef.current
    if (!inputAdapter || !isTrackedInputPanel) return

    const queryAnchor = queryAnchorRef.current ?? ctx.queryAnchor
    if (queryAnchor === undefined) return

    const text = inputAdapter.getText()
    if (ctx.triggerInfo?.type === 'button') {
      const searchQuery = consumableSearchQueryRef.current
      if (!searchQuery) return
      const queryEnd = queryAnchor + searchQuery.length
      if (text.slice(queryAnchor, queryEnd) !== searchQuery) return
      inputAdapter.deleteTriggerRange({ from: queryAnchor, to: queryEnd })
      return
    }

    const cursorOffset = inputAdapter.getCursorOffset?.() ?? text.length
    if (cursorOffset <= queryAnchor) return
    inputAdapter.deleteTriggerRange({ from: queryAnchor, to: cursorOffset })
  }

  const consumeInputQueryOnce = () => {
    const { inputQueryConsumedRef } = depsRef.current
    if (inputQueryConsumedRef.current) return
    inputQueryConsumedRef.current = true
    consumeInputQuery()
  }

  const getCurrentPanelOptions = (defaultIndex?: number): QuickPanelOpenOptions => {
    const { activeSearchQuery, ctx, queryAnchorRef } = depsRef.current
    return {
      title: ctx.title,
      footerTitle: ctx.footerTitle,
      list: ctx.list,
      isLoading: ctx.isLoading,
      footerActions: ctx.footerActions,
      symbol: ctx.symbol,
      multiple: ctx.multiple,
      readOnly: ctx.readOnly,
      defaultIndex,
      pageSize: ctx.pageSize,
      queryAnchor: queryAnchorRef.current ?? ctx.queryAnchor,
      parentPanel: ctx.parentPanel,
      triggerInfo: ctx.triggerInfo,
      trackInputQuery: ctx.trackInputQuery,
      consumeQueryOnDismiss: ctx.consumeQueryOnDismiss,
      initialSearchText: activeSearchQuery,
      beforeAction: ctx.beforeAction,
      afterAction: ctx.afterAction,
      onClose: ctx.onClose,
      manageListExternally: ctx.manageListExternally,
      filterFn: ctx.filterFn,
      sortFn: ctx.sortFn
    }
  }

  const handleClose = (action?: QuickPanelCloseAction) => {
    const { activeSearchQuery, ctx, scrollTriggerRef } = depsRef.current
    if (ctx.consumeQueryOnDismiss) {
      consumeInputQueryOnce()
    }
    const cleanSearchText = activeSearchQuery.trim()
    ctx.close(action, cleanSearchText)
    scrollTriggerRef.current = 'initial'
  }

  const handleItemAction = (item: QuickPanelListItem, action?: QuickPanelCloseAction, isFooterAction = false) => {
    const {
      activeIndex,
      activeSearchQuery,
      ctx,
      inputAdapter,
      inputQueryConsumedRef,
      inputTriggerConsumedRef,
      queryAnchorRef,
      setInputSearchText
    } = depsRef.current
    // Read-only panels (e.g. MCP status) stay non-interactive, except for pinned footer actions
    // like "open config" which are the panel's one intentional affordance.
    if (ctx.readOnly && !isFooterAction) return
    if (item.disabled) return
    const cleanSearchText = activeSearchQuery
    const parentPanel = getCurrentPanelOptions(activeIndex)
    const queryAnchor = queryAnchorRef.current ?? ctx.queryAnchor
    const panelGenerationBeforeAction = ctx.getPanelGeneration()

    // In multi-select mode, update selection state first.
    if (ctx.multiple && !item.isMenu && !isFooterAction) {
      const newSelectedState = !item.isSelected
      ctx.updateItemSelection(item, newSelectedState)

      // Create the updated item object for callbacks.
      const updatedItem = { ...item, isSelected: newSelectedState }
      const quickPanelCallBackOptions: QuickPanelCallBackOptions = {
        context: ctx,
        action,
        item: updatedItem,
        parentPanel,
        queryAnchor,
        searchText: cleanSearchText,
        inputAdapter
      }

      // Button-tracked queries are live filters. Keep them through multi-select picks.
      const keepLiveFilter = Boolean(ctx.trackInputQuery && ctx.triggerInfo?.type === 'button')
      if (!keepLiveFilter) {
        consumeInputQueryOnce()
      }
      ctx.beforeAction?.(quickPanelCallBackOptions)
      item?.action?.(quickPanelCallBackOptions)
      ctx.afterAction?.(quickPanelCallBackOptions)
      if (!keepLiveFilter) {
        queryAnchorRef.current = inputAdapter?.getCursorOffset?.() ?? queryAnchor
        setInputSearchText('')
      }
      return
    }

    const quickPanelCallBackOptions: QuickPanelCallBackOptions = {
      context: ctx,
      action,
      item,
      parentPanel,
      queryAnchor,
      searchText: cleanSearchText,
      inputAdapter
    }

    if (item.isMenu) {
      if (ctx.triggerInfo?.type === 'button' && ctx.trackInputQuery) {
        consumeInputQueryOnce()
      } else {
        // Drop the whole trigger query so the submenu starts with an empty search.
        inputTriggerConsumedRef.current = true
        consumeInputQuery()
      }
    } else if (item.keepOpenOnAction) {
      // Keep-open actions can receive a new filter after each pick.
      consumeInputQuery()
      inputQueryConsumedRef.current = false
      queryAnchorRef.current = inputAdapter?.getCursorOffset?.() ?? queryAnchor
      setInputSearchText('')
    } else {
      consumeInputQueryOnce()
    }
    ctx.beforeAction?.(quickPanelCallBackOptions)
    item?.action?.(quickPanelCallBackOptions)
    ctx.afterAction?.(quickPanelCallBackOptions)

    if (item.isMenu) {
      return
    }

    // Keep multi-select list items open; footer actions remain commands unless explicitly retained.
    if ((!isFooterAction && ctx.multiple) || item.keepOpenOnAction) return

    if (ctx.getPanelGeneration() !== panelGenerationBeforeAction) {
      return
    }

    handleClose(action)
  }

  const updateSearchFromInput = () => {
    const {
      closePanel,
      ctx,
      inputAdapter,
      inputQueryConsumedRef,
      inputTriggerConsumedRef,
      inputTriggerSymbol,
      isPanelVisible,
      isTrackedInputPanel,
      leftoverSuffixRef,
      openingSelectionRef,
      queryAnchorRef,
      setInputSearchText
    } = depsRef.current
    if (!isPanelVisible || !inputAdapter || !isTrackedInputPanel) return

    const queryAnchor = queryAnchorRef.current
    if (queryAnchor === undefined) return

    const text = inputAdapter.getText()
    const cursorOffset = inputAdapter.getCursorOffset?.() ?? text.length
    const selectionEndOffset = inputAdapter.getSelectionEndOffset?.() ?? cursorOffset
    const openingSelection = openingSelectionRef.current
    if (
      openingSelection &&
      (text !== openingSelection.text ||
        cursorOffset !== openingSelection.from ||
        selectionEndOffset !== openingSelection.to)
    ) {
      inputQueryConsumedRef.current = true
      closePanel('input_session_invalid')
      return
    }
    const shouldRequireInputTrigger = ctx.triggerInfo?.type === 'input' && inputTriggerSymbol !== undefined

    if (cursorOffset < queryAnchor) {
      closePanel('input_session_invalid')
      return
    }

    if (ctx.triggerInfo?.type === 'input' && !isInputQueryAnchorAllowed(text, queryAnchor)) {
      closePanel('input_prefix_invalid')
      return
    }

    if (
      shouldRequireInputTrigger &&
      !inputTriggerConsumedRef.current &&
      text.slice(queryAnchor, queryAnchor + inputTriggerSymbol.length) !== inputTriggerSymbol
    ) {
      closePanel('input_trigger_removed')
      return
    }

    const nextSearchText =
      ctx.triggerInfo?.type === 'button' && ctx.consumeQueryOnDismiss
        ? getButtonTrackedSearchText(text, queryAnchor, cursorOffset, leftoverSuffixRef.current)
        : text.slice(queryAnchor, cursorOffset)
    if (nextSearchText === undefined) {
      closePanel('input_session_invalid')
      return
    }
    if (ctx.triggerInfo?.type === 'input' && isInputQueryTerminated(nextSearchText)) {
      closePanel('input_query_terminated')
      return
    }

    if (ctx.triggerInfo?.type === 'input' && isInputQueryRestarted(nextSearchText, inputTriggerSymbol)) {
      closePanel('input_trigger_restarted')
      return
    }

    if (ctx.triggerInfo?.type === 'input' && !isInputQueryCursorAtEnd(text, cursorOffset)) {
      closePanel('input_cursor_invalid')
      return
    }

    setInputSearchText(
      getTrackedInputSearchText({
        triggerType: ctx.triggerInfo?.type,
        inputSearchText: nextSearchText,
        initialSearchText: ctx.initialSearchText
      })
    )
  }

  const handlePanelKeyDown = (e: QuickPanelKeyDownEvent) => {
    const {
      activeIndex,
      activeSearchQuery,
      ctx,
      footerActions,
      footerRef,
      isMouseOver,
      list,
      navigationItems,
      openedWithPlaceholderRef,
      readOnlyHeaderRef,
      scrollTriggerRef,
      setActiveIndex,
      setIsAssistiveKeyPressed,
      setIsKeyboardNavigating,
      setIsMouseOver
    } = depsRef.current
    const isReadOnlyHeaderButton =
      ctx.readOnly && e.target instanceof HTMLButtonElement && readOnlyHeaderRef.current?.contains(e.target)
    if (isReadOnlyHeaderButton && ['Enter', 'NumpadEnter', 'Tab'].includes(e.key)) return false
    const isReadOnlyFooterButton =
      ctx.readOnly && e.target instanceof HTMLButtonElement && footerRef.current?.contains(e.target)
    if (isReadOnlyFooterButton && e.key === 'Tab' && e.shiftKey) return false

    const assistivePressed = isMac ? e.metaKey : e.ctrlKey

    if (assistivePressed) {
      setIsAssistiveKeyPressed(true)
    }

    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Escape'].includes(e.key)) {
      e.preventDefault()
      e.stopPropagation()
      setIsMouseOver(false)
    }
    if (e.key === 'ArrowRight' && assistivePressed) {
      e.preventDefault()
      e.stopPropagation()
      setIsMouseOver(false)
    }
    if (ctx.readOnly) {
      const footerNavItems = [
        ...list.map(() => ({ disabled: true })),
        ...footerActions.map((item) => ({ disabled: !item.action || item.disabled }))
      ]
      const hasFooterAction = footerNavItems.some((item) => !item.disabled)
      if (hasFooterAction && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key)) {
        e.preventDefault()
        e.stopPropagation()
        setIsMouseOver(false)
        setIsKeyboardNavigating(true)
        const dir = e.key === 'ArrowUp' || e.key === 'PageUp' ? -1 : 1
        setActiveIndex((prev) => moveQuickPanelSelectableIndex(footerNavItems, prev, dir, { wrap: true }))
        return true
      }
      if (hasFooterAction && !e.shiftKey && ['Enter', 'NumpadEnter', 'Tab'].includes(e.key)) {
        e.preventDefault()
        e.stopPropagation()
        setIsMouseOver(false)
        const activeItem = footerActions[activeIndex - list.length]
        if (activeItem) handleItemAction(activeItem, 'enter', true)
        return true
      }
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Tab', 'Enter', 'NumpadEnter'].includes(e.key)) {
        e.preventDefault()
        e.stopPropagation()
        setIsMouseOver(false)
        return true
      }
      if (e.key === 'ArrowRight' && assistivePressed) {
        e.preventDefault()
        e.stopPropagation()
        setIsMouseOver(false)
        return true
      }
    }

    switch (e.key) {
      case 'ArrowUp':
        scrollTriggerRef.current = 'keyboard'
        setIsKeyboardNavigating(true)
        setActiveIndex((prev) =>
          moveQuickPanelSelectableIndex(navigationItems, prev, assistivePressed ? -ctx.pageSize : -1, { wrap: true })
        )
        return true

      case 'ArrowDown':
        scrollTriggerRef.current = 'keyboard'
        setIsKeyboardNavigating(true)
        setActiveIndex((prev) =>
          moveQuickPanelSelectableIndex(navigationItems, prev, assistivePressed ? ctx.pageSize : 1, { wrap: true })
        )
        return true

      case 'PageUp':
        scrollTriggerRef.current = 'keyboard'
        setIsKeyboardNavigating(true)
        setActiveIndex((prev) => moveQuickPanelSelectableIndex(navigationItems, prev, -ctx.pageSize, { wrap: false }))
        return true

      case 'PageDown':
        scrollTriggerRef.current = 'keyboard'
        setIsKeyboardNavigating(true)
        setActiveIndex((prev) => moveQuickPanelSelectableIndex(navigationItems, prev, ctx.pageSize, { wrap: false }))
        return true

      case 'ArrowRight':
        if (!assistivePressed) return false
        if (!list?.[activeIndex]?.isMenu) return false
        scrollTriggerRef.current = 'initial'
        handleItemAction(list[activeIndex], 'enter')
        return true

      case 'Tab': {
        const isComposing = 'nativeEvent' in e ? e.nativeEvent.isComposing : e.isComposing
        if (isComposing || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false

        e.preventDefault()
        e.stopPropagation()
        setIsMouseOver(false)

        const hasSearch = activeSearchQuery.length > 0
        const nonPinnedCount = list.filter((i) => !i.alwaysVisible).length
        const isCollapsed = !ctx.manageListExternally && hasSearch && nonPinnedCount === 0
        const activeItem = navigationItems[activeIndex]
        const isFooterAction = activeIndex >= list.length
        if ((!isCollapsed || isFooterAction) && activeItem) {
          handleItemAction(activeItem, 'enter', isFooterAction)
        } else if (
          activeIndex === -1 &&
          isMouseOver &&
          openedWithPlaceholderRef.current &&
          !hasSearch &&
          !ctx.multiple &&
          list.length === 1 &&
          list[0].action &&
          !list[0].isMenu &&
          !list[0].keepOpenOnAction
        ) {
          // Only a one-shot selection can be confirmed without an active row.
          handleItemAction(list[0], 'enter')
        }
        return true
      }

      case 'Enter':
      case 'NumpadEnter': {
        const isComposing = 'nativeEvent' in e ? e.nativeEvent.isComposing : e.isComposing
        if (isComposing) return false

        if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
          setIsMouseOver(false)
          return false
        }

        // Intercept while collapsed/soft-hidden so query input is not sent as a message.
        const hasSearch = activeSearchQuery.length > 0
        const nonPinnedCount = list.filter((i) => !i.alwaysVisible).length
        const isCollapsed = !ctx.manageListExternally && hasSearch && nonPinnedCount === 0
        const activeItem = navigationItems[activeIndex]
        const isFooterAction = activeIndex >= list.length
        if (isCollapsed && !isFooterAction) {
          e.preventDefault()
          e.stopPropagation()
          setIsMouseOver(false)
          return true
        }

        // When visible and not collapsed, intercept every Enter variant.
        // Plain Enter selects an item; modified Enter is only intercepted.
        if (e.ctrlKey || e.metaKey || e.altKey) {
          e.preventDefault()
          e.stopPropagation()
          setIsMouseOver(false)
          return true
        }

        if (activeItem) {
          e.preventDefault()
          e.stopPropagation()
          setIsMouseOver(false)

          handleItemAction(activeItem, 'enter', isFooterAction)
        } else {
          e.preventDefault()
          e.stopPropagation()
        }
        return true
      }
      case 'Escape':
        e.preventDefault()
        e.stopPropagation()
        handleClose('esc')
        return true
    }

    return false
  }

  const handlePanelKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isMac ? !e.metaKey : !e.ctrlKey) {
      depsRef.current.setIsAssistiveKeyPressed(false)
    }
  }

  const focusFooterAction = (item: QuickPanelFooterAction) => {
    const { footerActions, list, setActiveIndex } = depsRef.current
    setActiveIndex(list.length + footerActions.indexOf(item))
  }

  const selectFooterAction = (item: QuickPanelFooterAction) => {
    focusFooterAction(item)
    handleItemAction(item, 'click', true)
  }

  const handlePanelMouseMove = () => {
    const { ctx, scrollTriggerRef, setActiveIndex, setIsKeyboardNavigating, setIsMouseOver } = depsRef.current
    scrollTriggerRef.current = 'initial'
    if (!ctx.readOnly) {
      setActiveIndex((active) => (active === -1 ? active : -1))
    }
    setIsKeyboardNavigating(false)
    setIsMouseOver((prev) => (prev ? prev : true))
  }

  return {
    consumeInputQueryOnce,
    focusFooterAction,
    handleClose,
    handleItemAction,
    handlePanelKeyDown,
    handlePanelKeyUp,
    handlePanelMouseMove,
    selectFooterAction,
    updateSearchFromInput
  }
}

/**
 * @description Quick panel content view.
 * Avoid adding props here to keep coupling low.
 * This component reads data only from QuickPanelContext.
 */
export const QuickPanelView = React.memo(function QuickPanelView({ inputAdapter }: Props) {
  const ctx = use(QuickPanelContext)

  if (!ctx) {
    throw new Error('QuickPanel must be used within a QuickPanelProvider')
  }

  const closePanel = ctx.close
  const isPanelVisible = ctx.isVisible
  // Keep close animation layout mounted until provider clears the panel payload.
  const isPanelPresent = ctx.isVisible || Boolean(ctx.symbol)
  const registerKeyDownHandler = ctx.registerKeyDownHandler
  const getPanelGeneration = ctx.getPanelGeneration

  const ASSISTIVE_KEY = isMac ? '⌘' : 'Ctrl'
  const [isAssistiveKeyPressed, setIsAssistiveKeyPressed] = useState(false)

  // Prevent the mouse from interfering during page up/down navigation.
  const [isMouseOver, setIsMouseOver] = useState(false)

  // Hover-mirroring affordances (e.g. the row tooltip) follow the cursor only after keyboard
  // navigation, never the programmatic focus a panel opens with.
  const [isKeyboardNavigating, setIsKeyboardNavigating] = useState(false)

  const scrollTriggerRef = useRef<QuickPanelScrollTrigger>('initial')
  const [activeIndex, setActiveIndex] = useState(-1)

  const panelRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<DynamicVirtualListRef>(null)
  const footerRef = useRef<HTMLDivElement>(null)
  const readOnlyHeaderRef = useRef<HTMLDivElement>(null)
  const emptyStateRef = useRef<HTMLDivElement>(null)
  // Home placement only: the available height cap between the input and frame top.
  const [availableHeight, setAvailableHeight] = useState<number | null>(null)
  // Fill (home placement) is pushed in explicitly by the composer via context.
  const fill = ctx.fillToAvailableHeight

  const [inputSearchText, setInputSearchText] = useState('')
  const queryAnchorRef = useRef<number | undefined>(undefined)
  const leftoverSuffixRef = useRef('')
  const consumableSearchQueryRef = useRef('')
  const openingSelectionRef = useRef<{ text: string; from: number; to: number } | undefined>(undefined)
  const inputTriggerConsumedRef = useRef(false)
  const inputQueryConsumedRef = useRef(false)
  const prevPanelGenerationRef = useRef<number | undefined>(undefined)
  const openedWithPlaceholderRef = useRef(false)
  // Outgoing panel's flag: open() overwrites ctx.consumeQueryOnDismiss before layout runs.
  const prevConsumeQueryOnDismissRef = useRef(false)
  const inputTriggerSymbol = ctx.triggerInfo?.originalText?.slice(0, 1)
  const isTrackedInputPanel = Boolean(
    ctx.trackInputQuery && (ctx.triggerInfo?.type === 'input' || ctx.triggerInfo?.type === 'button')
  )
  const activeSearchText = isTrackedInputPanel ? inputSearchText : ''
  const activeSearchQuery = getInputQueryText(activeSearchText, inputTriggerSymbol)

  // Cache pinyin text by item to avoid repeated conversion.
  const pinyinCacheRef = useRef<WeakMap<QuickPanelListItem, string>>(new WeakMap())

  // Track the previous search text and symbol to decide whether to reset index.
  const prevSearchTextRef = useRef('')
  const prevSymbolRef = useRef('')
  const previousNavigationItemsRef = useRef<QuickPanelListItem[]>([])

  // Use injected filter and sort functions, or fall back to defaults
  const filterFn = ctx.filterFn || defaultFilterFn
  const sortFn = ctx.sortFn || defaultSortFn
  // Handle search and filtering while keeping alwaysVisible items at the top.
  const list = useMemo(() => {
    const baseList = (ctx.list || []).filter((item) => !item.hidden)

    if (ctx.manageListExternally || !isTrackedInputPanel) {
      return baseList
    }

    const _searchText = activeSearchQuery
    const lowerSearchText = _searchText.toLowerCase()
    const fuzzyPattern = lowerSearchText
      .split('')
      .map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')
    const fuzzyRegex = new RegExp(fuzzyPattern, 'i')

    // Split pinned items (not filtered) from regular items.
    const pinnedItems = baseList.filter((item) => item.alwaysVisible)
    const normalItems = baseList.filter((item) => !item.alwaysVisible)

    // Filter normal items using injected filter function
    const filteredNormalItems = normalItems.filter((item) => {
      return filterFn(item, _searchText, fuzzyRegex, pinyinCacheRef.current)
    })

    // Sort filtered items using injected sort function
    const sortedNormalItems = sortFn(filteredNormalItems, _searchText)

    return [...pinnedItems, ...sortedNormalItems]
  }, [ctx.manageListExternally, ctx.list, isTrackedInputPanel, activeSearchQuery, filterFn, sortFn])
  const footerActions = useMemo(
    () => (ctx.footerActions ?? []).filter((action) => !activeSearchQuery || !action.hideWhenSearching),
    [activeSearchQuery, ctx.footerActions]
  )
  const navigationItems = useMemo<QuickPanelListItem[]>(() => [...list, ...footerActions], [footerActions, list])

  const [depsRef] = useState<{ current: QuickPanelViewActionDeps }>(() => ({
    current: {
      activeIndex,
      activeSearchQuery,
      closePanel,
      consumableSearchQueryRef,
      ctx,
      footerActions,
      footerRef,
      inputAdapter,
      inputQueryConsumedRef,
      inputTriggerConsumedRef,
      inputTriggerSymbol,
      isMouseOver,
      isPanelVisible,
      isTrackedInputPanel,
      leftoverSuffixRef,
      list,
      navigationItems,
      openedWithPlaceholderRef,
      openingSelectionRef,
      queryAnchorRef,
      readOnlyHeaderRef,
      scrollTriggerRef,
      setActiveIndex,
      setInputSearchText,
      setIsAssistiveKeyPressed,
      setIsKeyboardNavigating,
      setIsMouseOver
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      activeIndex,
      activeSearchQuery,
      closePanel,
      consumableSearchQueryRef,
      ctx,
      footerActions,
      footerRef,
      inputAdapter,
      inputQueryConsumedRef,
      inputTriggerConsumedRef,
      inputTriggerSymbol,
      isMouseOver,
      isPanelVisible,
      isTrackedInputPanel,
      leftoverSuffixRef,
      list,
      navigationItems,
      openedWithPlaceholderRef,
      openingSelectionRef,
      queryAnchorRef,
      readOnlyHeaderRef,
      scrollTriggerRef,
      setActiveIndex,
      setInputSearchText,
      setIsAssistiveKeyPressed,
      setIsKeyboardNavigating,
      setIsMouseOver
    }
  }, [
    depsRef,
    activeIndex,
    activeSearchQuery,
    closePanel,
    ctx,
    footerActions,
    inputAdapter,
    inputTriggerSymbol,
    isMouseOver,
    isPanelVisible,
    isTrackedInputPanel,
    list,
    navigationItems
  ])
  const [actions] = useState(() => createQuickPanelViewActions(depsRef))
  const {
    consumeInputQueryOnce,
    focusFooterAction,
    handleClose,
    handleItemAction,
    handlePanelKeyDown,
    handlePanelKeyUp,
    handlePanelMouseMove,
    selectFooterAction,
    updateSearchFromInput
  } = actions

  const scrollToActiveRow = useEffectEvent((index: number) => {
    if (!ctx.isVisible || ctx.readOnly || !listRef.current || index < 0 || index >= list.length) return

    const align = scrollTriggerRef.current === 'initial' ? (index === 0 ? 'start' : 'center') : 'auto'
    listRef.current.scrollToIndex(index, { align })
    scrollTriggerRef.current = 'none'
  })

  useLayoutEffect(() => {
    if (!ctx.isVisible) setIsMouseOver(false)

    if (!ctx.isVisible && !ctx.symbol) {
      prevSymbolRef.current = ''
      prevSearchTextRef.current = ''
      queryAnchorRef.current = undefined
      leftoverSuffixRef.current = ''
      consumableSearchQueryRef.current = ''
      openingSelectionRef.current = undefined
      inputTriggerConsumedRef.current = false
      inputQueryConsumedRef.current = false
      prevPanelGenerationRef.current = undefined
      prevConsumeQueryOnDismissRef.current = false
      previousNavigationItemsRef.current = []
      setActiveIndex(-1)
      setIsKeyboardNavigating(false)
      return
    }

    // Retire hover-mirroring state at hide time, not when the cleanup timer finally clears the symbol.
    if (!ctx.isVisible) {
      setIsKeyboardNavigating(false)
      return
    }

    const panelGeneration = getPanelGeneration()
    const isPanelGenerationChanged = prevPanelGenerationRef.current !== panelGeneration
    const openingIndex =
      isPanelGenerationChanged && !ctx.readOnly && !ctx.manageListExternally
        ? initialQuickPanelFocusIndex(navigationItems, ctx.defaultIndex)
        : -1
    const isDirectInputSuggestion =
      ctx.trackInputQuery && ctx.triggerInfo?.type === 'input' && !ctx.consumeQueryOnDismiss
    const previousNavigationItems = previousNavigationItemsRef.current
    const preserveActiveItem = (previousIndex: number) => {
      if (previousIndex === -1) {
        // Footer actions may register while a catalog is loading. Only a row should acquire focus here.
        return ctx.readOnly || isMouseOver ? -1 : firstQuickPanelSelectableIndex(list)
      }

      const previousItem = previousNavigationItems[previousIndex]
      if (!previousItem) return firstQuickPanelSelectableIndex(navigationItems)

      const nextIndex = navigationItems.findIndex(
        (item) => item === previousItem || (previousItem.id !== undefined && item.id === previousItem.id)
      )
      // Recheck availability when an input suggestion refreshes. A submenu can temporarily disable its
      // active row during a save and should keep its place.
      if (isDirectInputSuggestion) return initialQuickPanelFocusIndex(navigationItems, nextIndex)
      return nextIndex === -1 ? firstQuickPanelSelectableIndex(navigationItems) : nextIndex
    }
    if (isPanelGenerationChanged) {
      // panel_replaced batches isVisible false->true, so dismiss never runs. Reclaim the outgoing filter.
      // Skip direct input-suggestion handoffs because ctx already belongs to the new input-triggered panel.
      if (
        prevPanelGenerationRef.current !== undefined &&
        prevConsumeQueryOnDismissRef.current &&
        !isDirectInputSuggestion
      ) {
        consumeInputQueryOnce()
      }
      // A submenu can open on the same index as its parent, so the index effect may not run.
      if (openingIndex > 0 && openingIndex < list.length) {
        scrollToActiveRow(openingIndex)
      } else {
        listRef.current?.scrollToOffset?.(0, { align: 'start' })
      }
      inputQueryConsumedRef.current = false
      prevPanelGenerationRef.current = panelGeneration
      openedWithPlaceholderRef.current =
        ctx.triggerInfo?.type === 'button' && list.length === 1 && list[0].disabled === true && !list[0].action
    }
    prevConsumeQueryOnDismissRef.current = Boolean(ctx.consumeQueryOnDismiss)

    if (ctx.readOnly) {
      setActiveIndex(isPanelGenerationChanged ? -1 : preserveActiveItem)
      if (isPanelGenerationChanged) setIsKeyboardNavigating(false)
      previousNavigationItemsRef.current = navigationItems
      prevSearchTextRef.current = activeSearchQuery
      prevSymbolRef.current = ctx.symbol
      return
    }

    const isSearchChanged = prevSearchTextRef.current !== activeSearchQuery
    if (ctx.manageListExternally) {
      const isSymbolChanged = prevSymbolRef.current !== ctx.symbol
      if (isSymbolChanged || (ctx.trackInputQuery && (isSearchChanged || isPanelGenerationChanged))) {
        setIsKeyboardNavigating(false)
        setActiveIndex(firstQuickPanelSelectableIndex(navigationItems))
      } else {
        setActiveIndex(preserveActiveItem)
      }

      previousNavigationItemsRef.current = navigationItems
      prevSearchTextRef.current = activeSearchQuery
      prevSymbolRef.current = ctx.symbol
      return
    }

    // Reset on a fresh panel (open, or a same-symbol reopen inside the cleanup window) or a
    // search change: a fresh panel honors the opener's focus request; typing starts from the top.
    if (isPanelGenerationChanged || isSearchChanged) {
      setIsKeyboardNavigating(false)
      setActiveIndex(isPanelGenerationChanged ? openingIndex : firstQuickPanelSelectableIndex(navigationItems))
    } else {
      setActiveIndex(preserveActiveItem)
    }

    previousNavigationItemsRef.current = navigationItems
    prevSearchTextRef.current = activeSearchQuery
    prevSymbolRef.current = ctx.symbol
  }, [
    activeSearchQuery,
    consumeInputQueryOnce,
    ctx.consumeQueryOnDismiss,
    ctx.isVisible,
    ctx.defaultIndex,
    ctx.manageListExternally,
    ctx.readOnly,
    ctx.symbol,
    ctx.trackInputQuery,
    ctx.triggerInfo?.type,
    getPanelGeneration,
    isMouseOver,
    list,
    navigationItems
  ])

  useEffect(() => {
    if (!ctx.isVisible) return

    if (!inputAdapter) {
      queryAnchorRef.current = undefined
      leftoverSuffixRef.current = ''
      openingSelectionRef.current = undefined
      setInputSearchText('')
      return
    }

    const text = inputAdapter.getText()
    const cursorOffset = inputAdapter.getCursorOffset?.() ?? text.length
    const selectionEndOffset = inputAdapter.getSelectionEndOffset?.() ?? cursorOffset
    const hasSelectedText = selectionEndOffset > cursorOffset
    const queryAnchor = Math.max(
      0,
      Math.min(ctx.queryAnchor ?? ctx.triggerInfo?.position ?? cursorOffset, cursorOffset)
    )

    if (ctx.triggerInfo?.type === 'input' && inputTriggerSymbol !== undefined) {
      inputTriggerConsumedRef.current = false
    }

    queryAnchorRef.current = queryAnchor
    openingSelectionRef.current =
      isTrackedInputPanel && ctx.consumeQueryOnDismiss && ctx.triggerInfo?.type === 'button' && hasSelectedText
        ? { text, from: cursorOffset, to: selectionEndOffset }
        : undefined
    leftoverSuffixRef.current =
      ctx.consumeQueryOnDismiss && ctx.triggerInfo?.type === 'button' ? text.slice(selectionEndOffset) : ''
    if (!isTrackedInputPanel) {
      leftoverSuffixRef.current = ''
      setInputSearchText('')
      inputAdapter.focus()
      return
    }

    if (ctx.triggerInfo?.type === 'input' && !isInputQueryAnchorAllowed(text, queryAnchor)) {
      closePanel('input_prefix_invalid')
      return
    }

    if (inputTriggerSymbol && text.slice(queryAnchor, queryAnchor + inputTriggerSymbol.length) !== inputTriggerSymbol) {
      closePanel('input_trigger_removed')
      return
    }

    const nextSearchText =
      ctx.triggerInfo?.type === 'button' && ctx.consumeQueryOnDismiss
        ? hasSelectedText
          ? ''
          : (getButtonTrackedSearchText(text, queryAnchor, cursorOffset, leftoverSuffixRef.current) ?? '')
        : text.slice(queryAnchor, cursorOffset)
    if (ctx.triggerInfo?.type === 'input' && isInputQueryTerminated(nextSearchText)) {
      closePanel('input_query_terminated')
      return
    }

    if (ctx.triggerInfo?.type === 'input' && isInputQueryRestarted(nextSearchText, inputTriggerSymbol)) {
      closePanel('input_trigger_restarted')
      return
    }

    if (ctx.triggerInfo?.type === 'input' && !isInputQueryCursorAtEnd(text, cursorOffset)) {
      closePanel('input_cursor_invalid')
      return
    }

    setInputSearchText(
      getTrackedInputSearchText({
        triggerType: ctx.triggerInfo?.type,
        inputSearchText: nextSearchText,
        initialSearchText: ctx.initialSearchText
      })
    )
    inputAdapter.focus()

    return inputAdapter.subscribeInput?.((event) => {
      if (event?.isComposing) return
      if (event?.cause === 'state-sync') return
      updateSearchFromInput()
    })
  }, [
    ctx.isVisible,
    ctx.queryAnchor,
    ctx.symbol,
    ctx.initialSearchText,
    ctx.triggerInfo?.originalText,
    ctx.triggerInfo?.position,
    ctx.triggerInfo?.type,
    ctx.trackInputQuery,
    ctx.consumeQueryOnDismiss,
    closePanel,
    inputAdapter,
    inputTriggerSymbol,
    isTrackedInputPanel,
    updateSearchFromInput
  ])

  useLayoutEffect(() => {
    if (!ctx.isVisible) return
    // Snapshot only while visible so a resume keystroke cannot widen dismiss consumption.
    consumableSearchQueryRef.current = activeSearchQuery
  }, [activeSearchQuery, ctx.isVisible])

  useEffect(() => {
    if (ctx.isVisible) return

    if (ctx.consumeQueryOnDismiss) {
      consumeInputQueryOnce()
    }

    const timer = setTimeout(() => {
      setInputSearchText('')
      queryAnchorRef.current = undefined
      leftoverSuffixRef.current = ''
      consumableSearchQueryRef.current = ''
      openingSelectionRef.current = undefined
      inputTriggerConsumedRef.current = false
      inputQueryConsumedRef.current = false
      prevPanelGenerationRef.current = undefined
    }, 200)

    return () => clearTimeout(timer)
  }, [consumeInputQueryOnce, ctx.consumeQueryOnDismiss, ctx.isVisible])

  // Scroll when refreshes move the selection, not when extra rows replace the old footer index.
  useLayoutEffect(() => {
    scrollToActiveRow(activeIndex)
  }, [activeIndex])

  const panelGeneration = getPanelGeneration()

  useLayoutEffect(() => {
    // Re-register per panel generation so panel_replaced updates the provider's generation-gated key dispatch.
    if (!isPanelVisible || panelGeneration < 0) return
    return registerKeyDownHandler(handlePanelKeyDown)
  }, [isPanelVisible, panelGeneration, registerKeyDownHandler, handlePanelKeyDown])

  useEffect(() => {
    if (!isPanelVisible) return

    const handleGlobalEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      handlePanelKeyDown(event)
    }

    window.addEventListener('keydown', handleGlobalEscape, true)
    return () => window.removeEventListener('keydown', handleGlobalEscape, true)
  }, [handlePanelKeyDown, isPanelVisible])

  useEffect(() => {
    if (!ctx.isVisible) {
      setIsAssistiveKeyPressed(false)
      return
    }

    const handleAssistiveKeyUp = (event: KeyboardEvent) => {
      if (isMac ? event.key === 'Meta' || !event.metaKey : event.key === 'Control' || !event.ctrlKey) {
        setIsAssistiveKeyPressed(false)
      }
    }
    const resetAssistiveKey = () => setIsAssistiveKeyPressed(false)

    window.addEventListener('keyup', handleAssistiveKeyUp)
    window.addEventListener('blur', resetAssistiveKey)
    document.addEventListener('visibilitychange', resetAssistiveKey)

    return () => {
      window.removeEventListener('keyup', handleAssistiveKeyUp)
      window.removeEventListener('blur', resetAssistiveKey)
      document.removeEventListener('visibilitychange', resetAssistiveKey)
    }
  }, [ctx.isVisible])

  useEffect(() => {
    if (!ctx.isVisible) return
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement
      if (target.closest('#inputbar')) return
      if (bodyRef.current && !bodyRef.current.contains(target)) {
        handleClose('outsideclick')
      }
    }

    window.addEventListener('click', handleClickOutside, true)

    return () => {
      window.removeEventListener('click', handleClickOutside, true)
    }
  }, [ctx.isVisible, handleClose])

  const [isCompactFooter, setIsCompactFooter] = useState(false)
  const [measuredChromeHeight, setMeasuredChromeHeight] = useState<number | null>(null)
  const [measuredEmptyStateHeight, setMeasuredEmptyStateHeight] = useState(0)

  useEffect(() => {
    if (!isPanelPresent || !footerRef.current || !bodyRef.current) {
      setMeasuredChromeHeight(null)
      return
    }

    const footerElement = footerRef.current
    const bodyElement = bodyRef.current
    const updateFooterMetrics = () => {
      const width = footerElement.clientWidth
      setIsCompactFooter(width > 0 && width <= 620)
      const nextChromeHeight =
        (fill || ctx.readOnly) && footerElement.clientHeight > 0
          ? footerElement.clientHeight +
            (readOnlyHeaderRef.current?.clientHeight ?? 0) +
            getQuickPanelBodyVerticalSpace(getComputedStyle(bodyElement))
          : null
      setMeasuredChromeHeight((prev) => (prev === nextChromeHeight ? prev : nextChromeHeight))
    }

    updateFooterMetrics()
    if (typeof ResizeObserver === 'undefined') return

    const resizeObserver = new ResizeObserver(updateFooterMetrics)
    resizeObserver.observe(footerElement)
    resizeObserver.observe(bodyElement)
    if (readOnlyHeaderRef.current) resizeObserver.observe(readOnlyHeaderRef.current)

    return () => resizeObserver.disconnect()
  }, [ctx.readOnly, fill, footerActions.length, isPanelPresent])

  // Fill (home placement) measures the available height above the input against the dock layer.
  // Docked composers keep the original fixed height and skip this cap.
  useEffect(() => {
    if (!isPanelPresent || !ctx.fillToAvailableHeight) {
      setAvailableHeight(null)
      return
    }
    const panel = panelRef.current
    if (!panel) return

    const dockEl = panel.closest('[data-composer-dock-layer]')
    if (!dockEl) {
      setAvailableHeight(null)
      return
    }

    // The panel bottom is anchored above the input by -top-1 -translate-y-full,
    // so it stays stable while the panel height changes.
    const syncPlacementMetrics = () => {
      const panelBottom = panel.getBoundingClientRect().bottom
      const dockTop = dockEl.getBoundingClientRect().top
      const next = panelBottom - dockTop - QUICK_PANEL_SAFE_MARGIN
      setAvailableHeight((prev) => (prev === next ? prev : next))
    }

    syncPlacementMetrics()

    const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncPlacementMetrics)
    resizeObserver?.observe(dockEl)
    if (panel.parentElement) resizeObserver?.observe(panel.parentElement)

    window.addEventListener('resize', syncPlacementMetrics)

    return () => {
      resizeObserver?.disconnect()
      window.removeEventListener('resize', syncPlacementMetrics)
    }
  }, [isPanelPresent, ctx.fillToAvailableHeight])

  const hasSearchText = useMemo(() => activeSearchQuery.length > 0, [activeSearchQuery])
  // Collapse is based only on regular matches. Pinned-only results still count as no match.
  const visibleNonPinnedCount = useMemo(() => list.filter((item) => !item.alwaysVisible).length, [list])
  const collapsed = !ctx.manageListExternally && hasSearchText && visibleNonPinnedCount === 0
  useEffect(() => {
    if (!isPanelPresent || !collapsed || !emptyStateRef.current) {
      setMeasuredEmptyStateHeight(0)
      return
    }

    const emptyStateElement = emptyStateRef.current
    const updateEmptyStateHeight = () => {
      setMeasuredEmptyStateHeight((prev) =>
        prev === emptyStateElement.clientHeight ? prev : emptyStateElement.clientHeight
      )
    }

    updateEmptyStateHeight()
    if (typeof ResizeObserver === 'undefined') return

    const resizeObserver = new ResizeObserver(updateEmptyStateHeight)
    resizeObserver.observe(emptyStateElement)
    return () => resizeObserver.disconnect()
  }, [collapsed, isPanelPresent])
  // Read-only panels keep the original fixed height to avoid header offset changes.
  const fillEffective = fill && !ctx.readOnly
  const { panelMaxHeight, listHeight } = getQuickPanelHeights({
    isVisible: isPanelPresent,
    collapsed,
    readOnly: ctx.readOnly ?? false,
    pageSize: ctx.pageSize,
    itemCount: list.length,
    availableHeight,
    fill: fillEffective,
    chromeHeight: measuredChromeHeight ?? undefined,
    emptyStateHeight: measuredEmptyStateHeight
  })
  const listContentHeight = getQuickPanelListContentHeight(ctx.pageSize, list.length)
  // Home/fill constrains the body only when content overflows and the list shrinks.
  const constrainBody = fillEffective && !collapsed && ctx.isVisible && listHeight < listContentHeight

  const initialRect = useMemo(() => ({ width: 0, height: listHeight }), [listHeight])
  const scrollerStyle = useMemo<React.CSSProperties>(
    () => ({ pointerEvents: ctx.isVisible && isMouseOver ? 'auto' : 'none' }),
    [ctx.isVisible, isMouseOver]
  )

  const rowRenderer = useCallback(
    (item: QuickPanelListItem, itemIndex: number) => {
      if (!item) return null

      return (
        <QuickPanelRow
          className={classNames({
            focused: !ctx.readOnly && itemIndex === activeIndex,
            selected: !ctx.readOnly && item.isSelected,
            disabled: item.disabled
          })}
          active={!ctx.readOnly && itemIndex === activeIndex}
          keyboardActive={isKeyboardNavigating}
          dataId={item.id}
          hoverEnabled={isMouseOver}
          item={item}
          readOnly={ctx.readOnly}
          reserveIconSlot
          selected={!ctx.readOnly && item.isSelected}
          onSelect={() => handleItemAction(item, 'click')}
        />
      )
    },
    [activeIndex, ctx.readOnly, handleItemAction, isKeyboardNavigating, isMouseOver]
  )

  return (
    <div
      ref={panelRef}
      style={{ maxHeight: panelMaxHeight }}
      className={classNames(
        '-top-1 -translate-y-full absolute right-2 left-2 flex origin-bottom flex-col justify-end',
        ctx.isVisible ? 'overflow-visible' : 'overflow-hidden',
        ctx.isVisible && 'visible',
        ctx.isVisible ? 'pointer-events-auto' : 'pointer-events-none'
      )}
      inert={!ctx.isVisible}
      data-testid="quick-panel">
      <div
        ref={bodyRef}
        data-slot="quick-panel-content"
        data-testid="quick-panel-body"
        style={constrainBody ? { height: panelMaxHeight } : undefined}
        className={classNames(
          'relative isolate overflow-hidden rounded-xl bg-popover py-1.25 text-popover-foreground transition-[translate,opacity] [border:0.5px_solid_var(--border)] motion-reduce:translate-y-0 motion-reduce:transition-none',
          constrainBody && 'flex flex-col justify-end',
          ctx.isVisible
            ? 'translate-y-0 opacity-100 shadow-none duration-[140ms,200ms] ease-[cubic-bezier(0.16,1,0.3,1),ease-out]'
            : 'translate-y-2 opacity-0 shadow-none duration-[80ms,100ms] ease-[cubic-bezier(0.4,0,1,1),ease-out] [transition-delay:0ms,80ms]'
        )}
        onKeyDown={handlePanelKeyDown}
        onKeyUp={handlePanelKeyUp}
        onMouseMove={handlePanelMouseMove}>
        {ctx.readOnly ? (
          <QuickPanelReadOnlyHeader
            containerRef={readOnlyHeaderRef}
            title={ctx.title}
            onClose={() => handleClose('click')}
          />
        ) : null}
        {collapsed ? (
          <div ref={emptyStateRef} className="p-4 text-center text-[13px] text-muted-foreground">
            {ctx.isLoading ? (
              <span role="status" className="flex items-center justify-center gap-1.5">
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
                {t('common.loading', 'Loading...')}
              </span>
            ) : (
              t('settings.quickPanel.noResult', 'No results')
            )}
          </div>
        ) : null}
        {!collapsed ? (
          <div className="relative shrink-0" data-testid="quick-panel-list-region" style={{ height: listHeight }}>
            {/* The closed viewport measures zero. Seed the fixed-height rows on open
                so they render before the first resize notification. */}
            <DynamicVirtualList
              ref={listRef}
              list={list}
              size={listHeight}
              enabled={listHeight > 0}
              initialRect={initialRect}
              itemContainerStyle={ITEM_STYLE}
              estimateSize={estimateSize}
              paddingStart={QUICK_PANEL_LIST_PADDING}
              paddingEnd={QUICK_PANEL_LIST_PADDING}
              scrollPaddingStart={QUICK_PANEL_LIST_PADDING}
              scrollPaddingEnd={QUICK_PANEL_LIST_PADDING}
              overscan={5}
              scrollerStyle={scrollerStyle}>
              {rowRenderer}
            </DynamicVirtualList>
          </div>
        ) : null}
        {!ctx.readOnly || footerActions.length > 0 ? (
          <MemoizedQuickPanelFooter
            actions={footerActions}
            activeActionId={footerActions[activeIndex - list.length]?.id}
            compact={isCompactFooter}
            containerRef={footerRef}
            title={ctx.footerTitle ?? (ctx.readOnly ? undefined : ctx.title)}
            assistiveKey={ASSISTIVE_KEY}
            assistiveKeyActive={isAssistiveKeyPressed}
            showPageHint
            confirmLabel={ctx.multiple ? t('settings.quickPanel.multiple') : undefined}
            onAction={selectFooterAction}
            onActionFocus={focusFooterAction}
          />
        ) : null}
      </div>
    </div>
  )
})

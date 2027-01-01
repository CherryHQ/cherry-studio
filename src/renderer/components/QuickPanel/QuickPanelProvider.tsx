import React, {
  createContext,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'

import type {
  QuickPanelCallBackOptions,
  QuickPanelCloseAction,
  QuickPanelContextType,
  QuickPanelFilterFn,
  QuickPanelFooterAction,
  QuickPanelKeyDownEvent,
  QuickPanelKeyDownHandler,
  QuickPanelListItem,
  QuickPanelOpenOptions,
  QuickPanelSortFn,
  QuickPanelTriggerInfo
} from './types'
const QuickPanelContext = createContext<QuickPanelContextType | null>(null)

// Tool data depends on which panel is open, never on the list it publishes.
type QuickPanelSession = Pick<
  QuickPanelContextType,
  | 'isVisible'
  | 'symbol'
  | 'queryAnchor'
  | 'triggerInfo'
  | 'parentPanel'
  | 'initialSearchText'
  | 'open'
  | 'updateList'
  | 'setFillToAvailableHeight'
> & {
  /** Event handlers need the latest committed list and actions, including during a deferred open. */
  getSnapshot: () => QuickPanelContextType
}

export const QuickPanelSessionContext = createContext<QuickPanelSession | null>(null)

type RegisteredKeyDownHandler = {
  generation: number
  handler: QuickPanelKeyDownHandler
}

export const QuickPanelProvider: React.FC<React.PropsWithChildren> = ({ children }) => {
  const [isVisible, setIsVisible] = useState(false)
  const [symbol, setSymbol] = useState<string>('')

  const [isLoading, setIsLoading] = useState(false)
  const [list, setList] = useState<QuickPanelListItem[]>([])
  const [footerActions, setFooterActions] = useState<QuickPanelFooterAction[]>([])
  const [{ title, footerTitle }, setTitles] = useState<Pick<QuickPanelOpenOptions, 'title' | 'footerTitle'>>({})
  const [defaultIndex, setDefaultIndex] = useState<number>(-1)
  const [pageSize, setPageSize] = useState<number>(7)
  const [multiple, setMultiple] = useState<boolean>(false)
  const [readOnly, setReadOnly] = useState<boolean>(false)
  const [manageListExternally, setManageListExternally] = useState<boolean>(false)
  const [triggerInfo, setTriggerInfo] = useState<QuickPanelTriggerInfo | undefined>()
  const [queryAnchor, setQueryAnchor] = useState<number | undefined>()
  const [trackInputQuery, setTrackInputQuery] = useState<boolean>(false)
  const [consumeQueryOnDismiss, setConsumeQueryOnDismiss] = useState<boolean>(false)
  const [initialSearchText, setInitialSearchText] = useState<string | undefined>()
  const [parentPanel, setParentPanel] = useState<QuickPanelOpenOptions | undefined>()
  const [filterFn, setFilterFn] = useState<QuickPanelFilterFn | undefined>()
  const [sortFn, setSortFn] = useState<QuickPanelSortFn | undefined>()
  const [onClose, setOnClose] = useState<((Options: Partial<QuickPanelCallBackOptions>) => void) | undefined>()
  const [beforeAction, setBeforeAction] = useState<((Options: QuickPanelCallBackOptions) => void) | undefined>()
  const [afterAction, setAfterAction] = useState<((Options: QuickPanelCallBackOptions) => void) | undefined>()
  const [lastCloseAction, setLastCloseAction] = useState<QuickPanelCloseAction | undefined>(undefined)
  const [fillToAvailableHeight, setFillToAvailableHeight] = useState(false)

  const clearTimer = useRef<number | null>(null)
  const keyDownHandlerRef = useRef<RegisteredKeyDownHandler | undefined>(undefined)
  const isMountedRef = useRef(true)
  const isVisibleRef = useRef(isVisible)
  const contextRef = useRef<QuickPanelContextType | null>(null)
  const panelGenerationRef = useRef(0)
  const generatedItemIdsRef = useRef(new WeakMap<QuickPanelListItem, string>())
  const generatedItemIdCounterRef = useRef(0)

  isVisibleRef.current = isVisible

  const ensureListItemIds = useCallback((items: QuickPanelListItem[]) => {
    const usedIds = new Set<string>()

    return items.map((item, index) => {
      if (item.id && !usedIds.has(item.id)) {
        usedIds.add(item.id)
        return item
      }

      let id = generatedItemIdsRef.current.get(item)
      if (!id || usedIds.has(id)) {
        id = `quick-panel-item-${panelGenerationRef.current}-${index}-${generatedItemIdCounterRef.current}`
        generatedItemIdCounterRef.current += 1
        generatedItemIdsRef.current.set(item, id)
      }

      usedIds.add(id)
      return { ...item, id }
    })
  }, [])

  // 添加更新item选中状态的方法
  const updateItemSelection = useCallback((targetItem: QuickPanelListItem, isSelected: boolean) => {
    setList((prevList) => {
      // 先尝试引用匹配（快速路径）
      const refIndex = prevList.findIndex((item) => item === targetItem)
      if (refIndex !== -1) {
        return prevList.map((item, idx) => (idx === refIndex ? { ...item, isSelected } : item))
      }

      if (!targetItem.id) return prevList

      return prevList.map((item) => (item.id === targetItem.id ? { ...item, isSelected } : item))
    })
  }, [])

  // 添加更新整个列表的方法
  const updateList = useCallback<QuickPanelContextType['updateList']>(
    (newList, options) => {
      setIsLoading(Boolean(options?.isLoading))
      setList(ensureListItemIds(newList))
    },
    [ensureListItemIds]
  )

  const updateFooterActions = useCallback((actions: QuickPanelFooterAction[]) => {
    setFooterActions((previous) =>
      previous.length === actions.length && previous.every((action, i) => action === actions[i]) ? previous : actions
    )
  }, [])

  const clearPanelState = useCallback(() => {
    setIsLoading(false)
    setList([])
    setFooterActions([])
    setOnClose(undefined)
    setBeforeAction(undefined)
    setAfterAction(undefined)
    setFilterFn(undefined)
    setSortFn(undefined)
    setTitles({})
    setSymbol('')
    setDefaultIndex(-1)
    setTriggerInfo(undefined)
    setQueryAnchor(undefined)
    setTrackInputQuery(false)
    setConsumeQueryOnDismiss(false)
    setInitialSearchText(undefined)
    setParentPanel(undefined)
    setManageListExternally(false)
    setReadOnly(false)
  }, [])

  const open = useCallback(
    (options: QuickPanelOpenOptions) => {
      if (clearTimer.current) {
        window.clearTimeout(clearTimer.current)
        clearTimer.current = null
      }

      panelGenerationRef.current += 1
      setLastCloseAction(undefined)
      setTitles({ title: options.title, footerTitle: options.footerTitle })
      setIsLoading(Boolean(options.isLoading))
      setList(ensureListItemIds(options.list))
      setFooterActions(options.footerActions ?? [])
      const nextDefaultIndex = typeof options.defaultIndex === 'number' ? Math.max(-1, options.defaultIndex) : -1
      setDefaultIndex(nextDefaultIndex)
      setPageSize(options.pageSize ?? 7)
      setMultiple(options.multiple ?? false)
      setReadOnly(options.readOnly ?? false)
      setManageListExternally(options.manageListExternally ?? false)
      setSymbol(options.symbol)
      setTriggerInfo(options.triggerInfo)
      setQueryAnchor(options.queryAnchor ?? options.triggerInfo?.position)
      setTrackInputQuery(options.trackInputQuery ?? false)
      setConsumeQueryOnDismiss(options.consumeQueryOnDismiss ?? false)
      setInitialSearchText(options.initialSearchText)
      setParentPanel(options.parentPanel)

      setOnClose(() => options.onClose)
      setBeforeAction(() => options.beforeAction)
      setAfterAction(() => options.afterAction)
      setFilterFn(() => options.filterFn)
      setSortFn(() => options.sortFn)

      // dispatchKeyDown is imperative and can run before React commits this state update.
      isVisibleRef.current = true
      setIsVisible(true)
    },
    [ensureListItemIds]
  )

  const close = useCallback(
    (action?: QuickPanelCloseAction, searchText?: string) => {
      if (!isMountedRef.current) return

      panelGenerationRef.current += 1
      // Keep imperative key dispatch in sync with close before React commits.
      isVisibleRef.current = false
      setIsVisible(false)
      setLastCloseAction(action)
      onClose?.({ action, searchText, item: {} as QuickPanelListItem, context: contextRef.current! })

      clearTimer.current = window.setTimeout(() => {
        clearTimer.current = null
        if (!isMountedRef.current) return

        clearPanelState()
      }, 200)
    },
    [clearPanelState, onClose]
  )

  useEffect(() => {
    isMountedRef.current = true

    return () => {
      isMountedRef.current = false
      if (clearTimer.current) {
        window.clearTimeout(clearTimer.current)
        clearTimer.current = null
        clearPanelState()
      }
    }
  }, [clearPanelState])

  const registerKeyDownHandler = useCallback((handler: QuickPanelKeyDownHandler | undefined) => {
    const registeredHandler = handler ? { generation: panelGenerationRef.current, handler } : undefined
    keyDownHandlerRef.current = registeredHandler

    return () => {
      if (keyDownHandlerRef.current === registeredHandler) {
        keyDownHandlerRef.current = undefined
      }
    }
  }, [])

  const dispatchKeyDown = useCallback((event: QuickPanelKeyDownEvent) => {
    if (!isVisibleRef.current) return false
    const registeredHandler = keyDownHandlerRef.current
    if (!registeredHandler || registeredHandler.generation !== panelGenerationRef.current) return false
    return registeredHandler.handler(event)
  }, [])

  const getPanelGeneration = useCallback(() => panelGenerationRef.current, [])

  const value = useMemo(
    () => ({
      open,
      close,
      updateItemSelection,
      updateList,
      updateFooterActions,

      isVisible,
      symbol,

      list,
      isLoading,
      footerActions,
      title,
      footerTitle,
      defaultIndex,
      pageSize,
      multiple,
      readOnly,
      manageListExternally,
      triggerInfo,
      queryAnchor,
      trackInputQuery,
      consumeQueryOnDismiss,
      initialSearchText,
      parentPanel,
      lastCloseAction,
      filterFn,
      sortFn,
      fillToAvailableHeight,
      setFillToAvailableHeight,
      dispatchKeyDown,
      getPanelGeneration,
      registerKeyDownHandler,
      onClose,
      beforeAction,
      afterAction
    }),
    [
      open,
      close,
      updateItemSelection,
      updateList,
      updateFooterActions,
      dispatchKeyDown,
      getPanelGeneration,
      registerKeyDownHandler,
      isVisible,
      symbol,
      list,
      isLoading,
      footerActions,
      title,
      footerTitle,
      defaultIndex,
      pageSize,
      multiple,
      readOnly,
      manageListExternally,
      triggerInfo,
      queryAnchor,
      trackInputQuery,
      consumeQueryOnDismiss,
      initialSearchText,
      parentPanel,
      lastCloseAction,
      filterFn,
      sortFn,
      fillToAvailableHeight,
      onClose,
      beforeAction,
      afterAction
    ]
  )

  useLayoutEffect(() => {
    contextRef.current = value
  }, [value])
  const getSnapshot = useCallback(() => contextRef.current!, [])
  const inactive = useMemo(
    () => ({ isVisible: false, symbol: '', getSnapshot, open, updateList, setFillToAvailableHeight }),
    [getSnapshot, open, updateList]
  )
  const session = useMemo(
    () =>
      isVisible
        ? { ...inactive, isVisible, symbol, queryAnchor, triggerInfo, parentPanel, initialSearchText }
        : inactive,
    [inactive, isVisible, symbol, queryAnchor, triggerInfo, parentPanel, initialSearchText]
  )

  // Let the view paint its existing items before enabling data sources. A switch or
  // dismissal must retire the previous session immediately so it can't publish stale items.
  const isDeferredVisible = useDeferredValue(isVisible)
  const shouldDeferOpen = !isDeferredVisible && triggerInfo?.type === 'button' && !parentPanel
  return (
    <QuickPanelContext value={value}>
      <QuickPanelSessionContext value={shouldDeferOpen ? inactive : session}>{children}</QuickPanelSessionContext>
    </QuickPanelContext>
  )
}

export { QuickPanelContext }

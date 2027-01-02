import { useCallback, useEffect, useRef, useState } from 'react'

import { loggerService } from '@logger'
import type { Tab } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { paintingDraftTransferService } from '@renderer/services/PaintingDraftTransferService'
import { IpcChannel } from '@shared/IpcChannel'

import { applyHorizontalRubberBandTranslateX } from './tabDragRubberBand'

const logger = loggerService.withContext('useTabDrag')

const DRAG_THRESHOLD = 5
const DETACH_THRESHOLD = 30
const TAB_DRAG_SAFE_INSET = 16

type DragMode = 'pending' | 'reorder' | 'detach'
type HorizontalRect = Pick<DOMRectReadOnly, 'left' | 'width'>

const getElementLayoutRect = (element: HTMLElement): HorizontalRect => {
  const rect = element.getBoundingClientRect()
  const translateX = Number.parseFloat(element.style.transform.match(/translateX\(([-\d.]+)px\)/)?.[1] ?? '0')

  return { left: rect.left - translateX, width: rect.width }
}

const measureTabStrip = (strip: HTMLElement | null, insetElement: HTMLElement | null) => {
  if (!strip) return null
  const rect = strip.getBoundingClientRect()
  const style = window.getComputedStyle(strip)
  const gap = Number.parseFloat(style.columnGap) || 0
  return {
    rect,
    gap,
    leftInsetWidth: Number.parseFloat(style.paddingLeft) || 0,
    rightInsetWidth: insetElement ? Math.max(0, rect.right - insetElement.getBoundingClientRect().left) + gap : 0
  }
}

interface DragState {
  tabId: string
  mode: DragMode
  insertIndex: number
}

interface DragRuntimeState {
  pointerId: number
  startX: number
  startY: number
  currentX: number
  tabType: 'pinned' | 'normal'
  detachedCreated: boolean
  tabClosed: boolean
  detachPosition?: { x: number; y: number }
  released?: boolean
  originalRects: Map<string, HorizontalRect>
  strip: ReturnType<typeof measureTabStrip>
  pinnedGap: number
  grabOffsetX: number
  grabOffsetY: number
}

interface UseTabDragOptions {
  pinnedTabs: Tab[]
  normalTabs: Tab[]
  normalReorderStartIndex?: number
  canDetach: boolean
  reorderTabs: (type: 'pinned' | 'normal', oldIndex: number, newIndex: number) => void
  closeTab: (id: string) => void
  setActiveTab: (id: string) => void
}

export interface UseTabDragReturn {
  tabBarRef: React.RefObject<HTMLDivElement | null>
  tabListRef: React.RefObject<HTMLDivElement | null>
  rightInsetRef: React.RefObject<HTMLButtonElement | null>
  tabRefs: React.MutableRefObject<Map<string, HTMLButtonElement>>
  noTransition: boolean
  getTranslateX: (tabId: string, tabType: 'pinned' | 'normal') => number
  handlePointerDown: (e: React.PointerEvent, tab: Tab, tabType: 'pinned' | 'normal') => void
  handleTabClick: (tabId: string) => boolean
  isDragging: (tabId: string) => boolean
  isGhost: (tabId: string) => boolean
}

export function useTabDrag({
  pinnedTabs,
  normalTabs,
  normalReorderStartIndex = 0,
  canDetach,
  reorderTabs,
  closeTab,
  setActiveTab
}: UseTabDragOptions): UseTabDragReturn {
  // Drag render state
  const [dragState, setDragState] = useState<DragState | null>(null)

  // Prevent animation flicker after reorder (disable transition for one frame)
  const [settling, setSettling] = useState(false)

  // High-frequency data (does not trigger re-render)
  const dragRef = useRef<DragRuntimeState>({
    pointerId: 0,
    startX: 0,
    startY: 0,
    currentX: 0,
    tabType: 'normal',
    detachedCreated: false,
    tabClosed: false,
    originalRects: new Map<string, HorizontalRect>(),
    strip: null,
    pinnedGap: 0,
    grabOffsetX: 0,
    grabOffsetY: 0
  })

  // Prevent onClick from firing after drag ends
  const didDragRef = useRef(false)

  const tabBarRef = useRef<HTMLDivElement>(null)
  const tabListRef = useRef<HTMLDivElement>(null)
  const rightInsetRef = useRef<HTMLButtonElement>(null)
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const rafId = useRef<number | null>(null)

  // settling recovery
  useEffect(() => {
    if (settling) {
      const id = requestAnimationFrame(() => setSettling(false))
      return () => cancelAnimationFrame(id)
    }
    return undefined
  }, [settling])

  // Calculate insert index using original positions (skip the dragged tab)
  const calculateInsertIndex = useCallback(
    (clientX: number, dragTabId: string): number => {
      const list = dragRef.current.tabType === 'pinned' ? pinnedTabs : normalTabs
      const startIndex = dragRef.current.tabType === 'normal' ? normalReorderStartIndex : 0
      const rects = dragRef.current.originalRects
      for (let i = startIndex; i < list.length; i++) {
        if (list[i].id === dragTabId) continue
        const rect = rects.get(list[i].id)
        if (rect && clientX < rect.left + rect.width / 2) {
          return i
        }
      }
      return list.length
    },
    [normalTabs, normalReorderStartIndex, pinnedTabs]
  )

  // Calculate translateX for each tab
  const getTranslateX = useCallback(
    (tabId: string, tabType: 'pinned' | 'normal'): number => {
      if (!dragState || dragState.mode !== 'reorder' || dragRef.current.tabType !== tabType) return 0

      const list = tabType === 'pinned' ? pinnedTabs : normalTabs
      const draggedIndex = list.findIndex((t) => t.id === dragState.tabId)
      const currentIndex = list.findIndex((t) => t.id === tabId)
      const { insertIndex } = dragState

      if (tabId === dragState.tabId) {
        const translateX = dragRef.current.currentX - dragRef.current.startX
        const draggedRect = dragRef.current.originalRects.get(tabId)
        const { strip } = dragRef.current

        if (!draggedRect || !strip) {
          return translateX
        }

        return applyHorizontalRubberBandTranslateX(translateX, draggedRect, strip.rect, {
          physicalLeftInset: strip.leftInsetWidth,
          physicalRightInset: strip.rightInsetWidth,
          leftInset: TAB_DRAG_SAFE_INSET,
          rightInset: TAB_DRAG_SAFE_INSET
        })
      }

      const draggedRect = dragRef.current.originalRects.get(dragState.tabId)
      if (!draggedRect) return 0
      const { pinnedGap, strip } = dragRef.current
      const draggedWidth = draggedRect.width + (tabType === 'pinned' ? pinnedGap : (strip?.gap ?? 0))

      if (draggedIndex < insertIndex) {
        if (currentIndex > draggedIndex && currentIndex < insertIndex) return -draggedWidth
      } else if (draggedIndex > insertIndex) {
        if (currentIndex >= insertIndex && currentIndex < draggedIndex) return draggedWidth
      }

      return 0
    },
    [dragState, pinnedTabs, normalTabs]
  )

  // pointerdown
  const handlePointerDown = useCallback(
    (e: React.PointerEvent, tab: Tab, tabType: 'pinned' | 'normal') => {
      if (e.button !== 0) return
      if ((e.target as HTMLElement).closest('[role="button"]')) return

      const list = tabType === 'pinned' ? pinnedTabs : normalTabs
      const index = list.findIndex((t) => t.id === tab.id)

      const target = e.currentTarget as HTMLElement
      const pinnedGroup = tabType === 'pinned' ? target.parentElement : null
      target.setPointerCapture(e.pointerId)

      // Store original positions of all tabs
      const originalRects = new Map<string, HorizontalRect>()
      for (const t of list) {
        const el = tabRefs.current.get(t.id)
        if (el) {
          const rect = el.getBoundingClientRect()
          originalRects.set(t.id, { left: rect.left, width: rect.width })
        }
      }

      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        currentX: e.clientX,
        tabType,
        detachedCreated: false,
        tabClosed: false,
        originalRects,
        strip: measureTabStrip(tabListRef.current, rightInsetRef.current),
        pinnedGap: pinnedGroup ? Number.parseFloat(window.getComputedStyle(pinnedGroup).columnGap) || 0 : 0,
        grabOffsetX: e.screenX - window.screenX,
        grabOffsetY: e.screenY - window.screenY
      }

      didDragRef.current = false
      setDragState({ tabId: tab.id, mode: 'pending', insertIndex: index })
    },
    [pinnedTabs, normalTabs]
  )

  // onClick debounce: prevent selection after drag ends
  const handleTabClick = useCallback(
    (tabId: string) => {
      if (didDragRef.current) {
        didDragRef.current = false
        return false
      }
      setActiveTab(tabId)
      return true
    },
    [setActiveTab]
  )

  useEffect(() => {
    if (!dragState) return

    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== dragRef.current.pointerId) return

      dragRef.current.currentX = e.clientX
      // Refresh live geometry so resizing and sticky-button changes do not leave stale drag bounds.
      dragRef.current.strip = measureTabStrip(tabListRef.current, rightInsetRef.current)
      const draggedElement = tabRefs.current.get(dragState.tabId)
      if (draggedElement) {
        dragRef.current.originalRects.set(dragState.tabId, getElementLayoutRect(draggedElement))
      }
      const deltaX = e.clientX - dragRef.current.startX
      const deltaY = e.clientY - dragRef.current.startY

      const tabBarRect = tabBarRef.current?.getBoundingClientRect()
      if (!tabBarRect) return

      const isOutsideTabBar =
        e.clientY < tabBarRect.top - DETACH_THRESHOLD || e.clientY > tabBarRect.bottom + DETACH_THRESHOLD

      if (dragState.mode === 'pending') {
        if (canDetach && isOutsideTabBar && Math.abs(deltaY) > DETACH_THRESHOLD) {
          setDragState((prev) => (prev ? { ...prev, mode: 'detach' } : null))
        } else if (Math.abs(deltaX) > DRAG_THRESHOLD) {
          setDragState((prev) => (prev ? { ...prev, mode: 'reorder' } : null))
        }
      } else if (dragState.mode === 'reorder') {
        if (canDetach && isOutsideTabBar) {
          setDragState((prev) => (prev ? { ...prev, mode: 'detach' } : null))
        } else if (rafId.current === null) {
          rafId.current = requestAnimationFrame(() => {
            const newInsertIndex = calculateInsertIndex(dragRef.current.currentX, dragState.tabId)
            setDragState((prev) => (prev ? { ...prev, insertIndex: newInsertIndex } : null))
            rafId.current = null
          })
        }
      }

      // Detach mode: create/move window
      if (canDetach && (dragState.mode === 'detach' || (isOutsideTabBar && Math.abs(deltaY) > DETACH_THRESHOLD))) {
        dragRef.current.detachPosition = { x: e.screenX - 400, y: e.screenY - 20 }
        if (!dragRef.current.detachedCreated) {
          const allTabs = [...pinnedTabs, ...normalTabs]
          const tab = allTabs.find((t) => t.id === dragState.tabId)
          if (tab) {
            const drag = dragRef.current
            void paintingDraftTransferService
              .snapshot(tab)
              .then((transfer) =>
                ipcApi.request('tab.detach', {
                  ...transfer,
                  ...drag.detachPosition
                })
              )
              .then(() => {
                closeTab(tab.id)
                drag.tabClosed = true
                window.electron.ipcRenderer.send(IpcChannel.Tab_MoveWindow, { tabId: tab.id, ...drag.detachPosition })
                if (drag.released) void ipcApi.request('tab.drag_end')
              })
              .catch((error) => {
                logger.error('Tab detach failed', error)
                if (dragRef.current === drag) setDragState(null)
              })
            dragRef.current.detachedCreated = true
            didDragRef.current = true
          }
        } else if (!dragRef.current.tabClosed) {
          // Tab has been unmounted by closeTab, only update reorder state when not closed
        } else if (rafId.current === null) {
          // Tab has been closed, only need to move the new window
          rafId.current = requestAnimationFrame(() => {
            window.electron.ipcRenderer.send(IpcChannel.Tab_MoveWindow, {
              tabId: dragState.tabId,
              x: e.screenX - 400,
              y: e.screenY - 20
            })
            rafId.current = null
          })
        }
      }
    }

    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== dragRef.current.pointerId) return

      const el = tabRefs.current.get(dragState.tabId)
      if (el) {
        try {
          el.releasePointerCapture(dragRef.current.pointerId)
        } catch {
          // Element may have been unmounted
        }
      }

      // `dragState.mode` lags behind (setState flushes after the pointer events), so
      // key off the ref that the detach branch sets synchronously.
      const detaching = dragState.mode === 'detach' || dragRef.current.detachedCreated
      if (detaching) {
        const drag = dragRef.current
        drag.detachPosition = { x: e.screenX - 400, y: e.screenY - 20 }
        drag.released = true
        // A pending attachment read has no destination window to move yet.
        if (drag.tabClosed) {
          window.electron.ipcRenderer.send(IpcChannel.Tab_MoveWindow, {
            tabId: dragState.tabId,
            ...drag.detachPosition
          })
          void ipcApi.request('tab.drag_end')
        }
      } else if (dragState.mode === 'reorder') {
        didDragRef.current = true
        const list = dragRef.current.tabType === 'pinned' ? pinnedTabs : normalTabs
        const oldIndex = list.findIndex((t) => t.id === dragState.tabId)
        if (oldIndex !== -1 && oldIndex !== dragState.insertIndex) {
          const insertIndex =
            dragRef.current.tabType === 'normal'
              ? Math.max(normalReorderStartIndex, dragState.insertIndex)
              : dragState.insertIndex
          const adjustedIndex = oldIndex < insertIndex ? insertIndex - 1 : insertIndex
          if (oldIndex !== adjustedIndex) {
            setSettling(true)
            reorderTabs(dragRef.current.tabType, oldIndex, adjustedIndex)
          }
        }
      }

      if (rafId.current !== null) {
        cancelAnimationFrame(rafId.current)
        rafId.current = null
      }
      setDragState(null)
    }

    document.addEventListener('pointermove', onMove)
    document.addEventListener('pointerup', onUp)
    return () => {
      document.removeEventListener('pointermove', onMove)
      document.removeEventListener('pointerup', onUp)
      if (rafId.current !== null) {
        cancelAnimationFrame(rafId.current)
        rafId.current = null
      }
    }
  }, [
    dragState,
    pinnedTabs,
    normalTabs,
    normalReorderStartIndex,
    canDetach,
    calculateInsertIndex,
    reorderTabs,
    closeTab
  ])

  return {
    tabBarRef,
    tabListRef,
    rightInsetRef,
    tabRefs,
    noTransition: settling,
    getTranslateX,
    handlePointerDown,
    handleTabClick,
    isDragging: (tabId) => dragState?.tabId === tabId && dragState?.mode === 'reorder',
    isGhost: (tabId) => dragState?.tabId === tabId && dragState?.mode === 'detach'
  }
}

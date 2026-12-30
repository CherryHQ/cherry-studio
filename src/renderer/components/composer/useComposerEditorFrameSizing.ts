import type {
  CSSProperties,
  Dispatch,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  RefObject,
  SetStateAction,
  TransitionEvent as ReactTransitionEvent
} from 'react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { useResizeDrag } from '@renderer/hooks/useResizeDrag'
import type { useTimer } from '@renderer/hooks/useTimer'

import { useComposerContext, useComposerLayerActive } from './ComposerContext'
import { getCompactComposerEditorMinHeight, getComposerEditorMinHeight } from './composerSizing'

const COMPOSER_EDITOR_HEIGHT_TRANSITION_MS = 260
const COMPOSER_EDITOR_RESIZE_KEYBOARD_STEP = 16
const COMPOSER_EDITOR_AUTO_MAX_HEIGHT_RATIO = 0.5

type ComposerEditorFrameSizingOptions = {
  fontSize: number
  isExpanded: boolean
  onExpandedChange: (expanded: boolean) => void
  focusEditor: () => void
  setTimeoutTimer: ReturnType<typeof useTimer>['setTimeoutTimer']
}

type ComposerEditorContentStyle = CSSProperties & {
  '--composer-editor-padding': string
  '--composer-editor-min-height': string
  '--composer-editor-font-size': string
  '--composer-editor-line-height': string
}

interface ComposerEditorFrameSizingDeps {
  minHeight: number
  maxHeight: number
  autoMaxHeight: number
  isExpanded: boolean
  manualHeight: number | null
  requestedManualHeight: number | null
  onExpandedChange: (expanded: boolean) => void
  focusEditor: () => void
  setTimeoutTimer: ReturnType<typeof useTimer>['setTimeoutTimer']
  startResizing: (event: ReactMouseEvent) => void
  frameRef: RefObject<HTMLDivElement | null>
  animationFrameRef: RefObject<number | null>
  pendingExpandedRef: RefObject<boolean | null>
  resizeDragRef: RefObject<{ startClientY: number; startHeight: number; collapseExpanded: boolean }>
  setAnimatedHeight: Dispatch<SetStateAction<string | null>>
  setManualHeight: Dispatch<SetStateAction<number | null>>
}

function clampComposerEditorHeightPx(height: number, minHeight: number, maxHeight: number) {
  return Math.min(maxHeight, Math.max(minHeight, Math.round(height)))
}

function getCollapsedEditorFrameHeightPx(frame: HTMLDivElement, editorMinHeight: number, maxHeight: number) {
  const editorElement = frame.querySelector<HTMLElement>('.composer-tiptap')
  let contentHeight = frame.scrollHeight || editorMinHeight

  if (editorElement) {
    const previousHeight = editorElement.style.height

    try {
      editorElement.style.height = 'max-content'
      contentHeight = editorElement.scrollHeight || contentHeight
    } finally {
      editorElement.style.height = previousHeight
    }
  }

  return Math.max(editorMinHeight, Math.min(contentHeight, maxHeight))
}

function getComposerEditorContentStyle(
  fontSize: number,
  isExpanded: boolean,
  manualEditorFrameHeight: number | null,
  compact = false
): ComposerEditorContentStyle {
  const minHeight = compact ? getCompactComposerEditorMinHeight(fontSize) : getComposerEditorMinHeight(fontSize)
  const hasCustomHeight = isExpanded || manualEditorFrameHeight !== null

  return {
    height: compact ? minHeight : hasCustomHeight ? '100%' : undefined,
    minHeight,
    '--composer-editor-padding': compact ? '3px 0' : '6px 15px 0',
    '--composer-editor-min-height': `${minHeight}px`,
    '--composer-editor-font-size': `${fontSize}px`,
    '--composer-editor-line-height': '1.4'
  }
}

function createComposerEditorFrameSizingController(depsRef: RefObject<ComposerEditorFrameSizingDeps>) {
  const clearAnimationFrame = () => {
    const { animationFrameRef } = depsRef.current
    if (animationFrameRef.current === null) return
    window.cancelAnimationFrame(animationFrameRef.current)
    animationFrameRef.current = null
  }

  const clearAnimatedHeightAfterTransition = () => {
    const { setTimeoutTimer, setAnimatedHeight, pendingExpandedRef } = depsRef.current
    setTimeoutTimer(
      'composerEditorFrameHeightTransition',
      () => {
        setAnimatedHeight(null)
        pendingExpandedRef.current = null
      },
      COMPOSER_EDITOR_HEIGHT_TRANSITION_MS + 80
    )
  }

  const getCurrentHeight = () => {
    const { frameRef, isExpanded, maxHeight, manualHeight, minHeight } = depsRef.current
    const measuredHeight = frameRef.current?.offsetHeight
    if (measuredHeight) return measuredHeight
    if (isExpanded) return maxHeight
    return manualHeight ?? minHeight
  }

  const setClampedManualHeight = (height: number) => {
    const { pendingExpandedRef, setAnimatedHeight, setManualHeight, minHeight, maxHeight } = depsRef.current
    clearAnimationFrame()
    pendingExpandedRef.current = null
    setAnimatedHeight(null)
    setManualHeight(clampComposerEditorHeightPx(height, minHeight, maxHeight))
  }

  return {
    clearAnimationFrame,
    clearAnimatedHeightAfterTransition,
    handleResizeMove: (moveEvent: MouseEvent) => {
      const { resizeDragRef, onExpandedChange } = depsRef.current
      const dragState = resizeDragRef.current
      if (dragState.collapseExpanded) {
        dragState.collapseExpanded = false
        onExpandedChange(false)
      }

      setClampedManualHeight(dragState.startHeight + dragState.startClientY - moveEvent.clientY)
    },
    startResize: (event: ReactMouseEvent) => {
      const { resizeDragRef, isExpanded, startResizing } = depsRef.current
      resizeDragRef.current = {
        startClientY: event.clientY,
        startHeight: getCurrentHeight(),
        collapseExpanded: isExpanded
      }
      startResizing(event)
    },
    handleResizeKeyDown: (event: ReactKeyboardEvent) => {
      const { minHeight, maxHeight, isExpanded, onExpandedChange } = depsRef.current
      const currentHeight = getCurrentHeight()
      let nextHeight: number | null = null

      switch (event.key) {
        case 'ArrowUp':
          nextHeight = currentHeight + COMPOSER_EDITOR_RESIZE_KEYBOARD_STEP
          break
        case 'ArrowDown':
          nextHeight = currentHeight - COMPOSER_EDITOR_RESIZE_KEYBOARD_STEP
          break
        case 'Home':
          nextHeight = minHeight
          break
        case 'End':
          nextHeight = maxHeight
          break
      }

      if (nextHeight === null) return

      event.preventDefault()
      if (isExpanded) onExpandedChange(false)
      setClampedManualHeight(nextHeight)
    },
    toggleExpanded: (nextState?: boolean) => {
      const {
        isExpanded,
        frameRef,
        minHeight,
        setAnimatedHeight,
        pendingExpandedRef,
        setManualHeight,
        onExpandedChange,
        focusEditor
      } = depsRef.current
      const target = typeof nextState === 'boolean' ? nextState : !isExpanded
      const frame = frameRef.current

      if (frame) {
        clearAnimationFrame()
        setAnimatedHeight(`${frame.offsetHeight || minHeight}px`)
        pendingExpandedRef.current = target
      }

      if (!target) setManualHeight(null)
      onExpandedChange(target)
      focusEditor()
    },
    handleTransitionEnd: (event: ReactTransitionEvent<HTMLDivElement>) => {
      if (event.propertyName && event.propertyName !== 'height') return

      const { setAnimatedHeight, pendingExpandedRef } = depsRef.current
      setAnimatedHeight(null)
      pendingExpandedRef.current = null
    },
    restoreDefaultHeight: () => {
      const {
        frameRef,
        pendingExpandedRef,
        setManualHeight,
        onExpandedChange,
        focusEditor,
        minHeight,
        autoMaxHeight,
        setAnimatedHeight,
        animationFrameRef
      } = depsRef.current
      const frame = frameRef.current

      clearAnimationFrame()
      pendingExpandedRef.current = null

      if (!frame) {
        setManualHeight(null)
        onExpandedChange(false)
        focusEditor()
        return
      }

      const startHeight = frame.offsetHeight || getCurrentHeight()
      const targetHeight = getCollapsedEditorFrameHeightPx(frame, minHeight, autoMaxHeight)

      setAnimatedHeight(`${startHeight}px`)
      animationFrameRef.current = window.requestAnimationFrame(() => {
        setManualHeight(null)
        onExpandedChange(false)
        setAnimatedHeight(`${targetHeight}px`)
        animationFrameRef.current = null
      })
      clearAnimatedHeightAfterTransition()
      focusEditor()
    },
    fitContentHeight: () => {
      const {
        isExpanded,
        requestedManualHeight,
        pendingExpandedRef,
        setAnimatedHeight,
        setManualHeight,
        onExpandedChange
      } = depsRef.current
      if (!isExpanded && requestedManualHeight !== null) return

      clearAnimationFrame()
      pendingExpandedRef.current = null
      setAnimatedHeight(null)
      setManualHeight(null)
      if (isExpanded) onExpandedChange(false)
    },
    resetManualHeight: () => {
      const { pendingExpandedRef, setAnimatedHeight, setManualHeight } = depsRef.current
      clearAnimationFrame()
      pendingExpandedRef.current = null
      setAnimatedHeight(null)
      setManualHeight(null)
    }
  }
}

export function useComposerEditorFrameSizing({
  fontSize,
  isExpanded,
  onExpandedChange,
  focusEditor,
  setTimeoutTimer
}: ComposerEditorFrameSizingOptions) {
  const capAutoHeight = useComposerContext() !== null
  const layerActive = useComposerLayerActive()
  const minHeight = getComposerEditorMinHeight(fontSize)
  const compactMinHeight = getCompactComposerEditorMinHeight(fontSize)
  const [maxHeight, setMaxHeight] = useState(minHeight)
  const [autoMaxHeight, setAutoMaxHeight] = useState(minHeight)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const animationFrameRef = useRef<number | null>(null)
  const pendingExpandedRef = useRef<boolean | null>(null)
  const resizeDragRef = useRef({ startClientY: 0, startHeight: 0, collapseExpanded: false })
  const [animatedHeight, setAnimatedHeight] = useState<string | null>(null)
  const [requestedManualHeight, setManualHeight] = useState<number | null>(null)
  const manualHeight = requestedManualHeight === null ? null : Math.min(requestedManualHeight, maxHeight)

  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!frame || !layerActive) return
    const stage = frame.closest<HTMLElement>('[data-composer-stage]')
    const surface =
      frame.closest<HTMLElement>('[data-composer-dock-surface]') ??
      frame.closest<HTMLElement>('[data-composer-inputbar]')
    const tabBar = document.querySelector<HTMLElement>('[data-ui~="app.tab-bar"]')

    const measure = () => {
      const stageHeight = stage?.clientHeight ?? window.innerHeight - (tabBar?.getBoundingClientRect().bottom ?? 0)
      if (stageHeight <= 0) return
      const chromeHeight = (surface?.offsetHeight ?? frame.offsetHeight) - frame.offsetHeight
      const nextMaxHeight = Math.max(minHeight, Math.floor(stageHeight - chromeHeight))
      setMaxHeight(nextMaxHeight)
      setAutoMaxHeight(
        capAutoHeight
          ? Math.max(minHeight, Math.floor(stageHeight * COMPOSER_EDITOR_AUTO_MAX_HEIGHT_RATIO - chromeHeight))
          : nextMaxHeight
      )
    }
    measure()
    let measurementFrame: number | null = null
    const observer = new ResizeObserver(() => {
      if (measurementFrame !== null) return
      measurementFrame = window.requestAnimationFrame(() => {
        measurementFrame = null
        measure()
      })
    })
    observer.observe(frame)
    if (stage) observer.observe(stage)
    if (surface) observer.observe(surface)
    if (tabBar) observer.observe(tabBar)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      if (measurementFrame !== null) window.cancelAnimationFrame(measurementFrame)
      window.removeEventListener('resize', measure)
    }
  }, [capAutoHeight, layerActive, minHeight])

  const hasManualHeight = manualHeight !== null
  const hasCustomHeight = isExpanded || hasManualHeight

  const [depsRef] = useState<{ current: ComposerEditorFrameSizingDeps }>(() => ({
    current: {
      minHeight,
      maxHeight,
      autoMaxHeight,
      isExpanded,
      manualHeight,
      requestedManualHeight,
      onExpandedChange,
      focusEditor,
      setTimeoutTimer,
      startResizing: () => undefined,
      frameRef,
      animationFrameRef,
      pendingExpandedRef,
      resizeDragRef,
      setAnimatedHeight,
      setManualHeight
    }
  }))
  const [controller] = useState(() => createComposerEditorFrameSizingController(depsRef))

  const { isResizing, startResizing } = useResizeDrag({
    onMove: controller.handleResizeMove,
    cursor: 'row-resize'
  })

  useLayoutEffect(() => {
    depsRef.current = {
      minHeight,
      maxHeight,
      autoMaxHeight,
      isExpanded,
      manualHeight,
      requestedManualHeight,
      onExpandedChange,
      focusEditor,
      setTimeoutTimer,
      startResizing,
      frameRef,
      animationFrameRef,
      pendingExpandedRef,
      resizeDragRef,
      setAnimatedHeight,
      setManualHeight
    }
  }, [
    autoMaxHeight,
    depsRef,
    focusEditor,
    isExpanded,
    manualHeight,
    maxHeight,
    minHeight,
    onExpandedChange,
    requestedManualHeight,
    setTimeoutTimer,
    startResizing
  ])

  useEffect(() => {
    const frame = frameRef.current
    if (!frame || pendingExpandedRef.current !== isExpanded) return

    const targetHeight = isExpanded ? maxHeight : getCollapsedEditorFrameHeightPx(frame, minHeight, autoMaxHeight)

    controller.clearAnimationFrame()
    animationFrameRef.current = window.requestAnimationFrame(() => {
      setAnimatedHeight(`${targetHeight}px`)
      animationFrameRef.current = null
    })

    controller.clearAnimatedHeightAfterTransition()
  }, [autoMaxHeight, controller, isExpanded, maxHeight, minHeight])

  useEffect(() => controller.clearAnimationFrame, [controller])

  const resolvedFrameHeight =
    animatedHeight ?? (isExpanded ? `${maxHeight}px` : manualHeight !== null ? `${manualHeight}px` : undefined)

  const frameStyle = useMemo<CSSProperties>(
    () => ({
      height: resolvedFrameHeight,
      minHeight,
      maxHeight: resolvedFrameHeight !== undefined ? maxHeight : autoMaxHeight,
      overflow: 'hidden',
      transitionDuration: isResizing ? '0ms' : `${COMPOSER_EDITOR_HEIGHT_TRANSITION_MS}ms`
    }),
    [autoMaxHeight, isResizing, minHeight, maxHeight, resolvedFrameHeight]
  )

  const editorContentStyle = useMemo<ComposerEditorContentStyle>(
    () => getComposerEditorContentStyle(fontSize, isExpanded, manualHeight),
    [fontSize, isExpanded, manualHeight]
  )
  const compactFrameStyle = useMemo<CSSProperties>(
    () => ({
      height: compactMinHeight,
      minHeight: compactMinHeight,
      overflow: 'hidden',
      transitionDuration: '0ms'
    }),
    [compactMinHeight]
  )
  const compactEditorContentStyle = useMemo<ComposerEditorContentStyle>(
    () => getComposerEditorContentStyle(fontSize, false, null, true),
    [fontSize]
  )

  return {
    frameRef,
    frameStyle,
    compactFrameStyle,
    editorContentStyle,
    compactEditorContentStyle,
    minHeight,
    maxHeight,
    resizeHandleValue: isExpanded ? maxHeight : (manualHeight ?? minHeight),
    hasCustomHeight,
    isResizing,
    startResize: controller.startResize,
    handleResizeKeyDown: controller.handleResizeKeyDown,
    handleTransitionEnd: controller.handleTransitionEnd,
    toggleExpanded: controller.toggleExpanded,
    restoreDefaultHeight: controller.restoreDefaultHeight,
    fitContentHeight: controller.fitContentHeight,
    resetManualHeight: controller.resetManualHeight
  }
}

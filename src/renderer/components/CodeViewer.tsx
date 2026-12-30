import {
  elementScroll,
  observeElementOffset,
  observeWindowOffset,
  useVirtualizer,
  useWindowVirtualizer,
  type Virtualizer
} from '@tanstack/react-virtual'
import type { EditorState } from '@uiw/react-codemirror'
import { debounce } from 'es-toolkit/compat'
import { ChevronDown, ChevronRight } from 'lucide-react'
import React, {
  type Dispatch,
  memo,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import type { CodeBlockHighlightResult as HighlightResult, CodeBlockToken } from '@cherrystudio/ui/code-block'
import { readCodeBlockState } from '@cherrystudio/ui/code-block'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { useCodeHighlight } from '@renderer/hooks/useCodeHighlight'
import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import { jsonIndentColumns, useJsonCodeFolds } from '@renderer/hooks/useJsonCodeFolds'
import { useIsScrollViewportOwned } from '@renderer/hooks/useScrollViewportOwnership'
import { codeViewerSelectionManager } from '@renderer/services/CodeViewerSelectionManager'
import { ImageCaptureEvent } from '@renderer/utils/image'
import { cn } from '@renderer/utils/style'
import { uuid } from '@renderer/utils/uuid'

const logger = loggerService.withContext('CodeViewer')

function isOutsideCodeViewport(virtualizer: {
  scrollOffset: number | null
  scrollRect: { height: number } | null
  options: { scrollMargin: number }
  getTotalSize(): number
}): boolean {
  const offset = virtualizer.scrollOffset ?? 0
  const margin = virtualizer.options.scrollMargin
  return offset + (virtualizer.scrollRect?.height ?? 0) < margin || offset > margin + virtualizer.getTotalSize()
}

/**
 * @quirk tanstack-virtual-visibility-boundary: Wrap element/window offset observers to trigger React re-render whenever viewport visibility flips
 * @why TanStack Virtual skips React notifications during ongoing scroll when a short block's [0, 0] range stays unchanged across viewport re-entry
 * @revisit Remove wrapper if TanStack Virtual exposes visibility-change notifications independent of virtual row range deltas
 */
function observeCodeViewportOffset<TScroll extends Element | Window, TItem extends Element>(
  instance: Virtualizer<TScroll, TItem>,
  callback: (offset: number, isScrolling: boolean) => void
) {
  return (offset: number, isScrolling: boolean) => {
    const wasOutside = isOutsideCodeViewport(instance)
    callback(offset, isScrolling)
    // A short block can cross the viewport without changing its [0, 0] row range.
    // TanStack then needs a separate visibility notification before scroll-end.
    if (isOutsideCodeViewport(instance) !== wasOutside) instance.options.onChange?.(instance, isScrolling)
  }
}

interface SourcePoint {
  line: number
  offset: number
}

interface SavedSelection {
  startLine: number
  startOffset: number
  endLine: number
  endOffset: number
}

function getWrapContentWidth(
  scroller: HTMLDivElement | null,
  fontSize: number,
  gutterDigits: number,
  hasJson: boolean,
  lineNumbers: boolean
) {
  if (!scroller || scroller.clientWidth <= 0) return 0
  const gutterPx = lineNumbers ? gutterDigits * fontSize * 0.6 + 16 : 0
  const horizontalPadding = fontSize * 2 + (hasJson ? 16 : 0)
  return Math.max(1, scroller.clientWidth - gutterPx - horizontalPadding)
}

function estimateWrappedVisualRows(line: string, contentWidth: number, fontSize: number, wrapped: boolean) {
  if (!wrapped || contentWidth <= 0) return 1
  if (line.length === 0) return 1
  const charWidth = fontSize * 0.6
  const charsPerRow = Math.max(1, Math.floor(contentWidth / charWidth))
  return Math.max(1, Math.ceil(line.length / charsPerRow))
}

interface CodeViewerActionDeps {
  autoScrollToBottom: boolean
  capture: { lines: string[]; tokens: HighlightResult | null } | null
  expanded: boolean
  gestureRef: RefObject<{ active: boolean; anchor: SourcePoint | null; focus: SourcePoint | null } | null>
  listRef: RefObject<HTMLDivElement | null>
  onRequestExpand?: () => void
  rawLines: string[]
  savedSelectionRef: RefObject<SavedSelection | null>
  scrollerRef: RefObject<HTMLDivElement | null>
  setFolds: Dispatch<SetStateAction<{ value: string; lines: Set<number> } | null>>
  shouldStickToBottomRef: RefObject<boolean>
  value: string
  virtualizerRef: RefObject<Virtualizer<HTMLElement, Element> | Virtualizer<Window, Element> | null>
}

function createCodeViewerActions(depsRef: { current: CodeViewerActionDeps }) {
  const selectionBelongsToViewer = (sel: Selection | null) => {
    const scroller = depsRef.current.scrollerRef.current
    if (!scroller || !sel || sel.rangeCount === 0) return false

    const range = sel.getRangeAt(0)
    return scroller.contains(range.commonAncestorContainer)
  }

  const toggleFold = (line: number) => {
    const { setFolds, value } = depsRef.current
    setFolds((previous) => {
      const lines = new Set(previous?.value === value ? previous.lines : undefined)
      if (!lines.delete(line)) lines.add(line)
      return { value, lines }
    })
  }

  const saveSelection = (): SavedSelection | null => {
    const { gestureRef, savedSelectionRef, scrollerRef } = depsRef.current
    const gesture = gestureRef.current
    if (gesture && !gesture.active) return savedSelectionRef.current
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || (selection.isCollapsed && !gesture)) {
      return null
    }

    if (!selectionBelongsToViewer(selection)) {
      return null
    }

    const range = selection.getRangeAt(0)
    const scroller = scrollerRef.current
    if (!scroller) return null

    const findLineAndOffset = (node: Node, offset: number): { line: number; offset: number } | null => {
      const element = node instanceof Element ? node : node.parentElement
      const row = element?.closest('[data-source-line]')
      const lineContent = row?.querySelector('.line-content')
      if (!row || !lineContent) {
        logger.warn('Could not find source line for selection', {
          nodeName: node.nodeName,
          nodeType: node.nodeType
        })
        return null
      }

      const lineIndex = Number(row.getAttribute('data-source-line'))
      if (!lineContent.contains(node)) return { line: lineIndex, offset: 0 }

      const prefix = document.createRange()
      prefix.selectNodeContents(lineContent)
      prefix.setEnd(node, offset)
      const charOffset = prefix.toString().length

      logger.debug('findLineAndOffset result', {
        lineIndex,
        charOffset
      })

      return { line: lineIndex, offset: charOffset }
    }

    let start: SourcePoint | null
    let end: SourcePoint | null
    if (gesture) {
      gesture.anchor ??= selection.anchorNode && findLineAndOffset(selection.anchorNode, selection.anchorOffset)
      const focus = selection.focusNode && findLineAndOffset(selection.focusNode, selection.focusOffset)
      if (focus) gesture.focus = focus
      const { anchor } = gesture
      if (!anchor || !gesture.focus) return savedSelectionRef.current
      const forward =
        anchor.line < gesture.focus.line ||
        (anchor.line === gesture.focus.line && anchor.offset <= gesture.focus.offset)
      start = forward ? anchor : gesture.focus
      end = forward ? gesture.focus : anchor
    } else {
      start = findLineAndOffset(range.startContainer, range.startOffset)
      end = findLineAndOffset(range.endContainer, range.endOffset)
    }

    if (!start || !end) {
      logger.warn('saveSelection failed', {
        hasStart: !!start,
        hasEnd: !!end
      })
      return null
    }

    logger.debug('saveSelection success', {
      startLine: start.line,
      startOffset: start.offset,
      endLine: end.line,
      endOffset: end.offset
    })

    if (start.line === end.line && start.offset === end.offset) {
      savedSelectionRef.current = null
      return null
    }
    return { startLine: start.line, startOffset: start.offset, endLine: end.line, endOffset: end.offset }
  }

  const handleScroll = () => {
    const { autoScrollToBottom, expanded, savedSelectionRef, scrollerRef, shouldStickToBottomRef } = depsRef.current
    const scroller = scrollerRef.current
    if (scroller && autoScrollToBottom && !expanded) {
      const distanceToBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
      shouldStickToBottomRef.current = distanceToBottom <= 8
    }

    // 只保存选择状态用于复制，不在滚动时恢复选择
    const saved = saveSelection()
    if (saved) {
      savedSelectionRef.current = saved
      codeViewerSelectionManager.retain(scroller!)
      logger.debug('Selection saved for copy', {
        startLine: saved.startLine,
        endLine: saved.endLine
      })
    }
  }

  const handleCopy = (event: ClipboardEvent) => {
    const { expanded, rawLines, savedSelectionRef } = depsRef.current
    // During a pointer gesture, saveSelection keeps the source anchor even when Chromium reanchors the DOM range.
    const saved = saveSelection() ?? savedSelectionRef.current

    if (!saved) {
      logger.warn('Cannot get selection, using browser default')
      return
    }

    const { startLine, startOffset, endLine, endOffset } = saved

    logger.debug('Copy event', {
      startLine,
      endLine,
      startOffset,
      endOffset,
      expanded,
      usedSavedSelection: !!savedSelectionRef.current
    })

    try {
      const selectedLines: string[] = []

      for (let i = startLine; i <= endLine; i++) {
        const line = rawLines[i] || ''

        if (i === startLine && i === endLine) {
          selectedLines.push(line.slice(startOffset, endOffset))
        } else if (i === startLine) {
          selectedLines.push(line.slice(startOffset))
        } else if (i === endLine) {
          selectedLines.push(line.slice(0, endOffset))
        } else {
          selectedLines.push(line)
        }
      }

      const fullText = selectedLines.join('\n')

      logger.debug('Custom copy success', {
        linesCount: selectedLines.length,
        totalLength: fullText.length,
        firstLine: selectedLines[0]?.slice(0, 30),
        lastLine: selectedLines[selectedLines.length - 1]?.slice(0, 30)
      })

      if (!event.clipboardData) {
        logger.warn('clipboardData unavailable, using browser default copy')
        return
      }
      event.clipboardData.setData('text/plain', fullText)
      event.preventDefault()
    } catch (error) {
      logger.error('Custom copy failed', { error })
    }
  }

  // measure() drops every cached size and mounted rows never re-run measureElement, so seed
  // the rebuild from the DOM. Real deltas apply first; after measure() they are estimate error.
  /**
   * @quirk tanstack-virtual-measure-reseed: Observe a zero-height width probe and synchronously reseed mounted row offsetHeights after virtualizer.measure()
   * @why TanStack measure() drops cached sizes without re-measuring mounted rows, causing CJK wrap underestimates, scrollbar oscillation, and ResizeObserver loops
   * @revisit Remove manual DOM reseed if TanStack Virtual preserves or re-measures mounted row sizes synchronously during measure()
   */
  const remeasureRows = () => {
    const { capture, listRef, scrollerRef, virtualizerRef } = depsRef.current
    const scroller = scrollerRef.current
    const virtualizer = virtualizerRef.current
    if (!scroller || !virtualizer || capture) return
    const rows = [...scroller.querySelectorAll<HTMLElement>('[data-index]')].map(
      (element) => [Number(element.dataset.index), element.offsetHeight] as const
    )
    for (const [index, height] of rows) virtualizer.resizeItem(index, height)
    virtualizer.measure()
    virtualizer.getTotalSize()
    const adjustBefore = virtualizer.shouldAdjustScrollPositionOnItemSizeChange
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false
    try {
      for (const [index, height] of rows) virtualizer.resizeItem(index, height)
    } finally {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = adjustBefore
    }
    // React commits after paint; sync the height now so the reflowed rows cannot
    // flash a scrollbar for a frame.
    if (listRef.current) listRef.current.style.height = `${virtualizer.getTotalSize()}px`
  }

  const handleSelectionChange = (selection: Selection | null) => {
    const { expanded, gestureRef, onRequestExpand, savedSelectionRef, scrollerRef } = depsRef.current
    if (!selection || !selectionBelongsToViewer(selection)) {
      savedSelectionRef.current = null
      gestureRef.current = null
      return
    }

    const current = saveSelection()
    if (current) {
      savedSelectionRef.current = current
      codeViewerSelectionManager.retain(scrollerRef.current!)
    }

    // In collapsed state, detect multi-line selection and request expand
    if (!expanded && onRequestExpand) {
      const saved = saveSelection()
      if (saved && saved.endLine > saved.startLine) {
        logger.debug('Multi-line selection detected in collapsed state, requesting expand', {
          startLine: saved.startLine,
          endLine: saved.endLine
        })
        onRequestExpand()
      }
    }
  }

  const handleGesture = (active: boolean) => {
    const { gestureRef, savedSelectionRef } = depsRef.current
    if (active) {
      gestureRef.current = { active: true, anchor: null, focus: null }
    } else if (gestureRef.current) {
      savedSelectionRef.current = saveSelection()
      gestureRef.current.active = false
    }
  }

  return {
    handleCopy,
    handleGesture,
    handleScroll,
    handleSelectionChange,
    remeasureRows,
    toggleFold
  }
}

interface CodeViewerProps {
  /** Seed visible syntax from the matching editor document when switching back to reading. */
  editorState?: EditorState | null
  /** Code string value. */
  value: string
  /**
   * Code language string.
   * - Case-insensitive.
   * - Supports common names: javascript, json, python, etc.
   * - Supports common aliases: c#/csharp, objective-c++/obj-c++/objc++, etc.
   */
  language: string
  onHeightChange?: (scrollHeight: number) => void
  /**
   * Height of the scroll container.
   * Only works when expanded is false.
   */
  height?: string | number
  /**
   * Maximum height of the scroll container.
   * Only works when expanded is false.
   */
  maxHeight?: string | number
  /** Viewer options. */
  options?: {
    /**
     * Whether to show line numbers.
     */
    lineNumbers?: boolean
    /**
     * Whether to syntax highlight visible code.
     */
    highlight?: boolean
  }
  /** Font size that overrides the app setting. */
  fontSize?: number
  /** CSS class name appended to the default `code-viewer` class. */
  className?: string
  /**
   * Whether the editor is expanded.
   * If true, the height and maxHeight props are ignored.
   * @default true
   */
  expanded?: boolean
  /**
   * Whether the code lines are wrapped.
   * @default true
   */
  wrapped?: boolean
  /**
   * Callback to request expansion when multi-line selection is detected.
   */
  onRequestExpand?: () => void
  /**
   * Keep the internal viewer scroller pinned to the bottom while content grows.
   */
  autoScrollToBottom?: boolean
}

/**
 * Virtualized code viewer with viewport-only highlighting in a worker.
 */
const CodeViewer = ({
  editorState,
  value,
  language,
  height,
  maxHeight,
  onHeightChange,
  options,
  fontSize: customFontSize,
  className,
  expanded = true,
  wrapped = true,
  onRequestExpand,
  autoScrollToBottom = false
}: CodeViewerProps) => {
  const { t } = useTranslation()
  const [_lineNumbers] = usePreference('chat.code.show_line_numbers')
  const [_fontSize] = usePreference('chat.message.font_size')
  const { codeBlockStyle, isCodeThemeDark, highlightRange, cleanupTokenizers } = useCodeStyle()
  const [capture, setCapture] = useState<{ lines: string[]; tokens: HighlightResult | null } | null>(null)
  const captureCommitRef = useRef<(() => void) | null>(null)
  useLayoutEffect(() => {
    captureCommitRef.current?.()
    captureCommitRef.current = null
  }, [capture])
  useLayoutEffect(() => () => captureCommitRef.current?.(), [])

  const shikiThemeRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const widthProbeRef = useRef<HTMLDivElement>(null)
  const callerId = useRef(`${Date.now()}-${uuid()}`).current
  const savedSelectionRef = useRef<SavedSelection | null>(null)
  const gestureRef = useRef<{ active: boolean; anchor: SourcePoint | null; focus: SourcePoint | null } | null>(null)
  const shouldStickToBottomRef = useRef(true)
  const wasHighlightEnabledRef = useRef(options?.highlight ?? true)
  const hasRequestedHighlightRef = useRef(false)
  const listRef = useRef<HTMLDivElement>(null)
  const virtualizerRef = useRef<Virtualizer<HTMLElement, Element> | Virtualizer<Window, Element> | null>(null)

  const fontSize = useMemo(() => customFontSize ?? _fontSize - 1, [customFontSize, _fontSize])
  const lineNumbers = useMemo(() => options?.lineNumbers ?? _lineNumbers, [options?.lineNumbers, _lineNumbers])
  const highlight = options?.highlight ?? true

  const rawLines = useMemo(() => (typeof value === 'string' ? value.split('\n') : []), [value])
  const json = useJsonCodeFolds(value, language, rawLines)
  const [folds, setFolds] = useState<{ value: string; lines: Set<number> } | null>(null)
  const foldedLines = folds?.value === value ? folds.lines : null
  const visibleLines = useMemo(() => {
    if (!json || !foldedLines?.size) return null
    const lines: number[] = []
    for (let line = 0; line < rawLines.length; line++) {
      lines.push(line)
      const closingLine = json.ranges.get(line)
      if (closingLine !== undefined && foldedLines.has(line)) line = closingLine - 1
    }
    return lines
  }, [foldedLines, json, rawLines.length])
  const visibleCount = visibleLines?.length ?? rawLines.length

  const [depsRef] = useState<{ current: CodeViewerActionDeps }>(() => ({
    current: {
      autoScrollToBottom,
      capture,
      expanded,
      gestureRef,
      listRef,
      onRequestExpand,
      rawLines,
      savedSelectionRef,
      scrollerRef,
      setFolds,
      shouldStickToBottomRef,
      value,
      virtualizerRef
    }
  }))
  const [actions] = useState(() => createCodeViewerActions(depsRef))
  const { handleCopy, handleGesture, handleScroll, handleSelectionChange, remeasureRows, toggleFold } = actions

  useLayoutEffect(() => {
    const root = shikiThemeRef.current
    if (!root) return
    const isCurrentRoot = () => shikiThemeRef.current === root
    const commitCapture = (nextCapture: typeof capture) =>
      new Promise<void>((resolve) => {
        captureCommitRef.current = resolve
        setCapture(nextCapture)
      })
    const restoreScroll = (scrollTop: number) => {
      const scroller = scrollerRef.current
      if (scroller) scroller.scrollTop = scrollTop
    }
    const prepare = async () => {
      const captureId = `${callerId}-capture`
      let captureTokens: HighlightResult | null = null
      try {
        if (highlight)
          captureTokens = await highlightRange(value, language, captureId, { start: 0, end: rawLines.length })
      } finally {
        if (highlight) cleanupTokenizers(captureId)
      }
      if (!isCurrentRoot()) return () => {}
      const scrollTop = scrollerRef.current?.scrollTop ?? 0
      await commitCapture({ lines: rawLines, tokens: captureTokens })
      return async () => {
        if (!isCurrentRoot()) return
        await commitCapture(null)
        restoreScroll(scrollTop)
      }
    }
    const onPrepare = (event: Event) => {
      if (event instanceof ImageCaptureEvent) event.preparations.push(prepare())
    }
    root.addEventListener(ImageCaptureEvent.type, onPrepare)
    return () => root.removeEventListener(ImageCaptureEvent.type, onPrepare)
  }, [callerId, cleanupTokenizers, highlight, highlightRange, language, rawLines, value])

  useEffect(() => {
    if (!autoScrollToBottom || expanded) {
      shouldStickToBottomRef.current = true
    }
  }, [autoScrollToBottom, expanded])

  // 计算行号数字位数
  const gutterDigits = useMemo(
    () => (lineNumbers ? Math.max(rawLines.length.toString().length, 1) : 0),
    [lineNumbers, rawLines.length]
  )

  // Virtualizer 配置
  const [scrollParent, setScrollParent] = useState<HTMLElement | null>(null)
  const [scrollMargin, setScrollMargin] = useState(0)
  const hasMeasuredScrollMarginRef = useRef(false)
  const resolvedScrollParentRef = useRef<HTMLElement | null | undefined>(undefined)
  useLayoutEffect(() => {
    if (!expanded) {
      hasMeasuredScrollMarginRef.current = false
      resolvedScrollParentRef.current = undefined
      setScrollMargin(0)
      return
    }
    let parent: HTMLElement | null
    const cachedParent = resolvedScrollParentRef.current
    if (
      hasMeasuredScrollMarginRef.current &&
      cachedParent !== undefined &&
      (cachedParent === null
        ? scrollerRef.current?.isConnected === true
        : cachedParent.isConnected && Boolean(scrollerRef.current && cachedParent.contains(scrollerRef.current)))
    ) {
      parent = cachedParent
    } else {
      parent = null
      for (
        let candidate = scrollerRef.current?.parentElement ?? null;
        candidate && candidate !== document.body && candidate !== document.documentElement;
        candidate = candidate.parentElement
      ) {
        const overflowY =
          candidate.dataset.slot === 'scroll-area-viewport' && candidate.style.overflowY
            ? candidate.style.overflowY
            : getComputedStyle(candidate).overflowY
        if (/(auto|scroll|overlay)/.test(overflowY)) {
          parent = candidate
          break
        }
      }
      resolvedScrollParentRef.current = parent
    }
    setScrollParent(parent)
    let previousMargin: number | undefined
    let marginRafId = 0
    const updateMargin = () => {
      const list = listRef.current
      if (!list) return
      hasMeasuredScrollMarginRef.current = true
      const nextMargin =
        list.getBoundingClientRect().top -
        (parent?.getBoundingClientRect().top ?? 0) +
        (parent?.scrollTop ?? window.scrollY) -
        (parent?.clientTop ?? 0)
      if (nextMargin === previousMargin) return
      previousMargin = nextMargin
      setScrollMargin(nextMargin)
    }
    const scheduleUpdateMargin = () => {
      if (marginRafId !== 0) return
      marginRafId = requestAnimationFrame(() => {
        marginRafId = 0
        updateMargin()
      })
    }
    if (hasMeasuredScrollMarginRef.current) {
      scheduleUpdateMargin()
    } else {
      updateMargin()
    }
    const resizeObserver = new ResizeObserver(scheduleUpdateMargin)
    const mutationObserver = new MutationObserver((records) => {
      if (records.some((record) => record.type === 'childList')) observeLayout()
      scheduleUpdateMargin()
    })
    const observeLayout = () => {
      resizeObserver.disconnect()
      mutationObserver.disconnect()
      // Watch the layout around the viewer, excluding its virtual rows and syntax tokens.
      for (let element: HTMLElement | null = shikiThemeRef.current; element; element = element.parentElement) {
        resizeObserver.observe(element)
        mutationObserver.observe(element, { attributeFilter: ['style', 'class'], childList: true })
        if (element === parent) break
        // A preceding sibling can move the viewer without resizing a fixed-height ancestor.
        for (let sibling = element.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
          resizeObserver.observe(sibling)
          mutationObserver.observe(sibling, { attributeFilter: ['style', 'class'] })
        }
      }
    }
    observeLayout()
    const target = parent ?? window
    target.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      if (marginRafId !== 0) {
        cancelAnimationFrame(marginRafId)
        marginRafId = 0
      }
      resizeObserver.disconnect()
      mutationObserver.disconnect()
      target.removeEventListener('scroll', handleScroll)
    }
  }, [expanded, handleScroll])
  const getScrollElement = useCallback(() => (expanded ? scrollParent : scrollerRef.current), [expanded, scrollParent])
  const getItemKey = useCallback(
    (index: number) => `${callerId}-${visibleLines?.[index] ?? index}`,
    [callerId, visibleLines]
  )
  // `line-height: 1.6` 为全局样式，但是为了避免测量误差在这里取整
  const lineHeight = useMemo(() => Math.round(fontSize * 1.6), [fontSize])

  const hasJson = Boolean(json)
  const estimateSize = useCallback(
    (index: number) => {
      const contentWidth = getWrapContentWidth(scrollerRef.current, fontSize, gutterDigits, hasJson, lineNumbers)
      const visualRows = estimateWrappedVisualRows(
        rawLines[visibleLines?.[index] ?? index] ?? '',
        contentWidth,
        fontSize,
        wrapped
      )
      return lineHeight * visualRows
    },
    [fontSize, gutterDigits, hasJson, lineHeight, lineNumbers, rawLines, visibleLines, wrapped]
  )

  const isViewportOwned = useIsScrollViewportOwned()

  // 创建 virtualizer 实例
  const elementVirtualizer = useVirtualizer({
    count: visibleCount,
    getScrollElement,
    getItemKey,
    estimateSize,
    overscan: 20,
    scrollMargin,
    enabled: !expanded || scrollParent !== null,
    // Let code blocks sharing the message viewport commit in the same batch.
    useFlushSync: !isViewportOwned(scrollParent),
    observeElementOffset: (instance, callback) => {
      const element = instance.scrollElement
      const onOffset = observeCodeViewportOffset(instance, callback)
      instance.shouldAdjustScrollPositionOnItemSizeChange = isViewportOwned(element) ? () => false : undefined
      // Attachment restores the cached offset after subscribing, so seed it from the actual viewport first.
      if (element) onOffset(element.scrollTop, false)
      return observeElementOffset(instance, onOffset)
    },
    scrollToFn: (offset, options, instance) => {
      if (!isViewportOwned(instance.scrollElement)) elementScroll(offset, options, instance)
    }
  })
  const windowVirtualizer = useWindowVirtualizer({
    count: visibleCount,
    getItemKey,
    estimateSize,
    overscan: 20,
    scrollMargin,
    observeElementOffset: (instance, callback) =>
      observeWindowOffset(instance, observeCodeViewportOffset(instance, callback)),
    enabled: expanded && scrollParent === null
  })
  const virtualizer = expanded && scrollParent === null ? windowVirtualizer : elementVirtualizer

  useLayoutEffect(() => {
    virtualizerRef.current = virtualizer
    depsRef.current = {
      autoScrollToBottom,
      capture,
      expanded,
      gestureRef,
      listRef,
      onRequestExpand,
      rawLines,
      savedSelectionRef,
      scrollerRef,
      setFolds,
      shouldStickToBottomRef,
      value,
      virtualizerRef
    }
  }, [autoScrollToBottom, capture, depsRef, expanded, onRequestExpand, rawLines, value, virtualizer])

  const previousRawLinesRef = useRef<string[] | null>(null)

  // Observe a zero-height width probe, never the scroller itself: syncing the list height
  // inside the callback must not resize the observed element (that trips the RO loop error).
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const probe = widthProbeRef.current
    if (!scroller || !probe) return

    let lastWidth = scroller.clientWidth
    const observer = new ResizeObserver(() => {
      const nextWidth = scroller.clientWidth
      if (nextWidth === lastWidth) return
      lastWidth = nextWidth
      if (wrapped) {
        remeasureRows()
      }
    })
    observer.observe(probe)
    return () => observer.disconnect()
  }, [expanded, remeasureRows, wrapped])

  const previousWrapLayoutSignatureRef = useRef<string | null>(null)

  useLayoutEffect(() => {
    const signature = `${wrapped}:${lineNumbers}:${gutterDigits}:${fontSize}:${Boolean(json)}`
    if (previousWrapLayoutSignatureRef.current === null) {
      previousWrapLayoutSignatureRef.current = signature
      // Unwrapped rows share fixed rowHeight; skip synchronous initial remeasurement until wrap/layout changes.
      if (!wrapped) return
    } else if (previousWrapLayoutSignatureRef.current === signature) {
      return
    }
    previousWrapLayoutSignatureRef.current = signature
    remeasureRows()
  }, [expanded, fontSize, gutterDigits, json, lineNumbers, remeasureRows, wrapped])

  useLayoutEffect(() => {
    if (!wrapped) {
      previousRawLinesRef.current = rawLines
      return
    }

    const previous = previousRawLinesRef.current
    previousRawLinesRef.current = rawLines
    if (!previous) return

    const scroller = scrollerRef.current
    for (const element of scroller?.querySelectorAll<HTMLElement>('[data-index]') ?? []) {
      const sourceLine = Number(element.dataset.sourceLine)
      const index = Number(element.dataset.index)
      if (previous[sourceLine] !== rawLines[sourceLine]) virtualizer.resizeItem(index, element.offsetHeight)
    }
  }, [expanded, rawLines, virtualizer, wrapped])

  const outsideViewport = expanded && isOutsideCodeViewport(virtualizer)
  const virtualItems = outsideViewport ? [] : virtualizer.getVirtualItems()
  const firstItem = virtualItems[0]
  const lastItem = virtualItems.at(-1)
  const firstIndex = firstItem && (visibleLines?.[firstItem.index] ?? firstItem.index)
  const lastIndex = lastItem && (visibleLines?.[lastItem.index] ?? lastItem.index)
  const totalSize = virtualizer.getTotalSize()

  // 使用代码高亮 Hook
  const { tokens, highlightLines, resetHighlight } = useCodeHighlight({
    value,
    language,
    callerId
  })
  const matchesEditor = useMemo(() => editorState?.sliceDoc() === value, [editorState, value])
  const editorTokens = useMemo(
    () =>
      !tokens && highlight && matchesEditor && editorState && firstIndex !== undefined && lastIndex !== undefined
        ? readCodeBlockState(editorState, { start: firstIndex, end: lastIndex + 1 })
        : null,
    [tokens, highlight, matchesEditor, editorState, firstIndex, lastIndex]
  )

  // 防抖高亮提高流式响应的性能，数字大一点也不会影响用户体验
  const debouncedHighlightLines = useMemo(() => debounce(highlightLines, 300), [highlightLines])

  useEffect(() => {
    if (highlight) {
      wasHighlightEnabledRef.current = true
      return
    }

    debouncedHighlightLines.cancel()
    if (wasHighlightEnabledRef.current) {
      resetHighlight()
      wasHighlightEnabledRef.current = false
      hasRequestedHighlightRef.current = false
    }
  }, [debouncedHighlightLines, highlight, resetHighlight])

  useEffect(() => {
    return () => {
      debouncedHighlightLines.cancel()
    }
  }, [debouncedHighlightLines])

  // Give plain code a painted frame before starting visible syntax work.
  // Off-screen blocks keep the debounce to avoid a burst of worker requests.
  useEffect(() => {
    if (!highlight) return
    const shikiTheme = shikiThemeRef.current
    if (firstIndex === undefined || lastIndex === undefined || !shikiTheme) return

    if (!hasRequestedHighlightRef.current) {
      const rect = shikiTheme.getBoundingClientRect()
      const intersectsViewport =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth

      if (!intersectsViewport) {
        hasRequestedHighlightRef.current = true
        void debouncedHighlightLines(firstIndex, lastIndex + 1)
        return
      }
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          hasRequestedHighlightRef.current = true
          void highlightLines(firstIndex, lastIndex + 1)
        })
      })
      return () => cancelAnimationFrame(frame)
    }

    void debouncedHighlightLines(firstIndex, lastIndex + 1)
    return undefined
  }, [firstIndex, lastIndex, debouncedHighlightLines, highlightLines, highlight])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return

    return codeViewerSelectionManager.register(scroller, handleSelectionChange, handleCopy, handleGesture)
  }, [handleCopy, handleGesture, handleSelectionChange])

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (scroller) codeViewerSelectionManager.release(scroller)
  }, [value])

  // Report scrollHeight when it might change
  useLayoutEffect(() => {
    onHeightChange?.(scrollerRef.current?.scrollHeight ?? 0)
  }, [visibleCount, onHeightChange])

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller || !autoScrollToBottom || expanded || !shouldStickToBottomRef.current) return

    scroller.scrollTop = scroller.scrollHeight
  }, [autoScrollToBottom, expanded, rawLines.length, totalSize])

  const renderedLines = capture?.lines ?? rawLines
  const renderedTokens = capture ? capture.tokens : (tokens ?? editorTokens)
  const renderedItems = capture ? capture.lines.map((_, index) => ({ key: index, index })) : virtualItems

  return (
    <div
      ref={shikiThemeRef}
      data-image-capture-content=""
      className={cn('code-viewer shiki highlights', isCodeThemeDark ? 'shiki-dark' : 'shiki-light', className)}
      style={{
        ...codeBlockStyle,
        color: 'var(--code-foreground, var(--foreground))',
        backgroundColor: 'var(--code-background, transparent)',
        fontFamily: 'var(--code-font-family)',
        ...(expanded || capture ? {} : { height })
      }}>
      <div ref={widthProbeRef} aria-hidden="true" data-width-probe className="h-0" />
      <div
        ref={scrollerRef}
        className="shiki-scroller selectable relative block [scrollbar-color:auto] overflow-x-auto rounded-[inherit] pr-0 pl-[1em]"
        onScroll={handleScroll}
        style={
          {
            '--gutter-width': `${gutterDigits}ch`,
            '--line-height': `${lineHeight}px`,
            fontSize,
            paddingBlock: Math.round(fontSize / 2),
            tabSize: 2,
            height: expanded || capture ? undefined : height,
            maxHeight: expanded || capture ? undefined : maxHeight,
            overflowY: capture ? 'visible' : expanded ? 'hidden' : 'auto'
          } as React.CSSProperties
        }>
        <div
          ref={listRef}
          className="shiki-list"
          style={{
            height: capture ? 'auto' : `${totalSize}px`,
            width: '100%',
            position: 'relative'
          }}>
          <div
            style={{
              position: capture ? 'relative' : 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: capture
                ? undefined
                : `translateY(${(virtualItems[0]?.start ?? scrollMargin) - scrollMargin}px)`
            }}>
            {renderedItems.map((virtualItem) => {
              const index = capture ? virtualItem.index : (visibleLines?.[virtualItem.index] ?? virtualItem.index)
              const canFold = !capture && json?.ranges.has(index)
              const folded = Boolean(canFold && foldedLines?.has(index))
              return (
                <div
                  key={virtualItem.key}
                  data-index={virtualItem.index}
                  data-source-line={index}
                  ref={capture ? undefined : virtualizer.measureElement}>
                  <VirtualizedRow
                    rawLine={renderedLines[index]}
                    tokenLine={
                      highlight && renderedTokens ? renderedTokens.lines[index - renderedTokens.start] : undefined
                    }
                    showLineNumbers={lineNumbers}
                    expanded={expanded}
                    wrapped={wrapped}
                    index={index}
                    jsonIndent={json?.indent}
                    showFoldGutter={Boolean(json) && !capture}
                    folded={folded}
                    foldLabel={canFold ? t(folded ? 'common.expand' : 'common.collapse') : undefined}
                    onToggleFold={canFold ? toggleFold : undefined}
                  />
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

CodeViewer.displayName = 'CodeViewer'

interface VirtualizedRowData {
  rawLine: string
  tokenLine?: CodeBlockToken[]
  showLineNumbers: boolean
  expanded: boolean
  wrapped: boolean
  jsonIndent?: number
  showFoldGutter: boolean
  folded: boolean
  foldLabel?: string
  onToggleFold?: (line: number) => void
}

/**
 * 单行代码渲染
 */
const VirtualizedRow = memo(
  ({
    rawLine,
    tokenLine,
    showLineNumbers,
    expanded,
    wrapped,
    index,
    jsonIndent,
    showFoldGutter,
    folded,
    foldLabel,
    onToggleFold
  }: VirtualizedRowData & { index: number }) => {
    const completeTokenLine = useMemo(() => {
      const tokens = tokenLine ?? []
      const length = tokens.reduce((total, token) => total + token.content.length, 0)
      return tokens.length && length >= rawLine.length
        ? tokens
        : [...tokens, { content: rawLine.slice(length), offset: length }]
    }, [rawLine, tokenLine])
    const indent = jsonIndent ? jsonIndentColumns(rawLine) : 0
    // Keep most of the row available for text even when the JSON is deeply nested.
    const guideWidth = wrapped ? `min(${indent}ch, 33cqi)` : `${indent}ch`

    return (
      <div
        className={cn(
          'line flex min-h-(--line-height) w-full items-start leading-[var(--line-height)]',
          wrapped && indent > 0 && '@container'
        )}
        style={{
          contain: wrapped ? 'content' : 'none',
          // Paint containment clips to the line box; the margin keeps the fold button's focus halo whole.
          overflowClipMargin: 3,
          willChange: !wrapped && !expanded ? 'transform' : 'auto'
        }}>
        {showLineNumbers && (
          <span
            data-message-search-exclude
            className="line-number mr-4 shrink-0 overflow-hidden text-right font-[inherit] tabular-nums opacity-[0.35] select-none"
            style={{ width: 'var(--gutter-width, 1.2ch)' }}>
            {index + 1}
          </span>
        )}
        {showFoldGutter &&
          (onToggleFold ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={foldLabel}
              aria-expanded={!folded}
              // Positioned so its halo paints above the next token's forced-colors text backplate.
              className="relative h-[var(--line-height)] w-4 text-current opacity-65 select-none hover:opacity-100 focus-visible:opacity-100"
              onClick={() => onToggleFold(index)}>
              {folded ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
            </Button>
          ) : (
            <span aria-hidden="true" className="w-4 shrink-0" />
          ))}
        <span
          className={cn(
            // min-w-0 lets the flex item shrink below its min-content width so long
            // unbreakable lines (base64, URLs, minified JSON) wrap instead of overflowing.
            // The !important on the wrapped whitespace beats global markdown CSS
            // (`.markdown pre span { white-space: pre }`) that would otherwise pin
            // token spans to `pre` and defeat wrapping inside chat code blocks.
            'line-content min-w-0 flex-1 pr-[1em] whitespace-pre',
            folded && 'after:ml-1 after:opacity-65 after:content-["…"]',
            wrapped ? '[&_*]:break-words! [&_*]:whitespace-pre-wrap!' : '[&_*]:break-normal [&_*]:whitespace-pre'
          )}
          style={
            indent > 0
              ? {
                  backgroundImage: `repeating-linear-gradient(to right, color-mix(in srgb, currentColor 24%, transparent) 0 1px, transparent 1px ${jsonIndent}ch)`,
                  backgroundRepeat: 'no-repeat',
                  backgroundSize: `${guideWidth} 100%`,
                  ...(wrapped && { paddingLeft: guideWidth, textIndent: `calc(-1 * ${guideWidth})` })
                }
              : undefined
          }>
          {completeTokenLine.map((token, tokenIndex) => (
            <span key={tokenIndex} className={token.className}>
              {token.content}
            </span>
          ))}
        </span>
      </div>
    )
  }
)

VirtualizedRow.displayName = 'VirtualizedRow'

export default memo(CodeViewer)

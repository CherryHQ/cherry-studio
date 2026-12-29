import type { FileContents, FileOptions, LineAnnotation, SelectedLineRange } from '@pierre/diffs'
import { DEFAULT_VIRTUAL_FILE_METRICS, VirtualizedFile, Virtualizer } from '@pierre/diffs'
import type * as PierreEdit from '@pierre/diffs/edit'
import type { EditorFactory, EditorOptions } from '@pierre/diffs/edit'
import { EditProvider, File, VirtualizerContext } from '@pierre/diffs/react'
import { MessageSquareText, X } from 'lucide-react'
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CHERRY_CODE_THEME } from '@cherrystudio/ui/code-highlight'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { formatLineRangeLabel } from '@renderer/components/composer/selectionReferenceToken'
import { PierreWorkerPoolProvider } from '@renderer/components/diff/PierreWorkerPoolProvider'
import FileCommentBox from '@renderer/components/FileCommentBox'
import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import type { FileLocation } from '@renderer/types/fileLocation'
import { CHERRY_EDITOR_CSS, COMMENT_BUTTON_CSS } from '@renderer/utils/pierreCodeTheme'
import { hasUnwrappableLine } from '@renderer/utils/softWrap'
import { cn } from '@renderer/utils/style'

const logger = loggerService.withContext('FileEditor')

// Pierre (patched) tags whitespace-only token spans with data-ws and leading ones with data-indent.
const INDENT_GUIDE = 'linear-gradient(to right, var(--border) 0 1px, transparent 1px)'
const WHITESPACE_DOT =
  'radial-gradient(circle, color-mix(in oklch, var(--muted-foreground) 55%, transparent) 1px, transparent 1.5px)'
const WHITESPACE_TAB =
  'linear-gradient(to bottom, transparent calc(50% - 0.5px), color-mix(in oklch, var(--muted-foreground) 55%, transparent) calc(50% - 0.5px) calc(50% + 0.5px), transparent calc(50% + 0.5px))'

function whitespaceCss(indentGuides: boolean, showWhitespace: boolean): string {
  const guideSize = 'calc(var(--diffs-tab-size, 2) * 1ch) 100%'
  const rules: string[] = []
  if (indentGuides || showWhitespace) {
    // Spans stay inline with no inline padding, so tab stops and caret geometry are untouched;
    // block padding on an inline box only extends its painted background to the full line height.
    rules.push('[data-ws]{background-repeat:repeat-x;padding-block:calc((var(--diffs-line-height) - 1em) / 2)}')
  }
  if (showWhitespace) {
    rules.push(`[data-ws="space"]{background-image:${WHITESPACE_DOT};background-size:1ch 100%}`)
    rules.push(`[data-ws="tab"]{background-image:${WHITESPACE_TAB};background-size:100% 100%}`)
  }
  if (indentGuides) {
    const ws = showWhitespace ? { space: [WHITESPACE_DOT, '1ch 100%'], tab: [WHITESPACE_TAB, '100% 100%'] } : null
    rules.push(`[data-indent]{background-image:${INDENT_GUIDE};background-size:${guideSize}}`)
    if (ws) {
      for (const [kind, [image, size]] of Object.entries(ws)) {
        rules.push(
          `[data-indent][data-ws="${kind}"]{background-image:${INDENT_GUIDE},${image};background-size:${guideSize},${size}}`
        )
      }
    }
  }
  return rules.join('')
}

export interface LineComment {
  /** One-based and inclusive. */
  startLine: number
  endLine: number
  lines: string
  comment: string
}

export interface CommittedLineComment {
  id: string
  /** One-based and inclusive. */
  startLine: number
  endLine: number
  comment: string
}

interface FileAnnotationMetadata {
  committedIds: readonly string[]
  hasDraft: boolean
}

const EMPTY_COMMITTED_COMMENTS: readonly CommittedLineComment[] = []

function normalizeRange(range: SelectedLineRange | null): { start: number; end: number } | null {
  if (!range) return null
  return { start: Math.min(range.start, range.end), end: Math.max(range.start, range.end) }
}

function mergeOverlappingRanges(comments: readonly CommittedLineComment[]): Array<{ start: number; end: number }> {
  if (comments.length === 0) return []
  const sorted = comments
    .map((comment) => ({
      start: Math.max(1, Math.min(comment.startLine, comment.endLine)),
      end: Math.max(1, Math.max(comment.startLine, comment.endLine))
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Array<{ start: number; end: number }> = [sorted[0]]
  for (let i = 1; i < sorted.length; i += 1) {
    const current = merged[merged.length - 1]
    const next = sorted[i]
    // Merge only overlapping ranges so adjacent comments keep distinct top/bottom edges.
    if (next.start <= current.end) {
      current.end = Math.max(current.end, next.end)
    } else {
      merged.push(next)
    }
  }
  return merged
}

function getCommentRangeEdge(lineNumber: number, ranges: readonly { start: number; end: number }[]): string | null {
  for (const range of ranges) {
    if (lineNumber < range.start) return null
    if (lineNumber <= range.end) {
      if (range.start === range.end) return 'single'
      if (lineNumber === range.start) return 'first'
      if (lineNumber === range.end) return 'last'
      return ''
    }
  }
  return null
}

function syncCommittedCommentRanges(
  container: HTMLElement | null | undefined,
  comments: readonly CommittedLineComment[]
): void {
  const shadowRoot = container?.shadowRoot
  if (!shadowRoot) return
  if (comments.length === 0) {
    for (const element of shadowRoot.querySelectorAll<HTMLElement>('[data-comment-range]')) {
      element.removeAttribute('data-comment-range')
    }
    return
  }
  const merged = mergeOverlappingRanges(comments)
  for (const element of shadowRoot.querySelectorAll<HTMLElement>('[data-line], [data-column-number]')) {
    const rawLine = element.getAttribute('data-line') ?? element.getAttribute('data-column-number')
    const lineNumber = rawLine ? Number(rawLine) : Number.NaN
    const edge = Number.isInteger(lineNumber) ? getCommentRangeEdge(lineNumber, merged) : null
    if (edge !== null) {
      if (element.getAttribute('data-comment-range') !== edge) element.setAttribute('data-comment-range', edge)
    } else if (element.hasAttribute('data-comment-range')) {
      element.removeAttribute('data-comment-range')
    }
  }
}

interface Props {
  location?: FileLocation
  fileName: string
  value: string
  sessionKey?: string
  onChange?: (value: string) => void
  readOnly?: boolean
  wrapLines?: boolean
  expanded?: boolean
  className?: string
  scrollViewportLabel?: string
  /** Columns per tab stop. */
  tabSize?: number
  /** When false, Tab and Shift+Tab move focus instead of indenting. */
  tabIndent?: boolean
  indentGuides?: boolean
  showWhitespace?: boolean
  /** Leaves room so the last line can scroll to the top. */
  scrollPastEnd?: boolean
  /** Turns on a comment button beside each line number; called when a comment is submitted. */
  onLineComment?: (comment: LineComment) => void
  /** Submitted region comments rendered as full-range markers with clickable anchors. */
  committedComments?: readonly CommittedLineComment[]
  onRemoveCommittedComment?: (id: string) => void
  onUpdateCommittedComments?: (comments: CommittedLineComment[]) => void
}

export default function FileEditor({
  fileName,
  value,
  sessionKey,
  onChange,
  readOnly = false,
  wrapLines = false,
  expanded = false,
  className,
  scrollViewportLabel,
  tabSize = 2,
  tabIndent = true,
  indentGuides = false,
  showWhitespace = false,
  scrollPastEnd = false,
  onLineComment,
  committedComments = EMPTY_COMMITTED_COMMENTS,
  onRemoveCommittedComment,
  onUpdateCommittedComments,
  location
}: Props) {
  const { t } = useTranslation()
  const [messageFontSize] = usePreference('chat.message.font_size')
  const [showLineNumbers] = usePreference('chat.code.show_line_numbers')
  const fontSize = messageFontSize - 1
  // Pierre places the caret at a row's integer offsetTop, so fractional rows leave it poking past the line highlight.
  const lineHeight = Math.round(fontSize * 1.6)
  const metrics = useMemo(() => ({ ...DEFAULT_VIRTUAL_FILE_METRICS, lineHeight }), [lineHeight])
  const { activeCodeTheme: theme, isCodeThemeDark } = useCodeStyle()
  const editable = !readOnly && onChange !== undefined
  const [editorModule, setEditorModule] = useState<typeof PierreEdit>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [virtualizer] = useState(() => new Virtualizer())
  const lastEdit = useRef<string | null>(null)
  const [input, setInput] = useState(() => ({ value, file: { name: fileName, contents: value } as FileContents }))
  const liveContents = useRef(value)
  const [dragSelection, setDragSelection] = useState<{ start: number; end: number } | null>(null)
  const [commentDraft, setCommentDraft] = useState<{ start: number; end: number } | null>(null)
  const [focusedCommentRange, setFocusedCommentRange] = useState<{ start: number; end: number } | null>(null)
  const [prevLocation, setPrevLocation] = useState(location)
  const [locationDismissed, setLocationDismissed] = useState(false)
  if (location !== prevLocation) {
    setPrevLocation(location)
    setLocationDismissed(false)
    if (location) setFocusedCommentRange(null)
  }
  const committedCommentsRef = useRef(committedComments)
  committedCommentsRef.current = committedComments
  const groupRef = useRef<HTMLDivElement>(null)
  const fileContainerRef = useRef<HTMLElement | null>(null)
  const fileInstanceRef = useRef<VirtualizedFile<FileAnnotationMetadata> | null>(null)
  const commentable = onLineComment !== undefined
  const showCommentStyles = commentable || committedComments.length > 0

  if (input.value !== value || input.file.name !== fileName) {
    const fileChanged = input.file.name !== fileName
    // Pierre owns the live document; a host draft echo must not replace it.
    const file = value === lastEdit.current && !fileChanged ? input.file : { name: fileName, contents: value }
    if (file !== input.file) liveContents.current = file.contents
    if (fileChanged) {
      setDragSelection(null)
      setCommentDraft(null)
      setFocusedCommentRange(null)
    }
    setInput({ value, file })
  }

  useEffect(() => {
    if (editorModule) return
    setLoadFailed(false)
    let cancelled = false
    void import('@pierre/diffs/edit').then(
      (loaded) => {
        if (!cancelled) setEditorModule(loaded)
      },
      (error) => {
        logger.error('Failed to load file editing', error)
        if (!cancelled) setLoadFailed(true)
      }
    )
    return () => {
      cancelled = true
    }
  }, [editorModule])

  const createEditor = useMemo<EditorFactory<FileAnnotationMetadata, undefined> | undefined>(
    () => editorModule && ((type, options, key) => new editorModule.Editor(type, options, key)),
    [editorModule]
  )
  const handleLineSelectionStart = useCallback((range: SelectedLineRange | null) => {
    setFocusedCommentRange(null)
    setLocationDismissed(true)
    setDragSelection(normalizeRange(range))
  }, [])
  const handleLineSelectionChange = useCallback((range: SelectedLineRange | null) => {
    setDragSelection(normalizeRange(range))
  }, [])
  const handleLineSelectionEnd = useCallback((_range: SelectedLineRange | null) => {
    setDragSelection(null)
  }, [])
  const openCommentDraft = useCallback((range: SelectedLineRange) => {
    setFocusedCommentRange(null)
    setDragSelection(null)
    setLocationDismissed(true)
    setCommentDraft(normalizeRange(range))
  }, [])
  // InteractionManager does not emit onLineSelectionEnd on pointercancel or window blur.
  useEffect(() => {
    if (!dragSelection) return
    const clearDrag = () => setDragSelection(null)
    window.addEventListener('pointercancel', clearDrag)
    window.addEventListener('blur', clearDrag)
    return () => {
      window.removeEventListener('pointercancel', clearDrag)
      window.removeEventListener('blur', clearDrag)
    }
  }, [dragSelection])
  const activeLocationRange = useMemo<{ start: number; end: number } | null>(() => {
    if (!location || locationDismissed) return null
    const lineCount = Math.max(1, value.split(/\r\n|\r|\n/).length)
    const start = Math.min(Math.max(1, location.line), lineCount)
    const end = Math.min(Math.max(start, location.endLine ?? location.line), lineCount)
    return { start, end }
  }, [location, locationDismissed, value])
  /**
   * @quirk pierre-selected-lines-null-not-undefined: Always pass SelectedLineRange | null to <File selectedLines>, never undefined
   * @why @pierre/diffs useFileInstance skips setSelectedLines on undefined and InteractionManager omits onLineSelectionEnd on blur/pointercancel
   * @revisit @pierre/diffs clears selection on undefined props and emits onLineSelectionEnd on pointercancel/blur
   */
  const activeSelectionRange = dragSelection ?? commentDraft ?? focusedCommentRange ?? activeLocationRange ?? null
  // Wrapping a multi-megabyte line (minified bundles, source maps) freezes layout for seconds.
  const canWrap = useMemo(() => !hasUnwrappableLine(value), [value])
  const revealedLocation = useRef<FileLocation | undefined>(undefined)
  const navigationFrame = useRef<number | undefined>(undefined)
  const lastNavigationTop = useRef<number | undefined>(undefined)
  const requestedLocation = useRef<FileLocation | undefined>(undefined)
  const handlePostRender = useCallback<NonNullable<FileOptions<FileAnnotationMetadata, undefined>['onPostRender']>>(
    (node, instance, phase) => {
      if (phase === 'unmount') {
        fileContainerRef.current = null
        fileInstanceRef.current = null
        revealedLocation.current = undefined
        lastNavigationTop.current = undefined
        cancelAnimationFrame(navigationFrame.current ?? 0)
        return
      }
      fileContainerRef.current = node
      fileInstanceRef.current = instance instanceof VirtualizedFile ? instance : null
      syncCommittedCommentRanges(node, committedCommentsRef.current)
      if (requestedLocation.current !== location) {
        requestedLocation.current = location
        lastNavigationTop.current = undefined
        cancelAnimationFrame(navigationFrame.current ?? 0)
      }
      if (!location || locationDismissed) {
        revealedLocation.current = undefined
        return
      }
      if (revealedLocation.current === location || !(instance instanceof VirtualizedFile)) return
      cancelAnimationFrame(navigationFrame.current ?? 0)
      navigationFrame.current = requestAnimationFrame(function revealLocation() {
        const viewport = virtualizer.getRoot()
        if (!node.isConnected || !viewport) return
        const lineCount = Math.max(1, liveContents.current.split(/\r\n|\r|\n/).length)
        const start = Math.min(Math.max(1, location.line), lineCount)
        const position = instance.getLinePosition(start)
        if (!position) return
        const top = virtualizer.getOffsetInScrollContainer(node) + position.top
        const scrollTop = viewport instanceof Document ? window.scrollY : viewport.scrollTop
        const viewportHeight = viewport instanceof Document ? window.innerHeight : viewport.clientHeight
        if (viewportHeight === 0) return
        if (lastNavigationTop.current === top && top >= scrollTop && top < scrollTop + viewportHeight) {
          revealedLocation.current = location
          return
        }
        lastNavigationTop.current = top
        virtualizer.markDOMDirty()
        virtualizer.scrollTo({ top, behavior: 'instant' })
        navigationFrame.current = requestAnimationFrame(revealLocation)
      })
    },
    [location, locationDismissed, virtualizer]
  )
  useLayoutEffect(() => {
    syncCommittedCommentRanges(
      fileContainerRef.current ?? groupRef.current?.querySelector('diffs-container'),
      committedComments
    )
  }, [committedComments])
  const scrollToLineRange = useCallback(
    (start: number, end: number) => {
      const normalized = normalizeRange({ start, end })
      if (!normalized) return
      setCommentDraft(null)
      setLocationDismissed(true)
      setFocusedCommentRange(normalized)
      const instance = fileInstanceRef.current
      const node = fileContainerRef.current
      const viewport = virtualizer.getRoot()
      if (!instance || !node || !viewport) return
      const position = instance.getLinePosition(normalized.start)
      if (!position) return
      const top = virtualizer.getOffsetInScrollContainer(node) + position.top
      const scrollTop = viewport instanceof Document ? window.scrollY : viewport.scrollTop
      const viewportHeight = viewport instanceof Document ? window.innerHeight : viewport.clientHeight
      if (viewportHeight > 0 && (top < scrollTop || top >= scrollTop + viewportHeight)) {
        virtualizer.markDOMDirty()
        virtualizer.scrollTo({ top, behavior: 'instant' })
      }
    },
    [virtualizer]
  )

  const options = useMemo<FileOptions<FileAnnotationMetadata, undefined>>(
    () => ({
      disableFileHeader: true,
      onPostRender: handlePostRender,
      preferredHighlighter: 'highlights',
      useTokenTransformer: true,
      theme,
      themeType: isCodeThemeDark ? 'dark' : 'light',
      overflow: wrapLines && canWrap ? 'wrap' : 'scroll',
      disableLineNumbers: !showLineNumbers,
      ...(commentable && {
        enableGutterUtility: true,
        onGutterUtilityClick: openCommentDraft,
        onLineSelectionStart: handleLineSelectionStart,
        onLineSelectionChange: handleLineSelectionChange,
        onLineSelectionEnd: handleLineSelectionEnd
      }),
      unsafeCSS:
        (theme === CHERRY_CODE_THEME ? CHERRY_EDITOR_CSS : '') +
          whitespaceCss(indentGuides, showWhitespace) +
          (showCommentStyles ? COMMENT_BUTTON_CSS : '') || undefined
    }),
    [
      theme,
      isCodeThemeDark,
      showLineNumbers,
      wrapLines,
      canWrap,
      indentGuides,
      showWhitespace,
      commentable,
      showCommentStyles,
      openCommentDraft,
      handleLineSelectionStart,
      handleLineSelectionChange,
      handleLineSelectionEnd,
      handlePostRender
    ]
  )
  const editorOptions = useMemo<EditorOptions<'file', FileAnnotationMetadata, undefined>>(
    () => ({
      readOnly: !editable,
      ownsVerticalViewport: true,
      clipboard: {
        readText: (type) => (!type || type === 'text/plain' ? navigator.clipboard.readText() : '')
      }
    }),
    [editable]
  )
  const handleChange = useCallback(
    ({ file, lineAnnotations }: { file: FileContents; lineAnnotations?: LineAnnotation<FileAnnotationMetadata>[] }) => {
      lastEdit.current = file.contents
      liveContents.current = file.contents
      // Pierre remaps annotations through edits; follow draft and committed entries by metadata.
      if (lineAnnotations?.length) {
        const draftEntry = lineAnnotations.find((entry) => entry.metadata?.hasDraft)
        if (draftEntry) {
          const end = draftEntry.lineNumber
          setCommentDraft((draft) =>
            draft && draft.end !== end ? { start: Math.max(1, draft.start + end - draft.end), end } : draft
          )
        }
        const currentCommitted = committedCommentsRef.current
        if (onUpdateCommittedComments && currentCommitted.length > 0) {
          const nextEndById = new Map<string, number>()
          for (const entry of lineAnnotations) {
            for (const id of entry.metadata?.committedIds ?? []) nextEndById.set(id, entry.lineNumber)
          }
          let changed = false
          const remapped = currentCommitted.map((comment) => {
            const nextEnd = nextEndById.get(comment.id)
            if (nextEnd === undefined || nextEnd === comment.endLine) return comment
            changed = true
            return {
              ...comment,
              startLine: Math.max(1, comment.startLine + nextEnd - comment.endLine),
              endLine: nextEnd
            }
          })
          if (changed) onUpdateCommittedComments(remapped)
        }
      }
      onChange?.(file.contents)
    },
    [onChange, onUpdateCommittedComments]
  )
  const committedById = useMemo(
    () => new Map(committedComments.map((comment) => [comment.id, comment])),
    [committedComments]
  )
  // An empty list, not undefined: Pierre keeps its previous annotations when the prop is absent.
  // Group by lineNumber so Pierre never renders duplicate slots for the same line.
  const commentAnnotations = useMemo<LineAnnotation<FileAnnotationMetadata>[]>(() => {
    const byLine = new Map<number, { committedIds: string[]; hasDraft: boolean }>()
    for (const comment of committedComments) {
      const endLine = Math.max(1, Math.max(comment.startLine, comment.endLine))
      const bucket = byLine.get(endLine) ?? { committedIds: [], hasDraft: false }
      bucket.committedIds.push(comment.id)
      byLine.set(endLine, bucket)
    }
    if (commentDraft) {
      const bucket = byLine.get(commentDraft.end) ?? { committedIds: [], hasDraft: false }
      bucket.hasDraft = true
      byLine.set(commentDraft.end, bucket)
    }
    return [...byLine.entries()].sort(([a], [b]) => a - b).map(([lineNumber, metadata]) => ({ lineNumber, metadata }))
  }, [commentDraft, committedComments])
  const closeCommentDraft = useCallback((reason: 'escape' | 'blur') => {
    setCommentDraft(null)
    if (reason !== 'escape') return
    // Escape returns to the file; clicking away keeps the user's new focus target.
    requestAnimationFrame(() =>
      groupRef.current
        ?.querySelector('diffs-container')
        ?.shadowRoot?.querySelector<HTMLElement>('[data-content]')
        ?.focus()
    )
  }, [])
  const submitComment = useCallback(
    (comment: string) => {
      if (!commentDraft) return
      const lines = liveContents.current.split(/\r?\n/).slice(commentDraft.start - 1, commentDraft.end)
      onLineComment?.({ startLine: commentDraft.start, endLine: commentDraft.end, lines: lines.join('\n'), comment })
      // No refocus: the composer takes focus when it inserts the chip.
      setCommentDraft(null)
    },
    [commentDraft, onLineComment]
  )
  const removeCommittedComment = useCallback(
    (comment: CommittedLineComment) => {
      setFocusedCommentRange((current) =>
        current && current.start === comment.startLine && current.end === comment.endLine ? null : current
      )
      onRemoveCommittedComment?.(comment.id)
    },
    [onRemoveCommittedComment]
  )
  const clearTransientSelection = useCallback(() => {
    setFocusedCommentRange(null)
    setLocationDismissed(true)
  }, [])
  const handleGroupPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!focusedCommentRange && !activeLocationRange) return
      const path = event.nativeEvent.composedPath()
      const keepSelection = path.some(
        (node) =>
          node instanceof Element &&
          (node.hasAttribute('data-committed-comment-anchor') ||
            node.hasAttribute('data-file-comment-box') ||
            node.hasAttribute('data-utility-button'))
      )
      if (!keepSelection) clearTransientSelection()
    },
    [activeLocationRange, clearTransientSelection, focusedCommentRange]
  )
  const handleGroupKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.nativeEvent.isComposing || event.key !== 'Escape' || commentDraft) return
      if (!focusedCommentRange && !activeLocationRange) return
      clearTransientSelection()
    },
    [activeLocationRange, clearTransientSelection, commentDraft, focusedCommentRange]
  )
  const attachViewport = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) {
        virtualizer.cleanUp()
        return
      }
      let root = node.parentElement
      if (expanded) {
        while (root && !/(auto|scroll|overlay)/.test(getComputedStyle(root).overflowY)) root = root.parentElement
      }
      virtualizer.setup(expanded ? (root ?? document) : node, expanded ? node : undefined)
    },
    [expanded, virtualizer]
  )
  const file = (
    <File
      file={input.file}
      metrics={metrics}
      options={options}
      edit={createEditor !== undefined}
      editorOptions={editorOptions}
      editStateKey={sessionKey}
      onEditChange={editable ? handleChange : undefined}
      onEditComplete={() => 'accept'}
      lineAnnotations={commentAnnotations}
      // Always pass null instead of undefined so Pierre clears stale highlights when comments or location disappear.
      selectedLines={activeSelectionRange}
      renderAnnotation={
        showCommentStyles
          ? (annotation) => {
              const metadata = annotation.metadata
              if (!metadata) return null
              const items = metadata.committedIds
                .map((id) => committedById.get(id))
                .filter((item): item is CommittedLineComment => item !== undefined)
              const hasDraft = metadata.hasDraft && commentDraft !== null
              if (items.length === 0 && !hasDraft) return null
              return (
                <>
                  {items.map((item) => {
                    const rangeText = formatLineRangeLabel(item.startLine, item.endLine)
                    return (
                      <div
                        key={item.id}
                        data-committed-comment-anchor={item.id}
                        className="sticky left-2 mx-2 my-1 flex w-fit max-w-[min(42rem,calc(100cqw-6rem))] items-center gap-1 rounded-md border border-border bg-card/95 px-2 py-1 font-sans text-xs shadow-xs">
                        <button
                          type="button"
                          onClick={() => scrollToLineRange(item.startLine, item.endLine)}
                          className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left hover:underline focus-visible:underline">
                          <MessageSquareText size={12} className="shrink-0 text-primary" aria-hidden />
                          <span className="shrink-0 font-mono font-medium text-primary">{rangeText}</span>
                          <span className="truncate text-muted-foreground">{item.comment}</span>
                        </button>
                        {onRemoveCommittedComment ? (
                          <button
                            type="button"
                            aria-label={t('common.delete')}
                            onClick={() => removeCommittedComment(item)}
                            className="ml-0.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground">
                            <X size={12} aria-hidden />
                          </button>
                        ) : null}
                      </div>
                    )
                  })}
                  {hasDraft ? (
                    // Unwrapped rows are as wide as the longest line; size to the visible editor and stay in view.
                    <FileCommentBox
                      rangeLabel={formatLineRangeLabel(commentDraft.start, commentDraft.end)}
                      className="sticky left-2 mx-2 my-1.5 max-w-[min(42rem,calc(100cqw-6rem))]"
                      onSubmit={submitComment}
                      onCancel={closeCommentDraft}
                    />
                  ) : null}
                </>
              )
            }
          : undefined
      }
      style={
        {
          '--diffs-font-family': 'var(--code-font-family)',
          '--diffs-font-size': `${fontSize}px`,
          '--diffs-line-height': `${lineHeight}px`,
          '--diffs-tab-size': tabSize
        } as CSSProperties
      }
    />
  )
  const surface = (
    <div
      ref={attachViewport}
      role={scrollViewportLabel && !expanded ? 'region' : undefined}
      aria-label={!expanded ? scrollViewportLabel : undefined}
      tabIndex={scrollViewportLabel && !expanded ? 0 : undefined}
      className={cn(
        'pb-[var(--chat-composer-inset,0px)]',
        expanded ? 'min-h-full' : 'h-full min-h-0 overflow-auto',
        scrollViewportLabel &&
          !expanded &&
          'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring'
      )}>
      <div>{createEditor ? <EditProvider createEditor={createEditor}>{file}</EditProvider> : file}</div>
      {scrollPastEnd && !expanded ? <div aria-hidden style={{ height: `calc(100% - ${lineHeight}px)` }} /> : null}
    </div>
  )

  return (
    <div
      ref={groupRef}
      role="group"
      aria-label={fileName}
      onPointerDown={handleGroupPointerDown}
      onKeyDown={handleGroupKeyDown}
      className={cn(
        'flex min-h-0 flex-1 flex-col select-text',
        // The comment box sizes itself against the visible editor width.
        showCommentStyles && '@container',
        !expanded && 'overflow-hidden',
        className
      )}
      onKeyDownCapture={
        tabIndent
          ? undefined
          : (event) => {
              // Pierre binds Tab to indent and cannot unbind it, so keep the key from reaching the editor.
              if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) event.stopPropagation()
            }
      }>
      {loadFailed ? <p role="alert">{t('file_preview.load_error.description')}</p> : null}
      <PierreWorkerPoolProvider>
        <VirtualizerContext value={virtualizer}>{surface}</VirtualizerContext>
      </PierreWorkerPoolProvider>
    </div>
  )
}

import type {
  AnnotationSide,
  DiffLineAnnotation as PierreDiffLineAnnotation,
  FileDiffContentsLoader,
  FileDiffMetadata,
  FileDiffOptions,
  SelectedLineRange
} from '@pierre/diffs'
import * as PierreReact from '@pierre/diffs/react'
import {
  type ComponentType,
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import type { DiffLineAnnotation, DiffLineRange } from '@cherrystudio/protocol/ui/diff'
import { CHERRY_CODE_THEME } from '@cherrystudio/ui/code-highlight'
import FileCommentBox from '@renderer/components/FileCommentBox'
import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import { DiffLane, heavyEdits } from '@renderer/services/agentDiff'
import { CHERRY_EDITOR_CSS, COMMENT_BUTTON_CSS, excerptGutterCSS } from '@renderer/utils/pierreCodeTheme'
import { cn } from '@renderer/utils/style'

import { buildFileDiffItems, type StyledDiffSource, type BuiltDiffItem } from './diffParser'
import { DiffSkeleton } from './DiffSkeleton'
import { PierreWorkerPoolProvider } from './PierreWorkerPoolProvider'

export function needsDiffWorker(source: StyledDiffSource) {
  if (typeof Worker === 'undefined' || source.kind === 'file-diff') return false
  if (source.kind === 'patch') return heavyEdits([{ newString: source.patch }])
  if (source.kind === 'contents') return heavyEdits([{ oldString: source.oldContents, newString: source.newContents }])
  return heavyEdits(source.hunks)
}

const parser = new DiffLane<StyledDiffSource, BuiltDiffItem[]>(
  () => new Worker(new URL('./diffParser.worker.ts', import.meta.url), { type: 'module' })
)
// Entries live only as long as the corresponding bounded host preview or expanded context.
const parsedFiles = new WeakMap<object, BuiltDiffItem[]>()
const EMPTY_ITEMS: BuiltDiffItem[] = []

// Pierre treats undefined lineAnnotations as "keep prior annotations", so always pass an empty array when idle.
const EMPTY_LINE_ANNOTATIONS: never[] = []
const SPLIT_WRAP_CSS =
  '[data-diff-type="split"][data-overflow="wrap"]{--diffs-code-grid:var(--diffs-grid-number-column-width) minmax(0,1fr)}'

export type DiffLineComment =
  | {
      coordinateSpace: 'file'
      side: AnnotationSide
      /** One-based and inclusive within the chosen file side. */
      startLine: number
      endLine: number
      lines: string
      comment: string
    }
  | {
      coordinateSpace: 'excerpt'
      side: AnnotationSide
      lines: string
      comment: string
    }

export type { StyledDiffSource } from './diffParser'

export interface StyledDiffViewProps<TAnnotation = unknown> {
  source: StyledDiffSource
  contentVersion?: object
  diffStyle?: 'unified' | 'split'
  overflow?: 'scroll' | 'wrap'
  diffIndicators?: 'classic' | 'bars' | 'none'
  lineDiffType?: 'word-alt' | 'word' | 'char' | 'none'
  disableFileHeader?: boolean
  disableLineNumbers?: boolean
  hunkSeparators?: 'simple' | 'metadata' | 'line-info' | 'line-info-basic'
  expandUnchanged?: boolean
  enableLineSelection?: boolean
  loadDiffFiles?: FileDiffContentsLoader
  lineAnnotations?: readonly DiffLineAnnotation<TAnnotation>[]
  renderAnnotation?: (annotation: DiffLineAnnotation<TAnnotation>) => ReactNode
  onGutterAction?: (range: DiffLineRange) => void
  onLineComment?: (comment: DiffLineComment) => void
  onCommentDraftOpenChange?: (open: boolean) => void
  emptyMessage?: string
  className?: string
  fontSize?: number
  lineHeight?: number
}

interface CommentDraft {
  hunkIndex: number
  side: AnnotationSide
  start: number
  end: number
}

/**
 * Extracts 1-based inclusive line text from either full (`!isPartial`) or partial hunk metadata.
 * Strips trailing line endings so callers join clean lines regardless of Pierre's internal storage.
 */
export function extractDiffLines(
  fileDiff: FileDiffMetadata | undefined,
  side: AnnotationSide,
  startLine: number,
  endLine: number
): string {
  if (!fileDiff) return ''
  const start = Math.min(startLine, endLine)
  const end = Math.max(startLine, endLine)
  if (end < 1) return ''
  const sourceLines = side === 'deletions' ? fileDiff.deletionLines : fileDiff.additionLines
  if (!sourceLines?.length) return ''

  if (!fileDiff.isPartial) {
    return sourceLines
      .slice(Math.max(0, start - 1), end)
      .map((line) => line.replace(/\r?\n$/, ''))
      .join('\n')
  }

  const collected: string[] = []
  for (const hunk of fileDiff.hunks) {
    let delLine = hunk.deletionStart
    let addLine = hunk.additionStart
    for (const item of hunk.hunkContent) {
      if (item.type === 'context') {
        const lineStart = side === 'deletions' ? delLine : addLine
        const indexStart = side === 'deletions' ? item.deletionLineIndex : item.additionLineIndex
        for (let offset = 0; offset < item.lines; offset++) {
          const lineNum = lineStart + offset
          if (lineNum >= start && lineNum <= end) {
            const line = sourceLines[indexStart + offset]
            if (line !== undefined) collected.push(line.replace(/\r?\n$/, ''))
          }
        }
        delLine += item.lines
        addLine += item.lines
        continue
      }
      if (side === 'deletions') {
        for (let offset = 0; offset < item.deletions; offset++) {
          const lineNum = delLine + offset
          if (lineNum >= start && lineNum <= end) {
            const line = sourceLines[item.deletionLineIndex + offset]
            if (line !== undefined) collected.push(line.replace(/\r?\n$/, ''))
          }
        }
      } else {
        for (let offset = 0; offset < item.additions; offset++) {
          const lineNum = addLine + offset
          if (lineNum >= start && lineNum <= end) {
            const line = sourceLines[item.additionLineIndex + offset]
            if (line !== undefined) collected.push(line.replace(/\r?\n$/, ''))
          }
        }
      }
      delLine += item.deletions
      addLine += item.additions
    }
  }
  return collected.join('\n')
}

function excerptLineOptions(side: AnnotationSide, split: boolean, commentable: boolean) {
  // Pierre uses the addition coordinate for unified context rows.
  const unifiedRow =
    side === 'deletions' ? '[data-line-type="change-deletion"]' : ':not([data-line-type="change-deletion"])'
  const scope = split ? `[data-code][data-${side}]` : `[data-unified] [data-column-number]${unifiedRow}`
  return {
    css: split ? excerptGutterCSS(scope, commentable) : '',
    onPostRender(node: HTMLElement) {
      // Keep the cell and its excerpt coordinates for selection and line comments.
      for (const number of node.shadowRoot?.querySelectorAll(`${scope} [data-line-number-content]`) ?? []) {
        number.textContent = ''
      }
    }
  }
}

function StyledDiffItem<TAnnotation = unknown>({
  item,
  hunkIndex,
  baseOptions,
  commentDraft,
  onOpenCommentDraft,
  onSubmitComment,
  onCloseCommentDraft,
  commentable,
  enableLineSelection,
  onGutterAction,
  externalAnnotations,
  renderExternalAnnotation,
  diffStyleVars
}: {
  item: BuiltDiffItem
  hunkIndex: number
  baseOptions: Omit<FileDiffOptions<TAnnotation | undefined, undefined>, 'enableGutterUtility' | 'onGutterUtilityClick'>
  commentDraft: CommentDraft | null
  onOpenCommentDraft: (hunkIndex: number, range: SelectedLineRange) => void
  onSubmitComment: (item: BuiltDiffItem, comment: string) => void
  onCloseCommentDraft: () => void
  commentable: boolean
  enableLineSelection: boolean
  onGutterAction?: (range: DiffLineRange) => void
  externalAnnotations?: readonly DiffLineAnnotation<TAnnotation>[]
  renderExternalAnnotation?: (annotation: DiffLineAnnotation<TAnnotation>) => ReactNode
  diffStyleVars: CSSProperties
}) {
  const { fileDiff, hasDeletionFileLines, hasAdditionFileLines } = item
  const hideLineNumbers = Boolean(baseOptions.disableLineNumbers || (!hasDeletionFileLines && !hasAdditionFileLines))
  const gutterInteractive = commentable || onGutterAction !== undefined

  const handleGutterClick = useCallback(
    (range: SelectedLineRange) => {
      if (onGutterAction) {
        onGutterAction(range)
        return
      }
      onOpenCommentDraft(hunkIndex, range)
    },
    [hunkIndex, onGutterAction, onOpenCommentDraft]
  )

  const options = useMemo<FileDiffOptions<TAnnotation | undefined, undefined>>(() => {
    const excerpt =
      !hideLineNumbers && hasDeletionFileLines !== hasAdditionFileLines
        ? excerptLineOptions(
            hasDeletionFileLines ? 'additions' : 'deletions',
            baseOptions.diffStyle === 'split',
            gutterInteractive
          )
        : undefined
    return {
      ...baseOptions,
      disableLineNumbers: hideLineNumbers,
      ...(excerpt && { unsafeCSS: (baseOptions.unsafeCSS ?? '') + excerpt.css, onPostRender: excerpt.onPostRender }),
      ...(gutterInteractive ? { enableGutterUtility: true, onGutterUtilityClick: handleGutterClick } : undefined)
    }
  }, [baseOptions, hideLineNumbers, hasDeletionFileLines, hasAdditionFileLines, gutterInteractive, handleGutterClick])

  const activeDraft = commentDraft?.hunkIndex === hunkIndex ? commentDraft : null
  const lineAnnotations = useMemo<PierreDiffLineAnnotation<TAnnotation | undefined>[]>(() => {
    if (externalAnnotations !== undefined) {
      return externalAnnotations.length > 0
        ? ([...externalAnnotations] as PierreDiffLineAnnotation<TAnnotation | undefined>[])
        : EMPTY_LINE_ANNOTATIONS
    }
    return activeDraft
      ? ([{ side: activeDraft.side, lineNumber: activeDraft.end }] as PierreDiffLineAnnotation<
          TAnnotation | undefined
        >[])
      : EMPTY_LINE_ANNOTATIONS
  }, [activeDraft, externalAnnotations])

  const FileDiffComponent = PierreReact.FileDiff as
    | ComponentType<PierreReact.FileDiffProps<TAnnotation | undefined, undefined>>
    | undefined
  if (!FileDiffComponent) return null

  const renderAnnotationProp = renderExternalAnnotation
    ? (annotation: PierreDiffLineAnnotation<TAnnotation | undefined>) =>
        renderExternalAnnotation(annotation as DiffLineAnnotation<TAnnotation>)
    : commentable && activeDraft
      ? () => (
          <FileCommentBox
            className="sticky left-2 mx-2 my-1.5 max-w-[min(42rem,calc(100cqw-6rem))]"
            onSubmit={(comment) => onSubmitComment(item, comment)}
            onCancel={onCloseCommentDraft}
          />
        )
      : undefined

  return (
    <FileDiffComponent
      fileDiff={fileDiff}
      options={options}
      lineAnnotations={lineAnnotations}
      selectedLines={enableLineSelection ? undefined : commentable ? null : undefined}
      renderAnnotation={renderAnnotationProp}
      style={diffStyleVars}
    />
  )
}

export function StyledDiffView<TAnnotation = unknown>({
  source,
  contentVersion,
  diffStyle = 'unified',
  overflow = 'scroll',
  diffIndicators = 'bars',
  lineDiffType,
  disableFileHeader = false,
  disableLineNumbers = false,
  hunkSeparators = 'line-info',
  expandUnchanged = false,
  enableLineSelection = false,
  loadDiffFiles,
  lineAnnotations,
  renderAnnotation,
  onGutterAction,
  onLineComment,
  onCommentDraftOpenChange,
  emptyMessage,
  className,
  fontSize,
  lineHeight
}: StyledDiffViewProps<TAnnotation>) {
  const { t, i18n } = useTranslation()
  const language = i18n?.resolvedLanguage || i18n?.language
  const { activeCodeTheme, isCodeThemeDark } = useCodeStyle()
  const themeType: 'dark' | 'light' = isCodeThemeDark ? 'dark' : 'light'
  const commentable = onLineComment !== undefined
  const gutterInteractive = commentable || onGutterAction !== undefined
  const [commentDraft, setCommentDraft] = useState<CommentDraft | null>(null)

  const sourceKind = source.kind
  const sourceFilePath = source.kind === 'file-diff' ? source.fileDiff.name : source.filePath
  const sourcePreviousPath = source.kind === 'file-diff' ? undefined : source.previousPath
  const sourceHunks = source.kind === 'hunks' ? source.hunks : undefined
  const sourcePatch = source.kind === 'patch' ? source.patch : undefined
  const sourceOldContents = source.kind === 'contents' ? source.oldContents : undefined
  const sourceNewContents = source.kind === 'contents' ? source.newContents : undefined
  const sourceFileDiff = source.kind === 'file-diff' ? source.fileDiff : undefined

  const stableSource = useMemo<StyledDiffSource | null>(() => {
    if (sourceKind === 'file-diff' && sourceFileDiff) return { kind: 'file-diff', fileDiff: sourceFileDiff }
    if (sourceKind === 'contents' && sourceOldContents !== undefined && sourceNewContents !== undefined) {
      return {
        kind: 'contents',
        filePath: sourceFilePath,
        previousPath: sourcePreviousPath,
        oldContents: sourceOldContents,
        newContents: sourceNewContents
      }
    }
    if (sourceKind === 'hunks' && sourceHunks) {
      return {
        kind: 'hunks',
        filePath: sourceFilePath,
        previousPath: sourcePreviousPath,
        hunks: sourceHunks
      }
    }
    if (sourceKind === 'patch' && sourcePatch !== undefined) {
      return {
        kind: 'patch',
        filePath: sourceFilePath,
        previousPath: sourcePreviousPath,
        patch: sourcePatch
      }
    }
    return null
  }, [
    sourceKind,
    sourceFilePath,
    sourcePreviousPath,
    sourceHunks,
    sourcePatch,
    sourceOldContents,
    sourceNewContents,
    sourceFileDiff
  ])

  const [parsed, setParsed] = useState<{ source: StyledDiffSource; items: BuiltDiffItem[] }>()
  const cached = contentVersion && parsedFiles.get(contentVersion)
  const deferred = !cached && stableSource && needsDiffWorker(stableSource)
  const immediate = useMemo(() => {
    if (cached) return cached
    if (!stableSource || deferred) return EMPTY_ITEMS
    try {
      return buildFileDiffItems(stableSource)
    } catch {
      return EMPTY_ITEMS
    }
  }, [stableSource, deferred, cached])
  useEffect(() => {
    if (!stableSource || !deferred) return
    const controller = new AbortController()
    void parser.run(stableSource, controller.signal).then(
      (items) => {
        if (controller.signal.aborted) return
        if (
          contentVersion &&
          items.length &&
          items.reduce((n, item) => n + item.fileDiff.additionLines.length + item.fileDiff.deletionLines.length, 0) <=
            16000
        ) {
          parsedFiles.set(contentVersion, items)
        }
        setParsed({ source: stableSource, items })
      },
      () => {
        if (!controller.signal.aborted) setParsed({ source: stableSource, items: EMPTY_ITEMS })
      }
    )
    return () => controller.abort()
  }, [stableSource, deferred, contentVersion])
  const diffItems = deferred
    ? parsed?.source === stableSource
      ? (parsed?.items ?? EMPTY_ITEMS)
      : EMPTY_ITEMS
    : immediate

  // Clear open comment box when switching files or diff sources.
  useEffect(() => {
    setCommentDraft(null)
  }, [diffItems])

  useEffect(() => {
    onCommentDraftOpenChange?.(commentDraft !== null)
  }, [commentDraft, onCommentDraftOpenChange])

  const openCommentDraft = useCallback((hunkIndex: number, range: SelectedLineRange) => {
    const side: AnnotationSide = range.endSide ?? range.side ?? 'additions'
    setCommentDraft({
      hunkIndex,
      side,
      start: Math.min(range.start, range.end),
      end: Math.max(range.start, range.end)
    })
  }, [])

  const closeCommentDraft = useCallback(() => {
    setCommentDraft(null)
  }, [])

  const submitComment = useCallback(
    (item: BuiltDiffItem, comment: string) => {
      if (!commentDraft || !onLineComment) return
      const lines = extractDiffLines(item.fileDiff, commentDraft.side, commentDraft.start, commentDraft.end)
      const hasFileCoords = commentDraft.side === 'deletions' ? item.hasDeletionFileLines : item.hasAdditionFileLines
      if (hasFileCoords) {
        onLineComment({
          coordinateSpace: 'file',
          side: commentDraft.side,
          startLine: commentDraft.start,
          endLine: commentDraft.end,
          lines,
          comment
        })
      } else {
        onLineComment({
          coordinateSpace: 'excerpt',
          side: commentDraft.side,
          lines,
          comment
        })
      }
      setCommentDraft(null)
    },
    [commentDraft, onLineComment]
  )

  const baseOptions = useMemo<
    Omit<FileDiffOptions<TAnnotation | undefined, undefined>, 'enableGutterUtility' | 'onGutterUtilityClick'>
  >(
    () => ({
      preferredHighlighter: 'highlights',
      useTokenTransformer: true,
      theme: activeCodeTheme,
      themeType,
      diffStyle,
      overflow,
      diffIndicators,
      ...(lineDiffType ? { lineDiffType } : undefined),
      disableFileHeader,
      disableLineNumbers,
      hunkSeparators,
      formatUnmodifiedLines:
        language === 'zh-CN' ? (count: number) => t('agent.diff.unmodified_lines', { count }) : undefined,
      expandUnchanged,
      ...(enableLineSelection ? { enableLineSelection: true } : undefined),
      ...(loadDiffFiles ? { loadDiffFiles } : undefined),
      unsafeCSS:
        (activeCodeTheme === CHERRY_CODE_THEME ? CHERRY_EDITOR_CSS : '[data-gutter]{position:relative}') +
        (gutterInteractive ? COMMENT_BUTTON_CSS : '') +
        (diffStyle === 'split' && overflow === 'wrap' ? SPLIT_WRAP_CSS : '')
    }),
    [
      activeCodeTheme,
      themeType,
      diffStyle,
      overflow,
      diffIndicators,
      lineDiffType,
      disableFileHeader,
      disableLineNumbers,
      hunkSeparators,
      expandUnchanged,
      enableLineSelection,
      loadDiffFiles,
      language,
      t,
      gutterInteractive
    ]
  )

  const diffStyleVars = useMemo(
    () =>
      ({
        '--diffs-font-family': 'var(--code-font-family)',
        ...(fontSize !== undefined ? { '--diffs-font-size': `${fontSize}px` } : undefined),
        ...(lineHeight !== undefined ? { '--diffs-line-height': `${lineHeight}px` } : undefined)
      }) as CSSProperties,
    [fontSize, lineHeight]
  )

  if (deferred && parsed?.source !== stableSource) return <DiffSkeleton split={diffStyle === 'split'} />
  if (!diffItems.length) {
    return emptyMessage ? (
      <div className={cn('px-3 py-4 text-xs text-muted-foreground', className)}>{emptyMessage}</div>
    ) : null
  }

  const showMultiHunkDividers = sourceKind === 'hunks' && diffItems.length > 1

  return (
    <PierreWorkerPoolProvider>
      <div className={cn('min-w-0 select-text', gutterInteractive && '@container', className)}>
        {diffItems.map((diffItem, index) => {
          const item = (
            <StyledDiffItem
              key={`${diffItem.fileDiff.name}-${index}`}
              item={diffItem}
              hunkIndex={index}
              baseOptions={baseOptions}
              commentDraft={commentDraft}
              onOpenCommentDraft={openCommentDraft}
              onSubmitComment={submitComment}
              onCloseCommentDraft={closeCommentDraft}
              commentable={commentable}
              enableLineSelection={enableLineSelection}
              onGutterAction={onGutterAction}
              externalAnnotations={lineAnnotations}
              renderExternalAnnotation={renderAnnotation}
              diffStyleVars={diffStyleVars}
            />
          )
          if (!showMultiHunkDividers) return item
          return (
            <div
              key={`${diffItem.fileDiff.name}-${index}`}
              className={cn('overflow-hidden rounded-md border border-border-subtle', index > 0 && 'mt-2.5')}>
              <div
                data-testid="styled-diff-hunk-header"
                className="border-b border-border-subtle bg-background-subtle/70 px-2.5 py-1 font-code text-[11px] text-muted-foreground select-none">
                {t('agent.diff.hunk_section_label', { index: index + 1, total: diffItems.length })}
              </div>
              {item}
            </div>
          )
        })}
      </div>
    </PierreWorkerPoolProvider>
  )
}

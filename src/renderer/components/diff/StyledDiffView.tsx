import * as PierreDiffs from '@pierre/diffs'
import type {
  AnnotationSide,
  DiffLineAnnotation,
  FileDiffContentsLoader,
  FileDiffMetadata,
  FileDiffOptions,
  SelectedLineRange
} from '@pierre/diffs'
import * as PierreReact from '@pierre/diffs/react'
import { type CSSProperties, useCallback, useEffect, useMemo, useState } from 'react'

import type { DiffFileHunk } from '@cherrystudio/protocol/ui/diff'
import { CHERRY_CODE_THEME } from '@cherrystudio/ui/code-highlight'
import { loggerService } from '@logger'
import FileCommentBox from '@renderer/components/FileCommentBox'
import { useCodeStyle } from '@renderer/hooks/useCodeStyle'
import { CHERRY_EDITOR_CSS, COMMENT_BUTTON_CSS } from '@renderer/utils/pierreCodeTheme'
import { cn } from '@renderer/utils/style'

import { PierreWorkerPoolProvider } from './PierreWorkerPoolProvider'

const logger = loggerService.withContext('StyledDiffView')

// Pierre treats undefined lineAnnotations as "keep prior annotations", so always pass an empty array when idle.
const EMPTY_LINE_ANNOTATIONS: DiffLineAnnotation<undefined>[] = []

export interface DiffLineComment {
  side: AnnotationSide
  /** One-based and inclusive within the chosen diff side. */
  startLine: number
  endLine: number
  lines: string
  comment: string
}

export type StyledDiffSource =
  | {
      kind: 'hunks'
      filePath: string
      previousPath?: string | null
      hunks: readonly DiffFileHunk[]
    }
  | {
      kind: 'patch'
      filePath: string
      previousPath?: string | null
      patch: string
    }
  | {
      kind: 'file-diff'
      fileDiff: FileDiffMetadata
    }

export interface StyledDiffViewProps {
  source: StyledDiffSource
  diffStyle?: 'unified' | 'split'
  overflow?: 'scroll' | 'wrap'
  diffIndicators?: 'classic' | 'bars' | 'none'
  disableFileHeader?: boolean
  disableLineNumbers?: boolean
  hunkSeparators?: 'simple' | 'metadata' | 'line-info' | 'line-info-basic'
  loadDiffFiles?: FileDiffContentsLoader
  onLineComment?: (comment: DiffLineComment) => void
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

function buildFileDiffs(source: StyledDiffSource): FileDiffMetadata[] {
  if (source.kind === 'file-diff') return [source.fileDiff]
  if (source.kind === 'hunks') {
    if (!source.hunks.length) return []
    const oldName = source.previousPath ?? source.filePath
    return source.hunks.map((hunk) =>
      PierreDiffs.parseDiffFromFile(
        { name: oldName, contents: hunk.oldString ?? '' },
        { name: source.filePath, contents: hunk.newString ?? '' }
      )
    )
  }
  if (!source.patch.trim()) return []
  try {
    const parsedPatches = PierreDiffs.parsePatchFiles?.(source.patch) ?? []
    return parsedPatches.flatMap((patch) => patch.files)
  } catch (error) {
    logger.warn('Failed to parse diff patch', { error: error instanceof Error ? error.message : String(error) })
    return []
  }
}

function StyledDiffItem({
  fileDiff,
  hunkIndex,
  baseOptions,
  commentDraft,
  onOpenCommentDraft,
  onSubmitComment,
  onCloseCommentDraft,
  commentable,
  diffStyleVars
}: {
  fileDiff: FileDiffMetadata
  hunkIndex: number
  baseOptions: Omit<FileDiffOptions<undefined, undefined>, 'enableGutterUtility' | 'onGutterUtilityClick'>
  commentDraft: CommentDraft | null
  onOpenCommentDraft: (hunkIndex: number, range: SelectedLineRange) => void
  onSubmitComment: (fileDiff: FileDiffMetadata, comment: string) => void
  onCloseCommentDraft: () => void
  commentable: boolean
  diffStyleVars: CSSProperties
}) {
  const handleGutterClick = useCallback(
    (range: SelectedLineRange) => {
      onOpenCommentDraft(hunkIndex, range)
    },
    [hunkIndex, onOpenCommentDraft]
  )

  const options = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      ...baseOptions,
      ...(commentable ? { enableGutterUtility: true, onGutterUtilityClick: handleGutterClick } : undefined)
    }),
    [baseOptions, commentable, handleGutterClick]
  )

  const activeDraft = commentDraft?.hunkIndex === hunkIndex ? commentDraft : null
  const lineAnnotations = useMemo<DiffLineAnnotation<undefined>[]>(
    () => (activeDraft ? [{ side: activeDraft.side, lineNumber: activeDraft.end }] : EMPTY_LINE_ANNOTATIONS),
    [activeDraft]
  )

  const FileDiffComponent = PierreReact.FileDiff
  if (!FileDiffComponent) return null

  return (
    <FileDiffComponent
      fileDiff={fileDiff}
      options={options}
      lineAnnotations={lineAnnotations}
      selectedLines={commentable ? null : undefined}
      renderAnnotation={
        commentable && activeDraft
          ? () => (
              <FileCommentBox
                className="sticky left-2 mx-2 my-1.5 max-w-[min(42rem,calc(100cqw-6rem))]"
                onSubmit={(comment) => onSubmitComment(fileDiff, comment)}
                onCancel={onCloseCommentDraft}
              />
            )
          : undefined
      }
      style={diffStyleVars}
    />
  )
}

export function StyledDiffView({
  source,
  diffStyle = 'unified',
  overflow = 'scroll',
  diffIndicators = 'bars',
  disableFileHeader = false,
  disableLineNumbers = false,
  hunkSeparators = 'line-info',
  loadDiffFiles,
  onLineComment,
  emptyMessage,
  className,
  fontSize,
  lineHeight
}: StyledDiffViewProps) {
  const { activeCodeTheme, isCodeThemeDark } = useCodeStyle()
  const themeType: 'dark' | 'light' = isCodeThemeDark ? 'dark' : 'light'
  const commentable = onLineComment !== undefined
  const [commentDraft, setCommentDraft] = useState<CommentDraft | null>(null)

  const sourceKind = source.kind
  const sourceFilePath = source.kind === 'file-diff' ? source.fileDiff.name : source.filePath
  const sourcePreviousPath = source.kind === 'file-diff' ? undefined : source.previousPath
  const sourceHunks = source.kind === 'hunks' ? source.hunks : undefined
  const sourcePatch = source.kind === 'patch' ? source.patch : undefined
  const sourceFileDiff = source.kind === 'file-diff' ? source.fileDiff : undefined

  const fileDiffs = useMemo(() => {
    if (sourceKind === 'file-diff' && sourceFileDiff)
      return buildFileDiffs({ kind: 'file-diff', fileDiff: sourceFileDiff })
    if (sourceKind === 'hunks' && sourceHunks) {
      return buildFileDiffs({
        kind: 'hunks',
        filePath: sourceFilePath,
        previousPath: sourcePreviousPath,
        hunks: sourceHunks
      })
    }
    if (sourceKind === 'patch' && sourcePatch !== undefined) {
      return buildFileDiffs({
        kind: 'patch',
        filePath: sourceFilePath,
        previousPath: sourcePreviousPath,
        patch: sourcePatch
      })
    }
    return []
  }, [sourceKind, sourceFilePath, sourcePreviousPath, sourceHunks, sourcePatch, sourceFileDiff])

  // Clear open comment box when switching files or diff sources.
  useEffect(() => {
    setCommentDraft(null)
  }, [fileDiffs])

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
    (fileDiff: FileDiffMetadata, comment: string) => {
      if (!commentDraft || !onLineComment) return
      const lines = extractDiffLines(fileDiff, commentDraft.side, commentDraft.start, commentDraft.end)
      onLineComment({
        side: commentDraft.side,
        startLine: commentDraft.start,
        endLine: commentDraft.end,
        lines,
        comment
      })
      setCommentDraft(null)
    },
    [commentDraft, onLineComment]
  )

  const baseOptions = useMemo<
    Omit<FileDiffOptions<undefined, undefined>, 'enableGutterUtility' | 'onGutterUtilityClick'>
  >(
    () => ({
      preferredHighlighter: 'highlights',
      useTokenTransformer: true,
      theme: activeCodeTheme,
      themeType,
      diffStyle,
      overflow,
      diffIndicators,
      disableFileHeader,
      disableLineNumbers,
      hunkSeparators,
      ...(loadDiffFiles ? { loadDiffFiles } : undefined),
      unsafeCSS:
        (activeCodeTheme === CHERRY_CODE_THEME ? CHERRY_EDITOR_CSS : '[data-gutter]{position:relative}') +
        (commentable ? COMMENT_BUTTON_CSS : '')
    }),
    [
      activeCodeTheme,
      themeType,
      diffStyle,
      overflow,
      diffIndicators,
      disableFileHeader,
      disableLineNumbers,
      hunkSeparators,
      loadDiffFiles,
      commentable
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

  if (!fileDiffs.length) {
    return emptyMessage ? (
      <div className={cn('px-3 py-4 text-xs text-muted-foreground', className)}>{emptyMessage}</div>
    ) : null
  }

  return (
    <PierreWorkerPoolProvider>
      <div className={cn('min-w-0 select-text', commentable && '@container', className)}>
        {fileDiffs.map((fileDiff, index) => (
          <StyledDiffItem
            key={`${fileDiff.name}-${index}`}
            fileDiff={fileDiff}
            hunkIndex={index}
            baseOptions={baseOptions}
            commentDraft={commentDraft}
            onOpenCommentDraft={openCommentDraft}
            onSubmitComment={submitComment}
            onCloseCommentDraft={closeCommentDraft}
            commentable={commentable}
            diffStyleVars={diffStyleVars}
          />
        ))}
      </div>
    </PierreWorkerPoolProvider>
  )
}

import {
  type DiffLineAnnotation,
  type FileDiffMetadata,
  type FileDiffOptions,
  parsePatchFiles,
  registerCustomTheme
} from '@pierre/diffs'
import { FileDiff } from '@pierre/diffs/react'
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  Copy,
  FileCode2,
  FlaskConicalOff,
  FolderTree,
  Loader2,
  MessageSquare,
  MessageSquareOff,
  MessageSquarePlus,
  Pilcrow,
  Rows3,
  Trash2,
  WrapText,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import {
  Badge,
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'
import { CHERRY_CODE_THEME, cherryCodeTheme } from '@cherrystudio/ui/code-highlight'

import type { AccountPullRequestDetail, PrReactionContent, PullRequestReviewThread } from '../server/rpcContract'
import {
  buildCompactedDiffFileTree,
  collectDirectoryPaths,
  type DiffFileEntry,
  type DiffFileStatusLetter,
  type DiffTreeNode,
  formatCompactDiffPath,
  getFileDiffStats,
  isLineInFileDiff,
  isTestFilePath,
  isWhitespaceOnlyFileDiff,
  mapFileDiffStatus
} from './diffFileTreeModel'
import { EditButton, InlineMarkdownEditor } from './GitHubPrInlineEditors'
import { GitHubPrReactionBar } from './GitHubPrReactions'
import { MERGED_TEXT_CLASS } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { type PendingReviewComment, reviewDraftStore, useReviewDraft } from './prReviewDraftStore'
import { type DraftAnchor, countUnresolvedThreadsByFile, selectionToDraftAnchor } from './prReviewLogic'

registerCustomTheme(CHERRY_CODE_THEME, () => Promise.resolve(cherryCodeTheme), 'zed')

const DIFF_VIEW_UNSAFE_CSS = `
[data-diff-type="split"][data-overflow="wrap"] {
  --diffs-code-grid: var(--diffs-grid-number-column-width) minmax(0, 1fr);
}
[data-diffs] {
  font-size: 12px !important;
  --diffs-bg: var(--background);
}
:is([data-separator="line-info"], [data-separator="line-info-basic"]) {
  height: 24px !important;
  margin-block: 0 !important;
  --diffs-bg-separator: color-mix(in srgb, var(--foreground) 4%, var(--background));
}
:is([data-separator="line-info"], [data-separator="line-info-basic"]) [data-separator-content] {
  color: var(--muted-foreground) !important;
  font-family: var(--font-sans) !important;
  font-size: 11px !important;
}
[data-utility-button] {
  background-color: var(--primary);
  color: var(--primary-foreground);
  fill: currentColor;
  width: 16px;
  height: 16px;
  margin-block: calc((1lh - 16px) / 2);
  margin-right: -8px;
  border-radius: 4px;
}
[data-utility-button]:hover {
  filter: brightness(1.08);
}
[data-utility-button] [data-icon] {
  width: 12px;
  height: 12px;
}
`

const STATUS_LETTER_CLS: Record<DiffFileStatusLetter, string> = {
  A: 'text-success',
  M: 'text-info',
  D: 'text-error',
  R: MERGED_TEXT_CLASS
}

const STATUS_DOT_CLS: Record<DiffFileStatusLetter, string> = {
  A: 'bg-success',
  M: 'bg-info',
  D: 'bg-error',
  R: 'bg-violet-600 dark:bg-violet-400'
}

function useDocumentDarkMode(): boolean {
  const [isDark, setIsDark] = useState(() =>
    typeof document !== 'undefined' ? document.documentElement.classList.contains('dark') : false
  )

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const root = document.documentElement
    const update = () => setIsDark(root.classList.contains('dark'))
    const observer = new MutationObserver(update)
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])

  return isDark
}

function readViewedPaths(storageKey: string): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const next: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === true) next[k] = true
    }
    return next
  } catch {
    return {}
  }
}

interface ParsedFileItem {
  readonly path: string
  readonly prevPath?: string
  readonly status: DiffFileStatusLetter
  readonly additions: number
  readonly deletions: number
  readonly fileDiff: FileDiffMetadata
}

type CodeTabAnnotation =
  | { readonly kind: 'thread'; readonly thread: PullRequestReviewThread }
  | { readonly kind: 'pending'; readonly comment: PendingReviewComment }
  | { readonly kind: 'composer'; readonly path: string; readonly anchor: DraftAnchor }

type TypedAnnotation = DiffLineAnnotation<CodeTabAnnotation>
const EMPTY_ANNOTATIONS: TypedAnnotation[] = []

function buildInitialViewedMap(
  storageKey: string,
  files: readonly AccountPullRequestDetail['files'][number][]
): Record<string, boolean> {
  const base = readViewedPaths(storageKey)
  for (const f of files) {
    if (f.viewerViewedState === 'VIEWED') base[f.path] = true
    else if (f.viewerViewedState === 'UNVIEWED' || f.viewerViewedState === 'DISMISSED') delete base[f.path]
  }
  return base
}

export function GitHubPrCodeTab({
  prKey,
  detail,
  diffData,
  loadingDiff,
  selectedCommitOid,
  onSelectCommit,
  replyDrafts,
  onReplyDraftChange,
  onReplyThread,
  onResolveThread,
  onEditComment,
  onReact,
  onSetFileViewed,
  onOpenReviewComposer,
  onOpenUrl,
  submitting,
  onCopyText
}: {
  readonly prKey: string
  readonly detail: AccountPullRequestDetail
  readonly diffData: { readonly diff: string; readonly truncated: boolean } | null
  readonly loadingDiff: boolean
  readonly selectedCommitOid: string | null
  readonly onSelectCommit: (oid: string | null) => void
  readonly replyDrafts: Record<string, string>
  readonly onReplyDraftChange: (threadId: string, value: string) => void
  readonly onReplyThread: (threadId: string) => Promise<void>
  readonly onResolveThread: (thread: PullRequestReviewThread) => Promise<void>
  readonly onEditComment: (commentId: string, kind: 'issue' | 'review', body: string) => Promise<boolean>
  readonly onReact: (subjectId: string, content: PrReactionContent, add: boolean) => void
  readonly onSetFileViewed: (path: string, viewed: boolean) => Promise<boolean>
  readonly onOpenReviewComposer: () => void
  readonly onOpenUrl: (url: string) => void
  readonly submitting: boolean
  readonly onCopyText: (text: string) => void
}) {
  const { t } = usePluginTranslation()
  const isDark = useDocumentDarkMode()
  const draft = useReviewDraft(prKey)

  // Toolbar controls state matching T3 Code
  const [diffStyle, setDiffStyle] = useState<'unified' | 'split'>('unified')
  const [wrapLines, setWrapLines] = useState(true)
  const [hideWhitespace, setHideWhitespace] = useState(false)
  const [hideTestFiles, setHideTestFiles] = useState(false)
  const [showComments, setShowComments] = useState(true)
  const [expandedResolvedIds, setExpandedResolvedIds] = useState<Record<string, boolean>>({})
  const [fileTreeOpen, setFileTreeOpen] = useState(true)
  const [orphansOpen, setOrphansOpen] = useState(false)
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({})
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({})
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [copiedPath, setCopiedPath] = useState<string | null>(null)
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null)
  const [activeDraft, setActiveDraft] = useState<{ readonly path: string; readonly anchor: DraftAnchor } | null>(null)
  const [draftBody, setDraftBody] = useState('')

  const viewedStorageKey = `cherry.github.pr.viewed.${detail.nameWithOwner}#${detail.number}`
  const [viewedMap, setViewedMap] = useState<Record<string, boolean>>(() =>
    buildInitialViewedMap(viewedStorageKey, detail.files)
  )

  useEffect(() => {
    setViewedMap(buildInitialViewedMap(viewedStorageKey, detail.files))
    setCollapsedFiles({})
    setCollapsedDirs({})
    setSelectedFilePath(null)
    setActiveDraft(null)
    setDraftBody('')
    setEditingCommentId(null)
    setShowComments(true)
    setExpandedResolvedIds({})
  }, [viewedStorageKey, detail.files])

  const fileCardRefs = useRef(new Map<string, HTMLDivElement>())

  const parsedFiles = useMemo<readonly ParsedFileItem[]>(() => {
    const raw = diffData?.diff ?? ''
    if (!raw.trim()) return []
    try {
      const patches = parsePatchFiles(raw, `${detail.nameWithOwner}#${detail.number}:${selectedCommitOid ?? 'all'}`)
      const result: ParsedFileItem[] = []
      for (const patch of patches) {
        for (const fileDiff of patch.files) {
          if (hideWhitespace && isWhitespaceOnlyFileDiff(fileDiff)) continue
          const stats = getFileDiffStats(fileDiff)
          result.push({
            path: fileDiff.name,
            prevPath: fileDiff.prevName,
            status: mapFileDiffStatus(fileDiff.type),
            additions: stats.additions,
            deletions: stats.deletions,
            fileDiff
          })
        }
      }
      return result
    } catch {
      return []
    }
  }, [detail.nameWithOwner, detail.number, diffData?.diff, hideWhitespace, selectedCommitOid])

  const testFileCount = useMemo(() => parsedFiles.filter((f) => isTestFilePath(f.path)).length, [parsedFiles])

  const visibleFiles = useMemo(
    () => (hideTestFiles ? parsedFiles.filter((f) => !isTestFilePath(f.path)) : parsedFiles),
    [hideTestFiles, parsedFiles]
  )

  const hiddenTestCount = hideTestFiles ? testFileCount : 0

  const isFileCollapsed = useCallback(
    (path: string): boolean => {
      if (path in collapsedFiles) return Boolean(collapsedFiles[path])
      return Boolean(viewedMap[path])
    },
    [collapsedFiles, viewedMap]
  )

  const toggleFileCollapsed = (path: string) => {
    const current = isFileCollapsed(path)
    setCollapsedFiles((prev) => ({ ...prev, [path]: !current }))
  }

  const allFilesCollapsed = visibleFiles.length > 0 && visibleFiles.every((f) => isFileCollapsed(f.path))

  const toggleAllFiles = () => {
    const targetCollapsed = !allFilesCollapsed
    const next: Record<string, boolean> = {}
    for (const file of visibleFiles) {
      next[file.path] = targetCollapsed
    }
    setCollapsedFiles(next)
  }

  const setFileViewed = (path: string, viewed: boolean) => {
    const prevViewed = Boolean(viewedMap[path])
    const prevCollapsed = isFileCollapsed(path)
    setViewedMap((prev) => {
      const next = { ...prev }
      if (viewed) next[path] = true
      else delete next[path]
      try {
        window.localStorage.setItem(viewedStorageKey, JSON.stringify(next))
      } catch {
        // Ignore storage errors
      }
      return next
    })
    // T3 behavior: ticking Viewed collapses the file; unticking expands it
    setCollapsedFiles((prev) => ({ ...prev, [path]: viewed }))
    void onSetFileViewed(path, viewed).then((ok) => {
      if (ok) return
      setViewedMap((prev) => {
        const next = { ...prev }
        if (prevViewed) next[path] = true
        else delete next[path]
        try {
          window.localStorage.setItem(viewedStorageKey, JSON.stringify(next))
        } catch {
          // Ignore storage errors
        }
        return next
      })
      setCollapsedFiles((prev) => ({ ...prev, [path]: prevCollapsed }))
    })
  }

  const viewedCount = useMemo(
    () => visibleFiles.filter((f) => Boolean(viewedMap[f.path])).length,
    [viewedMap, visibleFiles]
  )

  const fileTreeEntries: readonly DiffFileEntry[] = useMemo(
    () =>
      visibleFiles.map((f) => ({
        path: f.path,
        prevPath: f.prevPath,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions
      })),
    [visibleFiles]
  )

  const fileTree = useMemo(() => buildCompactedDiffFileTree(fileTreeEntries), [fileTreeEntries])
  const allDirPaths = useMemo(() => collectDirectoryPaths(fileTree), [fileTree])
  const allDirsCollapsed = allDirPaths.length > 0 && allDirPaths.every((p) => Boolean(collapsedDirs[p]))

  const toggleAllDirs = () => {
    const targetCollapsed = !allDirsCollapsed
    const next: Record<string, boolean> = {}
    for (const dir of allDirPaths) {
      next[dir] = targetCollapsed
    }
    setCollapsedDirs(next)
  }

  const revealFile = (path: string) => {
    setSelectedFilePath(path)
    setCollapsedFiles((prev) => ({ ...prev, [path]: false }))
    window.requestAnimationFrame(() => {
      fileCardRefs.current.get(path)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
  }

  const handleCopyFilePath = (path: string) => {
    onCopyText(path)
    setCopiedPath(path)
    window.setTimeout(() => {
      setCopiedPath((cur) => (cur === path ? null : cur))
    }, 1500)
  }

  const unresolvedByFile = useMemo(() => countUnresolvedThreadsByFile(detail.reviewThreads), [detail.reviewThreads])

  const toggleResolvedExpanded = (threadId: string) => {
    setExpandedResolvedIds((prev) => ({ ...prev, [threadId]: !prev[threadId] }))
  }

  // Place existing threads, pending draft comments, and any active line composer on matching diff lines.
  const { annotationsByFile, orphanThreads } = useMemo(() => {
    const fileMap = new Map<string, ParsedFileItem>()
    for (const f of visibleFiles) fileMap.set(f.path, f)

    const byFile = new Map<string, TypedAnnotation[]>()
    const pushAnnotation = (path: string, annotation: TypedAnnotation) => {
      const list = byFile.get(path) ?? []
      list.push(annotation)
      byFile.set(path, list)
    }
    const orphans: PullRequestReviewThread[] = []

    if (showComments) {
      for (const thread of detail.reviewThreads) {
        const targetFile = fileMap.get(thread.path)
        const side = thread.side === 'LEFT' ? 'deletions' : 'additions'
        if (!targetFile || !thread.line || !isLineInFileDiff(targetFile.fileDiff, thread.line, side)) {
          orphans.push(thread)
          continue
        }
        pushAnnotation(thread.path, {
          side,
          lineNumber: thread.line,
          metadata: { kind: 'thread', thread }
        })
      }
    }

    for (const comment of draft.comments) {
      if (!fileMap.has(comment.path)) continue
      const side = comment.side === 'LEFT' ? 'deletions' : 'additions'
      pushAnnotation(comment.path, {
        side,
        lineNumber: comment.line,
        metadata: { kind: 'pending', comment }
      })
    }

    if (activeDraft && fileMap.has(activeDraft.path)) {
      const side = activeDraft.anchor.side === 'LEFT' ? 'deletions' : 'additions'
      pushAnnotation(activeDraft.path, {
        side,
        lineNumber: activeDraft.anchor.line,
        metadata: { kind: 'composer', path: activeDraft.path, anchor: activeDraft.anchor }
      })
    }

    return { annotationsByFile: byFile, orphanThreads: orphans }
  }, [activeDraft, detail.reviewThreads, draft.comments, showComments, visibleFiles])

  const baseDiffOptions = useMemo<FileDiffOptions<CodeTabAnnotation, undefined>>(
    () => ({
      theme: CHERRY_CODE_THEME,
      themeType: isDark ? 'dark' : 'light',
      preferredHighlighter: 'highlights',
      diffStyle,
      diffIndicators: 'bars',
      lineDiffType: 'word-alt',
      overflow: wrapLines ? 'wrap' : 'scroll',
      hunkSeparators: 'line-info',
      disableFileHeader: true,
      enableLineSelection: true,
      enableGutterUtility: true,
      unsafeCSS: DIFF_VIEW_UNSAFE_CSS
    }),
    [diffStyle, isDark, wrapLines]
  )

  const optionsByFile = useMemo(() => {
    const map = new Map<string, FileDiffOptions<CodeTabAnnotation, undefined>>()
    for (const file of visibleFiles) {
      map.set(file.path, {
        ...baseDiffOptions,
        onGutterUtilityClick: (range) => {
          setDraftBody('')
          setActiveDraft({ path: file.path, anchor: selectionToDraftAnchor(range) })
        }
      })
    }
    return map
  }, [baseDiffOptions, visibleFiles])

  const renderThreadBox = (thread: PullRequestReviewThread, options?: { readonly showFullPath?: boolean }) => {
    if (thread.isResolved && !expandedResolvedIds[thread.id]) {
      return (
        <div
          key={thread.id}
          className="my-1 flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-background-subtle/80 px-2.5 py-1 text-[11.5px] text-muted-foreground">
          <button
            type="button"
            aria-expanded={false}
            onClick={() => toggleResolvedExpanded(thread.id)}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left transition-colors hover:text-foreground">
            <CheckCircle2 className="size-3.5 shrink-0 text-success" />
            <span className="truncate">
              {t('inbox.code.resolved_thread_summary', {
                author: thread.comments[0]?.author ?? '',
                count: thread.comments.length
              })}
            </span>
            <ChevronRight className="size-3 shrink-0" />
          </button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={submitting}
            className="h-5.5 shrink-0 px-2 text-[11px]"
            onClick={() => void onResolveThread(thread)}>
            {t('pr.reviews.unresolve')}
          </Button>
        </div>
      )
    }

    const anchorLabel = options?.showFullPath
      ? thread.line
        ? `${thread.path}:${thread.line}`
        : thread.path
      : thread.line
        ? `L${thread.line}`
        : thread.path

    return (
      <div key={thread.id} className="my-1.5 rounded-lg border border-border bg-card p-3 text-xs shadow-xs">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
            {thread.isResolved ? (
              <CheckCircle2 className="size-3.5 shrink-0 text-success" />
            ) : (
              <MessageSquare className="size-3 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">{anchorLabel}</span>
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {thread.isResolved && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px] text-muted-foreground"
                onClick={() => toggleResolvedExpanded(thread.id)}>
                {t('inbox.code.collapse_thread')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={submitting}
              className="h-6 px-2 text-[11px]"
              onClick={() => void onResolveThread(thread)}>
              {thread.isResolved ? t('pr.reviews.unresolve') : t('pr.reviews.resolve')}
            </Button>
          </div>
        </div>
        <div className="space-y-1.5">
          {thread.comments.map((c) => (
            <div key={c.id} className="group space-y-1 rounded bg-background-subtle px-2.5 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">@{c.author}</span>
                {c.viewerCanUpdate && editingCommentId !== c.id && (
                  <EditButton label={t('pr.edit.comment')} onClick={() => setEditingCommentId(c.id)} />
                )}
              </div>
              {editingCommentId === c.id ? (
                <InlineMarkdownEditor
                  value={c.body}
                  saving={submitting}
                  ariaLabel={t('pr.edit.comment')}
                  onSave={(next) =>
                    void onEditComment(c.id, 'review', next).then((ok) => {
                      if (ok) setEditingCommentId(null)
                    })
                  }
                  onCancel={() => setEditingCommentId(null)}
                  t={t}
                />
              ) : (
                <IssueMarkdownBody content={c.body} onOpenUrl={onOpenUrl} />
              )}
              <GitHubPrReactionBar
                reactions={c.reactions}
                disabled={submitting}
                onToggle={(content, add) => onReact(c.id, content, add)}
                t={t}
              />
            </div>
          ))}
        </div>
        <div className="mt-2 flex items-center gap-1.5">
          <Input
            className="h-7 text-xs"
            value={replyDrafts[thread.id] ?? ''}
            onChange={(e) => onReplyDraftChange(thread.id, e.target.value)}
            placeholder={t('pr.reviews.reply_placeholder')}
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 shrink-0 text-xs"
            disabled={submitting || !replyDrafts[thread.id]?.trim()}
            onClick={() => void onReplyThread(thread.id)}>
            {t('pr.reviews.reply')}
          </Button>
        </div>
      </div>
    )
  }

  const renderCodeAnnotation = (annotation: CodeTabAnnotation) => {
    if (annotation.kind === 'thread') return renderThreadBox(annotation.thread)

    if (annotation.kind === 'pending') {
      const { comment } = annotation
      const rangeText =
        comment.startLine && comment.startLine !== comment.line
          ? `L${comment.startLine}-${comment.line}`
          : `L${comment.line}`
      return (
        <div
          key={comment.id}
          className="my-1.5 rounded-lg border border-info-border bg-info-subtle p-3 text-xs shadow-xs">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Badge
                variant="outline"
                className="h-4 border-info-border bg-info-subtle px-1.5 text-[10px] text-info-subtle-foreground">
                {t('pr.review.pending_badge')}
              </Badge>
              <span className="font-mono text-[11px] text-muted-foreground">{rangeText}</span>
            </div>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 px-2 text-[11px]"
                onClick={onOpenReviewComposer}>
                {t('pr.composer.mode_review_count', { count: draft.comments.length })}
              </Button>
              <Tooltip content={t('pr.composer.remove_draft')} asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => reviewDraftStore.removeComment(prKey, comment.id)}
                  aria-label={t('pr.composer.remove_draft')}
                  className="size-6 text-muted-foreground hover:text-destructive">
                  <Trash2 className="size-3.5" />
                </Button>
              </Tooltip>
            </div>
          </div>
          <IssueMarkdownBody content={comment.body} onOpenUrl={onOpenUrl} />
        </div>
      )
    }

    const { path, anchor } = annotation
    const rangeLabel =
      anchor.startLine && anchor.startLine !== anchor.line ? `L${anchor.startLine}-${anchor.line}` : `L${anchor.line}`
    const submitDraft = () => {
      const trimmed = draftBody.trim()
      if (!trimmed) return
      reviewDraftStore.addComment(prKey, { path, ...anchor, body: trimmed })
      setDraftBody('')
      setActiveDraft(null)
    }
    return (
      <div className="my-1.5 space-y-2 rounded-lg border border-border bg-card p-3 text-xs shadow-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
            <MessageSquarePlus className="size-3.5 text-info" />
            <span>
              {path}:{rangeLabel}
            </span>
          </span>
          <Tooltip content={t('common.cancel')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => setActiveDraft(null)}
              aria-label={t('common.cancel')}
              className="size-6 text-muted-foreground hover:text-foreground">
              <X className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
        <Textarea.Input
          autoFocus
          rows={3}
          value={draftBody}
          onChange={(e) => setDraftBody(e.target.value)}
          placeholder={t('pr.code.draft_comment_placeholder')}
          className="text-xs"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              setActiveDraft(null)
            } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && draftBody.trim()) {
              e.preventDefault()
              submitDraft()
            }
          }}
        />
        <div className="flex items-center justify-end gap-1.5">
          <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setActiveDraft(null)}>
            {t('pr.edit.cancel')}
          </Button>
          <Button type="button" size="sm" className="h-7 text-xs" disabled={!draftBody.trim()} onClick={submitDraft}>
            {t('pr.code.add_to_review')}
          </Button>
        </div>
      </div>
    )
  }

  const selectedCommit = detail.commits.find((c) => c.oid === selectedCommitOid) ?? null

  const renderTreeNodes = (nodes: readonly DiffTreeNode[], depth: number) =>
    nodes.map((node) => {
      if (node.kind === 'dir') {
        const dirCollapsed = Boolean(collapsedDirs[node.path])
        const hasUnviewed = node.filePaths.some((p) => !viewedMap[p])
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => setCollapsedDirs((prev) => ({ ...prev, [node.path]: !dirCollapsed }))}
              style={{ paddingLeft: 8 + depth * 12 }}
              className="flex h-6 w-full items-center gap-1 rounded-sm pr-2 text-left text-[11.5px] text-muted-foreground transition-colors hover:bg-resource-list-row-hover hover:text-foreground">
              {dirCollapsed ? (
                <ChevronRight className="size-3 shrink-0" />
              ) : (
                <ChevronDown className="size-3 shrink-0" />
              )}
              <span className="min-w-0 flex-1 truncate">{node.name}</span>
              {hasUnviewed && <span className="size-1.5 shrink-0 rounded-full bg-info" />}
            </button>
            {!dirCollapsed && renderTreeNodes(node.children, depth + 1)}
          </div>
        )
      }

      const isActive = selectedFilePath === node.path
      const isViewed = Boolean(viewedMap[node.path])
      const unresolvedCount = unresolvedByFile.get(node.path) ?? 0
      return (
        <button
          key={node.path}
          type="button"
          onClick={() => revealFile(node.path)}
          style={{ paddingLeft: 8 + depth * 12 }}
          className={`flex h-6 w-full items-center gap-1.5 rounded-sm pr-2 text-left text-[11.5px] transition-colors ${
            isActive
              ? 'bg-resource-list-row-selected font-medium text-resource-list-row-selected-foreground'
              : isViewed
                ? 'text-foreground-tertiary hover:bg-resource-list-row-hover hover:text-foreground'
                : 'text-foreground hover:bg-resource-list-row-hover'
          }`}>
          <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
          {unresolvedCount > 0 && (
            <span
              title={t('inbox.code.unresolved_count', { count: unresolvedCount })}
              className="inline-flex h-4 shrink-0 items-center gap-0.5 rounded-full bg-warning-subtle px-1.5 font-mono text-[10px] font-medium text-warning-subtle-foreground tabular-nums">
              <MessageSquare className="size-2.5" />
              {unresolvedCount}
            </span>
          )}
          <span className={`shrink-0 font-mono text-[10.5px] font-semibold ${STATUS_LETTER_CLS[node.entry.status]}`}>
            {node.entry.status}
          </span>
        </button>
      )
    })

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background" data-testid="github-pr-code-tab">
      {/* T3 Diff Toolbar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-background px-4 text-xs text-muted-foreground">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden">
          {detail.commits.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="secondary" size="sm" className="h-7 max-w-60 gap-1.5 px-2.5 text-xs">
                  <span className="truncate">
                    {selectedCommit ? selectedCommit.messageHeadline : t('inbox.code.all_commits')}
                  </span>
                  <ChevronDown className="size-3 shrink-0" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-80">
                <DropdownMenuItem onSelect={() => onSelectCommit(null)}>
                  <span className="flex-1">{t('inbox.code.all_commits')}</span>
                  {selectedCommitOid === null && <Check className="size-3.5 text-muted-foreground" />}
                </DropdownMenuItem>
                {detail.commits.map((c) => (
                  <DropdownMenuItem key={c.oid} onSelect={() => onSelectCommit(c.oid)}>
                    <span className="min-w-0 flex-1 truncate">{c.messageHeadline}</span>
                    <span className="ml-2 shrink-0 font-mono text-[11px] text-muted-foreground">
                      {c.oid.slice(0, 7)}
                    </span>
                    {selectedCommitOid === c.oid && <Check className="ml-1.5 size-3.5 text-muted-foreground" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          <span className="shrink-0 tabular-nums">{t('inbox.code.file_count', { count: visibleFiles.length })}</span>
          <span aria-hidden className="text-foreground-tertiary">
            ·
          </span>
          <span className="shrink-0 tabular-nums">
            {t('inbox.code.viewed_progress', { viewed: viewedCount, total: visibleFiles.length })}
          </span>

          {hiddenTestCount > 0 && (
            <button
              type="button"
              onClick={() => setHideTestFiles(false)}
              className="truncate text-link hover:underline">
              {t('inbox.code.test_files_hidden', { count: hiddenTestCount })}
            </button>
          )}

          {!showComments && detail.reviewThreads.length > 0 && (
            <button type="button" onClick={() => setShowComments(true)} className="truncate text-link hover:underline">
              {t('inbox.code.comments_hidden', { count: detail.reviewThreads.length })}
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {detail.reviewThreads.length > 0 && (
            <Tooltip content={showComments ? t('inbox.code.hide_comments') : t('inbox.code.show_comments')}>
              <Button
                type="button"
                variant={showComments ? 'ghost' : 'secondary'}
                size="icon"
                aria-pressed={!showComments}
                aria-label={showComments ? t('inbox.code.hide_comments') : t('inbox.code.show_comments')}
                className="size-7"
                onClick={() => setShowComments((v) => !v)}>
                {showComments ? <MessageSquare className="size-3.5" /> : <MessageSquareOff className="size-3.5" />}
              </Button>
            </Tooltip>
          )}
          <Tooltip content={hideWhitespace ? t('inbox.code.show_whitespace') : t('inbox.code.hide_whitespace')}>
            <Button
              type="button"
              variant={hideWhitespace ? 'secondary' : 'ghost'}
              size="icon"
              aria-pressed={hideWhitespace}
              aria-label={hideWhitespace ? t('inbox.code.show_whitespace') : t('inbox.code.hide_whitespace')}
              className="size-7"
              onClick={() => setHideWhitespace((v) => !v)}>
              <Pilcrow className="size-3.5" />
            </Button>
          </Tooltip>

          <div className="flex items-center rounded-md border border-border-subtle bg-background-subtle p-0.5">
            <Tooltip content={t('inbox.code.stacked_view')}>
              <Button
                type="button"
                variant={diffStyle === 'unified' ? 'secondary' : 'ghost'}
                size="icon"
                aria-pressed={diffStyle === 'unified'}
                aria-label={t('inbox.code.stacked_view')}
                className="size-6 rounded-sm"
                onClick={() => setDiffStyle('unified')}>
                <Rows3 className="size-3.5" />
              </Button>
            </Tooltip>
            <Tooltip content={t('inbox.code.split_view')}>
              <Button
                type="button"
                variant={diffStyle === 'split' ? 'secondary' : 'ghost'}
                size="icon"
                aria-pressed={diffStyle === 'split'}
                aria-label={t('inbox.code.split_view')}
                className="size-6 rounded-sm"
                onClick={() => setDiffStyle('split')}>
                <Columns2 className="size-3.5" />
              </Button>
            </Tooltip>
          </div>

          <Tooltip content={t('inbox.code.wrap_lines')}>
            <Button
              type="button"
              variant={wrapLines ? 'secondary' : 'ghost'}
              size="icon"
              aria-pressed={wrapLines}
              aria-label={t('inbox.code.wrap_lines')}
              className="size-7"
              onClick={() => setWrapLines((v) => !v)}>
              <WrapText className="size-3.5" />
            </Button>
          </Tooltip>

          {visibleFiles.length > 0 && (
            <Tooltip
              content={allFilesCollapsed ? t('inbox.code.expand_all_files') : t('inbox.code.collapse_all_files')}>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={allFilesCollapsed ? t('inbox.code.expand_all_files') : t('inbox.code.collapse_all_files')}
                className="size-7"
                onClick={toggleAllFiles}>
                {allFilesCollapsed ? <ChevronsUpDown className="size-3.5" /> : <ChevronsDownUp className="size-3.5" />}
              </Button>
            </Tooltip>
          )}

          {testFileCount > 0 && (
            <Tooltip content={hideTestFiles ? t('inbox.code.show_test_files') : t('inbox.code.hide_test_files')}>
              <Button
                type="button"
                variant={hideTestFiles ? 'secondary' : 'ghost'}
                size="icon"
                aria-pressed={hideTestFiles}
                aria-label={hideTestFiles ? t('inbox.code.show_test_files') : t('inbox.code.hide_test_files')}
                className="size-7"
                onClick={() => setHideTestFiles((v) => !v)}>
                <FlaskConicalOff className="size-3.5" />
              </Button>
            </Tooltip>
          )}

          {visibleFiles.length > 0 && (
            <Tooltip content={fileTreeOpen ? t('inbox.code.hide_file_tree') : t('inbox.code.show_file_tree')}>
              <Button
                type="button"
                variant={fileTreeOpen ? 'secondary' : 'ghost'}
                size="icon"
                aria-pressed={fileTreeOpen}
                aria-label={fileTreeOpen ? t('inbox.code.hide_file_tree') : t('inbox.code.show_file_tree')}
                className="size-7"
                onClick={() => setFileTreeOpen((v) => !v)}>
                <FolderTree className="size-3.5" />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Collapsible Out-of-diff Conversations matching T3 */}
      {orphanThreads.length > 0 && (
        <div className="shrink-0 border-b border-border-subtle bg-background-subtle px-4 py-1.5">
          <button
            type="button"
            onClick={() => setOrphansOpen((v) => !v)}
            aria-expanded={orphansOpen}
            className="flex w-full items-center gap-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground">
            <span>{t('inbox.code.orphan_threads')}</span>
            <ChevronRight
              className={`size-3.5 motion-safe:transition-transform motion-safe:duration-200 ${orphansOpen ? 'rotate-90' : ''}`}
            />
            <span className="tabular-nums font-medium">{orphanThreads.length}</span>
          </button>
          {orphansOpen && (
            <div className="mt-2 max-h-60 space-y-2 overflow-y-auto pr-1 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-200">
              {orphanThreads.map((thread) => renderThreadBox(thread, { showFullPath: true }))}
            </div>
          )}
        </div>
      )}

      {/* Body: Diff List + Right File Tree */}
      {loadingDiff && !diffData ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span>{t('common.loading')}</span>
        </div>
      ) : visibleFiles.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
          {t('inbox.no_diff')}
        </div>
      ) : (
        <ResizablePanelGroup direction="horizontal" className="min-h-0 flex-1">
          <ResizablePanel id="github-pr-diff-viewport" minSize="320px" className="flex min-h-0 min-w-0 flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {diffData?.truncated && (
                <div className="mb-3 rounded-md border border-warning-border bg-warning-subtle px-3 py-2 text-xs text-warning-subtle-foreground">
                  {t('inbox.diff_truncated')}
                </div>
              )}

              <div className="space-y-3">
                {visibleFiles.map((file) => {
                  const collapsed = isFileCollapsed(file.path)
                  const isViewed = Boolean(viewedMap[file.path])
                  const unresolvedCount = unresolvedByFile.get(file.path) ?? 0
                  const { dir, fileName } = formatCompactDiffPath(file.path)
                  const lineAnnotations = annotationsByFile.get(file.path) ?? EMPTY_ANNOTATIONS

                  return (
                    <div
                      key={file.path}
                      ref={(el) => {
                        if (el) fileCardRefs.current.set(file.path, el)
                        else fileCardRefs.current.delete(file.path)
                      }}
                      className="overflow-hidden rounded-lg border border-border bg-card shadow-2xs">
                      <div className="group sticky top-0 z-10 flex h-8.5 items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle px-2.5 text-xs">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => toggleFileCollapsed(file.path)}
                            className="flex min-w-0 items-center gap-1.5 text-left hover:text-foreground">
                            {collapsed ? (
                              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                            )}
                            <span className={`size-2 shrink-0 rounded-full ${STATUS_DOT_CLS[file.status]}`} />
                            <span className="truncate font-mono text-[11.5px]">
                              {dir && <span className="text-muted-foreground">{dir}</span>}
                              <span className="font-medium text-foreground">{fileName}</span>
                            </span>
                          </button>

                          <Tooltip content={t('inbox.code.copy_path')} asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={t('inbox.code.copy_path')}
                              onClick={() => handleCopyFilePath(file.path)}
                              className={`size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 ${
                                copiedPath === file.path
                                  ? 'text-success'
                                  : 'text-muted-foreground hover:text-foreground'
                              }`}>
                              {copiedPath === file.path ? (
                                <Check className="size-3 text-success motion-safe:animate-in motion-safe:zoom-in-50 motion-safe:fade-in-0 motion-safe:duration-200" />
                              ) : (
                                <Copy className="size-3" />
                              )}
                            </Button>
                          </Tooltip>

                          <span className="ml-1 shrink-0 font-mono text-[11px] tabular-nums">
                            <span className="text-success">+{file.additions}</span>{' '}
                            <span className="text-error">−{file.deletions}</span>
                          </span>

                          {unresolvedCount > 0 && (
                            <span
                              title={t('inbox.code.unresolved_count', { count: unresolvedCount })}
                              className="inline-flex h-4.5 shrink-0 items-center gap-1 rounded-full bg-warning-subtle px-1.5 font-mono text-[10.5px] font-medium text-warning-subtle-foreground tabular-nums">
                              <MessageSquare className="size-2.5" />
                              {unresolvedCount}
                            </span>
                          )}
                        </div>

                        <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11.5px] text-muted-foreground select-none hover:text-foreground">
                          <Checkbox
                            checked={isViewed}
                            onCheckedChange={(checked) => setFileViewed(file.path, Boolean(checked))}
                          />
                          <span>{t('inbox.code.viewed')}</span>
                        </label>
                      </div>

                      {!collapsed && (
                        <FileDiff<CodeTabAnnotation>
                          fileDiff={file.fileDiff}
                          options={optionsByFile.get(file.path) ?? baseDiffOptions}
                          lineAnnotations={lineAnnotations}
                          renderAnnotation={(annotation) => renderCodeAnnotation(annotation.metadata)}
                        />
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          </ResizablePanel>

          {fileTreeOpen && (
            <>
              <ResizableHandle className="cursor-col-resize" />
              <ResizablePanel
                id="github-pr-file-tree"
                defaultSize="240px"
                minSize="180px"
                maxSize="42%"
                groupResizeBehavior="preserve-pixel-size"
                className="flex min-h-0 min-w-0 flex-col bg-background">
                <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3 text-xs">
                  <span className="font-medium text-foreground">{t('inbox.code.file_tree_title')}</span>
                  <div className="flex items-center gap-1 text-muted-foreground">
                    <span className="tabular-nums">{visibleFiles.length}</span>
                    {allDirPaths.length > 0 && (
                      <Tooltip
                        content={
                          allDirsCollapsed ? t('inbox.code.expand_all_folders') : t('inbox.code.collapse_all_folders')
                        }>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={
                            allDirsCollapsed ? t('inbox.code.expand_all_folders') : t('inbox.code.collapse_all_folders')
                          }
                          className="size-6"
                          onClick={toggleAllDirs}>
                          {allDirsCollapsed ? (
                            <ChevronsUpDown className="size-3.5" />
                          ) : (
                            <ChevronsDownUp className="size-3.5" />
                          )}
                        </Button>
                      </Tooltip>
                    )}
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">{renderTreeNodes(fileTree, 0)}</div>
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>
      )}
    </div>
  )
}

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
  MessageSquare,
  MessageSquareOff,
  Pilcrow,
  Rows3,
  Send,
  Sparkles,
  Trash2,
  WrapText,
  X
} from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'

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
  Skeleton,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'
import { PatchDiff, type DiffLineAnnotation, type DiffLineRange } from '@cherrystudio/ui/diff'

import {
  buildCompactedDiffFileTree,
  collectDirectoryPaths,
  type DiffFileEntry,
  type DiffFileStatusLetter,
  type DiffTreeNode,
  isLineInFileDiff,
  isTestFilePath,
  type ParsedUnifiedFileDiff,
  parseUnifiedDiffFiles
} from '../diffFileTreeModel'
import { quotePreview, reviewFiles } from '../review'
import type { ReviewRange } from '../server/reviewDraft'
import type { AccountPullRequestDetail, PrReactionContent, PullRequestReviewThread } from '../server/rpcContract'
import { EditButton, InlineMarkdownEditor } from './GitHubPrInlineEditors'
import { GitHubPrReactionBar } from './GitHubPrReactions'
import { MERGED_TEXT_CLASS } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { useGitHubPage, usePluginTranslation } from './pageApi'
import { type PendingReviewComment, reviewDraftStore, useReviewDraft } from './prReviewDraftStore'
import { type DraftAnchor, countUnresolvedThreadsByFile, selectionToDraftAnchor } from './prReviewLogic'

const FILE_TREE_BREAKPOINT_PX = 672

const STATUS_LETTER_CLS: Record<DiffFileStatusLetter, string> = {
  A: 'text-success',
  M: 'text-info',
  D: 'text-error',
  R: MERGED_TEXT_CLASS
}

type CodeTabAnnotation =
  | { readonly kind: 'thread'; readonly thread: PullRequestReviewThread }
  | { readonly kind: 'pending'; readonly comment: PendingReviewComment }
  | { readonly kind: 'composer'; readonly path: string; readonly anchor: DraftAnchor }

type TypedAnnotation = DiffLineAnnotation<CodeTabAnnotation>
const EMPTY_ANNOTATIONS: TypedAnnotation[] = []

export interface CodeJumpTarget {
  readonly path: string
  readonly line: number | null
  readonly threadId?: string
  readonly seq: number
}

export interface InlineCommentSubmission {
  readonly path: string
  readonly line: number
  readonly side: 'LEFT' | 'RIGHT'
  readonly startLine?: number
  readonly startSide?: 'LEFT' | 'RIGHT'
  readonly commitOid: string
  readonly body: string
}

function buildViewedMap(files: readonly AccountPullRequestDetail['files'][number][]): Record<string, boolean> {
  const next: Record<string, boolean> = {}
  for (const f of files) {
    if (f.viewerViewedState === 'VIEWED') next[f.path] = true
  }
  return next
}

function FileReviewedPill({
  checked,
  label,
  onCheckedChange
}: {
  readonly checked: boolean
  readonly label: string
  readonly onCheckedChange: (checked: boolean) => void
}) {
  const id = useId()
  return (
    <label
      htmlFor={id}
      className={`inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors select-none ${
        checked
          ? 'border-success/30 bg-success/10 text-success'
          : 'border-transparent text-muted-foreground hover:bg-accent hover:text-foreground'
      }`}>
      <Checkbox
        id={id}
        size="sm"
        checked={checked}
        className={`size-3.5 ${checked ? 'data-[state=checked]:border-success data-[state=checked]:text-success' : ''}`}
        onCheckedChange={(value) => onCheckedChange(value === true)}
      />
      <span>{label}</span>
    </label>
  )
}

function GitHubPrInlineThread({
  thread,
  showFullPath = false,
  highlighted = false,
  initialExpanded = false,
  initialReplyDraft,
  submitting,
  onReplyDraftChange,
  onReplyThread,
  onResolveThread,
  onEditComment,
  onReact,
  onAddressThread,
  onOpenUrl,
  t
}: {
  readonly thread: PullRequestReviewThread
  readonly showFullPath?: boolean
  readonly highlighted?: boolean
  readonly initialExpanded?: boolean
  readonly initialReplyDraft: string
  readonly submitting: boolean
  readonly onReplyDraftChange: (threadId: string, value: string) => void
  readonly onReplyThread: (threadId: string) => Promise<void>
  readonly onResolveThread: (thread: PullRequestReviewThread) => Promise<void>
  readonly onEditComment?: (commentId: string, kind: 'issue' | 'review', body: string) => Promise<boolean>
  readonly onReact?: (subjectId: string, content: PrReactionContent, add: boolean) => void
  readonly onAddressThread?: (thread: PullRequestReviewThread) => void
  readonly onOpenUrl: (url: string) => void
  readonly t: (key: string, vars?: Record<string, unknown>) => string
}) {
  const [expanded, setExpanded] = useState(initialExpanded)
  const [replyText, setReplyText] = useState(initialReplyDraft)
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null)

  useEffect(() => {
    setReplyText(initialReplyDraft)
  }, [initialReplyDraft])

  useEffect(() => {
    if (initialExpanded) setExpanded(true)
  }, [initialExpanded])

  if (thread.isResolved && !expanded) {
    return (
      <div
        data-testid="inline-review-thread-collapsed"
        className="sticky left-2 mx-2 my-1 flex max-w-[min(46rem,calc(100cqw-4rem))] items-center justify-between gap-2 rounded-md border border-border-subtle bg-background-subtle px-2.5 py-1 font-sans text-[11.5px] text-muted-foreground">
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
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

  const anchorLabel = showFullPath
    ? thread.line
      ? `${thread.path}:${thread.line}`
      : thread.path
    : thread.line
      ? `L${thread.line}`
      : thread.path

  return (
    <div
      data-testid="inline-review-thread"
      className={`sticky left-2 mx-2 my-1.5 max-w-[min(46rem,calc(100cqw-4rem))] overflow-hidden rounded-lg border bg-card font-sans text-xs ${
        highlighted ? 'border-primary ring-1 ring-primary/30' : 'border-border-subtle'
      }`}>
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle/60 px-3 py-1.5">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
          {thread.isResolved ? (
            <CheckCircle2 className="size-3.5 shrink-0 text-success" />
          ) : (
            <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="truncate">{anchorLabel}</span>
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {onAddressThread && !thread.isResolved && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 gap-1 px-2 text-[11px]"
              onClick={() => onAddressThread(thread)}>
              <Sparkles className="size-3" />
              <span>{t('pr.reviews.address_with_agent')}</span>
            </Button>
          )}
          {thread.isResolved && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px] text-muted-foreground"
              onClick={() => setExpanded(false)}>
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

      <div className="divide-y divide-border-subtle">
        {thread.comments.map((c) => (
          <div key={c.id} className="group space-y-1 px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">@{c.author}</span>
              {onEditComment && c.viewerCanUpdate && editingCommentId !== c.id && (
                <EditButton label={t('pr.edit.comment')} onClick={() => setEditingCommentId(c.id)} />
              )}
            </div>
            {editingCommentId === c.id && onEditComment ? (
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
            {onReact && (
              <GitHubPrReactionBar
                reactions={c.reactions}
                disabled={submitting}
                onToggle={(content, add) => onReact(c.id, content, add)}
                t={t}
              />
            )}
          </div>
        ))}
      </div>

      <div className="flex items-center gap-1.5 border-t border-border-subtle bg-background-subtle/40 px-3 py-2">
        <Input
          className="h-7 text-xs"
          value={replyText}
          onChange={(e) => {
            setReplyText(e.target.value)
            onReplyDraftChange(thread.id, e.target.value)
          }}
          placeholder={t('pr.reviews.reply_placeholder')}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 shrink-0 text-xs"
          disabled={submitting || !replyText.trim()}
          onClick={() => void onReplyThread(thread.id)}>
          {t('pr.reviews.reply')}
        </Button>
      </div>
    </div>
  )
}

/**
 * Dual-target inline comment box mounted inside PatchDiff's annotation portal.
 * Owns local textarea state so typing updates buttons immediately without re-running Pierre's portal render.
 */
function GitHubPrInlineComposer({
  prKey,
  path,
  anchor,
  detail,
  reviewComparison,
  previewLimit,
  canDraftInlineComment,
  diffCommitOid,
  submitting,
  onSendToInput,
  onCopyQuote,
  onSubmitSingleComment,
  onClose,
  t
}: {
  readonly prKey: string
  readonly path: string
  readonly anchor: DraftAnchor
  readonly detail: AccountPullRequestDetail
  readonly reviewComparison: Parameters<typeof quotePreview>[1] | null
  readonly previewLimit: number
  readonly canDraftInlineComment: boolean
  readonly diffCommitOid: string | undefined
  readonly submitting: boolean
  readonly onSendToInput?: (range: ReviewRange) => Promise<boolean>
  readonly onCopyQuote?: (formatted: string) => void
  readonly onSubmitSingleComment?: (comment: InlineCommentSubmission) => Promise<boolean>
  readonly onClose: () => void
  readonly t: (key: string, vars?: Record<string, unknown>) => string
}) {
  const [draftBody, setDraftBody] = useState('')
  const [inlineSubmitting, setInlineSubmitting] = useState(false)

  const startLine = anchor.startLine ?? anchor.line
  const endLine = anchor.line
  const rangeLabel = startLine !== endLine ? `L${startLine}–${endLine}` : `L${endLine}`
  const trimmed = draftBody.trim()
  const quoteSide: 'left' | 'right' = anchor.side === 'LEFT' ? 'left' : 'right'
  const quoteFileIndex = reviewComparison ? reviewComparison.files.findIndex((f) => f.path === path) : -1
  const quoteRange: ReviewRange | null =
    quoteFileIndex >= 0
      ? {
          file: quoteFileIndex,
          side: quoteSide,
          start: Math.min(startLine, endLine),
          end: Math.max(startLine, endLine),
          ...(trimmed ? { comment: trimmed } : {})
        }
      : null
  const quoteTarget = {
    host: detail.host ?? 'github.com',
    owner: detail.owner,
    repo: detail.repo,
    number: detail.number
  }
  const formattedQuote =
    reviewComparison && quoteRange ? quotePreview(quoteTarget, reviewComparison, quoteRange) : undefined
  const quoteTooLong = formattedQuote !== undefined && formattedQuote.length > previewLimit
  const canSendToInput = Boolean(quoteRange && formattedQuote !== undefined && !quoteTooLong && !inlineSubmitting)

  const handleSendToInput = async () => {
    if (!canSendToInput || !quoteRange || !formattedQuote) return
    if (onSendToInput) {
      setInlineSubmitting(true)
      try {
        const ok = await onSendToInput(quoteRange)
        if (ok) {
          setDraftBody('')
          onClose()
        }
      } finally {
        setInlineSubmitting(false)
      }
    } else if (onCopyQuote) {
      onCopyQuote(formattedQuote)
      setDraftBody('')
      onClose()
    }
  }

  const handleAddToPendingReview = () => {
    if (!trimmed || !canDraftInlineComment || !diffCommitOid) return
    reviewDraftStore.addComment(prKey, { path, ...anchor, commitOid: diffCommitOid, body: trimmed })
    setDraftBody('')
    onClose()
  }

  const handleSendToGitHub = async () => {
    if (!trimmed || !canDraftInlineComment || !diffCommitOid || inlineSubmitting) return
    if (!onSubmitSingleComment) {
      handleAddToPendingReview()
      return
    }
    setInlineSubmitting(true)
    try {
      const ok = await onSubmitSingleComment({ path, ...anchor, commitOid: diffCommitOid, body: trimmed })
      if (ok) {
        setDraftBody('')
        onClose()
      }
    } finally {
      setInlineSubmitting(false)
    }
  }

  return (
    <div
      data-file-comment-box=""
      data-testid="github-inline-comment-box"
      className="sticky left-2 mx-2 my-1.5 max-w-[min(42rem,calc(100cqw-6rem))] rounded-md border border-border bg-card p-2.5 font-sans text-xs shadow-xs"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            data-file-comment-range=""
            className="inline-flex items-center truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
            {path}:{rangeLabel}
          </span>
          {quoteTooLong && formattedQuote && (
            <span className="text-[11px] text-destructive tabular-nums">
              {formattedQuote.length} / {previewLimit}
            </span>
          )}
        </div>
        <Tooltip content={t('common.cancel')} asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label={t('common.cancel')}
            className="size-6 text-muted-foreground hover:text-foreground">
            <X className="size-3.5" />
          </Button>
        </Tooltip>
      </div>

      <Textarea.Input
        autoFocus
        rows={2}
        value={draftBody}
        disabled={inlineSubmitting}
        onChange={(e) => setDraftBody(e.target.value)}
        placeholder={t('pr.code.draft_comment_placeholder')}
        className="min-h-14 resize-none px-2.5 py-2 font-sans text-sm"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            if (trimmed) void handleSendToGitHub()
            else if (canSendToInput) void handleSendToInput()
          }
        }}
      />

      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        {(onSendToInput || onCopyQuote) && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="github-code-send-to-input"
            disabled={!canSendToInput}
            className="h-7 gap-1.5 text-xs"
            onClick={() => void handleSendToInput()}>
            <Send className="size-3" />
            <span>{t('pr.code.send_to_input')}</span>
          </Button>
        )}

        <div className="inline-flex items-center">
          <Button
            type="button"
            size="sm"
            data-testid="github-code-send-to-github"
            disabled={inlineSubmitting || submitting || !trimmed}
            className="h-7 rounded-r-none px-2.5 text-xs"
            onClick={() => void handleSendToGitHub()}>
            {t('pr.code.send_to_github')}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="sm"
                aria-label={t('pr.code.github_submit_options')}
                disabled={inlineSubmitting || submitting || !trimmed}
                className="h-7 rounded-l-none border-l border-primary-foreground/20 px-1.5">
                <ChevronDown className="size-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void handleSendToGitHub()}>
                {t('pr.code.send_to_github_single')}
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="github-code-add-pending" onSelect={handleAddToPendingReview}>
                {t('pr.code.add_to_review')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>
  )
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
  onSubmitSingleComment,
  onSendToInput,
  onCopyQuote,
  onAddressThread,
  jumpTarget,
  onOpenUrl,
  submitting,
  onCopyText
}: {
  readonly prKey: string
  readonly detail: AccountPullRequestDetail
  readonly diffData: { readonly diff: string; readonly truncated: boolean; readonly commitOid?: string } | null
  readonly loadingDiff: boolean
  readonly selectedCommitOid: string | null
  readonly onSelectCommit: (oid: string | null) => void
  readonly replyDrafts: Record<string, string>
  readonly onReplyDraftChange: (threadId: string, value: string) => void
  readonly onReplyThread: (threadId: string) => Promise<void>
  readonly onResolveThread: (thread: PullRequestReviewThread) => Promise<void>
  readonly onEditComment?: (commentId: string, kind: 'issue' | 'review', body: string) => Promise<boolean>
  readonly onReact?: (subjectId: string, content: PrReactionContent, add: boolean) => void
  readonly onSetFileViewed?: (path: string, viewed: boolean) => Promise<boolean>
  readonly onOpenReviewComposer: () => void
  readonly onSubmitSingleComment?: (comment: InlineCommentSubmission) => Promise<boolean>
  readonly onSendToInput?: (range: ReviewRange) => Promise<boolean>
  readonly onCopyQuote?: (formatted: string) => void
  readonly onAddressThread?: (thread: PullRequestReviewThread) => void
  readonly jumpTarget?: CodeJumpTarget | null
  readonly onOpenUrl: (url: string) => void
  readonly submitting: boolean
  readonly onCopyText: (text: string) => void
}) {
  const { t } = usePluginTranslation()
  const page = useGitHubPage()
  const dark = page.dark ?? false
  const previewLimit = page.previewLimit ?? 8192
  const draft = useReviewDraft(prKey)

  const containerRef = useRef<HTMLDivElement>(null)
  const [diffStyle, setDiffStyle] = useState<'unified' | 'split'>('unified')
  const [wrapLines, setWrapLines] = useState(true)
  const [hideWhitespace, setHideWhitespace] = useState(false)
  const [hideTestFiles, setHideTestFiles] = useState(false)
  const [showComments, setShowComments] = useState(true)
  const [expandedResolvedIds, setExpandedResolvedIds] = useState<Record<string, boolean>>({})
  const [fileTreeManual, setFileTreeManual] = useState<boolean | null>(null)
  const [wideEnoughForTree, setWideEnoughForTree] = useState(true)
  const fileTreeOpen = fileTreeManual ?? wideEnoughForTree
  const [orphansOpen, setOrphansOpen] = useState(false)
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({})
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({})
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null)
  const [highlightedThreadId, setHighlightedThreadId] = useState<string | null>(null)
  const [copiedPath, setCopiedPath] = useState<string | null>(null)
  const [activeDraft, setActiveDraft] = useState<{ readonly path: string; readonly anchor: DraftAnchor } | null>(null)

  const [viewedMap, setViewedMap] = useState<Record<string, boolean>>(() => buildViewedMap(detail.files))

  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const width = el.getBoundingClientRect().width
      if (width > 0) setWideEnoughForTree(width >= FILE_TREE_BREAKPOINT_PX)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    setCollapsedFiles({})
    setCollapsedDirs({})
    setSelectedFilePath(null)
  }, [prKey])

  useEffect(() => {
    setViewedMap(buildViewedMap(detail.files))
  }, [detail.files])

  const isSingleCommitView = selectedCommitOid !== null
  const diffCommitOid = diffData?.commitOid ?? (isSingleCommitView ? selectedCommitOid : detail.headRefOid || undefined)
  const isDiffRevisionOutdated =
    !isSingleCommitView &&
    Boolean(
      diffData?.commitOid && detail.headRefOid && diffData.commitOid.toLowerCase() !== detail.headRefOid.toLowerCase()
    )
  const canDraftInlineComment =
    !isSingleCommitView && !isDiffRevisionOutdated && Boolean(diffCommitOid && /^[0-9a-f]{40}$/i.test(diffCommitOid))

  useEffect(() => {
    setActiveDraft(null)
  }, [prKey, selectedCommitOid, diffCommitOid])

  const fileCardRefs = useRef(new Map<string, HTMLDivElement>())

  const parsedFiles = useMemo<readonly ParsedUnifiedFileDiff[]>(() => {
    const raw = diffData?.diff ?? ''
    if (!raw.trim()) return []
    const files = parseUnifiedDiffFiles(raw)
    return hideWhitespace ? files.filter((file) => !file.isWhitespaceOnly) : files
  }, [diffData?.diff, hideWhitespace])

  const reviewComparison = useMemo(() => {
    const raw = diffData?.diff ?? ''
    if (!raw.trim() || !detail.baseRefOid || !detail.headRefOid) return null
    const { files } = reviewFiles(raw, diffData?.truncated)
    return { baseRefOid: detail.baseRefOid, headRefOid: detail.headRefOid, files }
  }, [detail.baseRefOid, detail.headRefOid, diffData?.diff, diffData?.truncated])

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
    if (!onSetFileViewed) return
    const prevViewed = Boolean(viewedMap[path])
    const prevCollapsed = isFileCollapsed(path)
    setViewedMap((prev) => {
      const next = { ...prev }
      if (viewed) next[path] = true
      else delete next[path]
      return next
    })
    setCollapsedFiles((prev) => ({ ...prev, [path]: viewed }))
    void onSetFileViewed(path, viewed).then((ok) => {
      if (ok) return
      setViewedMap((prev) => {
        const next = { ...prev }
        if (prevViewed) next[path] = true
        else delete next[path]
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

  const revealFile = useCallback((path: string) => {
    setSelectedFilePath(path)
    setCollapsedFiles((prev) => ({ ...prev, [path]: false }))
    window.requestAnimationFrame(() => {
      fileCardRefs.current.get(path)?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
    })
  }, [])

  useEffect(() => {
    if (!jumpTarget) return
    setShowComments(true)
    if (jumpTarget.threadId) {
      setExpandedResolvedIds((prev) => ({ ...prev, [jumpTarget.threadId!]: true }))
      setHighlightedThreadId(jumpTarget.threadId)
    }
    revealFile(jumpTarget.path)
  }, [jumpTarget, revealFile])

  const handleCopyFilePath = (path: string) => {
    onCopyText(path)
    setCopiedPath(path)
    window.setTimeout(() => {
      setCopiedPath((cur) => (cur === path ? null : cur))
    }, 1500)
  }

  const unresolvedByFile = useMemo(() => countUnresolvedThreadsByFile(detail.reviewThreads), [detail.reviewThreads])

  const formatUnmodifiedLines = useCallback((count: number) => t('inbox.code.unmodified_lines', { count }), [t])

  // Anchor review threads, pending draft comments, and active line composer to their matching diff lines.
  const { annotationsByFile, orphanThreads } = useMemo(() => {
    const fileMap = new Map<string, ParsedUnifiedFileDiff>()
    for (const f of visibleFiles) fileMap.set(f.path, f)

    const byFile = new Map<string, TypedAnnotation[]>()
    const pushAnnotation = (path: string, annotation: TypedAnnotation) => {
      const list = byFile.get(path) ?? []
      list.push(annotation)
      byFile.set(path, list)
    }
    const orphans: PullRequestReviewThread[] = []

    for (const thread of detail.reviewThreads) {
      const targetFile = fileMap.get(thread.path)
      const side = thread.side === 'LEFT' ? 'deletions' : 'additions'
      if (!targetFile || !thread.line || !isLineInFileDiff(targetFile, thread.line, side)) {
        orphans.push(thread)
        continue
      }
      if (showComments) {
        pushAnnotation(thread.path, {
          side,
          lineNumber: thread.line,
          metadata: { kind: 'thread', thread }
        })
      }
    }

    for (const comment of draft.comments) {
      if (!fileMap.has(comment.path)) continue
      if (!diffCommitOid || comment.commitOid.toLowerCase() !== diffCommitOid.toLowerCase()) continue
      const side = comment.side === 'LEFT' ? 'deletions' : 'additions'
      pushAnnotation(comment.path, {
        side,
        lineNumber: comment.line,
        metadata: { kind: 'pending', comment }
      })
    }

    if (canDraftInlineComment && activeDraft && fileMap.has(activeDraft.path)) {
      const side = activeDraft.anchor.side === 'LEFT' ? 'deletions' : 'additions'
      pushAnnotation(activeDraft.path, {
        side,
        lineNumber: activeDraft.anchor.line,
        metadata: { kind: 'composer', path: activeDraft.path, anchor: activeDraft.anchor }
      })
    }

    return { annotationsByFile: byFile, orphanThreads: orphans }
  }, [
    activeDraft,
    canDraftInlineComment,
    detail.reviewThreads,
    diffCommitOid,
    draft.comments,
    showComments,
    visibleFiles
  ])

  const gutterHandlersByFile = useMemo(() => {
    const map = new Map<string, (range: DiffLineRange) => void>()
    for (const file of visibleFiles) {
      map.set(file.path, (range) => {
        setActiveDraft({ path: file.path, anchor: selectionToDraftAnchor(range) })
      })
    }
    return map
  }, [visibleFiles])

  const renderThreadBox = (thread: PullRequestReviewThread, options?: { readonly showFullPath?: boolean }) => (
    <GitHubPrInlineThread
      key={thread.id}
      thread={thread}
      showFullPath={options?.showFullPath}
      highlighted={highlightedThreadId === thread.id}
      initialExpanded={Boolean(expandedResolvedIds[thread.id])}
      initialReplyDraft={replyDrafts[thread.id] ?? ''}
      submitting={submitting}
      onReplyDraftChange={onReplyDraftChange}
      onReplyThread={onReplyThread}
      onResolveThread={onResolveThread}
      onEditComment={onEditComment}
      onReact={onReact}
      onAddressThread={onAddressThread}
      onOpenUrl={onOpenUrl}
      t={t}
    />
  )

  const renderCodeAnnotation = (annotation: CodeTabAnnotation) => {
    if (annotation.kind === 'thread') return renderThreadBox(annotation.thread)

    if (annotation.kind === 'pending') {
      const { comment } = annotation
      const rangeText =
        comment.startLine && comment.startLine !== comment.line
          ? `L${comment.startLine}–${comment.line}`
          : `L${comment.line}`
      return (
        <div
          key={comment.id}
          className="sticky left-2 mx-2 my-1.5 max-w-[min(46rem,calc(100cqw-4rem))] rounded-lg border border-info-border bg-info-subtle p-3 font-sans text-xs">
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

    return (
      <GitHubPrInlineComposer
        key={`${annotation.path}:${annotation.anchor.side}:${annotation.anchor.startLine ?? annotation.anchor.line}:${annotation.anchor.line}`}
        prKey={prKey}
        path={annotation.path}
        anchor={annotation.anchor}
        detail={detail}
        reviewComparison={reviewComparison}
        previewLimit={previewLimit}
        canDraftInlineComment={canDraftInlineComment}
        diffCommitOid={diffCommitOid}
        submitting={submitting}
        onSendToInput={onSendToInput}
        onCopyQuote={onCopyQuote}
        onSubmitSingleComment={onSubmitSingleComment}
        onClose={() => setActiveDraft(null)}
        t={t}
      />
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
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col bg-background" data-testid="github-pr-code-tab">
      {/* Compact Host-Aligned Diff Toolbar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-background px-3 text-xs text-muted-foreground">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          {detail.commits.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="secondary" size="sm" className="h-7 max-w-52 gap-1.5 px-2.5 text-xs">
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
                onClick={() => setFileTreeManual(!fileTreeOpen)}>
                <FolderTree className="size-3.5" />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      {/* Collapsible Out-of-diff Conversations */}
      {orphanThreads.length > 0 && (
        <div
          data-testid="github-pr-orphan-threads"
          className="shrink-0 border-b border-border-subtle bg-background-subtle px-3 py-1.5">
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
            <div className="mt-2 max-h-60 space-y-2 overflow-y-auto pr-1">
              {orphanThreads.map((thread) => renderThreadBox(thread, { showFullPath: true }))}
            </div>
          )}
        </div>
      )}

      {/* Body: Flat Host-Aligned Diff Sections + Optional File Tree */}
      {loadingDiff && !diffData ? (
        <div className="space-y-3 p-4" role="status" aria-label={t('common.loading')}>
          <Skeleton className="h-8 w-full rounded" />
          <Skeleton className="h-36 w-full rounded" />
          <Skeleton className="h-8 w-3/4 rounded" />
        </div>
      ) : visibleFiles.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
          {t('inbox.no_diff')}
        </div>
      ) : (
        <ResizablePanelGroup direction="horizontal" className="min-h-0 flex-1">
          <ResizablePanel id="github-pr-diff-viewport" minSize="260px" className="flex min-h-0 min-w-0 flex-col">
            <div className="min-h-0 flex-1 overflow-y-auto">
              {isSingleCommitView && (
                <div className="border-b border-border-subtle bg-background-subtle px-3 py-2 text-xs text-muted-foreground">
                  {t('inbox.code.inline_comment_all_commits_only')}
                </div>
              )}

              {isDiffRevisionOutdated && (
                <div className="border-b border-warning-border bg-warning-subtle px-3 py-2 text-xs text-warning-subtle-foreground">
                  {t('inbox.code.diff_outdated_warning')}
                </div>
              )}

              {diffData?.truncated && (
                <div className="border-b border-warning-border bg-warning-subtle px-3 py-2 text-xs text-warning-subtle-foreground">
                  {t('inbox.diff_truncated')}
                </div>
              )}

              <div>
                {visibleFiles.map((file) => {
                  const collapsed = isFileCollapsed(file.path)
                  const isViewed = Boolean(viewedMap[file.path])
                  const unresolvedCount = unresolvedByFile.get(file.path) ?? 0
                  const lineAnnotations = annotationsByFile.get(file.path) ?? EMPTY_ANNOTATIONS

                  return (
                    <div
                      key={file.path}
                      ref={(el) => {
                        if (el) fileCardRefs.current.set(file.path, el)
                        else fileCardRefs.current.delete(file.path)
                      }}
                      data-testid="diff-file-section"
                      data-file={file.path}
                      data-reviewed={isViewed ? 'true' : 'false'}
                      data-collapsed={collapsed ? 'true' : 'false'}
                      className="border-b border-border-subtle last:border-b-0">
                      {/* Header aligned 1:1 with host DiffFileSection.tsx */}
                      <div className="group sticky top-0 z-10 flex min-h-10 items-center justify-between gap-2 bg-background py-1 pr-2 pl-2">
                        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-expanded={!collapsed}
                            aria-label={
                              collapsed ? t('inbox.code.expand_all_files') : t('inbox.code.collapse_all_files')
                            }
                            className="size-6 shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
                            onClick={() => toggleFileCollapsed(file.path)}>
                            {collapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                          </Button>

                          <button
                            type="button"
                            onClick={() => toggleFileCollapsed(file.path)}
                            title={file.path}
                            className={`min-w-0 flex-1 truncate text-left text-sm ${
                              isViewed ? 'text-muted-foreground' : 'text-foreground'
                            }`}>
                            {file.prevPath ? `${file.prevPath} → ${file.path}` : file.path}
                          </button>

                          <Tooltip content={t('inbox.code.copy_path')} asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={t('inbox.code.copy_path')}
                              onClick={() => handleCopyFilePath(file.path)}
                              className={`size-5 shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 ${
                                copiedPath === file.path
                                  ? 'text-success'
                                  : 'text-muted-foreground hover:text-foreground'
                              }`}>
                              {copiedPath === file.path ? (
                                <Check className="size-3 text-success" />
                              ) : (
                                <Copy className="size-3" />
                              )}
                            </Button>
                          </Tooltip>

                          <span className="font-code flex shrink-0 items-center gap-1 text-[11px] tabular-nums">
                            <span className="text-success">+{file.additions}</span>
                            <span className="text-destructive">-{file.deletions}</span>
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

                        {onSetFileViewed && (
                          <FileReviewedPill
                            checked={isViewed}
                            label={t('inbox.code.viewed')}
                            onCheckedChange={(checked) => setFileViewed(file.path, checked)}
                          />
                        )}
                      </div>

                      {!collapsed && (
                        <div className="p-2">
                          <PatchDiff<CodeTabAnnotation>
                            patch={file.patch}
                            themeType={dark ? 'dark' : 'light'}
                            diffStyle={diffStyle}
                            overflow={wrapLines ? 'wrap' : 'scroll'}
                            formatUnmodifiedLines={formatUnmodifiedLines}
                            lineAnnotations={lineAnnotations}
                            renderAnnotation={(annotation) => renderCodeAnnotation(annotation.metadata)}
                            onGutterAction={canDraftInlineComment ? gutterHandlersByFile.get(file.path) : undefined}
                          />
                        </div>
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
                defaultSize="220px"
                minSize="160px"
                maxSize="42%"
                groupResizeBehavior="preserve-pixel-size"
                className="flex min-h-0 min-w-0 flex-col border-l border-border-subtle bg-background">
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

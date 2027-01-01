import {
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  GitBranch,
  MessageSquare,
  RefreshCw
} from 'lucide-react'
import { Activity, useLayoutEffect, useRef, useState } from 'react'

import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ScrollArea,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  Tooltip
} from '@cherrystudio/ui'

import type { ReviewRange } from '../server/reviewDraft'
import type {
  AccountPullRequestDetail,
  PrDetailSeed,
  PrMergeMethod,
  PrReactionContent,
  PullRequestCheck,
  PullRequestReviewThread
} from '../server/rpcContract'
import { GitHubPrActionsMenu } from './GitHubPrActionsMenu'
import { GitHubPrArtifactsTab } from './GitHubPrArtifactsTab'
import type { LoadCheckLogFn } from './GitHubPrChecksPopover'
import { type CodeJumpTarget, GitHubPrCodeTab, type InlineCommentSubmission } from './GitHubPrCodeTab'
import { GitHubPrCommentBox, GitHubPrReviewPopover } from './GitHubPrComposer'
import { GitHubPrPrimaryAction } from './GitHubPrHeaderControls'
import { EditButton, InlineMarkdownEditor, InlineTitleEditor } from './GitHubPrInlineEditors'
import { GitHubPrStackBar, type PrRefTarget } from './GitHubPrStackBar'
import { GitHubPrStatusCard } from './GitHubPrStatusCard'
import { GitHubPrTimeline } from './GitHubPrTimeline'
import { formatRelativeTime, MERGED_TEXT_CLASS, PrStateBadge, SmallAvatar } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import type { PendingReviewComment } from './prReviewDraftStore'
import type { PrStackChain, PrStackNode } from './prStackLogic'
import { PrTab } from './PrTab'

export type PrDetailTabKey = 'overview' | 'code' | 'artifacts'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

const COLLAPSED_BODY_HEIGHT = 260

function CollapsibleDescription({
  content,
  currentHost,
  onOpenUrl,
  onOpenPr,
  onToggleTask,
  t
}: {
  readonly content: string
  readonly currentHost?: string
  readonly onOpenUrl: (url: string) => void
  readonly onOpenPr?: (ref: PrRefTarget) => void
  readonly onToggleTask?: (checkboxOffset: number, checked: boolean) => void
  readonly t: TranslateFn
}) {
  const innerRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [fullHeight, setFullHeight] = useState(0)

  useLayoutEffect(() => {
    const el = innerRef.current
    if (!el) return
    const measure = () => setFullHeight(el.scrollHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const collapsible = fullHeight > COLLAPSED_BODY_HEIGHT + 80
  const clipped = collapsible && !expanded

  return (
    <div>
      <div
        className="relative overflow-hidden motion-safe:transition-[max-height] motion-safe:duration-300 motion-safe:ease-out"
        style={{ maxHeight: collapsible ? (expanded ? fullHeight : COLLAPSED_BODY_HEIGHT) : undefined }}>
        <div ref={innerRef}>
          <IssueMarkdownBody
            content={content}
            currentHost={currentHost}
            onOpenUrl={onOpenUrl}
            onOpenPr={onOpenPr}
            onToggleTask={onToggleTask}
          />
        </div>
        {clipped && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-background to-transparent"
          />
        )}
      </div>
      {collapsible && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          className="mt-1 h-6 gap-1 px-1.5 text-[11px] text-muted-foreground"
          onClick={() => setExpanded((prev) => !prev)}>
          <ChevronDown
            className={`size-3 motion-safe:transition-transform motion-safe:duration-200 ${expanded ? 'rotate-180' : ''}`}
          />
          <span>{t(expanded ? 'details.pr.show_less' : 'details.pr.show_all')}</span>
        </Button>
      )}
    </div>
  )
}

/**
 * Unified, @container-responsive PR detail view shared by both the session PR right panel
 * (`route === 'detail'`) and the PR Inbox detail pane (`route === 'inbox'`).
 */
export function GitHubPrDetailView({
  testId,
  prKey,
  host,
  owner,
  repo,
  number,
  seed,
  detail,
  overviewLoading = false,
  overviewError = null,
  onRetryOverview,
  timelineLoading = false,
  timelineError = null,
  onRetryTimeline,
  checksLoaded = true,
  checksLoading = false,
  checksError = null,
  onEnsureChecksLoaded,
  onRefreshChecks,
  onLoadCheckLog,
  onAutofixCheck,
  onAddressThread,
  activeTab,
  onTabChange,
  diffData,
  loadingDiff,
  diffError = null,
  onRetryDiff,
  selectedCommitOid,
  onSelectCommit,
  submitting,
  refreshing,
  onRefresh,
  mergeMethod,
  mergeMethodLabel,
  mergeBlockReason,
  mergeBypassAvailable,
  deleteBranchOnMerge,
  onMergeMethodChange,
  onDeleteBranchChange,
  onMerge,
  onSetDraft,
  onSetState,
  onSetAutoMerge,
  onRevert,
  onDeleteBranch,
  onUpdateBranch,
  onUpdatePr,
  onToggleTask,
  onSetReviewer,
  onSetLabel,
  reviewPopoverOpen,
  onReviewPopoverOpenChange,
  onSubmitReview,
  onSubmitSingleComment,
  onSendToInput,
  onCopyQuote,
  commentDraft,
  onCommentDraftChange,
  onAddComment,
  replyDrafts,
  onReplyDraftChange,
  onReplyThread,
  onResolveThread,
  onEditComment,
  onReact,
  onSetFileViewed,
  showAgentToggle = false,
  agentDrawerOpen = false,
  onToggleAgentDrawer,
  linkedSessionCount = 0,
  stack,
  stackKey,
  parentNode,
  onOpenPr,
  onPrefetchPr,
  onOpenUrl,
  onCopyText,
  renderPrimarySlot,
  t
}: {
  readonly testId?: string
  readonly prKey: string
  readonly host: string
  readonly owner: string
  readonly repo: string
  readonly number: number
  readonly seed?: PrDetailSeed | null
  readonly detail: AccountPullRequestDetail | null
  readonly overviewLoading?: boolean
  readonly overviewError?: string | null
  readonly onRetryOverview?: () => void
  readonly timelineLoading?: boolean
  readonly timelineError?: string | null
  readonly onRetryTimeline?: () => void
  readonly checksLoaded?: boolean
  readonly checksLoading?: boolean
  readonly checksError?: string | null
  readonly onEnsureChecksLoaded?: () => void
  readonly onRefreshChecks?: () => void
  readonly onLoadCheckLog?: LoadCheckLogFn
  readonly onAutofixCheck?: (check: PullRequestCheck) => void
  readonly onAddressThread?: (thread: PullRequestReviewThread) => void
  readonly activeTab: PrDetailTabKey
  readonly onTabChange: (tab: PrDetailTabKey) => void
  readonly diffData: { readonly diff: string; readonly truncated: boolean; readonly commitOid?: string } | null
  readonly loadingDiff: boolean
  readonly diffError?: string | null
  readonly onRetryDiff?: () => void
  readonly selectedCommitOid: string | null
  readonly onSelectCommit: (oid: string | null) => void
  readonly submitting: boolean
  readonly refreshing: boolean
  readonly onRefresh: () => void
  readonly mergeMethod: PrMergeMethod
  readonly mergeMethodLabel: string
  readonly mergeBlockReason: string | null
  readonly mergeBypassAvailable: boolean
  readonly deleteBranchOnMerge: boolean
  readonly onMergeMethodChange?: (method: PrMergeMethod) => void
  readonly onDeleteBranchChange?: (checked: boolean) => void
  readonly onMerge: (method: PrMergeMethod, bypassBranchProtection?: boolean) => void
  readonly onSetDraft?: (draft: boolean) => void
  readonly onSetState?: (state: 'OPEN' | 'CLOSED', comment?: string) => Promise<boolean>
  readonly onSetAutoMerge?: (enabled: boolean, method?: PrMergeMethod) => void
  readonly onRevert?: () => void
  readonly onDeleteBranch?: () => void
  readonly onUpdateBranch?: (method: 'MERGE' | 'REBASE') => void
  readonly onUpdatePr?: (patch: { readonly title?: string; readonly body?: string }) => Promise<boolean>
  readonly onToggleTask?: (checkboxOffset: number, checked: boolean) => void
  readonly onSetReviewer?: (login: string, requested: boolean) => void
  readonly onSetLabel?: (label: string, added: boolean) => void
  readonly reviewPopoverOpen: boolean
  readonly onReviewPopoverOpenChange: (open: boolean) => void
  readonly onSubmitReview: (
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES',
    body: string,
    comments: readonly PendingReviewComment[]
  ) => Promise<boolean>
  readonly onSubmitSingleComment?: (comment: InlineCommentSubmission) => Promise<boolean>
  readonly onSendToInput?: (range: ReviewRange) => Promise<boolean>
  readonly onCopyQuote?: (formatted: string) => void
  readonly commentDraft: string
  readonly onCommentDraftChange: (value: string) => void
  readonly onAddComment: (body: string) => Promise<boolean>
  readonly replyDrafts: Record<string, string>
  readonly onReplyDraftChange: (threadId: string, value: string) => void
  readonly onReplyThread: (threadId: string) => Promise<void>
  readonly onResolveThread: (thread: PullRequestReviewThread) => Promise<void>
  readonly onEditComment?: (commentId: string, kind: 'issue' | 'review', body: string) => Promise<boolean>
  readonly onReact?: (subjectId: string, content: PrReactionContent, add: boolean) => void
  readonly onSetFileViewed?: (path: string, viewed: boolean) => Promise<boolean>
  readonly showAgentToggle?: boolean
  readonly agentDrawerOpen?: boolean
  readonly onToggleAgentDrawer?: () => void
  readonly linkedSessionCount?: number
  readonly stack?: PrStackChain | null
  readonly stackKey?: string | null
  readonly parentNode?: PrStackNode | null
  readonly onOpenPr?: (ref: PrRefTarget) => void
  readonly onPrefetchPr?: (ref: PrRefTarget) => void
  readonly onOpenUrl: (url: string) => void
  readonly onCopyText: (text: string) => void
  /** Optional custom primary action slot (e.g. panel's merge dropdown + confirmation dialog). */
  readonly renderPrimarySlot?: React.ReactNode
  readonly t: TranslateFn
}) {
  const [editingTitle, setEditingTitle] = useState(false)
  const [editingBody, setEditingBody] = useState(false)
  const [copiedCheckout, setCopiedCheckout] = useState(false)
  const [jumpTarget, setJumpTarget] = useState<CodeJumpTarget | null>(null)
  const activityAnchorRef = useRef<HTMLDivElement>(null)

  const headerTitle = detail?.title ?? seed?.title ?? `${owner}/${repo} #${number}`
  const headerUrl = detail?.url ?? seed?.url ?? `https://${host}/${owner}/${repo}/pull/${number}`
  const headerAuthor = detail?.author ?? seed?.author
  const headerAuthorAvatar = detail?.authorAvatarUrl ?? seed?.authorAvatarUrl ?? null
  const headerUpdatedAt = detail?.updatedAt ?? seed?.updatedAt
  const headerHeadRef = detail?.headRefName ?? seed?.headRefName
  const headerBaseRef = detail?.baseRefName ?? seed?.baseRefName
  const headerAdditions = detail?.additions ?? seed?.additions
  const headerDeletions = detail?.deletions ?? seed?.deletions
  const headerChangedFiles = detail?.changedFiles ?? seed?.changedFiles
  const headerState = detail?.state ?? seed?.state
  const headerStatus = detail ?? seed ?? null
  const supportsArtifacts = (detail?.host ?? host) === 'github.com'
  const unresolvedThreadCount = detail ? detail.reviewThreads.filter((th) => !th.isResolved).length : 0
  const activityCount = detail ? detail.comments.length + detail.reviewThreads.length + detail.commits.length : 0
  const resolvedTab: PrDetailTabKey = activeTab === 'artifacts' && !supportsArtifacts ? 'overview' : activeTab

  const handleCopyCheckout = () => {
    onCopyText(`gh pr checkout ${number}`)
    setCopiedCheckout(true)
    window.setTimeout(() => setCopiedCheckout(false), 1400)
  }

  const handleJumpToThread = (thread: PullRequestReviewThread) => {
    onSelectCommit(null)
    setJumpTarget((prev) => ({ path: thread.path, line: thread.line, threadId: thread.id, seq: (prev?.seq ?? 0) + 1 }))
    onTabChange('code')
  }

  const handleSelectCommitFromTimeline = (oid: string) => {
    onSelectCommit(oid)
    onTabChange('code')
  }

  const scrollToActivity = () => {
    if (resolvedTab !== 'overview') onTabChange('overview')
    window.requestAnimationFrame(() => {
      activityAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
  }

  return (
    <div
      data-testid={testId ?? 'github-pr-detail-view'}
      className="@container/pr-detail flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <Tabs
        value={resolvedTab}
        onValueChange={(value) => onTabChange(value as PrDetailTabKey)}
        className="flex min-h-0 flex-1 flex-col">
        {/* Compact Unified Top Action Bar: Overview | Code (+N -M) | Artifacts + Actions */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-2">
          <TabsList className="min-w-0 justify-start overflow-x-auto">
            <PrTab value="overview" label={t('pr.tabs.overview')} />
            <PrTab value="code" label={t('inbox.tabs.code')}>
              {headerAdditions !== undefined && headerDeletions !== undefined ? (
                <span className="inline-flex items-center gap-1 font-mono text-[10px] tabular-nums">
                  <span className="text-success">+{headerAdditions}</span>
                  <span className="text-error">−{headerDeletions}</span>
                </span>
              ) : (
                headerChangedFiles !== undefined && (
                  <span className="text-[10px] text-muted-foreground tabular-nums">({headerChangedFiles})</span>
                )
              )}
              {unresolvedThreadCount > 0 && (
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-warning-subtle px-1 text-[10px] font-medium tabular-nums text-warning-subtle-foreground">
                  {unresolvedThreadCount}
                </span>
              )}
            </PrTab>
            {supportsArtifacts && <PrTab value="artifacts" label={t('pr.tabs.artifacts')} />}
          </TabsList>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {activityCount > 0 && (
              <Tooltip content={t('inbox.tabs.activity')} asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-2 text-xs text-muted-foreground tabular-nums"
                  onClick={scrollToActivity}>
                  <MessageSquare className="size-3.5" />
                  <span>{activityCount}</span>
                </Button>
              </Tooltip>
            )}

            {showAgentToggle && onToggleAgentDrawer && (
              <Button
                type="button"
                variant={agentDrawerOpen ? 'secondary' : 'outline'}
                size="sm"
                aria-pressed={agentDrawerOpen}
                data-testid="github-pr-agent-toggle"
                onClick={onToggleAgentDrawer}
                className="h-7 gap-1.5 text-xs">
                <Bot className="size-3.5" />
                <span className="@max-[34rem]/pr-detail:sr-only">{t('pr.agent.button')}</span>
                {linkedSessionCount > 0 && (
                  <span
                    data-testid="github-pr-agent-session-count"
                    className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-secondary px-1 text-[10px] font-medium tabular-nums text-secondary-foreground">
                    {linkedSessionCount}
                  </span>
                )}
              </Button>
            )}

            {detail?.state === 'OPEN' && (
              <GitHubPrReviewPopover
                prKey={prKey}
                headRefOid={detail.headRefOid}
                open={reviewPopoverOpen}
                onOpenChange={onReviewPopoverOpenChange}
                submitting={submitting}
                onSubmitReview={onSubmitReview}
                t={t}
              />
            )}

            {renderPrimarySlot !== undefined
              ? renderPrimarySlot
              : detail && (
                  <GitHubPrPrimaryAction
                    detail={detail}
                    mergeMethod={mergeMethod}
                    mergeMethodLabel={mergeMethodLabel}
                    mergeBlockReason={mergeBlockReason}
                    mergeBypassAvailable={mergeBypassAvailable}
                    submitting={submitting}
                    onReady={() => onSetDraft?.(false)}
                    onMerge={onMerge}
                    onEnableAutoMerge={(method) => onSetAutoMerge?.(true, method)}
                    t={t}
                  />
                )}

            {detail &&
            onMergeMethodChange &&
            onDeleteBranchChange &&
            onSetDraft &&
            onSetState &&
            onSetAutoMerge &&
            onRevert &&
            onDeleteBranch ? (
              <>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="hidden h-7 gap-1.5 text-xs @lg/pr-detail:inline-flex">
                      <GitBranch className="size-3.5" />
                      <span>{t('inbox.checkout')}</span>
                      <ChevronDown className="size-3" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={handleCopyCheckout}>{t('inbox.copy_checkout_cmd')}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onCopyText(headerUrl)}>{t('inbox.copy_pr_url')}</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onOpenUrl(headerUrl)}>{t('pr.open_in_browser')}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>

                <GitHubPrActionsMenu
                  detail={detail}
                  refreshing={refreshing}
                  submitting={submitting}
                  mergeMethod={mergeMethod}
                  deleteBranchOnMerge={deleteBranchOnMerge}
                  onMergeMethodChange={onMergeMethodChange}
                  onDeleteBranchChange={onDeleteBranchChange}
                  onRefresh={onRefresh}
                  onSetDraft={onSetDraft}
                  onSetState={(state) => void onSetState(state)}
                  onSetAutoMerge={(enabled) => onSetAutoMerge(enabled)}
                  onRevert={onRevert}
                  onDeleteBranch={onDeleteBranch}
                  onOpenExternal={() => onOpenUrl(headerUrl)}
                  onCopyText={onCopyText}
                  t={t}
                />
              </>
            ) : (
              <>
                <Tooltip content={t('common.refresh')}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('common.refresh')}
                    className="text-muted-foreground"
                    disabled={refreshing}
                    onClick={onRefresh}>
                    <RefreshCw className={refreshing ? 'size-3.5 animate-spin' : 'size-3.5'} />
                  </Button>
                </Tooltip>
                <Tooltip content={t('pr.open_in_browser')} asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t('pr.open_in_browser')}
                    className="text-muted-foreground"
                    onClick={() => onOpenUrl(headerUrl)}>
                    <ExternalLink className="size-3.5" />
                  </Button>
                </Tooltip>
              </>
            )}
          </div>
        </div>

        {/* Code Tab: Full-Height Host-Aligned Diff + Review Threads */}
        {resolvedTab === 'code' ? (
          <TabsContent value="code" className="m-0 flex min-h-0 flex-1 flex-col overflow-hidden">
            {diffError && !diffData && !loadingDiff ? (
              <div className="p-4">
                <div className="flex items-center justify-between gap-2 rounded-lg border border-error-border bg-error-subtle px-3 py-2.5 text-xs text-error-subtle-foreground">
                  <span className="truncate">{diffError}</span>
                  {onRetryDiff && (
                    <Button type="button" variant="outline" size="sm" className="h-7 shrink-0" onClick={onRetryDiff}>
                      {t('common.retry')}
                    </Button>
                  )}
                </div>
              </div>
            ) : detail ? (
              <GitHubPrCodeTab
                prKey={prKey}
                detail={detail}
                diffData={diffData}
                loadingDiff={loadingDiff}
                selectedCommitOid={selectedCommitOid}
                onSelectCommit={onSelectCommit}
                replyDrafts={replyDrafts}
                onReplyDraftChange={onReplyDraftChange}
                onReplyThread={onReplyThread}
                onResolveThread={onResolveThread}
                onEditComment={onEditComment}
                onReact={onReact}
                onSetFileViewed={onSetFileViewed}
                onOpenReviewComposer={() => onReviewPopoverOpenChange(true)}
                onSubmitSingleComment={onSubmitSingleComment}
                onSendToInput={onSendToInput}
                onCopyQuote={onCopyQuote}
                onAddressThread={onAddressThread}
                jumpTarget={jumpTarget}
                onOpenUrl={onOpenUrl}
                submitting={submitting}
                onCopyText={onCopyText}
              />
            ) : (
              <div className="space-y-3 p-4" role="status" aria-label={t('common.loading')}>
                <Skeleton className="h-8 w-full rounded" />
                <Skeleton className="h-36 w-full rounded" />
              </div>
            )}
          </TabsContent>
        ) : (
          <ScrollArea className="min-h-0 flex-1">
            <div className="mx-auto max-w-4xl space-y-5 px-4 py-4 @lg/pr-detail:px-6 @lg/pr-detail:py-5">
              {/* Hero Header (0 ms from seed or overview) */}
              <header className="space-y-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {headerStatus ? (
                    <PrStateBadge pr={headerStatus} t={t} />
                  ) : (
                    <Skeleton className="h-5 w-14 rounded-full" />
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenUrl(headerUrl)}
                    className="inline-flex items-center gap-1 font-medium hover:underline">
                    <span className="text-muted-foreground">
                      {owner}/{repo}
                    </span>
                    <span
                      className={`inline-flex items-center gap-0.5 font-mono ${
                        headerState === 'MERGED'
                          ? MERGED_TEXT_CLASS
                          : headerState === 'CLOSED'
                            ? 'text-error'
                            : 'text-success'
                      }`}>
                      <span>#{number}</span>
                      <ExternalLink className="size-3" />
                    </span>
                  </button>
                </div>

                {editingTitle && detail && onUpdatePr ? (
                  <InlineTitleEditor
                    value={detail.title}
                    saving={submitting}
                    ariaLabel={t('pr.edit.title')}
                    onSave={(title) => void onUpdatePr({ title }).then((ok) => ok && setEditingTitle(false))}
                    onCancel={() => setEditingTitle(false)}
                    t={t}
                  />
                ) : (
                  <div className="group flex items-start gap-1.5">
                    <h2
                      title={headerTitle}
                      className="min-w-0 flex-1 text-base font-semibold leading-snug text-foreground">
                      {headerTitle}
                    </h2>
                    {detail?.viewerCanUpdate && onUpdatePr && (
                      <EditButton label={t('pr.edit.title')} onClick={() => setEditingTitle(true)} />
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <div className="flex flex-wrap items-center gap-2">
                    {headerAuthor && (
                      <span className="inline-flex items-center gap-1.5">
                        <SmallAvatar login={headerAuthor} avatarUrl={headerAuthorAvatar} size={16} />
                        <span className="font-medium text-foreground">{headerAuthor}</span>
                      </span>
                    )}
                    {headerUpdatedAt && (
                      <span>{t('inbox.updated_at', { time: formatRelativeTime(headerUpdatedAt, t) })}</span>
                    )}
                  </div>

                  <button
                    type="button"
                    aria-label={t('inbox.copy_checkout_cmd')}
                    onClick={handleCopyCheckout}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground">
                    <span>gh pr checkout {number}</span>
                    {copiedCheckout ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
                  </button>
                </div>

                {/* Branch lineage + diff summary */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  {headerHeadRef && headerBaseRef ? (
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground">
                      {parentNode && onOpenPr ? (
                        <Tooltip content={t('inbox.stack.open_parent', { number: parentNode.item.number })} asChild>
                          <button
                            type="button"
                            onClick={() =>
                              onOpenPr({
                                owner: parentNode.item.owner,
                                repo: parentNode.item.repo,
                                number: parentNode.item.number
                              })
                            }
                            onMouseEnter={() =>
                              onPrefetchPr?.({
                                owner: parentNode.item.owner,
                                repo: parentNode.item.repo,
                                number: parentNode.item.number
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-info-border bg-info-subtle px-2 py-0.5 font-mono text-[11px] text-info-subtle-foreground transition-opacity hover:opacity-85">
                            <span>{headerBaseRef}</span>
                            <span>#{parentNode.item.number}</span>
                          </button>
                        </Tooltip>
                      ) : (
                        <Badge variant="outline" className="max-w-44 truncate font-mono text-[11px]">
                          {headerBaseRef}
                        </Badge>
                      )}
                      <ArrowLeft className="size-3 shrink-0" />
                      <Badge variant="outline" className="max-w-52 truncate font-mono text-[11px]">
                        {headerHeadRef}
                      </Badge>
                    </div>
                  ) : (
                    <Skeleton className="h-5 w-44 rounded" />
                  )}

                  {headerChangedFiles !== undefined &&
                  headerAdditions !== undefined &&
                  headerDeletions !== undefined ? (
                    <div className="flex items-center gap-2 text-xs tabular-nums">
                      <span className="text-muted-foreground">
                        {t('pr.changed_files', { count: headerChangedFiles })}
                      </span>
                      <span className="font-mono text-success">+{headerAdditions}</span>
                      <span className="font-mono text-error">−{headerDeletions}</span>
                    </div>
                  ) : (
                    <Skeleton className="h-4 w-28 rounded" />
                  )}
                </div>
              </header>

              {/* Artifacts Tab (mounted with Activity to preserve Layer 1 SWR snapshot) */}
              <TabsContent value="artifacts" forceMount className="data-[state=inactive]:hidden m-0">
                {supportsArtifacts && detail && (
                  <Activity mode={resolvedTab === 'artifacts' ? 'visible' : 'hidden'}>
                    <GitHubPrArtifactsTab key={detail.url} detail={detail} onOpenUrl={onOpenUrl} />
                  </Activity>
                )}
              </TabsContent>

              {/* Overview Tab */}
              <TabsContent value="overview" className="m-0 space-y-5">
                {stack && stackKey && onOpenPr && (
                  <GitHubPrStackBar
                    stack={stack}
                    activeKey={stackKey}
                    parentPr={parentNode?.item ?? null}
                    onSelectPr={onOpenPr}
                    onPrefetchPr={onPrefetchPr}
                    t={t}
                  />
                )}

                {overviewError && !detail ? (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-error-border bg-error-subtle px-3 py-2.5 text-xs text-error-subtle-foreground">
                    <span className="truncate">{overviewError}</span>
                    {onRetryOverview && (
                      <Button type="button" variant="outline" size="sm" className="h-7" onClick={onRetryOverview}>
                        {t('common.retry')}
                      </Button>
                    )}
                  </div>
                ) : (
                  <>
                    {/* Single Flat Status Decision Card (with sole hover CI row) */}
                    <GitHubPrStatusCard
                      owner={owner}
                      repo={repo}
                      detail={detail}
                      seed={seed}
                      mergeBlockReason={mergeBlockReason}
                      checksLoaded={checksLoaded}
                      checksLoading={checksLoading}
                      checksError={checksError}
                      submitting={submitting}
                      onEnsureChecksLoaded={onEnsureChecksLoaded}
                      onRefreshChecks={onRefreshChecks}
                      onLoadCheckLog={onLoadCheckLog}
                      onAutofixCheck={onAutofixCheck}
                      onSetReviewer={onSetReviewer}
                      onSetLabel={onSetLabel}
                      onUpdateBranch={onUpdateBranch}
                      onOpenUrl={onOpenUrl}
                      onCopyText={onCopyText}
                      t={t}
                    />

                    {/* Flat PR Description (no card-in-card wrapper) */}
                    <section className="border-b border-border-subtle pb-5">
                      {!detail && overviewLoading ? (
                        <div className="space-y-2.5" role="status" aria-label={t('common.loading')}>
                          <Skeleton className="h-4 w-5/6 rounded" />
                          <Skeleton className="h-4 w-full rounded" />
                          <Skeleton className="h-4 w-2/3 rounded" />
                        </div>
                      ) : detail ? (
                        editingBody && onUpdatePr ? (
                          <InlineMarkdownEditor
                            allowEmpty
                            value={detail.body}
                            saving={submitting}
                            ariaLabel={t('pr.edit.description')}
                            placeholder={t('pr.overview.empty_body')}
                            onSave={(body) => void onUpdatePr({ body }).then((ok) => ok && setEditingBody(false))}
                            onCancel={() => setEditingBody(false)}
                            t={t}
                          />
                        ) : (
                          <div className="group flex items-start gap-1.5">
                            <div className="min-w-0 flex-1">
                              {detail.body.trim() ? (
                                <CollapsibleDescription
                                  key={prKey}
                                  content={detail.body}
                                  currentHost={detail.host ?? host}
                                  onOpenUrl={onOpenUrl}
                                  onOpenPr={onOpenPr}
                                  onToggleTask={detail.viewerCanUpdate ? onToggleTask : undefined}
                                  t={t}
                                />
                              ) : (
                                <p className="text-xs italic text-muted-foreground">{t('pr.overview.empty_body')}</p>
                              )}
                            </div>
                            {detail.viewerCanUpdate && onUpdatePr && (
                              <EditButton label={t('pr.edit.description')} onClick={() => setEditingBody(true)} />
                            )}
                          </div>
                        )
                      ) : null}
                    </section>
                  </>
                )}

                {/* Single-Rail GitHub-Style Activity Timeline */}
                <div ref={activityAnchorRef}>
                  <GitHubPrTimeline
                    detail={detail}
                    loading={timelineLoading}
                    error={timelineError}
                    onRetry={onRetryTimeline}
                    submitting={submitting}
                    onEditComment={onEditComment}
                    onReact={onReact}
                    onResolveThread={onResolveThread}
                    onJumpToThread={handleJumpToThread}
                    onSelectCommit={handleSelectCommitFromTimeline}
                    onAddressThread={onAddressThread}
                    currentHost={detail?.host ?? host}
                    onOpenUrl={onOpenUrl}
                    onOpenPr={onOpenPr}
                    t={t}
                  />
                </div>

                {/* Bottom Comment Composer */}
                {detail && (
                  <div className="pt-1">
                    {onSetState ? (
                      <GitHubPrCommentBox
                        detail={detail}
                        value={commentDraft}
                        onChange={onCommentDraftChange}
                        submitting={submitting}
                        onAddComment={onAddComment}
                        onSetStateWithComment={onSetState}
                        t={t}
                      />
                    ) : (
                      <GitHubPrCommentBox
                        detail={{ state: 'MERGED' }}
                        value={commentDraft}
                        onChange={onCommentDraftChange}
                        submitting={submitting}
                        onAddComment={onAddComment}
                        onSetStateWithComment={async () => false}
                        t={t}
                      />
                    )}
                  </div>
                )}
              </TabsContent>
            </div>
          </ScrollArea>
        )}
      </Tabs>
    </div>
  )
}

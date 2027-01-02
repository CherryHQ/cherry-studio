import {
  ArrowDownUp,
  CheckCircle2,
  FileCode2,
  GitCommitHorizontal,
  ListFilter,
  MessageSquare,
  Search,
  Sparkles,
  XCircle
} from 'lucide-react'
import { useMemo, useState } from 'react'

import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
  Input,
  Skeleton
} from '@cherrystudio/ui'

import type { AccountPullRequestDetail, PrReactionContent, PullRequestReviewThread } from '../server/rpcContract'
import { CommentHeader, ReviewStateBadge } from './GitHubPrConversation'
import { EditButton, InlineMarkdownEditor } from './GitHubPrInlineEditors'
import { GitHubPrReactionBar } from './GitHubPrReactions'
import type { PrRefTarget } from './GitHubPrStackBar'
import { formatRelativeTime, SmallAvatar } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { buildActivityTimeline, isBotLogin } from './prReviewLogic'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

function RailNode({ children }: { readonly children: React.ReactNode }) {
  return (
    <span className="absolute top-1 left-0 flex size-5 items-center justify-center rounded-full border border-border-subtle bg-background text-muted-foreground">
      {children}
    </span>
  )
}

/**
 * GitHub-style single vertical timeline merging commits, reviews (including body-less
 * approvals and change requests), comments, and clickable review-thread jump links.
 */
export function GitHubPrTimeline({
  detail,
  loading = false,
  error = null,
  onRetry,
  submitting,
  onEditComment,
  onReact,
  onResolveThread,
  onJumpToThread,
  onSelectCommit,
  onAddressThread,
  currentHost,
  onOpenUrl,
  onOpenPr,
  t
}: {
  readonly detail: Pick<AccountPullRequestDetail, 'host' | 'commits' | 'comments' | 'reviews' | 'reviewThreads'> | null
  readonly loading?: boolean
  readonly error?: string | null
  readonly onRetry?: () => void
  readonly submitting: boolean
  readonly onEditComment?: (commentId: string, kind: 'issue' | 'review', body: string) => Promise<boolean>
  readonly onReact?: (subjectId: string, content: PrReactionContent, add: boolean) => void
  readonly onResolveThread?: (thread: PullRequestReviewThread) => Promise<void>
  readonly onJumpToThread?: (thread: PullRequestReviewThread) => void
  readonly onSelectCommit?: (oid: string) => void
  readonly onAddressThread?: (thread: PullRequestReviewThread) => void
  readonly currentHost?: string
  readonly onOpenUrl: (url: string) => void
  readonly onOpenPr?: (ref: PrRefTarget) => void
  readonly t: TranslateFn
}) {
  const [showBots, setShowBots] = useState(true)
  const [showCommits, setShowCommits] = useState(true)
  const [showResolved, setShowResolved] = useState(false)
  const [order, setOrder] = useState<'oldest' | 'newest'>('oldest')
  const [query, setQuery] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)

  const resolvedHost = currentHost ?? detail?.host
  const { items, hiddenCount } = useMemo(
    () =>
      detail
        ? buildActivityTimeline(detail, { showBots, showCommits, showResolved, order, query })
        : { items: [], hiddenCount: 0 },
    [detail, order, query, showBots, showCommits, showResolved]
  )

  const saveEdit = async (commentId: string, kind: 'issue' | 'review', body: string) => {
    if (!onEditComment) return
    const ok = await onEditComment(commentId, kind, body)
    if (ok) setEditingId(null)
  }

  return (
    <section className="space-y-3" data-testid="github-pr-timeline">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">
          {t('inbox.tabs.activity')} ({items.length})
        </h3>
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative w-36">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('pr.timeline.search_placeholder')}
              aria-label={t('pr.timeline.search_placeholder')}
              className="h-7 pl-6 text-xs"
            />
          </div>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="github-pr-timeline-filter"
                className="h-7 gap-1 px-2 text-xs">
                <ListFilter className="size-3" />
                <span>
                  {hiddenCount > 0 ? t('pr.conversation.hidden_count', { count: hiddenCount }) : t('inbox.filter.all')}
                </span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuCheckboxItem
                checked={showCommits}
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={(checked) => setShowCommits(Boolean(checked))}
                className="text-xs">
                {t('pr.timeline.filter_commits')}
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={showBots}
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={(checked) => setShowBots(Boolean(checked))}
                className="text-xs">
                {t('pr.conversation.filter_bots')}
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={showResolved}
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={(checked) => setShowResolved(Boolean(checked))}
                className="text-xs">
                {t('pr.conversation.filter_resolved')}
              </DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="github-pr-timeline-sort"
            className="h-7 gap-1 px-2 text-xs"
            onClick={() => setOrder((cur) => (cur === 'oldest' ? 'newest' : 'oldest'))}>
            <ArrowDownUp className="size-3" />
            <span>{order === 'oldest' ? t('pr.conversation.sort_oldest') : t('pr.conversation.sort_newest')}</span>
          </Button>
        </div>
      </div>

      {error ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-xs text-error-subtle-foreground">
          <span className="truncate">{error}</span>
          {onRetry && (
            <Button type="button" variant="outline" size="sm" className="h-6 text-[11px]" onClick={onRetry}>
              {t('common.retry')}
            </Button>
          )}
        </div>
      ) : loading && items.length === 0 ? (
        <div className="space-y-2.5 pl-7" role="status" aria-label={t('common.loading')}>
          <Skeleton className="h-6 w-2/3 rounded" />
          <Skeleton className="h-14 w-full rounded-lg" />
          <Skeleton className="h-10 w-5/6 rounded-lg" />
        </div>
      ) : items.length === 0 ? (
        <div className="py-4 text-center text-xs text-muted-foreground">
          {hiddenCount > 0 ? t('pr.conversation.all_hidden') : t('pr.overview.no_comments')}
        </div>
      ) : (
        <div className="relative space-y-3 before:absolute before:top-2 before:bottom-2 before:left-[9.5px] before:w-px before:bg-border-subtle">
          {items.map((item) => {
            if (item.kind === 'commit') {
              const { commit } = item
              return (
                <div
                  key={item.id}
                  data-testid="timeline-commit-item"
                  className="relative flex flex-wrap items-center gap-1.5 pl-7 text-xs text-muted-foreground">
                  <RailNode>
                    <GitCommitHorizontal className="size-3" />
                  </RailNode>
                  <SmallAvatar login={commit.author} avatarUrl={null} size={14} />
                  <span className="font-medium text-foreground">{commit.author}</span>
                  {onSelectCommit ? (
                    <button
                      type="button"
                      onClick={() => onSelectCommit(commit.oid)}
                      className="min-w-0 truncate text-left text-foreground hover:text-link hover:underline">
                      {commit.messageHeadline}
                    </button>
                  ) : (
                    <span className="min-w-0 truncate text-foreground">{commit.messageHeadline}</span>
                  )}
                  <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10.5px] text-muted-foreground">
                    {commit.oid.slice(0, 7)}
                  </code>
                  {commit.committedDate && (
                    <span className="ms-auto shrink-0 text-[11px] tabular-nums">
                      {formatRelativeTime(commit.committedDate, t)}
                    </span>
                  )}
                </div>
              )
            }

            if (item.kind === 'review') {
              const rev = item.review
              const hasBody = rev.body.trim().length > 0
              const stateIcon =
                rev.state === 'APPROVED' ? (
                  <CheckCircle2 className="size-3 text-success" />
                ) : rev.state === 'CHANGES_REQUESTED' ? (
                  <XCircle className="size-3 text-error" />
                ) : (
                  <MessageSquare className="size-3" />
                )
              if (!hasBody) {
                return (
                  <div
                    key={item.id}
                    data-testid="timeline-review-event"
                    className="relative flex flex-wrap items-center gap-1.5 pl-7 text-xs text-muted-foreground">
                    <RailNode>{stateIcon}</RailNode>
                    <CommentHeader
                      author={rev.author}
                      avatarUrl={rev.authorAvatarUrl}
                      isBot={rev.isBot ?? isBotLogin(rev.author)}
                      createdAt={rev.submittedAt ?? ''}
                      extra={<ReviewStateBadge state={rev.state} t={t} />}
                      onOpenUrl={onOpenUrl}
                      t={t}
                    />
                  </div>
                )
              }
              return (
                <div key={item.id} data-testid="timeline-review-item" className="relative pl-7">
                  <RailNode>{stateIcon}</RailNode>
                  <div className="space-y-2 rounded-lg border border-border-subtle bg-card px-3 py-2.5 text-xs">
                    <CommentHeader
                      author={rev.author}
                      avatarUrl={rev.authorAvatarUrl}
                      isBot={rev.isBot ?? isBotLogin(rev.author)}
                      createdAt={rev.submittedAt ?? ''}
                      extra={<ReviewStateBadge state={rev.state} t={t} />}
                      onOpenUrl={onOpenUrl}
                      t={t}
                    />
                    <IssueMarkdownBody
                      content={rev.body}
                      currentHost={resolvedHost}
                      onOpenUrl={onOpenUrl}
                      onOpenPr={onOpenPr}
                    />
                  </div>
                </div>
              )
            }

            if (item.kind === 'thread') {
              const { thread } = item
              const root = thread.comments[0]
              const loc = thread.line ? `${thread.path}:${thread.line}` : thread.path
              return (
                <div key={item.id} data-testid="timeline-thread-item" className="relative pl-7">
                  <RailNode>
                    <FileCode2 className="size-3" />
                  </RailNode>
                  <div className="space-y-1.5 rounded-lg border border-border-subtle bg-card px-3 py-2 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {onJumpToThread ? (
                          <button
                            type="button"
                            data-testid="timeline-thread-jump"
                            onClick={() => onJumpToThread(thread)}
                            className="inline-flex min-w-0 items-center gap-1 font-mono text-[11px] font-medium text-link hover:underline">
                            <span className="truncate">{loc}</span>
                          </button>
                        ) : (
                          <span className="truncate font-mono text-[11px] text-foreground">{loc}</span>
                        )}
                        {thread.isResolved && (
                          <Badge variant="outline" className="h-4 px-1.5 text-[10px] text-success">
                            {t('pr.conversation.resolved_badge')}
                          </Badge>
                        )}
                        {thread.isOutdated && (
                          <Badge variant="outline" className="h-4 px-1.5 text-[10px] text-muted-foreground">
                            {t('pr.conversation.outdated')}
                          </Badge>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {onAddressThread && !thread.isResolved && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 gap-1 px-1.5 text-[11px]"
                            onClick={() => onAddressThread(thread)}>
                            <Sparkles className="size-3" />
                            <span>{t('pr.reviews.address_with_agent')}</span>
                          </Button>
                        )}
                        {onResolveThread && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={submitting}
                            className="h-6 px-2 text-[11px]"
                            onClick={() => void onResolveThread(thread)}>
                            {thread.isResolved ? t('pr.reviews.unresolve') : t('pr.reviews.resolve')}
                          </Button>
                        )}
                      </div>
                    </div>
                    {root && (
                      <div className="flex items-start gap-2 text-muted-foreground">
                        <SmallAvatar login={root.author} avatarUrl={root.authorAvatarUrl ?? null} size={14} />
                        <div className="min-w-0 flex-1">
                          <span className="font-medium text-foreground">@{root.author}</span>{' '}
                          <span className="line-clamp-2">{root.body}</span>
                        </div>
                        {thread.comments.length > 1 && (
                          <span className="shrink-0 text-[11px] tabular-nums">+{thread.comments.length - 1}</span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )
            }

            const comment = item.comment
            return (
              <div key={item.id} data-testid="timeline-comment-item" className="relative pl-7">
                <RailNode>
                  <MessageSquare className="size-3" />
                </RailNode>
                <div className="group space-y-2 rounded-lg border border-border-subtle bg-card px-3 py-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <CommentHeader
                      author={comment.author}
                      avatarUrl={comment.authorAvatarUrl}
                      isBot={comment.isBot ?? isBotLogin(comment.author)}
                      createdAt={comment.createdAt}
                      url={comment.url}
                      onOpenUrl={onOpenUrl}
                      t={t}
                    />
                    {onEditComment && comment.viewerCanUpdate && editingId !== comment.id && (
                      <EditButton label={t('pr.edit.comment')} onClick={() => setEditingId(comment.id)} />
                    )}
                  </div>
                  {editingId === comment.id && onEditComment ? (
                    <InlineMarkdownEditor
                      value={comment.body}
                      saving={submitting}
                      ariaLabel={t('pr.edit.comment')}
                      onSave={(next) => void saveEdit(comment.id, 'issue', next)}
                      onCancel={() => setEditingId(null)}
                      t={t}
                    />
                  ) : (
                    <IssueMarkdownBody
                      content={comment.body}
                      currentHost={resolvedHost}
                      onOpenUrl={onOpenUrl}
                      onOpenPr={onOpenPr}
                    />
                  )}
                  {onReact && (
                    <GitHubPrReactionBar
                      reactions={comment.reactions}
                      disabled={submitting}
                      onToggle={(content, add) => onReact(comment.id, content, add)}
                      t={t}
                    />
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

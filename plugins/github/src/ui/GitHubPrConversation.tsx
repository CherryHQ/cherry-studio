import { ArrowDownUp, ChevronDown, ChevronRight, ExternalLink, FileCode2, ListFilter } from 'lucide-react'
import { useMemo, useState } from 'react'

import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
  Input,
  Tooltip
} from '@cherrystudio/ui'

import type { AccountPullRequestDetail, PrReactionContent, PullRequestReviewThread } from '../server/rpcContract'
import { EditButton, InlineMarkdownEditor } from './GitHubPrInlineEditors'
import { GitHubPrReactionBar } from './GitHubPrReactions'
import type { PrRefTarget } from './GitHubPrStackBar'
import { formatRelativeTime, SmallAvatar } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { buildConversation, isBotLogin } from './prReviewLogic'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export function ReviewStateBadge({ state, t }: { readonly state: string; readonly t: TranslateFn }) {
  const cls =
    state === 'APPROVED'
      ? 'border-success-border bg-success-subtle text-success-subtle-foreground'
      : state === 'CHANGES_REQUESTED'
        ? 'border-error-border bg-error-subtle text-error-subtle-foreground'
        : state === 'PENDING'
          ? 'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
          : 'border-border bg-muted text-muted-foreground'
  const key =
    state === 'APPROVED'
      ? 'pr.review.state.approved'
      : state === 'CHANGES_REQUESTED'
        ? 'pr.review.state.changes_requested'
        : state === 'DISMISSED'
          ? 'pr.review.state.dismissed'
          : state === 'PENDING'
            ? 'pr.review.state.pending'
            : 'pr.review.state.commented'
  return (
    <Badge variant="outline" className={`h-4 px-1.5 text-[10px] ${cls}`}>
      {t(key)}
    </Badge>
  )
}

export function CommentHeader({
  author,
  avatarUrl,
  isBot,
  createdAt,
  url,
  extra,
  onOpenUrl,
  t
}: {
  readonly author: string
  readonly avatarUrl?: string | null
  readonly isBot?: boolean
  readonly createdAt: string
  readonly url?: string
  readonly extra?: React.ReactNode
  readonly onOpenUrl: (url: string) => void
  readonly t: TranslateFn
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <SmallAvatar login={author} avatarUrl={avatarUrl ?? null} size={16} />
      <span className="font-medium text-foreground">@{author}</span>
      {isBot && (
        <Badge variant="outline" className="h-4 px-1 text-[9px] uppercase text-muted-foreground">
          {t('pr.conversation.bot_badge')}
        </Badge>
      )}
      {extra}
      {createdAt && <span className="text-[11px] text-muted-foreground">{formatRelativeTime(createdAt, t)}</span>}
      {url && (
        <Tooltip content={t('pr.open_in_browser')} asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => onOpenUrl(url)}
            aria-label={t('pr.open_in_browser')}
            className="size-5 text-muted-foreground hover:text-foreground">
            <ExternalLink className="size-3" />
          </Button>
        </Tooltip>
      )}
    </div>
  )
}

export function ThreadCard({
  thread,
  editingId,
  submitting,
  replyDraft,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
  onReact,
  onReplyDraftChange,
  onReplyThread,
  onResolveThread,
  currentHost,
  onOpenUrl,
  onOpenPr,
  onOpenFile,
  actions,
  t
}: {
  readonly thread: PullRequestReviewThread
  readonly editingId?: string | null
  readonly submitting: boolean
  readonly replyDraft: string
  /** Editing and reactions render only when their handlers are provided. */
  readonly onStartEdit?: (id: string) => void
  readonly onCancelEdit?: () => void
  readonly onSaveEdit?: (commentId: string, body: string) => Promise<void>
  readonly onReact?: (subjectId: string, content: PrReactionContent, add: boolean) => void
  readonly onReplyDraftChange: (value: string) => void
  readonly onReplyThread: () => Promise<void>
  readonly onResolveThread: () => Promise<void>
  readonly currentHost?: string
  readonly onOpenUrl: (url: string) => void
  readonly onOpenPr?: (ref: PrRefTarget) => void
  /** Makes the file path a link that opens the file at the thread's line. */
  readonly onOpenFile?: (path: string, line: number | null) => void
  readonly actions?: React.ReactNode
  readonly t: TranslateFn
}) {
  const [expanded, setExpanded] = useState(!thread.isResolved)
  const [revealed, setRevealed] = useState(false)

  if (!expanded) {
    const root = thread.comments[0]
    return (
      <div className="rounded-lg border border-border-subtle bg-background-subtle px-3 py-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              setExpanded(true)
              setRevealed(true)
            }}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-muted-foreground transition-colors hover:text-foreground">
            <ChevronRight className="size-3.5 shrink-0" />
            <span className="truncate font-mono text-[11px] text-foreground">
              {thread.line ? `${thread.path}:${thread.line}` : thread.path}
            </span>
            {root && <span className="truncate">@{root.author}</span>}
            <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px]">
              {t('pr.conversation.resolved_badge')}
            </Badge>
          </button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={submitting}
            className="h-6 px-2 text-[11px]"
            onClick={() => void onResolveThread()}>
            {t('pr.reviews.unresolve')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div
      className={`space-y-2.5 rounded-lg border border-border bg-card p-3.5 text-xs ${
        revealed
          ? 'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-200'
          : ''
      }`}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {thread.isResolved && (
            <Tooltip content={t('pr.conversation.collapse_resolved')} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => setExpanded(false)}
                className="size-5 text-muted-foreground hover:text-foreground"
                aria-label={t('pr.conversation.collapse_resolved')}>
                <ChevronDown className="size-3.5" />
              </Button>
            </Tooltip>
          )}
          {onOpenFile ? (
            <button
              type="button"
              onClick={() => onOpenFile(thread.path, thread.line)}
              className="inline-flex min-w-0 items-center gap-1.5 rounded-sm font-mono text-link transition-colors hover:underline focus-visible:underline focus-visible:outline-none">
              <FileCode2 className="size-3.5 shrink-0" />
              <span className="truncate">{thread.line ? `${thread.path}:${thread.line}` : thread.path}</span>
            </button>
          ) : (
            <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-foreground">
              <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{thread.line ? `${thread.path}:${thread.line}` : thread.path}</span>
            </span>
          )}
          {thread.isOutdated && (
            <Badge variant="outline" className="h-4 px-1.5 text-[10px] text-muted-foreground">
              {t('pr.conversation.outdated')}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={submitting}
          className="h-6 shrink-0 px-2 text-[11px]"
          onClick={() => void onResolveThread()}>
          {thread.isResolved ? t('pr.reviews.unresolve') : t('pr.reviews.resolve')}
        </Button>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}

      {thread.comments[0]?.diffHunk && (
        <pre className="max-h-36 overflow-auto rounded bg-muted p-2 font-mono text-[11px] text-muted-foreground">
          {thread.comments[0].diffHunk}
        </pre>
      )}

      {thread.comments.map((comment) => (
        <div key={comment.id} className="group space-y-1.5 rounded bg-background-subtle px-2.5 py-2">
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
            {onStartEdit && comment.viewerCanUpdate && editingId !== comment.id && (
              <EditButton label={t('pr.edit.comment')} onClick={() => onStartEdit(comment.id)} />
            )}
          </div>
          {editingId === comment.id && onSaveEdit && onCancelEdit ? (
            <InlineMarkdownEditor
              value={comment.body}
              saving={submitting}
              ariaLabel={t('pr.edit.comment')}
              onSave={(next) => void onSaveEdit(comment.id, next)}
              onCancel={onCancelEdit}
              t={t}
            />
          ) : (
            <IssueMarkdownBody
              content={comment.body}
              currentHost={currentHost}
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
      ))}

      <div className="flex items-center gap-1.5 pt-1">
        <Input
          className="h-7 text-xs"
          value={replyDraft}
          onChange={(e) => onReplyDraftChange(e.target.value)}
          placeholder={t('pr.reviews.reply_placeholder')}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0"
          disabled={submitting || !replyDraft.trim()}
          onClick={() => void onReplyThread()}>
          {t('pr.reviews.reply')}
        </Button>
      </div>
    </div>
  )
}

export function GitHubPrConversation({
  detail,
  submitting,
  replyDrafts,
  onReplyDraftChange,
  onReplyThread,
  onResolveThread,
  onEditComment,
  onReact,
  currentHost,
  onOpenUrl,
  onOpenPr,
  t
}: {
  readonly detail: AccountPullRequestDetail
  readonly submitting: boolean
  readonly replyDrafts: Record<string, string>
  readonly onReplyDraftChange: (threadId: string, value: string) => void
  readonly onReplyThread: (threadId: string) => Promise<void>
  readonly onResolveThread: (thread: PullRequestReviewThread) => Promise<void>
  readonly onEditComment: (commentId: string, kind: 'issue' | 'review', body: string) => Promise<boolean>
  readonly onReact: (subjectId: string, content: PrReactionContent, add: boolean) => void
  readonly currentHost?: string
  readonly onOpenUrl: (url: string) => void
  readonly onOpenPr?: (ref: PrRefTarget) => void
  readonly t: TranslateFn
}) {
  const [showBots, setShowBots] = useState(true)
  const [showResolved, setShowResolved] = useState(false)
  const [order, setOrder] = useState<'oldest' | 'newest'>('oldest')
  const [editingId, setEditingId] = useState<string | null>(null)

  const resolvedHost = currentHost ?? detail.host
  const { items, hiddenCount } = useMemo(
    () => buildConversation(detail, { showBots, showResolved, order }),
    [detail, order, showBots, showResolved]
  )

  const saveEdit = async (commentId: string, kind: 'issue' | 'review', body: string) => {
    const ok = await onEditComment(commentId, kind, body)
    if (ok) setEditingId(null)
  }

  return (
    <div className="space-y-3" data-testid="github-pr-conversation">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t('pr.overview.comments_heading')} ({items.length})
        </h3>
        <div className="flex items-center gap-1.5">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="github-pr-conversation-filter"
                className="h-7 gap-1.5 px-2 text-xs">
                <ListFilter className="size-3" />
                <span>
                  {hiddenCount > 0 ? t('pr.conversation.hidden_count', { count: hiddenCount }) : t('inbox.filter.all')}
                </span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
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
            data-testid="github-pr-conversation-sort"
            className="h-7 gap-1 px-2 text-xs"
            onClick={() => setOrder((cur) => (cur === 'oldest' ? 'newest' : 'oldest'))}>
            <ArrowDownUp className="size-3" />
            <span>{order === 'oldest' ? t('pr.conversation.sort_oldest') : t('pr.conversation.sort_newest')}</span>
          </Button>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
          {hiddenCount > 0 ? t('pr.conversation.all_hidden') : t('pr.overview.no_comments')}
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            if (item.kind === 'thread') {
              return (
                <ThreadCard
                  key={item.id}
                  thread={item.thread}
                  editingId={editingId}
                  submitting={submitting}
                  replyDraft={replyDrafts[item.id] ?? ''}
                  onStartEdit={setEditingId}
                  onCancelEdit={() => setEditingId(null)}
                  onSaveEdit={(commentId, body) => saveEdit(commentId, 'review', body)}
                  onReact={onReact}
                  onReplyDraftChange={(value) => onReplyDraftChange(item.id, value)}
                  onReplyThread={() => onReplyThread(item.id)}
                  onResolveThread={() => onResolveThread(item.thread)}
                  currentHost={resolvedHost}
                  onOpenUrl={onOpenUrl}
                  onOpenPr={onOpenPr}
                  t={t}
                />
              )
            }

            if (item.kind === 'review') {
              const rev = item.review
              return (
                <div key={item.id} className="space-y-2 rounded-lg border border-border bg-card p-3.5 text-xs">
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
              )
            }

            const comment = item.comment
            return (
              <div key={item.id} className="group space-y-2 rounded-lg border border-border bg-card p-3.5 text-xs">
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
                  {comment.viewerCanUpdate && editingId !== comment.id && (
                    <EditButton label={t('pr.edit.comment')} onClick={() => setEditingId(comment.id)} />
                  )}
                </div>
                {editingId === comment.id ? (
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
                <GitHubPrReactionBar
                  reactions={comment.reactions}
                  disabled={submitting}
                  onToggle={(content, add) => onReact(comment.id, content, add)}
                  t={t}
                />
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

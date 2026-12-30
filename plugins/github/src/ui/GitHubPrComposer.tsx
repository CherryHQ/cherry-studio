import { ShieldCheck, Trash2, X } from 'lucide-react'
import { useMemo } from 'react'

import { Button, Popover, PopoverContent, PopoverTrigger, Textarea, Tooltip } from '@cherrystudio/ui'

import type { AccountPullRequestDetail } from '../server/rpcContract'
import { type PendingReviewComment, reviewDraftStore, useReviewDraft } from './prReviewDraftStore'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export function GitHubPrReviewPopover({
  prKey,
  headRefOid,
  open,
  onOpenChange,
  submitting,
  onSubmitReview,
  t
}: {
  readonly prKey: string
  readonly headRefOid: string
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly submitting: boolean
  readonly onSubmitReview: (
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES',
    body: string,
    comments: readonly PendingReviewComment[]
  ) => Promise<boolean>
  readonly t: TranslateFn
}) {
  const draft = useReviewDraft(prKey)
  const normalizedHead = headRefOid.trim().toLowerCase()
  const staleComments = useMemo(
    () => draft.comments.filter((c) => !normalizedHead || c.commitOid.toLowerCase() !== normalizedHead),
    [draft.comments, normalizedHead]
  )
  const hasStaleComments = staleComments.length > 0
  const needsBody = !draft.summary.trim() && draft.comments.length === 0

  const submitReview = async (event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES') => {
    if (hasStaleComments) return
    const ok = await onSubmitReview(event, draft.summary, draft.comments)
    if (ok) {
      reviewDraftStore.clearSubmitted(prKey, draft)
      onOpenChange(false)
    }
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="github-pr-review-trigger"
          className="h-7 gap-1.5 text-xs">
          <ShieldCheck className="size-3.5" />
          <span>{t('pr.review.button')}</span>
          {draft.comments.length > 0 && (
            <span
              data-testid="github-pr-review-badge"
              className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-info px-1 text-[10px] font-semibold tabular-nums text-white">
              {draft.comments.length}
            </span>
          )}
        </Button>
      </PopoverTrigger>

      <PopoverContent
        align="end"
        side="bottom"
        sideOffset={6}
        className="w-[420px] max-w-[calc(100vw-2rem)] space-y-3 p-3.5 shadow-lg">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            {draft.comments.length > 0
              ? t('pr.composer.mode_review_count', { count: draft.comments.length })
              : t('pr.review.button')}
          </span>
          <div className="flex items-center gap-1">
            {draft.comments.length > 0 && (
              <Tooltip content={t('pr.composer.discard_all')}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={submitting}
                  aria-label={t('pr.composer.discard_all')}
                  onClick={() => reviewDraftStore.clear(prKey)}
                  className="size-6 text-muted-foreground">
                  <Trash2 className="size-3.5" />
                </Button>
              </Tooltip>
            )}
            <Tooltip content={t('common.cancel')} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => onOpenChange(false)}
                aria-label={t('common.cancel')}
                className="size-6 text-muted-foreground">
                <X className="size-3.5" />
              </Button>
            </Tooltip>
          </div>
        </div>

        {hasStaleComments && (
          <div
            data-testid="github-pr-stale-drafts-warning"
            className="rounded-md border border-warning-border bg-warning-subtle px-2.5 py-2 text-[11px] text-warning-subtle-foreground">
            {t('pr.composer.stale_drafts_warning', { count: staleComments.length })}
          </div>
        )}

        {draft.comments.length > 0 && (
          <div className="max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
            {draft.comments.map((c) => {
              const isStale = !normalizedHead || c.commitOid.toLowerCase() !== normalizedHead
              return (
                <div
                  key={c.id}
                  className={`flex items-start justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs ${
                    isStale ? 'border-warning-border bg-warning-subtle/60' : 'border-border-subtle bg-background-subtle'
                  }`}>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-[11px] text-muted-foreground">
                      {c.path}:{c.line}
                      {isStale && <span className="ml-1.5 text-warning">({c.commitOid.slice(0, 7)})</span>}
                    </div>
                    <div className="line-clamp-2 text-foreground">{c.body}</div>
                  </div>
                  <Tooltip content={t('pr.composer.remove_draft')}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={submitting}
                      onClick={() => reviewDraftStore.removeComment(prKey, c.id)}
                      aria-label={t('pr.composer.remove_draft')}
                      className="size-5 text-muted-foreground hover:text-destructive">
                      <X className="size-3" />
                    </Button>
                  </Tooltip>
                </div>
              )
            })}
          </div>
        )}

        <Textarea.Input
          rows={4}
          value={draft.summary}
          onChange={(e) => reviewDraftStore.setSummary(prKey, e.target.value)}
          placeholder={t('pr.review.placeholder')}
        />

        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={submitting || needsBody || hasStaleComments}
            className="h-7 text-xs"
            onClick={() => void submitReview('COMMENT')}>
            {t('pr.review.comment')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={submitting || needsBody || hasStaleComments}
            className="h-7 text-xs"
            onClick={() => void submitReview('REQUEST_CHANGES')}>
            {t('pr.review.request_changes')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={submitting || hasStaleComments}
            className="h-7 text-xs"
            onClick={() => void submitReview('APPROVE')}>
            {t('pr.review.approve')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function GitHubPrCommentBox({
  detail,
  value,
  onChange,
  submitting,
  onAddComment,
  onSetStateWithComment,
  t
}: {
  readonly detail: Pick<AccountPullRequestDetail, 'state'>
  readonly value: string
  readonly onChange: (value: string) => void
  readonly submitting: boolean
  readonly onAddComment: (body: string) => Promise<boolean>
  readonly onSetStateWithComment: (state: 'OPEN' | 'CLOSED', comment?: string) => Promise<boolean>
  readonly t: TranslateFn
}) {
  const postComment = async () => {
    const trimmed = value.trim()
    if (!trimmed) return
    await onAddComment(trimmed)
  }

  const postStateComment = async (state: 'OPEN' | 'CLOSED') => {
    await onSetStateWithComment(state, value.trim() || undefined)
  }

  return (
    <div
      data-testid="github-pr-comment-box"
      className="space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-2xs">
      <Textarea.Input
        rows={3}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={t('pr.overview.add_comment_placeholder')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && value.trim() && !submitting) {
            e.preventDefault()
            void postComment()
          }
        }}
      />
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {detail.state === 'OPEN' && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={submitting}
            className="h-7 text-xs"
            onClick={() => void postStateComment('CLOSED')}>
            {value.trim() ? t('pr.composer.comment_and_close') : t('pr.actions.close')}
          </Button>
        )}
        {detail.state === 'CLOSED' && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={submitting}
            className="h-7 text-xs"
            onClick={() => void postStateComment('OPEN')}>
            {value.trim() ? t('pr.composer.comment_and_reopen') : t('pr.actions.reopen')}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          disabled={submitting || !value.trim()}
          className="h-7 text-xs"
          onClick={() => void postComment()}>
          {t('pr.overview.post_comment')}
        </Button>
      </div>
    </div>
  )
}

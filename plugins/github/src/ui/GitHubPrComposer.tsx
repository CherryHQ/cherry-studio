import { ShieldCheck, Trash2, X } from 'lucide-react'
import { useState } from 'react'

import { Button, Popover, PopoverContent, PopoverTrigger, Textarea, Tooltip } from '@cherrystudio/ui'

import type { AccountPullRequestDetail } from '../server/rpcContract'
import { type PendingReviewComment, reviewDraftStore, useReviewDraft } from './prReviewDraftStore'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export function GitHubPrReviewPopover({
  prKey,
  open,
  onOpenChange,
  submitting,
  onSubmitReview,
  t
}: {
  readonly prKey: string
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
  const needsBody = !draft.summary.trim() && draft.comments.length === 0

  const submitReview = async (event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES') => {
    const ok = await onSubmitReview(event, draft.summary, draft.comments)
    if (ok) {
      reviewDraftStore.clear(prKey)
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

        {draft.comments.length > 0 && (
          <div className="max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
            {draft.comments.map((c) => (
              <div
                key={c.id}
                className="flex items-start justify-between gap-2 rounded-md border border-border-subtle bg-background-subtle px-2.5 py-1.5 text-xs">
                <div className="min-w-0 flex-1">
                  <div className="truncate font-mono text-[11px] text-muted-foreground">
                    {c.path}:{c.line}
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
            ))}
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
            disabled={submitting || needsBody}
            className="h-7 text-xs"
            onClick={() => void submitReview('COMMENT')}>
            {t('pr.review.comment')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={submitting || needsBody}
            className="h-7 text-xs"
            onClick={() => void submitReview('REQUEST_CHANGES')}>
            {t('pr.review.request_changes')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={submitting}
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
  submitting,
  onAddComment,
  onSetStateWithComment,
  t
}: {
  readonly detail: Pick<AccountPullRequestDetail, 'state'>
  readonly submitting: boolean
  readonly onAddComment: (body: string) => Promise<boolean>
  readonly onSetStateWithComment: (state: 'OPEN' | 'CLOSED', comment?: string) => Promise<boolean>
  readonly t: TranslateFn
}) {
  const [commentBody, setCommentBody] = useState('')

  const postComment = async () => {
    const trimmed = commentBody.trim()
    if (!trimmed) return
    if (await onAddComment(trimmed)) {
      setCommentBody('')
    }
  }

  const postStateComment = async (state: 'OPEN' | 'CLOSED') => {
    const ok = await onSetStateWithComment(state, commentBody.trim() || undefined)
    if (ok) {
      setCommentBody('')
    }
  }

  return (
    <div
      data-testid="github-pr-comment-box"
      className="space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-2xs">
      <Textarea.Input
        rows={3}
        value={commentBody}
        onChange={(e) => setCommentBody(e.target.value)}
        placeholder={t('pr.overview.add_comment_placeholder')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && commentBody.trim() && !submitting) {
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
            {commentBody.trim() ? t('pr.composer.comment_and_close') : t('pr.actions.close')}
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
            {commentBody.trim() ? t('pr.composer.comment_and_reopen') : t('pr.actions.reopen')}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          disabled={submitting || !commentBody.trim()}
          className="h-7 text-xs"
          onClick={() => void postComment()}>
          {t('pr.overview.post_comment')}
        </Button>
      </div>
    </div>
  )
}

import { MessageSquare, Trash2, X } from 'lucide-react'
import { useState } from 'react'

import { Button, Popover, PopoverContent, PopoverTrigger, Textarea } from '@cherrystudio/ui'

import type { AccountPullRequestDetail } from '../server/rpcContract'
import { type PendingReviewComment, reviewDraftStore, useReviewDraft } from './prReviewDraftStore'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export function GitHubPrComposer({
  prKey,
  detail,
  open,
  onOpenChange,
  submitting,
  onAddComment,
  onSetStateWithComment,
  onSubmitReview,
  t
}: {
  readonly prKey: string
  readonly detail: AccountPullRequestDetail
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly submitting: boolean
  readonly onAddComment: (body: string) => Promise<boolean>
  readonly onSetStateWithComment: (state: 'OPEN' | 'CLOSED', comment?: string) => Promise<boolean>
  readonly onSubmitReview: (
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES',
    body: string,
    comments: readonly PendingReviewComment[]
  ) => Promise<boolean>
  readonly t: TranslateFn
}) {
  const draft = useReviewDraft(prKey)
  const [mode, setMode] = useState<'comment' | 'review'>(() =>
    draft.comments.length > 0 || draft.summary.trim().length > 0 ? 'review' : 'comment'
  )
  const [commentBody, setCommentBody] = useState('')

  const handleOpenChange = (next: boolean) => {
    if (next && (draft.comments.length > 0 || draft.summary.trim().length > 0)) {
      setMode('review')
    }
    onOpenChange(next)
  }

  const postComment = async () => {
    const trimmed = commentBody.trim()
    if (!trimmed) return
    if (await onAddComment(trimmed)) {
      setCommentBody('')
      onOpenChange(false)
    }
  }

  const postStateComment = async (state: 'OPEN' | 'CLOSED') => {
    const ok = await onSetStateWithComment(state, commentBody.trim() || undefined)
    if (ok) {
      setCommentBody('')
      onOpenChange(false)
    }
  }

  const submitReview = async (event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES') => {
    const ok = await onSubmitReview(event, draft.summary, draft.comments)
    if (ok) {
      reviewDraftStore.clear(prKey)
      onOpenChange(false)
    }
  }

  const needsBody = !draft.summary.trim() && draft.comments.length === 0

  return (
    <div className="pointer-events-none absolute right-5 bottom-5 z-20 flex justify-end">
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon"
            data-testid="github-pr-composer-trigger"
            aria-label={t('pr.review.button')}
            className="pointer-events-auto relative size-9 rounded-full border-border bg-card shadow-md hover:bg-accent">
            <MessageSquare className="size-4" />
            {draft.comments.length > 0 && (
              <span
                data-testid="github-pr-composer-badge"
                className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-info px-1 text-[10px] font-semibold tabular-nums text-white">
                {draft.comments.length}
              </span>
            )}
          </Button>
        </PopoverTrigger>

        <PopoverContent
          align="end"
          side="top"
          sideOffset={8}
          className="pointer-events-auto w-[420px] max-w-[calc(100vw-2rem)] space-y-3 p-3.5 shadow-lg">
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex rounded-md border border-border-subtle bg-muted/50 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setMode('comment')}
                className={`rounded-sm px-2.5 py-1 transition-colors ${
                  mode === 'comment'
                    ? 'bg-background font-medium text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}>
                {t('pr.composer.mode_comment')}
              </button>
              <button
                type="button"
                onClick={() => setMode('review')}
                className={`rounded-sm px-2.5 py-1 transition-colors ${
                  mode === 'review'
                    ? 'bg-background font-medium text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                }`}>
                {draft.comments.length > 0
                  ? t('pr.composer.mode_review_count', { count: draft.comments.length })
                  : t('pr.composer.mode_review')}
              </button>
            </div>

            <div className="flex items-center gap-1">
              {mode === 'review' && draft.comments.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={submitting}
                  title={t('pr.composer.discard_all')}
                  aria-label={t('pr.composer.discard_all')}
                  onClick={() => reviewDraftStore.clear(prKey)}
                  className="size-6">
                  <Trash2 className="size-3.5 text-muted-foreground" />
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => onOpenChange(false)}
                aria-label={t('common.cancel')}
                className="size-6">
                <X className="size-3.5 text-muted-foreground" />
              </Button>
            </div>
          </div>

          {mode === 'comment' ? (
            <div className="space-y-2.5">
              <Textarea.Input
                rows={4}
                value={commentBody}
                onChange={(e) => setCommentBody(e.target.value)}
                placeholder={t('pr.overview.add_comment_placeholder')}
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
          ) : (
            <div className="space-y-2.5">
              {draft.comments.length > 0 && (
                <div className="max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
                  {draft.comments.map((c) => (
                    <div
                      key={c.id}
                      className="flex items-start justify-between gap-2 rounded-md border border-border-subtle bg-muted/40 px-2.5 py-1.5 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11px] text-muted-foreground">
                          {c.path}:{c.line}
                        </div>
                        <div className="line-clamp-2 text-foreground">{c.body}</div>
                      </div>
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={() => reviewDraftStore.removeComment(prKey, c.id)}
                        aria-label={t('pr.composer.remove_draft')}
                        className="shrink-0 p-0.5 text-muted-foreground hover:text-destructive">
                        <X className="size-3" />
                      </button>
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
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  )
}

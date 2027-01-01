import { AlertTriangle, CheckCircle2, GitMerge, GitPullRequest, GitPullRequestClosed, Tag, Users } from 'lucide-react'

import { Skeleton } from '@cherrystudio/ui'

import { hasMergeConflicts } from '../review'
import type { AccountPullRequestDetail, PrDetailSeed, PullRequestCheck } from '../server/rpcContract'
import { GitHubPrChecksHoverRow, type LoadCheckLogFn } from './GitHubPrChecksPopover'
import { ReviewStateBadge } from './GitHubPrConversation'
import { GitHubPrUpdateBranch } from './GitHubPrHeaderControls'
import { GitHubPrLabelPicker, GitHubPrReviewerPicker } from './GitHubPrMetaPickers'
import { GitHubLabelBadge, MERGED_TEXT_CLASS, SmallAvatar } from './githubVisuals'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export function GitHubPrStatusCard({
  owner,
  repo,
  detail,
  seed,
  mergeBlockReason,
  checksLoaded,
  checksLoading,
  checksError,
  submitting,
  onEnsureChecksLoaded,
  onRefreshChecks,
  onLoadCheckLog,
  onAutofixCheck,
  onSetReviewer,
  onSetLabel,
  onUpdateBranch,
  onOpenUrl,
  onCopyText,
  t
}: {
  readonly owner: string
  readonly repo: string
  readonly detail: AccountPullRequestDetail | null
  readonly seed?: PrDetailSeed | null
  readonly mergeBlockReason: string | null
  readonly checksLoaded: boolean
  readonly checksLoading: boolean
  readonly checksError?: string | null
  readonly submitting: boolean
  readonly onEnsureChecksLoaded?: () => void
  readonly onRefreshChecks?: () => void
  readonly onLoadCheckLog?: LoadCheckLogFn
  readonly onAutofixCheck?: (check: PullRequestCheck) => void
  readonly onSetReviewer?: (login: string, requested: boolean) => void
  readonly onSetLabel?: (label: string, added: boolean) => void
  readonly onUpdateBranch?: (method: 'MERGE' | 'REBASE') => void
  readonly onOpenUrl: (url: string) => void
  readonly onCopyText?: (text: string) => void
  readonly t: TranslateFn
}) {
  const effectiveState = detail?.state ?? seed?.state
  const effectiveDraft = detail?.isDraft ?? seed?.isDraft ?? false
  const effectiveConflicts = detail ? hasMergeConflicts(detail) : seed ? hasMergeConflicts(seed) : false
  const labels = detail?.labels ?? seed?.labels ?? []
  const checksSummary = detail?.checksSummary ?? seed?.checksSummary

  const renderStatusRow = () => {
    if (!detail && !seed) {
      return (
        <div className="flex items-center gap-2 px-3 py-2">
          <Skeleton className="size-3.5 rounded-full" />
          <Skeleton className="h-3.5 w-44 rounded" />
        </div>
      )
    }

    let icon = <GitPullRequest className="size-3.5 shrink-0 text-success" />
    let text = t('inbox.state_filter.OPEN')
    let toneCls = 'text-foreground'

    if (effectiveState === 'MERGED') {
      icon = <GitMerge className={`size-3.5 shrink-0 ${MERGED_TEXT_CLASS}`} />
      text = t('pr.state.merged')
    } else if (effectiveState === 'CLOSED') {
      icon = <GitPullRequestClosed className="size-3.5 shrink-0 text-error" />
      text = t('pr.state.closed')
    } else if (effectiveDraft) {
      icon = <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" />
      text = t('pr.merge.blocked_draft')
      toneCls = 'text-muted-foreground'
    } else if (effectiveConflicts) {
      icon = <AlertTriangle className="size-3.5 shrink-0 text-error" />
      text = t('pr.merge.blocked_conflicts')
      toneCls = 'text-error'
    } else if (detail?.autoMerge) {
      icon = <GitMerge className="size-3.5 shrink-0 text-info" />
      text = t('pr.primary.auto_merge_armed')
    } else if (mergeBlockReason) {
      icon = <AlertTriangle className="size-3.5 shrink-0 text-warning" />
      text = mergeBlockReason
      toneCls = 'text-warning'
    } else if (detail?.mergeStateStatus === 'BEHIND') {
      icon = <AlertTriangle className="size-3.5 shrink-0 text-warning" />
      text = t('pr.branch.behind', { base: detail.baseRefName })
    } else if (detail?.mergeStateStatus === 'CLEAN') {
      icon = <CheckCircle2 className="size-3.5 shrink-0 text-success" />
      text = t('inbox.badge.ready_to_merge')
    }

    return (
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          {icon}
          <span className={`min-w-0 truncate font-medium ${toneCls}`}>{text}</span>
        </div>
        {detail?.state === 'OPEN' &&
          detail.mergeStateStatus === 'BEHIND' &&
          detail.viewerCanUpdateBranch &&
          onUpdateBranch && (
            <GitHubPrUpdateBranch
              baseRefName={detail.baseRefName}
              submitting={submitting}
              onUpdate={onUpdateBranch}
              t={t}
            />
          )}
      </div>
    )
  }

  return (
    <section
      data-testid="github-pr-status-card"
      className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border-subtle bg-card">
      {renderStatusRow()}

      <GitHubPrChecksHoverRow
        checks={detail?.checks ?? []}
        checksSummary={checksSummary}
        checksLoaded={checksLoaded}
        checksLoading={checksLoading}
        checksError={checksError}
        prUrl={detail?.url ?? seed?.url}
        onEnsureChecksLoaded={onEnsureChecksLoaded}
        onRefreshChecks={onRefreshChecks}
        onLoadCheckLog={onLoadCheckLog}
        onAutofixCheck={onAutofixCheck}
        onOpenUrl={onOpenUrl}
        onCopyText={onCopyText}
        t={t}
      />

      {/* Reviewers row */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2 text-xs">
        <span className="inline-flex w-20 shrink-0 items-center gap-1.5 text-muted-foreground">
          <Users className="size-3.5 shrink-0" />
          <span className="truncate">{t('pr.overview.reviews_heading')}</span>
        </span>
        {!detail ? (
          <Skeleton className="h-4 w-28 rounded" />
        ) : (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {detail.reviewers.length === 0 ? (
              <span className="text-muted-foreground">{t('inbox.none')}</span>
            ) : (
              detail.reviewers.map((rev) => (
                <span
                  key={rev.login}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border-subtle bg-background px-2 py-0.5 text-xs">
                  <SmallAvatar login={rev.login} avatarUrl={rev.avatarUrl} size={14} />
                  <span>{rev.login}</span>
                  {rev.state && <ReviewStateBadge state={rev.state} t={t} />}
                </span>
              ))
            )}
            {detail.viewerCanWrite && onSetReviewer && (
              <GitHubPrReviewerPicker
                owner={owner}
                repo={repo}
                selected={detail.requestedReviewers.map((r) => r.login)}
                disabled={submitting}
                onToggle={onSetReviewer}
                t={t}
              />
            )}
          </div>
        )}
      </div>

      {/* Labels row */}
      {(labels.length > 0 || (detail?.viewerCanWrite && onSetLabel)) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2 text-xs">
          <span className="inline-flex w-20 shrink-0 items-center gap-1.5 text-muted-foreground">
            <Tag className="size-3.5 shrink-0" />
            <span className="truncate">{t('inbox.labels')}</span>
          </span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {labels.length === 0 ? (
              <span className="text-muted-foreground">{t('inbox.none')}</span>
            ) : (
              labels.map((label) => (
                <GitHubLabelBadge key={label.name} name={label.name} color={label.color} size="sm" />
              ))
            )}
            {detail?.viewerCanWrite && onSetLabel && (
              <GitHubPrLabelPicker
                owner={owner}
                repo={repo}
                selected={labels.map((l) => l.name)}
                disabled={submitting}
                onToggle={onSetLabel}
                t={t}
              />
            )}
          </div>
        </div>
      )}
    </section>
  )
}

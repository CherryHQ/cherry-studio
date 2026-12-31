import {
  ArrowLeft,
  CircleDot,
  CircleSlash,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed
} from 'lucide-react'

import { Badge, ScrollArea, Skeleton } from '@cherrystudio/ui'

import type { AccountIssueItem, AccountPullRequestItem } from '../server/rpcContract'
import { formatRelativeTime, GitHubLabelBadge, MERGED_BADGE_CLASS, SmallAvatar } from './githubVisuals'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

function GhostBar({ className }: { readonly className?: string }) {
  return <span aria-hidden className={`block h-3 rounded bg-muted ${className ?? ''}`} />
}

export function GitHubListGhost({ t }: { readonly t: TranslateFn }) {
  return (
    <div role="status" aria-label={t('common.loading')} className="space-y-1">
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} aria-hidden className="flex items-start gap-2 px-3 py-2.5">
          <Skeleton className="size-3.5 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2.5">
            <Skeleton className={index % 2 ? 'h-3 w-2/3' : 'h-3 w-5/6'} />
            <Skeleton className="h-2.5 w-2/5" />
          </div>
          <Skeleton className="mt-auto h-2.5 w-10" />
        </div>
      ))}
    </div>
  )
}

/**
 * Renders known list-row metadata immediately when opening an uncached PR so users never wait on
 * a blank full-page spinner while full detail, comments, and review threads load.
 */
export function PrDetailGhost({ seed, t }: { readonly seed: AccountPullRequestItem | null; readonly t: TranslateFn }) {
  if (!seed) {
    return (
      <div role="status" aria-label={t('common.loading')} className="flex flex-1 animate-pulse flex-col gap-4 p-5">
        <GhostBar className="h-4 w-44" />
        <GhostBar className="h-6 w-3/4" />
        <GhostBar className="h-4 w-56" />
        <div className="mt-2 space-y-2.5 rounded-lg border border-border-subtle p-4">
          <GhostBar className="w-24" />
          <GhostBar className="w-full" />
          <GhostBar className="w-5/6" />
          <GhostBar className="w-2/3" />
        </div>
      </div>
    )
  }

  return (
    <div role="status" aria-label={t('common.loading')} className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-border-subtle px-5 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <div className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>
              {seed.nameWithOwner} #{seed.number}
            </span>
            <ExternalLink className="size-3 opacity-60" />
          </div>
          <div className="flex items-center gap-1.5">
            {seed.state === 'MERGED' ? (
              <Badge variant="outline" className={`gap-1 text-[11px] ${MERGED_BADGE_CLASS}`}>
                <GitMerge className="size-3" />
                <span>{t('inbox.state_filter.MERGED')}</span>
              </Badge>
            ) : seed.state === 'CLOSED' ? (
              <Badge
                variant="outline"
                className="gap-1 border-error-border bg-error-subtle text-[11px] text-error-subtle-foreground">
                <GitPullRequestClosed className="size-3" />
                <span>{t('inbox.state_filter.CLOSED')}</span>
              </Badge>
            ) : (
              <Badge
                variant="outline"
                className="gap-1 border-success-border bg-success-subtle text-[11px] text-success-subtle-foreground">
                <GitPullRequest className="size-3" />
                <span>{seed.isDraft ? t('pr.state.draft') : t('inbox.state_filter.OPEN')}</span>
              </Badge>
            )}
          </div>
        </div>

        <h2 className="mt-2 text-base font-semibold leading-snug text-foreground">{seed.title}</h2>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <div className="flex items-center gap-2">
            <SmallAvatar login={seed.author} avatarUrl={seed.authorAvatarUrl} size={18} />
            <span className="font-medium text-foreground">{seed.author}</span>
            <span>{t('inbox.updated_at', { time: formatRelativeTime(seed.updatedAt, t) })}</span>
          </div>
          <span className="rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
            gh pr checkout {seed.number}
          </span>
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <Badge variant="outline" className="font-mono text-[11px]">
              {seed.baseRefName}
            </Badge>
            <ArrowLeft className="size-3" />
            <Badge variant="outline" className="font-mono text-[11px]">
              {seed.headRefName}
            </Badge>
          </div>
          <div className="flex items-center gap-2 text-xs tabular-nums">
            <span className="text-muted-foreground">{t('pr.changed_files', { count: seed.changedFiles })}</span>
            <span className="font-mono text-success">+{seed.additions}</span>
            <span className="font-mono text-error">−{seed.deletions}</span>
          </div>
        </div>

        {seed.labels.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {seed.labels.map((label) => (
              <GitHubLabelBadge key={label.name} name={label.name} color={label.color} size="sm" />
            ))}
          </div>
        )}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="animate-pulse space-y-4 px-5 py-4">
          <div className="space-y-2.5 rounded-lg border border-border-subtle p-4">
            <GhostBar className="w-20" />
            <GhostBar className="w-full" />
            <GhostBar className="w-5/6" />
            <GhostBar className="w-2/3" />
          </div>
          <GhostBar className="w-24" />
          <div className="flex items-start gap-2.5">
            <GhostBar className="size-6 shrink-0 rounded-full" />
            <div className="flex-1 space-y-2 rounded-lg border border-border-subtle p-3">
              <GhostBar className="w-28" />
              <GhostBar className="w-3/4" />
            </div>
          </div>
        </div>
      </ScrollArea>
    </div>
  )
}

/**
 * Renders known list-row metadata immediately when opening an uncached issue before body and
 * comments arrive from the GitHub API.
 */
export function IssueDetailGhost({ seed, t }: { readonly seed: AccountIssueItem | null; readonly t: TranslateFn }) {
  if (!seed) {
    return (
      <div role="status" aria-label={t('common.loading')} className="flex flex-1 animate-pulse flex-col gap-4 p-5">
        <GhostBar className="h-4 w-44" />
        <GhostBar className="h-6 w-3/4" />
        <GhostBar className="h-4 w-48" />
        <div className="mt-2 space-y-2.5 rounded-lg border border-border-subtle p-4">
          <GhostBar className="w-20" />
          <GhostBar className="w-full" />
          <GhostBar className="w-5/6" />
        </div>
      </div>
    )
  }

  return (
    <div role="status" aria-label={t('common.loading')} className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-2.5 border-b border-border-subtle px-5 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <div className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <span>
              {seed.nameWithOwner} #{seed.number}
            </span>
            <ExternalLink className="size-3 opacity-60" />
          </div>
          <Badge variant="outline" className="gap-1.5 text-xs">
            {seed.state === 'OPEN' ? (
              <CircleDot className="size-3.5 text-success" />
            ) : (
              <CircleSlash className="size-3.5 text-muted-foreground" />
            )}
            <span>{seed.state === 'OPEN' ? t('issues.state.open') : t('issues.state.closed')}</span>
          </Badge>
        </div>

        <h2 className="text-base font-semibold leading-snug text-foreground">{seed.title}</h2>

        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <SmallAvatar login={seed.author} avatarUrl={seed.authorAvatarUrl} size={18} />
          <span className="font-medium text-foreground">{seed.author}</span>
          <span>{t('issues.opened_at', { time: formatRelativeTime(seed.createdAt, t) })}</span>
        </div>

        {seed.labels.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">{t('inbox.labels')}</span>
            {seed.labels.map((label) => (
              <GitHubLabelBadge key={label.name} name={label.name} color={label.color} size="sm" />
            ))}
          </div>
        )}

        {seed.assignees.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">{t('issues.assignees')}</span>
            {seed.assignees.map((assignee) => (
              <span
                key={assignee.login}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2 py-0.5 text-[11px] text-foreground">
                <SmallAvatar login={assignee.login} avatarUrl={assignee.avatarUrl} size={14} />
                <span>{assignee.login}</span>
              </span>
            ))}
          </div>
        )}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="animate-pulse space-y-4 px-5 py-4">
          <div className="space-y-2.5 rounded-lg border border-border-subtle p-4">
            <GhostBar className="w-20" />
            <GhostBar className="w-full" />
            <GhostBar className="w-5/6" />
            <GhostBar className="w-2/3" />
          </div>
          <GhostBar className="w-24" />
          <div className="flex items-start gap-2.5">
            <GhostBar className="size-6 shrink-0 rounded-full" />
            <div className="flex-1 space-y-2 rounded-lg border border-border-subtle p-3">
              <GhostBar className="w-28" />
              <GhostBar className="w-3/4" />
            </div>
          </div>
        </div>
      </ScrollArea>
    </div>
  )
}

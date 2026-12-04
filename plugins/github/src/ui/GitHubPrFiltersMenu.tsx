import {
  CheckCircle2,
  CircleDashed,
  CircleSlash,
  Clock,
  EyeOff,
  Filter,
  FolderGit2,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Layers,
  RotateCcw,
  Tag,
  User,
  Users,
  XCircle
} from 'lucide-react'
import { useMemo, useState } from 'react'

import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Input
} from '@cherrystudio/ui'

import type { AccountPrFilter, AccountPrStateFilter } from '../server/rpcContract'
import { SmallAvatar } from './githubVisuals'
import {
  countActivePrFilters,
  DEFAULT_PR_CLIENT_FILTERS,
  type PrChecksFilter,
  type PrClientFilters,
  type PrDraftFilter,
  type PrFilterFacets,
  type PrReviewFilter
} from './prFilterLogic'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export interface GitHubPrFiltersMenuProps {
  readonly stateFilter: AccountPrStateFilter
  readonly onStateFilterChange: (next: AccountPrStateFilter) => void
  readonly involvementFilter: AccountPrFilter
  readonly onInvolvementFilterChange: (next: AccountPrFilter) => void
  readonly clientFilters: PrClientFilters
  readonly onClientFiltersChange: (next: PrClientFilters) => void
  readonly facets: PrFilterFacets
  readonly t: TranslateFn
}

export function GitHubPrFiltersMenu({
  stateFilter,
  onStateFilterChange,
  involvementFilter,
  onInvolvementFilterChange,
  clientFilters,
  onClientFiltersChange,
  facets,
  t
}: GitHubPrFiltersMenuProps) {
  const [authorQuery, setAuthorQuery] = useState('')
  const [labelQuery, setLabelQuery] = useState('')

  const activeCount = countActivePrFilters(stateFilter, involvementFilter, clientFilters)

  const stateLabels: Record<AccountPrStateFilter, string> = {
    OPEN: t('inbox.state_filter.OPEN'),
    MERGED: t('inbox.state_filter.MERGED'),
    CLOSED: t('inbox.state_filter.CLOSED'),
    ALL: t('inbox.state_filter.ALL')
  }

  const involvementLabels: Record<AccountPrFilter, string> = {
    all: t('inbox.filter.menu.draft_all'),
    review_requested: t('inbox.category.review_requested'),
    authored: t('inbox.category.authored'),
    assigned: t('inbox.category.assigned'),
    mentioned: t('inbox.category.mentioned')
  }

  const draftLabels: Record<PrDraftFilter, string> = {
    all: t('inbox.filter.menu.draft_all'),
    only: t('inbox.filter.menu.draft_only'),
    hide: t('inbox.filter.menu.draft_hide')
  }

  const reviewLabels: Record<PrReviewFilter, string> = {
    all: t('inbox.filter.menu.review_all'),
    APPROVED: t('details.pr.review_approved'),
    CHANGES_REQUESTED: t('details.pr.review_changes'),
    REVIEW_REQUIRED: t('details.pr.review_required'),
    NONE: t('inbox.filter.menu.review_none')
  }

  const checksLabels: Record<PrChecksFilter, string> = {
    all: t('inbox.filter.menu.checks_all'),
    SUCCESS: t('inbox.filter.menu.checks_passing'),
    FAILURE: t('inbox.filter.menu.checks_failing'),
    PENDING: t('inbox.filter.menu.checks_pending')
  }

  const visibleAuthors = useMemo(() => {
    const q = authorQuery.trim().toLowerCase()
    const list = q ? facets.authors.filter((a) => a.login.toLowerCase().includes(q)) : facets.authors
    return list.slice(0, 30)
  }, [authorQuery, facets.authors])

  const visibleLabels = useMemo(() => {
    const q = labelQuery.trim().toLowerCase()
    const list = q ? facets.labels.filter((l) => l.name.toLowerCase().includes(q)) : facets.labels
    return list.slice(0, 40)
  }, [facets.labels, labelQuery])

  const selectedLabelSet = useMemo(
    () => new Set(clientFilters.labels.map((name) => name.toLowerCase())),
    [clientFilters.labels]
  )

  const handleReset = () => {
    onStateFilterChange('OPEN')
    onInvolvementFilterChange('all')
    onClientFiltersChange(DEFAULT_PR_CLIENT_FILTERS)
  }

  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) {
          setAuthorQuery('')
          setLabelQuery('')
        }
      }}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs">
          <Filter className="size-3" />
          <span>{t('inbox.filter.all')}</span>
          {activeCount > 0 && (
            <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary/15 px-1 text-[10px] font-medium tabular-nums text-primary">
              {activeCount}
            </span>
          )}
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-xs">
            <GitPullRequest className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{t('inbox.filter.menu.state')}</span>
            <span className="max-w-20 truncate text-[11px] text-muted-foreground">{stateLabels[stateFilter]}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-44">
            <DropdownMenuRadioGroup
              value={stateFilter}
              onValueChange={(next) => onStateFilterChange(next as AccountPrStateFilter)}>
              <DropdownMenuRadioItem value="OPEN" className="gap-2 text-xs">
                <GitPullRequest className="size-3.5 text-success" />
                <span>{stateLabels.OPEN}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="MERGED" className="gap-2 text-xs">
                <GitMerge className="size-3.5 text-purple-600 dark:text-purple-400" />
                <span>{stateLabels.MERGED}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="CLOSED" className="gap-2 text-xs">
                <GitPullRequestClosed className="size-3.5 text-error" />
                <span>{stateLabels.CLOSED}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="ALL" className="gap-2 text-xs">
                <Layers className="size-3.5 text-muted-foreground" />
                <span>{stateLabels.ALL}</span>
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-xs">
            <Users className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{t('inbox.filter.menu.involvement')}</span>
            <span className="max-w-20 truncate text-[11px] text-muted-foreground">
              {involvementLabels[involvementFilter]}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-48">
            <DropdownMenuRadioGroup
              value={involvementFilter}
              onValueChange={(next) => onInvolvementFilterChange(next as AccountPrFilter)}>
              <DropdownMenuRadioItem value="all" className="text-xs">
                {involvementLabels.all}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="review_requested" className="text-xs">
                {involvementLabels.review_requested}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="authored" className="text-xs">
                {involvementLabels.authored}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="assigned" className="text-xs">
                {involvementLabels.assigned}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="mentioned" className="text-xs">
                {involvementLabels.mentioned}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSeparator />

        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-xs">
            <User className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{t('inbox.filter.menu.author')}</span>
            <span className="max-w-20 truncate text-[11px] text-muted-foreground">
              {clientFilters.author ?? t('inbox.filter.menu.author_any')}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-60 max-h-72 overflow-y-auto p-1">
            <div className="p-1">
              <Input
                value={authorQuery}
                onChange={(e) => setAuthorQuery(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                placeholder={t('inbox.filter.menu.author_search')}
                className="h-7 text-xs"
              />
            </div>
            <DropdownMenuRadioGroup
              value={clientFilters.author ?? ''}
              onValueChange={(next) =>
                onClientFiltersChange({
                  ...clientFilters,
                  author: next || undefined
                })
              }>
              <DropdownMenuRadioItem value="" className="gap-2 text-xs">
                <Layers className="size-3.5 text-muted-foreground" />
                <span>{t('inbox.filter.menu.author_any')}</span>
              </DropdownMenuRadioItem>
              {visibleAuthors.map((author) => (
                <DropdownMenuRadioItem key={author.login} value={author.login} className="gap-2 text-xs">
                  <SmallAvatar login={author.login} avatarUrl={author.avatarUrl} size={14} />
                  <span className="min-w-0 flex-1 truncate">{author.login}</span>
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{author.count}</span>
                </DropdownMenuRadioItem>
              ))}
              {visibleAuthors.length === 0 && (
                <div className="px-2 py-2 text-center text-xs text-muted-foreground">
                  {t('inbox.filter.menu.author_empty')}
                </div>
              )}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-xs">
            <Tag className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{t('inbox.filter.menu.labels')}</span>
            <span className="max-w-20 truncate text-[11px] text-muted-foreground">
              {clientFilters.labels.length === 0
                ? t('inbox.filter.menu.labels_any')
                : t('inbox.filter.menu.labels_selected', { count: clientFilters.labels.length })}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-60 max-h-72 overflow-y-auto p-1">
            <div className="p-1">
              <Input
                value={labelQuery}
                onChange={(e) => setLabelQuery(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                placeholder={t('inbox.filter.menu.labels_search')}
                className="h-7 text-xs"
              />
            </div>
            {visibleLabels.map((label) => {
              const isChecked = selectedLabelSet.has(label.name.toLowerCase())
              const cleanHex = /^[0-9a-fA-F]{6}$/.test(label.color) ? `#${label.color}` : undefined
              return (
                <DropdownMenuCheckboxItem
                  key={label.name}
                  checked={isChecked}
                  onSelect={(e) => e.preventDefault()}
                  onCheckedChange={(checked) => {
                    const nextLabels = checked
                      ? [...clientFilters.labels, label.name]
                      : clientFilters.labels.filter((item) => item.toLowerCase() !== label.name.toLowerCase())
                    onClientFiltersChange({
                      ...clientFilters,
                      labels: nextLabels
                    })
                  }}
                  className="gap-2 text-xs">
                  <span
                    aria-hidden
                    className="size-2.5 shrink-0 rounded-full bg-muted-foreground"
                    style={cleanHex ? { backgroundColor: cleanHex } : undefined}
                  />
                  <span className="min-w-0 flex-1 truncate">{label.name}</span>
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{label.count}</span>
                </DropdownMenuCheckboxItem>
              )
            })}
            {visibleLabels.length === 0 && (
              <div className="px-2 py-2 text-center text-xs text-muted-foreground">
                {t('inbox.filter.menu.labels_empty')}
              </div>
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-xs">
            <GitPullRequestDraft className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{t('inbox.filter.menu.draft')}</span>
            <span className="max-w-20 truncate text-[11px] text-muted-foreground">
              {draftLabels[clientFilters.draft]}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-44">
            <DropdownMenuRadioGroup
              value={clientFilters.draft}
              onValueChange={(next) =>
                onClientFiltersChange({
                  ...clientFilters,
                  draft: next as PrDraftFilter
                })
              }>
              <DropdownMenuRadioItem value="all" className="gap-2 text-xs">
                <Layers className="size-3.5 text-muted-foreground" />
                <span>{draftLabels.all}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="only" className="gap-2 text-xs">
                <GitPullRequestDraft className="size-3.5 text-muted-foreground" />
                <span>{draftLabels.only}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="hide" className="gap-2 text-xs">
                <EyeOff className="size-3.5 text-muted-foreground" />
                <span>{draftLabels.hide}</span>
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-xs">
            <CheckCircle2 className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{t('inbox.filter.menu.review')}</span>
            <span className="max-w-20 truncate text-[11px] text-muted-foreground">
              {reviewLabels[clientFilters.review]}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-48">
            <DropdownMenuRadioGroup
              value={clientFilters.review}
              onValueChange={(next) =>
                onClientFiltersChange({
                  ...clientFilters,
                  review: next as PrReviewFilter
                })
              }>
              <DropdownMenuRadioItem value="all" className="gap-2 text-xs">
                <Layers className="size-3.5 text-muted-foreground" />
                <span>{reviewLabels.all}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="APPROVED" className="gap-2 text-xs">
                <CheckCircle2 className="size-3.5 text-success" />
                <span>{reviewLabels.APPROVED}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="CHANGES_REQUESTED" className="gap-2 text-xs">
                <XCircle className="size-3.5 text-error" />
                <span>{reviewLabels.CHANGES_REQUESTED}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="REVIEW_REQUIRED" className="gap-2 text-xs">
                <CircleDashed className="size-3.5 text-warning" />
                <span>{reviewLabels.REVIEW_REQUIRED}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="NONE" className="gap-2 text-xs">
                <CircleSlash className="size-3.5 text-muted-foreground" />
                <span>{reviewLabels.NONE}</span>
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-xs">
            <Clock className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{t('inbox.filter.menu.checks')}</span>
            <span className="max-w-20 truncate text-[11px] text-muted-foreground">
              {checksLabels[clientFilters.checks]}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-44">
            <DropdownMenuRadioGroup
              value={clientFilters.checks}
              onValueChange={(next) =>
                onClientFiltersChange({
                  ...clientFilters,
                  checks: next as PrChecksFilter
                })
              }>
              <DropdownMenuRadioItem value="all" className="gap-2 text-xs">
                <Layers className="size-3.5 text-muted-foreground" />
                <span>{checksLabels.all}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="SUCCESS" className="gap-2 text-xs">
                <CheckCircle2 className="size-3.5 text-success" />
                <span>{checksLabels.SUCCESS}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="FAILURE" className="gap-2 text-xs">
                <XCircle className="size-3.5 text-error" />
                <span>{checksLabels.FAILURE}</span>
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="PENDING" className="gap-2 text-xs">
                <Clock className="size-3.5 text-warning" />
                <span>{checksLabels.PENDING}</span>
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSeparator />

        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2 text-xs">
            <FolderGit2 className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{t('inbox.filter.menu.project')}</span>
            <span className="max-w-20 truncate text-[11px] text-muted-foreground">
              {clientFilters.repo ?? t('inbox.filter.menu.project_all')}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-60 max-h-72 overflow-y-auto">
            <DropdownMenuRadioGroup
              value={clientFilters.repo ?? ''}
              onValueChange={(next) =>
                onClientFiltersChange({
                  ...clientFilters,
                  repo: next || undefined
                })
              }>
              <DropdownMenuRadioItem value="" className="gap-2 text-xs">
                <Layers className="size-3.5 text-muted-foreground" />
                <span>{t('inbox.filter.menu.project_all')}</span>
              </DropdownMenuRadioItem>
              {facets.repos.map((repo) => (
                <DropdownMenuRadioItem key={repo.nameWithOwner} value={repo.nameWithOwner} className="gap-2 text-xs">
                  <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{repo.nameWithOwner}</span>
                  {repo.count > 0 && (
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{repo.count}</span>
                  )}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        {activeCount > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={handleReset} className="gap-2 text-xs text-muted-foreground">
              <RotateCcw className="size-3.5" />
              <span>{t('inbox.filter.menu.reset')}</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

import {
  AlertTriangle,
  ArrowDownUp,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  CircleSlash,
  ExternalLink,
  Filter,
  FolderGit2,
  LayoutList,
  Link2,
  Loader2,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Search,
  Tag,
  Terminal,
  UserPlus,
  Users,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useHostActions, usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  type ResizablePanelHandle,
  ScrollArea,
  Separator,
  Textarea
} from '@cherrystudio/ui'

import type {
  AccountIssueDetail,
  AccountIssueItem,
  AccountIssueList,
  AccountIssueScope,
  AccountIssueSort,
  AccountIssueStateFilter,
  GhAuthStatus,
  GitHubRpcContract
} from '../server/rpcContract'
import {
  authStatusCache,
  invalidateIssueCaches,
  issueDetailCache,
  issueDetailCacheKey,
  issueListCache,
  issueListCacheKey,
  useIntentPrefetch
} from './githubDataCache'
import { IssueDetailGhost } from './GitHubDetailGhosts'
import { formatRelativeTime, GitHubLabelBadge, SmallAvatar } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'

interface IssueTabRef {
  readonly key: string
  readonly owner: string
  readonly repo: string
  readonly number: number
}

function issueTabKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`
}

const SCOPE_LABEL_KEYS: Record<AccountIssueScope, string> = {
  involves: 'issues.scope.involves',
  assigned: 'issues.scope.assigned',
  authored: 'issues.scope.authored',
  mentioned: 'issues.scope.mentioned',
  repo: 'issues.scope.repo'
}

const SORT_LABEL_KEYS: Record<AccountIssueSort, string> = {
  updated: 'inbox.sort.updated',
  created: 'inbox.sort.created',
  comments: 'inbox.sort.comments'
}

const STATE_FILTER_LABEL_KEYS: Record<AccountIssueStateFilter, string> = {
  OPEN: 'inbox.state_filter.OPEN',
  CLOSED: 'inbox.state_filter.CLOSED',
  ALL: 'inbox.state_filter.ALL'
}

const VIEW_LABEL_KEYS: Record<'grouped' | 'flat', string> = {
  grouped: 'inbox.view.grouped',
  flat: 'inbox.view.flat'
}

function IssueStateIcon({
  state,
  stateReason,
  size = 'sm'
}: {
  readonly state: 'OPEN' | 'CLOSED'
  readonly stateReason: string | null
  readonly size?: 'sm' | 'xs'
}) {
  const cls = size === 'xs' ? 'size-3 shrink-0' : 'size-3.5 shrink-0'
  if (state === 'OPEN') return <CircleDot className={`${cls} text-success`} />
  if (stateReason === 'NOT_PLANNED') return <CircleSlash className={`${cls} text-muted-foreground`} />
  return <CheckCircle2 className={`${cls} text-purple-600 dark:text-purple-400`} />
}

export function GitHubIssuesPage() {
  const { t } = usePluginTranslation()
  const { notify, openExternalUrl } = useHostActions()
  const client = usePluginRpcClient<GitHubRpcContract>()

  const [auth, setAuth] = useState<GhAuthStatus | null>(null)
  const [issueList, setIssueList] = useState<AccountIssueList | null>(null)
  const [loadingList, setLoadingList] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const leftPanelRef = useRef<ResizablePanelHandle | null>(null)
  const leftWidthRef = useRef(460)

  // Filters
  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [scope, setScope] = useState<AccountIssueScope>('involves')
  const [selectedRepo, setSelectedRepo] = useState<string | null>(null)
  const [selectedLabel, setSelectedLabel] = useState<string | null>(null)
  const [stateFilter, setStateFilter] = useState<AccountIssueStateFilter>('OPEN')
  const [sort, setSort] = useState<AccountIssueSort>('updated')
  const [viewMode, setViewMode] = useState<'grouped' | 'flat'>('grouped')

  // Multi-tab detail state
  const [openTabs, setOpenTabs] = useState<readonly IssueTabRef[]>([])
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [detailsByKey, setDetailsByKey] = useState<Record<string, AccountIssueDetail>>({})
  const [loadingDetailKey, setLoadingDetailKey] = useState<string | null>(null)
  const [descriptionOpen, setDescriptionOpen] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [newComment, setNewComment] = useState('')
  const [labelPopoverOpen, setLabelPopoverOpen] = useState(false)
  const [newLabelName, setNewLabelName] = useState('')

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchInput.trim()), 260)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  const loadIssues = useCallback(
    async (force = false) => {
      const cacheKey = issueListCacheKey({
        query: debouncedQuery,
        scope,
        repo: selectedRepo,
        label: selectedLabel,
        state: stateFilter,
        sort,
        limit: 40
      })
      const cached = force ? null : issueListCache.get(cacheKey)
      const authCached = force ? null : authStatusCache.get('default')

      if (cached) {
        setIssueList(cached.value)
        if (!auth && !authCached) {
          setAuth({
            installed: true,
            authenticated: true,
            binaryPath: null,
            version: null,
            host: 'github.com',
            username: cached.value.viewerLogin
          })
        } else if (authCached) {
          setAuth(authCached.value)
        }
        setOpenTabs((prev) => {
          if (prev.length > 0 || cached.value.items.length === 0) return prev
          const first = cached.value.items[0]
          const firstKey = issueTabKey(first.owner, first.repo, first.number)
          setActiveKey(firstKey)
          return [{ key: firstKey, owner: first.owner, repo: first.repo, number: first.number }]
        })
        if (!cached.isStale && authCached && !authCached.isStale) {
          setListError(null)
          setLoadingList(false)
          return
        }
      }

      setLoadingList(true)
      setListError(null)
      try {
        const authRes = await authStatusCache.fetch('default', () => client.auth.status({}), { force })
        setAuth(authRes)
        if (!authRes.installed || !authRes.authenticated) {
          setIssueList(null)
          return
        }
        const next = await issueListCache.fetch(
          cacheKey,
          () =>
            client.issues.list({
              query: debouncedQuery || undefined,
              scope,
              repo: selectedRepo ?? undefined,
              label: selectedLabel ?? undefined,
              state: stateFilter,
              sort,
              limit: 40,
              force
            }),
          { force, persist: !debouncedQuery }
        )
        setIssueList(next)
        setOpenTabs((prev) => {
          if (prev.length > 0 || next.items.length === 0) return prev
          const first = next.items[0]
          const firstKey = issueTabKey(first.owner, first.repo, first.number)
          setActiveKey(firstKey)
          return [{ key: firstKey, owner: first.owner, repo: first.repo, number: first.number }]
        })
      } catch (err) {
        setListError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoadingList(false)
      }
    },
    [auth, client, debouncedQuery, scope, selectedLabel, selectedRepo, sort, stateFilter]
  )

  useEffect(() => {
    void loadIssues()
  }, [loadIssues])

  const loadDetail = useCallback(
    async (tab: IssueTabRef, force = false) => {
      const cached = force ? null : issueDetailCache.get(tab.key)
      if (cached) {
        setDetailsByKey((prev) => (prev[tab.key] ? prev : { ...prev, [tab.key]: cached.value }))
        if (!cached.isStale) return
      }
      setLoadingDetailKey(tab.key)
      try {
        const detail = await issueDetailCache.fetch(
          tab.key,
          async () => {
            const fetched = await client.issues.detail({
              owner: tab.owner,
              repo: tab.repo,
              number: tab.number,
              force
            })
            if (!fetched) throw new Error(t('issues.detail_unavailable'))
            return fetched
          },
          { force }
        )
        setDetailsByKey((prev) => ({ ...prev, [tab.key]: detail }))
      } catch (err) {
        if (!cached) {
          notify({
            level: 'error',
            title: t('toast.action_failed'),
            description: err instanceof Error ? err.message : String(err)
          })
        }
      } finally {
        setLoadingDetailKey((cur) => (cur === tab.key ? null : cur))
      }
    },
    [client, notify, t]
  )

  const prefetchIssue = useIntentPrefetch<AccountIssueItem>((item) => {
    const key = issueDetailCacheKey(item.owner, item.repo, item.number)
    const existing = issueDetailCache.get(key)
    if (existing && !existing.isStale) return
    void issueDetailCache
      .fetch(key, async () => {
        const fetched = await client.issues.detail({ owner: item.owner, repo: item.repo, number: item.number })
        if (!fetched) throw new Error('Issue not found')
        return fetched
      })
      .then((detail) => {
        setDetailsByKey((prev) => (prev[key] ? prev : { ...prev, [key]: detail }))
      })
      .catch(() => {})
  }, 150)

  const activeTabIndex = useMemo(() => openTabs.findIndex((tab) => tab.key === activeKey), [activeKey, openTabs])
  const activeTab = activeTabIndex >= 0 ? openTabs[activeTabIndex] : null
  const activeDetail = activeKey ? (detailsByKey[activeKey] ?? null) : null
  const activeSeedItem = useMemo(
    () =>
      activeTab
        ? (issueList?.items.find((item) => issueTabKey(item.owner, item.repo, item.number) === activeTab.key) ?? null)
        : null,
    [activeTab, issueList?.items]
  )

  useEffect(() => {
    if (!activeTab) return
    void loadDetail(activeTab)
  }, [activeTab, loadDetail])

  const selectIssue = (item: AccountIssueItem) => {
    const key = issueTabKey(item.owner, item.repo, item.number)
    setOpenTabs((prev) =>
      prev.some((tab) => tab.key === key)
        ? prev
        : [...prev, { key, owner: item.owner, repo: item.repo, number: item.number }]
    )
    setActiveKey(key)
  }

  const closeIssueTab = (key: string) => {
    setOpenTabs((prev) => {
      const idx = prev.findIndex((tab) => tab.key === key)
      if (idx < 0) return prev
      const next = prev.filter((tab) => tab.key !== key)
      if (activeKey === key) {
        const replacement = next[idx] ?? next[idx - 1] ?? null
        setActiveKey(replacement?.key ?? null)
      }
      return next
    })
  }

  const selectedLabelColor = useMemo(() => {
    if (!selectedLabel) return null
    for (const item of issueList?.items ?? []) {
      const found = item.labels.find((l) => l.name === selectedLabel)
      if (found) return found.color
    }
    return activeDetail?.labels.find((l) => l.name === selectedLabel)?.color ?? null
  }, [activeDetail?.labels, issueList?.items, selectedLabel])

  const activeFilterCount = useMemo(() => {
    let count = 0
    if (scope !== 'involves') count += 1
    if (selectedRepo) count += 1
    if (selectedLabel) count += 1
    return count
  }, [scope, selectedLabel, selectedRepo])

  const groupedByRepo = useMemo(() => {
    const map = new Map<string, AccountIssueItem[]>()
    for (const item of issueList?.items ?? []) {
      const bucket = map.get(item.nameWithOwner)
      if (bucket) bucket.push(item)
      else map.set(item.nameWithOwner, [item])
    }
    return [...map.entries()].map(([repoName, items]) => ({ repoName, items }))
  }, [issueList?.items])

  const handleCopyUrl = async () => {
    if (!activeDetail) return
    try {
      await navigator.clipboard.writeText(activeDetail.url)
      notify({ level: 'success', title: t('issues.toast.link_copied') })
    } catch {
      notify({ level: 'error', title: t('toast.action_failed') })
    }
  }

  const handleSetState = async (state: 'OPEN' | 'CLOSED', reason?: 'completed' | 'not_planned') => {
    if (!activeTab) return
    setSubmitting(true)
    try {
      await client.issues.setState({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        state,
        reason
      })
      notify({
        level: 'success',
        title: state === 'CLOSED' ? t('issues.toast.closed') : t('issues.toast.reopened')
      })
      invalidateIssueCaches(activeTab.key)
      await Promise.all([loadDetail(activeTab, true), loadIssues(true)])
    } catch (err) {
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSubmitting(false)
    }
  }

  const handleAddComment = async () => {
    if (!activeTab || !newComment.trim() || submitting) return
    setSubmitting(true)
    try {
      await client.issues.comment({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        body: newComment.trim()
      })
      setNewComment('')
      notify({ level: 'success', title: t('toast.comment_posted') })
      invalidateIssueCaches(activeTab.key)
      await Promise.all([loadDetail(activeTab, true), loadIssues(true)])
    } catch (err) {
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleSelfAssign = async () => {
    if (!activeTab || !activeDetail || !issueList?.viewerLogin) return
    const login = issueList.viewerLogin
    const isAssigned = activeDetail.assignees.some((a) => a.login === login)
    setSubmitting(true)
    try {
      await client.issues.toggleAssignee({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        login,
        assigned: !isAssigned
      })
      invalidateIssueCaches(activeTab.key)
      await Promise.all([loadDetail(activeTab, true), loadIssues(true)])
    } catch (err) {
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSubmitting(false)
    }
  }

  const handleAddLabel = async () => {
    if (!activeTab || !newLabelName.trim()) return
    const label = newLabelName.trim()
    setSubmitting(true)
    try {
      await client.issues.toggleLabel({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        label,
        added: true
      })
      setNewLabelName('')
      setLabelPopoverOpen(false)
      invalidateIssueCaches(activeTab.key)
      await Promise.all([loadDetail(activeTab, true), loadIssues(true)])
    } catch (err) {
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSubmitting(false)
    }
  }

  const handleRemoveLabel = async (label: string) => {
    if (!activeTab) return
    setSubmitting(true)
    try {
      await client.issues.toggleLabel({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        label,
        added: false
      })
      invalidateIssueCaches(activeTab.key)
      await Promise.all([loadDetail(activeTab, true), loadIssues(true)])
    } catch (err) {
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSubmitting(false)
    }
  }

  if (auth && (!auth.installed || !auth.authenticated)) {
    return (
      <div className="flex h-full items-center justify-center p-6" data-testid="github-issues-page">
        <div className="w-full max-w-md rounded-xl border border-border bg-card p-5">
          <div className="flex items-start gap-3">
            <Terminal className="mt-0.5 size-5 shrink-0 text-amber-500" />
            <div className="space-y-2">
              <h2 className="text-sm font-semibold text-foreground">
                {auth.installed ? t('setup.login_title') : t('setup.install_title')}
              </h2>
              <p className="text-xs text-muted-foreground">
                {auth.installed ? t('setup.login_hint') : t('setup.install_hint')}
              </p>
              <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs text-foreground">
                {auth.installed ? 'gh auth login' : 'brew install gh\ngh auth login'}
              </pre>
            </div>
          </div>
          <div className="mt-4 flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openExternalUrl('https://cli.github.com/')}>
              <ExternalLink className="size-3.5" />
              <span>{t('setup.open_docs')}</span>
            </Button>
            <Button type="button" size="sm" disabled={loadingList} onClick={() => void loadIssues(true)}>
              <RefreshCw className={loadingList ? 'size-3.5 animate-spin' : 'size-3.5'} />
              <span>{t('common.recheck')}</span>
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const renderIssueRow = (item: AccountIssueItem) => {
    const key = issueTabKey(item.owner, item.repo, item.number)
    const isSelected = key === activeKey
    const visibleLabels = item.labels.slice(0, 3)
    const extraLabels = Math.max(0, item.labels.length - visibleLabels.length)

    return (
      <button
        key={key}
        type="button"
        onClick={() => selectIssue(item)}
        onMouseEnter={() => prefetchIssue.schedule(item)}
        onFocus={() => prefetchIssue.schedule(item)}
        onMouseLeave={prefetchIssue.cancel}
        className={`flex w-full flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-left transition-colors ${
          isSelected
            ? 'border-border bg-accent/75 text-foreground shadow-2xs'
            : 'border-transparent text-foreground hover:bg-accent/45'
        }`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <IssueStateIcon state={item.state} stateReason={item.stateReason} />
            <span className="shrink-0 font-mono text-xs text-muted-foreground">#{item.number}</span>
            <span className="truncate text-xs font-medium text-foreground">{item.title}</span>
          </div>

          <div className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
            {item.assignees.slice(0, 2).map((assignee) => (
              <SmallAvatar key={assignee.login} login={assignee.login} avatarUrl={assignee.avatarUrl} size={14} />
            ))}
            {item.commentsCount > 0 && (
              <span className="inline-flex items-center gap-0.5 tabular-nums">
                <MessageSquare className="size-3" />
                <span>{item.commentsCount}</span>
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <SmallAvatar login={item.author} avatarUrl={item.authorAvatarUrl} size={14} />
            <span className="shrink-0 truncate max-w-28">{item.author}</span>
            {visibleLabels.map((label) => (
              <GitHubLabelBadge
                key={label.name}
                name={label.name}
                color={label.color}
                size="xs"
                onClick={(e) => {
                  e.stopPropagation()
                  setSelectedLabel((cur) => (cur === label.name ? null : label.name))
                }}
              />
            ))}
            {extraLabels > 0 && <span className="shrink-0 text-[10px] text-muted-foreground">+{extraLabels}</span>}
          </div>

          <span className="shrink-0 tabular-nums">{formatRelativeTime(item.updatedAt, t)}</span>
        </div>
      </button>
    )
  }

  const leftSidebarPane = (
    <aside className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <div className="flex items-center justify-between px-4 pt-3 pb-2">
        <h1 className="text-sm font-semibold text-foreground">{t('issues.title')}</h1>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label={t('issues.toggle_sidebar')}
          onClick={() => setSidebarCollapsed(true)}>
          <PanelLeftClose className="size-4 text-muted-foreground" />
        </Button>
      </div>

      {/* Search & filter bar */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border-subtle px-3 pb-2.5">
        <div className="relative min-w-[120px] flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={t('issues.search_placeholder')}
            className="h-7 pl-7 text-xs"
          />
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs">
              <ArrowDownUp className="size-3" />
              <span>{t(SORT_LABEL_KEYS[sort])}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={() => setSort('updated')}>{t('inbox.sort.updated')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setSort('created')}>{t('inbox.sort.created')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setSort('comments')}>{t('inbox.sort.comments')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs">
              <Filter className="size-3" />
              <span>{t('issues.filter_button')}</span>
              {activeFilterCount > 0 && (
                <Badge
                  variant="secondary"
                  className="h-4 rounded-full border border-info-border bg-info-subtle px-1.5 text-[10px] font-medium text-info-subtle-foreground">
                  {activeFilterCount}
                </Badge>
              )}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
              {t('issues.filter.scope_heading')}
            </div>
            {(['involves', 'assigned', 'authored', 'mentioned', 'repo'] as const).map((sc) => (
              <DropdownMenuItem key={sc} onSelect={() => setScope(sc)}>
                <span className="flex-1">{t(SCOPE_LABEL_KEYS[sc])}</span>
                {scope === sc && <span className="text-xs text-primary">✓</span>}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
              {t('issues.filter.repo_heading')}
            </div>
            <DropdownMenuItem onSelect={() => setSelectedRepo(null)}>
              <span className="flex-1">{t('issues.all_repos')}</span>
              {selectedRepo === null && <span className="text-xs text-primary">✓</span>}
            </DropdownMenuItem>
            {(issueList?.repositories ?? []).slice(0, 12).map((repoName) => (
              <DropdownMenuItem
                key={repoName}
                onSelect={() => {
                  setSelectedRepo(repoName)
                  if (scope !== 'repo') setScope('repo')
                }}>
                <span className="flex-1 truncate font-mono text-xs">{repoName}</span>
                {selectedRepo === repoName && <span className="text-xs text-primary">✓</span>}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1 px-2 text-xs"
          onClick={() => setViewMode((v) => (v === 'grouped' ? 'flat' : 'grouped'))}>
          <LayoutList className="size-3" />
          <span>{t(VIEW_LABEL_KEYS[viewMode])}</span>
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 px-2 text-xs">
              {stateFilter === 'ALL' ? (
                <CircleDot className="size-3 text-muted-foreground" />
              ) : (
                <IssueStateIcon state={stateFilter} stateReason={null} size="xs" />
              )}
              <span>{t(STATE_FILTER_LABEL_KEYS[stateFilter])}</span>
              <ChevronDown className="size-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => setStateFilter('OPEN')}>{t('inbox.state_filter.OPEN')}</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setStateFilter('CLOSED')}>
              {t('inbox.state_filter.CLOSED')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setStateFilter('ALL')}>{t('inbox.state_filter.ALL')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          disabled={loadingList}
          aria-label={t('common.refresh')}
          onClick={() => void loadIssues(true)}>
          <RefreshCw className={loadingList ? 'size-3.5 animate-spin' : 'size-3.5'} />
        </Button>
      </div>

      {selectedLabel && (
        <div className="flex items-center gap-1.5 border-b border-border-subtle px-3 py-1.5 text-xs">
          <Tag className="size-3 text-muted-foreground" />
          <GitHubLabelBadge
            name={selectedLabel}
            color={selectedLabelColor}
            size="sm"
            onRemove={() => setSelectedLabel(null)}
            removeAriaLabel={t('common.cancel')}
          />
        </div>
      )}

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-2 p-2">
          {listError && (issueList?.items.length ?? 0) > 0 && (
            <div className="flex items-start justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-words">{listError}</span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 shrink-0 px-2 text-xs"
                disabled={loadingList}
                onClick={() => void loadIssues(true)}>
                {t('common.refresh')}
              </Button>
            </div>
          )}

          {loadingList && !issueList ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>{t('common.loading')}</span>
            </div>
          ) : listError && (issueList?.items.length ?? 0) === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
              <AlertTriangle className="size-8 text-warning" />
              <p className="max-w-sm break-words text-xs leading-relaxed text-muted-foreground">{listError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loadingList}
                onClick={() => void loadIssues(true)}>
                <RefreshCw className={loadingList ? 'size-3.5 animate-spin' : 'size-3.5'} />
                <span>{t('common.refresh')}</span>
              </Button>
            </div>
          ) : (issueList?.items.length ?? 0) === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">{t('issues.empty')}</div>
          ) : viewMode === 'grouped' ? (
            groupedByRepo.map((group) => (
              <div key={group.repoName} className="space-y-1">
                <div className="flex items-center gap-1.5 px-2 py-1 text-[11px] font-medium text-muted-foreground">
                  <FolderGit2 className="size-3.5 text-muted-foreground" />
                  <span className="text-foreground/80">{group.repoName}</span>
                  <span>·</span>
                  <span>{t('issues.group_count', { count: group.items.length })}</span>
                </div>
                <div className="space-y-0.5">{group.items.map(renderIssueRow)}</div>
              </div>
            ))
          ) : (
            <div className="space-y-0.5">{issueList?.items.map(renderIssueRow)}</div>
          )}
        </div>
      </ScrollArea>
    </aside>
  )

  /* Right Pane: Issue Tabs & Details */
  const rightDetailPane = (
    <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle/50 px-3">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {sidebarCollapsed && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7 shrink-0"
              aria-label={t('issues.toggle_sidebar')}
              onClick={() => setSidebarCollapsed(false)}>
              <PanelLeftOpen className="size-4 text-muted-foreground" />
            </Button>
          )}
          {openTabs.map((tab) => {
            const isCurrent = tab.key === activeKey
            const tabDetail = detailsByKey[tab.key]
            return (
              <div
                key={tab.key}
                className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                  isCurrent
                    ? 'border-border bg-background font-medium text-foreground shadow-2xs'
                    : 'border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                }`}>
                <button type="button" onClick={() => setActiveKey(tab.key)} className="flex items-center gap-1.5">
                  <IssueStateIcon
                    state={tabDetail?.state ?? 'OPEN'}
                    stateReason={tabDetail?.stateReason ?? null}
                    size="xs"
                  />
                  <span className="font-mono">#{tab.number}</span>
                </button>
                <button
                  type="button"
                  aria-label={t('common.cancel')}
                  onClick={() => closeIssueTab(tab.key)}
                  className="rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground">
                  <X className="size-3" />
                </button>
              </div>
            )
          })}
        </div>

        {openTabs.length > 1 && (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              disabled={activeTabIndex <= 0}
              onClick={() => {
                if (activeTabIndex > 0) setActiveKey(openTabs[activeTabIndex - 1].key)
              }}>
              <ChevronLeft className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              disabled={activeTabIndex < 0 || activeTabIndex >= openTabs.length - 1}
              onClick={() => {
                if (activeTabIndex >= 0 && activeTabIndex < openTabs.length - 1) {
                  setActiveKey(openTabs[activeTabIndex + 1].key)
                }
              }}>
              <ChevronRight className="size-3.5" />
            </Button>
          </div>
        )}
      </div>

      {!activeTab ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
          <CircleDot className="size-8 text-muted-foreground/50" />
          <p>{t('issues.select_hint')}</p>
        </div>
      ) : !activeDetail && loadingDetailKey === activeTab.key ? (
        <IssueDetailGhost seed={activeSeedItem} t={t} />
      ) : !activeDetail ? (
        <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
          {t('issues.detail_unavailable')}
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <ScrollArea className="min-h-0 flex-1">
            <div className="mx-auto max-w-4xl space-y-5 px-6 pt-5 pb-36">
              {/* Header row: owner/repo #number + Open/Close + Copy URL + Refresh */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => openExternalUrl(activeDetail.url)}
                  className="inline-flex items-center gap-1 text-xs font-medium hover:underline">
                  <span className="text-muted-foreground">{activeDetail.nameWithOwner}</span>
                  <span
                    className={`inline-flex items-center gap-1 font-mono ${
                      activeDetail.state === 'OPEN'
                        ? 'text-success'
                        : activeDetail.stateReason === 'NOT_PLANNED'
                          ? 'text-muted-foreground'
                          : 'text-purple-600 dark:text-purple-400'
                    }`}>
                    <span>#{activeDetail.number}</span>
                    <ExternalLink className="size-3" />
                  </span>
                </button>

                <div className="flex items-center gap-1.5">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={submitting}
                        className={`h-7 gap-1.5 rounded-full px-3 text-xs font-medium ${
                          activeDetail.state === 'OPEN'
                            ? 'border-success-border bg-success-subtle text-success-subtle-foreground hover:bg-success-subtle/80'
                            : activeDetail.stateReason === 'NOT_PLANNED'
                              ? 'border-border bg-muted text-muted-foreground'
                              : 'border-purple-500/35 bg-purple-500/12 text-purple-700 hover:bg-purple-500/20 dark:text-purple-300'
                        }`}>
                        <IssueStateIcon state={activeDetail.state} stateReason={activeDetail.stateReason} size="xs" />
                        <span>{activeDetail.state === 'OPEN' ? t('issues.state.open') : t('issues.state.closed')}</span>
                        <ChevronDown className="size-3" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {activeDetail.state === 'OPEN' ? (
                        <>
                          <DropdownMenuItem onSelect={() => void handleSetState('CLOSED', 'completed')}>
                            {t('issues.action.close_completed')}
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => void handleSetState('CLOSED', 'not_planned')}>
                            {t('issues.action.close_not_planned')}
                          </DropdownMenuItem>
                        </>
                      ) : (
                        <DropdownMenuItem onSelect={() => void handleSetState('OPEN')}>
                          {t('issues.action.reopen')}
                        </DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label={t('issues.copy_url')}
                    onClick={() => void handleCopyUrl()}>
                    <Link2 className="size-3.5" />
                  </Button>

                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    aria-label={t('common.refresh')}
                    onClick={() => void loadDetail(activeTab, true)}>
                    <RefreshCw className={loadingDetailKey === activeTab.key ? 'size-3.5 animate-spin' : 'size-3.5'} />
                  </Button>
                </div>
              </div>

              {/* Title + author */}
              <div className="space-y-2">
                <h2 className="text-base font-semibold leading-snug text-foreground">{activeDetail.title}</h2>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <SmallAvatar login={activeDetail.author} avatarUrl={activeDetail.authorAvatarUrl} size={18} />
                  <span className="font-medium text-foreground">{activeDetail.author}</span>
                  <span>{t('issues.opened_at', { time: formatRelativeTime(activeDetail.createdAt, t) })}</span>
                </div>
              </div>

              {/* Metadata: Labels & Assignees */}
              <div className="grid grid-cols-[88px_1fr] items-start gap-x-2 gap-y-2.5 text-xs">
                <span className="inline-flex min-h-6 items-center gap-1.5 text-muted-foreground">
                  <Tag className="size-3.5" />
                  <span>{t('inbox.labels')}</span>
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeDetail.labels.map((label) => (
                    <GitHubLabelBadge
                      key={label.name}
                      name={label.name}
                      color={label.color}
                      size="sm"
                      disabled={submitting}
                      removeAriaLabel={label.name}
                      onRemove={() => void handleRemoveLabel(label.name)}
                    />
                  ))}
                  <Popover open={labelPopoverOpen} onOpenChange={setLabelPopoverOpen}>
                    <PopoverTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-6"
                        aria-label={t('issues.add_label')}>
                        <Plus className="size-3.5 text-muted-foreground" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-60 space-y-2 p-2.5">
                      <div className="flex items-center gap-1.5">
                        <Input
                          value={newLabelName}
                          onChange={(e) => setNewLabelName(e.target.value)}
                          placeholder={t('issues.add_label_placeholder')}
                          className="h-7 text-xs"
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void handleAddLabel()
                            }
                          }}
                        />
                        <Button
                          type="button"
                          size="sm"
                          className="h-7 shrink-0"
                          disabled={submitting || !newLabelName.trim()}
                          onClick={() => void handleAddLabel()}>
                          {t('issues.add')}
                        </Button>
                      </div>
                    </PopoverContent>
                  </Popover>
                </div>

                <span className="inline-flex min-h-6 items-center gap-1.5 text-muted-foreground">
                  <Users className="size-3.5" />
                  <span>{t('issues.assignees')}</span>
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {activeDetail.assignees.map((a) => (
                    <span
                      key={a.login}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2 py-0.5 text-xs">
                      <SmallAvatar login={a.login} avatarUrl={a.avatarUrl} size={16} />
                      <span>{a.login}</span>
                    </span>
                  ))}
                  {issueList?.viewerLogin && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={submitting}
                      className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                      onClick={() => void handleToggleSelfAssign()}>
                      <UserPlus className="size-3.5" />
                      <span>
                        {activeDetail.assignees.some((a) => a.login === issueList.viewerLogin)
                          ? t('issues.unassign_me')
                          : t('issues.assign_me')}
                      </span>
                    </Button>
                  )}
                </div>
              </div>

              <Separator />

              {/* Description */}
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={() => setDescriptionOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
                  <span>{t('issues.description')}</span>
                  {descriptionOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                </button>
                {descriptionOpen &&
                  (activeDetail.body.trim() ? (
                    <IssueMarkdownBody content={activeDetail.body} onOpenUrl={openExternalUrl} />
                  ) : (
                    <div className="text-xs italic text-muted-foreground">{t('pr.overview.empty_body')}</div>
                  ))}
              </div>

              {/* Comments */}
              {activeDetail.comments.length > 0 && (
                <>
                  <Separator />
                  <div className="space-y-3">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      {t('pr.overview.comments_heading')} ({activeDetail.comments.length})
                    </h3>
                    {activeDetail.comments.map((comment) => (
                      <div
                        key={comment.id}
                        className="space-y-2.5 rounded-xl border border-border-subtle bg-card p-4 shadow-2xs">
                        <div className="flex items-center justify-between text-xs text-muted-foreground">
                          <div className="flex items-center gap-2">
                            <SmallAvatar login={comment.author} avatarUrl={comment.authorAvatarUrl} size={18} />
                            <span className="font-medium text-foreground">{comment.author}</span>
                          </div>
                          <span>{formatRelativeTime(comment.createdAt, t)}</span>
                        </div>
                        <IssueMarkdownBody content={comment.body} onOpenUrl={openExternalUrl} />
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </ScrollArea>

          {/* Floating comment composer matching T3 */}
          <div className="pointer-events-none absolute inset-x-6 bottom-4 flex justify-center">
            <div className="pointer-events-auto flex w-full max-w-4xl items-end gap-2 rounded-2xl border border-border bg-composer-surface/95 p-2.5 shadow-lg backdrop-blur-md transition-colors focus-within:border-ring">
              <Textarea.Input
                rows={2}
                value={newComment}
                onChange={(e) => setNewComment(e.target.value)}
                placeholder={t('issues.comment_placeholder')}
                className="min-h-11 min-w-0 flex-1 resize-none border-0 bg-transparent px-2 py-1.5 text-xs shadow-none focus-visible:ring-0"
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault()
                    void handleAddComment()
                  }
                }}
              />
              <Button
                type="button"
                size="icon"
                disabled={submitting || !newComment.trim()}
                aria-label={t('pr.overview.post_comment')}
                className="size-8 shrink-0 rounded-full bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100"
                onClick={() => void handleAddComment()}>
                <ArrowUp className="size-4" />
              </Button>
            </div>
          </div>
        </div>
      )}
    </main>
  )

  return (
    <div className="flex h-full min-h-0 flex-1 bg-background" data-testid="github-issues-page">
      {sidebarCollapsed ? (
        rightDetailPane
      ) : (
        <ResizablePanelGroup
          direction="horizontal"
          className="min-h-0 flex-1"
          onLayoutChanged={() => {
            const width = leftPanelRef.current?.getSize().inPixels
            if (width && width >= 280) leftWidthRef.current = Math.round(width)
          }}>
          <ResizablePanel
            id="github-issues-list"
            panelRef={leftPanelRef}
            defaultSize={`${leftWidthRef.current}px`}
            minSize="320px"
            maxSize="65%"
            groupResizeBehavior="preserve-pixel-size"
            className="flex min-h-0 min-w-0 flex-col">
            {leftSidebarPane}
          </ResizablePanel>
          <ResizableHandle className="cursor-col-resize" />
          <ResizablePanel id="github-issues-detail" minSize="360px" className="flex min-h-0 min-w-0 flex-col">
            {rightDetailPane}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}
    </div>
  )
}

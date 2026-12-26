import {
  AlertTriangle,
  ArrowDownUp,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  ExternalLink,
  Filter,
  FolderGit2,
  Layers,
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
  Users
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { usePersistCache, usePluginRpcClient, usePluginTranslation, useWindow } from '@cherrystudio/plugin-sdk/ui'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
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
  Textarea,
  Tooltip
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
  fetchIssueListFresh,
  getGitHubIdentityKey,
  getLastGitHubIdentityKey,
  invalidateIssueCaches,
  issueDetailCache,
  issueDetailCacheKey,
  issueListCache,
  issueListCacheKey,
  subscribeGitHubCacheCleared,
  syncGitHubIdentity,
  useIntentPrefetch,
  useLoadGitHubListOnEntry
} from './githubDataCache'
import { IssueDetailGhost } from './GitHubDetailGhosts'
import {
  FilterCountBadge,
  formatRelativeTime,
  GitHubDetailTab,
  GitHubLabelBadge,
  IssueStateIcon,
  MERGED_BADGE_CLASS,
  MERGED_TEXT_CLASS,
  SmallAvatar
} from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'

interface IssueTabRef {
  readonly key: string
  readonly identityKey: string
  readonly owner: string
  readonly repo: string
  readonly number: number
}

function issueTabKey(identityKey: string, owner: string, repo: string, number: number): string {
  return issueDetailCacheKey(identityKey, owner, repo, number)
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

type IssueViewMode = 'grouped' | 'flat'

interface IssueQueryPreferences {
  scope: AccountIssueScope
  selectedRepo: string | null
  selectedLabel: string | null
  stateFilter: AccountIssueStateFilter
  sort: AccountIssueSort
}

const DEFAULT_ISSUE_QUERY_PREFERENCES: IssueQueryPreferences = {
  scope: 'involves',
  selectedRepo: null,
  selectedLabel: null,
  stateFilter: 'OPEN',
  sort: 'updated'
}

const EMPTY_PREFERENCES_BY_ACCOUNT: Readonly<Record<string, IssueQueryPreferences>> = {}

const VIEW_LABEL_KEYS: Record<IssueViewMode, string> = {
  grouped: 'inbox.view.grouped',
  flat: 'inbox.view.flat'
}

export function GitHubIssuesPage() {
  const { t } = usePluginTranslation()
  const windowApi = useWindow()
  const notify = useCallback(
    (input: Parameters<NonNullable<typeof windowApi>['notify']>[0]) => {
      try {
        windowApi?.notify(input)
      } catch {
        /* ignore when deactivating */
      }
    },
    [windowApi]
  )
  const openExternalUrl = useCallback(
    (url: string) => {
      void windowApi?.openExternalUrl(url).catch(() => {})
    },
    [windowApi]
  )
  const client = usePluginRpcClient<GitHubRpcContract>()

  const [auth, setAuth] = useState<GhAuthStatus | null>(null)
  const [issueList, setIssueList] = useState<AccountIssueList | null>(null)
  const [loadingList, setLoadingList] = useState(true)
  const [listError, setListError] = useState<string | null>(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const leftPanelRef = useRef<ResizablePanelHandle | null>(null)
  const leftWidthRef = useRef(460)
  const activeIdentityRef = useRef<string | null>(null)
  const listLoadSeqRef = useRef(0)

  // Filters
  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [preferencesByAccount, setPreferencesByAccount] = usePersistCache(
    'issue_query_preferences',
    EMPTY_PREFERENCES_BY_ACCOUNT
  )
  const [viewMode, setViewMode] = usePersistCache<IssueViewMode>('issue_list_view_mode', 'grouped')
  const accountKey = getGitHubIdentityKey(auth)
  const queryIdentity = accountKey ?? getLastGitHubIdentityKey()
  const { scope, selectedRepo, selectedLabel, stateFilter, sort } =
    (queryIdentity && preferencesByAccount[queryIdentity]) || DEFAULT_ISSUE_QUERY_PREFERENCES

  const setPreferences = (update: (previous: IssueQueryPreferences) => IssueQueryPreferences) => {
    if (!accountKey) return
    setPreferencesByAccount((prev) => ({
      ...prev,
      [accountKey]: update(prev[accountKey] ?? DEFAULT_ISSUE_QUERY_PREFERENCES)
    }))
  }

  // Multi-tab detail state
  const [openTabs, setOpenTabs] = useState<readonly IssueTabRef[]>([])
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [detailsByKey, setDetailsByKey] = useState<Record<string, AccountIssueDetail>>({})
  const [loadingDetailKey, setLoadingDetailKey] = useState<string | null>(null)
  const [descriptionOpen, setDescriptionOpen] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [commentDraftsByKey, setCommentDraftsByKey] = useState<Record<string, string>>({})
  const [labelPopoverOpen, setLabelPopoverOpen] = useState(false)
  const [newLabelName, setNewLabelName] = useState('')

  const resetPerAccountState = useCallback(() => {
    setIssueList(null)
    setOpenTabs([])
    setActiveKey(null)
    setDetailsByKey({})
    setCommentDraftsByKey({})
    setNewLabelName('')
    setLabelPopoverOpen(false)
  }, [])

  useEffect(() => {
    return subscribeGitHubCacheCleared(() => {
      listLoadSeqRef.current += 1
      activeIdentityRef.current = null
      setAuth(null)
      setListError(null)
      setLoadingList(false)
      setLoadingDetailKey(null)
      resetPerAccountState()
    })
  }, [resetPerAccountState])

  useEffect(() => {
    setNewLabelName('')
    setLabelPopoverOpen(false)
  }, [activeKey])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchInput.trim()), 260)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  const loadErrorMessage = t('toast.action_failed')
  const loadIssues = useCallback(
    async (force = false, revalidate = false) => {
      const seq = ++listLoadSeqRef.current
      const getQuery = (identityKey: string) => {
        const { scope, selectedRepo, selectedLabel, stateFilter, sort } =
          preferencesByAccount[identityKey] ?? DEFAULT_ISSUE_QUERY_PREFERENCES
        return {
          identityKey,
          query: debouncedQuery,
          scope,
          repo: selectedRepo,
          label: selectedLabel,
          state: stateFilter,
          sort,
          limit: 40
        }
      }
      const fetchIssues = (params: ReturnType<typeof getQuery>, force: boolean) => {
        const { identityKey: _identityKey, repo, label, query, ...options } = params
        const cacheKey = issueListCacheKey(params)
        const fetcher = () =>
          client.issues.list({
            ...options,
            query: query || undefined,
            repo: repo ?? undefined,
            label: label ?? undefined,
            force
          })
        return force
          ? fetchIssueListFresh(cacheKey, fetcher, () => true)
          : issueListCache.fetch(cacheKey, fetcher, { shouldCache: () => listLoadSeqRef.current === seq })
      }
      const cachedIdentity = revalidate ? getLastGitHubIdentityKey() : null
      if (revalidate && activeIdentityRef.current !== null && activeIdentityRef.current !== cachedIdentity) {
        activeIdentityRef.current = null
        setAuth(null)
        resetPerAccountState()
      }
      const displayedIdentity = activeIdentityRef.current ?? cachedIdentity
      if (cachedIdentity) {
        const preview = issueListCache.get(issueListCacheKey(getQuery(cachedIdentity)))
        if (preview) {
          activeIdentityRef.current = cachedIdentity
          setIssueList(preview.value)
        }
      }
      setListError(null)
      try {
        // A reopened page must also detect account switches made in the CLI.
        const authRes = await client.auth.status({ force: force || revalidate || activeIdentityRef.current === null })
        if (listLoadSeqRef.current !== seq) return
        let identityKey = syncGitHubIdentity(authRes)
        if (displayedIdentity !== null && displayedIdentity !== identityKey) {
          resetPerAccountState()
        }
        activeIdentityRef.current = identityKey
        setAuth(authRes)
        if (!authRes.installed || !authRes.authenticated || !identityKey) {
          setIssueList(null)
          return
        }

        const params = getQuery(identityKey)
        const cacheKey = issueListCacheKey(params)
        const snapshot = force ? null : issueListCache.get(cacheKey)
        if (snapshot) setIssueList(snapshot.value)
        if (force || revalidate || !snapshot || snapshot.isStale) setLoadingList(true)

        let next = await fetchIssues(params, force || revalidate)
        if (listLoadSeqRef.current !== seq) return

        if (
          next.viewerLogin &&
          (!authRes.username || next.viewerLogin.toLowerCase() !== authRes.username.toLowerCase())
        ) {
          const nextAuth = { ...authRes, username: next.viewerLogin }
          const nextIdentity = syncGitHubIdentity(nextAuth)
          if (nextIdentity && nextIdentity !== identityKey) {
            issueListCache.delete(cacheKey)
            resetPerAccountState()
            identityKey = nextIdentity
            activeIdentityRef.current = nextIdentity
            setAuth(nextAuth)
            const nextParams = getQuery(nextIdentity)
            const nextCacheKey = issueListCacheKey(nextParams)
            if (nextCacheKey === issueListCacheKey({ ...params, identityKey: nextIdentity })) {
              issueListCache.set(nextCacheKey, next)
            } else {
              next = await fetchIssues(nextParams, true)
              if (listLoadSeqRef.current !== seq) return
              if (next.viewerLogin && next.viewerLogin.toLowerCase() !== nextAuth.username.toLowerCase()) {
                issueListCache.delete(nextCacheKey)
                throw new Error(loadErrorMessage)
              }
            }
          }
        }

        setIssueList(next)
        if (identityKey) {
          const resolvedIdentity = identityKey
          setOpenTabs((prev) => {
            if (prev.length > 0 || next.items.length === 0) return prev
            const first = next.items[0]
            const firstKey = issueTabKey(resolvedIdentity, first.owner, first.repo, first.number)
            setActiveKey(firstKey)
            return [
              {
                key: firstKey,
                identityKey: resolvedIdentity,
                owner: first.owner,
                repo: first.repo,
                number: first.number
              }
            ]
          })
        }
      } catch (err) {
        if (listLoadSeqRef.current !== seq) return
        setListError(err instanceof Error ? err.message : String(err))
      } finally {
        if (listLoadSeqRef.current === seq) {
          setLoadingList(false)
        }
      }
    },
    [client, debouncedQuery, loadErrorMessage, preferencesByAccount, resetPerAccountState]
  )

  useLoadGitHubListOnEntry(listLoadSeqRef, loadIssues)

  const loadDetail = useCallback(
    async (tab: IssueTabRef, force = false) => {
      const cached = force ? null : issueDetailCache.get(tab.key)
      if (cached) {
        if (activeIdentityRef.current !== tab.identityKey) return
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
        if (activeIdentityRef.current !== tab.identityKey) return
        setDetailsByKey((prev) => ({ ...prev, [tab.key]: detail }))
      } catch (err) {
        if (activeIdentityRef.current !== tab.identityKey) return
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
    const identityKey = activeIdentityRef.current
    if (!identityKey || accountKey !== identityKey) return
    const key = issueDetailCacheKey(identityKey, item.owner, item.repo, item.number)
    const existing = issueDetailCache.get(key)
    if (existing && !existing.isStale) return
    void issueDetailCache
      .fetch(key, async () => {
        const fetched = await client.issues.detail({ owner: item.owner, repo: item.repo, number: item.number })
        if (!fetched) throw new Error('Issue not found')
        return fetched
      })
      .then((detail) => {
        if (activeIdentityRef.current !== identityKey) return
        setDetailsByKey((prev) => (prev[key] ? prev : { ...prev, [key]: detail }))
      })
      .catch(() => {})
  }, 150)

  const activeTabIndex = useMemo(() => openTabs.findIndex((tab) => tab.key === activeKey), [activeKey, openTabs])
  const activeTab = activeTabIndex >= 0 ? openTabs[activeTabIndex] : null
  const activeDetail = activeKey ? (detailsByKey[activeKey] ?? null) : null
  const activeCommentDraft = activeKey ? (commentDraftsByKey[activeKey] ?? '') : ''
  const activeSeedItem = useMemo(
    () =>
      activeTab
        ? (issueList?.items.find(
            (item) => issueTabKey(activeTab.identityKey, item.owner, item.repo, item.number) === activeTab.key
          ) ?? null)
        : null,
    [activeTab, issueList?.items]
  )

  useEffect(() => {
    if (!activeTab) return
    void loadDetail(activeTab)
  }, [activeTab, loadDetail])

  const selectIssue = (item: AccountIssueItem) => {
    const identityKey = activeIdentityRef.current
    if (!identityKey || accountKey !== identityKey) return
    const key = issueTabKey(identityKey, item.owner, item.repo, item.number)
    setOpenTabs((prev) =>
      prev.some((tab) => tab.key === key)
        ? prev
        : [...prev, { key, identityKey, owner: item.owner, repo: item.repo, number: item.number }]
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
    if (stateFilter !== DEFAULT_ISSUE_QUERY_PREFERENCES.stateFilter) count += 1
    if (scope !== DEFAULT_ISSUE_QUERY_PREFERENCES.scope) count += 1
    if (selectedRepo) count += 1
    if (selectedLabel) count += 1
    return count
  }, [scope, selectedLabel, selectedRepo, stateFilter])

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
    const targetTab = activeTab
    if (!targetTab) return
    const targetIdentity = targetTab.identityKey
    setSubmitting(true)
    try {
      await client.issues.setState({
        owner: targetTab.owner,
        repo: targetTab.repo,
        number: targetTab.number,
        state,
        reason
      })
      if (activeIdentityRef.current !== targetIdentity) return
      notify({
        level: 'success',
        title: state === 'CLOSED' ? t('issues.toast.closed') : t('issues.toast.reopened')
      })
      invalidateIssueCaches(targetTab.key)
      await Promise.all([loadDetail(targetTab, true), loadIssues(true)])
    } catch (err) {
      if (activeIdentityRef.current === targetIdentity) {
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleAddComment = async () => {
    const targetTab = activeTab
    if (!targetTab || submitting) return
    const draftBody = (commentDraftsByKey[targetTab.key] ?? '').trim()
    if (!draftBody) return
    const targetIdentity = targetTab.identityKey
    setSubmitting(true)
    try {
      await client.issues.comment({
        owner: targetTab.owner,
        repo: targetTab.repo,
        number: targetTab.number,
        body: draftBody
      })
      if (activeIdentityRef.current !== targetIdentity) return
      setCommentDraftsByKey((prev) => {
        if (prev[targetTab.key] !== commentDraftsByKey[targetTab.key]) return prev
        const next = { ...prev }
        delete next[targetTab.key]
        return next
      })
      notify({ level: 'success', title: t('toast.comment_posted') })
      invalidateIssueCaches(targetTab.key)
      await Promise.all([loadDetail(targetTab, true), loadIssues(true)])
    } catch (err) {
      if (activeIdentityRef.current === targetIdentity) {
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleSelfAssign = async () => {
    const targetTab = activeTab
    const targetDetail = activeDetail
    if (!targetTab || !targetDetail || !issueList?.viewerLogin) return
    const targetIdentity = targetTab.identityKey
    const login = issueList.viewerLogin
    const isAssigned = targetDetail.assignees.some((a) => a.login === login)
    setSubmitting(true)
    try {
      await client.issues.toggleAssignee({
        owner: targetTab.owner,
        repo: targetTab.repo,
        number: targetTab.number,
        login,
        assigned: !isAssigned
      })
      if (activeIdentityRef.current !== targetIdentity) return
      invalidateIssueCaches(targetTab.key)
      await Promise.all([loadDetail(targetTab, true), loadIssues(true)])
    } catch (err) {
      if (activeIdentityRef.current === targetIdentity) {
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleAddLabel = async () => {
    const targetTab = activeTab
    const label = newLabelName.trim()
    if (!targetTab || !label) return
    const targetIdentity = targetTab.identityKey
    setSubmitting(true)
    try {
      await client.issues.toggleLabel({
        owner: targetTab.owner,
        repo: targetTab.repo,
        number: targetTab.number,
        label,
        added: true
      })
      if (activeIdentityRef.current !== targetIdentity) return
      setNewLabelName('')
      setLabelPopoverOpen(false)
      invalidateIssueCaches(targetTab.key)
      await Promise.all([loadDetail(targetTab, true), loadIssues(true)])
    } catch (err) {
      if (activeIdentityRef.current === targetIdentity) {
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleRemoveLabel = async (label: string) => {
    const targetTab = activeTab
    if (!targetTab) return
    const targetIdentity = targetTab.identityKey
    setSubmitting(true)
    try {
      await client.issues.toggleLabel({
        owner: targetTab.owner,
        repo: targetTab.repo,
        number: targetTab.number,
        label,
        added: false
      })
      if (activeIdentityRef.current !== targetIdentity) return
      invalidateIssueCaches(targetTab.key)
      await Promise.all([loadDetail(targetTab, true), loadIssues(true)])
    } catch (err) {
      if (activeIdentityRef.current === targetIdentity) {
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      }
    } finally {
      setSubmitting(false)
    }
  }

  if (auth && (!auth.installed || !auth.authenticated)) {
    return (
      <div className="flex h-full items-center justify-center p-6" data-testid="github-issues-page">
        <div className="w-full max-w-md rounded-xl border border-border bg-card p-5">
          <div className="flex items-start gap-3">
            <Terminal className="mt-0.5 size-5 shrink-0 text-warning" />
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
    const identityKey = activeIdentityRef.current ?? ''
    const key = issueTabKey(identityKey, item.owner, item.repo, item.number)
    const isSelected = key === activeKey
    const visibleLabels = item.labels.slice(0, 3)
    const extraLabels = Math.max(0, item.labels.length - visibleLabels.length)

    return (
      <button
        key={key}
        type="button"
        disabled={!accountKey}
        onClick={() => selectIssue(item)}
        onMouseEnter={() => prefetchIssue.schedule(item)}
        onFocus={() => prefetchIssue.schedule(item)}
        onMouseLeave={prefetchIssue.cancel}
        className={`flex w-full flex-col gap-1.5 rounded-lg px-3 py-2.5 text-left transition-colors ${
          isSelected
            ? 'bg-resource-list-row-selected text-resource-list-row-selected-foreground'
            : 'text-foreground hover:bg-resource-list-row-hover'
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
                  setPreferences((prev) => ({
                    ...prev,
                    selectedLabel: prev.selectedLabel === label.name ? null : label.name
                  }))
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
      <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
        <h1 className="text-sm font-semibold text-foreground">{t('issues.title')}</h1>
        <div className="flex items-center gap-0.5">
          <Tooltip content={t('common.refresh')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              disabled={loadingList}
              aria-label={t('common.refresh')}
              onClick={() => void loadIssues(true)}>
              <RefreshCw className={loadingList ? 'size-3.5 animate-spin' : 'size-3.5'} />
            </Button>
          </Tooltip>
          <Tooltip content={t('issues.toggle_sidebar')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              aria-label={t('issues.toggle_sidebar')}
              onClick={() => setSidebarCollapsed(true)}>
              <PanelLeftClose className="size-4" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* Search + Sort + Cascading Filter + View */}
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
            <Button type="button" variant="outline" size="sm" disabled={!accountKey} className="h-7 gap-1 px-2 text-xs">
              <ArrowDownUp className="size-3" />
              <span>{t(SORT_LABEL_KEYS[sort])}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {(Object.keys(SORT_LABEL_KEYS) as AccountIssueSort[]).map((next) => (
              <DropdownMenuItem key={next} onSelect={() => setPreferences((prev) => ({ ...prev, sort: next }))}>
                {t(SORT_LABEL_KEYS[next])}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="sm" disabled={!accountKey} className="h-7 gap-1 px-2 text-xs">
              <Filter className="size-3" />
              <span>{t('issues.filter_button')}</span>
              {activeFilterCount > 0 && <FilterCountBadge count={activeFilterCount} />}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            <DropdownMenuSub>
              <DropdownMenuSubTrigger className="gap-2 text-xs">
                <CircleDot className="size-3.5 text-muted-foreground" />
                <span className="flex-1">{t('inbox.filter.menu.state')}</span>
                <span className="max-w-20 truncate text-[11px] text-muted-foreground">
                  {t(STATE_FILTER_LABEL_KEYS[stateFilter])}
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-44">
                <DropdownMenuRadioGroup
                  value={stateFilter}
                  onValueChange={(next) =>
                    setPreferences((prev) => ({ ...prev, stateFilter: next as AccountIssueStateFilter }))
                  }>
                  <DropdownMenuRadioItem value="OPEN" className="gap-2 text-xs">
                    <IssueStateIcon state="OPEN" stateReason={null} />
                    <span>{t('inbox.state_filter.OPEN')}</span>
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="CLOSED" className="gap-2 text-xs">
                    <IssueStateIcon state="CLOSED" stateReason={null} />
                    <span>{t('inbox.state_filter.CLOSED')}</span>
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="ALL" className="gap-2 text-xs">
                    <Layers className="size-3.5 text-muted-foreground" />
                    <span>{t('inbox.state_filter.ALL')}</span>
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            <DropdownMenuSub>
              <DropdownMenuSubTrigger className="gap-2 text-xs">
                <Users className="size-3.5 text-muted-foreground" />
                <span className="flex-1">{t('issues.filter.scope_heading')}</span>
                <span className="max-w-20 truncate text-[11px] text-muted-foreground">
                  {t(SCOPE_LABEL_KEYS[scope])}
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-48">
                <DropdownMenuRadioGroup
                  value={scope}
                  onValueChange={(next) => setPreferences((prev) => ({ ...prev, scope: next as AccountIssueScope }))}>
                  {(['involves', 'assigned', 'authored', 'mentioned', 'repo'] as const).map((sc) => (
                    <DropdownMenuRadioItem key={sc} value={sc} className="text-xs">
                      {t(SCOPE_LABEL_KEYS[sc])}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            <DropdownMenuSub>
              <DropdownMenuSubTrigger className="gap-2 text-xs">
                <FolderGit2 className="size-3.5 text-muted-foreground" />
                <span className="flex-1">{t('issues.filter.repo_heading')}</span>
                <span className="max-w-24 truncate text-[11px] text-muted-foreground">
                  {selectedRepo ?? t('issues.all_repos')}
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 w-64 overflow-y-auto">
                <DropdownMenuRadioGroup
                  value={selectedRepo ?? ''}
                  onValueChange={(next) => {
                    setPreferences((prev) => ({
                      ...prev,
                      selectedRepo: next || null,
                      scope: next ? 'repo' : prev.scope
                    }))
                  }}>
                  <DropdownMenuRadioItem value="" className="text-xs">
                    {t('issues.all_repos')}
                  </DropdownMenuRadioItem>
                  {(issueList?.repositories ?? []).map((repoName) => (
                    <DropdownMenuRadioItem key={repoName} value={repoName} className="text-xs">
                      <span className="truncate">{repoName}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs">
              <LayoutList className="size-3" />
              <span>{t(VIEW_LABEL_KEYS[viewMode])}</span>
              <ChevronDown className="size-3 text-muted-foreground" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuRadioGroup value={viewMode} onValueChange={(next) => setViewMode(next as IssueViewMode)}>
              <DropdownMenuRadioItem value="grouped" className="text-xs">
                {t('issues.view.grouped_label')}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="flat" className="text-xs">
                {t('inbox.view.flat_label')}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {selectedLabel && (
        <div className="flex items-center gap-1.5 border-b border-border-subtle px-3 py-1.5 text-xs">
          <Tag className="size-3 text-muted-foreground" />
          <GitHubLabelBadge
            name={selectedLabel}
            color={selectedLabelColor}
            size="sm"
            onRemove={() => setPreferences((prev) => ({ ...prev, selectedLabel: null }))}
            removeAriaLabel={t('common.cancel')}
          />
        </div>
      )}

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-2 p-2">
          {listError && (issueList?.items.length ?? 0) > 0 && (
            <div className="flex items-start justify-between gap-2 rounded-lg border border-error-border bg-error-subtle px-3 py-2 text-xs text-error-subtle-foreground">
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
                  <span className="text-foreground">{group.repoName}</span>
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
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle px-3">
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
            const tabDetail = detailsByKey[tab.key]
            return (
              <GitHubDetailTab
                key={tab.key}
                number={tab.number}
                isActive={tab.key === activeKey}
                closeLabel={t('inbox.close_tab')}
                onSelect={() => setActiveKey(tab.key)}
                onClose={() => closeIssueTab(tab.key)}
                icon={
                  <IssueStateIcon
                    state={tabDetail?.state ?? 'OPEN'}
                    stateReason={tabDetail?.stateReason ?? null}
                    className="size-3 shrink-0"
                  />
                }
              />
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
          <CircleDot className="size-8 text-foreground-tertiary" />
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
            <div className="mx-auto max-w-4xl space-y-5 px-6 py-5">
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
                          : MERGED_TEXT_CLASS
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
                            ? 'border-success-border bg-success-subtle text-success-subtle-foreground hover:bg-success-subtle'
                            : activeDetail.stateReason === 'NOT_PLANNED'
                              ? 'border-border bg-muted text-muted-foreground'
                              : MERGED_BADGE_CLASS
                        }`}>
                        <IssueStateIcon
                          state={activeDetail.state}
                          stateReason={activeDetail.stateReason}
                          className="size-3 shrink-0"
                        />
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
                  aria-expanded={descriptionOpen}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
                  <span>{t('issues.description')}</span>
                  <ChevronRight
                    className={`size-3.5 motion-safe:transition-transform motion-safe:duration-200 ${descriptionOpen ? 'rotate-90' : ''}`}
                  />
                </button>
                {descriptionOpen &&
                  (activeDetail.body.trim() ? (
                    <div className="motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-200">
                      <IssueMarkdownBody content={activeDetail.body} onOpenUrl={openExternalUrl} />
                    </div>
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

          <div className="shrink-0 border-t border-border-subtle bg-background px-6 py-3">
            <div className="mx-auto flex w-full max-w-4xl items-end gap-2 rounded-2xl border border-border bg-composer-surface p-2.5 transition-colors focus-within:border-ring">
              <Textarea.Input
                rows={2}
                value={activeCommentDraft}
                onChange={(e) => {
                  const targetKey = activeTab.key
                  const val = e.target.value
                  setCommentDraftsByKey((prev) => ({ ...prev, [targetKey]: val }))
                }}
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
                disabled={submitting || !activeCommentDraft.trim()}
                aria-label={t('pr.overview.post_comment')}
                className="size-8 shrink-0 rounded-full"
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

import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  LayoutList,
  Loader2,
  MessageSquare,
  MinusCircle,
  RefreshCw,
  Search,
  ShieldCheck,
  Terminal,
  User,
  UserCheck,
  UserX,
  X,
  XCircle
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useHostActions, usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  ScrollArea,
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea
} from '@cherrystudio/ui'

import type {
  AccountPrCategory,
  AccountPrFilter,
  AccountPrSort,
  AccountPrStateFilter,
  AccountPullRequestDetail,
  AccountPullRequestInbox,
  AccountPullRequestItem,
  GhAuthStatus,
  GitHubRpcContract,
  PrMergeMethod,
  PullRequestReviewThread
} from '../server/rpcContract'
import {
  authStatusCache,
  invalidatePrCaches,
  prDetailCache,
  prDetailCacheKey,
  prDiffCache,
  prDiffCacheKey,
  prInboxCache,
  prInboxCacheKey,
  useIntentPrefetch
} from './githubDataCache'
import { PrDetailGhost } from './GitHubDetailGhosts'
import { GitHubPrActionsMenu } from './GitHubPrActionsMenu'
import { GitHubPrCodeTab } from './GitHubPrCodeTab'
import { GitHubPrFiltersMenu } from './GitHubPrFiltersMenu'
import { formatRelativeTime, GitHubLabelBadge, SmallAvatar } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { DEFAULT_PR_CLIENT_FILTERS, extractPrFilterFacets, filterPrItems, type PrClientFilters } from './prFilterLogic'

interface PrTabRef {
  readonly key: string
  readonly owner: string
  readonly repo: string
  readonly number: number
}

function prTabKey(owner: string, repo: string, number: number): string {
  return `${owner}/${repo}#${number}`
}

const PR_MERGE_METHOD_STORAGE_KEY = 'cherry.plugin.github.prMergeMethod.v1'

function readInitialMergeMethod(): PrMergeMethod {
  if (typeof window === 'undefined') return 'squash'
  try {
    const raw = window.localStorage.getItem(PR_MERGE_METHOD_STORAGE_KEY)
    if (raw === 'merge' || raw === 'squash' || raw === 'rebase') return raw
  } catch {
    // Ignore blocked storage.
  }
  return 'squash'
}

function PrStateGlyph({
  state,
  isDraft
}: {
  readonly state: AccountPullRequestItem['state']
  readonly isDraft: boolean
}) {
  if (state === 'MERGED') return <GitMerge className="size-3.5 shrink-0 text-purple-600 dark:text-purple-400" />
  if (state === 'CLOSED') return <GitPullRequestClosed className="size-3.5 shrink-0 text-error" />
  if (isDraft) return <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" />
  return <GitPullRequest className="size-3.5 shrink-0 text-success" />
}

function ChecksGlyph({
  state,
  passed,
  total
}: {
  readonly state: AccountPullRequestItem['checksState']
  readonly passed: number
  readonly total: number
}) {
  if (state === 'NONE' && total === 0) return null
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] tabular-nums text-muted-foreground">
      {state === 'SUCCESS' ? (
        <CheckCircle2 className="size-3 text-success" />
      ) : state === 'FAILURE' ? (
        <XCircle className="size-3 text-error" />
      ) : (
        <Clock className="size-3 text-warning" />
      )}
      {total > 0 && (
        <span>
          {passed}/{total}
        </span>
      )}
    </span>
  )
}

function ReviewDecisionGlyph({ decision }: { readonly decision: AccountPullRequestItem['reviewDecision'] }) {
  if (decision === 'APPROVED') return <UserCheck className="size-3 shrink-0 text-success" />
  if (decision === 'CHANGES_REQUESTED') return <UserX className="size-3 shrink-0 text-error" />
  if (decision === 'REVIEW_REQUIRED') return <User className="size-3 shrink-0 text-warning" />
  return null
}

const CATEGORY_ORDER: readonly AccountPrCategory[] = ['review_requested', 'authored', 'assigned', 'mentioned', 'other']

const SORT_LABEL_KEYS: Record<AccountPrSort, string> = {
  updated: 'inbox.sort.updated',
  created: 'inbox.sort.created',
  comments: 'inbox.sort.comments'
}

const CATEGORY_LABEL_KEYS: Record<AccountPrCategory, string> = {
  review_requested: 'inbox.category.review_requested',
  authored: 'inbox.category.authored',
  assigned: 'inbox.category.assigned',
  mentioned: 'inbox.category.mentioned',
  other: 'inbox.category.other'
}

function mergeKnownRepos(prev: readonly string[], data: AccountPullRequestInbox): readonly string[] {
  const nextSet = new Set(prev)
  let changed = false
  for (const repo of [...(data.repositories ?? []), ...data.items.map((item) => item.nameWithOwner)]) {
    if (repo && !nextSet.has(repo)) {
      nextSet.add(repo)
      changed = true
    }
  }
  return changed ? [...nextSet] : prev
}

const VIEW_LABEL_KEYS: Record<'grouped' | 'flat', string> = {
  grouped: 'inbox.view.grouped',
  flat: 'inbox.view.flat'
}

const MERGE_METHOD_LABEL_KEYS: Record<PrMergeMethod, string> = {
  squash: 'pr.merge.squash',
  merge: 'pr.merge.merge',
  rebase: 'pr.merge.rebase'
}

export function GitHubPrInboxPage() {
  const { t } = usePluginTranslation()
  const { notify, openExternalUrl } = useHostActions()
  const client = usePluginRpcClient<GitHubRpcContract>()

  const [auth, setAuth] = useState<GhAuthStatus | null>(null)
  const [inbox, setInbox] = useState<AccountPullRequestInbox | null>(null)
  const [loadingList, setLoadingList] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const activeCacheKeyRef = useRef('')

  // Left-pane filters
  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [filter, setFilter] = useState<AccountPrFilter>('all')
  const [stateFilter, setStateFilter] = useState<AccountPrStateFilter>('OPEN')
  const [sort, setSort] = useState<AccountPrSort>('updated')
  const [clientFilters, setClientFilters] = useState<PrClientFilters>(DEFAULT_PR_CLIENT_FILTERS)
  const [knownRepos, setKnownRepos] = useState<readonly string[]>([])
  const [viewMode, setViewMode] = useState<'grouped' | 'flat'>('grouped')
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})

  // Right-pane tabs + details
  const [openTabs, setOpenTabs] = useState<readonly PrTabRef[]>([])
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [detailsByKey, setDetailsByKey] = useState<Record<string, AccountPullRequestDetail>>({})
  const [diffsByKey, setDiffsByKey] = useState<Record<string, { readonly diff: string; readonly truncated: boolean }>>(
    {}
  )
  const [loadingDetailKey, setLoadingDetailKey] = useState<string | null>(null)
  const [selectedCommitByKey, setSelectedCommitByKey] = useState<Record<string, string | null>>({})
  const [loadingDiffKey, setLoadingDiffKey] = useState<string | null>(null)
  const [detailTab, setDetailTab] = useState<'overview' | 'activity' | 'code'>('overview')
  const [submitting, setSubmitting] = useState(false)

  // Review / Comment / Merge controls
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)
  const [reviewBody, setReviewBody] = useState('')
  const [newComment, setNewComment] = useState('')
  const [showResolvedThreads, setShowResolvedThreads] = useState(false)
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [mergeMethod, setMergeMethod] = useState<PrMergeMethod>(readInitialMergeMethod)
  const [deleteBranchOnMerge, setDeleteBranchOnMerge] = useState(true)
  const [pendingMergeMethod, setPendingMergeMethod] = useState<PrMergeMethod | null>(null)
  const [copiedCheckout, setCopiedCheckout] = useState(false)

  const updateMergeMethod = useCallback((next: PrMergeMethod) => {
    setMergeMethod(next)
    try {
      window.localStorage.setItem(PR_MERGE_METHOD_STORAGE_KEY, next)
    } catch {
      // Ignore blocked storage.
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchInput.trim()), 260)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  const loadInbox = useCallback(
    async (force = false) => {
      const cacheKey = prInboxCacheKey({
        query: debouncedQuery,
        filter,
        state: stateFilter,
        sort,
        repo: clientFilters.repo,
        author: clientFilters.author,
        labels: clientFilters.labels,
        draft: clientFilters.draft,
        review: clientFilters.review,
        checks: clientFilters.checks,
        limit: 30
      })
      activeCacheKeyRef.current = cacheKey
      setLoadingMore(false)
      const cached = force ? null : prInboxCache.get(cacheKey)
      const authCached = force ? null : authStatusCache.get('default')

      if (cached) {
        setInbox(cached.value)
        setKnownRepos((prev) => mergeKnownRepos(prev, cached.value))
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
        setOpenTabs((prevTabs) => {
          if (prevTabs.length > 0 || cached.value.items.length === 0) return prevTabs
          const first = cached.value.items[0]
          const firstKey = prTabKey(first.owner, first.repo, first.number)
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
          setInbox(null)
          return
        }
        const nextInbox = await prInboxCache.fetch(
          cacheKey,
          () =>
            client.inbox.list({
              query: debouncedQuery || undefined,
              filter,
              state: stateFilter,
              sort,
              repo: clientFilters.repo,
              author: clientFilters.author,
              labels: clientFilters.labels.length > 0 ? [...clientFilters.labels] : undefined,
              draft: clientFilters.draft,
              review: clientFilters.review,
              checks: clientFilters.checks,
              limit: 30,
              force
            }),
          { force, persist: !debouncedQuery }
        )
        setInbox(nextInbox)
        setKnownRepos((prev) => mergeKnownRepos(prev, nextInbox))
        setOpenTabs((prevTabs) => {
          if (prevTabs.length > 0 || nextInbox.items.length === 0) return prevTabs
          const first = nextInbox.items[0]
          const firstKey = prTabKey(first.owner, first.repo, first.number)
          setActiveKey(firstKey)
          return [{ key: firstKey, owner: first.owner, repo: first.repo, number: first.number }]
        })
      } catch (err) {
        setListError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoadingList(false)
      }
    },
    [
      auth,
      client,
      clientFilters.author,
      clientFilters.checks,
      clientFilters.draft,
      clientFilters.labels,
      clientFilters.repo,
      clientFilters.review,
      debouncedQuery,
      filter,
      sort,
      stateFilter
    ]
  )

  const handleLoadMore = useCallback(async () => {
    if (loadingMore || loadingList || !inbox?.hasNextPage || !inbox.endCursor) return
    const activeCursor = inbox.endCursor
    const cacheKey = prInboxCacheKey({
      query: debouncedQuery,
      filter,
      state: stateFilter,
      sort,
      repo: clientFilters.repo,
      author: clientFilters.author,
      labels: clientFilters.labels,
      draft: clientFilters.draft,
      review: clientFilters.review,
      checks: clientFilters.checks,
      limit: 30
    })
    setLoadingMore(true)
    setListError(null)
    try {
      const page = await client.inbox.list({
        query: debouncedQuery || undefined,
        filter,
        state: stateFilter,
        sort,
        repo: clientFilters.repo,
        author: clientFilters.author,
        labels: clientFilters.labels.length > 0 ? [...clientFilters.labels] : undefined,
        draft: clientFilters.draft,
        review: clientFilters.review,
        checks: clientFilters.checks,
        limit: 30,
        cursor: activeCursor
      })
      if (activeCacheKeyRef.current !== cacheKey) return
      const seen = new Set(inbox.items.map((item) => prTabKey(item.owner, item.repo, item.number)))
      const mergedItems = [...inbox.items]
      for (const item of page.items) {
        const key = prTabKey(item.owner, item.repo, item.number)
        if (!seen.has(key)) {
          seen.add(key)
          mergedItems.push(item)
        }
      }
      const merged: AccountPullRequestInbox = {
        ...inbox,
        repositories: [...new Set([...inbox.repositories, ...page.repositories])],
        items: mergedItems,
        totalCount: page.totalCount ?? inbox.totalCount,
        hasNextPage: page.hasNextPage,
        endCursor: page.endCursor
      }
      setInbox(merged)
      prInboxCache.set(cacheKey, merged, { persist: !debouncedQuery })
      setKnownRepos((reposPrev) => mergeKnownRepos(reposPrev, merged))
    } catch (err) {
      setListError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingMore(false)
    }
  }, [
    client,
    clientFilters.author,
    clientFilters.checks,
    clientFilters.draft,
    clientFilters.labels,
    clientFilters.repo,
    clientFilters.review,
    debouncedQuery,
    filter,
    inbox,
    loadingList,
    loadingMore,
    sort,
    stateFilter
  ])

  useEffect(() => {
    void loadInbox()
  }, [loadInbox])

  const loadDetail = useCallback(
    async (tab: PrTabRef, force = false) => {
      const cached = force ? null : prDetailCache.get(tab.key)
      if (cached) {
        setDetailsByKey((prev) => (prev[tab.key] ? prev : { ...prev, [tab.key]: cached.value }))
        if (!cached.isStale) return
      }
      setLoadingDetailKey(tab.key)
      try {
        const detail = await prDetailCache.fetch(
          tab.key,
          async () => {
            const fetched = await client.inbox.detail({
              owner: tab.owner,
              repo: tab.repo,
              number: tab.number,
              force
            })
            if (!fetched) throw new Error(t('inbox.detail_unavailable'))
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

  const loadDiff = useCallback(
    async (tab: PrTabRef, commitOid: string | null = null, force = false) => {
      const diffKey = prDiffCacheKey(tab.owner, tab.repo, tab.number, commitOid)
      const cached = force ? null : prDiffCache.get(diffKey)
      if (cached) {
        setDiffsByKey((prev) => (prev[diffKey] ? prev : { ...prev, [diffKey]: cached.value }))
        if (!cached.isStale) return
      }
      setLoadingDiffKey(diffKey)
      try {
        const res = await prDiffCache.fetch(
          diffKey,
          () =>
            client.inbox.diff({
              owner: tab.owner,
              repo: tab.repo,
              number: tab.number,
              commitOid: commitOid ?? undefined,
              force
            }),
          { force, persist: false }
        )
        setDiffsByKey((prev) => ({ ...prev, [diffKey]: res }))
      } catch (err) {
        if (!cached) {
          notify({
            level: 'error',
            title: t('toast.action_failed'),
            description: err instanceof Error ? err.message : String(err)
          })
        }
      } finally {
        setLoadingDiffKey((cur) => (cur === diffKey ? null : cur))
      }
    },
    [client, notify, t]
  )

  const prefetchPr = useIntentPrefetch<AccountPullRequestItem>((item) => {
    const key = prDetailCacheKey(item.owner, item.repo, item.number)
    const existing = prDetailCache.get(key)
    if (existing && !existing.isStale) return
    void prDetailCache
      .fetch(key, async () => {
        const fetched = await client.inbox.detail({ owner: item.owner, repo: item.repo, number: item.number })
        if (!fetched) throw new Error('PR not found')
        return fetched
      })
      .then((detail) => {
        setDetailsByKey((prev) => (prev[key] ? prev : { ...prev, [key]: detail }))
      })
      .catch(() => {})
  }, 150)

  const activeTab = useMemo(() => openTabs.find((tab) => tab.key === activeKey) ?? null, [activeKey, openTabs])
  const activeDetail = activeKey ? (detailsByKey[activeKey] ?? null) : null
  const activeSeedItem = useMemo(
    () =>
      activeTab
        ? (inbox?.items.find((item) => prTabKey(item.owner, item.repo, item.number) === activeTab.key) ?? null)
        : null,
    [activeTab, inbox?.items]
  )
  const activeCommitOid = activeKey ? (selectedCommitByKey[activeKey] ?? null) : null
  const activeDiffKey = activeKey ? `${activeKey}@${activeCommitOid ?? 'all'}` : null
  const activeDiff = activeDiffKey ? (diffsByKey[activeDiffKey] ?? null) : null

  useEffect(() => {
    if (!activeTab) return
    void loadDetail(activeTab)
  }, [activeTab, loadDetail])

  useEffect(() => {
    if (!activeTab || detailTab !== 'code') return
    void loadDiff(activeTab, activeCommitOid)
  }, [activeCommitOid, activeTab, detailTab, loadDiff])

  const selectPr = (item: AccountPullRequestItem) => {
    const key = prTabKey(item.owner, item.repo, item.number)
    setOpenTabs((prev) =>
      prev.some((tab) => tab.key === key)
        ? prev
        : [...prev, { key, owner: item.owner, repo: item.repo, number: item.number }]
    )
    setActiveKey(key)
  }

  const closePrTab = (key: string) => {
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

  const copyText = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedCheckout(true)
      window.setTimeout(() => setCopiedCheckout(false), 1400)
    } catch {
      notify({ level: 'error', title: t('toast.action_failed') })
    }
  }

  const handleSubmitReview = async (event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES') => {
    if (!activeTab || !activeDetail) return
    setSubmitting(true)
    try {
      await client.inbox.review({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        event,
        body: reviewBody
      })
      notify({ level: 'success', title: t('toast.review_submitted') })
      setReviewBody('')
      setReviewPopoverOpen(false)
      invalidatePrCaches(activeTab.key)
      await Promise.all([loadDetail(activeTab, true), loadInbox(true)])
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
    if (!activeTab || !newComment.trim()) return
    setSubmitting(true)
    try {
      await client.inbox.comment({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        body: newComment.trim()
      })
      setNewComment('')
      notify({ level: 'success', title: t('toast.comment_posted') })
      invalidatePrCaches(activeTab.key)
      await loadDetail(activeTab, true)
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

  const handleReplyThread = async (threadId: string) => {
    if (!activeTab) return
    const body = replyDrafts[threadId]?.trim()
    if (!body) return
    setSubmitting(true)
    try {
      await client.inbox.replyThread({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        threadId,
        body
      })
      setReplyDrafts((prev) => ({ ...prev, [threadId]: '' }))
      invalidatePrCaches(activeTab.key)
      await loadDetail(activeTab, true)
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

  const handleResolveThread = async (thread: PullRequestReviewThread) => {
    if (!activeTab) return
    setSubmitting(true)
    try {
      await client.inbox.resolveThread({ threadId: thread.id, resolved: !thread.isResolved })
      invalidatePrCaches(activeTab.key)
      await loadDetail(activeTab, true)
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

  const handleMerge = async (method: PrMergeMethod) => {
    if (!activeTab || !activeDetail) return
    setSubmitting(true)
    try {
      await client.inbox.merge({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        method,
        deleteBranch: deleteBranchOnMerge,
        headRefName: activeDetail.headRefName
      })
      notify({ level: 'success', title: t('toast.pr_merged', { number: activeDetail.number }) })
      invalidatePrCaches(activeTab.key)
      await Promise.all([loadDetail(activeTab, true), loadInbox(true)])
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

  const handleSetDraft = async (draft: boolean) => {
    if (!activeTab || !activeDetail) return
    setSubmitting(true)
    try {
      await client.inbox.setDraft({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        draft
      })
      notify({
        level: 'success',
        title: t(draft ? 'toast.pr_draft_enabled' : 'toast.pr_ready', { number: activeDetail.number })
      })
      invalidatePrCaches(activeTab.key)
      await Promise.all([loadDetail(activeTab, true), loadInbox(true)])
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

  const handleSetState = async (state: 'OPEN' | 'CLOSED') => {
    if (!activeTab || !activeDetail) return
    setSubmitting(true)
    try {
      await client.inbox.setState({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        state
      })
      notify({
        level: 'success',
        title: t(state === 'CLOSED' ? 'toast.pr_closed' : 'toast.pr_reopened', { number: activeDetail.number })
      })
      invalidatePrCaches(activeTab.key)
      await Promise.all([loadDetail(activeTab, true), loadInbox(true)])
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

  const filterFacets = useMemo(() => extractPrFilterFacets(inbox?.items ?? [], knownRepos), [inbox?.items, knownRepos])
  const filteredItems = useMemo(() => filterPrItems(inbox?.items ?? [], clientFilters), [clientFilters, inbox?.items])

  const groupedSections = useMemo(() => {
    const visibleCategories = filter === 'all' ? CATEGORY_ORDER : ([filter] as const)
    return visibleCategories
      .map((cat) => ({
        category: cat,
        items: filteredItems.filter((item) => item.categories.includes(cat))
      }))
      .filter((section) => section.items.length > 0)
  }, [filter, filteredItems])

  const mergeBlockReason = useMemo(() => {
    if (!activeDetail) return null
    if (activeDetail.isDraft) return t('pr.merge.blocked_draft')
    if (activeDetail.mergeable === 'CONFLICTING' || activeDetail.mergeStateStatus === 'DIRTY') {
      return t('pr.merge.blocked_conflicts')
    }
    if (activeDetail.mergeStateStatus === 'BLOCKED') return t('pr.merge.blocked_status')
    return null
  }, [activeDetail, t])

  const visibleThreads = useMemo(() => {
    if (!activeDetail) return []
    return showResolvedThreads
      ? activeDetail.reviewThreads
      : activeDetail.reviewThreads.filter((thread) => !thread.isResolved)
  }, [activeDetail, showResolvedThreads])

  if (auth && (!auth.installed || !auth.authenticated)) {
    return (
      <div className="flex h-full items-center justify-center p-6" data-testid="github-pr-inbox-page">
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
            <Button type="button" size="sm" disabled={loadingList} onClick={() => void loadInbox(true)}>
              <RefreshCw className={loadingList ? 'size-3.5 animate-spin' : 'size-3.5'} />
              <span>{t('common.recheck')}</span>
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const renderPrCard = (item: AccountPullRequestItem) => {
    const key = prTabKey(item.owner, item.repo, item.number)
    const isSelected = key === activeKey
    const readyToMerge =
      item.state === 'OPEN' &&
      !item.isDraft &&
      item.reviewDecision === 'APPROVED' &&
      item.checksState === 'SUCCESS' &&
      item.mergeable === 'MERGEABLE'

    return (
      <button
        key={key}
        type="button"
        onClick={() => selectPr(item)}
        onMouseEnter={() => prefetchPr.schedule(item)}
        onFocus={() => prefetchPr.schedule(item)}
        onMouseLeave={prefetchPr.cancel}
        className={`flex w-full flex-col gap-1.5 rounded-lg border px-3 py-2.5 text-left transition-colors ${
          isSelected
            ? 'border-border bg-accent/75 text-foreground shadow-2xs'
            : 'border-transparent text-foreground hover:bg-accent/45'
        }`}>
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <PrStateGlyph state={item.state} isDraft={item.isDraft} />
            <span className="shrink-0 font-mono text-xs text-muted-foreground">#{item.number}</span>
            <span className="truncate text-xs font-medium text-foreground">{item.title}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums">
            <ChecksGlyph state={item.checksState} passed={item.checksPassed} total={item.checksTotal} />
            <ReviewDecisionGlyph decision={item.reviewDecision} />
            <span className="text-success">+{item.additions}</span>
            <span className="text-error">−{item.deletions}</span>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <SmallAvatar login={item.author} avatarUrl={item.authorAvatarUrl} size={14} />
            <span className="shrink-0 truncate max-w-24">{item.author}</span>
            <span className="truncate">{item.nameWithOwner}</span>
            {readyToMerge && (
              <Badge
                variant="outline"
                className="h-4 shrink-0 border-success-border bg-success-subtle px-1.5 text-[10px] text-success-subtle-foreground">
                {t('inbox.badge.ready_to_merge')}
              </Badge>
            )}
            {item.isDraft && (
              <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px]">
                {t('pr.state.draft')}
              </Badge>
            )}
            {item.labels.slice(0, 2).map((label) => (
              <GitHubLabelBadge key={label.name} name={label.name} color={label.color} size="xs" />
            ))}
          </div>
          <span className="shrink-0">{formatRelativeTime(item.updatedAt, t)}</span>
        </div>
      </button>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-1 bg-background" data-testid="github-pr-inbox-page">
      <ResizablePanelGroup direction="horizontal" className="min-h-0 flex-1">
        <ResizablePanel
          id="github-pr-list"
          defaultSize="460px"
          minSize="320px"
          maxSize="65%"
          groupResizeBehavior="preserve-pixel-size"
          className="flex min-h-0 min-w-0 flex-col">
          {/* Left pane: Account PR list */}
          <aside className="flex h-full min-h-0 flex-1 flex-col bg-background">
            <div className="flex items-center justify-between gap-2 px-4 pt-3 pb-2">
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-semibold text-foreground">{t('inbox.title')}</h1>
                {inbox?.viewerLogin && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground">
                    <SmallAvatar login={inbox.viewerLogin} avatarUrl={inbox.viewerAvatarUrl} size={14} />
                    <span>@{inbox.viewerLogin}</span>
                  </span>
                )}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                disabled={loadingList}
                aria-label={t('common.refresh')}
                onClick={() => void loadInbox(true)}>
                <RefreshCw className={loadingList ? 'size-3.5 animate-spin' : 'size-3.5'} />
              </Button>
            </div>

            {/* Search + Sort + Cascading Filter + View */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border-subtle px-3 pb-2.5">
              <div className="relative min-w-[120px] flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder={t('inbox.search_placeholder')}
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

              <GitHubPrFiltersMenu
                stateFilter={stateFilter}
                onStateFilterChange={setStateFilter}
                involvementFilter={filter}
                onInvolvementFilterChange={setFilter}
                clientFilters={clientFilters}
                onClientFiltersChange={setClientFilters}
                facets={filterFacets}
                t={t}
              />

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="outline" size="sm" className="h-7 gap-1 px-2 text-xs">
                    <LayoutList className="size-3" />
                    <span>{t(VIEW_LABEL_KEYS[viewMode])}</span>
                    <ChevronDown className="size-3 opacity-60" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => setViewMode('grouped')} className="gap-2">
                    <span
                      className={`size-1.5 rounded-full ${viewMode === 'grouped' ? 'bg-primary' : 'bg-transparent'}`}
                    />
                    <span>{t('inbox.view.grouped_label')}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setViewMode('flat')} className="gap-2">
                    <span
                      className={`size-1.5 rounded-full ${viewMode === 'flat' ? 'bg-primary' : 'bg-transparent'}`}
                    />
                    <span>{t('inbox.view.flat_label')}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {inbox?.totalCount !== undefined && (
              <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle/40 px-3 py-1.5 text-[11px] text-muted-foreground">
                <span className="tabular-nums">
                  {t('inbox.loaded_summary', {
                    loaded: filteredItems.length,
                    total: inbox.totalCount.toLocaleString()
                  })}
                </span>
                <button
                  type="button"
                  onClick={() => setViewMode((v) => (v === 'grouped' ? 'flat' : 'grouped'))}
                  className="font-medium text-primary hover:underline">
                  {viewMode === 'grouped' ? t('inbox.view.flat_label') : t('inbox.view.grouped_label')}
                </button>
              </div>
            )}

            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-2 p-2">
                {listError && (inbox?.items.length ?? 0) > 0 && (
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
                      onClick={() => void loadInbox(true)}>
                      {t('common.refresh')}
                    </Button>
                  </div>
                )}

                {loadingList && !inbox ? (
                  <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" />
                    <span>{t('common.loading')}</span>
                  </div>
                ) : listError && (inbox?.items.length ?? 0) === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                    <AlertTriangle className="size-8 text-warning" />
                    <p className="max-w-sm break-words text-xs leading-relaxed text-muted-foreground">{listError}</p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={loadingList}
                      onClick={() => void loadInbox(true)}>
                      <RefreshCw className={loadingList ? 'size-3.5 animate-spin' : 'size-3.5'} />
                      <span>{t('common.refresh')}</span>
                    </Button>
                  </div>
                ) : filteredItems.length === 0 ? (
                  <div className="py-12 text-center text-xs text-muted-foreground">{t('inbox.empty')}</div>
                ) : viewMode === 'grouped' ? (
                  groupedSections.map((section) => {
                    const collapsed = Boolean(collapsedGroups[section.category])
                    return (
                      <div key={section.category} className="space-y-1">
                        <button
                          type="button"
                          onClick={() => setCollapsedGroups((prev) => ({ ...prev, [section.category]: !collapsed }))}
                          className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground">
                          {collapsed ? <ChevronRight className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                          <span>{t(CATEGORY_LABEL_KEYS[section.category])}</span>
                          <span className="tabular-nums text-[11px]">{section.items.length}</span>
                        </button>
                        {!collapsed && <div className="space-y-0.5">{section.items.map(renderPrCard)}</div>}
                      </div>
                    )
                  })
                ) : (
                  <div className="space-y-0.5">{filteredItems.map(renderPrCard)}</div>
                )}

                {filteredItems.length > 0 && inbox?.hasNextPage && inbox.endCursor && (
                  <div className="flex justify-center pt-1 pb-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1.5 px-3 text-xs"
                      disabled={loadingMore || loadingList}
                      onClick={() => void handleLoadMore()}>
                      {loadingMore && <Loader2 className="size-3 animate-spin" />}
                      <span>{t('inbox.load_more')}</span>
                    </Button>
                  </div>
                )}
              </div>
            </ScrollArea>
          </aside>
        </ResizablePanel>
        <ResizableHandle className="cursor-col-resize" />
        <ResizablePanel id="github-pr-detail" minSize="360px" className="flex min-h-0 min-w-0 flex-col">
          {/* Right pane: Multi-tab PR details */}
          <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background">
            {openTabs.length > 0 && (
              <div className="flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-border-subtle bg-background-subtle/50 px-3">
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
                        <PrStateGlyph state={tabDetail?.state ?? 'OPEN'} isDraft={tabDetail?.isDraft ?? false} />
                        <span className="font-mono">#{tab.number}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={t('common.cancel')}
                        onClick={() => closePrTab(tab.key)}
                        className="rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground">
                        <X className="size-3" />
                      </button>
                    </div>
                  )
                })}
              </div>
            )}

            {!activeTab ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
                <GitPullRequest className="size-8 text-muted-foreground/50" />
                <p>{t('inbox.select_pr_hint')}</p>
              </div>
            ) : !activeDetail && loadingDetailKey === activeTab.key ? (
              <PrDetailGhost seed={activeSeedItem} t={t} />
            ) : !activeDetail ? (
              <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                {t('inbox.detail_unavailable')}
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col">
                {/* PR Header */}
                <div className="space-y-2.5 border-b border-border-subtle px-6 py-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => openExternalUrl(activeDetail.url)}
                      className="inline-flex items-center gap-1 text-xs font-medium hover:underline">
                      <span className="text-muted-foreground">{activeDetail.nameWithOwner}</span>
                      <span
                        className={`inline-flex items-center gap-1 font-mono ${
                          activeDetail.state === 'MERGED'
                            ? 'text-purple-600 dark:text-purple-400'
                            : activeDetail.state === 'CLOSED'
                              ? 'text-error'
                              : 'text-success'
                        }`}>
                        <span>#{activeDetail.number}</span>
                        <ExternalLink className="size-3" />
                      </span>
                    </button>

                    <div className="flex flex-wrap items-center gap-2">
                      {activeDetail.state === 'OPEN' && (
                        <>
                          <Popover open={reviewPopoverOpen} onOpenChange={setReviewPopoverOpen}>
                            <PopoverTrigger asChild>
                              <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs">
                                <ShieldCheck className="size-3.5 text-info" />
                                <span>{t('pr.review.button')}</span>
                              </Button>
                            </PopoverTrigger>
                            <PopoverContent align="end" className="w-80 space-y-2.5 p-3">
                              <div className="text-xs font-medium text-foreground">{t('pr.review.title')}</div>
                              <Textarea.Input
                                rows={3}
                                value={reviewBody}
                                onChange={(e) => setReviewBody(e.target.value)}
                                placeholder={t('pr.review.placeholder')}
                              />
                              <div className="flex flex-wrap items-center justify-end gap-1.5">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={submitting || !reviewBody.trim()}
                                  onClick={() => void handleSubmitReview('COMMENT')}>
                                  {t('pr.review.comment')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="destructive"
                                  disabled={submitting || !reviewBody.trim()}
                                  onClick={() => void handleSubmitReview('REQUEST_CHANGES')}>
                                  {t('pr.review.request_changes')}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={submitting}
                                  onClick={() => void handleSubmitReview('APPROVE')}>
                                  {t('pr.review.approve')}
                                </Button>
                              </div>
                            </PopoverContent>
                          </Popover>

                          {activeDetail.isDraft ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={submitting}
                              onClick={() => void handleSetDraft(false)}
                              className="h-7 gap-1.5 text-xs">
                              <GitPullRequest className="size-3.5 text-success" />
                              <span>{t('pr.actions.mark_ready')}</span>
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              disabled={submitting || Boolean(mergeBlockReason)}
                              title={mergeBlockReason ?? t(MERGE_METHOD_LABEL_KEYS[mergeMethod])}
                              onClick={() => setPendingMergeMethod(mergeMethod)}
                              className="h-7 gap-1.5 bg-info text-xs text-primary-foreground hover:bg-info/90">
                              <GitMerge className="size-3.5" />
                              <span>{t('pr.merge.button')}</span>
                            </Button>
                          )}
                        </>
                      )}

                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs">
                            <GitBranch className="size-3.5" />
                            <span>{t('inbox.checkout')}</span>
                            <ChevronDown className="size-3" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onSelect={() => void copyText(`gh pr checkout ${activeDetail.number}`)}>
                            {t('inbox.copy_checkout_cmd')}
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => void copyText(activeDetail.url)}>
                            {t('inbox.copy_pr_url')}
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => openExternalUrl(activeDetail.url)}>
                            {t('pr.open_in_browser')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>

                      <GitHubPrActionsMenu
                        detail={activeDetail}
                        refreshing={loadingDetailKey === activeTab.key}
                        submitting={submitting}
                        mergeMethod={mergeMethod}
                        deleteBranchOnMerge={deleteBranchOnMerge}
                        onMergeMethodChange={updateMergeMethod}
                        onDeleteBranchChange={setDeleteBranchOnMerge}
                        onRefresh={() => void loadDetail(activeTab, true)}
                        onSetDraft={(draft) => void handleSetDraft(draft)}
                        onSetState={(state) => void handleSetState(state)}
                        onOpenExternal={() => void openExternalUrl(activeDetail.url)}
                        onCopyText={(value) => void copyText(value)}
                        t={t}
                      />
                    </div>
                  </div>

                  <h2 className="text-base font-semibold leading-snug text-foreground">{activeDetail.title}</h2>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                    <div className="flex items-center gap-2">
                      <SmallAvatar login={activeDetail.author} avatarUrl={activeDetail.authorAvatarUrl} size={18} />
                      <span className="font-medium text-foreground">{activeDetail.author}</span>
                      <span>{t('inbox.updated_at', { time: formatRelativeTime(activeDetail.updatedAt, t) })}</span>
                    </div>

                    <button
                      type="button"
                      onClick={() => void copyText(`gh pr checkout ${activeDetail.number}`)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-muted-foreground hover:text-foreground">
                      <span>gh pr checkout {activeDetail.number}</span>
                      {copiedCheckout ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <Badge variant="outline" className="font-mono text-[11px]">
                        {activeDetail.baseRefName}
                      </Badge>
                      {mergeBlockReason && <AlertTriangle className="size-3 text-warning" />}
                      <ArrowLeft className="size-3" />
                      <Badge variant="outline" className="font-mono text-[11px]">
                        {activeDetail.headRefName}
                      </Badge>
                      {mergeBlockReason && <span className="ml-1 text-[11px] text-warning">{mergeBlockReason}</span>}
                    </div>

                    <div className="flex items-center gap-2 text-xs tabular-nums">
                      <span className="text-muted-foreground">
                        {t('pr.changed_files', { count: activeDetail.changedFiles })}
                      </span>
                      <span className="font-mono text-success">+{activeDetail.additions}</span>
                      <span className="font-mono text-error">−{activeDetail.deletions}</span>
                    </div>
                  </div>
                </div>

                {/* 3 Tabs: Overview / Activity / Code */}
                <Tabs
                  value={detailTab}
                  onValueChange={(v) => setDetailTab(v as 'overview' | 'activity' | 'code')}
                  className="flex min-h-0 flex-1 flex-col">
                  <div className="flex items-center justify-between border-b border-border px-6 py-2">
                    <TabsList className="grid w-fit grid-cols-3">
                      <TabsTrigger value="overview" className="px-3 text-xs">
                        {t('pr.tabs.overview')}
                      </TabsTrigger>
                      <TabsTrigger value="activity" className="gap-1 px-3 text-xs">
                        <span>{t('inbox.tabs.activity')}</span>
                        <span className="text-[10px] text-muted-foreground">
                          ({activeDetail.comments.length + activeDetail.reviewThreads.length})
                        </span>
                      </TabsTrigger>
                      <TabsTrigger value="code" className="gap-1 px-3 text-xs">
                        <span>{t('inbox.tabs.code')}</span>
                        <span className="text-[10px] text-muted-foreground">({activeDetail.changedFiles})</span>
                      </TabsTrigger>
                    </TabsList>

                    {activeDetail.checks.length > 0 &&
                      (() => {
                        const passedCount = activeDetail.checks.filter((c) => c.normalizedState === 'SUCCESS').length
                        const hasFailure = activeDetail.checks.some((c) => c.normalizedState === 'FAILURE')
                        const allPassed = passedCount === activeDetail.checks.length
                        const pillCls = allPassed
                          ? 'border-success-border bg-success-subtle text-success-subtle-foreground'
                          : hasFailure
                            ? 'border-error-border bg-error-subtle text-error-subtle-foreground'
                            : 'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
                        return (
                          <div
                            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${pillCls}`}>
                            {allPassed ? (
                              <CheckCircle2 className="size-3.5" />
                            ) : hasFailure ? (
                              <XCircle className="size-3.5" />
                            ) : (
                              <Clock className="size-3.5" />
                            )}
                            <span>
                              {t('inbox.checks_passed_summary', {
                                passed: passedCount,
                                total: activeDetail.checks.length
                              })}
                            </span>
                          </div>
                        )
                      })()}
                  </div>

                  {detailTab === 'code' ? (
                    <TabsContent value="code" className="m-0 flex min-h-0 flex-1 flex-col overflow-hidden">
                      <GitHubPrCodeTab
                        detail={activeDetail}
                        diffData={activeDiff}
                        loadingDiff={loadingDiffKey === activeDiffKey}
                        selectedCommitOid={activeCommitOid}
                        onSelectCommit={(oid) => {
                          if (!activeTab) return
                          setSelectedCommitByKey((prev) => ({ ...prev, [activeTab.key]: oid }))
                        }}
                        replyDrafts={replyDrafts}
                        onReplyDraftChange={(threadId, value) =>
                          setReplyDrafts((prev) => ({ ...prev, [threadId]: value }))
                        }
                        onReplyThread={handleReplyThread}
                        onResolveThread={handleResolveThread}
                        submitting={submitting}
                        onCopyText={(text) => void copyText(text)}
                      />
                    </TabsContent>
                  ) : (
                    <ScrollArea className="min-h-0 flex-1">
                      <div className="p-6">
                        <TabsContent value="overview" className="m-0 space-y-5">
                          {/* Metadata grid */}
                          <div className="grid grid-cols-[96px_1fr] items-start gap-x-2 gap-y-2.5 text-xs">
                            <span className="inline-flex min-h-6 items-center text-muted-foreground">
                              {t('pr.overview.reviews_heading')}
                            </span>
                            <div className="flex flex-wrap items-center gap-2">
                              {activeDetail.reviewers.length === 0 ? (
                                <span className="text-muted-foreground">{t('inbox.none')}</span>
                              ) : (
                                activeDetail.reviewers.map((rev) => {
                                  const stateCls =
                                    rev.state === 'APPROVED'
                                      ? 'bg-success-subtle text-success-subtle-foreground'
                                      : rev.state === 'CHANGES_REQUESTED'
                                        ? 'bg-error-subtle text-error-subtle-foreground'
                                        : 'bg-info-subtle text-info-subtle-foreground'
                                  return (
                                    <span
                                      key={rev.login}
                                      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2 py-0.5 text-xs">
                                      <SmallAvatar login={rev.login} avatarUrl={rev.avatarUrl} size={16} />
                                      <span>{rev.login}</span>
                                      {rev.state && (
                                        <span className={`rounded px-1 py-0.5 text-[10px] font-medium ${stateCls}`}>
                                          {rev.state}
                                        </span>
                                      )}
                                    </span>
                                  )
                                })
                              )}
                            </div>

                            <span className="inline-flex min-h-6 items-center text-muted-foreground">
                              {t('inbox.labels')}
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {activeDetail.labels.length === 0 ? (
                                <span className="text-muted-foreground">{t('inbox.none')}</span>
                              ) : (
                                activeDetail.labels.map((label) => (
                                  <GitHubLabelBadge key={label.name} name={label.name} color={label.color} size="sm" />
                                ))
                              )}
                            </div>
                          </div>

                          <Separator />

                          {/* PR Description */}
                          <div className="rounded-xl border border-border-subtle bg-card p-4 shadow-2xs">
                            {activeDetail.body.trim() ? (
                              <IssueMarkdownBody content={activeDetail.body} onOpenUrl={openExternalUrl} />
                            ) : (
                              <div className="text-xs italic text-muted-foreground">{t('pr.overview.empty_body')}</div>
                            )}
                          </div>

                          {/* Checks Summary */}
                          {activeDetail.checks.length > 0 && (
                            <div className="space-y-2">
                              <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                                {t('pr.tabs.checks')} ({activeDetail.checks.length})
                              </h3>
                              <div className="divide-y divide-border rounded-lg border border-border bg-card">
                                {activeDetail.checks.map((check) => (
                                  <div
                                    key={check.id}
                                    className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                                    <div className="flex min-w-0 items-center gap-2">
                                      {check.normalizedState === 'SUCCESS' ? (
                                        <CheckCircle2 className="size-3.5 shrink-0 text-success" />
                                      ) : check.normalizedState === 'FAILURE' ? (
                                        <XCircle className="size-3.5 shrink-0 text-error" />
                                      ) : check.normalizedState === 'PENDING' ? (
                                        <Loader2 className="size-3.5 shrink-0 animate-spin text-warning" />
                                      ) : (
                                        <MinusCircle className="size-3.5 shrink-0 text-muted-foreground" />
                                      )}
                                      <span className="truncate font-medium text-foreground">{check.name}</span>
                                    </div>
                                    {check.detailsUrl && (
                                      <button
                                        type="button"
                                        onClick={() => openExternalUrl(check.detailsUrl!)}
                                        className="shrink-0 text-muted-foreground hover:text-foreground">
                                        <ExternalLink className="size-3.5" />
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </TabsContent>

                        <TabsContent value="activity" className="m-0 space-y-5">
                          <div className="space-y-3">
                            <div className="flex items-center justify-between">
                              <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                                {t('pr.overview.reviews_heading')} ({activeDetail.reviewThreads.length})
                              </h3>
                              <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                                <Checkbox
                                  checked={showResolvedThreads}
                                  onCheckedChange={(checked) => setShowResolvedThreads(Boolean(checked))}
                                />
                                <span>{t('pr.reviews.show_resolved')}</span>
                              </label>
                            </div>

                            {visibleThreads.length === 0 ? (
                              <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                                {t('pr.reviews.empty')}
                              </div>
                            ) : (
                              visibleThreads.map((thread) => (
                                <div
                                  key={thread.id}
                                  className="space-y-2.5 rounded-lg border border-border bg-card p-3.5 text-xs">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="inline-flex items-center gap-1.5 font-mono text-foreground">
                                      <FileCode2 className="size-3.5 text-muted-foreground" />
                                      <span>{thread.line ? `${thread.path}:${thread.line}` : thread.path}</span>
                                    </span>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      disabled={submitting}
                                      className="h-6 px-2 text-[11px]"
                                      onClick={() => void handleResolveThread(thread)}>
                                      {thread.isResolved ? t('pr.reviews.unresolve') : t('pr.reviews.resolve')}
                                    </Button>
                                  </div>

                                  {thread.comments[0]?.diffHunk && (
                                    <pre className="max-h-36 overflow-auto rounded bg-muted/60 p-2 font-mono text-[11px] text-muted-foreground">
                                      {thread.comments[0].diffHunk}
                                    </pre>
                                  )}

                                  {thread.comments.map((comment) => (
                                    <div key={comment.id} className="rounded bg-muted/40 px-2.5 py-2">
                                      <div className="font-medium text-foreground">@{comment.author}</div>
                                      <p className="mt-0.5 whitespace-pre-wrap [overflow-wrap:anywhere] text-muted-foreground">
                                        {comment.body}
                                      </p>
                                    </div>
                                  ))}

                                  <div className="flex items-center gap-1.5 pt-1">
                                    <Input
                                      className="h-7 text-xs"
                                      value={replyDrafts[thread.id] ?? ''}
                                      onChange={(e) =>
                                        setReplyDrafts((prev) => ({ ...prev, [thread.id]: e.target.value }))
                                      }
                                      placeholder={t('pr.reviews.reply_placeholder')}
                                    />
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      className="h-7 shrink-0"
                                      disabled={submitting || !replyDrafts[thread.id]?.trim()}
                                      onClick={() => void handleReplyThread(thread.id)}>
                                      {t('pr.reviews.reply')}
                                    </Button>
                                  </div>
                                </div>
                              ))
                            )}
                          </div>

                          <Separator />

                          <div className="space-y-3">
                            <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                              {t('pr.overview.comments_heading')} ({activeDetail.comments.length})
                            </h3>

                            {activeDetail.comments.length === 0 ? (
                              <div className="text-xs text-muted-foreground">{t('pr.overview.no_comments')}</div>
                            ) : (
                              activeDetail.comments.map((c) => (
                                <div key={c.id} className="rounded-lg border border-border bg-card p-3 text-xs">
                                  <div className="mb-1 flex items-center justify-between text-muted-foreground">
                                    <span className="font-medium text-foreground">@{c.author}</span>
                                    <span className="text-[11px]">{formatRelativeTime(c.createdAt, t)}</span>
                                  </div>
                                  <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground">
                                    {c.body}
                                  </p>
                                </div>
                              ))
                            )}

                            <div className="space-y-2 pt-2">
                              <Textarea.Input
                                rows={3}
                                value={newComment}
                                onChange={(e) => setNewComment(e.target.value)}
                                placeholder={t('pr.overview.add_comment_placeholder')}
                              />
                              <div className="flex justify-end">
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={submitting || !newComment.trim()}
                                  onClick={() => void handleAddComment()}>
                                  <MessageSquare className="size-3.5" />
                                  <span>{t('pr.overview.post_comment')}</span>
                                </Button>
                              </div>
                            </div>
                          </div>
                        </TabsContent>
                      </div>
                    </ScrollArea>
                  )}
                </Tabs>
              </div>
            )}
          </main>
        </ResizablePanel>
      </ResizablePanelGroup>

      <Dialog
        open={pendingMergeMethod !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) setPendingMergeMethod(null)
        }}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('pr.merge.confirm_title', { number: activeDetail?.number ?? 0 })}</DialogTitle>
            {pendingMergeMethod && (
              <DialogDescription>{t(MERGE_METHOD_LABEL_KEYS[pendingMergeMethod])}</DialogDescription>
            )}
          </DialogHeader>
          <DialogFooter className="gap-2 sm:justify-end">
            <Button type="button" variant="ghost" disabled={submitting} onClick={() => setPendingMergeMethod(null)}>
              {t('pr.merge.cancel')}
            </Button>
            {pendingMergeMethod && (
              <Button
                type="button"
                disabled={submitting}
                onClick={() => {
                  const method = pendingMergeMethod
                  setPendingMergeMethod(null)
                  void handleMerge(method)
                }}>
                {t('pr.merge.button')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

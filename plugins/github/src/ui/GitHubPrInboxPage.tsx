import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Layers,
  LayoutList,
  Loader2,
  RefreshCw,
  Search,
  Terminal,
  User,
  UserCheck,
  UserX,
  X,
  XCircle
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useHostActions, usePersistCache, usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import { useAgentHost } from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
  ScrollArea,
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip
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
  PrReactionContent,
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
import { GitHubPrAgentDrawer } from './GitHubPrAgentDrawer'
import {
  GitHubPrChecksPill,
  GitHubPrChecksSection,
  GitHubPrChecksTab,
  type LoadCheckLogFn
} from './GitHubPrChecksPopover'
import { GitHubPrCodeTab } from './GitHubPrCodeTab'
import { GitHubPrCommentBox, GitHubPrReviewPopover } from './GitHubPrComposer'
import { GitHubPrConversation, ReviewStateBadge } from './GitHubPrConversation'
import { GitHubPrFiltersMenu } from './GitHubPrFiltersMenu'
import { GitHubPrPrimaryAction, GitHubPrUpdateBranch } from './GitHubPrHeaderControls'
import { EditButton, InlineMarkdownEditor, InlineTitleEditor } from './GitHubPrInlineEditors'
import { GitHubPrLabelPicker, GitHubPrReviewerPicker } from './GitHubPrMetaPickers'
import { GitHubPrStackBar, type PrRefTarget } from './GitHubPrStackBar'
import { formatRelativeTime, GitHubLabelBadge, MERGED_TEXT_CLASS, PrStateIcon, SmallAvatar } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { DEFAULT_PR_CLIENT_FILTERS, extractPrFilterFacets, filterPrItems, type PrClientFilters } from './prFilterLogic'
import type { PendingReviewComment } from './prReviewDraftStore'
import { applyReactionToggle, summarizeChecks, toggleMarkdownTask } from './prReviewLogic'
import {
  buildPrStackIndex,
  buildStackedListRows,
  buildStackGroups,
  detailToStackItem,
  getStackForKey,
  type StackedListRow
} from './prStackLogic'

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

const VIEW_LABEL_KEYS: Record<'grouped' | 'stack' | 'flat', string> = {
  grouped: 'inbox.view.grouped',
  stack: 'inbox.view.stack',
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
  const [viewMode, setViewMode] = useState<'grouped' | 'stack' | 'flat'>('grouped')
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
  const [detailTab, setDetailTab] = useState<'overview' | 'activity' | 'code' | 'checks'>('overview')
  const [submitting, setSubmitting] = useState(false)

  // Review / Comment / Merge / Inline editing controls
  const agentHost = useAgentHost()
  const [agentDrawerOpen, setAgentDrawerOpen] = useState(false)
  const [prAgentSessions] = usePersistCache<Record<string, readonly string[]>>('pr_agent_sessions', {})
  const activePrLinkedSessionCount = activeKey ? (prAgentSessions[activeKey]?.length ?? 0) : 0
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [editingBody, setEditingBody] = useState(false)
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [mergeMethod, setMergeMethod] = useState<PrMergeMethod>(readInitialMergeMethod)
  const [deleteBranchOnMerge, setDeleteBranchOnMerge] = useState(true)
  const [copiedCheckout, setCopiedCheckout] = useState(false)

  useEffect(() => {
    setEditingTitle(false)
    setEditingBody(false)
    setReviewPopoverOpen(false)
  }, [activeKey])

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
        const authRes = await authStatusCache.fetch('default', () => client.auth.status({ force }), { force })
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

  const prefetchPr = useIntentPrefetch<PrRefTarget>((item) => {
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

  const openPrRef = useCallback((ref: PrRefTarget) => {
    const key = prTabKey(ref.owner, ref.repo, ref.number)
    setOpenTabs((prev) =>
      prev.some((tab) => tab.key === key)
        ? prev
        : [...prev, { key, owner: ref.owner, repo: ref.repo, number: ref.number }]
    )
    setActiveKey(key)
  }, [])

  const selectPr = (item: AccountPullRequestItem) => openPrRef(item)

  const activeTab = useMemo(() => openTabs.find((tab) => tab.key === activeKey) ?? null, [activeKey, openTabs])
  const activeDetail = activeKey ? (detailsByKey[activeKey] ?? null) : null
  const activeChecksSummary = useMemo(() => summarizeChecks(activeDetail?.checks ?? []), [activeDetail?.checks])
  const loadPrCheckLog = useCallback<LoadCheckLogFn>(
    async (check) => {
      if (!activeTab || !check.runId) {
        throw new Error('Missing workflow run ID')
      }
      return client.pr.checkLog({
        owner: activeTab.owner,
        repo: activeTab.repo,
        runId: check.runId,
        jobId: check.jobId,
        jobName: check.name
      })
    },
    [activeTab, client]
  )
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

  const runMutation = async (
    work: () => Promise<void>,
    opts?: {
      readonly successKey?: string
      readonly successVars?: Record<string, unknown>
      readonly refreshInbox?: boolean
    }
  ): Promise<boolean> => {
    if (!activeTab) return false
    setSubmitting(true)
    try {
      await work()
      if (opts?.successKey) {
        notify({ level: 'success', title: t(opts.successKey, opts.successVars) })
      }
      invalidatePrCaches(activeTab.key)
      await (opts?.refreshInbox
        ? Promise.all([loadDetail(activeTab, true), loadInbox(true)])
        : loadDetail(activeTab, true))
      return true
    } catch (err) {
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
      return false
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmitReview = async (
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES',
    body: string,
    comments: readonly PendingReviewComment[]
  ): Promise<boolean> => {
    if (!activeTab || !activeDetail) return false
    return runMutation(
      () =>
        client.inbox
          .review({
            owner: activeTab.owner,
            repo: activeTab.repo,
            number: activeTab.number,
            event,
            body,
            comments: comments.map((c) => ({
              path: c.path,
              line: c.line,
              side: c.side,
              ...(c.startLine !== undefined ? { startLine: c.startLine, startSide: c.startSide } : {}),
              body: c.body
            })),
            ...(activeDetail.headRefOid ? { commitId: activeDetail.headRefOid } : {})
          })
          .then(() => undefined),
      { successKey: 'toast.review_submitted', refreshInbox: true }
    )
  }

  const handleAddComment = async (body: string): Promise<boolean> => {
    if (!activeTab || !body.trim()) return false
    return runMutation(
      () =>
        client.inbox
          .comment({
            owner: activeTab.owner,
            repo: activeTab.repo,
            number: activeTab.number,
            body: body.trim()
          })
          .then(() => undefined),
      { successKey: 'toast.comment_posted' }
    )
  }

  const handleReplyThread = async (threadId: string) => {
    if (!activeTab) return
    const body = replyDrafts[threadId]?.trim()
    if (!body) return
    const ok = await runMutation(() =>
      client.inbox
        .replyThread({
          owner: activeTab.owner,
          repo: activeTab.repo,
          number: activeTab.number,
          threadId,
          body
        })
        .then(() => undefined)
    )
    if (ok) setReplyDrafts((prev) => ({ ...prev, [threadId]: '' }))
  }

  const handleResolveThread = async (thread: PullRequestReviewThread) => {
    await runMutation(() =>
      client.inbox.resolveThread({ threadId: thread.id, resolved: !thread.isResolved }).then(() => undefined)
    )
  }

  const handleMerge = async (method: PrMergeMethod) => {
    if (!activeTab || !activeDetail) return
    await runMutation(
      () =>
        client.inbox
          .merge({
            owner: activeTab.owner,
            repo: activeTab.repo,
            number: activeTab.number,
            method,
            deleteBranch: !activeDetail.isCrossRepository && deleteBranchOnMerge,
            headRefName: activeDetail.headRefName
          })
          .then(() => undefined),
      { successKey: 'toast.pr_merged', successVars: { number: activeDetail.number }, refreshInbox: true }
    )
  }

  const handleSetDraft = async (draft: boolean) => {
    if (!activeDetail) return
    await runMutation(
      () =>
        client.inbox
          .setDraft({
            owner: activeTab!.owner,
            repo: activeTab!.repo,
            number: activeTab!.number,
            draft
          })
          .then(() => undefined),
      {
        successKey: draft ? 'toast.pr_draft_enabled' : 'toast.pr_ready',
        successVars: { number: activeDetail.number },
        refreshInbox: true
      }
    )
  }

  const handleSetState = async (state: 'OPEN' | 'CLOSED', comment?: string): Promise<boolean> => {
    if (!activeTab || !activeDetail) return false
    return runMutation(
      () =>
        client.inbox
          .setState({
            owner: activeTab.owner,
            repo: activeTab.repo,
            number: activeTab.number,
            state,
            ...(comment ? { comment } : {})
          })
          .then(() => undefined),
      {
        successKey: state === 'CLOSED' ? 'toast.pr_closed' : 'toast.pr_reopened',
        successVars: { number: activeDetail.number },
        refreshInbox: true
      }
    )
  }

  const handleUpdatePr = async (patch: { readonly title?: string; readonly body?: string }): Promise<boolean> => {
    if (!activeTab) return false
    return runMutation(
      () =>
        client.inbox
          .update({
            owner: activeTab.owner,
            repo: activeTab.repo,
            number: activeTab.number,
            ...patch
          })
          .then(() => undefined),
      { refreshInbox: patch.title !== undefined }
    )
  }

  const handleToggleTask = (taskIndex: number, checked: boolean) => {
    if (!activeTab || !activeDetail) return
    const nextBody = toggleMarkdownTask(activeDetail.body, taskIndex, checked)
    if (nextBody === null) return
    const prevDetail = activeDetail
    setDetailsByKey((prev) => ({ ...prev, [activeTab.key]: { ...prevDetail, body: nextBody } }))
    void client.inbox
      .update({ owner: activeTab.owner, repo: activeTab.repo, number: activeTab.number, body: nextBody })
      .then(() => {
        invalidatePrCaches(activeTab.key)
      })
      .catch((err) => {
        setDetailsByKey((prev) => ({ ...prev, [activeTab.key]: prevDetail }))
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      })
  }

  const handleSetReviewer = (login: string, requested: boolean) => {
    if (!activeTab) return
    void runMutation(() =>
      client.inbox
        .setReviewer({ owner: activeTab.owner, repo: activeTab.repo, number: activeTab.number, login, requested })
        .then(() => undefined)
    )
  }

  const handleSetLabel = (label: string, added: boolean) => {
    if (!activeTab) return
    void runMutation(
      () =>
        client.inbox
          .setLabel({ owner: activeTab.owner, repo: activeTab.repo, number: activeTab.number, label, added })
          .then(() => undefined),
      { refreshInbox: true }
    )
  }

  const handleUpdateBranch = (method: 'MERGE' | 'REBASE') => {
    if (!activeTab) return
    void runMutation(
      () =>
        client.inbox
          .updateBranch({ owner: activeTab.owner, repo: activeTab.repo, number: activeTab.number, method })
          .then(() => undefined),
      { successKey: 'pr.branch.updated' }
    )
  }

  const handleSetAutoMerge = (enabled: boolean) => {
    if (!activeTab) return
    void runMutation(
      () =>
        client.inbox
          .setAutoMerge({
            owner: activeTab.owner,
            repo: activeTab.repo,
            number: activeTab.number,
            enabled,
            ...(enabled ? { method: effectiveMergeMethod } : {})
          })
          .then(() => undefined),
      { successKey: enabled ? 'pr.primary.auto_merge_enabled_toast' : 'pr.primary.auto_merge_disabled_toast' }
    )
  }

  const handleRevert = () => {
    if (!activeTab) return
    setSubmitting(true)
    void client.inbox
      .revert({ owner: activeTab.owner, repo: activeTab.repo, number: activeTab.number })
      .then((created) => {
        notify({ level: 'success', title: t('pr.actions.revert_created', { number: created.number }) })
        const key = prTabKey(activeTab.owner, activeTab.repo, created.number)
        setOpenTabs((prev) =>
          prev.some((tab) => tab.key === key)
            ? prev
            : [...prev, { key, owner: activeTab.owner, repo: activeTab.repo, number: created.number }]
        )
        setActiveKey(key)
        invalidatePrCaches()
        void loadInbox(true)
      })
      .catch((err) => {
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      })
      .finally(() => setSubmitting(false))
  }

  const handleDeleteBranch = () => {
    if (!activeTab || !activeDetail) return
    void runMutation(
      () =>
        client.inbox
          .deleteBranch({ owner: activeTab.owner, repo: activeTab.repo, headRefName: activeDetail.headRefName })
          .then(() => undefined),
      { successKey: 'pr.actions.branch_deleted' }
    )
  }

  const handleEditComment = async (commentId: string, kind: 'issue' | 'review', body: string): Promise<boolean> => {
    return runMutation(() => client.inbox.editComment({ commentId, kind, body }).then(() => undefined))
  }

  const handleReact = (subjectId: string, content: PrReactionContent, add: boolean) => {
    if (!activeTab || !activeDetail) return
    const prevDetail = activeDetail
    const nextDetail: AccountPullRequestDetail = {
      ...prevDetail,
      comments: prevDetail.comments.map((c) =>
        c.id === subjectId ? { ...c, reactions: applyReactionToggle(c.reactions, content, add) } : c
      ),
      reviewThreads: prevDetail.reviewThreads.map((th) => ({
        ...th,
        comments: th.comments.map((c) =>
          c.id === subjectId ? { ...c, reactions: applyReactionToggle(c.reactions, content, add) } : c
        )
      }))
    }
    setDetailsByKey((prev) => ({ ...prev, [activeTab.key]: nextDetail }))
    void client.inbox
      .react({ subjectId, content, add })
      .then(() => {
        invalidatePrCaches(activeTab.key)
      })
      .catch((err) => {
        setDetailsByKey((prev) => ({ ...prev, [activeTab.key]: prevDetail }))
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      })
  }

  const handleSetFileViewed = async (path: string, viewed: boolean): Promise<boolean> => {
    if (!activeTab) return false
    try {
      await client.inbox.setFileViewed({
        owner: activeTab.owner,
        repo: activeTab.repo,
        number: activeTab.number,
        path,
        viewed
      })
      invalidatePrCaches(activeTab.key)
      return true
    } catch (err) {
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
      return false
    }
  }

  const filterFacets = useMemo(() => extractPrFilterFacets(inbox?.items ?? [], knownRepos), [inbox?.items, knownRepos])
  const filteredItems = useMemo(() => filterPrItems(inbox?.items ?? [], clientFilters), [clientFilters, inbox?.items])

  const stackIndex = useMemo(() => {
    const map = new Map<string, ReturnType<typeof detailToStackItem>>()
    for (const item of inbox?.items ?? []) {
      map.set(prTabKey(item.owner, item.repo, item.number), item)
    }
    for (const detail of Object.values(detailsByKey)) {
      const key = prTabKey(detail.owner, detail.repo, detail.number)
      if (!map.has(key)) map.set(key, detailToStackItem(detail))
    }
    return buildPrStackIndex([...map.values()])
  }, [detailsByKey, inbox?.items])

  const activeStack = useMemo(() => getStackForKey(stackIndex, activeKey), [activeKey, stackIndex])
  const activeParentNode = useMemo(() => {
    if (!activeKey) return null
    const parentKey = stackIndex.parentByKey.get(activeKey)
    return parentKey ? (stackIndex.nodeByKey.get(parentKey) ?? null) : null
  }, [activeKey, stackIndex])

  const groupedSections = useMemo(() => {
    const visibleCategories = filter === 'all' ? CATEGORY_ORDER : ([filter] as const)
    return visibleCategories
      .map((cat) => {
        const items = filteredItems.filter((item) => item.categories.includes(cat))
        return {
          category: cat,
          items,
          rows: buildStackedListRows(items, stackIndex)
        }
      })
      .filter((section) => section.items.length > 0)
  }, [filter, filteredItems, stackIndex])

  const stackViewGroups = useMemo(() => buildStackGroups(filteredItems, stackIndex), [filteredItems, stackIndex])

  const effectiveMergeMethod: PrMergeMethod = useMemo(() => {
    if (!activeDetail) return mergeMethod
    const allowed = activeDetail.allowedMergeMethods ?? []
    if (allowed.length === 0 || allowed.includes(mergeMethod)) return mergeMethod
    return allowed[0] ?? mergeMethod
  }, [activeDetail, mergeMethod])

  const mergeBlockReason = useMemo(() => {
    if (!activeDetail) return null
    if (activeDetail.isDraft) return t('pr.merge.blocked_draft')
    if (activeDetail.mergeable === 'CONFLICTING' || activeDetail.mergeStateStatus === 'DIRTY') {
      return t('pr.merge.blocked_conflicts')
    }
    if (activeDetail.mergeStateStatus === 'BLOCKED') return t('pr.merge.blocked_status')
    return null
  }, [activeDetail, t])

  if (auth && (!auth.installed || !auth.authenticated)) {
    return (
      <div className="flex h-full items-center justify-center p-6" data-testid="github-pr-inbox-page">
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
            <Button type="button" size="sm" disabled={loadingList} onClick={() => void loadInbox(true)}>
              <RefreshCw className={loadingList ? 'size-3.5 animate-spin' : 'size-3.5'} />
              <span>{t('common.recheck')}</span>
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const renderPrCard = (item: AccountPullRequestItem, rowMeta?: StackedListRow) => {
    const key = prTabKey(item.owner, item.repo, item.number)
    const isSelected = key === activeKey
    const stackNode = stackIndex.nodeByKey.get(key)
    const stackPos = rowMeta?.stackPosition ?? stackNode?.position ?? null
    const stackTotal = rowMeta?.stackTotal ?? stackNode?.total ?? null
    const depth = rowMeta?.depth ?? 0
    const indentPx = Math.min(depth, 3) * 14
    const readyToMerge =
      item.state === 'OPEN' &&
      !item.isDraft &&
      item.reviewDecision === 'APPROVED' &&
      item.checksState === 'SUCCESS' &&
      item.mergeable === 'MERGEABLE'

    return (
      <div key={key} style={indentPx > 0 ? { paddingLeft: `${indentPx}px` } : undefined} className="relative">
        {depth > 0 && (
          <span
            aria-hidden="true"
            style={{ left: `${indentPx - 7}px` }}
            className="absolute top-1.5 bottom-1.5 w-px bg-border"
          />
        )}
        <button
          type="button"
          onClick={() => selectPr(item)}
          onMouseEnter={() => prefetchPr.schedule(item)}
          onFocus={() => prefetchPr.schedule(item)}
          onMouseLeave={prefetchPr.cancel}
          className={`flex w-full flex-col gap-1.5 rounded-lg px-3 py-2.5 text-left transition-colors ${
            isSelected
              ? 'bg-resource-list-row-selected text-resource-list-row-selected-foreground'
              : 'text-foreground hover:bg-resource-list-row-hover'
          }`}>
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <PrStateIcon state={item.state} isDraft={item.isDraft} />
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
              {stackPos && stackTotal && stackTotal > 1 && (
                <Badge
                  variant="outline"
                  className="h-4 shrink-0 gap-0.5 border-info-border bg-info-subtle px-1 font-mono text-[10px] tabular-nums text-info-subtle-foreground">
                  <Layers className="size-2.5" />
                  <span>{t('inbox.stack.badge', { position: stackPos, total: stackTotal })}</span>
                </Badge>
              )}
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
      </div>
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
                  <DropdownMenuItem onSelect={() => setViewMode('stack')} className="gap-2">
                    <span
                      className={`size-1.5 rounded-full ${viewMode === 'stack' ? 'bg-primary' : 'bg-transparent'}`}
                    />
                    <span>{t('inbox.view.stack_label')}</span>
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
              <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle px-3 py-1.5 text-[11px] text-muted-foreground">
                <span className="tabular-nums">
                  {t('inbox.loaded_summary', {
                    loaded: filteredItems.length,
                    total: inbox.totalCount.toLocaleString()
                  })}
                </span>
                <button
                  type="button"
                  onClick={() => setViewMode((v) => (v === 'grouped' ? 'stack' : v === 'stack' ? 'flat' : 'grouped'))}
                  className="font-medium text-link hover:underline">
                  {viewMode === 'grouped'
                    ? t('inbox.view.stack_label')
                    : viewMode === 'stack'
                      ? t('inbox.view.flat_label')
                      : t('inbox.view.grouped_label')}
                </button>
              </div>
            )}

            <ScrollArea className="min-h-0 flex-1">
              <div className="space-y-2 p-2">
                {listError && (inbox?.items.length ?? 0) > 0 && (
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
                          aria-expanded={!collapsed}
                          className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
                          <ChevronRight
                            className={`size-3.5 motion-safe:transition-transform motion-safe:duration-200 ${collapsed ? '' : 'rotate-90'}`}
                          />
                          <span>{t(CATEGORY_LABEL_KEYS[section.category])}</span>
                          <span className="tabular-nums text-[11px]">{section.items.length}</span>
                        </button>
                        {!collapsed && (
                          <div className="space-y-0.5 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-200">
                            {section.rows.map((row) => renderPrCard(row.item, row))}
                          </div>
                        )}
                      </div>
                    )
                  })
                ) : viewMode === 'stack' ? (
                  <>
                    {stackViewGroups.stacks.map((group) => {
                      const groupId = `stack:${group.rootKey}`
                      const collapsed = Boolean(collapsedGroups[groupId])
                      return (
                        <div key={groupId} className="space-y-1">
                          <button
                            type="button"
                            onClick={() => setCollapsedGroups((prev) => ({ ...prev, [groupId]: !collapsed }))}
                            aria-expanded={!collapsed}
                            className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
                            <ChevronRight
                              className={`size-3.5 shrink-0 motion-safe:transition-transform motion-safe:duration-200 ${collapsed ? '' : 'rotate-90'}`}
                            />
                            <Layers className="size-3.5 shrink-0 text-info" />
                            <span className="truncate font-mono text-[11px] text-foreground">{group.baseBranch}</span>
                            <span className="truncate text-[11px]">{group.nameWithOwner}</span>
                            <span className="ml-auto shrink-0 tabular-nums text-[11px]">{group.rows.length}</span>
                          </button>
                          {!collapsed && (
                            <div className="space-y-0.5 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-200">
                              {group.rows.map((row) => renderPrCard(row.item, row))}
                            </div>
                          )}
                        </div>
                      )
                    })}
                    {stackViewGroups.standalone.length > 0 && (
                      <div className="space-y-1">
                        <button
                          type="button"
                          onClick={() =>
                            setCollapsedGroups((prev) => ({ ...prev, 'stack:standalone': !prev['stack:standalone'] }))
                          }
                          aria-expanded={!collapsedGroups['stack:standalone']}
                          className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
                          <ChevronRight
                            className={`size-3.5 shrink-0 motion-safe:transition-transform motion-safe:duration-200 ${collapsedGroups['stack:standalone'] ? '' : 'rotate-90'}`}
                          />
                          <span>{t('inbox.stack.standalone')}</span>
                          <span className="tabular-nums text-[11px]">{stackViewGroups.standalone.length}</span>
                        </button>
                        {!collapsedGroups['stack:standalone'] && (
                          <div className="space-y-0.5 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-200">
                            {stackViewGroups.standalone.map((item) => renderPrCard(item))}
                          </div>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="space-y-0.5">{filteredItems.map((item) => renderPrCard(item))}</div>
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
              <div className="flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-border-subtle bg-background-subtle px-3">
                {openTabs.map((tab) => {
                  const isCurrent = tab.key === activeKey
                  const tabDetail = detailsByKey[tab.key]
                  return (
                    <div
                      key={tab.key}
                      className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                        isCurrent
                          ? 'border-border bg-background font-medium text-foreground shadow-2xs'
                          : 'border-transparent text-muted-foreground hover:bg-accent hover:text-foreground'
                      }`}>
                      <button type="button" onClick={() => setActiveKey(tab.key)} className="flex items-center gap-1.5">
                        <PrStateIcon state={tabDetail?.state ?? 'OPEN'} isDraft={tabDetail?.isDraft ?? false} />
                        <span className="font-mono">#{tab.number}</span>
                      </button>
                      <Tooltip content={t('inbox.close_tab')} asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t('inbox.close_tab')}
                          onClick={() => closePrTab(tab.key)}
                          className="size-4 rounded-sm text-muted-foreground hover:text-foreground">
                          <X className="size-3" />
                        </Button>
                      </Tooltip>
                    </div>
                  )
                })}
              </div>
            )}

            {!activeTab ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
                <GitPullRequest className="size-8 text-foreground-tertiary" />
                <p>{t('inbox.select_pr_hint')}</p>
              </div>
            ) : !activeDetail && loadingDetailKey === activeTab.key ? (
              <PrDetailGhost seed={activeSeedItem} t={t} />
            ) : !activeDetail ? (
              <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                {t('inbox.detail_unavailable')}
              </div>
            ) : (
              <ResizablePanelGroup direction="horizontal" className="min-h-0 flex-1">
                <ResizablePanel
                  id="github-pr-detail-content"
                  minSize="42%"
                  className="relative flex min-h-0 min-w-0 flex-col">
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
                              ? MERGED_TEXT_CLASS
                              : activeDetail.state === 'CLOSED'
                                ? 'text-error'
                                : 'text-success'
                          }`}>
                          <span>#{activeDetail.number}</span>
                          <ExternalLink className="size-3" />
                        </span>
                      </button>

                      <div className="flex flex-wrap items-center gap-2">
                        {agentHost && (
                          <Button
                            type="button"
                            variant={agentDrawerOpen ? 'secondary' : 'outline'}
                            size="sm"
                            aria-pressed={agentDrawerOpen}
                            data-testid="github-pr-agent-toggle"
                            onClick={() => setAgentDrawerOpen((open) => !open)}
                            className="h-7 gap-1.5 text-xs">
                            <Bot className="size-3.5" />
                            <span>{t('pr.agent.button')}</span>
                            {activePrLinkedSessionCount > 0 && (
                              <span
                                data-testid="github-pr-agent-session-count"
                                className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-secondary px-1 text-[10px] font-medium tabular-nums text-secondary-foreground">
                                {activePrLinkedSessionCount}
                              </span>
                            )}
                          </Button>
                        )}
                        <GitHubPrReviewPopover
                          prKey={activeTab.key}
                          open={reviewPopoverOpen}
                          onOpenChange={setReviewPopoverOpen}
                          submitting={submitting}
                          onSubmitReview={handleSubmitReview}
                          t={t}
                        />
                        <GitHubPrPrimaryAction
                          detail={activeDetail}
                          mergeMethod={effectiveMergeMethod}
                          mergeMethodLabel={t(MERGE_METHOD_LABEL_KEYS[effectiveMergeMethod])}
                          mergeBlockReason={mergeBlockReason}
                          submitting={submitting}
                          onReady={() => void handleSetDraft(false)}
                          onMerge={(method) => void handleMerge(method)}
                          onEnableAutoMerge={(method) => {
                            if (!activeTab) return
                            void runMutation(
                              () =>
                                client.inbox
                                  .setAutoMerge({
                                    owner: activeTab.owner,
                                    repo: activeTab.repo,
                                    number: activeTab.number,
                                    enabled: true,
                                    method
                                  })
                                  .then(() => undefined),
                              { successKey: 'pr.primary.auto_merge_enabled_toast' }
                            )
                          }}
                          t={t}
                        />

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
                          mergeMethod={effectiveMergeMethod}
                          deleteBranchOnMerge={deleteBranchOnMerge}
                          onMergeMethodChange={updateMergeMethod}
                          onDeleteBranchChange={setDeleteBranchOnMerge}
                          onRefresh={() => void loadDetail(activeTab, true)}
                          onSetDraft={(draft) => void handleSetDraft(draft)}
                          onSetState={(state) => void handleSetState(state)}
                          onSetAutoMerge={handleSetAutoMerge}
                          onRevert={handleRevert}
                          onDeleteBranch={handleDeleteBranch}
                          onOpenExternal={() => void openExternalUrl(activeDetail.url)}
                          onCopyText={(value) => void copyText(value)}
                          t={t}
                        />
                      </div>
                    </div>

                    {editingTitle ? (
                      <InlineTitleEditor
                        value={activeDetail.title}
                        saving={submitting}
                        ariaLabel={t('pr.edit.title')}
                        onSave={(title) => void handleUpdatePr({ title }).then((ok) => ok && setEditingTitle(false))}
                        onCancel={() => setEditingTitle(false)}
                        t={t}
                      />
                    ) : (
                      <div className="group flex items-start gap-1.5">
                        <h2 className="min-w-0 flex-1 text-base font-semibold leading-snug text-foreground">
                          {activeDetail.title}
                        </h2>
                        {activeDetail.viewerCanUpdate && (
                          <EditButton label={t('pr.edit.title')} onClick={() => setEditingTitle(true)} />
                        )}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <div className="flex items-center gap-2">
                        <SmallAvatar login={activeDetail.author} avatarUrl={activeDetail.authorAvatarUrl} size={18} />
                        <span className="font-medium text-foreground">{activeDetail.author}</span>
                        <span>{t('inbox.updated_at', { time: formatRelativeTime(activeDetail.updatedAt, t) })}</span>
                      </div>

                      <button
                        type="button"
                        aria-label={t('inbox.copy_checkout_cmd')}
                        onClick={() => void copyText(`gh pr checkout ${activeDetail.number}`)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground">
                        <span>gh pr checkout {activeDetail.number}</span>
                        {copiedCheckout ? (
                          <Check className="size-3 text-success motion-safe:animate-in motion-safe:zoom-in-50 motion-safe:fade-in-0 motion-safe:duration-200" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-1.5 text-muted-foreground">
                        {activeParentNode ? (
                          <Tooltip
                            content={t('inbox.stack.open_parent', { number: activeParentNode.item.number })}
                            asChild>
                            <button
                              type="button"
                              onClick={() =>
                                openPrRef({
                                  owner: activeParentNode.item.owner,
                                  repo: activeParentNode.item.repo,
                                  number: activeParentNode.item.number
                                })
                              }
                              onMouseEnter={() =>
                                prefetchPr.schedule({
                                  owner: activeParentNode.item.owner,
                                  repo: activeParentNode.item.repo,
                                  number: activeParentNode.item.number
                                })
                              }
                              className="inline-flex items-center gap-1 rounded-md border border-info-border bg-info-subtle px-2 py-0.5 font-mono text-[11px] text-info-subtle-foreground transition-opacity hover:opacity-85">
                              <span>{activeDetail.baseRefName}</span>
                              <span>#{activeParentNode.item.number}</span>
                            </button>
                          </Tooltip>
                        ) : (
                          <Badge variant="outline" className="font-mono text-[11px]">
                            {activeDetail.baseRefName}
                          </Badge>
                        )}
                        {activeDetail.state === 'OPEN' &&
                          activeDetail.mergeStateStatus === 'BEHIND' &&
                          activeDetail.viewerCanUpdateBranch && (
                            <GitHubPrUpdateBranch
                              baseRefName={activeDetail.baseRefName}
                              submitting={submitting}
                              onUpdate={handleUpdateBranch}
                              t={t}
                            />
                          )}
                        {mergeBlockReason && activeDetail.mergeStateStatus !== 'BEHIND' && (
                          <AlertTriangle className="size-3 text-warning" />
                        )}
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

                  {/* 4 Tabs: Overview / Activity / Checks / Code */}
                  <Tabs
                    value={detailTab}
                    onValueChange={(v) => setDetailTab(v as 'overview' | 'activity' | 'code' | 'checks')}
                    className="flex min-h-0 flex-1 flex-col">
                    <div className="flex items-center justify-between border-b border-border px-6 py-2">
                      <TabsList className="inline-flex w-fit">
                        <TabsTrigger value="overview" className="px-3 text-xs">
                          {t('pr.tabs.overview')}
                        </TabsTrigger>
                        <TabsTrigger value="activity" className="gap-1 px-3 text-xs">
                          <span>{t('inbox.tabs.activity')}</span>
                          <span className="text-[10px] text-muted-foreground">
                            ({activeDetail.comments.length + activeDetail.reviewThreads.length})
                          </span>
                        </TabsTrigger>
                        <TabsTrigger value="checks" className="gap-1.5 px-3 text-xs">
                          <span>{t('pr.tabs.checks')}</span>
                          {activeChecksSummary.failed > 0 ? (
                            <span className="rounded-full bg-error-subtle px-1.5 py-0 text-[10px] font-medium tabular-nums text-error-subtle-foreground">
                              {activeChecksSummary.failed}
                            </span>
                          ) : activeChecksSummary.pending > 0 ? (
                            <span className="rounded-full bg-warning-subtle px-1.5 py-0 text-[10px] font-medium tabular-nums text-warning-subtle-foreground">
                              {activeChecksSummary.pending}
                            </span>
                          ) : (
                            activeChecksSummary.total > 0 && (
                              <span className="text-[10px] text-muted-foreground">({activeChecksSummary.total})</span>
                            )
                          )}
                        </TabsTrigger>
                        <TabsTrigger value="code" className="gap-1 px-3 text-xs">
                          <span>{t('inbox.tabs.code')}</span>
                          <span className="text-[10px] text-muted-foreground">({activeDetail.changedFiles})</span>
                        </TabsTrigger>
                      </TabsList>

                      <GitHubPrChecksPill
                        checks={activeDetail.checks}
                        onOpenUrl={openExternalUrl}
                        onOpenChecksTab={() => setDetailTab('checks')}
                        t={t}
                      />
                    </div>

                    {detailTab === 'code' ? (
                      <TabsContent value="code" className="m-0 flex min-h-0 flex-1 flex-col overflow-hidden">
                        <GitHubPrCodeTab
                          prKey={activeTab.key}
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
                          onEditComment={handleEditComment}
                          onReact={handleReact}
                          onSetFileViewed={handleSetFileViewed}
                          onOpenReviewComposer={() => setReviewPopoverOpen(true)}
                          onOpenUrl={openExternalUrl}
                          submitting={submitting}
                          onCopyText={(text) => void copyText(text)}
                        />
                      </TabsContent>
                    ) : (
                      <ScrollArea className="min-h-0 flex-1">
                        <div className="p-6">
                          <TabsContent value="overview" className="m-0 space-y-5">
                            {activeStack && activeKey && (
                              <GitHubPrStackBar
                                stack={activeStack}
                                activeKey={activeKey}
                                parentPr={activeParentNode?.item ?? null}
                                onSelectPr={openPrRef}
                                onPrefetchPr={prefetchPr.schedule}
                                t={t}
                              />
                            )}
                            {/* Metadata grid */}
                            <div className="grid grid-cols-[96px_1fr] items-start gap-x-2 gap-y-2.5 text-xs">
                              <span className="inline-flex min-h-6 items-center text-muted-foreground">
                                {t('pr.overview.reviews_heading')}
                              </span>
                              <div className="flex flex-wrap items-center gap-2">
                                {activeDetail.reviewers.length === 0 ? (
                                  <span className="text-muted-foreground">{t('inbox.none')}</span>
                                ) : (
                                  activeDetail.reviewers.map((rev) => (
                                    <span
                                      key={rev.login}
                                      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2 py-0.5 text-xs">
                                      <SmallAvatar login={rev.login} avatarUrl={rev.avatarUrl} size={16} />
                                      <span>{rev.login}</span>
                                      {rev.state && <ReviewStateBadge state={rev.state} t={t} />}
                                    </span>
                                  ))
                                )}
                                {activeDetail.viewerCanWrite && (
                                  <GitHubPrReviewerPicker
                                    owner={activeTab.owner}
                                    repo={activeTab.repo}
                                    selected={activeDetail.reviewers.map((r) => r.login)}
                                    disabled={submitting}
                                    onToggle={handleSetReviewer}
                                    t={t}
                                  />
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
                                    <GitHubLabelBadge
                                      key={label.name}
                                      name={label.name}
                                      color={label.color}
                                      size="sm"
                                    />
                                  ))
                                )}
                                {activeDetail.viewerCanWrite && (
                                  <GitHubPrLabelPicker
                                    owner={activeTab.owner}
                                    repo={activeTab.repo}
                                    selected={activeDetail.labels.map((l) => l.name)}
                                    disabled={submitting}
                                    onToggle={handleSetLabel}
                                    t={t}
                                  />
                                )}
                              </div>
                            </div>

                            <Separator />

                            {/* CI Checks Summary (failing/running expanded above description) */}
                            <GitHubPrChecksSection
                              key={activeTab.key}
                              checks={activeDetail.checks}
                              onOpenUrl={openExternalUrl}
                              onOpenChecksTab={() => setDetailTab('checks')}
                              onLoadCheckLog={loadPrCheckLog}
                              onCopyText={(text) => void copyText(text)}
                              t={t}
                            />

                            {/* PR Description */}
                            <div className="group rounded-xl border border-border-subtle bg-card p-4 shadow-2xs">
                              {editingBody ? (
                                <InlineMarkdownEditor
                                  allowEmpty
                                  value={activeDetail.body}
                                  saving={submitting}
                                  ariaLabel={t('pr.edit.description')}
                                  placeholder={t('pr.overview.empty_body')}
                                  onSave={(body) =>
                                    void handleUpdatePr({ body }).then((ok) => ok && setEditingBody(false))
                                  }
                                  onCancel={() => setEditingBody(false)}
                                  t={t}
                                />
                              ) : (
                                <div className="flex items-start gap-1.5">
                                  <div className="min-w-0 flex-1">
                                    {activeDetail.body.trim() ? (
                                      <IssueMarkdownBody
                                        content={activeDetail.body}
                                        onOpenUrl={openExternalUrl}
                                        onOpenPr={openPrRef}
                                        onToggleTask={activeDetail.viewerCanUpdate ? handleToggleTask : undefined}
                                      />
                                    ) : (
                                      <div className="text-xs italic text-muted-foreground">
                                        {t('pr.overview.empty_body')}
                                      </div>
                                    )}
                                  </div>
                                  {activeDetail.viewerCanUpdate && (
                                    <EditButton label={t('pr.edit.description')} onClick={() => setEditingBody(true)} />
                                  )}
                                </div>
                              )}
                            </div>
                          </TabsContent>

                          <TabsContent value="activity" className="m-0 space-y-5">
                            <GitHubPrConversation
                              detail={activeDetail}
                              submitting={submitting}
                              replyDrafts={replyDrafts}
                              onReplyDraftChange={(threadId, value) =>
                                setReplyDrafts((prev) => ({ ...prev, [threadId]: value }))
                              }
                              onReplyThread={handleReplyThread}
                              onResolveThread={handleResolveThread}
                              onEditComment={handleEditComment}
                              onReact={handleReact}
                              onOpenUrl={openExternalUrl}
                              onOpenPr={openPrRef}
                              t={t}
                            />
                            <GitHubPrCommentBox
                              detail={activeDetail}
                              submitting={submitting}
                              onAddComment={handleAddComment}
                              onSetStateWithComment={handleSetState}
                              t={t}
                            />
                          </TabsContent>

                          <TabsContent value="checks" className="m-0">
                            <GitHubPrChecksTab
                              key={activeTab.key}
                              checks={activeDetail.checks}
                              refreshing={loadingDetailKey === activeTab.key}
                              onRefresh={() => void loadDetail(activeTab, true)}
                              onOpenUrl={openExternalUrl}
                              onLoadCheckLog={loadPrCheckLog}
                              onCopyText={(text) => void copyText(text)}
                              t={t}
                            />
                          </TabsContent>
                        </div>
                      </ScrollArea>
                    )}
                  </Tabs>
                </ResizablePanel>

                {agentDrawerOpen && agentHost && (
                  <>
                    <ResizableHandle className="cursor-col-resize" />
                    <ResizablePanel
                      id="github-pr-agent-panel"
                      defaultSize="420px"
                      minSize="320px"
                      maxSize="58%"
                      groupResizeBehavior="preserve-pixel-size"
                      className="flex min-h-0 min-w-0 flex-col border-l border-border-subtle">
                      <div className="flex min-h-0 flex-1 flex-col motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-right-4 motion-safe:duration-200 motion-safe:ease-out">
                        <GitHubPrAgentDrawer
                          prKey={activeTab.key}
                          owner={activeTab.owner}
                          repo={activeTab.repo}
                          detail={activeDetail}
                          onClose={() => setAgentDrawerOpen(false)}
                        />
                      </div>
                    </ResizablePanel>
                  </>
                )}
              </ResizablePanelGroup>
            )}
          </main>
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}

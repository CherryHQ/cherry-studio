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
  XCircle
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  useAgent,
  usePersistCache,
  usePluginEvent,
  usePluginRpcClient,
  usePluginTranslation,
  useWindow
} from '@cherrystudio/plugin-sdk/ui'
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

import { githubEvents } from '../events'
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
  getGitHubIdentityKey,
  getGitHubPrResetGeneration,
  getLastGitHubIdentityKey,
  invalidatePrCaches,
  prDetailCache,
  prDetailCacheKey,
  prDiffCache,
  prInboxCache,
  prInboxCacheKey,
  prRevisionCacheKey,
  subscribeGitHubCacheCleared,
  subscribeGitHubPrCacheReset,
  syncGitHubIdentity,
  useIntentPrefetch,
  useLoadGitHubListOnEntry
} from './githubDataCache'
import { PrDetailGhost } from './GitHubDetailGhosts'
import { GitHubPrActionsMenu } from './GitHubPrActionsMenu'
import { GitHubPrAgentDrawer } from './GitHubPrAgentDrawer'
import { GitHubPrArtifactsTab } from './GitHubPrArtifactsTab'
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
import {
  formatRelativeTime,
  GitHubDetailTab,
  GitHubLabelBadge,
  MERGED_TEXT_CLASS,
  PrStateIcon,
  SmallAvatar
} from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { DEFAULT_PR_CLIENT_FILTERS, extractPrFilterFacets, filterPrItems, type PrClientFilters } from './prFilterLogic'
import type { PendingReviewComment } from './prReviewDraftStore'
import {
  applyReactionToggle,
  canBypassMergeRequirements,
  resolveMergeBlock,
  summarizeChecks,
  toggleMarkdownTaskAtOffset
} from './prReviewLogic'
import {
  prStackKey,
  buildPrStackIndex,
  buildStackedListRows,
  buildStackGroups,
  detailToStackItem,
  getStackForKey,
  type StackedListRow
} from './prStackLogic'

const FULL_OID_RE = /^[0-9a-f]{40}$/i

function isValidFullOid(oid: string | undefined | null): oid is string {
  return Boolean(oid && FULL_OID_RE.test(oid))
}

interface PrTabRef {
  readonly key: string
  readonly identityKey: string
  readonly owner: string
  readonly repo: string
  readonly number: number
}

interface DisplayedInbox {
  readonly key: string
  readonly value: AccountPullRequestInbox
}

function prTabKey(identityKey: string, owner: string, repo: string, number: number): string {
  return prDetailCacheKey(identityKey, owner, repo, number)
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

type PrInboxViewMode = 'grouped' | 'stack' | 'flat'

interface PrQueryPreferences {
  readonly filter: AccountPrFilter
  readonly stateFilter: AccountPrStateFilter
  readonly sort: AccountPrSort
  readonly clientFilters: PrClientFilters
}

const DEFAULT_PR_QUERY_PREFERENCES: PrQueryPreferences = {
  filter: 'all',
  stateFilter: 'OPEN',
  sort: 'updated',
  clientFilters: DEFAULT_PR_CLIENT_FILTERS
}
const EMPTY_PR_PREFERENCES_BY_ACCOUNT: Readonly<Record<string, PrQueryPreferences>> = {}

const VIEW_LABEL_KEYS: Record<PrInboxViewMode, string> = {
  grouped: 'inbox.view.grouped',
  stack: 'inbox.view.stack',
  flat: 'inbox.view.flat'
}

function mergePrInboxPage(
  inbox: AccountPullRequestInbox,
  page: AccountPullRequestInbox,
  identityKey: string
): AccountPullRequestInbox {
  const items = [...inbox.items]
  const seen = new Set(items.map((item) => prTabKey(identityKey, item.owner, item.repo, item.number)))
  for (const item of page.items) {
    const key = prTabKey(identityKey, item.owner, item.repo, item.number)
    if (!seen.has(key)) {
      seen.add(key)
      items.push(item)
    }
  }
  const partialFailures = [...(inbox.partialFailures ?? []), ...(page.partialFailures ?? [])]
  return {
    ...inbox,
    repositories: [...new Set([...inbox.repositories, ...page.repositories])],
    items,
    totalCount: page.totalCount ?? inbox.totalCount,
    hasNextPage: page.hasNextPage,
    endCursor: page.endCursor,
    ...(partialFailures.length > 0 ? { partialFailures } : {})
  }
}

const MERGE_METHOD_LABEL_KEYS: Record<PrMergeMethod, string> = {
  squash: 'pr.merge.squash',
  merge: 'pr.merge.merge',
  rebase: 'pr.merge.rebase'
}

export function GitHubPrInboxPage() {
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
  const accountKey = getGitHubIdentityKey(auth)
  const [queryPreferencesReady, setQueryPreferencesReady] = useState(false)
  const [displayedInbox, setDisplayedInbox] = useState<DisplayedInbox | null>(null)
  const inbox = displayedInbox?.value ?? null
  const [loadingList, setLoadingList] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [listError, setListError] = useState<string | null>(null)
  const activeCacheKeyRef = useRef('')
  const activeIdentityRef = useRef<string | null>(null)
  const needsAccountCheck = useRef(true)
  const listLoadSeqRef = useRef(0)
  const latestBodyByKeyRef = useRef<Record<string, string>>({})
  const pendingBodyByKeyRef = useRef<Record<string, string>>({})
  const inFlightBodyWriteRef = useRef<Set<string>>(new Set())

  // Left-pane filters
  const [searchInput, setSearchInput] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [preferencesByAccount, setPreferencesByAccount] = usePersistCache(
    'pr_query_preferences',
    EMPTY_PR_PREFERENCES_BY_ACCOUNT
  )
  const [viewMode, setViewMode] = usePersistCache<PrInboxViewMode>('pr_list_view_mode', 'grouped')
  const preferencesFor = useCallback(
    (identityKey: string | null) =>
      (identityKey ? preferencesByAccount[identityKey] : undefined) ?? DEFAULT_PR_QUERY_PREFERENCES,
    [preferencesByAccount]
  )
  const { filter, stateFilter, sort, clientFilters } = preferencesFor(accountKey ?? getLastGitHubIdentityKey())
  const setPreferences = (changes: Partial<PrQueryPreferences>) => {
    if (!accountKey || !queryPreferencesReady) return
    setPreferencesByAccount((prev) => ({
      ...prev,
      [accountKey]: { ...(prev[accountKey] ?? DEFAULT_PR_QUERY_PREFERENCES), ...changes }
    }))
  }
  const [appliedServerLabels, setAppliedServerLabels] = useState<readonly string[]>([])
  const [knownRepos, setKnownRepos] = useState<readonly string[]>([])
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})

  // Right-pane tabs + details
  const [openTabs, setOpenTabs] = useState<readonly PrTabRef[]>([])
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [detailsByKey, setDetailsByKey] = useState<Record<string, AccountPullRequestDetail>>({})
  const [diffsByKey, setDiffsByKey] = useState<
    Record<string, { readonly diff: string; readonly truncated: boolean; readonly commitOid?: string }>
  >({})
  const [loadingDetailKey, setLoadingDetailKey] = useState<string | null>(null)
  const [selectedCommitByKey, setSelectedCommitByKey] = useState<Record<string, string | null>>({})
  const [loadingDiffKey, setLoadingDiffKey] = useState<string | null>(null)
  const [detailTab, setDetailTab] = useState<'overview' | 'activity' | 'code' | 'checks' | 'artifacts'>('overview')
  const [submitting, setSubmitting] = useState(false)

  // Review / Comment / Merge / Inline editing controls
  const agentApi = useAgent()
  const [agentDrawerOpen, setAgentDrawerOpen] = useState(false)
  const [prAgentSessions] = usePersistCache<Record<string, readonly string[]>>('pr_agent_sessions', {})
  const activePrLinkedSessionCount = activeKey ? (prAgentSessions[activeKey]?.length ?? 0) : 0
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)
  const [editingTitle, setEditingTitle] = useState(false)
  const [editingBody, setEditingBody] = useState(false)
  const [commentDraftsByKey, setCommentDraftsByKey] = useState<Record<string, string>>({})
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})
  const [rawMergeMethod, setRawMergeMethod] = usePersistCache<PrMergeMethod>('prMergeMethod', 'squash')
  const mergeMethod: PrMergeMethod =
    rawMergeMethod === 'merge' || rawMergeMethod === 'squash' || rawMergeMethod === 'rebase' ? rawMergeMethod : 'squash'
  const [deleteBranchOnMerge, setDeleteBranchOnMerge] = useState(true)
  const [copiedCheckout, setCopiedCheckout] = useState(false)

  const accountGeneration = useRef(getGitHubPrResetGeneration())
  const resetPerAccountState = useCallback(() => {
    accountGeneration.current = getGitHubPrResetGeneration()
    activeCacheKeyRef.current = ''
    latestBodyByKeyRef.current = {}
    pendingBodyByKeyRef.current = {}
    inFlightBodyWriteRef.current.clear()
    setDisplayedInbox(null)
    setKnownRepos([])
    setAppliedServerLabels([])
    setOpenTabs([])
    setActiveKey(null)
    setDetailsByKey({})
    setDiffsByKey({})
    setSelectedCommitByKey({})
    setCommentDraftsByKey({})
    setReplyDrafts({})
  }, [])

  useEffect(() => subscribeGitHubPrCacheReset(resetPerAccountState), [resetPerAccountState])

  useEffect(() => {
    return subscribeGitHubCacheCleared(() => {
      listLoadSeqRef.current += 1
      activeIdentityRef.current = null
      needsAccountCheck.current = true
      setAuth(null)
      setQueryPreferencesReady(false)
      setListError(null)
      setLoadingList(false)
      setLoadingMore(false)
      setLoadingDetailKey(null)
      setLoadingDiffKey(null)
    })
  }, [])

  useEffect(() => {
    setEditingTitle(false)
    setEditingBody(false)
    setReviewPopoverOpen(false)
  }, [activeKey])

  const updateMergeMethod = useCallback(
    (next: PrMergeMethod) => {
      setRawMergeMethod(next)
    },
    [setRawMergeMethod]
  )

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchInput.trim()), 260)
    return () => window.clearTimeout(timer)
  }, [searchInput])

  const getListQuery = useCallback(
    (identityKey: string | null) => {
      const { filter, stateFilter, sort, clientFilters } = preferencesFor(identityKey)
      return { query: debouncedQuery, filter, state: stateFilter, sort, ...clientFilters, limit: 30 }
    },
    [debouncedQuery, preferencesFor]
  )
  const loadPage = useCallback(
    (listQuery: ReturnType<typeof getListQuery>, cursor?: string, force?: boolean) =>
      client.inbox.list({
        ...listQuery,
        query: listQuery.query || undefined,
        labels: listQuery.labels.length > 0 ? [...listQuery.labels] : undefined,
        cursor,
        force
      }),
    [client]
  )

  const loadErrorMessage = t('toast.action_failed')
  const loadInbox = useCallback(
    async (force = false, revalidate = false, displayed?: DisplayedInbox | null) => {
      const seq = ++listLoadSeqRef.current
      if (force || revalidate) needsAccountCheck.current = true
      const confirmAccount = needsAccountCheck.current
      const refresh = force || revalidate || confirmAccount
      setLoadingMore(false)

      const getCacheKey = (identityKey: string, query = getListQuery(identityKey)) =>
        prInboxCacheKey({ ...query, identityKey })
      // Don't reuse a preview after a reset while the inbox was hidden.
      const cachedIdentity =
        revalidate && accountGeneration.current === getGitHubPrResetGeneration() ? getLastGitHubIdentityKey() : null
      if (revalidate && activeIdentityRef.current !== null && activeIdentityRef.current !== cachedIdentity) {
        activeIdentityRef.current = null
        setAuth(null)
        resetPerAccountState()
      }
      const previewKey = cachedIdentity ? getCacheKey(cachedIdentity) : null
      const activeSnapshot = previewKey && displayed?.key === previewKey ? displayed : null
      if (cachedIdentity && previewKey && !activeSnapshot) {
        const preview = prInboxCache.get(previewKey)
        if (preview) {
          activeIdentityRef.current = cachedIdentity
          setDisplayedInbox({ key: previewKey, value: preview.value })
          setAppliedServerLabels(getListQuery(cachedIdentity).labels)
          setKnownRepos((prev) => mergeKnownRepos(prev, preview.value))
        }
      }

      const authCached = confirmAccount ? null : authStatusCache.get('default')
      const useWarmAuth = authCached && !authCached.isStale
      if (useWarmAuth) {
        const cachedAuth = authCached.value
        const cachedIdentity = syncGitHubIdentity(cachedAuth)
        if (activeIdentityRef.current !== null && activeIdentityRef.current !== cachedIdentity) {
          resetPerAccountState()
        }
        activeIdentityRef.current = cachedIdentity
        setAuth(cachedAuth)

        if (!cachedAuth.installed || !cachedAuth.authenticated || !cachedIdentity) {
          activeCacheKeyRef.current = ''
          setDisplayedInbox(null)
          setListError(null)
          setLoadingList(false)
          return
        }
        setQueryPreferencesReady(true)

        const warmKey = getCacheKey(cachedIdentity)
        activeCacheKeyRef.current = warmKey
        const warmInbox = prInboxCache.get(warmKey)
        if (warmInbox) {
          setDisplayedInbox({ key: warmKey, value: warmInbox.value })
          setAppliedServerLabels(getListQuery(cachedIdentity).labels)
          setKnownRepos((prev) => mergeKnownRepos(prev, warmInbox.value))
          setOpenTabs((prevTabs) => {
            if (prevTabs.length > 0 || warmInbox.value.items.length === 0) return prevTabs
            const first = warmInbox.value.items[0]
            const firstKey = prTabKey(cachedIdentity, first.owner, first.repo, first.number)
            setActiveKey(firstKey)
            return [
              {
                key: firstKey,
                identityKey: cachedIdentity,
                owner: first.owner,
                repo: first.repo,
                number: first.number
              }
            ]
          })
          if (!warmInbox.isStale) {
            setListError(null)
            setLoadingList(false)
            return
          }
        }
      }

      setLoadingList(true)
      setListError(null)
      if (!useWarmAuth) setQueryPreferencesReady(false)
      let accountVerified = false
      try {
        const displayedIdentity = activeIdentityRef.current ?? cachedIdentity
        const authRes = await authStatusCache.fetch('default', () => client.auth.status({ force: confirmAccount }), {
          force: confirmAccount,
          shouldCache: () => listLoadSeqRef.current === seq
        })
        if (listLoadSeqRef.current !== seq) return
        let identityKey = syncGitHubIdentity(authRes)
        if (displayedIdentity !== null && displayedIdentity !== identityKey) {
          resetPerAccountState()
        }
        activeIdentityRef.current = identityKey
        setAuth(authRes)
        if (!authRes.installed || !authRes.authenticated || !identityKey) {
          activeCacheKeyRef.current = ''
          setDisplayedInbox(null)
          return
        }
        accountVerified = true

        let query = getListQuery(identityKey)
        let cacheKey = getCacheKey(identityKey, query)
        activeCacheKeyRef.current = cacheKey

        const staleSnapshot = force ? null : prInboxCache.get(cacheKey)
        const currentSnapshot = cacheKey === activeSnapshot?.key ? activeSnapshot.value : null
        if (
          !currentSnapshot &&
          staleSnapshot &&
          (!useWarmAuth || getGitHubIdentityKey(authCached.value) !== identityKey)
        ) {
          setDisplayedInbox({ key: cacheKey, value: staleSnapshot.value })
          setAppliedServerLabels(query.labels)
          setKnownRepos((prev) => mergeKnownRepos(prev, staleSnapshot.value))
        }

        const previousInbox = currentSnapshot ?? staleSnapshot?.value
        const loadedCount = revalidate ? (previousInbox?.items.length ?? 0) : 0
        const queryIdentity = identityKey
        const confirmViewer = (username: string) => {
          const nextAuth = { ...authRes, username }
          const nextIdentity = syncGitHubIdentity(nextAuth)
          if (nextIdentity && nextIdentity !== activeIdentityRef.current) {
            resetPerAccountState()
            activeIdentityRef.current = nextIdentity
            authStatusCache.delete('default')
            setAuth(nextAuth)
          }
          return nextIdentity
        }
        let nextInbox = await prInboxCache.fetch(
          cacheKey,
          async () => {
            let result = await loadPage(query, undefined, refresh)
            const cursors = new Set<string>()
            while (
              listLoadSeqRef.current === seq &&
              result.items.length < loadedCount &&
              result.hasNextPage &&
              result.endCursor &&
              !result.partialFailures?.length &&
              (!result.viewerLogin || result.viewerLogin.toLowerCase() === authRes.username?.toLowerCase())
            ) {
              if (cursors.has(result.endCursor)) throw new Error(loadErrorMessage)
              cursors.add(result.endCursor)
              const page = await loadPage(query, result.endCursor, refresh)
              if (page.viewerLogin && page.viewerLogin.toLowerCase() !== authRes.username?.toLowerCase()) {
                if (listLoadSeqRef.current === seq) confirmViewer(page.viewerLogin)
                throw new Error(loadErrorMessage)
              }
              result = mergePrInboxPage(result, page, queryIdentity)
            }
            return result
          },
          {
            force: refresh,
            shouldCache: (val) =>
              listLoadSeqRef.current === seq &&
              !val.partialFailures?.length &&
              (!val.viewerLogin || val.viewerLogin.toLowerCase() === authRes.username?.toLowerCase())
          }
        )
        if (listLoadSeqRef.current !== seq) return

        if (
          nextInbox.viewerLogin &&
          (!authRes.username || nextInbox.viewerLogin.toLowerCase() !== authRes.username.toLowerCase())
        ) {
          const nextIdentity = confirmViewer(nextInbox.viewerLogin)
          if (nextIdentity && nextIdentity !== identityKey) {
            prInboxCache.delete(cacheKey)
            const previousQueryKey = getCacheKey(nextIdentity, query)
            identityKey = nextIdentity
            query = getListQuery(nextIdentity)
            cacheKey = getCacheKey(nextIdentity, query)
            activeCacheKeyRef.current = cacheKey
            if (cacheKey !== previousQueryKey) {
              nextInbox = await loadPage(query, undefined, true)
              if (listLoadSeqRef.current !== seq) return
              if (
                nextInbox.viewerLogin &&
                getGitHubIdentityKey({ ...authRes, username: nextInbox.viewerLogin }) !== nextIdentity
              ) {
                confirmViewer(nextInbox.viewerLogin)
                throw new Error(loadErrorMessage)
              }
            }
            if (!nextInbox.partialFailures?.length) {
              prInboxCache.set(cacheKey, nextInbox)
            }
          }
        }

        if (revalidate && identityKey === queryIdentity && previousInbox && nextInbox.partialFailures?.length) {
          setDisplayedInbox({ key: cacheKey, value: { ...previousInbox, partialFailures: nextInbox.partialFailures } })
          return
        }
        setDisplayedInbox({ key: cacheKey, value: nextInbox })
        setAppliedServerLabels(query.labels)
        setKnownRepos((prev) => mergeKnownRepos(prev, nextInbox))
        if (identityKey) {
          const resolvedIdentity = identityKey
          setOpenTabs((prevTabs) => {
            if (prevTabs.length > 0 || nextInbox.items.length === 0) return prevTabs
            const first = nextInbox.items[0]
            const firstKey = prTabKey(resolvedIdentity, first.owner, first.repo, first.number)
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
          if (accountVerified) {
            needsAccountCheck.current = false
            setQueryPreferencesReady(true)
          }
          setLoadingList(false)
        }
      }
    },
    [client, getListQuery, loadErrorMessage, loadPage, resetPerAccountState]
  )

  const activeTabRef = useRef<PrTabRef | null>(null)
  const loadDetailRef = useRef<(tab: PrTabRef, force?: boolean) => Promise<void>>(async () => {})
  const detailLoadSeqByKeyRef = useRef<Map<string, number>>(new Map())
  const semanticRefreshPendingRef = useRef(false)
  const authRef = useRef(auth)
  authRef.current = auth
  const displayedInboxRef = useRef(displayedInbox)
  displayedInboxRef.current = displayedInbox
  const loadInboxRef = useRef(loadInbox)
  loadInboxRef.current = loadInbox

  const handleSemanticPrEvent = useCallback(() => {
    invalidatePrCaches()
    if (semanticRefreshPendingRef.current) return
    semanticRefreshPendingRef.current = true
    queueMicrotask(() => {
      semanticRefreshPendingRef.current = false
      // Revalidate in place so multi-page loaded inbox state refills all pages instead of collapsing to page 1.
      void loadInboxRef.current(true, true, displayedInboxRef.current)
      const currentTab = activeTabRef.current
      if (currentTab) {
        void loadDetailRef.current(currentTab, true)
      }
    })
  }, [])

  // Handle auth changes separately: fence a confirmed identity change immediately before verifying via loadInbox.
  const handleAuthChangedEvent = useCallback(
    (payload?: { readonly host?: string; readonly authenticated?: boolean; readonly username?: string | null }) => {
      const currentHost = (authRef.current?.host ?? 'github.com').toLowerCase()
      if (payload?.host && payload.host.toLowerCase() !== currentHost) {
        return
      }
      const incomingIdentity =
        payload && payload.authenticated && payload.username
          ? getGitHubIdentityKey({
              installed: true,
              authenticated: true,
              host: payload.host ?? currentHost,
              username: payload.username
            })
          : null
      const identityChanged =
        payload !== undefined &&
        activeIdentityRef.current !== null &&
        (!payload.authenticated || incomingIdentity !== activeIdentityRef.current)
      if (identityChanged) {
        // Fence superseded account completely (identity, auth, tabs, and shared UI caches) so neither
        // concurrent github.pr.updated nor inbox tab re-entry can resurrect the previous account before verification.
        syncGitHubIdentity(null)
        activeIdentityRef.current = null
        activeTabRef.current = null
        authRef.current = null
        setAuth(null)
        displayedInboxRef.current = null
        setDisplayedInbox(null)
        resetPerAccountState()
      }
      authStatusCache.delete('default')
      void loadInboxRef.current(true, !identityChanged, identityChanged ? null : displayedInboxRef.current)
    },
    [resetPerAccountState]
  )

  usePluginEvent(githubEvents.tokens['github.pr.updated'], handleSemanticPrEvent)
  usePluginEvent(githubEvents.tokens['github.pr.merged'], handleSemanticPrEvent)
  usePluginEvent(githubEvents.tokens['github.auth.changed'], handleAuthChangedEvent)

  const listQuery = useMemo(() => getListQuery(accountKey), [accountKey, getListQuery])
  const currentQueryKey = accountKey ? prInboxCacheKey({ ...listQuery, identityKey: accountKey }) : null
  const paginationKey = displayedInbox?.key === currentQueryKey ? currentQueryKey : null
  const handleLoadMore = useCallback(async () => {
    const identityKey = activeIdentityRef.current
    if (
      !identityKey ||
      accountKey !== identityKey ||
      !paginationKey ||
      loadingMore ||
      loadingList ||
      !inbox?.hasNextPage ||
      !inbox.endCursor
    )
      return
    const seq = listLoadSeqRef.current
    const activeCursor = inbox.endCursor
    const cacheKey = paginationKey
    setLoadingMore(true)
    setListError(null)
    try {
      const page = await loadPage(listQuery, activeCursor)
      if (
        listLoadSeqRef.current !== seq ||
        activeCacheKeyRef.current !== cacheKey ||
        activeIdentityRef.current !== identityKey
      ) {
        return
      }
      if (page.viewerLogin && page.viewerLogin.toLowerCase() !== auth?.username?.toLowerCase()) {
        await loadInbox(true)
        return
      }
      const merged = mergePrInboxPage(inbox, page, identityKey)
      setDisplayedInbox({ key: cacheKey, value: merged })
      setAppliedServerLabels(listQuery.labels)
      if (!merged.partialFailures?.length) {
        prInboxCache.set(cacheKey, merged)
      }
      setKnownRepos((reposPrev) => mergeKnownRepos(reposPrev, merged))
    } catch (err) {
      if (listLoadSeqRef.current !== seq || activeIdentityRef.current !== identityKey) return
      setListError(err instanceof Error ? err.message : String(err))
    } finally {
      if (listLoadSeqRef.current === seq) {
        setLoadingMore(false)
      }
    }
  }, [accountKey, auth?.username, inbox, listQuery, loadInbox, loadPage, loadingList, loadingMore, paginationKey])

  useLoadGitHubListOnEntry(listLoadSeqRef, loadInbox, displayedInbox)

  const loadDetail = useCallback(
    async (tab: PrTabRef, force = false) => {
      if (activeIdentityRef.current !== tab.identityKey) return
      const mergePendingBody = (prev: Record<string, AccountPullRequestDetail>, detail: AccountPullRequestDetail) => {
        const hasPendingBody = inFlightBodyWriteRef.current.has(tab.key) || tab.key in pendingBodyByKeyRef.current
        const optimisticBody = latestBodyByKeyRef.current[tab.key]
        const nextDetail = hasPendingBody && optimisticBody !== undefined ? { ...detail, body: optimisticBody } : detail
        if (!hasPendingBody) {
          latestBodyByKeyRef.current[tab.key] = detail.body
        }
        return { ...prev, [tab.key]: nextDetail }
      }
      const cached = force ? null : prDetailCache.get(tab.key)
      if (cached) {
        setDetailsByKey((prev) => (prev[tab.key] ? prev : mergePendingBody(prev, cached.value)))
        if (!cached.isStale) return
      }
      // Allocate sequence only when issuing a network fetch so fresh cache hits never supersede a pending forced refresh.
      const seq = (detailLoadSeqByKeyRef.current.get(tab.key) ?? 0) + 1
      detailLoadSeqByKeyRef.current.set(tab.key, seq)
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
        if (activeIdentityRef.current !== tab.identityKey) return
        if (detailLoadSeqByKeyRef.current.get(tab.key) !== seq) return
        setDetailsByKey((prev) => mergePendingBody(prev, detail))
      } catch (err) {
        if (activeIdentityRef.current !== tab.identityKey) return
        if (detailLoadSeqByKeyRef.current.get(tab.key) !== seq) return
        if (!cached) {
          notify({
            level: 'error',
            title: t('toast.action_failed'),
            description: err instanceof Error ? err.message : String(err)
          })
        }
      } finally {
        if (detailLoadSeqByKeyRef.current.get(tab.key) === seq) {
          setLoadingDetailKey((cur) => (cur === tab.key ? null : cur))
        }
      }
    },
    [client, notify, t]
  )
  loadDetailRef.current = loadDetail

  const loadDiff = useCallback(
    async (
      tab: PrTabRef,
      commitOid: string | null = null,
      revision?: { readonly baseRefOid?: string; readonly headRefOid?: string },
      force = false
    ) => {
      const pinnedBase = commitOid === null && isValidFullOid(revision?.baseRefOid) ? revision.baseRefOid : undefined
      const pinnedHead = commitOid === null && isValidFullOid(revision?.headRefOid) ? revision.headRefOid : undefined
      const diffRevision = commitOid
        ? `commit:${commitOid}`
        : pinnedBase && pinnedHead
          ? `compare:${pinnedBase}...${pinnedHead}`
          : pinnedHead
            ? `head:${pinnedHead}`
            : 'all'
      const diffKey = prRevisionCacheKey(tab.identityKey, tab.owner, tab.repo, tab.number, diffRevision)
      const cached = force ? null : prDiffCache.get(diffKey)
      if (cached) {
        if (activeIdentityRef.current !== tab.identityKey) return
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
              baseRefOid: pinnedBase,
              headRefOid: pinnedHead,
              force
            }),
          {
            force,
            shouldCache: (val) => !(pinnedBase && pinnedHead) || val.commitOid === pinnedHead
          }
        )
        if (activeIdentityRef.current !== tab.identityKey) return
        setDiffsByKey((prev) => ({ ...prev, [diffKey]: res }))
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
        setLoadingDiffKey((cur) => (cur === diffKey ? null : cur))
      }
    },
    [client, notify, t]
  )

  const prefetchPr = useIntentPrefetch<PrRefTarget>((item) => {
    const identityKey = activeIdentityRef.current
    if (!identityKey || accountKey !== identityKey) return
    const key = prDetailCacheKey(identityKey, item.owner, item.repo, item.number)
    const existing = prDetailCache.get(key)
    if (existing && !existing.isStale) return
    void prDetailCache
      .fetch(key, async () => {
        const fetched = await client.inbox.detail({ owner: item.owner, repo: item.repo, number: item.number })
        if (!fetched) throw new Error('PR not found')
        return fetched
      })
      .then((detail) => {
        if (activeIdentityRef.current !== identityKey) return
        setDetailsByKey((prev) => (prev[key] ? prev : { ...prev, [key]: detail }))
      })
      .catch(() => {})
  }, 150)

  const openPrRef = (item: PrRefTarget) => {
    const identityKey = activeIdentityRef.current
    if (!identityKey || accountKey !== identityKey) return
    const hostSep = identityKey.indexOf('::')
    const activeHost = hostSep > 0 ? identityKey.slice(0, hostSep).trim().toLowerCase() : ''
    if (item.host && activeHost && item.host.trim().toLowerCase() !== activeHost) {
      openExternalUrl(`https://${item.host}/${item.owner}/${item.repo}/pull/${item.number}`)
      return
    }
    const key = prTabKey(identityKey, item.owner, item.repo, item.number)
    setOpenTabs((prev) =>
      prev.some((tab) => tab.key === key)
        ? prev
        : [...prev, { key, identityKey, owner: item.owner, repo: item.repo, number: item.number }]
    )
    setActiveKey(key)
  }

  const selectPr = openPrRef
  const activeTab = useMemo(() => openTabs.find((tab) => tab.key === activeKey) ?? null, [activeKey, openTabs])
  const activeDetail = activeKey ? (detailsByKey[activeKey] ?? null) : null
  const activeChecksSummary = useMemo(
    () => summarizeChecks(activeDetail?.checks ?? [], activeDetail?.checksSummary),
    [activeDetail?.checks, activeDetail?.checksSummary]
  )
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
        ? (inbox?.items.find(
            (item) => prTabKey(activeTab.identityKey, item.owner, item.repo, item.number) === activeTab.key
          ) ?? null)
        : null,
    [activeTab, inbox?.items]
  )
  const activeCommitOid = activeKey ? (selectedCommitByKey[activeKey] ?? null) : null
  const activeBaseRefOid = isValidFullOid(activeDetail?.baseRefOid) ? activeDetail.baseRefOid : undefined
  const supportsArtifacts = activeDetail?.host === 'github.com'
  const activeHeadRefOid = isValidFullOid(activeDetail?.headRefOid) ? activeDetail.headRefOid : undefined
  const hasActiveDetail = activeDetail !== null
  const activeDiffRevision = activeCommitOid
    ? `commit:${activeCommitOid}`
    : activeBaseRefOid && activeHeadRefOid
      ? `compare:${activeBaseRefOid}...${activeHeadRefOid}`
      : activeHeadRefOid
        ? `head:${activeHeadRefOid}`
        : 'all'
  const activeDiffKey = activeTab
    ? prRevisionCacheKey(activeTab.identityKey, activeTab.owner, activeTab.repo, activeTab.number, activeDiffRevision)
    : null
  const activeDiff = activeDiffKey ? (diffsByKey[activeDiffKey] ?? null) : null

  useEffect(() => {
    if (!activeTab) return
    void loadDetail(activeTab)
  }, [activeTab, loadDetail])

  activeTabRef.current = activeTab

  useEffect(() => {
    if (!activeTab || detailTab !== 'code') return
    if (activeCommitOid === null && !hasActiveDetail) return
    void loadDiff(
      activeTab,
      activeCommitOid,
      hasActiveDetail ? { baseRefOid: activeBaseRefOid, headRefOid: activeHeadRefOid } : undefined
    )
  }, [activeBaseRefOid, activeCommitOid, activeHeadRefOid, activeTab, detailTab, hasActiveDetail, loadDiff])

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
    targetTab: PrTabRef,
    work: () => Promise<void>,
    opts?: {
      readonly successKey?: string
      readonly successVars?: Record<string, unknown>
      readonly refreshInbox?: boolean
    }
  ): Promise<boolean> => {
    const targetIdentity = targetTab.identityKey
    setSubmitting(true)
    try {
      await work()
      if (activeIdentityRef.current !== targetIdentity) return false
      if (opts?.successKey) {
        notify({ level: 'success', title: t(opts.successKey, opts.successVars) })
      }
      invalidatePrCaches(targetTab.key)
      await (opts?.refreshInbox
        ? Promise.all([loadDetail(targetTab, true), loadInbox(true)])
        : loadDetail(targetTab, true))
      return true
    } catch (err) {
      if (activeIdentityRef.current === targetIdentity) {
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      }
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
    const targetTab = activeTab
    const targetDetail = activeDetail
    if (!targetTab || !targetDetail) return false
    const headOid = targetDetail.headRefOid?.trim() ?? ''
    if (comments.length > 0) {
      const normalizedHead = headOid.toLowerCase()
      const hasInvalidOrStale =
        !isValidFullOid(headOid) || comments.some((c) => c.commitOid.toLowerCase() !== normalizedHead)
      if (hasInvalidOrStale) {
        const staleCount = isValidFullOid(headOid)
          ? comments.filter((c) => c.commitOid.toLowerCase() !== normalizedHead).length
          : comments.length
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: t('pr.composer.stale_drafts_warning', { count: staleCount })
        })
        return false
      }
    }
    const commitId = isValidFullOid(headOid) ? headOid : undefined
    let reviewFailed = false
    const ok = await runMutation(
      targetTab,
      () =>
        client.inbox
          .review({
            owner: targetTab.owner,
            repo: targetTab.repo,
            number: targetTab.number,
            event,
            body,
            comments: comments.map((c) => ({
              path: c.path,
              line: c.line,
              side: c.side,
              ...(c.startLine !== undefined ? { startLine: c.startLine, startSide: c.startSide } : {}),
              body: c.body
            })),
            ...(commitId ? { commitId } : {})
          })
          .then(() => undefined)
          .catch((err) => {
            reviewFailed = true
            throw err
          }),
      { successKey: 'toast.review_submitted', refreshInbox: true }
    )
    if (!ok && reviewFailed && activeIdentityRef.current === targetTab.identityKey) {
      invalidatePrCaches(targetTab.key)
      void loadDetail(targetTab, true)
    }
    return ok
  }

  const handleAddComment = async (body: string): Promise<boolean> => {
    const targetTab = activeTab
    const trimmed = body.trim()
    if (!targetTab || !trimmed) return false
    const ok = await runMutation(
      targetTab,
      () =>
        client.inbox
          .comment({
            owner: targetTab.owner,
            repo: targetTab.repo,
            number: targetTab.number,
            body: trimmed
          })
          .then(() => undefined),
      { successKey: 'toast.comment_posted' }
    )
    if (ok && activeIdentityRef.current === targetTab.identityKey) {
      setCommentDraftsByKey((prev) => {
        if (prev[targetTab.key] !== commentDraftsByKey[targetTab.key]) return prev
        const next = { ...prev }
        delete next[targetTab.key]
        return next
      })
    }
    return ok
  }

  const handleReplyThread = async (threadId: string) => {
    const targetTab = activeTab
    if (!targetTab) return
    const body = replyDrafts[threadId]?.trim()
    if (!body) return
    const ok = await runMutation(targetTab, () =>
      client.inbox
        .replyThread({
          owner: targetTab.owner,
          repo: targetTab.repo,
          number: targetTab.number,
          threadId,
          body
        })
        .then(() => undefined)
    )
    if (ok && activeIdentityRef.current === targetTab.identityKey) {
      setReplyDrafts((prev) => (prev[threadId] === replyDrafts[threadId] ? { ...prev, [threadId]: '' } : prev))
    }
  }

  const handleResolveThread = async (thread: PullRequestReviewThread) => {
    const targetTab = activeTab
    if (!targetTab) return
    await runMutation(targetTab, () =>
      client.inbox.resolveThread({ threadId: thread.id, resolved: !thread.isResolved }).then(() => undefined)
    )
  }

  const handleMerge = async (method: PrMergeMethod, bypassBranchProtection = false) => {
    const targetTab = activeTab
    const targetDetail = activeDetail
    if (!targetTab || !targetDetail) return
    const targetIdentity = targetTab.identityKey
    const expectedHeadOid = isValidFullOid(targetDetail.headRefOid) ? targetDetail.headRefOid : undefined
    setSubmitting(true)
    try {
      const res = await client.inbox.merge({
        owner: targetTab.owner,
        repo: targetTab.repo,
        number: targetTab.number,
        method,
        deleteBranch: !targetDetail.isCrossRepository && deleteBranchOnMerge,
        headRefName: targetDetail.headRefName,
        ...(expectedHeadOid ? { headRefOid: expectedHeadOid } : {}),
        ...(bypassBranchProtection ? { bypassBranchProtection: true } : {})
      })
      if (activeIdentityRef.current !== targetIdentity) return
      if (res.status === 'queued') {
        notify({ level: 'info', title: t('toast.pr_merge_queued', { number: targetDetail.number }) })
      } else if (res.status === 'accepted') {
        notify({
          level: res.cleanupWarning ? 'warn' : 'info',
          title: t('toast.pr_merge_accepted', { number: targetDetail.number }),
          ...(res.cleanupWarning ? { description: res.cleanupWarning } : {})
        })
      } else if (res.cleanupWarning) {
        notify({
          level: 'warn',
          title: t('toast.pr_merged_cleanup_warning', { number: targetDetail.number }),
          description: res.cleanupWarning
        })
      } else {
        notify({ level: 'success', title: t('toast.pr_merged', { number: targetDetail.number }) })
      }
      invalidatePrCaches(targetTab.key)
      await Promise.all([loadDetail(targetTab, true), loadInbox(true)])
    } catch (err) {
      if (activeIdentityRef.current !== targetIdentity) return
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
      invalidatePrCaches(targetTab.key)
      void loadDetail(targetTab, true)
    } finally {
      setSubmitting(false)
    }
  }

  const handleSetDraft = async (draft: boolean) => {
    const targetTab = activeTab
    const targetDetail = activeDetail
    if (!targetTab || !targetDetail) return
    await runMutation(
      targetTab,
      () =>
        client.inbox
          .setDraft({
            owner: targetTab.owner,
            repo: targetTab.repo,
            number: targetTab.number,
            draft
          })
          .then(() => undefined),
      {
        successKey: draft ? 'toast.pr_draft_enabled' : 'toast.pr_ready',
        successVars: { number: targetDetail.number },
        refreshInbox: true
      }
    )
  }

  const handleSetState = async (state: 'OPEN' | 'CLOSED', comment?: string): Promise<boolean> => {
    const targetTab = activeTab
    const targetDetail = activeDetail
    if (!targetTab || !targetDetail) return false
    const ok = await runMutation(
      targetTab,
      () =>
        client.inbox
          .setState({
            owner: targetTab.owner,
            repo: targetTab.repo,
            number: targetTab.number,
            state,
            ...(comment ? { comment } : {})
          })
          .then(() => undefined),
      {
        successKey: state === 'CLOSED' ? 'toast.pr_closed' : 'toast.pr_reopened',
        successVars: { number: targetDetail.number },
        refreshInbox: true
      }
    )
    if (ok && comment && activeIdentityRef.current === targetTab.identityKey) {
      setCommentDraftsByKey((prev) => {
        if (prev[targetTab.key] !== commentDraftsByKey[targetTab.key]) return prev
        const next = { ...prev }
        delete next[targetTab.key]
        return next
      })
    }
    return ok
  }

  const handleUpdatePr = async (patch: { readonly title?: string; readonly body?: string }): Promise<boolean> => {
    const targetTab = activeTab
    if (!targetTab) return false
    return runMutation(
      targetTab,
      () =>
        client.inbox
          .update({
            owner: targetTab.owner,
            repo: targetTab.repo,
            number: targetTab.number,
            ...patch
          })
          .then(() => undefined),
      { refreshInbox: patch.title !== undefined }
    )
  }

  const flushPendingBodyWrites = async (tab: PrTabRef) => {
    if (inFlightBodyWriteRef.current.has(tab.key)) return
    inFlightBodyWriteRef.current.add(tab.key)
    try {
      while (tab.key in pendingBodyByKeyRef.current) {
        const nextBody = pendingBodyByKeyRef.current[tab.key]
        delete pendingBodyByKeyRef.current[tab.key]
        if (activeIdentityRef.current !== tab.identityKey) break
        try {
          await client.inbox.update({
            owner: tab.owner,
            repo: tab.repo,
            number: tab.number,
            body: nextBody
          })
          if (activeIdentityRef.current !== tab.identityKey) break
          if (!(tab.key in pendingBodyByKeyRef.current)) {
            const cachedDetail = prDetailCache.get(tab.key)?.value
            if (cachedDetail) {
              prDetailCache.set(tab.key, { ...cachedDetail, body: nextBody })
            }
          }
        } catch (err) {
          delete pendingBodyByKeyRef.current[tab.key]
          delete latestBodyByKeyRef.current[tab.key]
          if (activeIdentityRef.current === tab.identityKey) {
            notify({
              level: 'error',
              title: t('toast.action_failed'),
              description: err instanceof Error ? err.message : String(err)
            })
            invalidatePrCaches(tab.key)
            void loadDetail(tab, true)
          }
          break
        }
      }
    } finally {
      inFlightBodyWriteRef.current.delete(tab.key)
    }
  }

  const handleToggleTask = (checkboxOffset: number, checked: boolean) => {
    const targetTab = activeTab
    const targetDetail = activeDetail
    if (!targetTab || !targetDetail) return
    const currentBody = latestBodyByKeyRef.current[targetTab.key] ?? targetDetail.body
    const nextBody = toggleMarkdownTaskAtOffset(currentBody, checkboxOffset, checked)
    if (nextBody === null) return
    latestBodyByKeyRef.current[targetTab.key] = nextBody
    pendingBodyByKeyRef.current[targetTab.key] = nextBody
    setDetailsByKey((prev) => {
      const existing = prev[targetTab.key] ?? targetDetail
      const updated = { ...existing, body: nextBody }
      prDetailCache.set(targetTab.key, updated)
      return { ...prev, [targetTab.key]: updated }
    })
    void flushPendingBodyWrites(targetTab)
  }

  const handleSetReviewer = (login: string, requested: boolean) => {
    const targetTab = activeTab
    if (!targetTab) return
    void runMutation(targetTab, () =>
      client.inbox
        .setReviewer({ owner: targetTab.owner, repo: targetTab.repo, number: targetTab.number, login, requested })
        .then(() => undefined)
    )
  }

  const handleSetLabel = (label: string, added: boolean) => {
    const targetTab = activeTab
    if (!targetTab) return
    void runMutation(
      targetTab,
      () =>
        client.inbox
          .setLabel({ owner: targetTab.owner, repo: targetTab.repo, number: targetTab.number, label, added })
          .then(() => undefined),
      { refreshInbox: true }
    )
  }

  const handleUpdateBranch = (method: 'MERGE' | 'REBASE') => {
    const targetTab = activeTab
    if (!targetTab) return
    void runMutation(
      targetTab,
      () =>
        client.inbox
          .updateBranch({ owner: targetTab.owner, repo: targetTab.repo, number: targetTab.number, method })
          .then(() => undefined),
      { successKey: 'pr.branch.updated' }
    )
  }

  const handleSetAutoMerge = (enabled: boolean) => {
    const targetTab = activeTab
    if (!targetTab) return
    void runMutation(
      targetTab,
      () =>
        client.inbox
          .setAutoMerge({
            owner: targetTab.owner,
            repo: targetTab.repo,
            number: targetTab.number,
            enabled,
            ...(enabled ? { method: effectiveMergeMethod } : {})
          })
          .then(() => undefined),
      { successKey: enabled ? 'pr.primary.auto_merge_enabled_toast' : 'pr.primary.auto_merge_disabled_toast' }
    )
  }

  const handleRevert = () => {
    const targetTab = activeTab
    if (!targetTab) return
    const targetIdentity = targetTab.identityKey
    setSubmitting(true)
    void client.inbox
      .revert({ owner: targetTab.owner, repo: targetTab.repo, number: targetTab.number })
      .then((created) => {
        if (activeIdentityRef.current !== targetIdentity) return
        notify({ level: 'success', title: t('pr.actions.revert_created', { number: created.number }) })
        const key = prTabKey(targetIdentity, targetTab.owner, targetTab.repo, created.number)
        setOpenTabs((prev) =>
          prev.some((tab) => tab.key === key)
            ? prev
            : [
                ...prev,
                {
                  key,
                  identityKey: targetIdentity,
                  owner: targetTab.owner,
                  repo: targetTab.repo,
                  number: created.number
                }
              ]
        )
        setActiveKey(key)
        invalidatePrCaches()
        void loadInbox(true)
      })
      .catch((err) => {
        if (activeIdentityRef.current !== targetIdentity) return
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      })
      .finally(() => setSubmitting(false))
  }

  const handleDeleteBranch = () => {
    const targetTab = activeTab
    const targetDetail = activeDetail
    if (!targetTab || !targetDetail) return
    void runMutation(
      targetTab,
      () =>
        client.inbox
          .deleteBranch({ owner: targetTab.owner, repo: targetTab.repo, headRefName: targetDetail.headRefName })
          .then(() => undefined),
      { successKey: 'pr.actions.branch_deleted' }
    )
  }

  const handleEditComment = async (commentId: string, kind: 'issue' | 'review', body: string): Promise<boolean> => {
    const targetTab = activeTab
    if (!targetTab) return false
    return runMutation(targetTab, () => client.inbox.editComment({ commentId, kind, body }).then(() => undefined))
  }

  const handleReact = (subjectId: string, content: PrReactionContent, add: boolean) => {
    const targetTab = activeTab
    const targetDetail = activeDetail
    if (!targetTab || !targetDetail) return
    const targetIdentity = targetTab.identityKey
    const prevDetail = targetDetail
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
    setDetailsByKey((prev) => ({ ...prev, [targetTab.key]: nextDetail }))
    void client.inbox
      .react({ subjectId, content, add })
      .then(() => {
        if (activeIdentityRef.current !== targetIdentity) return
        invalidatePrCaches(targetTab.key)
      })
      .catch((err) => {
        if (activeIdentityRef.current !== targetIdentity) return
        setDetailsByKey((prev) => ({ ...prev, [targetTab.key]: prevDetail }))
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      })
  }

  const handleSetFileViewed = async (path: string, viewed: boolean): Promise<boolean> => {
    const targetTab = activeTab
    if (!targetTab) return false
    const targetIdentity = targetTab.identityKey
    try {
      await client.inbox.setFileViewed({
        owner: targetTab.owner,
        repo: targetTab.repo,
        number: targetTab.number,
        path,
        viewed
      })
      if (activeIdentityRef.current !== targetIdentity) return true
      const nextViewedState = viewed ? ('VIEWED' as const) : ('UNVIEWED' as const)
      const reconcileFiles = (detail: AccountPullRequestDetail): AccountPullRequestDetail => {
        let matched = false
        const updatedFiles = detail.files.map((f) => {
          if (f.path !== path) return f
          matched = true
          return { ...f, viewerViewedState: nextViewedState }
        })
        return matched
          ? { ...detail, files: updatedFiles }
          : {
              ...detail,
              files: [
                ...updatedFiles,
                { path, additions: 0, deletions: 0, changeType: 'MODIFIED', viewerViewedState: nextViewedState }
              ]
            }
      }
      setDetailsByKey((prev) => {
        const current = prev[targetTab.key]
        if (!current) {
          const cachedDetail = prDetailCache.get(targetTab.key)?.value
          if (cachedDetail) prDetailCache.set(targetTab.key, reconcileFiles(cachedDetail))
          return prev
        }
        const updated = reconcileFiles(current)
        prDetailCache.set(targetTab.key, updated)
        return { ...prev, [targetTab.key]: updated }
      })
      prInboxCache.clear()
      return true
    } catch (err) {
      if (activeIdentityRef.current === targetIdentity) {
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      }
      return false
    }
  }

  const filterFacets = useMemo(() => extractPrFilterFacets(inbox?.items ?? [], knownRepos), [inbox?.items, knownRepos])
  const filteredItems = useMemo(
    () => filterPrItems(inbox?.items ?? [], clientFilters, { serverFilteredLabels: appliedServerLabels }),
    [appliedServerLabels, clientFilters, inbox?.items]
  )

  const stackIndex = useMemo(() => {
    const map = new Map<string, ReturnType<typeof detailToStackItem>>()
    for (const item of inbox?.items ?? []) {
      map.set(prStackKey(item.owner, item.repo, item.number), item)
    }
    for (const detail of Object.values(detailsByKey)) {
      const key = prStackKey(detail.owner, detail.repo, detail.number)
      if (!map.has(key)) map.set(key, detailToStackItem(detail))
    }
    return buildPrStackIndex([...map.values()])
  }, [detailsByKey, inbox?.items])

  const activeStackKey = activeTab ? prStackKey(activeTab.owner, activeTab.repo, activeTab.number) : null
  const activeStack = useMemo(() => getStackForKey(stackIndex, activeStackKey), [activeStackKey, stackIndex])
  const activeParentNode = useMemo(() => {
    if (!activeStackKey) return null
    const parentKey = stackIndex.parentByKey.get(activeStackKey)
    return parentKey ? (stackIndex.nodeByKey.get(parentKey) ?? null) : null
  }, [activeStackKey, stackIndex])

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

  const mergeBlock = useMemo(() => (activeDetail ? resolveMergeBlock(activeDetail) : null), [activeDetail])
  const mergeBlockReason = mergeBlock ? t(mergeBlock.reasonKey) : null
  const mergeBypassAvailable = useMemo(
    () => (activeDetail ? canBypassMergeRequirements(activeDetail) : false),
    [activeDetail]
  )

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
    const identityKey = activeIdentityRef.current ?? ''
    const key = prTabKey(identityKey, item.owner, item.repo, item.number)
    const isSelected = key === activeKey
    const stackNode = stackIndex.nodeByKey.get(prStackKey(item.owner, item.repo, item.number))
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
          disabled={!accountKey}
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
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!queryPreferencesReady}
                    className="h-7 gap-1 px-2 text-xs">
                    <ArrowDownUp className="size-3" />
                    <span>{t(SORT_LABEL_KEYS[sort])}</span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {(Object.keys(SORT_LABEL_KEYS) as AccountPrSort[]).map((sort) => (
                    <DropdownMenuItem key={sort} onSelect={() => setPreferences({ sort })}>
                      {t(SORT_LABEL_KEYS[sort])}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>

              <GitHubPrFiltersMenu
                disabled={!queryPreferencesReady}
                stateFilter={stateFilter}
                onStateFilterChange={(stateFilter) => setPreferences({ stateFilter })}
                involvementFilter={filter}
                onInvolvementFilterChange={(filter) => setPreferences({ filter })}
                clientFilters={clientFilters}
                onClientFiltersChange={(clientFilters) => setPreferences({ clientFilters })}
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
                {inbox?.partialFailures && inbox.partialFailures.length > 0 && (
                  <div
                    data-testid="github-pr-partial-warning"
                    className="flex items-start justify-between gap-2 rounded-lg border border-warning-border bg-warning-subtle px-3 py-2 text-xs text-warning-subtle-foreground">
                    <div className="flex min-w-0 items-start gap-2">
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                      <span className="break-words">
                        {t('inbox.partial_load_warning', {
                          categories: inbox.partialFailures
                            .map((failure) => t(CATEGORY_LABEL_KEYS[failure.category]))
                            .join(', ')
                        })}
                      </span>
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
                      disabled={!paginationKey || loadingMore || loadingList}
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
                  const tabDetail = detailsByKey[tab.key]
                  return (
                    <GitHubDetailTab
                      key={tab.key}
                      number={tab.number}
                      isActive={tab.key === activeKey}
                      closeLabel={t('inbox.close_tab')}
                      onSelect={() => setActiveKey(tab.key)}
                      onClose={() => closePrTab(tab.key)}
                      icon={<PrStateIcon state={tabDetail?.state ?? 'OPEN'} isDraft={tabDetail?.isDraft ?? false} />}
                    />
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
                        {agentApi && (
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
                          headRefOid={activeDetail.headRefOid}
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
                          mergeBypassAvailable={mergeBypassAvailable}
                          submitting={submitting}
                          onReady={() => void handleSetDraft(false)}
                          onMerge={(method, bypassBranchProtection) => void handleMerge(method, bypassBranchProtection)}
                          onEnableAutoMerge={(method) => {
                            const targetTab = activeTab
                            if (!targetTab) return
                            void runMutation(
                              targetTab,
                              () =>
                                client.inbox
                                  .setAutoMerge({
                                    owner: targetTab.owner,
                                    repo: targetTab.repo,
                                    number: targetTab.number,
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
                          onOpenExternal={() => openExternalUrl(activeDetail.url)}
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

                  <Tabs
                    value={detailTab === 'artifacts' && !supportsArtifacts ? 'overview' : detailTab}
                    onValueChange={(v) => setDetailTab(v as 'overview' | 'activity' | 'code' | 'checks' | 'artifacts')}
                    className="flex min-h-0 flex-1 flex-col">
                    <div className="flex items-center justify-between border-b border-border px-6 py-2">
                      <TabsList className="min-w-0 justify-start overflow-x-auto [&>*]:flex-none">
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
                        {supportsArtifacts && (
                          <TabsTrigger value="artifacts" className="text-xs">
                            {t('pr.tabs.artifacts')}
                          </TabsTrigger>
                        )}
                      </TabsList>

                      <GitHubPrChecksPill
                        checks={activeDetail.checks}
                        checksSummary={activeDetail.checksSummary}
                        onOpenUrl={openExternalUrl}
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
                          <TabsContent value="artifacts" className="m-0">
                            {detailTab === 'artifacts' && supportsArtifacts && (
                              <GitHubPrArtifactsTab
                                key={activeDetail.url}
                                detail={activeDetail}
                                onOpenUrl={openExternalUrl}
                              />
                            )}
                          </TabsContent>
                          <TabsContent value="overview" className="m-0 space-y-5">
                            {activeStack && activeStackKey && (
                              <GitHubPrStackBar
                                stack={activeStack}
                                activeKey={activeStackKey}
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
                                    selected={activeDetail.requestedReviewers.map((r) => r.login)}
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
                              checksSummary={activeDetail.checksSummary}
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
                                        currentHost={activeDetail.host ?? activeTab.identityKey.split('::')[0]}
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
                              currentHost={activeDetail.host ?? activeTab.identityKey.split('::')[0]}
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
                              value={commentDraftsByKey[activeTab.key] ?? ''}
                              onChange={(value) =>
                                setCommentDraftsByKey((prev) => ({ ...prev, [activeTab.key]: value }))
                              }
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
                              checksSummary={activeDetail.checksSummary}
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

                {agentDrawerOpen && agentApi && (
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
                          key={activeTab.key}
                          prKey={activeTab.key}
                          owner={activeTab.owner}
                          repo={activeTab.repo}
                          detail={activeDetail}
                          onRefreshDetail={() => loadDetail(activeTab, true)}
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

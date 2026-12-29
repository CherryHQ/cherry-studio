import {
  AlertTriangle,
  FileCode2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Loader2,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal
} from 'lucide-react'
import { useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  useAgent,
  usePersistCache,
  usePluginEvent,
  usePluginRpcClient,
  usePluginTranslation,
  useWindow
} from '@cherrystudio/plugin-sdk/ui'
import { type AgentSessionScope, useAgentSessionActions } from '@cherrystudio/plugin-sdk/ui/agent'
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
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'

import { githubEvents } from '../events'
import type {
  ExpectedGitHubRepo,
  GitHubRpcContract,
  PrMergeMethod,
  AccountPullRequestDetail,
  PullRequestCheck,
  PullRequestDetail,
  PullRequestReviewThread,
  WorkspaceGitHubStatus
} from '../server/rpcContract'
import {
  dispatchGitHubWorkspaceRefresh,
  getSelectedGitHubPr,
  getSessionBoundPrs,
  isSelectedPrDifferentFromWorkspacePr,
  resolveSelectedPrRepoScope,
  type SelectedGitHubPr,
  setSelectedGitHubPr,
  subscribeSelectedGitHubPr
} from './events'
import { buildAutofixPrompt, buildReviewAddressPrompt } from './gitActionsLogic'
import { subscribeGitHubCacheCleared, subscribeGitHubPrCacheReset } from './githubDataCache'
import { GitHubPrArtifactsTab } from './GitHubPrArtifactsTab'
import { CommentHeader, ReviewStateBadge } from './GitHubPrConversation'
import {
  pullRequestDetailQueryKey,
  type PullRequestDetailQueryTarget,
  usePullRequestDetailQuery,
  useWorkspaceGitHubStatusQuery
} from './githubQueries'
import { CheckStateIcon, MERGED_BADGE_CLASS, PrStateIcon } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { canBypassMergeRequirements, resolveMergeBlock } from './prReviewLogic'

const MERGE_METHOD_LABEL_KEYS: Record<PrMergeMethod, string> = {
  squash: 'pr.merge.squash',
  merge: 'pr.merge.merge',
  rebase: 'pr.merge.rebase'
}

const MERGE_METHODS_ORDER: readonly PrMergeMethod[] = ['squash', 'merge', 'rebase']

interface PrRightPanelDraft {
  readonly comment: string
  readonly reviewBody: string
  readonly replyDrafts: Readonly<Record<string, string>>
}

const EMPTY_PR_DRAFT: PrRightPanelDraft = {
  comment: '',
  reviewBody: '',
  replyDrafts: {}
}

function getRepoIdentityKey(
  repo?: { readonly host?: string; readonly owner?: string; readonly repo?: string } | null
): string | null {
  if (!repo?.host || !repo?.owner || !repo?.repo) return null
  return `${repo.host.toLowerCase()}\0${repo.owner.toLowerCase()}\0${repo.repo.toLowerCase()}`
}

function getPrTargetKey(
  repo?: { readonly host?: string; readonly owner?: string; readonly repo?: string } | null,
  prNumber?: number | null
): string | null {
  const repoKey = getRepoIdentityKey(repo)
  if (!repoKey || !prNumber) return null
  return `${repoKey}\0${prNumber}`
}

function getDraftHostFromKey(draftKey: string): string | null {
  const sep = draftKey.indexOf('\0')
  return sep > 0 ? draftKey.slice(0, sep).toLowerCase() : null
}

function getExpectedRepoFromView(
  detail: PullRequestDetail | null,
  status: WorkspaceGitHubStatus | null
): ExpectedGitHubRepo | undefined {
  if (detail?.host && detail.owner && detail.repo) {
    return { host: detail.host, owner: detail.owner, repo: detail.repo }
  }
  if (status?.host && status.owner && status.repo) {
    return { host: status.host, owner: status.owner, repo: status.repo }
  }
  return undefined
}

function PrStateBadge({
  state,
  isDraft,
  t
}: {
  readonly state: PullRequestDetail['state']
  readonly isDraft: boolean
  readonly t: (key: string) => string
}) {
  const cls = isDraft
    ? 'border-border bg-muted text-muted-foreground'
    : state === 'MERGED'
      ? MERGED_BADGE_CLASS
      : state === 'CLOSED'
        ? 'border-error-border bg-error-subtle text-error-subtle-foreground'
        : 'border-success-border bg-success-subtle text-success-subtle-foreground'
  const label = isDraft
    ? t('pr.state.draft')
    : state === 'MERGED'
      ? t('pr.state.merged')
      : state === 'CLOSED'
        ? t('pr.state.closed')
        : t('inbox.state_filter.OPEN')
  return (
    <Badge variant="outline" className={`gap-1 ${cls}`}>
      <PrStateIcon state={state} isDraft={isDraft} className="size-3 shrink-0" />
      {label}
    </Badge>
  )
}

function TabCount({
  children,
  className = 'bg-muted text-muted-foreground'
}: {
  readonly children: React.ReactNode
  readonly className?: string
}) {
  return (
    <span
      className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] tabular-nums ${className}`}>
      {children}
    </span>
  )
}

const COLLAPSED_BODY_HEIGHT = 240

/** Long PR descriptions start clipped with a fade so the conversation stays reachable. */
function CollapsibleMarkdown({
  content,
  onOpenUrl,
  t
}: {
  readonly content: string
  readonly onOpenUrl: (url: string) => void
  readonly t: (key: string) => string
}) {
  const innerRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [fullHeight, setFullHeight] = useState(0)

  useLayoutEffect(() => {
    const el = innerRef.current
    if (!el) return
    const measure = () => setFullHeight(el.scrollHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Clipping only pays off when it hides a meaningful chunk.
  const collapsible = fullHeight > COLLAPSED_BODY_HEIGHT + 80
  const clipped = collapsible && !expanded

  return (
    <div>
      <div
        className="relative overflow-hidden motion-safe:transition-[max-height] motion-safe:duration-300 motion-safe:ease-out"
        style={{ maxHeight: collapsible ? (expanded ? fullHeight : COLLAPSED_BODY_HEIGHT) : undefined }}>
        <div ref={innerRef}>
          <IssueMarkdownBody content={content} onOpenUrl={onOpenUrl} />
        </div>
        <div
          aria-hidden
          className={`pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-background to-transparent motion-safe:transition-opacity motion-safe:duration-300 ${
            clipped ? 'opacity-100' : 'opacity-0'
          }`}
        />
      </div>
      {collapsible && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          className="mt-1 h-6 gap-1 px-1.5 text-[11px] text-muted-foreground"
          onClick={() => setExpanded((prev) => !prev)}>
          <ChevronDown
            className={`size-3 motion-safe:transition-transform motion-safe:duration-200 ${expanded ? 'rotate-180' : ''}`}
          />
          <span>{t(expanded ? 'details.pr.show_less' : 'details.pr.show_all')}</span>
        </Button>
      )}
    </div>
  )
}

export function GitHubPrRightPanel({
  active,
  scope
}: {
  readonly active: boolean
  readonly panelId: string
  readonly scope: AgentSessionScope
}) {
  const { t } = usePluginTranslation()
  const client = usePluginRpcClient<GitHubRpcContract>()
  const windowApi = useWindow()
  const agentApi = useAgent()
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
  const sessionActions = useAgentSessionActions()
  const [sessionsByPr] = usePersistCache<Record<string, readonly string[]>>('pr_agent_sessions', {})

  const workspacePath = scope.workspacePath
  const panelScopeKey = `${workspacePath ?? ''}\0${scope.sessionId}`
  const latestPanelScopeKeyRef = useRef(panelScopeKey)
  latestPanelScopeKeyRef.current = panelScopeKey
  const [selectedPr, setSelectedPr] = useState<SelectedGitHubPr | null>(() => getSelectedGitHubPr(workspacePath))
  const latestWorkspaceRef = useRef<string | undefined>(workspacePath)
  const mountedRef = useRef(true)
  const activeRef = useRef(active)
  const latestSessionIdRef = useRef(scope.sessionId)
  activeRef.current = active
  latestSessionIdRef.current = scope.sessionId
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const detailTargetRef = useRef<string | null>(null)
  const createDraftTouchedRef = useRef(false)

  const [tab, setTab] = useState<'overview' | 'checks' | 'reviews' | 'artifacts'>('overview')
  const [draftsByPrKey, setDraftsByPrKey] = useState<Record<string, PrRightPanelDraft>>({})
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)
  const [deleteBranchOnMerge, setDeleteBranchOnMerge] = useState(true)
  const [pendingMerge, setPendingMerge] = useState<{
    readonly targetKey: string
    readonly method: PrMergeMethod
    readonly bypassBranchProtection: boolean
  } | null>(null)
  const [submitting, setSubmitting] = useState(false)

  // Inline create PR form when current branch has no open PR yet
  const [createTitle, setCreateTitle] = useState('')
  const [createBody, setCreateBody] = useState('')
  const [createDraft, setCreateDraft] = useState(false)
  const [showCreatePrForm, setShowCreatePrForm] = useState(false)

  // Checks log expansion state
  const [expandedLogs, setExpandedLogs] = useState<
    Record<string, { loading: boolean; log?: string; truncated?: boolean; scope?: 'job' | 'run'; error?: string }>
  >({})

  // Reviews filter
  const [showResolvedThreads, setShowResolvedThreads] = useState(false)

  useEffect(() => {
    setSelectedPr(getSelectedGitHubPr(workspacePath))
    return subscribeSelectedGitHubPr(workspacePath, setSelectedPr)
  }, [workspacePath])

  const resetWritableUiState = useCallback(() => {
    setDraftsByPrKey({})
    setPendingMerge(null)
    setReviewPopoverOpen(false)
    setExpandedLogs({})
  }, [])

  useEffect(() => {
    const unsubClear = subscribeGitHubCacheCleared(resetWritableUiState)
    const unsubPrReset = subscribeGitHubPrCacheReset(resetWritableUiState)
    return () => {
      unsubClear()
      unsubPrReset()
    }
  }, [resetWritableUiState])

  const activeHostRef = useRef('github.com')

  const handleAuthChanged = useCallback(
    (payload?: { readonly host?: string }) => {
      const changedHost = payload?.host?.trim().toLowerCase()
      if (!changedHost) {
        resetWritableUiState()
        return
      }
      setDraftsByPrKey((prev) => {
        let changed = false
        const next: Record<string, PrRightPanelDraft> = {}
        for (const [key, draft] of Object.entries(prev)) {
          if ((getDraftHostFromKey(key) ?? activeHostRef.current) === changedHost) {
            changed = true
            continue
          }
          next[key] = draft
        }
        return changed ? next : prev
      })
      setPendingMerge((prev) => {
        if (!prev) return null
        return (getDraftHostFromKey(prev.targetKey) ?? activeHostRef.current) === changedHost ? null : prev
      })
      if (activeHostRef.current === changedHost) {
        setReviewPopoverOpen(false)
        setExpandedLogs({})
      }
    },
    [resetWritableUiState]
  )

  usePluginEvent(githubEvents.tokens['github.auth.changed'], handleAuthChanged)

  const boundPrRefs = useMemo(() => getSessionBoundPrs(sessionsByPr, scope.sessionId), [scope.sessionId, sessionsByPr])
  const uniqueBoundPr = useMemo(() => (boundPrRefs.length === 1 ? boundPrRefs[0] : null), [boundPrRefs])

  const repoScope = useMemo(() => {
    if (selectedPr?.owner && selectedPr?.repo) {
      return { host: selectedPr.host, owner: selectedPr.owner, repo: selectedPr.repo }
    }
    if (uniqueBoundPr) {
      return { host: uniqueBoundPr.host, owner: uniqueBoundPr.owner, repo: uniqueBoundPr.repo }
    }
    return null
  }, [selectedPr, uniqueBoundPr])

  const workspaceQuery = useWorkspaceGitHubStatusQuery(workspacePath, scope.sessionId, {
    enabled: active && Boolean(workspacePath),
    refreshOn: active ? ['focus', 'visible'] : undefined
  })
  const status = workspaceQuery.error ? null : (workspaceQuery.data ?? null)

  const resolvedDetailTarget = useMemo<PullRequestDetailQueryTarget | null>(() => {
    const scoped =
      resolveSelectedPrRepoScope(selectedPr, status) ??
      (uniqueBoundPr
        ? {
            mode: 'repo' as const,
            ...(uniqueBoundPr.host ? { host: uniqueBoundPr.host } : {}),
            owner: uniqueBoundPr.owner,
            repo: uniqueBoundPr.repo,
            number: uniqueBoundPr.number
          }
        : null)
    if (!scoped) return null
    if (scoped.mode === 'repo') return scoped
    if (!workspacePath || status?.prError) return null
    const expectedRepo =
      status?.host && status.owner && status.repo
        ? { host: status.host, owner: status.owner, repo: status.repo }
        : undefined
    return {
      mode: 'workspace',
      workspacePath,
      sessionId: scope.sessionId,
      number: scoped.number,
      expectedRepo
    }
  }, [scope.sessionId, selectedPr, status, uniqueBoundPr, workspacePath])

  const displayedHost =
    resolvedDetailTarget?.mode === 'repo'
      ? resolvedDetailTarget.host
      : (resolvedDetailTarget?.expectedRepo?.host ?? status?.host)
  activeHostRef.current = (displayedHost ?? repoScope?.host ?? 'github.com').toLowerCase()

  const pollDetail = useCallback(
    ({ data }: { readonly data: PullRequestDetail | AccountPullRequestDetail | null | undefined }) => {
      if (!active || !data || data.state !== 'OPEN') return false
      return data.checks.some((check) => check.normalizedState === 'PENDING') ? 20_000 : false
    },
    [active]
  )

  const detailQuery = usePullRequestDetailQuery(resolvedDetailTarget, {
    enabled: active && Boolean(resolvedDetailTarget),
    refreshOn: active ? ['focus', 'visible'] : undefined,
    poll: active ? pollDetail : undefined
  })

  const { refresh: refreshWorkspaceQuery } = workspaceQuery
  const { refresh: refreshDetailQuery } = detailQuery

  // When workspace status finishes a refresh and stays on the same workspace PR, revalidate detail after it.
  const detailQueryKey = pullRequestDetailQueryKey(resolvedDetailTarget)
  const lastSyncedWorkspaceRef = useRef<{ updatedAt?: number; detailKey: string }>({
    updatedAt: workspaceQuery.updatedAt,
    detailKey: detailQueryKey
  })
  useEffect(() => {
    const prev = lastSyncedWorkspaceRef.current
    lastSyncedWorkspaceRef.current = { updatedAt: workspaceQuery.updatedAt, detailKey: detailQueryKey }
    if (
      active &&
      resolvedDetailTarget?.mode === 'workspace' &&
      !workspaceQuery.error &&
      workspaceQuery.updatedAt !== undefined &&
      prev.updatedAt !== undefined &&
      workspaceQuery.updatedAt !== prev.updatedAt &&
      prev.detailKey === detailQueryKey
    ) {
      void refreshDetailQuery({ force: true })
    }
  }, [
    active,
    detailQueryKey,
    refreshDetailQuery,
    resolvedDetailTarget?.mode,
    workspaceQuery.error,
    workspaceQuery.updatedAt
  ])

  const activeError = workspaceQuery.error ?? detailQuery.error
  const pluginDisabled = (activeError as { code?: string } | undefined)?.code === PluginErrorCode.UNAVAILABLE
  const errorMsg =
    activeError && !pluginDisabled ? (activeError instanceof Error ? activeError.message : String(activeError)) : null
  const loading = workspaceQuery.isFetching || detailQuery.isFetching
  // Never retain stale writable PR state after a failed refresh.
  const detail: PullRequestDetail | AccountPullRequestDetail | null = activeError ? null : (detailQuery.data ?? null)
  const accountDetail: AccountPullRequestDetail | null =
    detail && 'isCrossRepository' in detail ? (detail as AccountPullRequestDetail) : null
  const activeBoundHost = resolvedDetailTarget?.mode === 'repo' ? (resolvedDetailTarget.host ?? null) : null

  const detailRepo = useMemo(() => {
    if (!accountDetail) return null
    const host = accountDetail.host?.trim() || selectedPr?.host?.trim() || activeBoundHost?.trim() || undefined
    return { host, owner: accountDetail.owner, repo: accountDetail.repo }
  }, [accountDetail, activeBoundHost, selectedPr?.host])

  const verifiedRepoTarget = useMemo(() => {
    if (!detailRepo) return null
    if (!detailRepo.host || !detailRepo.owner || !detailRepo.repo) return null
    if (selectedPr?.host && detailRepo.host.toLowerCase() !== selectedPr.host.trim().toLowerCase()) return null
    return { host: detailRepo.host, owner: detailRepo.owner, repo: detailRepo.repo }
  }, [detailRepo, selectedPr?.host])

  const expectedWorkspaceRepo = useMemo(
    () => (detailRepo ? undefined : getExpectedRepoFromView(detail, status)),
    [detail, detailRepo, status]
  )

  const canWritePr = Boolean(detail && (detailRepo ? verifiedRepoTarget : expectedWorkspaceRepo))

  const activePrDraftKey = useMemo(() => {
    if (!detail) return null
    const repoIdentity = verifiedRepoTarget ?? expectedWorkspaceRepo
    const baseKey = getPrTargetKey(repoIdentity, detail.number)
    const viewer = detail.viewerLogin?.trim().toLowerCase() ?? ''
    return viewer ? `${baseKey}::${viewer}` : baseKey
  }, [detail, expectedWorkspaceRepo, verifiedRepoTarget])

  const activeDraft = activePrDraftKey ? (draftsByPrKey[activePrDraftKey] ?? EMPTY_PR_DRAFT) : EMPTY_PR_DRAFT
  const newComment = activeDraft.comment
  const reviewBody = activeDraft.reviewBody
  const replyDrafts = activeDraft.replyDrafts

  const updateActiveDraft = useCallback(
    (updater: (prev: PrRightPanelDraft) => PrRightPanelDraft) => {
      if (!activePrDraftKey) return
      setDraftsByPrKey((prev) => ({
        ...prev,
        [activePrDraftKey]: updater(prev[activePrDraftKey] ?? EMPTY_PR_DRAFT)
      }))
    },
    [activePrDraftKey]
  )

  const activePendingMerge =
    pendingMerge && activePrDraftKey && pendingMerge.targetKey === activePrDraftKey ? pendingMerge : null

  useEffect(() => {
    if (!detail) {
      setExpandedLogs({})
      return
    }
    const validCheckIds = new Set(detail.checks.map((check) => check.id))
    setExpandedLogs((prev) => {
      const entries = Object.entries(prev).filter(([checkId]) => validCheckIds.has(checkId))
      return entries.length === Object.keys(prev).length ? prev : Object.fromEntries(entries)
    })
  }, [detail])

  const loadData = useCallback(async () => {
    if (workspacePath && resolvedDetailTarget?.mode === 'workspace') {
      await refreshWorkspaceQuery({ force: true })
      return
    }
    await Promise.all([
      workspacePath ? refreshWorkspaceQuery({ force: true }) : Promise.resolve(),
      resolvedDetailTarget ? refreshDetailQuery({ force: true }) : Promise.resolve()
    ])
  }, [refreshDetailQuery, refreshWorkspaceQuery, resolvedDetailTarget, workspacePath])

  useEffect(() => {
    latestWorkspaceRef.current = workspacePath
    detailTargetRef.current = null
    createDraftTouchedRef.current = false
    setPendingMerge(null)
    setReviewPopoverOpen(false)
    setSubmitting(false)
    setExpandedLogs({})
    setShowCreatePrForm(false)
    setCreateDraft(false)
  }, [workspacePath, panelScopeKey])

  // Record active PR target after scope reset so warm mounts track PR transitions cleanly.
  useEffect(() => {
    const nextKey = activePrDraftKey
    if (detailTargetRef.current && nextKey !== detailTargetRef.current) {
      setPendingMerge(null)
      setReviewPopoverOpen(false)
      setExpandedLogs({})
    }
    detailTargetRef.current = nextKey
  }, [activePrDraftKey, workspacePath, panelScopeKey])

  // Apply configured draft default after scope reset so warm mounts preserve `prDefaultDraft: true`.
  useEffect(() => {
    if (!createDraftTouchedRef.current && status) {
      setCreateDraft(Boolean(status.prDefaultDraft))
    }
  }, [status, workspacePath, panelScopeKey])

  useEffect(() => {
    return () => {
      latestWorkspaceRef.current = undefined
    }
  }, [])

  useEffect(() => {
    setShowCreatePrForm(false)
    createDraftTouchedRef.current = false
  }, [detail?.number])

  const handleCreatePrInline = async () => {
    const targetWorkspace = workspacePath
    if (!targetWorkspace || loading || !createTitle.trim()) return
    setSubmitting(true)
    try {
      const res = await client.action.runStacked({
        workspacePath: targetWorkspace,
        sessionId: scope.sessionId,
        action: 'commit_push_pr',
        expectedBranch: status?.branch ?? undefined,
        featureBranch: Boolean(status?.isDefaultBranch),
        prTitle: createTitle.trim(),
        prBody: createBody,
        draft: createDraft,
        baseBranch: status?.targetBranch ?? status?.defaultBranch ?? undefined
      })
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({ level: 'success', title: t('toast.action_success'), description: res.summary })
      setCreateTitle('')
      setCreateBody('')
      createDraftTouchedRef.current = false
      setCreateDraft(Boolean(status?.prDefaultDraft))
      setShowCreatePrForm(false)
      dispatchGitHubWorkspaceRefresh(targetWorkspace)
    } catch (err) {
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      if (latestWorkspaceRef.current === targetWorkspace) {
        setSubmitting(false)
      }
    }
  }

  const handleSubmitReview = async (event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES') => {
    const targetWorkspace = workspacePath
    if (!detail || !canWritePr) return
    if (!detailRepo && !targetWorkspace) return
    const submitDraftKey = activePrDraftKey
    const submittedBody = reviewBody
    setSubmitting(true)
    try {
      if (detailRepo) {
        if (!verifiedRepoTarget) return
        await client.inbox.review({ ...verifiedRepoTarget, number: detail.number, event, body: submittedBody })
      } else {
        await client.pr.review({
          workspacePath: targetWorkspace!,
          number: detail.number,
          event,
          body: submittedBody,
          expectedRepo: expectedWorkspaceRepo
        })
      }
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({ level: 'success', title: t('toast.review_submitted') })
      if (submitDraftKey) {
        setDraftsByPrKey((prev) => {
          const cur = prev[submitDraftKey]
          if (!cur || cur.reviewBody !== submittedBody) return prev
          return { ...prev, [submitDraftKey]: { ...cur, reviewBody: '' } }
        })
      }
      if (detailTargetRef.current === submitDraftKey) {
        setReviewPopoverOpen(false)
      }
      if (targetWorkspace) dispatchGitHubWorkspaceRefresh(targetWorkspace)
      else await loadData()
    } catch (err) {
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      if (latestWorkspaceRef.current === targetWorkspace) {
        setSubmitting(false)
      }
    }
  }

  const handleAddComment = async () => {
    const targetWorkspace = workspacePath
    const body = newComment.trim()
    if (!detail || !canWritePr || !body) return
    if (!detailRepo && !targetWorkspace) return
    const submitDraftKey = activePrDraftKey
    setSubmitting(true)
    try {
      if (detailRepo) {
        if (!verifiedRepoTarget) return
        await client.inbox.comment({ ...verifiedRepoTarget, number: detail.number, body })
      } else {
        await client.pr.comment({
          workspacePath: targetWorkspace!,
          number: detail.number,
          body,
          expectedRepo: expectedWorkspaceRepo
        })
      }
      if (latestWorkspaceRef.current !== targetWorkspace) return
      if (submitDraftKey) {
        setDraftsByPrKey((prev) => {
          const cur = prev[submitDraftKey]
          if (!cur || cur.comment !== newComment) return prev
          return { ...prev, [submitDraftKey]: { ...cur, comment: '' } }
        })
      }
      notify({ level: 'success', title: t('toast.comment_posted') })
      await loadData()
    } catch (err) {
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      if (latestWorkspaceRef.current === targetWorkspace) {
        setSubmitting(false)
      }
    }
  }

  const handleMerge = async (method: PrMergeMethod, bypassBranchProtection = false) => {
    const targetWorkspace = workspacePath
    if (!detail || !canWritePr) return
    if (!detailRepo && !targetWorkspace) return
    setSubmitting(true)
    try {
      const res =
        detailRepo && accountDetail
          ? (() => {
              if (!verifiedRepoTarget) throw new Error('Unverified repository host identity')
              return client.inbox.merge({
                ...verifiedRepoTarget,
                number: accountDetail.number,
                method,
                deleteBranch: !accountDetail.isCrossRepository && deleteBranchOnMerge,
                headRefName: accountDetail.headRefName,
                headRefOid: accountDetail.headRefOid ?? undefined,
                ...(bypassBranchProtection ? { bypassBranchProtection: true } : {})
              })
            })()
          : client.pr.merge({
              workspacePath: targetWorkspace!,
              number: detail.number,
              method,
              deleteBranch: deleteBranchOnMerge,
              expectedRepo: expectedWorkspaceRepo,
              ...(bypassBranchProtection ? { bypassBranchProtection: true } : {})
            })
      const awaited = await res
      if (latestWorkspaceRef.current !== targetWorkspace) return
      if (awaited.status === 'queued') {
        notify({ level: 'info', title: t('toast.pr_merge_queued', { number: detail.number }) })
      } else if (awaited.status === 'accepted') {
        notify({
          level: awaited.cleanupWarning ? 'warn' : 'info',
          title: t('toast.pr_merge_accepted', { number: detail.number }),
          ...(awaited.cleanupWarning ? { description: awaited.cleanupWarning } : {})
        })
      } else if (awaited.cleanupWarning) {
        notify({
          level: 'warn',
          title: t('toast.pr_merged_cleanup_warning', { number: detail.number }),
          description: awaited.cleanupWarning
        })
      } else {
        notify({ level: 'success', title: t('toast.pr_merged', { number: detail.number }) })
      }
      if (targetWorkspace) dispatchGitHubWorkspaceRefresh(targetWorkspace)
      else await loadData()
    } catch (err) {
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      if (latestWorkspaceRef.current === targetWorkspace) {
        setSubmitting(false)
      }
    }
  }

  const handleToggleCheckLog = async (check: PullRequestCheck) => {
    const targetWorkspace = workspacePath
    if (!check.runId || (!verifiedRepoTarget && !targetWorkspace)) return
    const existing = expandedLogs[check.id]
    if (existing) {
      setExpandedLogs((prev) => {
        const next = { ...prev }
        delete next[check.id]
        return next
      })
      return
    }
    setExpandedLogs((prev) => ({ ...prev, [check.id]: { loading: true } }))
    try {
      const res = await client.pr.checkLog({
        ...(verifiedRepoTarget
          ? { host: verifiedRepoTarget.host, owner: verifiedRepoTarget.owner, repo: verifiedRepoTarget.repo }
          : { workspacePath: targetWorkspace! }),
        runId: check.runId,
        jobId: check.jobId,
        jobName: check.name
      })
      if (latestWorkspaceRef.current !== targetWorkspace) return
      setExpandedLogs((prev) => ({
        ...prev,
        [check.id]: { loading: false, log: res.log, truncated: res.truncated, scope: res.scope }
      }))
    } catch (err) {
      if (latestWorkspaceRef.current !== targetWorkspace) return
      setExpandedLogs((prev) => ({
        ...prev,
        [check.id]: { loading: false, error: err instanceof Error ? err.message : String(err) }
      }))
    }
  }

  const submitAgentPrompt = async (prompt: string, targetSessionId = scope.sessionId) => {
    if (!mountedRef.current || !activeRef.current || latestSessionIdRef.current !== targetSessionId) return
    if (!agentApi) {
      notify({ level: 'warn', title: t('toast.agent_prompt_rejected') })
      return
    }
    try {
      const sent = await agentApi.turns.submit(targetSessionId, prompt)
      if (!mountedRef.current) return
      if (!sent) {
        notify({ level: 'warn', title: t('toast.agent_prompt_rejected') })
        return
      }
      notify({ level: 'info', title: t('toast.sent_to_agent') })
    } catch (err) {
      if (!mountedRef.current) return
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    }
  }

  const handleAutofixCheck = async (check: PullRequestCheck) => {
    if (!detail) return
    const targetSessionId = scope.sessionId
    const cachedLog = expandedLogs[check.id]
    let logExcerpt = cachedLog?.log
    let logScope = cachedLog?.scope
    if (!logExcerpt && check.runId && (verifiedRepoTarget || workspacePath)) {
      try {
        const res = await client.pr.checkLog({
          ...(verifiedRepoTarget
            ? { host: verifiedRepoTarget.host, owner: verifiedRepoTarget.owner, repo: verifiedRepoTarget.repo }
            : { workspacePath: workspacePath! }),
          runId: check.runId,
          jobId: check.jobId,
          jobName: check.name
        })
        logExcerpt = res.log
        logScope = res.scope
      } catch {
        // Proceed without log excerpt if log fetch fails.
      }
    }
    if (!mountedRef.current || !activeRef.current || latestSessionIdRef.current !== targetSessionId) return
    const prompt = buildAutofixPrompt({
      prNumber: detail.number,
      prTitle: detail.title,
      check,
      logExcerpt,
      logScope
    })
    await submitAgentPrompt(prompt, targetSessionId)
  }

  const handleReplyThread = async (threadId: string) => {
    const targetWorkspace = workspacePath
    if (!detail || !canWritePr) return
    if (!detailRepo && !targetWorkspace) return
    const body = replyDrafts[threadId]?.trim()
    if (!body) return
    const submitDraftKey = activePrDraftKey
    setSubmitting(true)
    try {
      if (detailRepo) {
        if (!verifiedRepoTarget) return
        await client.inbox.replyThread({ ...verifiedRepoTarget, number: detail.number, threadId, body })
      } else {
        await client.pr.replyThread({
          workspacePath: targetWorkspace!,
          number: detail.number,
          threadId,
          body,
          expectedRepo: expectedWorkspaceRepo
        })
      }
      if (latestWorkspaceRef.current !== targetWorkspace) return
      if (submitDraftKey) {
        setDraftsByPrKey((prev) => {
          const cur = prev[submitDraftKey]
          if (!cur || cur.replyDrafts[threadId] !== replyDrafts[threadId]) return prev
          return {
            ...prev,
            [submitDraftKey]: {
              ...cur,
              replyDrafts: { ...cur.replyDrafts, [threadId]: '' }
            }
          }
        })
      }
      await loadData()
    } catch (err) {
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      if (latestWorkspaceRef.current === targetWorkspace) {
        setSubmitting(false)
      }
    }
  }

  const handleResolveThread = async (thread: PullRequestReviewThread) => {
    const targetWorkspace = workspacePath
    if (!detail || !canWritePr) return
    if (!detailRepo && !targetWorkspace) return
    setSubmitting(true)
    try {
      if (detailRepo) {
        if (!verifiedRepoTarget) return
        await client.inbox.resolveThread({
          host: verifiedRepoTarget.host,
          threadId: thread.id,
          resolved: !thread.isResolved
        })
      } else {
        await client.pr.resolveThread({
          workspacePath: targetWorkspace!,
          threadId: thread.id,
          resolved: !thread.isResolved,
          expectedRepo: expectedWorkspaceRepo
        })
      }
      if (latestWorkspaceRef.current !== targetWorkspace) return
      await loadData()
    } catch (err) {
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      if (latestWorkspaceRef.current === targetWorkspace) {
        setSubmitting(false)
      }
    }
  }

  const handleAddressThread = async (thread: PullRequestReviewThread) => {
    if (!detail) return
    const prompt = buildReviewAddressPrompt({
      prNumber: detail.number,
      prTitle: detail.title,
      thread
    })
    await submitAgentPrompt(prompt)
  }

  const visibleThreads = useMemo(() => {
    if (!detail) return []
    return showResolvedThreads ? detail.reviewThreads : detail.reviewThreads.filter((thread) => !thread.isResolved)
  }, [detail, showResolvedThreads])

  const defaultMergeMethod = status?.prDefaultMergeMethod ?? 'squash'
  const orderedMergeMethods = useMemo<readonly PrMergeMethod[]>(() => {
    return [defaultMergeMethod, ...MERGE_METHODS_ORDER.filter((method) => method !== defaultMergeMethod)]
  }, [defaultMergeMethod])

  const mergeBlock = useMemo(() => (detail ? resolveMergeBlock(detail) : null), [detail])
  const mergeBlockReason = mergeBlock ? t(mergeBlock.reasonKey) : null
  const mergeBypassAvailable = useMemo(() => (detail ? canBypassMergeRequirements(detail) : false), [detail])

  if (pluginDisabled) {
    return <div className="p-4 text-xs text-muted-foreground">{t('settings.status.enable_hint')}</div>
  }

  // State 1: Not a Git / GitHub repository
  if (!detail && !repoScope && status && (!status.isGitRepo || !status.isGitHubRepo)) {
    return (
      <div
        data-testid="github-pr-panel"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <GitPullRequest className="size-8 text-foreground-tertiary" />
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">{t('panel.no_github_repo.title')}</p>
          <p className="max-w-xs text-xs text-muted-foreground">{t('panel.no_github_repo.description')}</p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => void loadData()}>
          <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
          <span>{t('common.recheck')}</span>
        </Button>
      </div>
    )
  }

  // State 2: gh CLI missing or unauthenticated
  if (!detail && !repoScope && status && (!status.ghInstalled || !status.ghAuthenticated)) {
    return (
      <div data-testid="github-pr-panel" className="flex h-full flex-col gap-4 p-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-start gap-2.5">
            <Terminal className="mt-0.5 size-4 shrink-0 text-warning" />
            <div className="space-y-1.5">
              <h3 className="text-sm font-medium text-foreground">
                {status.ghInstalled ? t('setup.login_title') : t('setup.install_title')}
              </h3>
              <p className="text-xs text-muted-foreground">
                {status.ghInstalled ? t('setup.login_hint') : t('setup.install_hint')}
              </p>
              <pre className="mt-2 overflow-x-auto rounded-md bg-muted px-2.5 py-2 font-mono text-[11px] text-foreground">
                {status.ghInstalled ? 'gh auth login' : 'brew install gh\ngh auth login'}
              </pre>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openExternalUrl('https://cli.github.com/')}>
              <ExternalLink className="size-3.5" />
              <span>{t('setup.open_docs')}</span>
            </Button>
            <Button type="button" size="sm" disabled={loading} onClick={() => void loadData()}>
              <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
              <span>{t('common.recheck')}</span>
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const hasTargetPr = resolveSelectedPrRepoScope(selectedPr, status) !== null || uniqueBoundPr !== null

  // Loading initial status or PR detail
  if (loading && !detail && (!status || hasTargetPr)) {
    return (
      <div data-testid="github-pr-panel" aria-busy="true" className="flex h-full flex-col gap-3 p-4">
        <span className="sr-only">{t('common.loading')}</span>
        <div className="flex items-center gap-2">
          <Skeleton className="h-5 w-16 rounded-full" />
          <Skeleton className="h-4 w-20" />
        </div>
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-5 w-full" />
        <div className="flex gap-2">
          <Skeleton className="h-7 w-16" />
          <Skeleton className="h-7 w-20" />
        </div>
        <Skeleton className="mt-2 h-8 w-full rounded-lg" />
        <Skeleton className="h-24 w-full rounded-lg" />
      </div>
    )
  }

  // Error state when PR status or detail read failed
  if ((status?.prError && !status.pr) || (!detail && errorMsg)) {
    const readError = status?.prError || errorMsg
    return (
      <div
        data-testid="github-pr-panel"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <AlertTriangle className="size-8 text-amber-500" />
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">{t('panel.pr_error.title')}</p>
          <p className="max-w-xs text-xs text-muted-foreground">{readError}</p>
        </div>
        <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => void loadData()}>
          <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
          <span>{t('common.retry')}</span>
        </Button>
      </div>
    )
  }

  // State 3: Valid GitHub repo + authenticated gh CLI, no open PR on current branch
  if (status && !detail) {
    return (
      <div data-testid="github-pr-panel" className="flex h-full flex-col gap-4 p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <GitBranch className="size-3.5 shrink-0" />
            <span className="truncate font-medium text-foreground">{status.branch ?? 'HEAD'}</span>
            {status.dirtyCount > 0 && (
              <Badge variant="secondary">{t('header.status.dirty_count', { count: status.dirtyCount })}</Badge>
            )}
            {status.ahead > 0 && <Badge variant="outline">+{status.ahead}</Badge>}
          </div>
          <Tooltip content={t('common.refresh')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('common.refresh')}
              className="text-muted-foreground"
              disabled={loading}
              onClick={() => void loadData()}>
              <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
            </Button>
          </Tooltip>
        </div>

        <div className="rounded-xl border border-border bg-card p-4">
          <h3 className="text-sm font-medium text-foreground">{t('panel.no_pr.title')}</h3>
          <p className="mt-1 text-xs text-muted-foreground">
            {status.isDefaultBranch
              ? t('panel.no_pr.default_branch_hint', { branch: status.branch ?? 'main' })
              : t('panel.no_pr.feature_branch_hint', { branch: status.branch ?? '' })}
          </p>

          <div className="mt-4 space-y-3">
            <div className="space-y-1">
              <Label htmlFor="inline-pr-title">{t('dialog.pr_title_label')}</Label>
              <Input
                id="inline-pr-title"
                value={createTitle}
                onChange={(e) => setCreateTitle(e.target.value)}
                placeholder={t('dialog.pr_title_placeholder')}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="inline-pr-body">{t('dialog.pr_body_label')}</Label>
              <Textarea.Input
                id="inline-pr-body"
                rows={4}
                value={createBody}
                onChange={(e) => setCreateBody(e.target.value)}
                placeholder={t('dialog.pr_body_placeholder')}
              />
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={createDraft}
                onCheckedChange={(checked) => {
                  createDraftTouchedRef.current = true
                  setCreateDraft(Boolean(checked))
                }}
              />
              <span>{t('dialog.pr_draft_label')}</span>
            </label>
            <Button
              type="button"
              size="sm"
              className="w-full"
              disabled={submitting || loading || status.hasConflicts || !createTitle.trim()}
              onClick={() => void handleCreatePrInline()}>
              {submitting && <Loader2 className="size-3.5 animate-spin" />}
              <span>{t('dialog.create_pr.submit')}</span>
            </Button>
          </div>
        </div>
      </div>
    )
  }

  if (!detail) return null

  const supportsArtifacts = detail.host === 'github.com'
  const unresolvedCount = detail.reviewThreads.filter((thread) => !thread.isResolved).length
  const failedCheckCount = detail.checks.filter(
    (check) => check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED'
  ).length

  // State 4: Full T3-style PullRequestDetailPanel
  return (
    <div data-testid="github-pr-panel" className="flex h-full flex-col overflow-hidden">
      {/* PR Header */}
      <div className="space-y-2 border-b border-border-subtle px-4 py-3">
        <div className="flex items-center gap-1.5">
          <PrStateBadge state={detail.state} isDraft={detail.isDraft} t={t} />
          <span className="text-xs text-muted-foreground tabular-nums">#{detail.number}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">@{detail.author}</span>
          {isSelectedPrDifferentFromWorkspacePr(selectedPr, status) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-5 shrink-0 px-1.5 text-[11px] text-muted-foreground"
              onClick={() => setSelectedGitHubPr(null)}>
              {t('details.pr.back_to_branch')}
            </Button>
          )}
          <div className="ms-auto flex shrink-0 items-center gap-0.5">
            <Tooltip content={t('common.refresh')}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('common.refresh')}
                className="text-muted-foreground"
                disabled={loading}
                onClick={() => void loadData()}>
                <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
              </Button>
            </Tooltip>
            <Tooltip content={t('pr.open_in_browser')} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('pr.open_in_browser')}
                className="text-muted-foreground"
                onClick={() => openExternalUrl(detail.url)}>
                <ExternalLink className="size-3.5" />
              </Button>
            </Tooltip>
          </div>
        </div>

        <h2 title={detail.title} className="line-clamp-3 text-sm leading-snug font-semibold text-foreground">
          {detail.title}
        </h2>

        <div className="space-y-1.5 text-[11px] text-muted-foreground">
          <div
            title={`${detail.headRefName} → ${detail.baseRefName}`}
            className="flex max-w-full min-w-0 items-center gap-1 overflow-hidden rounded bg-muted px-1.5 py-0.5 font-mono">
            <span className="min-w-0 truncate text-foreground">{detail.headRefName}</span>
            <span className="shrink-0">→</span>
            <span className="min-w-0 shrink-[3] truncate">{detail.baseRefName}</span>
          </div>
          <div className="flex items-center gap-1.5 tabular-nums">
            <span className="text-success">+{detail.additions}</span>
            <span className="text-error">−{detail.deletions}</span>
            <span>· {t('pr.changed_files', { count: detail.changedFiles })}</span>
          </div>
        </div>

        {/* Review & Merge Toolbar */}
        {detail.state === 'OPEN' ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Popover open={reviewPopoverOpen} onOpenChange={setReviewPopoverOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canWritePr}
                  className="h-7 gap-1.5 text-xs">
                  <ShieldCheck className="size-3.5" />
                  <span>{t('pr.review.button')}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-80 space-y-2.5 p-3">
                <div className="text-xs font-medium text-foreground">{t('pr.review.title')}</div>
                <Textarea.Input
                  rows={3}
                  disabled={!canWritePr}
                  value={reviewBody}
                  onChange={(e) => updateActiveDraft((prev) => ({ ...prev, reviewBody: e.target.value }))}
                  placeholder={t('pr.review.placeholder')}
                />
                <div className="flex flex-wrap items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={submitting || !canWritePr || !reviewBody.trim()}
                    onClick={() => void handleSubmitReview('COMMENT')}>
                    {t('pr.review.comment')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    disabled={submitting || !canWritePr || !reviewBody.trim()}
                    onClick={() => void handleSubmitReview('REQUEST_CHANGES')}>
                    {t('pr.review.request_changes')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={submitting || !canWritePr}
                    onClick={() => void handleSubmitReview('APPROVE')}>
                    {t('pr.review.approve')}
                  </Button>
                </div>
              </PopoverContent>
            </Popover>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  disabled={submitting || !canWritePr || (Boolean(mergeBlockReason) && !mergeBypassAvailable)}
                  className="h-7 gap-1.5 text-xs">
                  <GitMerge className="size-3.5" />
                  <span>{t('pr.merge.button')}</span>
                  <ChevronDown className="size-3" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-60">
                <div className="px-2 py-1.5">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <Checkbox
                      checked={accountDetail?.isCrossRepository ? false : deleteBranchOnMerge}
                      disabled={submitting || Boolean(accountDetail?.isCrossRepository)}
                      onCheckedChange={(checked) => setDeleteBranchOnMerge(Boolean(checked))}
                    />
                    <span>{t('pr.merge.delete_branch')}</span>
                  </label>
                </div>
                <Separator />
                {orderedMergeMethods.map((method) => {
                  const supported = !detail.allowedMergeMethods || detail.allowedMergeMethods.includes(method)
                  return (
                    <DropdownMenuItem
                      key={method}
                      disabled={!supported || (Boolean(mergeBlockReason) && !mergeBypassAvailable)}
                      title={
                        !supported ? t('pr.merge.method_disabled') : mergeBlockReason ? mergeBlockReason : undefined
                      }
                      onSelect={() => {
                        if (supported && activePrDraftKey) {
                          setPendingMerge({
                            targetKey: activePrDraftKey,
                            method,
                            bypassBranchProtection: mergeBypassAvailable
                          })
                        }
                      }}>
                      <span className="flex w-full items-center justify-between gap-2">
                        <span>{t(MERGE_METHOD_LABEL_KEYS[method])}</span>
                        {method === defaultMergeMethod && supported && (
                          <span className="text-[10px] text-muted-foreground">{t('pr.merge.default_badge')}</span>
                        )}
                      </span>
                    </DropdownMenuItem>
                  )
                })}
              </DropdownMenuContent>
            </DropdownMenu>
            {mergeBlockReason && <span className="text-[11px] text-warning">{mergeBlockReason}</span>}
          </div>
        ) : (
          <div className="space-y-2.5 pt-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1.5 text-xs"
                disabled={submitting || Boolean(status?.hasConflicts)}
                onClick={() => {
                  if (!showCreatePrForm && !createDraftTouchedRef.current) {
                    setCreateDraft(Boolean(status?.prDefaultDraft))
                  }
                  setShowCreatePrForm((prev) => !prev)
                }}>
                <GitPullRequest className="size-3.5" />
                <span>{t('header.menu.create_pr')}</span>
              </Button>
            </div>
            {showCreatePrForm && (
              <div className="space-y-2.5 rounded-lg border border-border bg-card p-3">
                <div className="space-y-1">
                  <Label htmlFor="closed-pr-inline-title">{t('dialog.pr_title_label')}</Label>
                  <Input
                    id="closed-pr-inline-title"
                    value={createTitle}
                    onChange={(e) => setCreateTitle(e.target.value)}
                    placeholder={t('dialog.pr_title_placeholder')}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="closed-pr-inline-body">{t('dialog.pr_body_label')}</Label>
                  <Textarea.Input
                    id="closed-pr-inline-body"
                    rows={3}
                    value={createBody}
                    onChange={(e) => setCreateBody(e.target.value)}
                    placeholder={t('dialog.pr_body_placeholder')}
                  />
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                  <Checkbox
                    checked={createDraft}
                    onCheckedChange={(checked) => {
                      createDraftTouchedRef.current = true
                      setCreateDraft(Boolean(checked))
                    }}
                  />
                  <span>{t('dialog.pr_draft_label')}</span>
                </label>
                <div className="flex items-center justify-end gap-2">
                  <Button type="button" variant="ghost" size="sm" onClick={() => setShowCreatePrForm(false)}>
                    {t('common.cancel')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={submitting || loading || Boolean(status?.hasConflicts) || !createTitle.trim()}
                    onClick={() => void handleCreatePrInline()}>
                    {submitting && <Loader2 className="size-3.5 animate-spin" />}
                    <span>{t('dialog.create_pr.submit')}</span>
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <Tabs
        value={tab === 'artifacts' && !supportsArtifacts ? 'overview' : tab}
        onValueChange={(value) => setTab(value as 'overview' | 'checks' | 'reviews' | 'artifacts')}
        className="flex min-h-0 flex-1 flex-col">
        <TabsList className="mx-4 mt-2.5 w-auto shrink-0 justify-start overflow-x-auto [&>*]:shrink-0">
          <TabsTrigger value="overview" className="text-xs">
            {t('pr.tabs.overview')}
          </TabsTrigger>
          <TabsTrigger value="checks" className="gap-1 text-xs">
            <span>{t('pr.tabs.checks')}</span>
            {failedCheckCount > 0 ? (
              <TabCount className="bg-error-subtle text-error-subtle-foreground">{failedCheckCount}</TabCount>
            ) : (
              detail.checks.length > 0 && <TabCount>{detail.checks.length}</TabCount>
            )}
          </TabsTrigger>
          <TabsTrigger value="reviews" className="gap-1 text-xs">
            <span>{t('pr.tabs.reviews')}</span>
            {unresolvedCount > 0 && (
              <TabCount className="bg-warning-subtle text-warning-subtle-foreground">{unresolvedCount}</TabCount>
            )}
          </TabsTrigger>
          {supportsArtifacts && (
            <TabsTrigger value="artifacts" className="text-xs">
              {t('pr.tabs.artifacts')}
            </TabsTrigger>
          )}
        </TabsList>

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          <TabsContent value="artifacts" className="min-w-0 p-4">
            {tab === 'artifacts' && supportsArtifacts && (
              <GitHubPrArtifactsTab key={detail.url} detail={detail} onOpenUrl={openExternalUrl} />
            )}
          </TabsContent>
          <TabsContent
            value="overview"
            className="min-w-0 space-y-4 p-4 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150">
            {detail.body.trim() ? (
              <CollapsibleMarkdown key={detail.number} content={detail.body} onOpenUrl={openExternalUrl} t={t} />
            ) : (
              <p className="text-xs text-muted-foreground">{t('pr.overview.empty_body')}</p>
            )}

            {detail.reviews.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-medium text-muted-foreground">{t('pr.overview.reviews_heading')}</h4>
                <div className="space-y-1.5">
                  {detail.reviews.map((review) => (
                    <div
                      key={review.id}
                      className="space-y-1.5 rounded-lg border border-border-subtle bg-card px-3 py-2.5 text-xs">
                      <CommentHeader
                        author={review.author}
                        avatarUrl={review.authorAvatarUrl}
                        isBot={review.isBot}
                        createdAt={review.submittedAt ?? ''}
                        extra={<ReviewStateBadge state={review.state} t={t} />}
                        onOpenUrl={openExternalUrl}
                        t={t}
                      />
                      {review.body.trim() && <IssueMarkdownBody content={review.body} onOpenUrl={openExternalUrl} />}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-2">
              <h4 className="text-xs font-medium text-muted-foreground">{t('pr.overview.comments_heading')}</h4>
              {detail.comments.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('pr.overview.no_comments')}</p>
              ) : (
                <div className="space-y-2">
                  {detail.comments.map((comment) => (
                    <div
                      key={comment.id}
                      className="space-y-1.5 rounded-lg border border-border-subtle bg-card px-3 py-2.5 text-xs">
                      <CommentHeader
                        author={comment.author}
                        avatarUrl={comment.authorAvatarUrl}
                        isBot={comment.isBot}
                        createdAt={comment.createdAt}
                        url={comment.url}
                        onOpenUrl={openExternalUrl}
                        t={t}
                      />
                      <IssueMarkdownBody content={comment.body} onOpenUrl={openExternalUrl} />
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-2 pt-1">
                <Textarea.Input
                  rows={2}
                  disabled={!canWritePr}
                  value={newComment}
                  onChange={(e) => updateActiveDraft((prev) => ({ ...prev, comment: e.target.value }))}
                  placeholder={t('pr.overview.add_comment_placeholder')}
                />
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={submitting || !canWritePr || !newComment.trim()}
                    onClick={() => void handleAddComment()}>
                    <MessageSquare className="size-3.5" />
                    <span>{t('pr.overview.post_comment')}</span>
                  </Button>
                </div>
              </div>
            </div>
          </TabsContent>

          <TabsContent
            value="checks"
            className="space-y-2 p-4 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150">
            {detail.checks.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('pr.checks.empty')}</p>
            ) : (
              detail.checks.map((check) => {
                const failed = check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED'
                const logEntry = expandedLogs[check.id]
                return (
                  <div key={check.id} className="rounded-lg border border-border-subtle bg-card p-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <CheckStateIcon state={check.normalizedState} />
                        <span className="truncate font-medium text-foreground">{check.name}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {failed && check.runId && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 px-1.5 text-[11px]"
                            onClick={() => void handleToggleCheckLog(check)}>
                            <ChevronRight
                              className={`size-3 motion-safe:transition-transform motion-safe:duration-150 ${logEntry ? 'rotate-90' : ''}`}
                            />
                            <span>{t('pr.checks.view_log')}</span>
                          </Button>
                        )}
                        {failed && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 gap-1 px-2 text-[11px]"
                            onClick={() => void handleAutofixCheck(check)}>
                            <Sparkles className="size-3" />
                            <span>{t('pr.checks.autofix')}</span>
                          </Button>
                        )}
                        {check.detailsUrl && (
                          <Tooltip content={t('pr.open_in_browser')} asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={t('pr.open_in_browser')}
                              className="size-6 text-muted-foreground"
                              onClick={() => openExternalUrl(check.detailsUrl!)}>
                              <ExternalLink className="size-3" />
                            </Button>
                          </Tooltip>
                        )}
                      </div>
                    </div>

                    {logEntry && (
                      <div className="mt-2 rounded bg-muted p-2 font-mono text-[11px] text-foreground motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-top-1 motion-safe:duration-150">
                        {logEntry.loading ? (
                          <div className="flex items-center gap-1.5 text-muted-foreground">
                            <Loader2 className="size-3 animate-spin" />
                            <span>{t('common.loading')}</span>
                          </div>
                        ) : logEntry.error ? (
                          <p className="text-error">{logEntry.error}</p>
                        ) : (
                          <>
                            {logEntry.scope === 'run' && (
                              <p className="mb-1 text-[10px] text-muted-foreground">
                                {t('pr.checks.run_log_fallback')}
                              </p>
                            )}
                            <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all">
                              {logEntry.log || t('pr.checks.empty_log')}
                            </pre>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </TabsContent>

          <TabsContent value="reviews" className="space-y-3 p-4">
            {detail.reviewThreadsError ? (
              <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs">
                <p className="font-medium text-foreground">{t('pr.reviews.load_error')}</p>
                <p className="text-muted-foreground">{detail.reviewThreadsError}</p>
                <Button type="button" variant="outline" size="sm" disabled={loading} onClick={() => void loadData()}>
                  <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
                  <span>{t('common.retry')}</span>
                </Button>
              </div>
            ) : (
              <>
                {detail.reviewThreadsTruncated && (
                  <p className="rounded-md bg-muted/60 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                    {t('pr.reviews.truncated')}
                  </p>
                )}

                {detail.reviewThreads.length > 0 && (
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>
                      {t('pr.reviews.summary', {
                        unresolved: unresolvedCount,
                        total: detail.reviewThreads.length
                      })}
                    </span>
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <Checkbox
                        checked={showResolvedThreads}
                        onCheckedChange={(checked) => setShowResolvedThreads(Boolean(checked))}
                      />
                      <span>{t('pr.reviews.show_resolved')}</span>
                    </label>
                  </div>
                )}

                {visibleThreads.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('pr.reviews.empty')}</p>
                ) : (
                  visibleThreads.map((thread) => (
                    <div
                      key={thread.id}
                      className="space-y-2 rounded-lg border border-border/70 bg-card/40 p-3 text-xs">
                      <div className="space-y-1.5">
                        <button
                          type="button"
                          title={thread.line ? `${thread.path}:${thread.line}` : thread.path}
                          className="flex w-full min-w-0 items-center gap-1.5 text-left font-mono text-[11px] text-primary hover:underline"
                          onClick={() => sessionActions.openFileInEditor(thread.path, thread.line ?? undefined)}>
                          <FileCode2 className="size-3.5 shrink-0" />
                          <span className="truncate">
                            {thread.line ? `${thread.path}:${thread.line}` : thread.path}
                          </span>
                        </button>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-6 gap-1 px-2 text-[11px]"
                            onClick={() => void handleAddressThread(thread)}>
                            <Sparkles className="size-3" />
                            <span>{t('pr.reviews.address_with_agent')}</span>
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={submitting || !canWritePr}
                            className="h-6 px-2 text-[11px]"
                            onClick={() => void handleResolveThread(thread)}>
                            {thread.isResolved ? t('pr.reviews.unresolve') : t('pr.reviews.resolve')}
                          </Button>
                        </div>
                      </div>

                      {thread.comments.map((comment) => (
                        <div key={comment.id} className="rounded bg-muted/40 px-2.5 py-2">
                          <div className="font-medium text-foreground">@{comment.author}</div>
                          <p className="mt-0.5 whitespace-pre-wrap [overflow-wrap:anywhere] text-muted-foreground">
                            {comment.body}
                          </p>
                        </div>
                      ))}

                      {thread.commentsTruncated && (
                        <p className="text-[11px] text-muted-foreground">{t('pr.reviews.comments_truncated')}</p>
                      )}

                      <div className="flex items-center gap-1.5 pt-1">
                        <Input
                          className="h-7 text-xs"
                          disabled={!canWritePr}
                          value={replyDrafts[thread.id] ?? ''}
                          onChange={(e) =>
                            updateActiveDraft((prev) => ({
                              ...prev,
                              replyDrafts: { ...prev.replyDrafts, [thread.id]: e.target.value }
                            }))
                          }
                          placeholder={t('pr.reviews.reply_placeholder')}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 shrink-0"
                          disabled={submitting || !canWritePr || !replyDrafts[thread.id]?.trim()}
                          onClick={() => void handleReplyThread(thread.id)}>
                          {t('pr.reviews.reply')}
                        </Button>
                      </div>
                    </div>
                  ))
                )}
              </>
            )}
          </TabsContent>
        </div>
      </Tabs>

      <Dialog
        open={activePendingMerge !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) setPendingMerge(null)
        }}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('pr.merge.confirm_title', { number: detail.number })}</DialogTitle>
            {activePendingMerge && (
              <DialogDescription>
                {t(MERGE_METHOD_LABEL_KEYS[activePendingMerge.method])}
                {activePendingMerge.bypassBranchProtection && ` — ${t('pr.merge.force_confirm_description')}`}
              </DialogDescription>
            )}
          </DialogHeader>
          <DialogFooter className="gap-2 sm:justify-end">
            <Button type="button" variant="ghost" disabled={submitting} onClick={() => setPendingMerge(null)}>
              {t('pr.merge.cancel')}
            </Button>
            {activePendingMerge && (
              <Button
                type="button"
                disabled={submitting}
                onClick={() => {
                  const { method, bypassBranchProtection } = activePendingMerge
                  setPendingMerge(null)
                  void handleMerge(method, bypassBranchProtection)
                }}>
                {t(activePendingMerge.bypassBranchProtection ? 'pr.merge.force_button' : 'pr.merge.button')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

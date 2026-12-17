import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  Loader2,
  MessageSquare,
  MinusCircle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  XCircle
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { useAgent, usePluginRpcClient, usePluginTranslation, useWindow } from '@cherrystudio/plugin-sdk/ui'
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
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea
} from '@cherrystudio/ui'

import type {
  ExpectedGitHubRepo,
  GitHubRpcContract,
  PrMergeMethod,
  PullRequestCheck,
  PullRequestDetail,
  PullRequestReviewThread,
  WorkspaceGitHubStatus
} from '../server/rpcContract'
import { dispatchGitHubWorkspaceRefresh, subscribeGitHubWorkspaceRefresh } from './events'
import { buildAutofixPrompt, buildReviewAddressPrompt } from './gitActionsLogic'

const MERGE_METHOD_LABEL_KEYS: Record<PrMergeMethod, string> = {
  squash: 'pr.merge.squash',
  merge: 'pr.merge.merge',
  rebase: 'pr.merge.rebase'
}

const MERGE_METHODS_ORDER: readonly PrMergeMethod[] = ['squash', 'merge', 'rebase']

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

function CheckStateIcon({ state }: { readonly state: PullRequestCheck['normalizedState'] }) {
  if (state === 'SUCCESS') return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
  if (state === 'FAILURE' || state === 'CANCELLED') return <XCircle className="size-3.5 shrink-0 text-destructive" />
  if (state === 'PENDING') return <Loader2 className="size-3.5 shrink-0 animate-spin text-amber-500" />
  return <MinusCircle className="size-3.5 shrink-0 text-muted-foreground" />
}

function getPrBadgeVariant(
  state: PullRequestDetail['state'],
  isDraft: boolean
): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (isDraft) return 'outline'
  if (state === 'MERGED') return 'secondary'
  if (state === 'CLOSED') return 'destructive'
  return 'default'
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

  const workspacePath = scope.workspacePath
  const [loading, setLoading] = useState(false)
  const [pluginDisabled, setPluginDisabled] = useState(false)
  const [status, setStatus] = useState<WorkspaceGitHubStatus | null>(null)
  const [detail, setDetail] = useState<PullRequestDetail | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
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
  const loadSeqRef = useRef(0)
  const detailTargetRef = useRef<string | null>(null)
  const createDraftTouchedRef = useRef(false)

  const [tab, setTab] = useState<'overview' | 'checks' | 'reviews'>('overview')
  const [newComment, setNewComment] = useState('')
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)
  const [reviewBody, setReviewBody] = useState('')
  const [deleteBranchOnMerge, setDeleteBranchOnMerge] = useState(true)
  const [pendingMergeMethod, setPendingMergeMethod] = useState<PrMergeMethod | null>(null)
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

  // Reviews filter + inline reply drafts
  const [showResolvedThreads, setShowResolvedThreads] = useState(false)
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})

  const loadData = useCallback(async () => {
    const targetWorkspace = workspacePath
    const seq = ++loadSeqRef.current
    const clearWritableDetail = () => {
      detailTargetRef.current = null
      setDetail(null)
      setPendingMergeMethod(null)
      setReviewPopoverOpen(false)
      setExpandedLogs({})
    }
    if (!targetWorkspace) {
      setStatus(null)
      clearWritableDetail()
      return
    }
    setLoading(true)
    setErrorMsg(null)
    setPluginDisabled(false)
    try {
      const nextStatus = await client.workspace.status({ workspacePath: targetWorkspace })
      if (latestWorkspaceRef.current !== targetWorkspace || loadSeqRef.current !== seq) return
      const nextTargetKey = getPrTargetKey(nextStatus, nextStatus.pr?.number)
      const targetChanged = Boolean(detailTargetRef.current && nextTargetKey !== detailTargetRef.current)
      if (targetChanged) {
        clearWritableDetail()
      }
      setStatus(nextStatus)
      if (!createDraftTouchedRef.current) {
        setCreateDraft(Boolean(nextStatus.prDefaultDraft))
      }
      if (
        nextStatus.isGitHubRepo &&
        nextStatus.ghInstalled &&
        nextStatus.ghAuthenticated &&
        nextStatus.pr &&
        !nextStatus.prError
      ) {
        const nextDetail = await client.pr.detail({ workspacePath: targetWorkspace, number: nextStatus.pr.number })
        if (latestWorkspaceRef.current !== targetWorkspace || loadSeqRef.current !== seq) return
        const nextDetailTargetKey = getPrTargetKey(nextDetail ?? nextStatus, nextDetail?.number ?? nextStatus.pr.number)
        if (detailTargetRef.current && nextDetailTargetKey !== detailTargetRef.current) {
          setPendingMergeMethod(null)
          setReviewPopoverOpen(false)
        }
        detailTargetRef.current = nextDetail ? nextDetailTargetKey : null
        setDetail(nextDetail)
        if (nextDetail) {
          const validCheckIds = new Set(nextDetail.checks.map((check) => check.id))
          setExpandedLogs((prev) => {
            const entries = Object.entries(prev).filter(([checkId]) => validCheckIds.has(checkId))
            return entries.length === Object.keys(prev).length ? prev : Object.fromEntries(entries)
          })
        } else {
          setExpandedLogs({})
        }
      } else {
        clearWritableDetail()
      }
    } catch (err) {
      if (latestWorkspaceRef.current !== targetWorkspace || loadSeqRef.current !== seq) return
      // Never retain stale writable PR state from another repo/branch after a failed refresh.
      clearWritableDetail()
      const code = (err as { code?: string })?.code
      if (code === PluginErrorCode.UNAVAILABLE) {
        setPluginDisabled(true)
      } else {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (latestWorkspaceRef.current === targetWorkspace && loadSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [client, workspacePath])

  useEffect(() => {
    latestWorkspaceRef.current = workspacePath
    loadSeqRef.current += 1
    detailTargetRef.current = null
    createDraftTouchedRef.current = false
    setStatus(null)
    setDetail(null)
    setLoading(false)
    setSubmitting(false)
    setErrorMsg(null)
    setPluginDisabled(false)
    setExpandedLogs({})
    setShowCreatePrForm(false)
    setReviewPopoverOpen(false)
    setCreateDraft(false)
    setPendingMergeMethod(null)
  }, [workspacePath])

  useEffect(() => {
    return () => {
      latestWorkspaceRef.current = undefined
      loadSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    setShowCreatePrForm(false)
    createDraftTouchedRef.current = false
  }, [detail?.number])

  useEffect(() => {
    if (active) {
      void loadData()
    }
  }, [active, loadData])

  useEffect(() => {
    return subscribeGitHubWorkspaceRefresh(workspacePath, () => {
      if (active) void loadData()
    })
  }, [active, loadData, workspacePath])

  const handleCreatePrInline = async () => {
    const targetWorkspace = workspacePath
    if (!targetWorkspace || !createTitle.trim()) return
    setSubmitting(true)
    try {
      const res = await client.action.runStacked({
        workspacePath: targetWorkspace,
        action: 'commit_push_pr',
        expectedBranch: status?.branch ?? undefined,
        featureBranch: Boolean(status?.isDefaultBranch),
        prTitle: createTitle.trim(),
        prBody: createBody,
        draft: createDraft,
        baseBranch: status?.defaultBranch ?? undefined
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
    if (!targetWorkspace || !detail) return
    setSubmitting(true)
    try {
      await client.pr.review({
        workspacePath: targetWorkspace,
        number: detail.number,
        event,
        body: reviewBody,
        expectedRepo: getExpectedRepoFromView(detail, status)
      })
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({ level: 'success', title: t('toast.review_submitted') })
      setReviewBody('')
      setReviewPopoverOpen(false)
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

  const handleAddComment = async () => {
    const targetWorkspace = workspacePath
    if (!targetWorkspace || !detail || !newComment.trim()) return
    setSubmitting(true)
    try {
      await client.pr.comment({
        workspacePath: targetWorkspace,
        number: detail.number,
        body: newComment.trim(),
        expectedRepo: getExpectedRepoFromView(detail, status)
      })
      if (latestWorkspaceRef.current !== targetWorkspace) return
      setNewComment('')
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

  const handleMerge = async (method: PrMergeMethod) => {
    const targetWorkspace = workspacePath
    if (!targetWorkspace || !detail) return
    setSubmitting(true)
    try {
      const res = await client.pr.merge({
        workspacePath: targetWorkspace,
        number: detail.number,
        method,
        deleteBranch: deleteBranchOnMerge,
        expectedRepo: getExpectedRepoFromView(detail, status)
      })
      if (latestWorkspaceRef.current !== targetWorkspace) return
      if (res.status === 'queued') {
        notify({ level: 'info', title: t('toast.pr_merge_queued', { number: detail.number }) })
      } else if (res.status === 'accepted') {
        notify({
          level: res.cleanupWarning ? 'warn' : 'info',
          title: t('toast.pr_merge_accepted', { number: detail.number }),
          ...(res.cleanupWarning ? { description: res.cleanupWarning } : {})
        })
      } else if (res.cleanupWarning) {
        notify({
          level: 'warn',
          title: t('toast.pr_merged_cleanup_warning', { number: detail.number }),
          description: res.cleanupWarning
        })
      } else {
        notify({ level: 'success', title: t('toast.pr_merged', { number: detail.number }) })
      }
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

  const handleToggleCheckLog = async (check: PullRequestCheck) => {
    const targetWorkspace = workspacePath
    if (!targetWorkspace || !check.runId) return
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
        workspacePath: targetWorkspace,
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
    if (!logExcerpt && check.runId && workspacePath) {
      try {
        const res = await client.pr.checkLog({
          workspacePath,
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
    if (!targetWorkspace || !detail) return
    const body = replyDrafts[threadId]?.trim()
    if (!body) return
    setSubmitting(true)
    try {
      await client.pr.replyThread({
        workspacePath: targetWorkspace,
        number: detail.number,
        threadId,
        body,
        expectedRepo: getExpectedRepoFromView(detail, status)
      })
      if (latestWorkspaceRef.current !== targetWorkspace) return
      setReplyDrafts((prev) => ({ ...prev, [threadId]: '' }))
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
    if (!targetWorkspace) return
    setSubmitting(true)
    try {
      await client.pr.resolveThread({
        workspacePath: targetWorkspace,
        threadId: thread.id,
        resolved: !thread.isResolved,
        expectedRepo: getExpectedRepoFromView(detail, status)
      })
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

  const mergeBlockReason = useMemo(() => {
    if (!detail) return null
    if (detail.isDraft) return t('pr.merge.blocked_draft')
    if (detail.mergeable === 'CONFLICTING' || detail.mergeStateStatus === 'DIRTY') {
      return t('pr.merge.blocked_conflicts')
    }
    if (detail.mergeStateStatus === 'BLOCKED') return t('pr.merge.blocked_status')
    if (detail.allowedMergeMethods && detail.allowedMergeMethods.length === 0) {
      return t('pr.merge.blocked_no_methods')
    }
    return null
  }, [detail, t])

  if (pluginDisabled) {
    return <div className="p-4 text-xs text-muted-foreground">{t('settings.status.enable_hint')}</div>
  }

  // State 1: Not a Git / GitHub repository
  if (status && (!status.isGitRepo || !status.isGitHubRepo)) {
    return (
      <div
        data-testid="github-pr-panel"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <GitPullRequest className="size-8 text-muted-foreground/60" />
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
  if (status && (!status.ghInstalled || !status.ghAuthenticated)) {
    return (
      <div data-testid="github-pr-panel" className="flex h-full flex-col gap-4 p-4">
        <div className="rounded-xl border border-border/80 bg-card/60 p-4">
          <div className="flex items-start gap-2.5">
            <Terminal className="mt-0.5 size-4 shrink-0 text-amber-500" />
            <div className="space-y-1.5">
              <h3 className="text-sm font-medium text-foreground">
                {status.ghInstalled ? t('setup.login_title') : t('setup.install_title')}
              </h3>
              <p className="text-xs text-muted-foreground">
                {status.ghInstalled ? t('setup.login_hint') : t('setup.install_hint')}
              </p>
              <pre className="mt-2 overflow-x-auto rounded-md bg-muted/60 px-2.5 py-2 font-mono text-[11px] text-foreground">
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

  // Loading initial status or PR detail
  if (loading && (!status || (status.pr && !detail))) {
    return (
      <div
        data-testid="github-pr-panel"
        className="flex h-full items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        <span>{t('common.loading')}</span>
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
            <span className="truncate font-mono text-foreground">{status.branch ?? 'HEAD'}</span>
            {status.dirtyCount > 0 && <Badge variant="secondary">{status.dirtyCount} dirty</Badge>}
            {status.ahead > 0 && <Badge variant="outline">+{status.ahead}</Badge>}
          </div>
          <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={() => void loadData()}>
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
          </Button>
        </div>

        <div className="rounded-xl border border-border/80 bg-card/50 p-4">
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
              disabled={submitting || status.hasConflicts || !createTitle.trim()}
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

  const unresolvedCount = detail.reviewThreads.filter((thread) => !thread.isResolved).length

  // State 4: Full T3-style PullRequestDetailPanel
  return (
    <div data-testid="github-pr-panel" className="flex h-full flex-col overflow-hidden">
      {/* PR Header */}
      <div className="space-y-2.5 border-b border-border/70 px-4 py-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={getPrBadgeVariant(detail.state, detail.isDraft)}>
                {detail.isDraft ? t('pr.state.draft') : detail.state}
              </Badge>
              <span className="font-mono text-xs text-muted-foreground">#{detail.number}</span>
              <span className="text-xs text-muted-foreground">@{detail.author}</span>
            </div>
            <h2 className="text-sm leading-snug font-semibold text-foreground">{detail.title}</h2>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={loading}
              onClick={() => void loadData()}
              title={t('common.refresh')}>
              <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => openExternalUrl(detail.url)}
              title={t('pr.open_in_browser')}>
              <ExternalLink className="size-3.5" />
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-foreground">
            {detail.headRefName} → {detail.baseRefName}
          </span>
          <span className="font-mono text-emerald-600 dark:text-emerald-400">+{detail.additions}</span>
          <span className="font-mono text-destructive">-{detail.deletions}</span>
          <span>{t('pr.changed_files', { count: detail.changedFiles })}</span>
        </div>

        {/* Review & Merge Toolbar */}
        {detail.state === 'OPEN' ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Popover open={reviewPopoverOpen} onOpenChange={setReviewPopoverOpen}>
              <PopoverTrigger asChild>
                <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs">
                  <ShieldCheck className="size-3.5" />
                  <span>{t('pr.review.button')}</span>
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-80 space-y-2.5 p-3">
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

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  disabled={submitting || Boolean(mergeBlockReason)}
                  title={mergeBlockReason ?? undefined}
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
                      checked={deleteBranchOnMerge}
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
                      disabled={!supported}
                      title={supported ? undefined : t('pr.merge.method_disabled')}
                      onSelect={() => {
                        if (supported) setPendingMergeMethod(method)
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
            {mergeBlockReason && (
              <span className="text-[11px] text-amber-600 dark:text-amber-400">{mergeBlockReason}</span>
            )}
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
              <div className="space-y-2.5 rounded-lg border border-border/70 bg-card/50 p-3">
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
                    disabled={submitting || Boolean(status?.hasConflicts) || !createTitle.trim()}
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

      {/* Tabs: Overview / Checks / Reviews */}
      <Tabs
        value={tab}
        onValueChange={(value) => setTab(value as 'overview' | 'checks' | 'reviews')}
        className="flex min-h-0 flex-1 flex-col">
        <TabsList className="mx-4 mt-2.5 grid w-auto grid-cols-3">
          <TabsTrigger value="overview" className="text-xs">
            {t('pr.tabs.overview')}
          </TabsTrigger>
          <TabsTrigger value="checks" className="gap-1 text-xs">
            <span>{t('pr.tabs.checks')}</span>
            <Badge variant="secondary" className="h-4 px-1 text-[10px]">
              {detail.checks.length}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="reviews" className="gap-1 text-xs">
            <span>{t('pr.tabs.reviews')}</span>
            <Badge variant={unresolvedCount > 0 ? 'destructive' : 'secondary'} className="h-4 px-1 text-[10px]">
              {unresolvedCount}
            </Badge>
          </TabsTrigger>
        </TabsList>

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          <TabsContent value="overview" className="min-w-0 space-y-4 p-4">
            <div className="rounded-lg border border-border/70 bg-muted/20 p-3 text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground">
              {detail.body.trim() || t('pr.overview.empty_body')}
            </div>

            {detail.reviews.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-xs font-medium text-muted-foreground">{t('pr.overview.reviews_heading')}</h4>
                <div className="space-y-1.5">
                  {detail.reviews.map((review) => (
                    <div key={review.id} className="rounded-lg border border-border/60 bg-card/40 px-3 py-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-foreground">@{review.author}</span>
                        <Badge variant="outline" className="text-[10px]">
                          {review.state}
                        </Badge>
                      </div>
                      {review.body.trim() && (
                        <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{review.body}</p>
                      )}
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
                    <div key={comment.id} className="rounded-lg border border-border/60 bg-card/40 p-2.5 text-xs">
                      <div className="font-medium text-foreground">@{comment.author}</div>
                      <p className="mt-1 whitespace-pre-wrap text-muted-foreground">{comment.body}</p>
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-2 pt-1">
                <Textarea.Input
                  rows={2}
                  value={newComment}
                  onChange={(e) => setNewComment(e.target.value)}
                  placeholder={t('pr.overview.add_comment_placeholder')}
                />
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={submitting || !newComment.trim()}
                    onClick={() => void handleAddComment()}>
                    <MessageSquare className="size-3.5" />
                    <span>{t('pr.overview.post_comment')}</span>
                  </Button>
                </div>
              </div>
            </div>
          </TabsContent>

          <TabsContent value="checks" className="space-y-2 p-4">
            {detail.checks.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('pr.checks.empty')}</p>
            ) : (
              detail.checks.map((check) => {
                const failed = check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED'
                const logEntry = expandedLogs[check.id]
                return (
                  <div key={check.id} className="rounded-lg border border-border/70 bg-card/40 p-2.5 text-xs">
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
                            {logEntry ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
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
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 w-6 px-0"
                            onClick={() => openExternalUrl(check.detailsUrl!)}>
                            <ExternalLink className="size-3" />
                          </Button>
                        )}
                      </div>
                    </div>

                    {logEntry && (
                      <div className="mt-2 rounded bg-muted/60 p-2 font-mono text-[11px] text-foreground">
                        {logEntry.loading ? (
                          <div className="flex items-center gap-1.5 text-muted-foreground">
                            <Loader2 className="size-3 animate-spin" />
                            <span>{t('common.loading')}</span>
                          </div>
                        ) : logEntry.error ? (
                          <p className="text-destructive">{logEntry.error}</p>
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
                            disabled={submitting}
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
                          value={replyDrafts[thread.id] ?? ''}
                          onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [thread.id]: e.target.value }))}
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
              </>
            )}
          </TabsContent>
        </div>
      </Tabs>

      <Dialog
        open={pendingMergeMethod !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) setPendingMergeMethod(null)
        }}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('pr.merge.confirm_title', { number: detail.number })}</DialogTitle>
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

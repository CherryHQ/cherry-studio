import {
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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { useHostActions, usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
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

import type {
  AccountPullRequestDetail,
  GitHubRpcContract,
  PrMergeMethod,
  PullRequestCheck,
  PullRequestDetail,
  PullRequestReviewThread,
  WorkspaceGitHubStatus
} from '../server/rpcContract'
import {
  dispatchGitHubWorkspaceRefresh,
  getSelectedGitHubPr,
  isSelectedPrDifferentFromWorkspacePr,
  resolveSelectedPrRepoScope,
  type SelectedGitHubPr,
  setSelectedGitHubPr,
  subscribeGitHubWorkspaceRefresh,
  subscribeSelectedGitHubPr
} from './events'
import { buildAutofixPrompt, buildReviewAddressPrompt } from './gitActionsLogic'
import { invalidatePrCaches, prDetailCacheKey } from './githubDataCache'
import { CommentHeader, ReviewStateBadge, ThreadCard } from './GitHubPrConversation'
import { CheckStateIcon, MERGED_BADGE_CLASS, PrStateIcon } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'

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
  const { notify, openExternalUrl } = useHostActions()
  const sessionActions = useAgentSessionActions()

  const workspacePath = scope.workspacePath
  const panelScopeKey = `${workspacePath ?? ''}\0${scope.sessionId}`
  const latestPanelScopeKeyRef = useRef(panelScopeKey)
  latestPanelScopeKeyRef.current = panelScopeKey
  const [loading, setLoading] = useState(false)
  const [pluginDisabled, setPluginDisabled] = useState(false)
  const [status, setStatus] = useState<WorkspaceGitHubStatus | null>(null)
  const [detail, setDetail] = useState<PullRequestDetail | AccountPullRequestDetail | null>(null)
  const [selectedPr, setSelectedPr] = useState<SelectedGitHubPr | null>(() => getSelectedGitHubPr(workspacePath))
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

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

  useEffect(() => {
    setSelectedPr(getSelectedGitHubPr(workspacePath))
    return subscribeSelectedGitHubPr(workspacePath, setSelectedPr)
  }, [workspacePath])

  const repoScope = useMemo(
    () => (selectedPr?.owner && selectedPr?.repo ? { owner: selectedPr.owner, repo: selectedPr.repo } : null),
    [selectedPr]
  )

  const loadData = useCallback(async () => {
    if (!workspacePath && !repoScope) {
      setStatus(null)
      setDetail(null)
      return
    }
    setLoading(true)
    setErrorMsg(null)
    setPluginDisabled(false)
    try {
      const nextStatus = workspacePath
        ? await client.workspace.status({ workspacePath, sessionId: scope.sessionId, force: true })
        : null
      setStatus(nextStatus)
      const target = resolveSelectedPrRepoScope(selectedPr, nextStatus)
      if (target?.mode === 'repo') {
        const nextDetail = await client.inbox.detail({
          owner: target.owner,
          repo: target.repo,
          number: target.number,
          force: true
        })
        setDetail(nextDetail)
      } else if (target?.mode === 'workspace' && workspacePath) {
        const nextDetail = await client.pr.detail({ workspacePath, number: target.number })
        setDetail(nextDetail)
      } else {
        setDetail(null)
      }
    } catch (err) {
      const code = (err as { code?: string })?.code
      if (code === PluginErrorCode.UNAVAILABLE) {
        setPluginDisabled(true)
      } else {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    } finally {
      setLoading(false)
    }
  }, [client, repoScope, scope.sessionId, selectedPr, workspacePath])

  useEffect(() => {
    setShowCreatePrForm(false)
  }, [workspacePath, detail?.number])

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
    if (!workspacePath || !createTitle.trim()) return
    setSubmitting(true)
    try {
      const res = await client.action.runStacked({
        workspacePath,
        action: 'commit_push_pr',
        featureBranch: Boolean(status?.isDefaultBranch),
        prTitle: createTitle.trim(),
        prBody: createBody,
        draft: createDraft,
        baseBranch: status?.targetBranch ?? status?.defaultBranch ?? undefined
      })
      notify({ level: 'success', title: t('toast.action_success'), description: res.summary })
      setCreateTitle('')
      setCreateBody('')
      setShowCreatePrForm(false)
      dispatchGitHubWorkspaceRefresh(workspacePath)
      await loadData()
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

  const handleSubmitReview = async (event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES') => {
    if (!detail || (!workspacePath && !repoScope)) return
    setSubmitting(true)
    try {
      if (repoScope) {
        await client.inbox.review({ ...repoScope, number: detail.number, event, body: reviewBody })
        invalidatePrCaches(prDetailCacheKey(repoScope.owner, repoScope.repo, detail.number))
      } else if (workspacePath) {
        await client.pr.review({ workspacePath, number: detail.number, event, body: reviewBody })
      }
      notify({ level: 'success', title: t('toast.review_submitted') })
      setReviewBody('')
      setReviewPopoverOpen(false)
      if (workspacePath) dispatchGitHubWorkspaceRefresh(workspacePath)
      await loadData()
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
    if (!detail || !newComment.trim() || (!workspacePath && !repoScope)) return
    setSubmitting(true)
    try {
      if (repoScope) {
        await client.inbox.comment({ ...repoScope, number: detail.number, body: newComment.trim() })
        invalidatePrCaches(prDetailCacheKey(repoScope.owner, repoScope.repo, detail.number))
      } else if (workspacePath) {
        await client.pr.comment({ workspacePath, number: detail.number, body: newComment.trim() })
      }
      setNewComment('')
      notify({ level: 'success', title: t('toast.comment_posted') })
      await loadData()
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
    if (!detail || (!workspacePath && !repoScope)) return
    const isCrossRepoDetail = 'isCrossRepository' in detail && detail.isCrossRepository
    setSubmitting(true)
    try {
      if (repoScope) {
        await client.inbox.merge({
          ...repoScope,
          number: detail.number,
          method,
          deleteBranch: !isCrossRepoDetail && deleteBranchOnMerge,
          headRefName: detail.headRefName
        })
        invalidatePrCaches(prDetailCacheKey(repoScope.owner, repoScope.repo, detail.number))
      } else if (workspacePath) {
        await client.pr.merge({
          workspacePath,
          number: detail.number,
          method,
          deleteBranch: deleteBranchOnMerge
        })
      }
      notify({ level: 'success', title: t('toast.pr_merged', { number: detail.number }) })
      if (workspacePath) dispatchGitHubWorkspaceRefresh(workspacePath)
      await loadData()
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

  const handleToggleCheckLog = async (check: PullRequestCheck) => {
    if (!check.runId || (!workspacePath && !repoScope)) return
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
        ...(repoScope ? repoScope : { workspacePath: workspacePath! }),
        runId: check.runId,
        jobId: check.jobId,
        jobName: check.name
      })
      setExpandedLogs((prev) => ({
        ...prev,
        [check.id]: { loading: false, log: res.log, truncated: res.truncated, scope: res.scope }
      }))
    } catch (err) {
      setExpandedLogs((prev) => ({
        ...prev,
        [check.id]: { loading: false, error: err instanceof Error ? err.message : String(err) }
      }))
    }
  }

  const handleAutofixCheck = async (check: PullRequestCheck) => {
    if (!detail) return
    let logExcerpt = expandedLogs[check.id]?.log
    if (!logExcerpt && check.runId && (workspacePath || repoScope)) {
      try {
        const res = await client.pr.checkLog({
          ...(repoScope ? repoScope : { workspacePath: workspacePath! }),
          runId: check.runId,
          jobId: check.jobId,
          jobName: check.name
        })
        logExcerpt = res.log.slice(-6000)
      } catch {
        // Proceed without log excerpt if log fetch fails.
      }
    }
    const prompt = buildAutofixPrompt({
      prNumber: detail.number,
      prTitle: detail.title,
      check,
      logExcerpt
    })
    await sessionActions.sendAgentPrompt(prompt, { sessionId: scope.sessionId })
    notify({ level: 'info', title: t('toast.sent_to_agent') })
  }

  const handleReplyThread = async (threadId: string) => {
    if (!detail || (!workspacePath && !repoScope)) return
    const body = replyDrafts[threadId]?.trim()
    if (!body) return
    setSubmitting(true)
    try {
      if (repoScope) {
        await client.inbox.replyThread({ ...repoScope, number: detail.number, threadId, body })
      } else if (workspacePath) {
        await client.pr.replyThread({ workspacePath, number: detail.number, threadId, body })
      }
      setReplyDrafts((prev) => ({ ...prev, [threadId]: '' }))
      await loadData()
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
    if (!workspacePath && !repoScope) return
    setSubmitting(true)
    try {
      if (repoScope) {
        await client.inbox.resolveThread({ threadId: thread.id, resolved: !thread.isResolved })
      } else if (workspacePath) {
        await client.pr.resolveThread({ workspacePath, threadId: thread.id, resolved: !thread.isResolved })
      }
      await loadData()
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

  const handleAddressThread = async (thread: PullRequestReviewThread) => {
    if (!detail) return
    const prompt = buildReviewAddressPrompt({
      prNumber: detail.number,
      prTitle: detail.title,
      thread
    })
    await sessionActions.sendAgentPrompt(prompt, { sessionId: scope.sessionId })
    notify({ level: 'info', title: t('toast.sent_to_agent') })
  }

  const visibleThreads = useMemo(() => {
    if (!detail) return []
    return showResolvedThreads ? detail.reviewThreads : detail.reviewThreads.filter((thread) => !thread.isResolved)
  }, [detail, showResolvedThreads])

  const mergeBlockReason = useMemo(() => {
    if (!detail) return null
    if (detail.isDraft) return t('pr.merge.blocked_draft')
    if (detail.mergeable === 'CONFLICTING' || detail.mergeStateStatus === 'DIRTY') {
      return t('pr.merge.blocked_conflicts')
    }
    if (detail.mergeStateStatus === 'BLOCKED') return t('pr.merge.blocked_status')
    return null
  }, [detail, t])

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

  const hasTargetPr = resolveSelectedPrRepoScope(selectedPr, status) !== null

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
              <Checkbox checked={createDraft} onCheckedChange={(checked) => setCreateDraft(Boolean(checked))} />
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
        {errorMsg && <p className="text-xs text-error">{errorMsg}</p>}
      </div>
    )
  }

  if (!detail) return null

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
                  className="h-7 gap-1.5 text-xs">
                  <GitMerge className="size-3.5" />
                  <span>{t('pr.merge.button')}</span>
                  <ChevronDown className="size-3" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-56">
                <div className="px-2 py-1.5">
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <Checkbox
                      checked={'isCrossRepository' in detail && detail.isCrossRepository ? false : deleteBranchOnMerge}
                      disabled={submitting || ('isCrossRepository' in detail && detail.isCrossRepository)}
                      onCheckedChange={(checked) => setDeleteBranchOnMerge(Boolean(checked))}
                    />
                    <span>{t('pr.merge.delete_branch')}</span>
                  </label>
                </div>
                <Separator />
                <DropdownMenuItem onSelect={() => setPendingMergeMethod('squash')}>
                  {t('pr.merge.squash')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setPendingMergeMethod('merge')}>
                  {t('pr.merge.merge')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setPendingMergeMethod('rebase')}>
                  {t('pr.merge.rebase')}
                </DropdownMenuItem>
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
                  const nextOpen = !showCreatePrForm
                  setShowCreatePrForm(nextOpen)
                  if (nextOpen && workspacePath) {
                    const requestKey = panelScopeKey
                    void client.workspace
                      .status({ workspacePath, sessionId: scope.sessionId, force: true })
                      .then((next) => {
                        if (latestPanelScopeKeyRef.current === requestKey) {
                          setStatus(next)
                        }
                      })
                      .catch(() => {})
                  }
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
                  <Checkbox checked={createDraft} onCheckedChange={(checked) => setCreateDraft(Boolean(checked))} />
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
        </TabsList>

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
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

          <TabsContent
            value="reviews"
            className="space-y-3 p-4 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150">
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
                <ThreadCard
                  key={thread.id}
                  thread={thread}
                  submitting={submitting}
                  replyDraft={replyDrafts[thread.id] ?? ''}
                  onReplyDraftChange={(value) => setReplyDrafts((prev) => ({ ...prev, [thread.id]: value }))}
                  onReplyThread={() => handleReplyThread(thread.id)}
                  onResolveThread={() => handleResolveThread(thread)}
                  onOpenUrl={openExternalUrl}
                  onOpenFile={(path, line) => sessionActions.openFileInEditor(path, line ?? undefined)}
                  actions={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 gap-1 px-2 text-[11px]"
                      onClick={() => void handleAddressThread(thread)}>
                      <Sparkles className="size-3" />
                      <span>{t('pr.reviews.address_with_agent')}</span>
                    </Button>
                  }
                  t={t}
                />
              ))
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
            {pendingMergeMethod && <DialogDescription>{t(`pr.merge.${pendingMergeMethod}`)}</DialogDescription>}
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

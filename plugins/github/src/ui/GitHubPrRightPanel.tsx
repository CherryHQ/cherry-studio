import {
  FileCode2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitMerge,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles
} from 'lucide-react'
import { Activity, useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'

import {
  Badge,
  Button,
  Checkbox,
  Composer,
  ComposerFooter,
  ComposerInput,
  ComposerSubmit,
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
  Separator,
  Tabs,
  TabsContent,
  TabsList,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'

import { summarizeChecks } from '../review'
import type { ReviewModel } from '../server/pageContract'
import type { PrMergeMethod, PullRequestCheck, PullRequestDetail, PullRequestReviewThread } from '../server/rpcContract'
import { GitHubPrArtifactsTab } from './GitHubPrArtifactsTab'
import { CommentHeader, ReviewStateBadge } from './GitHubPrConversation'
import { CheckStateIcon, MERGED_BADGE_CLASS, PrStateIcon } from './githubVisuals'
import { IssueMarkdownBody } from './IssueMarkdownBody'
import { usePageInvalidation, useGitHubClient, usePluginTranslation, useWindow } from './pageApi'
import { PinnedChanges } from './PinnedChanges'
import { canBypassMergeRequirements, resolveMergeBlock, CHECK_STATE_LABEL_KEYS } from './prReviewLogic'
import { PrTab } from './PrTab'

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
  model,
  loading,
  loadData
}: {
  model: ReviewModel
  loading: boolean
  loadData: () => Promise<void>
}) {
  const { host, owner, repo, pullRequest: detail } = model
  const verifiedRepoTarget = { host, owner, repo }
  const { t } = usePluginTranslation()
  const client = useGitHubClient()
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
  const [tab, setTab] = useState<'overview' | 'checks' | 'reviews' | 'files' | 'artifacts'>('overview')
  const [draftsByPrKey, setDraftsByPrKey] = useState<Record<string, PrRightPanelDraft>>({})
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)
  const [deleteBranchOnMerge, setDeleteBranchOnMerge] = useState(true)
  const [pendingMerge, setPendingMerge] = useState<{
    readonly target: ReviewModel
    readonly method: PrMergeMethod
    readonly bypassBranchProtection: boolean
  } | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const onRefreshClick = usePageInvalidation(() => {
    if (!submitting) void loadData()
  })

  const canWritePr = !loading && !submitting

  // Checks log expansion state
  const [expandedLogs, setExpandedLogs] = useState<
    Record<string, { loading: boolean; log?: string; truncated?: boolean; scope?: 'job' | 'run'; error?: string }>
  >({})

  // Reviews filter
  const [showResolvedThreads, setShowResolvedThreads] = useState(false)

  const activePrDraftKey = JSON.stringify([host, owner, repo, detail.number, detail.viewerLogin])
  const activeDraft = draftsByPrKey[activePrDraftKey] ?? EMPTY_PR_DRAFT
  const newComment = activeDraft.comment
  const reviewBody = activeDraft.reviewBody
  const replyDrafts = activeDraft.replyDrafts

  const updateActiveDraft = useCallback(
    (updater: (prev: PrRightPanelDraft) => PrRightPanelDraft) => {
      setDraftsByPrKey((prev) => ({
        ...prev,
        [activePrDraftKey]: updater(prev[activePrDraftKey] ?? EMPTY_PR_DRAFT)
      }))
    },
    [activePrDraftKey]
  )

  const activePendingMerge = pendingMerge?.target === model ? pendingMerge : null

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

  const handleSubmitReview = async (event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES') => {
    if (!detail || !canWritePr) return
    const submitDraftKey = activePrDraftKey
    const submittedBody = reviewBody
    setSubmitting(true)
    try {
      await client.inbox.review({
        ...verifiedRepoTarget,
        number: detail.number,
        commitId: model.headRefOid,
        event,
        body: submittedBody
      })

      notify({ level: 'success', title: t('toast.review_submitted') })
      if (submitDraftKey) {
        setDraftsByPrKey((prev) => {
          const cur = prev[submitDraftKey]
          if (!cur || cur.reviewBody !== submittedBody) return prev
          return { ...prev, [submitDraftKey]: { ...cur, reviewBody: '' } }
        })
      }
      setReviewPopoverOpen(false)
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
    const body = newComment.trim()
    if (!detail || !canWritePr || !body) return
    const submitDraftKey = activePrDraftKey
    setSubmitting(true)
    try {
      await client.inbox.comment({ ...verifiedRepoTarget, number: detail.number, body })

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
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSubmitting(false)
    }
  }

  const handleMerge = async (method: PrMergeMethod, bypassBranchProtection = false) => {
    if (!detail || !canWritePr) return
    setSubmitting(true)
    try {
      const awaited = await client.inbox.merge({
        ...verifiedRepoTarget,
        number: detail.number,
        method,
        deleteBranch: !detail.isCrossRepository && deleteBranchOnMerge,
        headRefName: detail.headRefName,
        headRefOid: detail.headRefOid ?? undefined,
        ...(bypassBranchProtection ? { bypassBranchProtection: true } : {})
      })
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
    if (!check.runId) return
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
        ...verifiedRepoTarget,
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

  const submitAgentPrompt = async (method: 'autofix' | 'address', id: string) => {
    try {
      await client.agent[method]({ id })
      notify({ level: 'info', title: t('toast.sent_to_agent') })
    } catch {
      notify({ level: 'warn', title: t('toast.agent_prompt_rejected') })
    }
  }

  const handleAutofixCheck = (check: PullRequestCheck) => submitAgentPrompt('autofix', check.id)
  const handleAddressThread = (thread: PullRequestReviewThread) => submitAgentPrompt('address', thread.id)

  const handleReplyThread = async (threadId: string) => {
    if (!detail || !canWritePr) return
    const body = replyDrafts[threadId]?.trim()
    if (!body) return
    const submitDraftKey = activePrDraftKey
    setSubmitting(true)
    try {
      await client.inbox.replyThread({ ...verifiedRepoTarget, number: detail.number, threadId, body })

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
    if (!detail || !canWritePr) return
    setSubmitting(true)
    try {
      await client.inbox.resolveThread({
        host: verifiedRepoTarget.host,
        threadId: thread.id,
        resolved: !thread.isResolved
      })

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

  const visibleThreads = useMemo(() => {
    if (!detail) return []
    return showResolvedThreads ? detail.reviewThreads : detail.reviewThreads.filter((thread) => !thread.isResolved)
  }, [detail, showResolvedThreads])

  const defaultMergeMethod = model.prDefaultMergeMethod ?? 'squash'
  const orderedMergeMethods = useMemo<readonly PrMergeMethod[]>(() => {
    return [defaultMergeMethod, ...MERGE_METHODS_ORDER.filter((method) => method !== defaultMergeMethod)]
  }, [defaultMergeMethod])

  const mergeBlock = useMemo(() => (detail ? resolveMergeBlock(detail) : null), [detail])
  const mergeBlockReason = mergeBlock ? t(mergeBlock.reasonKey) : null
  const mergeBypassAvailable = useMemo(() => (detail ? canBypassMergeRequirements(detail) : false), [detail])

  const supportsArtifacts = detail.host === 'github.com'
  const unresolvedCount = detail.reviewThreads.filter((thread) => !thread.isResolved).length
  const {
    failed: failedCheckCount,
    total: totalChecks,
    overallState
  } = summarizeChecks(detail.checks, detail.checksSummary)

  return (
    <div data-testid="github-pr-panel" className="flex h-full flex-col overflow-hidden">
      {/* PR Header */}
      <div className="space-y-2 border-b border-border-subtle px-4 py-3">
        <div className="flex items-center gap-1.5">
          <PrStateBadge state={detail.state} isDraft={detail.isDraft} t={t} />
          <span className="text-xs text-muted-foreground tabular-nums">#{detail.number}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">@{detail.author}</span>
          <div className="ms-auto flex shrink-0 items-center gap-0.5">
            <Tooltip content={t('common.refresh')}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('common.refresh')}
                className="text-muted-foreground"
                disabled={loading}
                onClick={onRefreshClick}>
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
        {detail.state === 'OPEN' && (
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
                  size="sm"
                  disabled={!canWritePr}
                  name="review"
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
                      checked={detail.isCrossRepository ? false : deleteBranchOnMerge}
                      disabled={submitting || Boolean(detail.isCrossRepository)}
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
                        if (supported) {
                          setPendingMerge({
                            target: model,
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
        )}
      </div>

      <Tabs
        value={tab === 'artifacts' && !supportsArtifacts ? 'overview' : tab}
        onValueChange={(value) => setTab(value as 'overview' | 'checks' | 'reviews' | 'files' | 'artifacts')}
        className="@container/review flex min-h-0 flex-1 flex-col">
        <TabsList className="mx-4 mt-2.5 w-auto shrink-0 justify-start overflow-x-auto">
          <PrTab value="overview" label={t('pr.tabs.overview')} />
          <PrTab value="checks" label={t('pr.tabs.checks')}>
            {failedCheckCount > 0 ? (
              <TabCount className="bg-error-subtle text-error-subtle-foreground">{failedCheckCount}</TabCount>
            ) : overallState === 'FAILURE' ? (
              <CheckStateIcon state={overallState} />
            ) : (
              totalChecks > 0 && <TabCount>{totalChecks}</TabCount>
            )}
          </PrTab>
          <PrTab value="reviews" label={t('pr.tabs.reviews')}>
            {unresolvedCount > 0 && (
              <TabCount className="bg-warning-subtle text-warning-subtle-foreground">{unresolvedCount}</TabCount>
            )}
          </PrTab>

          <PrTab value="files" label={t('inbox.tabs.code')} />
          {supportsArtifacts && <PrTab value="artifacts" label={t('pr.tabs.artifacts')} />}
        </TabsList>

        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          <TabsContent value="files" className="min-w-0 p-3">
            <PinnedChanges model={model} key={model.baseRefOid + model.headRefOid} />
          </TabsContent>
          <TabsContent value="artifacts" forceMount className="data-[state=inactive]:hidden min-w-0 p-4">
            {supportsArtifacts && (
              <Activity mode={tab === 'artifacts' ? 'visible' : 'hidden'}>
                <GitHubPrArtifactsTab key={detail.url} detail={detail} onOpenUrl={openExternalUrl} />
              </Activity>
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

              <div className="pt-1">
                <Composer
                  size="sm"
                  disabled={!canWritePr}
                  canSubmit={!submitting && Boolean(newComment.trim())}
                  onSubmit={() => void handleAddComment()}>
                  <ComposerInput
                    rows={2}
                    value={newComment}
                    onChange={(e) => updateActiveDraft((prev) => ({ ...prev, comment: e.target.value }))}
                    placeholder={t('pr.overview.add_comment_placeholder')}
                  />
                  <ComposerFooter>
                    <Tooltip content={t('pr.overview.post_comment')} asChild>
                      <ComposerSubmit aria-label={t('pr.overview.post_comment')} />
                    </Tooltip>
                  </ComposerFooter>
                </Composer>
              </div>
            </div>
          </TabsContent>

          <TabsContent
            value="checks"
            className="space-y-2 p-4 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150">
            {(detail.checksSummary?.truncated || totalChecks > detail.checks.length) && (
              <div role="status" className="text-xs text-muted-foreground">
                {overallState !== 'NONE' && (
                  <div className="flex items-center gap-1 text-foreground">
                    <CheckStateIcon state={overallState} />
                    {failedCheckCount > 0
                      ? t('details.pr.checks_failed', { count: failedCheckCount })
                      : t(CHECK_STATE_LABEL_KEYS[overallState])}
                  </div>
                )}
                {t('pr.checks.truncated_hint', { loaded: detail.checks.length, total: totalChecks })}
              </div>
            )}
            {totalChecks === 0 ? (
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
                <Button type="button" variant="outline" size="sm" disabled={loading} onClick={onRefreshClick}>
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
                          onClick={() => openExternalUrl(thread.comments[0]?.url ?? detail.url)}>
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

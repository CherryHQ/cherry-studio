import { ChevronDown, GitMerge } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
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
  Separator
} from '@cherrystudio/ui'

import type { ReviewModel } from '../server/pageContract'
import type { ReviewRange } from '../server/reviewDraft'
import type {
  AccountPullRequestChecks,
  AccountPullRequestFiles,
  AccountPullRequestOverview,
  AccountPullRequestTimeline,
  PrMergeMethod,
  PrReactionContent,
  PullRequestCheck,
  PullRequestReviewThread
} from '../server/rpcContract'
import type { LoadCheckLogFn } from './GitHubPrChecksPopover'
import type { InlineCommentSubmission } from './GitHubPrCodeTab'
import { GitHubPrDetailView, type PrDetailTabKey } from './GitHubPrDetailView'
import { useGitHubClient, useGitHubPage, usePageInvalidation, usePluginTranslation, useWindow } from './pageApi'
import type { PendingReviewComment } from './prReviewDraftStore'
import { applyReactionToggle, canBypassMergeRequirements, resolveMergeBlock } from './prReviewLogic'
import { composePrDetail } from './reviewView'

const MERGE_METHOD_LABEL_KEYS: Record<PrMergeMethod, string> = {
  squash: 'pr.merge.squash',
  merge: 'pr.merge.merge',
  rebase: 'pr.merge.rebase'
}

const MERGE_METHODS_ORDER: readonly PrMergeMethod[] = ['squash', 'merge', 'rebase']

interface PrRightPanelDraft {
  readonly comment: string
  readonly replyDrafts: Readonly<Record<string, string>>
}

const EMPTY_PR_DRAFT: PrRightPanelDraft = {
  comment: '',
  replyDrafts: {}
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
  const { host, owner, repo, number, seed } = model
  const hasPreloadedDetail = Boolean(model.pullRequest)
  const verifiedRepoTarget = useMemo(() => ({ host, owner, repo }), [host, owner, repo])
  const { t } = usePluginTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const client = useGitHubClient()
  const { propose } = useGitHubPage()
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
  const notifyRef = useRef(notify)
  notifyRef.current = notify
  const openExternalUrl = useCallback(
    (url: string) => {
      void windowApi?.openExternalUrl(url).catch(() => {})
    },
    [windowApi]
  )

  const [tab, setTab] = useState<PrDetailTabKey>('overview')
  const [overviewSlice, setOverviewSlice] = useState<AccountPullRequestOverview | null>(null)
  const [overviewLoading, setOverviewLoading] = useState(!hasPreloadedDetail)
  const [overviewError, setOverviewError] = useState<string | null>(null)
  const [timelineSlice, setTimelineSlice] = useState<AccountPullRequestTimeline | null>(null)
  const [timelineLoading, setTimelineLoading] = useState(!hasPreloadedDetail)
  const [timelineError, setTimelineError] = useState<string | null>(null)
  const [checksSlice, setChecksSlice] = useState<AccountPullRequestChecks | null>(null)
  const [checksLoading, setChecksLoading] = useState(false)
  const [checksLoaded, setChecksLoaded] = useState(hasPreloadedDetail)
  const [checksError, setChecksError] = useState<string | null>(null)
  const [filesSlice, setFilesSlice] = useState<AccountPullRequestFiles | null>(null)
  const [selectedCommitOid, setSelectedCommitOid] = useState<string | null>(null)
  const [diffData, setDiffData] = useState<{
    readonly diff: string
    readonly truncated: boolean
    readonly commitOid?: string
  } | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffRevisionLoaded, setDiffRevisionLoaded] = useState<string | null>(null)
  const [diffAttemptedRevision, setDiffAttemptedRevision] = useState<string | null>(null)
  const [diffError, setDiffError] = useState<string | null>(null)
  const sliceSeqRef = useRef({ overview: 0, timeline: 0, checks: 0, diff: 0 })

  const [draftsByPrKey, setDraftsByPrKey] = useState<Record<string, PrRightPanelDraft>>({})
  const [reviewPopoverOpen, setReviewPopoverOpen] = useState(false)
  const [deleteBranchOnMerge, setDeleteBranchOnMerge] = useState(true)
  const [pendingMerge, setPendingMerge] = useState<{
    readonly target: ReviewModel
    readonly method: PrMergeMethod
    readonly bypassBranchProtection: boolean
  } | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const loadOverviewSlice = useCallback(async () => {
    if (hasPreloadedDetail) return
    const seq = ++sliceSeqRef.current.overview
    setOverviewLoading(true)
    setOverviewError(null)
    try {
      const next = await client.pr.overview({ host, owner, repo, number })
      if (sliceSeqRef.current.overview !== seq) return
      if (!next) throw new Error(tRef.current('inbox.detail_unavailable'))
      setOverviewSlice(next)
    } catch (err) {
      if (sliceSeqRef.current.overview !== seq) return
      setOverviewError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sliceSeqRef.current.overview === seq) setOverviewLoading(false)
    }
  }, [client, hasPreloadedDetail, host, number, owner, repo])

  const loadTimelineSlice = useCallback(async () => {
    if (hasPreloadedDetail) return
    const seq = ++sliceSeqRef.current.timeline
    setTimelineLoading(true)
    setTimelineError(null)
    try {
      const next = await client.pr.timeline({ host, owner, repo, number })
      if (sliceSeqRef.current.timeline !== seq) return
      setTimelineSlice(next)
    } catch (err) {
      if (sliceSeqRef.current.timeline !== seq) return
      setTimelineError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sliceSeqRef.current.timeline === seq) setTimelineLoading(false)
    }
  }, [client, hasPreloadedDetail, host, number, owner, repo])

  const loadChecksSlice = useCallback(async () => {
    if (hasPreloadedDetail) return
    const seq = ++sliceSeqRef.current.checks
    setChecksLoading(true)
    setChecksError(null)
    try {
      const next = await client.pr.checks({ host, owner, repo, number })
      if (sliceSeqRef.current.checks !== seq) return
      setChecksSlice(next)
      setChecksLoaded(true)
    } catch (err) {
      if (sliceSeqRef.current.checks !== seq) return
      setChecksError(err instanceof Error ? err.message : String(err))
    } finally {
      if (sliceSeqRef.current.checks === seq) setChecksLoading(false)
    }
  }, [client, hasPreloadedDetail, host, number, owner, repo])

  const loadDiffAndFilesSlice = useCallback(
    async (baseRefOid: string | undefined, headRefOid: string | undefined, commitOid: string | null = null) => {
      const seq = ++sliceSeqRef.current.diff
      const rev = commitOid ? `commit:${commitOid}` : `${baseRefOid ?? ''}...${headRefOid ?? ''}`
      setDiffLoading(true)
      setDiffAttemptedRevision(rev)
      setDiffError(null)
      try {
        const diffPromise = client.inbox.diff({
          host,
          owner,
          repo,
          number,
          ...(commitOid ? { commitOid } : { baseRefOid, headRefOid })
        })
        const filesPromise = hasPreloadedDetail ? Promise.resolve(null) : client.pr.files({ host, owner, repo, number })
        const [diffSettled, filesSettled] = await Promise.allSettled([diffPromise, filesPromise])
        if (sliceSeqRef.current.diff !== seq) return
        if (diffSettled.status === 'rejected') {
          throw diffSettled.reason
        }
        const diffRes = diffSettled.value
        const filesRes = filesSettled.status === 'fulfilled' ? filesSettled.value : null
        const diffMismatch = Boolean(!commitOid && headRefOid && diffRes.commitOid && diffRes.commitOid !== headRefOid)
        const filesMismatch = Boolean(
          !commitOid &&
          filesRes &&
          ((baseRefOid && filesRes.baseRefOid && filesRes.baseRefOid !== baseRefOid) ||
            (headRefOid && filesRes.headRefOid && filesRes.headRefOid !== headRefOid))
        )
        if (diffMismatch || filesMismatch) {
          // A newer commit was pushed; discard mismatched comparison and reload overview before actions.
          setFilesSlice(null)
          setDiffData(null)
          setDiffRevisionLoaded(null)
          setDiffAttemptedRevision(null)
          void loadOverviewSlice()
          return
        }
        if (filesRes) setFilesSlice(filesRes)
        setDiffData(diffRes)
        setDiffRevisionLoaded(rev)
      } catch (err) {
        if (sliceSeqRef.current.diff !== seq) return
        const message = err instanceof Error ? err.message : String(err)
        setDiffError(message)
        notifyRef.current({
          level: 'error',
          title: tRef.current('toast.action_failed'),
          description: message
        })
      } finally {
        if (sliceSeqRef.current.diff === seq) setDiffLoading(false)
      }
    },
    [client, hasPreloadedDetail, host, loadOverviewSlice, number, owner, repo]
  )

  useEffect(() => {
    if (hasPreloadedDetail) return
    const seqs = sliceSeqRef.current
    setOverviewSlice(null)
    setTimelineSlice(null)
    setChecksSlice(null)
    setChecksLoaded(false)
    setChecksError(null)
    setFilesSlice(null)
    setDiffData(null)
    setDiffRevisionLoaded(null)
    setDiffAttemptedRevision(null)
    setDiffError(null)
    setSelectedCommitOid(null)
    void loadOverviewSlice()
    void loadTimelineSlice()
    return () => {
      seqs.overview += 1
      seqs.timeline += 1
      seqs.checks += 1
      seqs.diff += 1
      for (const part of ['overview', 'timeline', 'checks', 'files'] as const) {
        void client.list.release({ owner, repo, number, part }).catch(() => {})
      }
    }
  }, [client, hasPreloadedDetail, host, loadOverviewSlice, loadTimelineSlice, number, owner, repo])

  const detail = useMemo(() => {
    if (model.pullRequest) return model.pullRequest
    if (!overviewSlice) return null
    return composePrDetail(overviewSlice, timelineSlice, checksSlice, filesSlice)
  }, [checksSlice, filesSlice, model.pullRequest, overviewSlice, timelineSlice])

  useEffect(() => {
    if (tab !== 'code') return
    const baseRefOid = detail?.baseRefOid || model.baseRefOid
    const headRefOid = detail?.headRefOid || model.headRefOid
    if (!selectedCommitOid && (!baseRefOid || !headRefOid)) return
    const rev = selectedCommitOid ? `commit:${selectedCommitOid}` : `${baseRefOid}...${headRefOid}`
    if (diffRevisionLoaded === rev || diffAttemptedRevision === rev || diffLoading) return
    void loadDiffAndFilesSlice(baseRefOid, headRefOid, selectedCommitOid)
  }, [
    detail?.baseRefOid,
    detail?.headRefOid,
    diffAttemptedRevision,
    diffLoading,
    diffRevisionLoaded,
    loadDiffAndFilesSlice,
    model.baseRefOid,
    model.headRefOid,
    selectedCommitOid,
    tab
  ])

  const refreshActiveData = useCallback(async () => {
    if (hasPreloadedDetail) {
      await loadData()
      return
    }
    const tasks: Promise<unknown>[] = [loadOverviewSlice(), loadTimelineSlice()]
    if (checksLoaded) tasks.push(loadChecksSlice())
    if ((tab === 'code' || diffRevisionLoaded) && overviewSlice?.baseRefOid && overviewSlice?.headRefOid) {
      tasks.push(loadDiffAndFilesSlice(overviewSlice.baseRefOid, overviewSlice.headRefOid, selectedCommitOid))
    }
    await Promise.all(tasks)
  }, [
    checksLoaded,
    diffRevisionLoaded,
    hasPreloadedDetail,
    loadChecksSlice,
    loadData,
    loadDiffAndFilesSlice,
    loadOverviewSlice,
    loadTimelineSlice,
    overviewSlice?.baseRefOid,
    overviewSlice?.headRefOid,
    selectedCommitOid,
    tab
  ])

  const onRefreshClick = usePageInvalidation(() => {
    if (!submitting) void refreshActiveData()
  })

  const refreshing = loading || overviewLoading
  const canWritePr = !loading && !overviewLoading && !submitting && Boolean(detail)
  const activePrDraftKey = JSON.stringify([host, owner, repo, number, detail?.viewerLogin ?? ''])
  const activeDraft = draftsByPrKey[activePrDraftKey] ?? EMPTY_PR_DRAFT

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

  const handleSubmitReview = async (
    event: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES',
    body: string,
    comments: readonly PendingReviewComment[]
  ): Promise<boolean> => {
    if (!detail || !canWritePr) return false
    setSubmitting(true)
    try {
      await client.inbox.review({
        ...verifiedRepoTarget,
        number: detail.number,
        commitId: detail.headRefOid || model.headRefOid,
        event,
        body,
        ...(comments.length > 0
          ? {
              comments: comments.map((c) => ({
                path: c.path,
                line: c.line,
                side: c.side,
                ...(c.startLine !== undefined ? { startLine: c.startLine, startSide: c.startSide } : {}),
                body: c.body
              }))
            }
          : {})
      })
      notify({ level: 'success', title: t('toast.review_submitted') })
      setReviewPopoverOpen(false)
      await refreshActiveData()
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

  const handleSubmitSingleComment = async (comment: InlineCommentSubmission): Promise<boolean> => {
    if (!detail || !canWritePr) return false
    setSubmitting(true)
    try {
      await client.inbox.review({
        ...verifiedRepoTarget,
        number: detail.number,
        commitId: comment.commitOid,
        event: 'COMMENT',
        body: '',
        comments: [
          {
            path: comment.path,
            line: comment.line,
            side: comment.side,
            ...(comment.startLine !== undefined ? { startLine: comment.startLine, startSide: comment.startSide } : {}),
            body: comment.body
          }
        ]
      })
      notify({ level: 'success', title: t('toast.comment_posted') })
      await refreshActiveData()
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

  const handleSendToInput = async (range: ReviewRange): Promise<boolean> => {
    try {
      await propose(range)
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

  const handleAddComment = async (body: string): Promise<boolean> => {
    const trimmed = body.trim()
    if (!detail || !canWritePr || !trimmed) return false
    const submitDraftKey = activePrDraftKey
    const originalDraft = activeDraft.comment
    setSubmitting(true)
    try {
      await client.inbox.comment({ ...verifiedRepoTarget, number: detail.number, body: trimmed })
      setDraftsByPrKey((prev) => {
        const cur = prev[submitDraftKey]
        if (!cur || cur.comment !== originalDraft) return prev
        return { ...prev, [submitDraftKey]: { ...cur, comment: '' } }
      })
      notify({ level: 'success', title: t('toast.comment_posted') })
      await refreshActiveData()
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
      await refreshActiveData()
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

  const handleLoadCheckLog = useCallback<LoadCheckLogFn>(
    async (check) => {
      if (!check.runId) throw new Error('Missing workflow run ID')
      return client.pr.checkLog({
        ...verifiedRepoTarget,
        runId: check.runId,
        jobId: check.jobId,
        jobName: check.name
      })
    },
    [client, verifiedRepoTarget]
  )

  const submitAgentPrompt = async (method: 'autofix' | 'address', id: string) => {
    try {
      await client.agent[method]({ id })
      notify({ level: 'info', title: t('toast.sent_to_agent') })
    } catch {
      notify({ level: 'warn', title: t('toast.agent_prompt_rejected') })
    }
  }

  const handleReplyThread = async (threadId: string) => {
    if (!detail || !canWritePr) return
    const body = activeDraft.replyDrafts[threadId]?.trim()
    if (!body) return
    const submitDraftKey = activePrDraftKey
    const originalReply = activeDraft.replyDrafts[threadId]
    setSubmitting(true)
    try {
      await client.inbox.replyThread({ ...verifiedRepoTarget, number: detail.number, threadId, body })
      setDraftsByPrKey((prev) => {
        const cur = prev[submitDraftKey]
        if (!cur || cur.replyDrafts[threadId] !== originalReply) return prev
        return {
          ...prev,
          [submitDraftKey]: {
            ...cur,
            replyDrafts: { ...cur.replyDrafts, [threadId]: '' }
          }
        }
      })
      await refreshActiveData()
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
      await refreshActiveData()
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

  const handleEditComment = async (commentId: string, kind: 'issue' | 'review', body: string): Promise<boolean> => {
    if (!detail || !canWritePr) return false
    setSubmitting(true)
    try {
      await client.inbox.editComment({ commentId, kind, body })
      await refreshActiveData()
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

  const handleReact = (subjectId: string, content: PrReactionContent, add: boolean) => {
    if (!timelineSlice) return
    const prevTimeline = timelineSlice
    setTimelineSlice({
      ...prevTimeline,
      comments: prevTimeline.comments.map((c) =>
        c.id === subjectId ? { ...c, reactions: applyReactionToggle(c.reactions, content, add) } : c
      ),
      reviewThreads: prevTimeline.reviewThreads.map((th) => ({
        ...th,
        comments: th.comments.map((c) =>
          c.id === subjectId ? { ...c, reactions: applyReactionToggle(c.reactions, content, add) } : c
        )
      }))
    })
    void client.inbox.react({ subjectId, content, add }).catch((err) => {
      setTimelineSlice(prevTimeline)
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    })
  }

  const handleSetFileViewed = async (path: string, viewed: boolean): Promise<boolean> => {
    if (!detail) return false
    try {
      await client.inbox.setFileViewed({ owner, repo, number, path, viewed })
      const nextState = viewed ? ('VIEWED' as const) : ('UNVIEWED' as const)
      setFilesSlice((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          files: prev.files.map((f) => (f.path === path ? { ...f, viewerViewedState: nextState } : f))
        }
      })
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

  const copyText = (value: string) => {
    void navigator.clipboard.writeText(value).catch(() => {
      notify({ level: 'error', title: t('toast.action_failed') })
    })
  }

  const defaultMergeMethod = model.prDefaultMergeMethod ?? 'squash'
  const orderedMergeMethods = useMemo<readonly PrMergeMethod[]>(
    () => [defaultMergeMethod, ...MERGE_METHODS_ORDER.filter((method) => method !== defaultMergeMethod)],
    [defaultMergeMethod]
  )
  const mergeBlock = useMemo(() => (detail ? resolveMergeBlock(detail) : null), [detail])
  const mergeBlockReason = mergeBlock ? t(mergeBlock.reasonKey) : null
  const mergeBypassAvailable = useMemo(() => (detail ? canBypassMergeRequirements(detail) : false), [detail])

  const mergeDropdownSlot =
    detail?.state === 'OPEN' ? (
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
        <DropdownMenuContent align="end" className="w-60">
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
                title={!supported ? t('pr.merge.method_disabled') : (mergeBlockReason ?? undefined)}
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
    ) : null

  return (
    <>
      <GitHubPrDetailView
        testId="github-pr-panel"
        prKey={activePrDraftKey}
        host={host}
        owner={owner}
        repo={repo}
        number={number}
        seed={seed}
        detail={detail}
        overviewLoading={overviewLoading}
        overviewError={overviewError}
        onRetryOverview={() => void loadOverviewSlice()}
        timelineLoading={timelineLoading}
        timelineError={timelineError}
        onRetryTimeline={() => void loadTimelineSlice()}
        checksLoaded={checksLoaded}
        checksLoading={checksLoading}
        checksError={checksError}
        onEnsureChecksLoaded={() => void loadChecksSlice()}
        onRefreshChecks={() => void loadChecksSlice()}
        onLoadCheckLog={handleLoadCheckLog}
        onAutofixCheck={(check: PullRequestCheck) => void submitAgentPrompt('autofix', check.id)}
        onAddressThread={(thread: PullRequestReviewThread) => void submitAgentPrompt('address', thread.id)}
        activeTab={tab}
        onTabChange={setTab}
        diffData={diffData}
        loadingDiff={diffLoading}
        diffError={diffError}
        onRetryDiff={() => {
          const baseRefOid = detail?.baseRefOid || model.baseRefOid
          const headRefOid = detail?.headRefOid || model.headRefOid
          if (selectedCommitOid || (baseRefOid && headRefOid)) {
            void loadDiffAndFilesSlice(baseRefOid, headRefOid, selectedCommitOid)
          } else {
            void loadOverviewSlice()
          }
        }}
        selectedCommitOid={selectedCommitOid}
        onSelectCommit={setSelectedCommitOid}
        submitting={submitting}
        refreshing={refreshing}
        onRefresh={onRefreshClick}
        mergeMethod={defaultMergeMethod}
        mergeMethodLabel={t(MERGE_METHOD_LABEL_KEYS[defaultMergeMethod])}
        mergeBlockReason={mergeBlockReason}
        mergeBypassAvailable={mergeBypassAvailable}
        deleteBranchOnMerge={deleteBranchOnMerge}
        onMerge={(method, bypass) => void handleMerge(method, bypass)}
        reviewPopoverOpen={reviewPopoverOpen}
        onReviewPopoverOpenChange={setReviewPopoverOpen}
        onSubmitReview={handleSubmitReview}
        onSubmitSingleComment={handleSubmitSingleComment}
        onSendToInput={handleSendToInput}
        commentDraft={activeDraft.comment}
        onCommentDraftChange={(value) => updateActiveDraft((prev) => ({ ...prev, comment: value }))}
        onAddComment={handleAddComment}
        replyDrafts={activeDraft.replyDrafts}
        onReplyDraftChange={(threadId, value) =>
          updateActiveDraft((prev) => ({ ...prev, replyDrafts: { ...prev.replyDrafts, [threadId]: value } }))
        }
        onReplyThread={handleReplyThread}
        onResolveThread={handleResolveThread}
        onEditComment={handleEditComment}
        onReact={handleReact}
        onSetFileViewed={handleSetFileViewed}
        onOpenUrl={openExternalUrl}
        onCopyText={copyText}
        renderPrimarySlot={mergeDropdownSlot}
        t={t}
      />

      <Dialog
        open={activePendingMerge !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) setPendingMerge(null)
        }}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('pr.merge.confirm_title', { number })}</DialogTitle>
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
    </>
  )
}

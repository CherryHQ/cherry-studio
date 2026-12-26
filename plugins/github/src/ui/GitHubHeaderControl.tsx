import { GitPullRequest, GitPullRequestCreate, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { usePluginRpcClient, usePluginTranslation, useWindow } from '@cherrystudio/plugin-sdk/ui'
import { type AgentSessionScope, useAgentSessionActions } from '@cherrystudio/plugin-sdk/ui/agent'
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Textarea
} from '@cherrystudio/ui'

import type { GitHubRpcContract, WorkspaceGitHubStatus } from '../server/rpcContract'
import { dispatchGitHubWorkspaceRefresh, subscribeGitHubWorkspaceRefresh, useVcsTargetBranchChanged } from './events'
import {
  fetchWorkspaceStatusFresh,
  markWorkspaceStatusStale,
  workspaceStatusCache,
  workspaceStatusCacheKey
} from './githubDataCache'

function getPrStatusDotClass(status: WorkspaceGitHubStatus): string {
  const pr = status.pr
  if (!pr) return 'bg-muted-foreground/50'
  if (pr.checksFailed > 0) return 'bg-destructive'
  if (pr.checksPending > 0) return 'bg-amber-500'
  if (pr.checksPassed > 0 || pr.reviewDecision === 'APPROVED') return 'bg-emerald-500'
  return 'bg-sky-500'
}

/**
 * Pull request actions for the session overview: either open the existing PR
 * or start the commit/push/PR flow. Local branch sync and commit/push quick
 * actions belong to the Git plugin.
 */
export function GitHubHeaderControl({ scope }: { readonly scope: AgentSessionScope }) {
  const { t } = usePluginTranslation()
  const client = usePluginRpcClient<GitHubRpcContract>()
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
  const sessionActions = useAgentSessionActions()

  const workspacePath = scope.workspacePath
  const statusKey = workspacePath ? workspaceStatusCacheKey(workspacePath, scope.sessionId) : null
  const [status, setStatus] = useState<WorkspaceGitHubStatus | null>(() =>
    statusKey ? (workspaceStatusCache.get(statusKey)?.value ?? null) : null
  )
  const [statusRefreshing, setStatusRefreshing] = useState(false)
  const [busy, setBusy] = useState(false)
  const latestWorkspaceRef = useRef<string | undefined>(workspacePath)
  const refreshSeqRef = useRef(0)
  const statusRefreshingRef = useRef(false)
  const baseBranchTouchedRef = useRef(false)
  const prDraftTouchedRef = useRef(false)

  const [actionDialogOpen, setActionDialogOpen] = useState(false)
  const [dialogFeatureBranch, setDialogFeatureBranch] = useState(false)
  const [dialogExpectedBranch, setDialogExpectedBranch] = useState<string | null>(null)
  const [commitMessage, setCommitMessage] = useState('')
  const [prTitle, setPrTitle] = useState('')
  const [prBody, setPrBody] = useState('')
  const [prDraft, setPrDraft] = useState(false)
  const [baseBranch, setBaseBranch] = useState('')
  const [baseBranchTouched, setBaseBranchTouched] = useState(false)
  const [guardOpen, setGuardOpen] = useState(false)
  const [guardBranch, setGuardBranch] = useState<string | null>(null)

  const refreshStatus = useCallback(
    async (force = false) => {
      const targetWorkspace = workspacePath
      const seq = ++refreshSeqRef.current
      if (!targetWorkspace) {
        statusRefreshingRef.current = false
        setStatusRefreshing(false)
        setStatus(null)
        return
      }
      statusRefreshingRef.current = true
      setStatusRefreshing(true)
      try {
        const key = workspaceStatusCacheKey(targetWorkspace, scope.sessionId)
        const cached = workspaceStatusCache.get(key)
        const shouldForce = force || Boolean(cached?.isStale)
        const fetcher = () =>
          client.workspace.status({ workspacePath: targetWorkspace, sessionId: scope.sessionId, force: shouldForce })
        const next = shouldForce
          ? await fetchWorkspaceStatusFresh(key, fetcher)
          : await workspaceStatusCache.fetch(key, fetcher)
        if (latestWorkspaceRef.current !== targetWorkspace || refreshSeqRef.current !== seq) return
        setStatus(next)
      } catch (err) {
        if (latestWorkspaceRef.current !== targetWorkspace || refreshSeqRef.current !== seq) return
        const code = (err as { code?: string })?.code
        if (code === PluginErrorCode.UNAVAILABLE) {
          setStatus(null)
        }
      } finally {
        if (latestWorkspaceRef.current === targetWorkspace && refreshSeqRef.current === seq) {
          statusRefreshingRef.current = false
          setStatusRefreshing(false)
        }
      }
    },
    [client, scope.sessionId, workspacePath]
  )

  useEffect(() => {
    latestWorkspaceRef.current = workspacePath
    refreshSeqRef.current += 1
    statusRefreshingRef.current = false
    baseBranchTouchedRef.current = false
    prDraftTouchedRef.current = false
    setStatus(
      workspacePath
        ? (workspaceStatusCache.get(workspaceStatusCacheKey(workspacePath, scope.sessionId))?.value ?? null)
        : null
    )
    setStatusRefreshing(false)
    setBusy(false)
    setActionDialogOpen(false)
    setDialogExpectedBranch(null)
    setBaseBranchTouched(false)
    setGuardOpen(false)
    setGuardBranch(null)
  }, [workspacePath, scope.sessionId])

  useEffect(() => {
    if (!actionDialogOpen || !status) return
    if (!baseBranchTouchedRef.current) {
      setBaseBranch(status.targetBranch ?? status.defaultBranch ?? 'main')
    }
    if (!prDraftTouchedRef.current) {
      setPrDraft(Boolean(status.prDefaultDraft))
    }
  }, [actionDialogOpen, status])

  useEffect(() => {
    if (!status) return
    let branchChanged = false
    if (actionDialogOpen && (status.branch ?? null) !== dialogExpectedBranch) {
      setActionDialogOpen(false)
      setDialogExpectedBranch(null)
      branchChanged = true
    }
    if (guardOpen && (status.branch ?? null) !== guardBranch) {
      setGuardOpen(false)
      setGuardBranch(null)
      branchChanged = true
    }
    if (branchChanged) {
      notify({ level: 'warn', title: t('toast.branch_changed_reconfirm') })
    }
  }, [actionDialogOpen, dialogExpectedBranch, guardBranch, guardOpen, notify, status, t])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  useEffect(() => {
    return () => {
      latestWorkspaceRef.current = undefined
      refreshSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    return subscribeGitHubWorkspaceRefresh(workspacePath, () => {
      if (workspacePath) markWorkspaceStatusStale(workspacePath, scope.sessionId)
      void refreshStatus()
    })
  }, [refreshStatus, scope.sessionId, workspacePath])

  useVcsTargetBranchChanged(workspacePath, scope.sessionId, () => {
    if (workspacePath) markWorkspaceStatusStale(workspacePath, scope.sessionId)
    void refreshStatus(true)
  })

  useEffect(() => {
    if (typeof window === 'undefined' || !workspacePath) return
    const onFocus = () => void refreshStatus()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshStatus, workspacePath])

  const executeCreatePr = useCallback(
    async (input: {
      readonly expectedBranch?: string
      readonly featureBranch: boolean
      readonly commitMessage?: string
      readonly prTitle?: string
      readonly prBody?: string
      readonly draft?: boolean
      readonly baseBranch?: string
    }) => {
      const targetWorkspace = workspacePath
      if (!targetWorkspace) return
      if (statusRefreshingRef.current && !baseBranchTouchedRef.current) return
      setBusy(true)
      try {
        const res = await client.action.runStacked({
          workspacePath: targetWorkspace,
          sessionId: scope.sessionId,
          action: 'commit_push_pr',
          expectedBranch: input.expectedBranch,
          featureBranch: input.featureBranch,
          commitMessage: input.commitMessage,
          prTitle: input.prTitle,
          prBody: input.prBody,
          draft: input.draft,
          baseBranch: input.baseBranch?.trim() || undefined
        })
        if (latestWorkspaceRef.current !== targetWorkspace) return
        notify({
          level: 'success',
          title: t('toast.action_success'),
          description: res.summary
        })
        setActionDialogOpen(false)
        setDialogExpectedBranch(null)
        setCommitMessage('')
        setPrTitle('')
        setPrBody('')
        dispatchGitHubWorkspaceRefresh(targetWorkspace)
        sessionActions.openRightPanel('github-pr')
      } catch (err) {
        if (latestWorkspaceRef.current !== targetWorkspace) return
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      } finally {
        if (latestWorkspaceRef.current === targetWorkspace) {
          setBusy(false)
        }
      }
    },
    [client, notify, scope.sessionId, sessionActions, t, workspacePath]
  )

  const openCreatePrDialog = useCallback(
    (featureBranch: boolean) => {
      if (!status) return
      baseBranchTouchedRef.current = false
      prDraftTouchedRef.current = false
      setBaseBranchTouched(false)
      setDialogFeatureBranch(featureBranch)
      setDialogExpectedBranch(status.branch ?? null)
      setPrDraft(Boolean(status.prDefaultDraft))
      setBaseBranch(status.targetBranch ?? status.defaultBranch ?? 'main')
      setActionDialogOpen(true)
      void refreshStatus(true)
    },
    [refreshStatus, status]
  )

  const handleCreatePr = useCallback(() => {
    if (!status || busy) return
    if (!status.ghInstalled || !status.ghAuthenticated) {
      sessionActions.openRightPanel('github-pr')
      return
    }
    if (status.isDefaultBranch) {
      setGuardBranch(status.branch ?? null)
      setGuardOpen(true)
      return
    }
    openCreatePrDialog(false)
  }, [busy, openCreatePrDialog, sessionActions, status])

  if (!workspacePath || !status || !status.isGitHubRepo) {
    return null
  }

  const openPr = status.pr?.state === 'OPEN' ? status.pr : null

  return (
    <>
      <div data-testid="github-overview-actions" className="w-full">
        {openPr ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <span className={`size-2 shrink-0 rounded-full ${getPrStatusDotClass(status)}`} />
            <span title={`#${openPr.number} ${openPr.title}`} className="min-w-0 flex-1 truncate text-xs">
              <span className="font-medium tabular-nums">PR #{openPr.number}</span>
              <span className="ms-1 text-muted-foreground">{openPr.title}</span>
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="github-quick-action-btn"
              onClick={() => sessionActions.openRightPanel('github-pr')}
              className="h-7 shrink-0 gap-1.5 px-2.5 text-xs font-medium">
              <GitPullRequest className="size-3.5 shrink-0" />
              <span>{t('header.quick.view_pr')}</span>
            </Button>
          </div>
        ) : (
          <Button
            type="button"
            size="sm"
            data-testid="github-quick-action-btn"
            disabled={busy}
            onClick={handleCreatePr}
            className="h-7.5 w-full justify-center gap-1.5 px-2.5 text-xs font-medium">
            {busy ? (
              <Loader2 className="size-3.5 shrink-0 animate-spin" />
            ) : (
              <GitPullRequestCreate className="size-3.5 shrink-0" />
            )}
            <span>{t('header.quick.create_pr')}</span>
          </Button>
        )}
      </div>

      <Dialog
        open={actionDialogOpen}
        onOpenChange={(open) => {
          setActionDialogOpen(open)
          if (!open) {
            setDialogExpectedBranch(null)
            baseBranchTouchedRef.current = false
            prDraftTouchedRef.current = false
            setBaseBranchTouched(false)
          }
        }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('dialog.create_pr.title')}</DialogTitle>
            <DialogDescription>
              {dialogFeatureBranch
                ? t('dialog.description_new_branch')
                : t('dialog.description_branch', { branch: status.branch ?? 'HEAD' })}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-1">
            {status.dirtyCount > 0 && (
              <div className="space-y-1.5">
                <Label htmlFor="github-commit-message">{t('dialog.commit_message_label')}</Label>
                <Textarea.Input
                  id="github-commit-message"
                  rows={3}
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder={t('dialog.commit_message_placeholder')}
                />
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="github-pr-title">{t('dialog.pr_title_label')}</Label>
              <Input
                id="github-pr-title"
                value={prTitle}
                onChange={(e) => setPrTitle(e.target.value)}
                placeholder={t('dialog.pr_title_placeholder')}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="github-pr-body">{t('dialog.pr_body_label')}</Label>
              <Textarea.Input
                id="github-pr-body"
                rows={4}
                value={prBody}
                onChange={(e) => setPrBody(e.target.value)}
                placeholder={t('dialog.pr_body_placeholder')}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox
                  checked={prDraft}
                  onCheckedChange={(checked) => {
                    prDraftTouchedRef.current = true
                    setPrDraft(Boolean(checked))
                  }}
                />
                <span>{t('dialog.pr_draft_label')}</span>
              </label>
              <div className="flex items-center gap-2">
                <Label htmlFor="github-base-branch" className="text-xs text-muted-foreground">
                  {t('dialog.pr_base_label')}
                </Label>
                <Input
                  id="github-base-branch"
                  className="h-7 w-32 font-mono text-xs"
                  value={baseBranch}
                  onChange={(e) => {
                    baseBranchTouchedRef.current = true
                    setBaseBranchTouched(true)
                    setBaseBranch(e.target.value)
                  }}
                />
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setActionDialogOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              disabled={busy || (!prTitle.trim() && !commitMessage.trim()) || (statusRefreshing && !baseBranchTouched)}
              onClick={() =>
                void executeCreatePr({
                  expectedBranch: dialogExpectedBranch ?? undefined,
                  featureBranch: dialogFeatureBranch,
                  commitMessage,
                  prTitle,
                  prBody,
                  draft: prDraft,
                  baseBranch
                })
              }>
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              <span>{t('dialog.create_pr.submit')}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={guardOpen}
        onOpenChange={(open) => {
          if (!open) {
            setGuardOpen(false)
            setGuardBranch(null)
          }
        }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('guard.default_branch.title', { branch: status.branch ?? 'main' })}</DialogTitle>
            <DialogDescription>
              {t('guard.default_branch.description', { branch: status.branch ?? 'main' })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-col gap-2 sm:flex-col sm:items-stretch">
            <Button
              type="button"
              onClick={() => {
                setGuardOpen(false)
                setGuardBranch(null)
                openCreatePrDialog(true)
              }}>
              {t('guard.default_branch.checkout_feature')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setGuardOpen(false)
                setGuardBranch(null)
                openCreatePrDialog(false)
              }}>
              {t('guard.default_branch.continue_current', { branch: status.branch ?? 'main' })}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setGuardOpen(false)
                setGuardBranch(null)
              }}>
              {t('guard.default_branch.abort')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

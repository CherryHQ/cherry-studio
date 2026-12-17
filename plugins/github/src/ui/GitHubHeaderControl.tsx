import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  GitPullRequestCreate,
  Loader2
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { usePluginRpcClient, usePluginTranslation, useWindow } from '@cherrystudio/plugin-sdk/ui'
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
  Input,
  Label,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'

import type { GitHubRpcContract, WorkspaceGitHubStatus } from '../server/rpcContract'
import { DEFAULT_GITHUB_SETTINGS } from '../settings'
import { dispatchGitHubWorkspaceRefresh, subscribeGitHubWorkspaceRefresh, useVcsTargetBranchChanged } from './events'
import {
  computeOverviewGitActions,
  type GitActionKind,
  needsDefaultBranchConfirmation,
  type OverviewGitActionButton
} from './gitActionsLogic'
import { workspaceStatusCache, workspaceStatusCacheKey } from './githubDataCache'

type StackedMode = 'commit' | 'push' | 'commit_push' | 'commit_push_pr'

function getPrStatusDotClass(status: WorkspaceGitHubStatus): string {
  const pr = status.pr
  if (!pr) return 'bg-muted-foreground/50'
  if (pr.checksFailed > 0) return 'bg-destructive'
  if (pr.checksPending > 0) return 'bg-amber-500'
  if (pr.checksPassed > 0 || pr.reviewDecision === 'APPROVED') return 'bg-emerald-500'
  return 'bg-sky-500'
}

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
  const [status, setStatus] = useState<WorkspaceGitHubStatus | null>(null)
  const [statusRefreshing, setStatusRefreshing] = useState(false)
  const [busy, setBusy] = useState(false)
  const latestWorkspaceRef = useRef<string | undefined>(workspacePath)
  const refreshSeqRef = useRef(0)
  const statusRefreshingRef = useRef(false)
  const baseBranchTouchedRef = useRef(false)
  const prDraftTouchedRef = useRef(false)

  // Modal state for Commit / Push / Create PR
  const [actionDialogOpen, setActionDialogOpen] = useState(false)
  const [dialogMode, setDialogMode] = useState<StackedMode>('commit')
  const [dialogFeatureBranch, setDialogFeatureBranch] = useState(false)
  const [dialogExpectedBranch, setDialogExpectedBranch] = useState<string | null>(null)
  const [commitMessage, setCommitMessage] = useState('')
  const [prTitle, setPrTitle] = useState('')
  const [prBody, setPrBody] = useState('')
  const [prDraft, setPrDraft] = useState(DEFAULT_GITHUB_SETTINGS.prDefaultDraft)
  const [baseBranch, setBaseBranch] = useState('')
  const [baseBranchTouched, setBaseBranchTouched] = useState(false)

  // 3-button Default Branch Guard dialog (T3 UX)
  const [defaultBranchGuardAction, setDefaultBranchGuardAction] = useState<GitActionKind | null>(null)
  const [guardBranch, setGuardBranch] = useState<string | null>(null)

  const refreshStatus = useCallback(async () => {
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
      const next = await workspaceStatusCache.fetch(
        workspaceStatusCacheKey(targetWorkspace, scope.sessionId),
        () => client.workspace.status({ workspacePath: targetWorkspace, sessionId: scope.sessionId, force: true }),
        { force: true }
      )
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
  }, [client, scope.sessionId, workspacePath])

  useEffect(() => {
    latestWorkspaceRef.current = workspacePath
    refreshSeqRef.current += 1
    statusRefreshingRef.current = false
    baseBranchTouchedRef.current = false
    prDraftTouchedRef.current = false
    setStatus(null)
    setStatusRefreshing(false)
    setBusy(false)
    setActionDialogOpen(false)
    setDialogExpectedBranch(null)
    setBaseBranchTouched(false)
    setDefaultBranchGuardAction(null)
    setGuardBranch(null)
  }, [workspacePath, scope.sessionId])

  useEffect(() => {
    if (!actionDialogOpen || dialogMode !== 'commit_push_pr' || !status) return
    if (!baseBranchTouchedRef.current) {
      setBaseBranch(status.targetBranch ?? status.defaultBranch ?? 'main')
    }
    if (!prDraftTouchedRef.current) {
      setPrDraft(status.prDefaultDraft ?? DEFAULT_GITHUB_SETTINGS.prDefaultDraft)
    }
  }, [actionDialogOpen, dialogMode, status])

  useEffect(() => {
    if (!status) return
    let branchChanged = false
    if (actionDialogOpen && (status.branch ?? null) !== dialogExpectedBranch) {
      setActionDialogOpen(false)
      setDialogExpectedBranch(null)
      branchChanged = true
    }
    if (defaultBranchGuardAction !== null && (status.branch ?? null) !== guardBranch) {
      setDefaultBranchGuardAction(null)
      setGuardBranch(null)
      branchChanged = true
    }
    if (branchChanged) {
      notify({ level: 'warn', title: t('toast.branch_changed_reconfirm') })
    }
  }, [actionDialogOpen, defaultBranchGuardAction, dialogExpectedBranch, guardBranch, notify, status, t])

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
      void refreshStatus()
    })
  }, [refreshStatus, workspacePath])

  useVcsTargetBranchChanged(workspacePath, scope.sessionId, () => {
    if (workspacePath) workspaceStatusCache.delete(workspaceStatusCacheKey(workspacePath, scope.sessionId))
    void refreshStatus()
  })

  useEffect(() => {
    if (typeof window === 'undefined' || !workspacePath) return
    const onFocus = () => void refreshStatus()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshStatus, workspacePath])

  const overviewModel = useMemo(() => computeOverviewGitActions(status), [status])

  const executeStacked = useCallback(
    async (input: {
      readonly action: StackedMode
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
      if (input.action === 'commit_push_pr' && statusRefreshingRef.current && !baseBranchTouchedRef.current) return
      setBusy(true)
      try {
        const res = await client.action.runStacked({
          workspacePath: targetWorkspace,
          sessionId: scope.sessionId,
          action: input.action,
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
        if (res.prUrl || input.action === 'commit_push_pr') {
          sessionActions.openRightPanel('github-pr')
        }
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

  const executePull = useCallback(async () => {
    const targetWorkspace = workspacePath
    if (!targetWorkspace) return
    setBusy(true)
    try {
      const res = await client.action.pull({ workspacePath: targetWorkspace })
      if (latestWorkspaceRef.current !== targetWorkspace) return
      notify({
        level: 'success',
        title: t('toast.pull_success'),
        description: res.summary
      })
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
        setBusy(false)
      }
    }
  }, [client, notify, t, workspacePath])

  const openModalOrRunDirect = useCallback(
    (kind: GitActionKind, featureBranch: boolean) => {
      if (!status) return
      if (kind === 'view_pr') {
        sessionActions.openRightPanel('github-pr')
        return
      }
      if (kind === 'pull') {
        void executePull()
        return
      }
      if (kind === 'create_pr' && (!status.ghInstalled || !status.ghAuthenticated)) {
        sessionActions.openRightPanel('github-pr')
        return
      }
      if (kind === 'push' || (kind === 'commit_push' && status.dirtyCount === 0)) {
        void executeStacked({ action: 'push', expectedBranch: status.branch ?? undefined, featureBranch })
        return
      }
      const mode: StackedMode = kind === 'create_pr' ? 'commit_push_pr' : kind === 'commit' ? 'commit' : 'commit_push'
      baseBranchTouchedRef.current = false
      prDraftTouchedRef.current = false
      setBaseBranchTouched(false)
      setDialogMode(mode)
      setDialogFeatureBranch(featureBranch)
      setDialogExpectedBranch(status.branch ?? null)
      setPrDraft(status.prDefaultDraft ?? DEFAULT_GITHUB_SETTINGS.prDefaultDraft)
      setBaseBranch(status.targetBranch ?? status.defaultBranch ?? 'main')
      setActionDialogOpen(true)
      if (mode === 'commit_push_pr') {
        void refreshStatus()
      }
    },
    [executePull, executeStacked, refreshStatus, sessionActions, status]
  )

  const handleTriggerAction = useCallback(
    (kind: GitActionKind) => {
      if (!status || busy) return
      if (needsDefaultBranchConfirmation(status, kind)) {
        setGuardBranch(status.branch ?? null)
        setDefaultBranchGuardAction(kind)
        return
      }
      openModalOrRunDirect(kind, false)
    },
    [busy, openModalOrRunDirect, status]
  )

  if (!workspacePath || !status || !overviewModel.visible) {
    return null
  }

  const prSummary = status.pr

  const renderActionIcon = (kind: GitActionKind) => {
    if (busy) return <Loader2 className="size-3.5 shrink-0 animate-spin" />
    if (kind === 'view_pr' && prSummary?.state === 'OPEN') {
      return <span className={`size-2 shrink-0 rounded-full ${getPrStatusDotClass(status)}`} />
    }
    if (kind === 'push' || kind === 'commit_push') return <ArrowUp className="size-3.5 shrink-0" />
    if (kind === 'pull') return <ArrowDown className="size-3.5 shrink-0" />
    if (kind === 'create_pr') return <GitPullRequestCreate className="size-3.5 shrink-0" />
    if (kind === 'view_pr') return <GitPullRequest className="size-3.5 shrink-0" />
    return <GitCommitHorizontal className="size-3.5 shrink-0" />
  }

  const resolveActionLabel = (action: OverviewGitActionButton) => {
    if (action.kind === 'view_pr' && action.labelKey === 'header.menu.view_pr_number' && prSummary) {
      return t('header.menu.view_pr_number', { number: prSummary.number })
    }
    return t(action.labelKey)
  }

  const statusParts: string[] = []
  if (status.owner && status.repo) statusParts.push(`${status.owner}/${status.repo}`)
  if (status.dirtyCount > 0) statusParts.push(t('header.status.dirty_count', { count: status.dirtyCount }))
  if (status.ahead > 0) statusParts.push(`↑${status.ahead}`)
  if (status.behind > 0) statusParts.push(`↓${status.behind}`)
  if (prSummary?.state === 'OPEN') statusParts.push(`PR #${prSummary.number}`)
  if (status.dirtyCount === 0 && status.ahead === 0 && status.behind === 0 && prSummary?.state !== 'OPEN') {
    statusParts.push(t('header.status.synced'))
  }
  const subtitleText = statusParts.join(' · ')

  const renderButton = (action: OverviewGitActionButton, isPrimary: boolean, className: string) => (
    <Button
      key={`${action.kind}-${action.labelKey}`}
      type="button"
      variant={action.variant}
      size="sm"
      data-testid={isPrimary ? 'github-quick-action-btn' : `github-secondary-action-${action.kind}`}
      disabled={busy || action.disabled}
      onClick={() => handleTriggerAction(action.kind)}
      className={`h-7.5 min-w-0 justify-center gap-1.5 px-2.5 text-xs font-medium ${className}`}>
      {renderActionIcon(action.kind)}
      <span className="truncate">{resolveActionLabel(action)}</span>
      {action.count !== undefined && (
        <Badge variant="secondary" className="h-4 px-1 text-[10px]">
          {action.count}
        </Badge>
      )}
    </Button>
  )

  return (
    <>
      <div data-testid="github-overview-actions" className="w-full space-y-2">
        <div className="space-y-0.5">
          <div className="flex items-center justify-between gap-1.5">
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
              <span title={status.branch ?? 'HEAD'} className="truncate text-xs font-medium text-foreground">
                {status.branch ?? 'HEAD'}
              </span>
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {overviewModel.showPushSync && (
                <Tooltip content={t('header.quick.push')}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="github-sync-push-btn"
                    aria-label={t('header.quick.push')}
                    disabled={busy || !overviewModel.canPushSync}
                    onClick={() => handleTriggerAction('push')}
                    className="h-6 gap-0.5 px-1.5 text-[11px] font-medium tabular-nums">
                    <ArrowUp className="size-3" />
                    <span>{status.ahead}</span>
                  </Button>
                </Tooltip>
              )}
              <Tooltip content={t('header.quick.pull')}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="github-sync-pull-btn"
                  disabled={busy || !overviewModel.canPull}
                  onClick={() => handleTriggerAction('pull')}
                  className="h-6 gap-1 px-1.5 text-[11px] font-medium tabular-nums">
                  <ArrowDown className="size-3" />
                  <span>{status.behind > 0 ? status.behind : t('header.quick.pull')}</span>
                </Button>
              </Tooltip>
            </div>
          </div>
          {subtitleText && (
            <div title={subtitleText} className="truncate pl-5 text-[11px] text-muted-foreground">
              {subtitleText}
            </div>
          )}
        </div>

        {overviewModel.mode === 'conflicts' ? (
          <div
            role="status"
            data-testid="github-conflicts-notice"
            className="flex w-full items-center gap-1.5 rounded-md border border-error-border bg-error-subtle px-2.5 py-1.5 text-xs text-error-subtle-foreground">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{t('header.status.conflicts')}</span>
          </div>
        ) : (
          <div className="flex items-center gap-1.5">
            {overviewModel.mode === 'dirty' && (
              <>
                {overviewModel.secondaryAction && renderButton(overviewModel.secondaryAction, false, 'flex-1')}
                {overviewModel.primaryAction && renderButton(overviewModel.primaryAction, true, 'flex-1')}
              </>
            )}
            {overviewModel.mode === 'ahead' && (
              <>
                {overviewModel.primaryAction && renderButton(overviewModel.primaryAction, true, 'flex-1')}
                {overviewModel.secondaryAction && renderButton(overviewModel.secondaryAction, false, 'shrink-0')}
              </>
            )}
            {overviewModel.mode !== 'dirty' &&
              overviewModel.mode !== 'ahead' &&
              overviewModel.primaryAction &&
              renderButton(overviewModel.primaryAction, true, 'w-full')}
          </div>
        )}
      </div>

      {/* Commit / Push / Create PR Dialog */}
      {/* Commit / Push / Create PR Dialog */}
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
            <DialogTitle>
              {dialogMode === 'commit'
                ? t('dialog.commit.title')
                : dialogMode === 'commit_push'
                  ? t('dialog.commit_push.title')
                  : t('dialog.create_pr.title')}
            </DialogTitle>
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

            {dialogMode === 'commit_push_pr' && (
              <>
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
              </>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => setActionDialogOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              disabled={
                busy ||
                (dialogMode === 'commit_push_pr' &&
                  ((!prTitle.trim() && !commitMessage.trim()) || (statusRefreshing && !baseBranchTouched)))
              }
              onClick={() =>
                void executeStacked({
                  action: dialogMode,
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
              <span>
                {dialogMode === 'commit'
                  ? t('dialog.commit.submit')
                  : dialogMode === 'commit_push'
                    ? t('dialog.commit_push.submit')
                    : t('dialog.create_pr.submit')}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Default Branch Confirmation Dialog (Abort / Continue on <branch> / Feature branch) */}
      <Dialog
        open={defaultBranchGuardAction !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDefaultBranchGuardAction(null)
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
                const pending = defaultBranchGuardAction
                setDefaultBranchGuardAction(null)
                setGuardBranch(null)
                if (pending) openModalOrRunDirect(pending, true)
              }}>
              {t('guard.default_branch.checkout_feature')}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                const pending = defaultBranchGuardAction
                setDefaultBranchGuardAction(null)
                setGuardBranch(null)
                if (pending) openModalOrRunDirect(pending, false)
              }}>
              {t('guard.default_branch.continue_current', { branch: status.branch ?? 'main' })}
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setDefaultBranchGuardAction(null)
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

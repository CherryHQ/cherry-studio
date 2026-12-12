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
  Input,
  Label,
  Textarea,
  Tooltip
} from '@cherrystudio/ui'

import type { GitHubRpcContract, WorkspaceGitHubStatus } from '../server/rpcContract'
import { dispatchGitHubWorkspaceRefresh, subscribeGitHubWorkspaceRefresh } from './events'
import {
  computeOverviewGitActions,
  type GitActionKind,
  needsDefaultBranchConfirmation,
  type OverviewGitActionButton
} from './gitActionsLogic'
import { workspaceStatusCache, workspaceStatusCacheKey } from './githubDataCache'

type StackedMode = 'commit' | 'commit_push' | 'commit_push_pr'

function getPrStatusDotClass(status: WorkspaceGitHubStatus): string {
  const pr = status.pr
  if (!pr) return 'bg-foreground-tertiary'
  if (pr.checksFailed > 0) return 'bg-error'
  if (pr.checksPending > 0) return 'bg-warning'
  if (pr.checksPassed > 0 || pr.reviewDecision === 'APPROVED') return 'bg-success'
  return 'bg-info'
}

export function GitHubHeaderControl({ scope }: { readonly scope: AgentSessionScope }) {
  const { t } = usePluginTranslation()
  const client = usePluginRpcClient<GitHubRpcContract>()
  const { notify } = useHostActions()
  const sessionActions = useAgentSessionActions()

  const workspacePath = scope.workspacePath
  const statusCacheKey = workspacePath ? workspaceStatusCacheKey(workspacePath, scope.sessionId) : null
  const [status, setStatus] = useState<WorkspaceGitHubStatus | null>(() =>
    statusCacheKey ? (workspaceStatusCache.get(statusCacheKey)?.value ?? null) : null
  )
  const [syncedStatusCacheKey, setSyncedStatusCacheKey] = useState<string | null>(statusCacheKey)
  if (syncedStatusCacheKey !== statusCacheKey) {
    setSyncedStatusCacheKey(statusCacheKey)
    setStatus(statusCacheKey ? (workspaceStatusCache.get(statusCacheKey)?.value ?? null) : null)
  }
  const [busy, setBusy] = useState(false)

  // Modal state for Commit / Push / Create PR
  const [actionDialogOpen, setActionDialogOpen] = useState(false)
  const [dialogMode, setDialogMode] = useState<StackedMode>('commit')
  const [dialogFeatureBranch, setDialogFeatureBranch] = useState(false)
  const [commitMessage, setCommitMessage] = useState('')
  const [prTitle, setPrTitle] = useState('')
  const [prBody, setPrBody] = useState('')
  const [prDraft, setPrDraft] = useState(false)
  const [baseBranch, setBaseBranch] = useState('')
  const baseBranchEditedRef = useRef(false)
  const isCreatePrDialogOpenRef = useRef(false)
  isCreatePrDialogOpenRef.current = actionDialogOpen && dialogMode === 'commit_push_pr'
  const latestStatusCacheKeyRef = useRef<string | null>(statusCacheKey)
  latestStatusCacheKeyRef.current = statusCacheKey

  // 3-button Default Branch Guard dialog (T3 UX)
  const [defaultBranchGuardAction, setDefaultBranchGuardAction] = useState<GitActionKind | null>(null)

  const refreshStatus = useCallback(
    async (force = false) => {
      if (!workspacePath || !statusCacheKey) {
        setStatus(null)
        return
      }
      const cached = workspaceStatusCache.get(statusCacheKey)
      if (cached) {
        setStatus(cached.value)
        if (!force && !cached.isStale) return
      }
      const shouldForce = force || Boolean(cached?.isStale)
      try {
        const next = await workspaceStatusCache.fetch(
          statusCacheKey,
          () => client.workspace.status({ workspacePath, sessionId: scope.sessionId, force: shouldForce }),
          {
            force: shouldForce
          }
        )
        if (latestStatusCacheKeyRef.current !== statusCacheKey) return
        setStatus(next)
        if (isCreatePrDialogOpenRef.current && !baseBranchEditedRef.current) {
          setBaseBranch(next.targetBranch ?? next.defaultBranch ?? 'main')
        }
      } catch (err) {
        if (latestStatusCacheKeyRef.current !== statusCacheKey) return
        const code = (err as { code?: string })?.code
        if (code === PluginErrorCode.UNAVAILABLE) {
          setStatus(null)
        }
      }
    },
    [client, scope.sessionId, statusCacheKey, workspacePath]
  )

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  useEffect(() => {
    return subscribeGitHubWorkspaceRefresh(workspacePath, () => {
      void refreshStatus(true)
    })
  }, [refreshStatus, workspacePath])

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
      readonly featureBranch: boolean
      readonly commitMessage?: string
      readonly prTitle?: string
      readonly prBody?: string
      readonly draft?: boolean
      readonly baseBranch?: string
    }) => {
      if (!workspacePath) return
      setBusy(true)
      try {
        const res = await client.action.runStacked({
          workspacePath,
          action: input.action,
          featureBranch: input.featureBranch,
          commitMessage: input.commitMessage,
          prTitle: input.prTitle,
          prBody: input.prBody,
          draft: input.draft,
          baseBranch: input.baseBranch?.trim() || undefined
        })
        notify({
          level: 'success',
          title: t('toast.action_success'),
          description: res.summary
        })
        setActionDialogOpen(false)
        setCommitMessage('')
        setPrTitle('')
        setPrBody('')
        dispatchGitHubWorkspaceRefresh(workspacePath)
        await refreshStatus(true)
        if (res.prUrl || input.action === 'commit_push_pr') {
          sessionActions.openRightPanel('github-pr')
        }
      } catch (err) {
        notify({
          level: 'error',
          title: t('toast.action_failed'),
          description: err instanceof Error ? err.message : String(err)
        })
      } finally {
        setBusy(false)
      }
    },
    [client, notify, refreshStatus, sessionActions, t, workspacePath]
  )

  const executePull = useCallback(async () => {
    if (!workspacePath) return
    setBusy(true)
    try {
      const res = await client.action.pull({ workspacePath })
      notify({
        level: 'success',
        title: t('toast.pull_success'),
        description: res.summary
      })
      dispatchGitHubWorkspaceRefresh(workspacePath)
      await refreshStatus(true)
    } catch (err) {
      notify({
        level: 'error',
        title: t('toast.action_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setBusy(false)
    }
  }, [client, notify, refreshStatus, t, workspacePath])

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
      if ((kind === 'push' || kind === 'commit_push') && status.dirtyCount === 0 && !featureBranch) {
        void executeStacked({ action: 'commit_push', featureBranch: false })
        return
      }
      const mode: StackedMode = kind === 'create_pr' ? 'commit_push_pr' : kind === 'commit' ? 'commit' : 'commit_push'
      setDialogMode(mode)
      setDialogFeatureBranch(featureBranch)
      baseBranchEditedRef.current = false
      setBaseBranch(status.targetBranch ?? status.defaultBranch ?? 'main')
      if (kind === 'create_pr') {
        isCreatePrDialogOpenRef.current = true
        void refreshStatus(true)
      } else {
        isCreatePrDialogOpenRef.current = false
      }
      setActionDialogOpen(true)
    },
    [executePull, executeStacked, refreshStatus, sessionActions, status]
  )

  const handleTriggerAction = useCallback(
    (kind: GitActionKind) => {
      if (!status || busy) return
      if (needsDefaultBranchConfirmation(status, kind)) {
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
      <Dialog open={actionDialogOpen} onOpenChange={setActionDialogOpen}>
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
                    <Checkbox checked={prDraft} onCheckedChange={(checked) => setPrDraft(Boolean(checked))} />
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
                        baseBranchEditedRef.current = true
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
              disabled={busy || (dialogMode === 'commit_push_pr' && !prTitle.trim() && !commitMessage.trim())}
              onClick={() =>
                void executeStacked({
                  action: dialogMode,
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
          if (!open) setDefaultBranchGuardAction(null)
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
                if (pending) openModalOrRunDirect(pending, false)
              }}>
              {t('guard.default_branch.continue_current', { branch: status.branch ?? 'main' })}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setDefaultBranchGuardAction(null)}>
              {t('guard.default_branch.abort')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

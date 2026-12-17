import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Label,
  Textarea
} from '@cherrystudio/ui'

import type { GitHubRpcContract, WorkspaceGitHubStatus } from '../server/rpcContract'
import { dispatchGitHubWorkspaceRefresh, subscribeGitHubWorkspaceRefresh } from './events'
import { computeGitActionMenu, type GitActionKind, needsDefaultBranchConfirmation } from './gitActionsLogic'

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
  const [busy, setBusy] = useState(false)
  const latestWorkspaceRef = useRef<string | undefined>(workspacePath)
  const refreshSeqRef = useRef(0)

  // Modal state for Commit / Push / Create PR
  const [actionDialogOpen, setActionDialogOpen] = useState(false)
  const [dialogMode, setDialogMode] = useState<StackedMode>('commit')
  const [dialogFeatureBranch, setDialogFeatureBranch] = useState(false)
  const [dialogExpectedBranch, setDialogExpectedBranch] = useState<string | null>(null)
  const [commitMessage, setCommitMessage] = useState('')
  const [prTitle, setPrTitle] = useState('')
  const [prBody, setPrBody] = useState('')
  const [prDraft, setPrDraft] = useState(false)
  const [baseBranch, setBaseBranch] = useState('')

  // 3-button Default Branch Guard dialog (T3 UX)
  const [defaultBranchGuardAction, setDefaultBranchGuardAction] = useState<GitActionKind | null>(null)
  const [guardBranch, setGuardBranch] = useState<string | null>(null)

  const refreshStatus = useCallback(async () => {
    const targetWorkspace = workspacePath
    const seq = ++refreshSeqRef.current
    if (!targetWorkspace) {
      setStatus(null)
      return
    }
    try {
      const next = await client.workspace.status({ workspacePath: targetWorkspace })
      if (latestWorkspaceRef.current !== targetWorkspace || refreshSeqRef.current !== seq) return
      setStatus(next)
    } catch (err) {
      if (latestWorkspaceRef.current !== targetWorkspace || refreshSeqRef.current !== seq) return
      const code = (err as { code?: string })?.code
      if (code === PluginErrorCode.UNAVAILABLE) {
        setStatus(null)
      }
    }
  }, [client, workspacePath])

  useEffect(() => {
    latestWorkspaceRef.current = workspacePath
    refreshSeqRef.current += 1
    setStatus(null)
    setBusy(false)
    setActionDialogOpen(false)
    setDialogExpectedBranch(null)
    setDefaultBranchGuardAction(null)
    setGuardBranch(null)
  }, [workspacePath])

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

  useEffect(() => {
    if (typeof window === 'undefined' || !workspacePath) return
    const onFocus = () => void refreshStatus()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshStatus, workspacePath])

  const menuModel = useMemo(() => computeGitActionMenu(status), [status])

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
      setBusy(true)
      try {
        const res = await client.action.runStacked({
          workspacePath: targetWorkspace,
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
    [client, notify, sessionActions, t, workspacePath]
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
      setDialogMode(mode)
      setDialogFeatureBranch(featureBranch)
      setDialogExpectedBranch(status.branch ?? null)
      setPrDraft(Boolean(status.prDefaultDraft))
      setBaseBranch(status.defaultBranch ?? 'main')
      setActionDialogOpen(true)
    },
    [executePull, executeStacked, sessionActions, status]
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

  if (!workspacePath || !status || !menuModel.visible || !menuModel.quickAction) {
    return null
  }

  const quick = menuModel.quickAction
  const prSummary = status.pr

  const renderQuickIcon = () => {
    if (busy) return <Loader2 className="size-3.5 animate-spin" />
    if (quick.kind === 'view_pr' && prSummary) {
      return <span className={`size-2 rounded-full ${getPrStatusDotClass(status)}`} />
    }
    if (quick.kind === 'push') return <ArrowUp className="size-3.5" />
    if (quick.kind === 'pull') return <ArrowDown className="size-3.5" />
    if (quick.kind === 'create_pr') return <GitPullRequestCreate className="size-3.5" />
    if (quick.kind === 'view_pr') return <GitPullRequest className="size-3.5" />
    return <GitCommitHorizontal className="size-3.5" />
  }

  const quickLabel = quick.kind === 'view_pr' && prSummary ? `PR #${prSummary.number}` : t(quick.labelKey)

  return (
    <>
      <div data-testid="github-header-split-button" className="agent-toolbar-group overflow-hidden">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="github-quick-action-btn"
          disabled={busy || quick.disabled}
          onClick={() => handleTriggerAction(quick.kind)}
          className="h-full min-h-0 gap-1.5 rounded-none px-2 text-xs font-medium text-foreground">
          {renderQuickIcon()}
          <span className="max-w-28 truncate">{quickLabel}</span>
          {status.dirtyCount > 0 && quick.kind === 'commit' && (
            <Badge variant="secondary" className="h-4 px-1 text-[10px]">
              {status.dirtyCount}
            </Badge>
          )}
          {status.ahead > 0 && quick.kind === 'push' && (
            <Badge variant="secondary" className="h-4 px-1 text-[10px]">
              {status.ahead}
            </Badge>
          )}
        </Button>

        <span className="h-4 w-px bg-border/80" />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="github-action-menu-trigger"
              disabled={busy}
              aria-label={t('header.menu.aria_label')}
              className="h-full min-h-0 w-6 rounded-none px-0 text-muted-foreground hover:text-foreground">
              <ChevronDown className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60">
            <DropdownMenuLabel className="flex items-center justify-between gap-2 text-xs font-normal text-muted-foreground">
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                <GitBranch className="size-3 shrink-0" />
                <span className="truncate font-mono text-foreground">{status.branch ?? 'HEAD'}</span>
              </span>
              {status.owner && status.repo && (
                <span className="shrink-0 truncate text-[11px]">
                  {status.owner}/{status.repo}
                </span>
              )}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            {menuModel.menuItems.map((item) => (
              <DropdownMenuItem key={item.id} disabled={item.disabled} onSelect={() => handleTriggerAction(item.id)}>
                <span className="flex-1">
                  {item.id === 'view_pr' && prSummary
                    ? t('header.menu.view_pr_number', { number: prSummary.number })
                    : t(item.labelKey)}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Commit / Push / Create PR Dialog */}
      <Dialog
        open={actionDialogOpen}
        onOpenChange={(open) => {
          setActionDialogOpen(open)
          if (!open) setDialogExpectedBranch(null)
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
                      onChange={(e) => setBaseBranch(e.target.value)}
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

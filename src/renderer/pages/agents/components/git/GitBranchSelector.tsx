import { Archive, ArrowRightLeft, ChevronDown, FileDiff, GitBranch, Loader2, Plus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { cn } from '@renderer/utils/style'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'
import { gitChangesErrorCodes, isGitChangesErrorCode } from '@shared/ipc/errors/gitChanges'
import type { GitBranchSwitchDirtyStrategy, GitChangesStatus } from '@shared/ipc/schemas/gitChanges'

import { GitBranchList } from './GitBranchList'

export interface GitBranchSelectorProps {
  workspaceId: string
  workspaceType?: AgentWorkspaceType
  status: GitChangesStatus
  onBranchChanged: () => void
  onOpenGitPanel?: () => void
  triggerClassName?: string
  testId?: string
}

export function GitBranchSelector({
  workspaceId,
  workspaceType,
  status,
  onBranchChanged,
  onOpenGitPanel,
  triggerClassName,
  testId
}: GitBranchSelectorProps) {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const [dirtySwitchBehavior] = usePreference('agent.git.branch.dirty_switch_behavior')
  const [open, setOpen] = useState(false)
  const [newBranchName, setNewBranchName] = useState('')
  const [switching, setSwitching] = useState(false)
  const [dirtyPrompt, setDirtyPrompt] = useState<{ branch: string; create: boolean } | null>(null)

  const branchLabel =
    status.branch ?? (status.isDetached ? t('agent.git.branch.detached') : t('agent.git.branch.unborn'))

  const handleSwitch = async (branch: string, create = false, explicitDirtyStrategy?: GitBranchSwitchDirtyStrategy) => {
    const trimmed = branch.trim()
    if (!trimmed || switching) return
    if (!create && trimmed === status.branch) {
      setOpen(false)
      return
    }
    const effectiveDirtyStrategy: GitBranchSwitchDirtyStrategy | undefined =
      explicitDirtyStrategy ??
      (dirtySwitchBehavior === 'carry'
        ? 'carry'
        : dirtySwitchBehavior === 'stash' && !status.isUnborn
          ? 'stash'
          : undefined)
    setSwitching(true)
    try {
      const result = await ipcApi.request('git.changes.switch_branch', {
        workspaceId,
        branch: trimmed,
        ...(create ? { create: true } : {}),
        ...(effectiveDirtyStrategy ? { dirtyStrategy: effectiveDirtyStrategy } : {})
      })
      if (workspaceType === 'worktree') {
        await invalidate(['/agent-sessions'])
      }
      setNewBranchName('')
      setOpen(false)
      setDirtyPrompt(null)
      onBranchChanged()
      const successKey = result?.stashed
        ? create
          ? 'agent.git.branch.stashed_created_success'
          : 'agent.git.branch.stashed_switched_success'
        : create
          ? 'agent.git.branch.created_success'
          : 'agent.git.branch.switched_success'
      toast.success(t(successKey, { branch: trimmed }))
    } catch (error) {
      if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_BRANCH_ACTIVE_TURN)) {
        toast.error(t('agent.git.branch.error_active_turn'))
      } else if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY)) {
        if (!effectiveDirtyStrategy && !status.mergeInProgress && !status.rebaseInProgress) {
          setOpen(false)
          setDirtyPrompt({ branch: trimmed, create })
        } else if (effectiveDirtyStrategy === 'carry') {
          toast.error(t('agent.git.branch.error_carry_conflict', { branch: trimmed }))
          if (!explicitDirtyStrategy && !status.mergeInProgress && !status.rebaseInProgress) {
            setOpen(false)
            setDirtyPrompt({ branch: trimmed, create })
          }
        } else {
          toast.error(t('agent.git.branch.error_dirty'))
        }
      } else if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_BRANCH_INVALID)) {
        toast.error(t('agent.git.branch.error_invalid'))
      } else if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_BRANCH_EXISTS)) {
        toast.error(t('agent.git.branch.error_exists'))
      } else if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_BRANCH_NOT_FOUND)) {
        toast.error(t('agent.git.branch.error_not_found'))
      } else {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.git.branch.error_generic')))
      }
    } finally {
      setSwitching(false)
    }
  }

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={testId ?? 'agent-git-branch-trigger'}
            className={cn('h-7 max-w-48 gap-1.5 px-2 text-xs font-medium text-foreground', triggerClassName)}>
            <GitBranch size={13} aria-hidden className="shrink-0 text-muted-foreground" />
            <span className="truncate">{branchLabel}</span>
            {(status.ahead > 0 || status.behind > 0) && (
              <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] leading-none text-muted-foreground">
                {status.ahead > 0 ? `+${status.ahead}` : ''}
                {status.ahead > 0 && status.behind > 0 ? ' ' : ''}
                {status.behind > 0 ? `-${status.behind}` : ''}
              </span>
            )}
            <ChevronDown size={12} aria-hidden className="shrink-0 text-muted-foreground" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-72 space-y-2.5 p-3">
          <div className="flex items-center gap-1.5">
            <Input
              value={newBranchName}
              disabled={switching}
              placeholder={t('agent.git.branch.new_placeholder')}
              aria-label={t('agent.git.branch.new_placeholder')}
              onChange={(event) => setNewBranchName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && newBranchName.trim()) {
                  event.preventDefault()
                  void handleSwitch(newBranchName, true)
                }
              }}
              className="h-7 flex-1 text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={switching || !newBranchName.trim()}
              data-testid="agent-git-branch-create-btn"
              className="h-7 px-2 text-xs"
              onClick={() => void handleSwitch(newBranchName, true)}>
              {switching ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} className="mr-1" />}
              {t('agent.git.branch.create_action')}
            </Button>
          </div>

          <GitBranchList
            branches={status.branches}
            disabled={switching}
            onSelect={(item) => void handleSwitch(item.name, false)}
          />
        </PopoverContent>
      </Popover>

      <Dialog
        open={dirtyPrompt !== null}
        onOpenChange={(next) => {
          if (!next && !switching) setDirtyPrompt(null)
        }}>
        <DialogContent className="sm:max-w-md" data-testid="agent-git-branch-dirty-dialog">
          <DialogHeader>
            <DialogTitle>{t('agent.git.branch.dirty_dialog.title')}</DialogTitle>
            <DialogDescription>
              {dirtyPrompt ? t('agent.git.branch.dirty_dialog.description', { branch: dirtyPrompt.branch }) : ''}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <button
              type="button"
              disabled={switching}
              data-testid="agent-git-dirty-carry"
              onClick={() => dirtyPrompt && void handleSwitch(dirtyPrompt.branch, dirtyPrompt.create, 'carry')}
              className="flex w-full items-start gap-3 rounded-lg border border-border-subtle bg-background p-3 text-left transition-colors hover:border-border hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50">
              <ArrowRightLeft size={16} aria-hidden className="mt-0.5 shrink-0 text-primary" />
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs font-medium text-foreground">
                  {t('agent.git.branch.dirty_dialog.carry_title')}
                </div>
                <div className="text-[11px] leading-relaxed text-muted-foreground">
                  {t('agent.git.branch.dirty_dialog.carry_description', { branch: dirtyPrompt?.branch ?? '' })}
                </div>
              </div>
            </button>

            <button
              type="button"
              disabled={switching || status.isUnborn}
              data-testid="agent-git-dirty-stash"
              onClick={() => dirtyPrompt && void handleSwitch(dirtyPrompt.branch, dirtyPrompt.create, 'stash')}
              className="flex w-full items-start gap-3 rounded-lg border border-border-subtle bg-background p-3 text-left transition-colors hover:border-border hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50">
              <Archive size={16} aria-hidden className="mt-0.5 shrink-0 text-amber-500" />
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs font-medium text-foreground">
                  {t('agent.git.branch.dirty_dialog.stash_title')}
                </div>
                <div className="text-[11px] leading-relaxed text-muted-foreground">
                  {t('agent.git.branch.dirty_dialog.stash_description', { branch: dirtyPrompt?.branch ?? '' })}
                </div>
              </div>
            </button>

            {onOpenGitPanel && (
              <button
                type="button"
                disabled={switching}
                data-testid="agent-git-dirty-open-panel"
                onClick={() => {
                  setDirtyPrompt(null)
                  onOpenGitPanel()
                }}
                className="flex w-full items-start gap-3 rounded-lg border border-border-subtle bg-background p-3 text-left transition-colors hover:border-border hover:bg-accent/50 disabled:cursor-not-allowed disabled:opacity-50">
                <FileDiff size={16} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0 space-y-0.5">
                  <div className="text-xs font-medium text-foreground">
                    {t('agent.git.branch.dirty_dialog.review_title')}
                  </div>
                  <div className="text-[11px] leading-relaxed text-muted-foreground">
                    {t('agent.git.branch.dirty_dialog.review_description')}
                  </div>
                </div>
              </button>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" disabled={switching} onClick={() => setDirtyPrompt(null)}>
              {t('common.cancel')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

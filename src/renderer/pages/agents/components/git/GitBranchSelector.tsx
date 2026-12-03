import { Check, ChevronDown, GitBranch, Loader2, Plus } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input, Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { cn } from '@renderer/utils/style'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'
import { gitChangesErrorCodes, isGitChangesErrorCode } from '@shared/ipc/errors/gitChanges'
import type { GitChangesStatus } from '@shared/ipc/schemas/gitChanges'

export interface GitBranchSelectorProps {
  workspaceId: string
  workspaceType?: AgentWorkspaceType
  status: GitChangesStatus
  onBranchChanged: () => void
}

export function GitBranchSelector({ workspaceId, workspaceType, status, onBranchChanged }: GitBranchSelectorProps) {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const [open, setOpen] = useState(false)
  const [newBranchName, setNewBranchName] = useState('')
  const [switching, setSwitching] = useState(false)

  const branchLabel =
    status.branch ?? (status.isDetached ? t('agent.git.branch.detached') : t('agent.git.branch.unborn'))

  const localBranches = status.branches.filter((b) => !b.isRemote)
  const remoteBranches = status.branches.filter((b) => b.isRemote)

  const handleSwitch = async (branch: string, create = false) => {
    const trimmed = branch.trim()
    if (!trimmed || switching) return
    setSwitching(true)
    try {
      await ipcApi.request('git.changes.switch_branch', {
        workspaceId,
        branch: trimmed,
        ...(create ? { create: true } : {})
      })
      if (workspaceType === 'worktree') {
        await invalidate(['/agent-sessions'])
      }
      setNewBranchName('')
      setOpen(false)
      onBranchChanged()
      toast.success(
        t(create ? 'agent.git.branch.created_success' : 'agent.git.branch.switched_success', { branch: trimmed })
      )
    } catch (error) {
      if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_BRANCH_ACTIVE_TURN)) {
        toast.error(t('agent.git.branch.error_active_turn'))
      } else if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY)) {
        toast.error(t('agent.git.branch.error_dirty'))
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
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="agent-git-branch-trigger"
          className="h-7 max-w-48 gap-1.5 px-2 text-xs font-medium text-foreground">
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

        <div className="max-h-56 space-y-1 overflow-y-auto pr-0.5">
          {localBranches.length > 0 && (
            <p className="px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
              {t('agent.git.branch.local_section')}
            </p>
          )}
          {localBranches.map((item) => {
            const disabled = switching || Boolean(item.checkedOutInOtherWorktree)
            return (
              <button
                key={item.fullRef}
                type="button"
                disabled={disabled}
                onClick={() => void handleSwitch(item.name, false)}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors',
                  disabled
                    ? 'cursor-not-allowed text-muted-foreground/60'
                    : 'hover:bg-accent hover:text-accent-foreground',
                  item.isCurrent && 'bg-accent/60 font-medium'
                )}>
                <span className="truncate">{item.name}</span>
                {item.isCurrent ? (
                  <Check size={12} aria-hidden className="shrink-0 text-primary" />
                ) : item.checkedOutInOtherWorktree ? (
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {t('agent.git.branch.in_other_worktree')}
                  </span>
                ) : null}
              </button>
            )
          })}

          {remoteBranches.length > 0 && (
            <p className="px-1.5 pt-1.5 pb-0.5 text-[11px] font-medium text-muted-foreground">
              {t('agent.git.branch.remote_section')}
            </p>
          )}
          {remoteBranches.map((item) => (
            <button
              key={item.fullRef}
              type="button"
              disabled={switching}
              onClick={() => void handleSwitch(item.name, false)}
              className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent hover:text-accent-foreground">
              <span className="truncate">{item.name}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}

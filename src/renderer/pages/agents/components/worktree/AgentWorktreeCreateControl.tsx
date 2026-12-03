import { GitBranch, Loader2, X } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Input,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@cherrystudio/ui'
import { useCreateWorktreeSession, useGitWorktreeWorkspaceInfo } from '@renderer/hooks/agent/useGitWorktree'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { cn } from '@renderer/utils/style'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { gitWorktreeErrorCodes, isGitWorktreeErrorCode } from '@shared/ipc/errors/gitWorktree'

export interface AgentWorktreeCreateControlProps {
  agentId: string
  workspaceId: string
  onWorktreeSessionCreated: (session: AgentSessionEntity) => void
}

export function AgentWorktreeCreateControl({
  agentId,
  workspaceId,
  onWorktreeSessionCreated
}: AgentWorktreeCreateControlProps) {
  const { t } = useTranslation()
  const branchInputId = useId()
  const baseSelectId = useId()
  const { info } = useGitWorktreeWorkspaceInfo(workspaceId, true)
  const { creating, progress, createSession, cancelCreate } = useCreateWorktreeSession()

  const [open, setOpen] = useState(false)
  const [branchName, setBranchName] = useState('')
  const [baseRef, setBaseRef] = useState('')

  const eligible = Boolean(info && info.isGitRepo && info.gitAvailable && info.hasCommits)

  useEffect(() => {
    if (!open || !info) return
    setBranchName(info.defaultBranchName)
    setBaseRef(info.defaultBaseRef ?? info.branches[0]?.name ?? '')
  }, [info, open])

  const branchOptions = useMemo(() => {
    if (!info) return []
    const seen = new Set<string>()
    return info.branches.filter((item) => {
      if (seen.has(item.name)) return false
      seen.add(item.name)
      return true
    })
  }, [info])

  if (!eligible || !info) {
    return null
  }

  const handleCreate = async () => {
    if (creating) return
    try {
      const created = await createSession({
        agentId,
        parentWorkspaceId: workspaceId,
        branch: branchName.trim() || undefined,
        baseRef: baseRef.trim() || undefined
      })
      setOpen(false)
      onWorktreeSessionCreated(created)
    } catch (error) {
      if (isGitWorktreeErrorCode(error, gitWorktreeErrorCodes.GIT_WORKTREE_CANCELLED)) {
        toast.info(t('agent.worktree.create.cancelled'))
        return
      }
      toast.error(formatErrorMessageWithPrefix(error, t('agent.worktree.create.error')))
    }
  }

  const progressStageKey = progress?.stage
    ? `agent.worktree.progress.${progress.stage}`
    : 'agent.worktree.progress.probing'

  return (
    <div
      role="group"
      aria-label={t('agent.worktree.mode.label')}
      className="inline-flex h-7 items-center rounded-md border border-border-subtle bg-background-subtle p-0.5 text-xs [-webkit-app-region:no-drag]">
      <span
        data-testid="agent-worktree-mode-current"
        className="inline-flex h-6 items-center rounded-[5px] bg-background px-2 font-medium text-foreground shadow-xs">
        {t('agent.worktree.mode.current')}
      </span>
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (!creating) setOpen(next)
        }}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="agent-worktree-mode-isolated"
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded-[5px] px-2 font-medium text-muted-foreground transition-colors hover:text-foreground',
              open && 'bg-background text-foreground shadow-xs'
            )}>
            <GitBranch size={12} aria-hidden className="shrink-0" />
            <span>{t('agent.worktree.mode.isolated')}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 space-y-3 p-3.5">
          <div className="space-y-1">
            <h4 className="text-sm font-medium text-foreground">{t('agent.worktree.create.title')}</h4>
            <p className="text-xs text-muted-foreground">{t('agent.worktree.create.description')}</p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={baseSelectId} className="text-xs">
              {t('agent.worktree.create.base_ref')}
            </Label>
            <Select value={baseRef} onValueChange={setBaseRef} disabled={creating}>
              <SelectTrigger id={baseSelectId} size="sm" className="w-full text-xs">
                <SelectValue placeholder={t('agent.worktree.create.base_ref_placeholder')} />
              </SelectTrigger>
              <SelectContent>
                {branchOptions.map((item) => (
                  <SelectItem key={item.fullRef} value={item.name} className="text-xs">
                    {item.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={branchInputId} className="text-xs">
              {t('agent.worktree.create.branch_name')}
            </Label>
            <Input
              id={branchInputId}
              value={branchName}
              disabled={creating}
              placeholder={info.defaultBranchName}
              onChange={(event) => setBranchName(event.target.value)}
              className="h-8 text-xs"
            />
          </div>

          {creating && (
            <div
              role="status"
              data-testid="agent-worktree-create-progress"
              className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-background-subtle px-2.5 py-2 text-xs text-muted-foreground">
              <span className="flex min-w-0 items-center gap-1.5">
                <Loader2 size={13} aria-hidden className="shrink-0 animate-spin" />
                <span className="truncate">{t(progressStageKey)}</span>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={() => void cancelCreate()}>
                <X size={12} aria-hidden className="mr-1" />
                {t('common.cancel')}
              </Button>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" disabled={creating} onClick={() => setOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={creating}
              data-testid="agent-worktree-create-submit"
              onClick={() => void handleCreate()}>
              {t('agent.worktree.create.submit')}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}

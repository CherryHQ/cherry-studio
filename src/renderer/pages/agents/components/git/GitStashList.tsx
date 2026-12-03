import { Archive, ArchiveRestore, ChevronDown, ChevronRight, Loader2, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ConfirmDialog, NormalTooltip } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { gitChangesErrorCodes, isGitChangesErrorCode } from '@shared/ipc/errors/gitChanges'
import type { GitStashEntry } from '@shared/ipc/schemas/gitChanges'

export interface GitStashListProps {
  workspaceId: string
  stashes: GitStashEntry[]
  defaultOpen?: boolean
  onChanged: () => Promise<unknown> | void
}

function splitStashMessage(message: string): { branch: string | null; text: string } {
  const match = /^(?:WIP on|On)\s+([^:]+):\s*(.*)$/u.exec(message)
  if (match) {
    return { branch: match[1].trim(), text: match[2].trim() || message }
  }
  return { branch: null, text: message }
}

export function GitStashList({ workspaceId, stashes, defaultOpen = false, onChanged }: GitStashListProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(defaultOpen)
  const [busyRef, setBusyRef] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<GitStashEntry | null>(null)

  useEffect(() => {
    if (defaultOpen) {
      setOpen(true)
    }
  }, [defaultOpen])

  if (stashes.length === 0) {
    return null
  }

  const handlePop = async (entry: GitStashEntry) => {
    if (busyRef) return
    setBusyRef(entry.ref)
    try {
      await ipcApi.request('git.changes.stash_pop', {
        workspaceId,
        ref: entry.ref
      })
      await onChanged()
      toast.success(t('agent.git.stash.pop_success', { ref: entry.ref }))
    } catch (error) {
      if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_STASH_CONFLICT)) {
        await onChanged()
        toast.warning(t('agent.git.stash.pop_conflict'))
      } else if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_BRANCH_ACTIVE_TURN)) {
        toast.error(t('agent.git.branch.error_active_turn'))
      } else {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.git.stash.pop_error')))
      }
    } finally {
      setBusyRef(null)
    }
  }

  const handleConfirmDrop = async () => {
    if (!dropTarget || busyRef) return
    const target = dropTarget
    setBusyRef(target.ref)
    try {
      await ipcApi.request('git.changes.stash_drop', {
        workspaceId,
        ref: target.ref
      })
      setDropTarget(null)
      await onChanged()
      toast.success(t('agent.git.stash.drop_success', { ref: target.ref }))
    } catch (error) {
      if (isGitChangesErrorCode(error, gitChangesErrorCodes.GIT_CHANGES_BRANCH_ACTIVE_TURN)) {
        toast.error(t('agent.git.branch.error_active_turn'))
      } else {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.git.stash.drop_error')))
      }
    } finally {
      setBusyRef(null)
    }
  }

  return (
    <div className="shrink-0 border-t border-border-subtle bg-background-subtle/30" data-testid="agent-git-stash-list">
      <button
        type="button"
        data-testid="agent-git-stash-toggle"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground">
        <span className="flex min-w-0 items-center gap-1.5 font-medium">
          {open ? (
            <ChevronDown size={13} aria-hidden className="shrink-0" />
          ) : (
            <ChevronRight size={13} aria-hidden className="shrink-0" />
          )}
          <Archive size={13} aria-hidden className="shrink-0 text-amber-500" />
          <span className="truncate">{t('agent.git.stash.section_title')}</span>
        </span>
        <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
          {stashes.length}
        </span>
      </button>

      {open && (
        <ul className="max-h-40 divide-y divide-border-subtle/50 overflow-y-auto border-t border-border-subtle/60">
          {stashes.map((entry) => {
            const { branch, text } = splitStashMessage(entry.message)
            const isBusy = busyRef === entry.ref
            return (
              <li
                key={entry.ref}
                data-testid="agent-git-stash-row"
                className="group flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-accent/40">
                <div className="flex min-w-0 flex-1 items-center gap-1.5" title={entry.message}>
                  <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">{entry.ref}</span>
                  {branch && (
                    <span className="max-w-24 shrink-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] leading-none text-foreground">
                      {branch}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-foreground/90">{text}</span>
                </div>

                <div className="flex shrink-0 items-center gap-0.5">
                  <NormalTooltip content={t('agent.git.stash.pop_trigger')} delayDuration={300}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={busyRef !== null}
                      data-testid={`agent-git-stash-pop-${entry.ref}`}
                      aria-label={t('agent.git.stash.pop_trigger')}
                      className="size-6 text-muted-foreground hover:text-primary"
                      onClick={() => void handlePop(entry)}>
                      {isBusy ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <ArchiveRestore size={12} aria-hidden />
                      )}
                    </Button>
                  </NormalTooltip>
                  <NormalTooltip content={t('agent.git.stash.drop_trigger')} delayDuration={300}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={busyRef !== null}
                      data-testid={`agent-git-stash-drop-${entry.ref}`}
                      aria-label={t('agent.git.stash.drop_trigger')}
                      className="size-6 text-muted-foreground hover:text-destructive"
                      onClick={() => setDropTarget(entry)}>
                      <Trash2 size={12} aria-hidden />
                    </Button>
                  </NormalTooltip>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <ConfirmDialog
        open={dropTarget !== null}
        onOpenChange={(next) => {
          if (!next && !busyRef) setDropTarget(null)
        }}
        title={t('agent.git.stash.drop_title')}
        description={
          dropTarget
            ? t('agent.git.stash.drop_description', {
                message: dropTarget.message,
                ref: dropTarget.ref
              })
            : ''
        }
        confirmText={t('agent.git.stash.drop_confirm')}
        cancelText={t('common.cancel')}
        confirmLoading={busyRef !== null}
        destructive
        onConfirm={handleConfirmDrop}
      />
    </div>
  )
}

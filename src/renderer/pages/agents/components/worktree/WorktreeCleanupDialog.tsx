import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Checkbox, ConfirmDialog, Label } from '@cherrystudio/ui'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import type { GitWorktreeRemovalInspection } from '@shared/ipc/schemas/gitWorktree'

export interface WorktreeCleanupDialogProps {
  open: boolean
  workspaceId: string
  sessionId?: string
  branch?: string
  onOpenChange: (open: boolean) => void
  onRemoved?: () => void
}

export function WorktreeCleanupDialog({
  open,
  workspaceId,
  sessionId,
  branch,
  onOpenChange,
  onRemoved
}: WorktreeCleanupDialogProps) {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const invalidate = useInvalidateCache()
  const checkboxId = useId()
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [inspectError, setInspectError] = useState<string | null>(null)
  const [inspection, setInspection] = useState<GitWorktreeRemovalInspection | null>(null)
  const [deleteBranch, setDeleteBranch] = useState(false)

  useEffect(() => {
    if (!open) {
      setInspection(null)
      setInspectError(null)
      setDeleteBranch(false)
      return
    }

    let cancelled = false
    setLoading(true)
    setInspectError(null)
    void ipcApi
      .request('git.worktree.inspect_removal', { workspaceId })
      .then((res) => {
        if (cancelled) return
        setInspection(res)
        setDeleteBranch(res.defaultDeleteBranch)
      })
      .catch((error) => {
        if (cancelled) return
        setInspectError(formatErrorMessageWithPrefix(error, tRef.current('agent.worktree.cleanup.inspect_error')))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [open, workspaceId])

  const displayBranch = inspection?.branch ?? branch ?? ''
  const isBlocked =
    loading ||
    Boolean(inspectError) ||
    !inspection ||
    !inspection.containedInManagedRoot ||
    inspection.activeSessionIds.length > 0
  const requiresForce = Boolean(inspection && !inspection.canRemoveWithoutForce)

  const handleConfirm = async () => {
    if (isBlocked || submitting) return
    setSubmitting(true)
    try {
      const result = await ipcApi.request('git.worktree.remove', {
        workspaceId,
        force: !inspection.canRemoveWithoutForce,
        deleteBranch
      })
      await invalidate(['/agent-sessions', ...(sessionId ? [`/agent-sessions/${sessionId}`] : [])])
      if (result.branchDeleteWarning) {
        toast.warning(t('agent.worktree.cleanup.branch_delete_warning', { reason: result.branchDeleteWarning }))
      } else {
        toast.success(t('agent.worktree.cleanup.success'))
      }
      onRemoved?.()
      onOpenChange(false)
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('agent.worktree.cleanup.error')))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ConfirmDialog
      open={open}
      title={t('agent.worktree.cleanup.title', { branch: displayBranch })}
      description={t('agent.worktree.cleanup.history_kept')}
      confirmText={requiresForce ? t('agent.worktree.cleanup.confirm_force') : t('agent.worktree.cleanup.confirm')}
      cancelText={t('common.cancel')}
      destructive={requiresForce}
      cancelDisabled={submitting}
      confirmLoading={submitting}
      confirmDisabled={isBlocked || submitting}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next)
      }}
      onConfirm={handleConfirm}
      content={
        <div className="space-y-3 text-xs">
          {loading && <p className="text-muted-foreground">{t('common.loading')}</p>}
          {!loading && inspectError && (
            <p className="rounded border border-error-border bg-error-subtle px-2.5 py-2 text-error-subtle-foreground">
              {inspectError}
            </p>
          )}
          {!loading && inspection && (
            <>
              {!inspection.containedInManagedRoot && (
                <p className="rounded border border-error-border bg-error-subtle px-2.5 py-2 text-error-subtle-foreground">
                  {t('agent.worktree.cleanup.outside_managed')}
                </p>
              )}
              {inspection.activeSessionIds.length > 0 && (
                <p className="rounded border border-warning-border bg-warning-subtle px-2.5 py-2 text-warning-subtle-foreground">
                  {t('agent.worktree.cleanup.active_turn')}
                </p>
              )}
              {!inspection.isClean && (
                <p className="rounded border border-warning-border bg-warning-subtle px-2.5 py-2 text-warning-subtle-foreground">
                  {t('agent.worktree.cleanup.dirty_warning', {
                    dirtyCount: inspection.dirtyCount,
                    untrackedCount: inspection.untrackedCount
                  })}
                </p>
              )}
              {inspection.unpushedCount > 0 && (
                <p className="rounded border border-warning-border bg-warning-subtle px-2.5 py-2 text-warning-subtle-foreground">
                  {t('agent.worktree.cleanup.unpushed_warning', { count: inspection.unpushedCount })}
                </p>
              )}
              {inspection.canRemoveWithoutForce && (
                <p className="text-muted-foreground">{t('agent.worktree.cleanup.clean_description')}</p>
              )}
              {displayBranch && (
                <div className="flex items-center gap-2 pt-1">
                  <Checkbox
                    id={checkboxId}
                    size="sm"
                    checked={deleteBranch}
                    disabled={
                      submitting || inspection.activeSessionIds.length > 0 || !inspection.containedInManagedRoot
                    }
                    onCheckedChange={(checked) => setDeleteBranch(checked === true)}
                  />
                  <Label htmlFor={checkboxId} className="cursor-pointer text-xs font-normal">
                    {t('agent.worktree.cleanup.delete_branch', { branch: displayBranch })}
                  </Label>
                </div>
              )}
            </>
          )}
        </div>
      }
    />
  )
}

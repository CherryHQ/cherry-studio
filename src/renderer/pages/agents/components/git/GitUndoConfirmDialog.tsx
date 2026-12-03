import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import type { GitChangedFile } from '@shared/ipc/schemas/gitChanges'

export interface GitUndoConfirmDialogProps {
  workspaceId: string
  file: GitChangedFile | null
  onOpenChange: (open: boolean) => void
  onUndone: () => void
}

export function GitUndoConfirmDialog({ workspaceId, file, onOpenChange, onUndone }: GitUndoConfirmDialogProps) {
  const { t } = useTranslation()
  const [submitting, setSubmitting] = useState(false)

  const open = Boolean(file)

  const descriptionKey =
    file?.undoStrategy === 'trash_untracked'
      ? 'agent.git.undo.confirm_trash'
      : file?.undoStrategy === 'unstage_and_trash'
        ? 'agent.git.undo.confirm_unstage_trash'
        : 'agent.git.undo.confirm_restore'

  const handleConfirm = async () => {
    if (!file || submitting) return false
    setSubmitting(true)
    try {
      await ipcApi.request('git.changes.undo', {
        workspaceId,
        path: file.path,
        ...(file.oldPath ? { oldPath: file.oldPath } : {})
      })
      toast.success(t('agent.git.undo.success', { path: file.path }))
      onUndone()
      return true
    } catch (error) {
      toast.error(formatErrorMessageWithPrefix(error, t('agent.git.undo.error')))
      return false
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next)
      }}
      title={t('agent.git.undo.title', { path: file?.path ?? '' })}
      description={t(descriptionKey)}
      confirmText={t('agent.git.undo.confirm')}
      cancelText={t('common.cancel')}
      destructive
      cancelDisabled={submitting}
      confirmLoading={submitting}
      confirmDisabled={!file || submitting}
      onConfirm={handleConfirm}
    />
  )
}

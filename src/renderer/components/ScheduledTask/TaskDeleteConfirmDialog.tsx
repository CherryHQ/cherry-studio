import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Checkbox, ConfirmDialog, ControlRow, Label } from '@cherrystudio/ui'
import { useQuery } from '@renderer/data/hooks/useDataApi'

/** Confirms deleting a scheduled task, offering to delete the conversations it bound or reported to. */
export function TaskDeleteConfirmDialog({
  open,
  onOpenChange,
  taskId,
  busy,
  onConfirm
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  taskId: string
  busy?: boolean
  /** Deletes the task; resolves whether it was deleted, which keeps the dialog open when it was not. */
  onConfirm: (options: { deleteConversations: boolean }) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const checkboxId = useId()
  const [deleteConversations, setDeleteConversations] = useState(false)
  const { data } = useQuery('/agent-tasks/:taskId/related-conversations', {
    params: { taskId },
    enabled: open
  })
  const count = data?.count ?? 0
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setDeleteConversations(false)
        onOpenChange(next)
      }}
      title={t('agent.tasks.delete.confirm')}
      description={t('agent.tasks.delete.description')}
      content={
        count > 0 && (
          <div className="space-y-2">
            <ControlRow
              as="div"
              control={
                <Checkbox
                  id={checkboxId}
                  checked={deleteConversations}
                  disabled={busy}
                  onCheckedChange={(next) => setDeleteConversations(next === true)}
                />
              }>
              <Label htmlFor={checkboxId}>{t('agent.tasks.delete.alsoConversations', { count })}</Label>
            </ControlRow>
            {deleteConversations && (
              <p className="pl-6 text-muted-foreground text-xs">{t('agent.tasks.delete.conversationsHint')}</p>
            )}
          </div>
        )
      }
      confirmText={t('agent.tasks.delete.label')}
      cancelText={t('agent.tasks.cancel')}
      destructive
      confirmLoading={busy}
      cancelDisabled={busy}
      onConfirm={() => onConfirm({ deleteConversations: deleteConversations && count > 0 })}
    />
  )
}

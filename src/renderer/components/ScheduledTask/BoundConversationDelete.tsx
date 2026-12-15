import { useId, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { Checkbox, ConfirmDialog, ControlRow, Label } from '@cherrystudio/ui'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'

/** Offers to delete a scheduled task together with the conversation it reports to. */
export function BoundTaskDeleteOption({
  taskName,
  checked,
  disabled,
  onCheckedChange
}: {
  taskName: string
  checked: boolean
  disabled?: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const { t } = useTranslation()
  const checkboxId = useId()
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground text-xs">
        <Trans
          i18nKey="scheduledTasks.conversation.delete.description"
          values={{ name: taskName }}
          components={{ name: <strong className="mx-0.5 font-semibold" /> }}
        />
      </p>
      <ControlRow
        as="div"
        control={
          <Checkbox
            id={checkboxId}
            checked={checked}
            disabled={disabled}
            onCheckedChange={(next) => onCheckedChange(next === true)}
          />
        }>
        <Label htmlFor={checkboxId}>{t('scheduledTasks.conversation.delete.alsoTask')}</Label>
      </ControlRow>
      {checked && (
        <p className="pl-6 text-muted-foreground text-xs">{t('scheduledTasks.conversation.delete.taskHint')}</p>
      )}
    </div>
  )
}

type BoundConversationArchiveParams = { conversationName: string; taskName: string }

/** The user's choice when archiving a bound conversation; null when they cancel. */
export type BoundConversationArchiveChoice = { deleteTask: boolean } | null

function BoundConversationArchiveDialog({
  open,
  resolve,
  conversationName,
  taskName
}: BoundConversationArchiveParams & PopupInjectedProps<BoundConversationArchiveChoice>) {
  const { t } = useTranslation()
  const [deleteTask, setDeleteTask] = useState(false)
  const confirmed = useRef(false)
  return (
    <ConfirmDialog
      open={open}
      title={
        <Trans
          i18nKey="scheduledTasks.conversation.delete.archiveTitle"
          values={{ name: conversationName }}
          components={{ name: <strong className="mx-0.5 font-semibold" /> }}
        />
      }
      content={<BoundTaskDeleteOption taskName={taskName} checked={deleteTask} onCheckedChange={setDeleteTask} />}
      confirmText={t('common.archive')}
      cancelText={t('common.cancel')}
      destructive={deleteTask}
      onConfirm={() => {
        confirmed.current = true
      }}
      onOpenChange={(next) => {
        if (!next) resolve(confirmed.current ? { deleteTask } : null)
      }}
    />
  )
}

/** Asks before archiving a conversation a scheduled task reports to, and whether to delete the task too. */
export const boundConversationArchivePopup = createPopup<
  BoundConversationArchiveParams,
  BoundConversationArchiveChoice
>(BoundConversationArchiveDialog, { dismissResult: null })

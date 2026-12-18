import { useId, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { Checkbox, ConfirmDialog, ControlRow, Label } from '@cherrystudio/ui'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'

const NAME_CLASS = 'mx-0.5 font-semibold'
const listFormat = (language: string) => new Intl.ListFormat(language, { type: 'conjunction' })

// Bolding the joined list also bolded its "and", so several tasks read as one name.
function TaskNameList({ names }: { names: readonly string[] }) {
  const { i18n } = useTranslation()
  return listFormat(i18n.language)
    .formatToParts(names)
    .map((part, index) =>
      part.type === 'element' ? (
        <strong key={index} className={NAME_CLASS}>
          {part.value}
        </strong>
      ) : (
        part.value
      )
    )
}

/** Offers to delete the scheduled tasks bound to a conversation together with it. */
export function BoundTaskDeleteOption({
  taskNames,
  checked,
  disabled,
  onCheckedChange
}: {
  taskNames: readonly string[]
  checked: boolean
  disabled?: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const { t, i18n } = useTranslation()
  const checkboxId = useId()
  const several = taskNames.length > 1
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground text-xs">
        <Trans
          i18nKey={
            several
              ? 'scheduledTasks.conversation.delete.descriptionMultiple'
              : 'scheduledTasks.conversation.delete.description'
          }
          values={{ name: several ? listFormat(i18n.language).format(taskNames) : taskNames[0] }}
          components={{ name: several ? <TaskNameList names={taskNames} /> : <strong className={NAME_CLASS} /> }}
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
        <Label htmlFor={checkboxId}>
          {t(several ? 'scheduledTasks.conversation.delete.alsoTasks' : 'scheduledTasks.conversation.delete.alsoTask')}
        </Label>
      </ControlRow>
      {checked && (
        <p className="pl-6 text-muted-foreground text-xs">
          {t(several ? 'scheduledTasks.conversation.delete.tasksHint' : 'scheduledTasks.conversation.delete.taskHint')}
        </p>
      )}
    </div>
  )
}

type BoundConversationArchiveParams = { conversationName: string; taskNames: readonly string[] }

/** The user's choice when archiving a bound conversation, `deleteTask` covering every bound task; null when they cancel. */
export type BoundConversationArchiveChoice = { deleteTask: boolean } | null

function BoundConversationArchiveDialog({
  open,
  resolve,
  conversationName,
  taskNames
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
      content={<BoundTaskDeleteOption taskNames={taskNames} checked={deleteTask} onCheckedChange={setDeleteTask} />}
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

/** Asks before archiving a conversation scheduled tasks are bound to, and whether to delete them too. */
export const boundConversationArchivePopup = createPopup<
  BoundConversationArchiveParams,
  BoundConversationArchiveChoice
>(BoundConversationArchiveDialog, { dismissResult: null })

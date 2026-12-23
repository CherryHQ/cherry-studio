import { CircleAlert, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'

export type ConversationRowStatusValue = 'approval' | 'attention' | 'done' | 'error' | 'pending'

type ConversationRowStatusProps = {
  status: ConversationRowStatusValue | null
  inline?: boolean
  testId?: string
}

export const CONVERSATION_ROW_STATUS_TITLE_CLASS =
  'mr-7 transition-[margin] duration-150 group-hover:mr-0 group-has-[[data-slot=hover-card-trigger][data-state=open]]:mr-0 group-has-[[data-resource-list-item-actions]:focus-within]:mr-0 group-has-[[data-resource-list-item-actions][data-active=true]]:mr-0 no-hover:mr-0'

const CONVERSATION_ROW_BADGE_CLASS =
  'pointer-events-none max-w-28 shrink-0 truncate rounded-full border px-1.5 font-medium text-[10px] leading-4 transition-[max-width,padding,opacity] duration-150 no-hover:max-w-28! no-hover:px-1.5! group-hover:max-w-0 group-hover:px-0 group-hover:opacity-0 group-has-[[data-slot=hover-card-trigger][data-state=open]]:max-w-0 group-has-[[data-slot=hover-card-trigger][data-state=open]]:px-0 group-has-[[data-slot=hover-card-trigger][data-state=open]]:opacity-0 group-has-[[data-resource-list-item-actions]:focus-within]:max-w-0 group-has-[[data-resource-list-item-actions][data-active=true]]:max-w-0 group-has-[[data-resource-list-item-actions]:focus-within]:px-0 group-has-[[data-resource-list-item-actions][data-active=true]]:px-0 group-has-[[data-resource-list-item-actions]:focus-within]:opacity-0 group-has-[[data-resource-list-item-actions][data-active=true]]:opacity-0 no-hover:opacity-100!'

const CONVERSATION_ROW_APPROVAL_BADGE_CLASS = cn(
  CONVERSATION_ROW_BADGE_CLASS,
  'border-warning-border bg-warning-subtle text-warning-subtle-foreground'
)

const CONVERSATION_ROW_ERROR_BADGE_CLASS = cn(
  CONVERSATION_ROW_BADGE_CLASS,
  'border-error-border bg-error-subtle text-error-subtle-foreground'
)

const CONVERSATION_ROW_STREAM_INDICATOR_CLASS =
  // A pinned rail stays expanded at rest, so the overlay steps left into the title's yield instead of sitting under the pin.
  '-translate-y-1/2 pointer-events-none absolute top-1/2 right-1.5 flex size-5 shrink-0 items-center justify-center opacity-100 transition-[opacity,right] duration-150 group-hover:opacity-0 group-has-[[data-slot=hover-card-trigger][data-state=open]]:opacity-0 group-has-[[data-resource-list-item-actions]:focus-within]:opacity-0 group-has-[[data-resource-list-item-actions][data-active=true]]:opacity-0 no-hover:opacity-100! group-has-[[data-resource-list-item-actions][data-pinned=true]]:right-7 no-hover:static no-hover:translate-y-0'

export function ConversationRowStatus({ status, testId, inline }: ConversationRowStatusProps) {
  const { t } = useTranslation()

  if (!status) return null

  const statusLabel =
    status === 'pending'
      ? t('message.tools.status.running')
      : status === 'error'
        ? t('message.tools.status.error')
        : t('message.tools.status.done')

  if (status === 'approval' || status === 'attention' || (inline && status === 'error')) {
    const label =
      status === 'approval'
        ? t('agent.toolPermission.pendingBadge')
        : status === 'attention'
          ? t('agent.session.group.status.needs_you')
          : statusLabel
    return (
      <span
        aria-label={status === 'error' ? label : undefined}
        data-testid={testId}
        className={status === 'error' ? CONVERSATION_ROW_ERROR_BADGE_CLASS : CONVERSATION_ROW_APPROVAL_BADGE_CLASS}>
        {label}
      </span>
    )
  }

  return (
    <span
      aria-label={statusLabel}
      className={inline ? 'flex size-5 shrink-0 items-center justify-center' : CONVERSATION_ROW_STREAM_INDICATOR_CLASS}
      data-testid={testId}
      role="img">
      {status === 'pending' ? (
        <Loader2 aria-hidden="true" className="size-3 animate-spin text-foreground-tertiary" />
      ) : status === 'error' ? (
        <CircleAlert aria-hidden="true" className="size-3 text-error" />
      ) : (
        <span aria-hidden="true" className="size-1.25 rounded-full bg-success" />
      )}
    </span>
  )
}

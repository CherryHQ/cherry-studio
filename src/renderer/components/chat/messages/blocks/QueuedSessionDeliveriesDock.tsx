import { ChevronRight, MessageSquare } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { messagePartsAt, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import { cn } from '@renderer/utils/style'
import type { CherryMessagePart } from '@shared/data/types/message'

import { useOptionalMessageListActions } from '../MessageListProvider'
import type { MessageListItem } from '../types'
import { extractMessagePreview } from './IncomingAgentMessage'

interface Props {
  deliveries: MessageListItem[]
  partsByMessageId?: MessagePartRows | null
}

function getDeliveryPreview(message: MessageListItem, partsByMessageId?: MessagePartRows | null): string | undefined {
  const parts = messagePartsAt(partsByMessageId ?? null, message.id) ?? []
  const textPart = parts.find((part): part is Extract<CherryMessagePart, { type: 'text' }> => part.type === 'text')
  return extractMessagePreview(textPart?.text)
}

/**
 * Accepted cross-session deliveries wait for the target Session to become idle.
 * Keep them out of the transcript and show a compact queue dock above the composer.
 */
export function QueuedSessionDeliveriesDock({ deliveries, partsByMessageId }: Props) {
  const { t } = useTranslation()
  const actions = useOptionalMessageListActions('frame')
  const [expanded, setExpanded] = useState(false)

  if (deliveries.length === 0) return null

  return (
    <div
      data-testid="queued-session-deliveries"
      className="rounded-[16px] border-[0.5px] border-border p-1.5 backdrop-blur"
      style={{ backgroundColor: 'color-mix(in srgb, var(--background) 88%, transparent)' }}>
      <button
        type="button"
        aria-expanded={expanded}
        className="text-muted-foreground hover:text-foreground flex h-6 w-full items-center gap-1 px-1.5 text-left text-xs transition-colors focus-visible:bg-accent/50 focus-visible:outline-hidden"
        onClick={() => setExpanded((value) => !value)}>
        {t('chat.input.followup_queue.title', { count: deliveries.length })}
        <ChevronRight
          aria-hidden="true"
          className={cn('size-3.5 shrink-0 transition-transform', expanded && 'rotate-90')}
        />
      </button>
      {expanded && (
        <div className="mt-1 flex flex-col gap-1">
          {deliveries.map((message) => {
            const delivery = message.delivery
            if (!delivery) return null
            const senderSessionLabel = delivery.senderSnapshot?.sessionName.trim() || delivery.sender.sessionId
            const senderAgentLabel = delivery.senderSnapshot?.agentName.trim() || delivery.sender.agentId
            const senderLabel = t('agent.session_delivery.from', {
              agent: senderAgentLabel,
              session: senderSessionLabel
            })
            const previewText = getDeliveryPreview(message, partsByMessageId)
            const openSender = actions?.navigateToRoute
              ? () =>
                  void actions.navigateToRoute?.({
                    path: '/app/agents',
                    query: { sessionId: delivery.sender.sessionId }
                  })
              : undefined

            return (
              <div
                key={message.id}
                data-testid="queued-session-delivery"
                className="flex min-w-0 items-center gap-1.5 rounded-[12px] bg-muted/40 px-2 py-1.5 text-[13px]">
                <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                {openSender ? (
                  <button
                    type="button"
                    title={t('message.tools.sessionCreate.open')}
                    className="min-w-0 max-w-[55%] shrink-0 truncate text-left font-normal text-foreground transition-colors hover:text-link hover:underline focus-visible:text-link focus-visible:underline focus-visible:outline-hidden"
                    onClick={openSender}>
                    {senderLabel}
                  </button>
                ) : (
                  <span className="min-w-0 max-w-[55%] shrink-0 truncate font-normal text-foreground">
                    {senderLabel}
                  </span>
                )}
                {previewText && (
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{previewText}</span>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

import { ArrowRight, ArrowUpRight, MessageSquare } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'
import type { CherrySubagentMessageMeta } from '@shared/data/types/uiParts'

import { useIsMessageCaptureMode } from './MessageCaptureModeContext'
import { MessageDisclosure, useMessageDisclosure } from './MessageDisclosure'
import { useSubagentLink } from './SubagentStatusContext'

export function extractMessagePreview(text: string | undefined): string | undefined {
  if (!text) return undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const cleaned = trimmed.replace(/^(?:#{1,6}\s+|>\s+|[-*+]\s+)/, '').trim()
    if (cleaned) return cleaned
  }
  return undefined
}

function CollapsedPreview({ text }: { text?: string }) {
  const { isExpanded } = useMessageDisclosure()
  if (isExpanded || !text) return null
  return <span className="min-w-0 truncate text-xs text-muted-foreground/75">{text}</span>
}

export interface IncomingAgentMessageAction {
  label: string
  ariaLabel?: string
  ariaDescription?: string
  onClick: () => void
}

export interface IncomingAgentMessageProps {
  disclosureKey: string
  messageId?: string
  defaultExpanded?: boolean
  title: React.ReactNode
  previewText?: string
  badge?: React.ReactNode
  action?: IncomingAgentMessageAction
  footer?: React.ReactNode
  bodyClassName?: string
  bodyStyle?: React.CSSProperties
  'data-testid'?: string
  children: React.ReactNode
}

export function IncomingAgentMessage({
  disclosureKey,
  messageId,
  defaultExpanded = false,
  title,
  previewText,
  badge,
  action,
  footer,
  bodyClassName,
  bodyStyle,
  'data-testid': testId,
  children
}: IncomingAgentMessageProps) {
  const inCaptureMode = useIsMessageCaptureMode()

  return (
    <MessageDisclosure.Root
      disclosureKey={disclosureKey}
      messageId={messageId}
      defaultExpanded={defaultExpanded}
      expandInCapture
      data-testid={testId}>
      <MessageDisclosure.Header>
        <MessageDisclosure.Trigger>
          <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          <span className="min-w-0 truncate font-normal">{title}</span>
          {badge}
          <CollapsedPreview text={previewText} />
        </MessageDisclosure.Trigger>
        {action && (
          <MessageDisclosure.Action
            aria-label={action.ariaLabel}
            aria-description={action.ariaDescription}
            onClick={action.onClick}>
            <span>{action.label}</span>
            <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
          </MessageDisclosure.Action>
        )}
      </MessageDisclosure.Header>
      <MessageDisclosure.Content
        className={cn(
          'mt-1.5 rounded-xl bg-muted px-4 py-3 text-[13px] leading-5',
          inCaptureMode ? 'overflow-visible' : 'max-h-[min(32rem,60dvh)] overflow-auto',
          bodyClassName
        )}
        style={bodyStyle}>
        {children}
      </MessageDisclosure.Content>
      {footer}
    </MessageDisclosure.Root>
  )
}

export function SubagentSessionMessage({
  partId,
  meta,
  previewText,
  openAgentToolFlow,
  children
}: {
  partId: string
  meta: CherrySubagentMessageMeta
  previewText?: string
  openAgentToolFlow?: (input: { toolCallId: string; title?: string }) => void
  children: React.ReactNode
}) {
  const { t } = useTranslation()
  const senderLink = useSubagentLink(meta.senderSessionId)
  const recipientLink = useSubagentLink(meta.recipientSessionId)
  const senderTitle = meta.senderTitle?.trim() || senderLink?.title?.trim()
  const recipientTitle = meta.recipientTitle?.trim() || recipientLink?.title?.trim()
  const senderLabel = senderTitle || meta.senderSessionId?.trim()
  const recipientLabel = recipientTitle || meta.recipientSessionId?.trim()

  const isIncoming =
    meta.direction === 'incoming' ||
    (!meta.direction && Boolean(senderLabel) && (!recipientLabel || (Boolean(senderTitle) && !recipientTitle)))
  const isOutgoing =
    !isIncoming && (meta.direction === 'outgoing' || (!meta.direction && !senderLabel && Boolean(recipientLabel)))
  const linkedSubagent = isOutgoing ? recipientLink : (senderLink ?? recipientLink)

  let titleNode: React.ReactNode
  if (isIncoming && senderLabel) {
    titleNode = t('local_agents.session_message_from', { sender: senderLabel })
  } else if (isOutgoing && recipientLabel) {
    titleNode = t('local_agents.session_message_to', { recipient: recipientLabel })
  } else if (senderLabel && recipientLabel) {
    titleNode = (
      <span className="inline-flex min-w-0 items-center gap-1">
        <span className="truncate">{senderLabel}</span>
        <ArrowRight aria-hidden="true" className="size-3 shrink-0 opacity-70" />
        <span className="truncate">{recipientLabel}</span>
      </span>
    )
  } else {
    titleNode = t('local_agents.session_message')
  }

  return (
    <IncomingAgentMessage
      disclosureKey={`subagent-message:${partId}`}
      defaultExpanded={false}
      data-testid="subagent-session-message"
      title={titleNode}
      previewText={previewText}
      action={
        openAgentToolFlow && linkedSubagent
          ? {
              label: t('message.tools.subagentControl.openSubagent'),
              onClick: () => openAgentToolFlow({ toolCallId: linkedSubagent.toolCallId, title: linkedSubagent.title })
            }
          : undefined
      }>
      {children}
    </IncomingAgentMessage>
  )
}

import { ArrowRight, ArrowUpRight, MessageSquare } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { Separator } from '@cherrystudio/ui'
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
    const cleaned = trimmed
      .replace(/^(?:#{1,6}\s+|>\s+|[-*+]\s+)/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/`+([^`]*)`+/g, '$1')
      .replace(/(\*\*|__)(.*?)\1/g, '$2')
      .trim()
    if (cleaned) return cleaned
  }
  return undefined
}

function CollapsedPreview({ text, className }: { text?: string; className?: string }) {
  const { isExpanded } = useMessageDisclosure()
  if (isExpanded || !text) return null
  return <span className={cn('min-w-0 flex-1 truncate text-xs text-muted-foreground/75', className)}>{text}</span>
}

export interface IncomingAgentMessageAction {
  label: string
  ariaLabel?: string
  ariaDescription?: string
  onClick: () => void
}

export interface IncomingAgentMessageTitleAction {
  ariaLabel?: string
  ariaDescription?: string
  title?: string
  onClick: () => void
}

export interface IncomingAgentMessageProps {
  disclosureKey: string
  messageId?: string
  defaultExpanded?: boolean
  variant?: 'default' | 'timeline'
  title: React.ReactNode
  titleAction?: IncomingAgentMessageTitleAction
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
  variant = 'default',
  title,
  titleAction,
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
  const timeline = variant === 'timeline'
  const triggerClassName = timeline ? 'min-w-0' : 'min-w-0 flex-1'
  const titleClassName = timeline
    ? 'min-w-0 max-w-[16rem] shrink-0 truncate font-normal'
    : 'min-w-0 max-w-[60%] shrink-0 truncate font-normal'
  const previewClassName = timeline ? 'max-w-[18rem] flex-none shrink' : undefined

  const header = (
    <MessageDisclosure.Header className={timeline ? 'min-w-0 max-w-[min(42rem,85%)] shrink-0' : 'w-full'}>
      {titleAction ? (
        <>
          <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          <button
            type="button"
            aria-label={titleAction.ariaLabel}
            aria-description={titleAction.ariaDescription}
            title={titleAction.title}
            onClick={titleAction.onClick}
            className="min-w-0 max-w-[16rem] shrink-0 truncate rounded-md py-0.5 text-left text-[13px] font-normal text-foreground transition-colors hover:text-link hover:underline focus-visible:bg-accent/50 focus-visible:outline-hidden">
            {title}
          </button>
          {badge}
          <MessageDisclosure.Trigger className={triggerClassName}>
            <CollapsedPreview text={previewText} className={previewClassName} />
          </MessageDisclosure.Trigger>
        </>
      ) : (
        <MessageDisclosure.Trigger className={triggerClassName}>
          <MessageSquare aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          <span className={titleClassName}>{title}</span>
          {badge}
          <CollapsedPreview text={previewText} className={previewClassName} />
        </MessageDisclosure.Trigger>
      )}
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
  )

  return (
    <MessageDisclosure.Root
      disclosureKey={disclosureKey}
      messageId={messageId}
      defaultExpanded={defaultExpanded}
      expandInCapture
      data-testid={testId}>
      {timeline ? (
        <div className="my-3 flex w-full items-center gap-2 text-xs text-muted-foreground">
          <Separator
            aria-hidden="true"
            role="presentation"
            className="h-0 min-w-6 flex-1 border-t border-dashed border-border-subtle bg-transparent"
          />
          {header}
          <Separator
            aria-hidden="true"
            role="presentation"
            className="h-0 min-w-6 flex-1 border-t border-dashed border-border-subtle bg-transparent"
          />
        </div>
      ) : (
        header
      )}
      <MessageDisclosure.Content
        className={cn(
          timeline
            ? 'mx-auto mb-2 w-full max-w-[min(48rem,100%)] rounded-xl bg-muted/60 px-4 py-3 text-[13px] leading-5'
            : 'mt-1.5 w-full rounded-xl bg-muted px-4 py-3 text-[13px] leading-5',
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

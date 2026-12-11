import { ArrowUpRight, MessageSquare } from 'lucide-react'
import React from 'react'

import { cn } from '@renderer/utils/style'

import { useIsMessageCaptureMode } from './MessageCaptureModeContext'
import { MessageDisclosure, useMessageDisclosure } from './MessageDisclosure'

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

import { type KeyboardEvent, type ReactNode } from 'react'

import { cn } from '@renderer/utils/style'

import { MessageDisclosure, useMessageDisclosure } from '../../blocks/MessageDisclosure'
import { StreamingContext } from '../shared/GenericTools'
import type { ToolDisclosureItem } from '../shared/ToolDisclosure'

export function AgentToolDisclosureLabel({
  label,
  trailing,
  labelClassName,
  trailingClassName
}: {
  label: ReactNode
  trailing?: ReactNode
  labelClassName?: string
  trailingClassName?: string
}) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <div className={labelClassName ?? 'min-w-0 flex-1'}>{label}</div>
      {trailing && <div className={trailingClassName ?? 'shrink-0'}>{trailing}</div>}
    </div>
  )
}

function AgentToolDisclosureTrigger({
  canExpand,
  item,
  onOpenDetails
}: {
  canExpand: boolean
  item: ToolDisclosureItem
  onOpenDetails?: () => void
}) {
  const { isExpanded, toggle, contentId } = useMessageDisclosure()
  const isInteractive = canExpand || !!onOpenDetails

  const openOrToggle = () => {
    if (onOpenDetails) {
      onOpenDetails()
      return
    }
    if (canExpand) toggle()
  }

  const handleHeaderKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isInteractive) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    openOrToggle()
  }

  return (
    <div
      role={isInteractive ? 'button' : undefined}
      tabIndex={isInteractive ? 0 : undefined}
      aria-expanded={canExpand ? isExpanded : undefined}
      aria-controls={canExpand ? contentId : undefined}
      className={cn(
        'flex min-w-0 w-fit items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-sm leading-4 font-semibold text-foreground hover:no-underline focus-visible:bg-accent/50 disabled:pointer-events-none disabled:opacity-50',
        item.classNames?.header
      )}
      onClick={isInteractive ? openOrToggle : undefined}
      onKeyDown={handleHeaderKeyDown}>
      {item.label}
    </div>
  )
}

export function AgentToolDisclosure({
  className,
  defaultActiveKey = [],
  isStreaming = false,
  item,
  onOpenDetails,
  stateId,
  showInlineDetails = true,
  unmountOnClose = false
}: {
  className?: string
  defaultActiveKey?: string[]
  isStreaming?: boolean
  item: ToolDisclosureItem
  onOpenDetails?: () => void
  stateId?: string
  showInlineDetails?: boolean
  unmountOnClose?: boolean
}) {
  const itemKey = String(item.key)
  const canExpand = showInlineDetails && item.children !== undefined && item.children !== null

  return (
    <StreamingContext value={isStreaming}>
      <MessageDisclosure.Root
        disclosureKey={stateId ? `agent-tool:${stateId}` : undefined}
        defaultExpanded={defaultActiveKey.includes(itemKey)}
        className={cn(
          // The clip margin keeps the flush header's halo visible.
          'w-full overflow-clip rounded-[7px] border border-border bg-background [overflow-clip-margin:3px]',
          className,
          item.classNames?.item,
          item.className
        )}>
        <MessageDisclosure.Header>
          <AgentToolDisclosureTrigger canExpand={canExpand} item={item} onOpenDetails={onOpenDetails} />
          {item.extra && <div className="shrink-0">{item.extra}</div>}
        </MessageDisclosure.Header>
        {canExpand && (
          <MessageDisclosure.Content
            lazy={unmountOnClose}
            data-testid={`collapse-content-${item.key}`}
            className={cn(
              'mt-1.5 max-h-[min(32rem,60dvh)] overflow-auto rounded-xl bg-muted px-4 py-3 text-[13px] leading-5 text-muted-foreground',
              item.classNames?.body
            )}>
            {item.children}
          </MessageDisclosure.Content>
        )}
      </MessageDisclosure.Root>
    </StreamingContext>
  )
}

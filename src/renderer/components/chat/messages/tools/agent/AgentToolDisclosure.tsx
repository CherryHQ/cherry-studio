import { type KeyboardEvent, type ReactNode, useId } from 'react'

import { cn } from '@renderer/utils/style'

import { useScrollAnchor } from '../../blocks/useScrollAnchor'
import { useMessageDisclosureState } from '../../hooks/useMessageDisclosureState'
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
  const contentId = useId()
  const itemKey = String(item.key)
  const canExpand = showInlineDetails && item.children !== undefined && item.children !== null
  const isInteractive = canExpand || !!onOpenDetails
  const [isExpanded, setIsExpanded] = useMessageDisclosureState(
    stateId ? `agent-tool:${stateId}` : undefined,
    defaultActiveKey.includes(itemKey)
  )
  const { anchorRef, withScrollAnchor } = useScrollAnchor<HTMLDivElement>()
  const toggleExpanded = () => {
    if (!canExpand) return
    withScrollAnchor(() => setIsExpanded((current) => !current), { enterReadingMode: !isExpanded })
  }
  const openOrToggle = () => {
    if (onOpenDetails) {
      onOpenDetails()
      return
    }
    toggleExpanded()
  }
  const handleHeaderKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isInteractive) return
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    openOrToggle()
  }

  return (
    <StreamingContext value={isStreaming}>
      <div
        ref={anchorRef}
        className={cn(
          // The clip margin keeps the flush header's halo visible.
          'w-full overflow-clip rounded-[7px] border border-border bg-background [overflow-clip-margin:3px]',
          className,
          item.classNames?.item,
          item.className
        )}>
        <div
          role={isInteractive ? 'button' : undefined}
          tabIndex={isInteractive ? 0 : undefined}
          aria-expanded={canExpand ? isExpanded : undefined}
          aria-controls={canExpand ? contentId : undefined}
          className={cn(
            'flex w-fit items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-sm leading-4 font-semibold text-foreground hover:no-underline focus-visible:bg-accent/50 disabled:pointer-events-none disabled:opacity-50',
            item.classNames?.header
          )}
          onClick={isInteractive ? openOrToggle : undefined}
          onKeyDown={handleHeaderKeyDown}>
          {item.label}
        </div>
        {canExpand && (
          <div
            id={contentId}
            data-testid={`collapse-content-${item.key}`}
            hidden={!isExpanded}
            className={cn(
              'mt-1.5 max-h-[min(32rem,60dvh)] overflow-auto rounded-xl bg-muted px-4 py-3 text-[13px] leading-5 text-muted-foreground',
              item.classNames?.body
            )}>
            {!unmountOnClose || isExpanded ? item.children : null}
          </div>
        )}
      </div>
    </StreamingContext>
  )
}

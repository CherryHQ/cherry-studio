import { ChevronDown } from 'lucide-react'
import React, { createContext, use, useCallback, useEffect, useId, useMemo, useState } from 'react'

import { cn } from '@renderer/utils/style'

import { useMessageDisclosureState } from '../hooks/useMessageDisclosureState'
import { useIsMessageCaptureMode } from './MessageCaptureModeContext'
import { useScrollAnchor } from './useScrollAnchor'

export interface MessageDisclosureContextValue {
  isExpanded: boolean
  setExpanded: (next: boolean) => void
  toggle: () => void
  contentId: string
}

const MessageDisclosureContext = createContext<MessageDisclosureContextValue | null>(null)

export function useOptionalMessageDisclosure() {
  return use(MessageDisclosureContext)
}

export function useMessageDisclosure(): MessageDisclosureContextValue {
  const context = useOptionalMessageDisclosure()
  if (!context) {
    throw new Error('useMessageDisclosure must be used within MessageDisclosure.Root')
  }
  return context
}

interface RootProps {
  disclosureKey?: string
  messageId?: string
  defaultExpanded?: boolean
  expanded?: boolean
  expandInCapture?: boolean
  onExpandedChange?: (next: boolean) => void
  settleAfterMs?: number
  className?: string
  'data-testid'?: string
  children: React.ReactNode
}

function Root({
  disclosureKey,
  messageId,
  defaultExpanded = false,
  expanded,
  expandInCapture = false,
  onExpandedChange,
  settleAfterMs,
  className,
  'data-testid': testId,
  children
}: RootProps) {
  const contentId = useId()
  const inCaptureMode = useIsMessageCaptureMode()
  const [uncontrolledExpanded, setUncontrolledExpanded] = useMessageDisclosureState(
    disclosureKey,
    defaultExpanded,
    messageId
  )
  const isExpanded = inCaptureMode && expandInCapture ? true : (expanded ?? uncontrolledExpanded)
  const { anchorRef, withScrollAnchor } = useScrollAnchor<HTMLDivElement>()

  const setExpanded = useCallback(
    (next: boolean) => {
      withScrollAnchor(
        () => {
          if (expanded === undefined) setUncontrolledExpanded(next)
          onExpandedChange?.(next)
        },
        { settleAfterMs }
      )
    },
    [expanded, onExpandedChange, setUncontrolledExpanded, settleAfterMs, withScrollAnchor]
  )

  const toggle = useCallback(() => {
    setExpanded(!isExpanded)
  }, [isExpanded, setExpanded])

  const value = useMemo<MessageDisclosureContextValue>(
    () => ({ isExpanded, setExpanded, toggle, contentId }),
    [contentId, isExpanded, setExpanded, toggle]
  )

  return (
    <MessageDisclosureContext value={value}>
      <div data-expands-down ref={anchorRef} className={cn('w-full max-w-full', className)} data-testid={testId}>
        {children}
      </div>
    </MessageDisclosureContext>
  )
}

interface HeaderProps {
  id?: string
  className?: string
  children: React.ReactNode
}

function Header({ id, className, children }: HeaderProps) {
  return (
    <div id={id} className={cn('flex max-w-full items-center gap-1.5 select-none', className)}>
      {children}
    </div>
  )
}

interface TriggerProps {
  className?: string
  'aria-labelledby'?: string
  'data-testid'?: string
  chevron?: 'always' | 'hover' | 'none'
  expandable?: boolean
  ref?: React.Ref<HTMLButtonElement>
  children: React.ReactNode
}

function Trigger({
  ref,
  className,
  'aria-labelledby': ariaLabelledBy,
  'data-testid': testId,
  chevron = 'always',
  expandable = true,
  children
}: TriggerProps) {
  const { isExpanded, toggle, contentId } = useMessageDisclosure()

  return (
    <button
      ref={ref}
      type="button"
      aria-labelledby={ariaLabelledBy}
      aria-expanded={expandable ? isExpanded : undefined}
      aria-controls={expandable ? contentId : undefined}
      data-state={expandable ? (isExpanded ? 'open' : 'closed') : undefined}
      data-testid={testId}
      onClick={expandable ? toggle : undefined}
      className={cn(
        'group/disclosure-trigger flex min-h-7 min-w-0 max-w-full flex-initial items-center gap-1.5 rounded-md py-0.5 text-left text-[13px] text-foreground-tertiary transition-colors focus-visible:bg-accent/50',
        expandable && 'cursor-pointer hover:text-foreground',
        className
      )}>
      {children}
      {chevron === 'always' && (
        <ChevronDown
          aria-hidden="true"
          className={cn('size-3.5 shrink-0 opacity-60 transition-transform', isExpanded && 'rotate-180')}
        />
      )}
      {chevron === 'hover' && (
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'size-3.5 shrink-0 -rotate-90 opacity-0 transition-[transform,opacity] group-hover/disclosure-trigger:opacity-60 group-focus-visible/disclosure-trigger:opacity-60',
            isExpanded && 'rotate-0 opacity-60'
          )}
        />
      )}
    </button>
  )
}

interface ActionProps {
  className?: string
  'aria-label'?: string
  'aria-description'?: string
  'data-testid'?: string
  onClick?: React.MouseEventHandler<HTMLButtonElement>
  children: React.ReactNode
}

function Action({
  className,
  'aria-label': ariaLabel,
  'aria-description': ariaDescription,
  'data-testid': testId,
  onClick,
  children
}: ActionProps) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      aria-description={ariaDescription}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        'inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:bg-accent/60',
        className
      )}>
      {children}
    </button>
  )
}

interface ContentProps {
  lazy?: boolean
  deferMount?: boolean
  className?: string
  style?: React.CSSProperties
  'data-testid'?: string
  children: React.ReactNode
}

function Content({ lazy = true, deferMount = false, className, style, 'data-testid': testId, children }: ContentProps) {
  const { isExpanded, contentId } = useMessageDisclosure()
  const inCaptureMode = useIsMessageCaptureMode()
  const [deferredReady, setDeferredReady] = useState(isExpanded)

  useEffect(() => {
    if (!deferMount || inCaptureMode) return
    if (!isExpanded) {
      setDeferredReady(false)
      return
    }
    const timer = window.setTimeout(() => setDeferredReady(true), 0)
    return () => window.clearTimeout(timer)
  }, [deferMount, inCaptureMode, isExpanded])

  const shouldRender = deferMount && !inCaptureMode ? deferredReady : !lazy || isExpanded

  return (
    <div id={contentId} hidden={!isExpanded} data-testid={testId} className={className} style={style}>
      {shouldRender ? children : null}
    </div>
  )
}

export const MessageDisclosure = {
  Root,
  Header,
  Trigger,
  Action,
  Content
}

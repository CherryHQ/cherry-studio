import { SquareMenu } from 'lucide-react'
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, ScrollArea, Tooltip } from '@cherrystudio/ui'

import { AgentSessionDetailsContext, useAgentSessionDetails } from './useAgentSessionDetails'

export function AgentSessionDetailsProvider({
  sessionId,
  available,
  children
}: {
  sessionId?: string
  available: boolean
  children: ReactNode
}) {
  const [presentation, setPresentation] = useState<{
    sessionId?: string
    available: boolean
    popupOpen: boolean
  }>({
    sessionId,
    available,
    popupOpen: false
  })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const suppressCloseFocusRef = useRef(false)
  if (presentation.sessionId !== sessionId || presentation.available !== available) {
    setPresentation({ sessionId, available, popupOpen: false })
  }
  const measure = useCallback(() => {}, [])
  const dismissPopup = useCallback(() => {
    suppressCloseFocusRef.current = true
    setPresentation((previous) => (previous.popupOpen ? { ...previous, popupOpen: false } : previous))
  }, [])
  const setOpen = useCallback((open: boolean) => {
    if (open) suppressCloseFocusRef.current = false
    setPresentation((previous) => ({ ...previous, popupOpen: open }))
  }, [])
  const openDetails = useCallback(() => {
    triggerRef.current?.focus()
    suppressCloseFocusRef.current = false
    setPresentation((previous) => ({ ...previous, popupOpen: true }))
  }, [])
  const state = useMemo(
    () => ({
      mode: 'popover' as const,
      available,
      inlineOpen: false,
      popupOpen: available && presentation.popupOpen,
      triggerRef,
      suppressCloseFocusRef,
      measure,
      setOpen,
      openDetails,
      dismissPopup
    }),
    [presentation.popupOpen, available, measure, setOpen, openDetails, dismissPopup]
  )
  return (
    <AgentSessionDetailsContext value={state}>
      <Popover open={state.popupOpen} onOpenChange={setOpen}>
        {children}
      </Popover>
    </AgentSessionDetailsContext>
  )
}

export function AgentSessionDetailsToggle({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const state = useAgentSessionDetails()
  if (!state.available) return null
  const label = t('agent.right_pane.tabs.details')
  const button = (
    <Button
      ref={state.triggerRef}
      size="icon-sm"
      variant="ghost"
      aria-label={label}
      aria-expanded={state.popupOpen}
      className="text-muted-foreground aria-expanded:bg-accent aria-expanded:text-foreground">
      <SquareMenu className="size-3.5" />
    </Button>
  )
  return (
    <>
      <Tooltip content={label} placement="bottom" delay={800} asChild>
        <PopoverTrigger asChild>{button}</PopoverTrigger>
      </Tooltip>
      <PopoverContent
        align="end"
        sideOffset={8}
        collisionPadding={12}
        aria-label={label}
        className="w-72 max-w-[calc(100vw_-_24px)] overflow-hidden rounded-xl border border-border-subtle bg-popover p-0 shadow-lg"
        onInteractOutside={(event) => {
          const target = event.target as Element | null
          if (
            target?.closest(
              '[role="dialog"], [data-slot="dialog-overlay"], [data-slot="dialog-content"], [data-slot="dropdown-menu-content"], [data-slot="popover-content"]'
            )
          ) {
            event.preventDefault()
          }
        }}
        onEscapeKeyDown={(event) => {
          if (document.querySelector('[data-slot="dialog-content"], [data-slot="dropdown-menu-content"]')) {
            event.preventDefault()
          }
        }}
        onCloseAutoFocus={(event) => {
          if (state.suppressCloseFocusRef.current || !state.available || !state.triggerRef.current?.isConnected)
            event.preventDefault()
        }}>
        <ScrollArea
          className="max-h-[min(80vh,var(--radix-popover-content-available-height))]"
          viewportProps={{ className: 'overflow-x-hidden' }}
          contentProps={{ className: 'pb-2' }}>
          {children}
        </ScrollArea>
      </PopoverContent>
    </>
  )
}

export function AgentSessionDetailsLayout({ children }: { children: ReactNode; details?: ReactNode }) {
  return (
    <div data-agent-details-layout className="relative flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
    </div>
  )
}

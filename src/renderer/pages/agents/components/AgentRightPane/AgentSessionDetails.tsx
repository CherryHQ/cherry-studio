import { Info } from 'lucide-react'
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, ScrollArea } from '@cherrystudio/ui'
import { OverviewDisclosureContext } from '@renderer/components/chat/agent/useOverviewDisclosure'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { cn } from '@renderer/utils/style'

import { useOptionalSessionMcpActivity } from './SessionMcpConnectorsSection'
import { AgentSessionDetailsContext, useAgentSessionDetails } from './useAgentSessionDetails'

export function AgentSessionDetailsProvider({
  sessionId,
  available,
  showProjectGuide,
  indicator = null,
  children
}: {
  sessionId?: string
  available: boolean
  showProjectGuide?: boolean
  indicator?: 'warning' | 'active' | null
  children: ReactNode
}) {
  const [presentation, setPresentation] = useState({
    sessionId,
    available,
    overrides: {},
    popupOpen: false
  })
  const triggerRef = useRef<HTMLButtonElement>(null)
  const suppressCloseFocusRef = useRef(false)
  const sessionChanged = presentation.sessionId !== sessionId
  if (sessionChanged || presentation.available !== available) {
    setPresentation({
      sessionId,
      available,
      overrides: sessionChanged ? {} : presentation.overrides,
      popupOpen: !sessionChanged && available && presentation.popupOpen
    })
  }
  const disclosure = useMemo(
    () => ({
      overrides: presentation.overrides,
      setExpanded(id: string, expanded: boolean) {
        setPresentation((previous) => ({ ...previous, overrides: { ...previous.overrides, [id]: expanded } }))
      }
    }),
    [presentation.overrides]
  )
  const setOpen = useCallback((open: boolean) => {
    if (open) suppressCloseFocusRef.current = false
    setPresentation((previous) => (previous.popupOpen === open ? previous : { ...previous, popupOpen: open }))
  }, [])
  const dismissPopup = useCallback(() => {
    suppressCloseFocusRef.current = true
    setOpen(false)
  }, [setOpen])
  const openDetails = useCallback(() => {
    triggerRef.current?.focus()
    setOpen(true)
  }, [setOpen])
  const state = useMemo(
    () => ({
      available,
      popupOpen: available && presentation.popupOpen,
      indicator,
      showProjectGuide,
      triggerRef,
      suppressCloseFocusRef,
      setOpen,
      openDetails,
      dismissPopup
    }),
    [presentation.popupOpen, available, showProjectGuide, indicator, setOpen, openDetails, dismissPopup]
  )
  return (
    <AgentSessionDetailsContext value={state}>
      <Popover open={state.popupOpen} onOpenChange={setOpen}>
        <OverviewDisclosureContext value={disclosure}>{children}</OverviewDisclosureContext>
      </Popover>
    </AgentSessionDetailsContext>
  )
}

export function AgentSessionDetailsToggle({
  children,
  buttonClassName,
  indicator
}: {
  children: ReactNode
  buttonClassName?: string
  indicator?: 'warning' | 'active' | null
}) {
  const { t } = useTranslation()
  const state = useAgentSessionDetails()
  const minimalHome = useIsMinimalHome()
  const sessionMcpActivity = useOptionalSessionMcpActivity()
  const candidates = [indicator, state.indicator, sessionMcpActivity?.indicator]
  const effectiveIndicator: 'warning' | 'active' | null = candidates.includes('warning')
    ? 'warning'
    : candidates.includes('active')
      ? 'active'
      : null
  if (!state.available) return null
  const label = t('agent.right_pane.tabs.details')
  const button = (
    <Button
      ref={state.triggerRef}
      size={minimalHome ? 'icon-navbar' : 'icon-sm'}
      variant="ghost"
      aria-label={label}
      data-onboarding-target={state.showProjectGuide ? 'agent-project-overview' : undefined}
      className={cn(
        'relative text-muted-foreground aria-expanded:bg-accent aria-expanded:text-foreground',
        buttonClassName,
        minimalHome && '[&_svg]:!size-3.5'
      )}>
      <Info className="size-3.5" />
      {effectiveIndicator && (
        <span
          aria-hidden="true"
          data-testid="agent-details-indicator"
          className={`absolute top-1 right-1 size-1.5 rounded-full ${effectiveIndicator === 'warning' ? 'bg-warning' : 'bg-primary'}`}
        />
      )}
    </Button>
  )
  return (
    <>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={8}
        collisionPadding={12}
        aria-label={label}
        className="w-70 max-w-[calc(100vw_-_24px)] overflow-hidden p-0"
        onCloseAutoFocus={(event) => {
          if (state.suppressCloseFocusRef.current || !state.available || !state.triggerRef.current?.isConnected)
            event.preventDefault()
        }}>
        <ScrollArea
          className="max-h-[min(70vh,var(--radix-popover-content-available-height))]"
          viewportProps={{ className: 'overflow-x-hidden' }}
          contentProps={{ className: 'py-1' }}>
          {children}
        </ScrollArea>
      </PopoverContent>
    </>
  )
}

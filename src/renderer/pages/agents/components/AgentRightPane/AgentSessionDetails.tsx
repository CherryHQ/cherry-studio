import { Info } from 'lucide-react'
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverContent, PopoverTrigger, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import { cn } from '@renderer/utils/style'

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
  const [openSessionId, setOpenSessionId] = useState<string>()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const suppressCloseFocusRef = useRef(false)
  const popupOpen = available && openSessionId !== undefined && openSessionId === sessionId
  if (openSessionId !== undefined && !popupOpen) setOpenSessionId(undefined)

  const dismissPopup = useCallback(() => {
    suppressCloseFocusRef.current = true
    setOpenSessionId(undefined)
  }, [])
  const setOpen = useCallback(
    (open: boolean) => {
      if (open) suppressCloseFocusRef.current = false
      setOpenSessionId(open && available ? sessionId : undefined)
    },
    [available, sessionId]
  )
  const openDetails = useCallback(() => {
    triggerRef.current?.focus()
    setOpen(true)
  }, [setOpen])
  const state = useMemo(
    () => ({
      available,
      popupOpen,
      triggerRef,
      suppressCloseFocusRef,
      setOpen,
      openDetails,
      dismissPopup
    }),
    [available, popupOpen, setOpen, openDetails, dismissPopup]
  )
  return (
    <AgentSessionDetailsContext value={state}>
      <Popover open={popupOpen} onOpenChange={setOpen}>
        {children}
      </Popover>
    </AgentSessionDetailsContext>
  )
}

export function AgentSessionDetailsToggle({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const state = useAgentSessionDetails()
  const minimalHome = useMinimalMode()?.isHome
  if (!state.available) return null
  const label = t('agent.right_pane.tabs.details')
  const button = (
    <Button
      ref={state.triggerRef}
      size={minimalHome ? 'icon-navbar' : 'icon-sm'}
      variant="ghost"
      aria-label={label}
      className={cn(
        'text-muted-foreground aria-expanded:bg-accent aria-expanded:text-foreground',
        minimalHome && '[&_svg]:!size-3.5'
      )}>
      <Info className="size-3.5" />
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
        className="w-70 max-w-[calc(100vw_-_24px)] overflow-hidden rounded-xl p-0"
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

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { DIALOG_UNMOUNT_DELAY_MS } from '@cherrystudio/ui/utils'
import { loggerService } from '@logger'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useAgentModelFilter } from '@renderer/hooks/agent/useAgentModelFilter'
import { useAssistantApiById } from '@renderer/hooks/useAssistant'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { ResourceEditDialogTarget } from '@renderer/types/resourceCatalog'
import { isNonChatModel } from '@shared/utils/model'

import { AgentEditDialog } from './AgentEditDialog'
import { AssistantEditDialog } from './AssistantEditDialog'

type ResourceEditDialogHostProps = {
  target: ResourceEditDialogTarget | null
  onOpenChange: (open: boolean) => void
}

const logger = loggerService.withContext('ResourceEditDialogHost')

// Focus inside a menu or dialog unmounts with its surface, so it must never
// become the opener. Menu items stay presence-mounted through the exit
// animation while the deferred edit action already opens the dialog.
function isTransientFocusTarget(element: HTMLElement): boolean {
  return Boolean(
    element.closest(
      '[data-slot="dialog-content"],[data-slot="dropdown-menu-content"],[data-slot="dropdown-menu-sub-content"],[data-slot="context-menu-content"],[data-slot="context-menu-sub-content"],[role="menu"],[role="menuitem"]'
    )
  )
}

export function ResourceEditDialogHost({ target, onOpenChange }: ResourceEditDialogHostProps) {
  const [open, setOpen] = useState(target !== null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  // Last focus outside transient surfaces (e.g. the More trigger before its
  // menu opened). Opener fallback when the dialog opens from a menu.
  const lastStableFocusRef = useRef<HTMLElement | null>(null)

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current === null) return

    clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }, [])

  // A fresh target object represents a distinct open request, even when its fields match.
  // Layout effect on purpose: Radix FocusScope moves focus into the dialog in
  // a passive effect, so a passive capture here would already see the dialog
  // content focused (fresh host mount) and lose the opener. Layout effects
  // run first, while focus is still on the opener.
  useLayoutEffect(() => {
    clearCloseTimer()
    setOpen(target !== null)
    if (target && typeof document !== 'undefined') {
      const active = document.activeElement
      if (active instanceof HTMLElement && !isTransientFocusTarget(active)) {
        openerRef.current = active
      } else {
        // Menu-opened: the focused item belongs to the still-mounted exiting
        // menu and unmounts right after. Keep the pre-menu focus instead.
        const stable = lastStableFocusRef.current
        openerRef.current = stable && stable.isConnected ? stable : null
      }
    }
  }, [clearCloseTimer, target])

  useEffect(() => clearCloseTimer, [clearCloseTimer])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const onFocusIn = (event: FocusEvent) => {
      const focusTarget = event.target
      if (focusTarget instanceof HTMLElement && !isTransientFocusTarget(focusTarget)) {
        lastStableFocusRef.current = focusTarget
      }
    }
    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])

  // Radix returns focus to the opener on close, but the sidebar "More" menu
  // indirection (menu close -> rAF -> dialog open) can leave it on <body>.
  // If close leaves focus on <body>, put it back on the opener.
  //
  // The dialog content stays mounted through the shared exit delay, so a
  // next-frame check would still see dialog-internal focus, give up and clear
  // the opener — and Radix's own close handling then focuses <body> with no
  // trigger to return to. Wait until our own unmount has landed instead, then
  // restore only if focus was actually dropped (never steal a deliberate
  // target the user or Radix placed meanwhile).
  useEffect(() => {
    if (open || !openerRef.current) return
    const opener = openerRef.current
    const timer = setTimeout(() => {
      if (openerRef.current !== opener) return
      openerRef.current = null
      if (typeof document !== 'undefined' && document.activeElement === document.body && opener.isConnected) {
        opener.focus({ preventScroll: true })
      }
    }, DIALOG_UNMOUNT_DELAY_MS + 50)
    return () => clearTimeout(timer)
  }, [open])

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      clearCloseTimer()
      setOpen(nextOpen)

      if (nextOpen) {
        onOpenChange(true)
        return
      }

      // Keep the target mounted until the shared close delay expires.
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null
        onOpenChange(false)
      }, DIALOG_UNMOUNT_DELAY_MS)
    },
    [clearCloseTimer, onOpenChange]
  )

  const handleOpenSettings = useCallback(
    (id: string) => {
      clearCloseTimer()
      openerRef.current = null
      setOpen(false)
      // Navigation hides this host and cancels its delayed dialog cleanup.
      onOpenChange(false)
      openRoute('/settings/local-agents', { id })
    },
    [clearCloseTimer, onOpenChange]
  )

  if (target?.kind === 'assistant') {
    return <AssistantEditDialogHost target={target} open={open} onOpenChange={handleOpenChange} />
  }

  if (target?.kind === 'agent') {
    return (
      <AgentEditDialogHost
        target={target}
        open={open}
        onOpenChange={handleOpenChange}
        onOpenSettings={handleOpenSettings}
      />
    )
  }

  return null
}

function AssistantEditDialogHost({
  target,
  open,
  onOpenChange
}: ResourceEditDialogHostProps & {
  target: Extract<ResourceEditDialogTarget, { kind: 'assistant' }>
  open: boolean
}) {
  const { t } = useTranslation()
  const { assistant, error } = useAssistantApiById(target.id)
  const assistantModelFilter = useCallback<ModelSelectorFilter>((model) => !isNonChatModel(model), [])

  useEffect(() => {
    if (!error) return

    logger.error('Failed to load assistant for edit dialog', error, { id: target.id })
    toast.error(t('common.error'))
  }, [error, t, target.id])

  return (
    <AssistantEditDialog
      open={open}
      resource={assistant ?? null}
      onOpenChange={onOpenChange}
      modelFilter={assistantModelFilter}
      initialTab={target.initialTab}
    />
  )
}

function AgentEditDialogHost({
  target,
  open,
  onOpenChange,
  onOpenSettings
}: ResourceEditDialogHostProps & {
  target: Extract<ResourceEditDialogTarget, { kind: 'agent' }>
  open: boolean
  onOpenSettings: (id: string) => void
}) {
  const { t } = useTranslation()
  const { agent, error } = useAgent(target.id)
  const modelFilter = useAgentModelFilter(agent?.type)
  useEffect(() => {
    if (open && agent?.type === 'local') {
      onOpenSettings(agent.id)
    }
  }, [agent?.id, agent?.type, open, onOpenSettings])

  useEffect(() => {
    if (!error) return

    logger.error('Failed to load agent for edit dialog', error, { id: target.id })
    toast.error(t('common.error'))
  }, [error, t, target.id])

  if (agent?.type === 'local') return null
  return (
    <AgentEditDialog
      open={open}
      resource={agent ?? null}
      onOpenChange={onOpenChange}
      modelFilter={modelFilter}
      initialTab={target.initialTab}
      sessionId={target.sessionId}
    />
  )
}

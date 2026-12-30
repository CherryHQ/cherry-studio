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

const MENU_CONTENT_SELECTOR =
  '[data-slot="dropdown-menu-content"],[data-slot="dropdown-menu-sub-content"],[data-slot="context-menu-content"],[data-slot="context-menu-sub-content"]'

// Radix labels menu content by its trigger id, so the pre-menu control is
// recoverable from the still-mounted exiting menu even when this host only
// mounted after the menu item was chosen (conditional/lazy hosts).
function resolveMenuTrigger(active: HTMLElement): HTMLElement | null {
  let content = active.closest(MENU_CONTENT_SELECTOR)
  // Submenu content nests in the root content; the root names the pre-menu trigger.
  while (content?.parentElement) {
    const outer = content.parentElement.closest(MENU_CONTENT_SELECTOR)
    if (!outer || outer === content) break
    content = outer
  }
  const triggerId = content?.getAttribute('aria-labelledby')?.trim().split(/\s+/)[0]
  if (!triggerId) return null
  const trigger = document.getElementById(triggerId)
  return trigger instanceof HTMLElement && !isTransientFocusTarget(trigger) ? trigger : null
}

// Conditional hosts unmount the moment the parent clears the target, which
// would cancel the in-effect restore timer. This module-level timer outlives
// the host and only fires if focus was actually dropped on <body>.
let scheduledRestoreTimer: ReturnType<typeof setTimeout> | null = null
let scheduledRestoreOpener: HTMLElement | null = null

function cancelScheduledRestore(): void {
  if (scheduledRestoreTimer !== null) clearTimeout(scheduledRestoreTimer)
  scheduledRestoreTimer = null
  scheduledRestoreOpener = null
}

function scheduleRestoreAfterUnmount(opener: HTMLElement): void {
  cancelScheduledRestore()
  scheduledRestoreOpener = opener
  scheduledRestoreTimer = setTimeout(() => {
    scheduledRestoreTimer = null
    const restored = scheduledRestoreOpener === opener ? opener : null
    scheduledRestoreOpener = null
    if (restored?.isConnected && document.activeElement === document.body) {
      restored.focus({ preventScroll: true })
    }
  }, 50)
}

export function ResourceEditDialogHost({ target, onOpenChange }: ResourceEditDialogHostProps) {
  const [open, setOpen] = useState(target !== null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingCloseRef = useRef(false)
  const onOpenChangeRef = useRef(onOpenChange)
  const openerRef = useRef<HTMLElement | null>(null)
  // Last focus outside transient surfaces (e.g. the More trigger before its
  // menu opened). Opener fallback when the dialog opens from a menu.
  const lastStableFocusRef = useRef<HTMLElement | null>(null)

  const clearCloseTimer = useCallback(() => {
    pendingCloseRef.current = false
    if (closeTimerRef.current === null) return

    clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }, [])

  const flushPendingClose = useCallback(() => {
    if (!pendingCloseRef.current) return

    pendingCloseRef.current = false
    clearCloseTimer()
    openerRef.current = null
    onOpenChangeRef.current(false)
  }, [clearCloseTimer])

  useEffect(() => {
    onOpenChangeRef.current = onOpenChange
  })

  // A fresh target object represents a distinct open request, even when its fields match.
  // Layout effect on purpose: Radix FocusScope moves focus into the dialog in
  // a passive effect, so a passive capture here would already see the dialog
  // content focused (fresh host mount) and lose the opener. Layout effects
  // run first, while focus is still on the opener.
  useLayoutEffect(() => {
    clearCloseTimer()
    setOpen(target !== null)
    if (target && typeof document !== 'undefined') {
      cancelScheduledRestore()
      const active = document.activeElement
      if (active instanceof HTMLElement && active !== document.body && !isTransientFocusTarget(active)) {
        openerRef.current = active
      } else {
        // Menu-opened: resolve the trigger from the exiting menu, else keep
        // the last stable focus recorded while this host was mounted.
        const stable = lastStableFocusRef.current
        openerRef.current =
          resolveMenuTrigger(active instanceof HTMLElement ? active : document.body) ??
          (stable && stable.isConnected ? stable : null)
      }
    }
  }, [clearCloseTimer, target])

  // Hiding or unmounting this host cancels the delayed clear's timer, so flush
  // it here; otherwise the retained target would reopen the dialog on reveal.
  useEffect(() => () => flushPendingClose(), [flushPendingClose])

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
    return () => {
      clearTimeout(timer)
      // A conditional host unmounts with the dialog here; hand the pending
      // restore to the module timer so it still lands after the unmount.
      if (openerRef.current === opener) scheduleRestoreAfterUnmount(opener)
    }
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
      pendingCloseRef.current = true
      closeTimerRef.current = setTimeout(() => {
        pendingCloseRef.current = false
        closeTimerRef.current = null
        onOpenChange(false)
      }, DIALOG_UNMOUNT_DELAY_MS)
    },
    [clearCloseTimer, onOpenChange]
  )

  // Navigation hides this host and cancels its delayed dialog cleanup, so
  // dialogs that navigate to Settings clear the owning target synchronously.
  const handleCloseForNavigation = useCallback(() => {
    clearCloseTimer()
    openerRef.current = null
    setOpen(false)
    onOpenChange(false)
  }, [clearCloseTimer, onOpenChange])

  const handleOpenSettings = useCallback(
    (id: string) => {
      handleCloseForNavigation()
      openRoute('/settings/local-agents', { id })
    },
    [handleCloseForNavigation]
  )

  if (target?.kind === 'assistant') {
    return (
      <AssistantEditDialogHost
        target={target}
        open={open}
        onOpenChange={handleOpenChange}
        onCloseForNavigation={handleCloseForNavigation}
      />
    )
  }

  if (target?.kind === 'agent') {
    return (
      <AgentEditDialogHost
        target={target}
        open={open}
        onOpenChange={handleOpenChange}
        onCloseForNavigation={handleCloseForNavigation}
        onOpenSettings={handleOpenSettings}
      />
    )
  }

  return null
}

function AssistantEditDialogHost({
  target,
  open,
  onOpenChange,
  onCloseForNavigation
}: ResourceEditDialogHostProps & {
  target: Extract<ResourceEditDialogTarget, { kind: 'assistant' }>
  open: boolean
  onCloseForNavigation: () => void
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
      onCloseForNavigation={onCloseForNavigation}
      modelFilter={assistantModelFilter}
      initialTab={target.initialTab}
    />
  )
}

function AgentEditDialogHost({
  target,
  open,
  onOpenChange,
  onCloseForNavigation,
  onOpenSettings
}: ResourceEditDialogHostProps & {
  target: Extract<ResourceEditDialogTarget, { kind: 'agent' }>
  open: boolean
  onCloseForNavigation: () => void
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
      onCloseForNavigation={onCloseForNavigation}
      modelFilter={modelFilter}
      initialTab={target.initialTab}
      sessionId={target.sessionId}
    />
  )
}

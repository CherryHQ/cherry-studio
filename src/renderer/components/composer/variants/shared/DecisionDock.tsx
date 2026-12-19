import { ChevronDown, ChevronUp } from 'lucide-react'
import { type ComponentProps, type ReactNode, use, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { CommandFocusHostContext } from '@renderer/hooks/command'
import {
  TabRouteActiveContext,
  TabRouteReadyContext,
  useCurrentTabId,
  useOptionalTabsContext
} from '@renderer/hooks/tab'
import { useLatest } from '@renderer/hooks/useLatest'

import { DecisionToolbarRefContext, useComposerLayerActive } from '../../ComposerContext'
import { ComposerSurfaceFrame, ComposerTextInput } from '../../ComposerSurfaceFrame'

type DecisionDockProps = {
  title: ReactNode
  navigation?: ReactNode
  close?: ReactNode
  onOptionShortcut?: (index: number) => boolean | void
  children: ReactNode
  input?: ComponentProps<'textarea'>
  actions: ReactNode
  maxHeight?: number | null
}

function isEditableEvent(event: KeyboardEvent): boolean {
  for (const node of event.composedPath()) {
    if (!(node instanceof HTMLElement)) continue
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName)) return true
    const editable = node.getAttribute('contenteditable')
    if (editable === 'false') return false
    if (
      node.isContentEditable ||
      editable === '' ||
      editable === 'true' ||
      editable === 'plaintext-only' ||
      node.getAttribute('role') === 'textbox'
    )
      return true
  }
  return false
}

export function DecisionDock({
  title,
  navigation,
  close,
  onOptionShortcut,
  children,
  input,
  actions,
  maxHeight
}: DecisionDockProps) {
  const { t } = useTranslation()
  const [collapsed, setCollapsed] = useState(false)
  const toolbarRef = use(DecisionToolbarRefContext)
  const dockRef = useRef<HTMLDivElement>(null)
  const onOptionShortcutRef = useLatest(onOptionShortcut)
  const commandFocusHost = use(CommandFocusHostContext)
  const layerActive = useComposerLayerActive()
  const currentTabId = useCurrentTabId()
  const tabsContext = useOptionalTabsContext()
  const isRouteActive = use(TabRouteActiveContext)
  const isRouteReady = use(TabRouteReadyContext)
  const tabActive =
    isRouteActive && isRouteReady && (!currentTabId || !tabsContext || currentTabId === tabsContext.activeTabId)
  const shortcutEnabled = Boolean(onOptionShortcut) && !collapsed && layerActive && tabActive

  useEffect(() => {
    if (!shortcutEnabled) return
    const ownerDocument = dockRef.current?.ownerDocument ?? document
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      const digit = /^Digit([1-9])$/.exec(event.code)?.[1]
      if (!digit || isEditableEvent(event)) return

      const dock = dockRef.current
      if (!dock?.isConnected || dock.closest('[inert], [hidden], [aria-hidden="true"]')) return
      if (commandFocusHost) {
        const scope = commandFocusHost.registry.resolve(event, commandFocusHost.rootScope)
        if (scope.options.boundary && !scope.options.element()?.contains(dock)) return
      }
      if (event.target instanceof Element) {
        const dialog = event.target.closest('[role="dialog"], [role="alertdialog"]')
        if (dialog && !dialog.contains(dock)) return
      }

      const selectOption = onOptionShortcutRef.current
      if (!selectOption || selectOption(Number(digit) - 1) === false) return
      // Handle visible choices after local controls but before window-level tab and sidebar shortcuts.
      event.preventDefault()
      event.stopPropagation()
    }
    ownerDocument.addEventListener('keydown', handleKeyDown)
    return () => ownerDocument.removeEventListener('keydown', handleKeyDown)
  }, [shortcutEnabled, commandFocusHost, onOptionShortcutRef])

  const Toggle = collapsed ? ChevronUp : ChevronDown
  return (
    <div
      ref={dockRef}
      data-composer-decision=""
      className="flex min-h-0 min-w-0 flex-col"
      style={{ maxHeight: maxHeight ?? '75vh' }}>
      <div className="mx-4 -mb-4 flex min-h-0 flex-col rounded-t-2xl border border-border bg-composer-surface p-1 pb-4">
        <div className="flex min-h-9 shrink-0 items-center gap-1 rounded-xl bg-muted px-2 text-muted-foreground text-xs">
          <div className="flex min-w-0 flex-1 items-center gap-2 pl-1">{title}</div>
          {navigation}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-expanded={!collapsed}
            aria-label={t(collapsed ? 'common.expand' : 'common.collapse')}
            onClick={() => setCollapsed(!collapsed)}>
            <Toggle className="size-4" />
          </Button>
          {close}
        </div>
        <div hidden={collapsed} className="min-h-0 overflow-y-auto overscroll-contain px-3 py-2.5">
          {children}
        </div>
      </div>
      <ComposerSurfaceFrame className="shrink-0 pt-2">
        {input && <ComposerTextInput fontSize={14} className="max-h-32 overflow-y-auto" {...input} />}
        <div
          data-ui="part:composer-actions"
          data-composer-actions=""
          data-composer-toolbar=""
          className="flex min-h-10 min-w-0 flex-wrap items-center justify-end gap-2 px-2 py-1.25">
          <div
            ref={toolbarRef}
            inert
            aria-disabled="true"
            className="pointer-events-none flex min-w-0 flex-1 items-center gap-2 opacity-60 grayscale empty:hidden"
          />
          {actions}
        </div>
      </ComposerSurfaceFrame>
    </div>
  )
}

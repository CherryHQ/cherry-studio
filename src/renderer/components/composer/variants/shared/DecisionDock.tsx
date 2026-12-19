import { ChevronDown, ChevronUp } from 'lucide-react'
import { type ComponentProps, type ReactNode, use, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'

import { DecisionToolbarRefContext, useComposerLayerActive } from '../../ComposerContext'
import { ComposerSurfaceFrame, ComposerTextInput } from '../../ComposerSurfaceFrame'

type DecisionDockProps = {
  title: ReactNode
  navigation?: ReactNode
  close?: ReactNode
  onOptionShortcut?: (index: number) => boolean
  conversationShortcuts?: boolean
  children: ReactNode
  input?: ComponentProps<'textarea'>
  actions: ReactNode
  maxHeight?: number | null
}

export function DecisionDock({
  title,
  navigation,
  close,
  onOptionShortcut,
  conversationShortcuts,
  children,
  input,
  actions,
  maxHeight
}: DecisionDockProps) {
  const { t } = useTranslation()
  const [collapsed, setCollapsed] = useState(false)
  const toolbarRef = use(DecisionToolbarRefContext)
  const dockRef = useRef<HTMLDivElement>(null)
  const layerActive = useComposerLayerActive()

  useEffect(() => {
    const dock = dockRef.current
    if (!dock || !onOptionShortcut || collapsed || !layerActive) return

    const handleKeyDown = (event: Event) => {
      if (!(event instanceof KeyboardEvent)) return
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.repeat || event.defaultPrevented || event.isComposing) return
      const digit = /^Digit([1-9])$/.exec(event.code)?.[1]
      const target = event.composedPath()[0]
      if (!digit || !(target instanceof Element) || dock.closest('[inert]')) return
      if (
        target.closest('input, textarea, select') ||
        (target instanceof HTMLElement && target.isContentEditable) ||
        target
          .closest('[contenteditable]')
          ?.matches('[contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i]')
      )
        return
      if (!dock.contains(target) && target.closest('[data-composer-decision], [role="dialog"], [role="menu"]')) return
      if (!onOptionShortcut(Number(digit) - 1)) return
      event.preventDefault()
      // The window command handler also uses Alt+number for tab navigation on some platforms.
      event.stopPropagation()
    }

    const shortcutTarget = conversationShortcuts ? dock.ownerDocument : dock
    shortcutTarget.addEventListener('keydown', handleKeyDown)
    return () => shortcutTarget.removeEventListener('keydown', handleKeyDown)
  }, [collapsed, conversationShortcuts, layerActive, onOptionShortcut])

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

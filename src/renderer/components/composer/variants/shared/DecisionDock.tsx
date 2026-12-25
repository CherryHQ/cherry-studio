import { ChevronDown, ChevronUp } from 'lucide-react'
import { type ComponentProps, type ReactNode, use, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea, Textarea } from '@cherrystudio/ui'
import { CommandFocusHostContext } from '@renderer/hooks/command'
import { TabRouteActiveContext, TabRouteReadyContext } from '@renderer/hooks/tab'
import { cn } from '@renderer/utils/style'

import { DecisionToolbarRefContext, useComposerLayerActive } from '../../ComposerContext'
import { ComposerSurfaceFrame, ComposerTextInput } from '../../ComposerSurfaceFrame'

type DecisionDockProps = {
  title: ReactNode
  navigation?: ReactNode
  close?: ReactNode
  onOptionShortcut?: (index: number) => boolean
  onPermissionShortcut?: (key: 'Enter' | 'Escape') => boolean
  conversationShortcuts?: boolean
  children: ReactNode
  input?: ComponentProps<'textarea'>
  actions: ReactNode
  maxHeight?: number | null
  embedded?: boolean
}

export function DecisionDock({
  title,
  navigation,
  close,
  onOptionShortcut,
  conversationShortcuts,
  onPermissionShortcut,
  children,
  input,
  actions,
  maxHeight,
  embedded
}: DecisionDockProps) {
  const { t } = useTranslation()
  const [collapsed, setCollapsed] = useState(false)
  const toolbarRef = use(DecisionToolbarRefContext)
  const dockRef = useRef<HTMLDivElement>(null)
  const commandHost = use(CommandFocusHostContext)
  const active = useComposerLayerActive() && use(TabRouteActiveContext) && use(TabRouteReadyContext)
  const permissionEnabled = !embedded && active && !!onPermissionShortcut

  useEffect(() => {
    const dock = dockRef.current
    if (!permissionEnabled || !dock || dock.closest('[inert], [hidden], [aria-hidden="true"]')) return
    // A selected navigation button would otherwise consume Enter when opening a pending approval.
    if (dock.ownerDocument.activeElement?.matches('[data-tab-id][data-active="true"], [aria-current="page"]')) {
      dock.focus({ preventScroll: true })
    }
  }, [permissionEnabled])

  useEffect(() => {
    const dock = dockRef.current
    if (embedded || !dock || !active || (!onPermissionShortcut && (!onOptionShortcut || collapsed))) return

    const handleKeyDown = (event: Event) => {
      if (!(event instanceof KeyboardEvent) || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.repeat || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      const digit = event.altKey && onOptionShortcut ? /^Digit([1-9])$/.exec(event.code)?.[1] : undefined
      const key = event.key
      const permission = !event.altKey && (key === 'Enter' || key === 'Escape') && onPermissionShortcut
      if (!digit && !permission) return
      if (dock.closest('[inert], [hidden], [aria-hidden="true"]')) return
      const target = event.composedPath()[0]
      if (target instanceof Element) {
        if (
          target.closest('input, textarea, select, [role="textbox"]') ||
          (target instanceof HTMLElement && target.isContentEditable) ||
          target
            .closest('[contenteditable]')
            ?.matches('[contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i]')
        )
          return
        if (
          !dock.contains(target) &&
          target.closest('[data-composer-decision], [role="dialog"], [role="alertdialog"], [role="menu"]')
        )
          return
        if (key === 'Enter' && target.closest('button, a[href], [role="button"], [role="tab"]')) return
      }
      if (commandHost) {
        const scope = commandHost.registry.resolve(event, commandHost.rootScope)
        if (scope.options.boundary && !scope.options.element()?.contains(dock)) return
      }
      if (permission) {
        if (!permission(key)) return
      } else if (!onOptionShortcut?.(Number(digit) - 1)) return
      event.preventDefault()
      // A handled option must not also switch tabs at the window level.
      event.stopPropagation()
    }

    const shortcutTarget = conversationShortcuts || onPermissionShortcut ? dock.ownerDocument : dock
    shortcutTarget.addEventListener('keydown', handleKeyDown)
    return () => shortcutTarget.removeEventListener('keydown', handleKeyDown)
  }, [active, collapsed, commandHost, conversationShortcuts, embedded, onOptionShortcut, onPermissionShortcut])

  const Toggle = collapsed ? ChevronUp : ChevronDown
  return (
    <div
      ref={dockRef}
      tabIndex={permissionEnabled ? -1 : undefined}
      data-composer-decision={embedded ? undefined : ''}
      className="flex min-h-0 min-w-0 flex-col"
      style={embedded ? undefined : { maxHeight: maxHeight ?? '75vh' }}>
      <div
        className={cn(
          'flex min-h-0 flex-col',
          embedded ? 'py-1' : 'border border-border bg-composer-surface p-1',
          embedded
            ? ''
            : input
              ? 'mx-5.5 rounded-t-2xl border-b-0 bg-linear-to-t from-black/5 to-transparent to-[10px] dark:from-black/18'
              : 'rounded-2xl'
        )}>
        <div
          className={cn(
            'flex min-h-9 shrink-0 items-center gap-1 px-2 text-muted-foreground text-xs',
            !embedded && !input && 'rounded-xl bg-muted'
          )}>
          <div className="flex min-w-0 flex-1 items-center gap-2 pl-1">{title}</div>
          {navigation}
          {!embedded && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-expanded={!collapsed}
              aria-label={t(collapsed ? 'common.expand' : 'common.collapse')}
              onClick={() => setCollapsed(!collapsed)}>
              <Toggle className="size-4" />
            </Button>
          )}
          {close}
        </div>
        {embedded ? (
          <div className="px-1 py-2">{children}</div>
        ) : (
          <ScrollArea
            hidden={collapsed}
            viewportProps={{ className: 'overscroll-contain' }}
            contentProps={{ className: 'px-3 py-2.5' }}>
            {children}
          </ScrollArea>
        )}
        {!input && (
          <div
            data-ui={embedded ? undefined : 'part:composer-actions'}
            data-composer-actions={embedded ? undefined : ''}
            className="flex min-w-0 shrink-0 justify-end px-3 pt-1 pb-2">
            {actions}
          </div>
        )}
      </div>
      {input &&
        (embedded ? (
          <div className="shrink-0 space-y-2 px-1">
            <Textarea.Input
              className="max-h-32"
              rows={2}
              {...input}
              value={input.value === undefined ? undefined : String(input.value)}
              defaultValue={input.defaultValue === undefined ? undefined : String(input.defaultValue)}
            />
            <div className="flex justify-end">{actions}</div>
          </div>
        ) : (
          <ComposerSurfaceFrame className="shrink-0 bg-composer-surface pt-2 dark:inset-shadow-[0_1px_0_rgb(255_255_255/4%)]">
            <ComposerTextInput fontSize={14} className="max-h-32 overflow-y-auto" {...input} />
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
        ))}
    </div>
  )
}

type CollapsibleDecisionCardProps = {
  title: string
  icon: ReactNode
  badge?: ReactNode
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
  panelId: string
  bodyClassName?: string
  children: ReactNode
}

export function CollapsibleDecisionCard({
  title,
  icon,
  badge,
  expanded,
  onExpandedChange,
  panelId,
  bodyClassName,
  children
}: CollapsibleDecisionCardProps) {
  const { t } = useTranslation()
  const Toggle = expanded ? ChevronDown : ChevronUp
  return (
    <div className="flex min-h-0 min-w-0 flex-col rounded-2xl border border-border bg-composer-surface p-1 text-sm">
      <div className="flex min-h-9 shrink-0 items-center gap-1 rounded-xl bg-muted px-2 text-xs text-muted-foreground">
        <h3 className="flex min-w-0 flex-1 items-center gap-2 pl-1 text-sm leading-5 font-semibold text-foreground">
          <span className="inline-flex shrink-0 text-muted-foreground">{icon}</span>
          <span className="min-w-0 truncate">{title}</span>
        </h3>
        {badge}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={t(expanded ? 'common.collapse' : 'common.expand')}
          onClick={() => onExpandedChange(!expanded)}>
          <Toggle aria-hidden className="size-4" />
        </Button>
      </div>
      <div id={panelId} hidden={!expanded} className={cn('px-3 py-2.5', bodyClassName)}>
        {children}
      </div>
    </div>
  )
}

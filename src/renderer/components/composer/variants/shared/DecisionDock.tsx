import { ChevronDown, ChevronUp } from 'lucide-react'
import { type ComponentProps, type ReactNode, use, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'

import { DecisionToolbarRefContext } from '../../ComposerContext'
import { ComposerSurfaceFrame, ComposerTextInput } from '../../ComposerSurfaceFrame'

type DecisionDockProps = {
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  title: ReactNode
  navigation?: ReactNode
  close?: ReactNode
  onOptionShortcut?: (index: number) => void
  children: ReactNode
  input?: ComponentProps<'textarea'>
  actions: ReactNode
  maxHeight?: number | null
}

export function DecisionDock({
  collapsed: controlledCollapsed,
  onCollapsedChange,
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
  const [localCollapsed, setLocalCollapsed] = useState(false)
  const collapsed = controlledCollapsed ?? localCollapsed
  const toolbarRef = use(DecisionToolbarRefContext)
  const Toggle = collapsed ? ChevronUp : ChevronDown
  return (
    <div
      data-composer-decision=""
      onKeyDown={(event) => {
        if (
          !onOptionShortcut ||
          collapsed ||
          !event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.repeat ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing
        )
          return
        const digit = /^Digit([1-9])$/.exec(event.code)?.[1]
        if (!digit) return
        event.preventDefault()
        onOptionShortcut(Number(digit) - 1)
      }}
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
            onClick={() => {
              if (controlledCollapsed === undefined) setLocalCollapsed(!collapsed)
              onCollapsedChange?.(!collapsed)
            }}>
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

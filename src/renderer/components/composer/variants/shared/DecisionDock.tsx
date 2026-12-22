import { ChevronDown, ChevronUp } from 'lucide-react'
import { type ComponentProps, type ReactNode, use, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { DecisionToolbarRefContext } from '../../ComposerContext'
import { ComposerSurfaceFrame, ComposerTextInput } from '../../ComposerSurfaceFrame'

type DecisionDockProps = {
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
      <div
        className={cn(
          'flex min-h-0 flex-col border border-border bg-composer-surface p-1',
          input
            ? 'mx-5.5 rounded-t-2xl border-b-0 bg-linear-to-t from-black/5 to-transparent to-[10px] dark:from-black/18'
            : 'rounded-2xl'
        )}>
        <div
          className={cn(
            'flex min-h-9 shrink-0 items-center gap-1 px-2 text-muted-foreground text-xs',
            !input && 'rounded-xl bg-muted'
          )}>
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
        <ScrollArea
          hidden={collapsed}
          viewportProps={{ className: 'overscroll-contain' }}
          contentProps={{ className: 'px-3 py-2.5' }}>
          {children}
        </ScrollArea>
        {!input && (
          <div
            data-ui="part:composer-actions"
            data-composer-actions=""
            className="flex min-w-0 shrink-0 justify-end px-3 pt-1 pb-2">
            {actions}
          </div>
        )}
      </div>
      {input && (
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
      )}
    </div>
  )
}

import { type ReactNode, useState } from 'react'

import { cn } from '@renderer/utils/style'

import { MessageDisclosure } from '../../blocks/MessageDisclosure'

export interface ToolDisclosureItem {
  key: string
  label: ReactNode
  extra?: ReactNode
  children?: ReactNode
  className?: string
  classNames?: {
    item?: string
    header?: string
    body?: string
  }
}

interface ToolDisclosureProps {
  items: ToolDisclosureItem[]
  activeKey?: string[]
  defaultActiveKey?: string[]
  onActiveKeyChange?: (keys: string[]) => void
  className?: string
  itemClassName?: string
  triggerClassName?: string
  bodyClassName?: string
  variant?: 'default' | 'light'
}

export function ToolDisclosure({
  items,
  activeKey,
  defaultActiveKey,
  onActiveKeyChange,
  className,
  itemClassName,
  triggerClassName,
  bodyClassName,
  variant = 'default'
}: ToolDisclosureProps) {
  const isLight = variant === 'light'
  const [internalActiveKeys, setInternalActiveKeys] = useState<string[]>(defaultActiveKey ?? [])
  const currentActiveKeys = activeKey ?? internalActiveKeys

  const toggleKey = (key: string) => {
    const isOpening = !currentActiveKeys.includes(key)
    const nextActiveKeys = isOpening
      ? [...currentActiveKeys, key]
      : currentActiveKeys.filter((active) => active !== key)

    if (activeKey === undefined) {
      setInternalActiveKeys(nextActiveKeys)
    }
    onActiveKeyChange?.(nextActiveKeys)
  }

  return (
    <div
      className={cn(
        // The clip margin keeps the flush header's halo visible.
        'overflow-clip [overflow-clip-margin:3px]',
        isLight ? 'w-full bg-transparent' : 'w-full rounded-[7px] border border-border bg-background',
        className
      )}>
      {items.map((item) => {
        const isOpen = currentActiveKeys.includes(item.key)
        const canExpand = item.children !== undefined && item.children !== null

        return (
          <MessageDisclosure.Root
            key={item.key}
            expanded={isOpen}
            onExpandedChange={() => {
              if (canExpand) toggleKey(item.key)
            }}
            className={cn('border-none', itemClassName, item.classNames?.item, item.className)}>
            <MessageDisclosure.Header className="w-fit gap-0">
              <MessageDisclosure.Trigger
                chevron="none"
                expandable={canExpand}
                className={cn(
                  'min-h-0 w-fit justify-between rounded-md border-0 bg-transparent text-left focus-visible:bg-accent/50 disabled:pointer-events-none disabled:opacity-50',
                  isLight
                    ? 'min-h-7 justify-start gap-2 py-0.5 text-[13px] leading-5 font-normal text-muted-foreground hover:no-underline'
                    : 'items-center gap-4 px-2.5 py-2 text-sm leading-4 font-semibold text-foreground hover:no-underline',
                  triggerClassName,
                  item.classNames?.header
                )}>
                {item.label}
              </MessageDisclosure.Trigger>
              {item.extra}
            </MessageDisclosure.Header>
            {canExpand && (
              <MessageDisclosure.Content
                lazy
                deferMount
                data-testid={`collapse-content-${item.key}`}
                className={cn(
                  isLight
                    ? 'mt-1.5 max-h-[min(32rem,60dvh)] overflow-auto rounded-xl bg-muted px-4 py-3 text-[13px] leading-5 text-muted-foreground'
                    : 'p-2.5',
                  bodyClassName,
                  item.classNames?.body
                )}>
                {item.children}
              </MessageDisclosure.Content>
            )}
          </MessageDisclosure.Root>
        )
      })}
    </div>
  )
}

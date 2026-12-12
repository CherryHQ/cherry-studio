import { type ReactNode, useEffect, useRef } from 'react'

import { ScrollArea, Tooltip } from '@cherrystudio/ui'
import { useSlidingIndicator } from '@cherrystudio/ui/hooks'
import { cn } from '@cherrystudio/ui/lib/utils'

export interface ModelSelectorGroupRailItem {
  key: string
  label: string
  count: number
  testId: string
  icon: ReactNode
}

export interface ModelSelectorGroupRailProps {
  items: ModelSelectorGroupRailItem[]
  activeKey: string
  onSelect: (key: string) => void
  ariaLabel: string
  testId: string
  className?: string
  portalContainer?: Element | DocumentFragment | null
  footer?: ReactNode
}

const RAIL_PADDING_TOP_PX = 6
const RAIL_ITEM_STRIDE_PX = 36
const RAIL_ITEM_SIZE_PX = 32
const INDICATOR_PILL_HEIGHT_PX = 16

export function ModelSelectorGroupRail({
  items,
  activeKey,
  onSelect,
  ariaLabel,
  testId,
  className,
  portalContainer,
  footer
}: ModelSelectorGroupRailProps) {
  const itemsKey = items.map((item) => item.key).join('\0')
  const itemElementsRef = useRef<Map<string, HTMLButtonElement>>(new Map())
  const { containerRef, registerItem, indicator, animate } = useSlidingIndicator<HTMLDivElement, HTMLButtonElement>({
    axis: 'y',
    activeKey,
    itemsKey,
    getFallback: (activeIndex) => ({
      offset: RAIL_PADDING_TOP_PX + activeIndex * RAIL_ITEM_STRIDE_PX,
      size: RAIL_ITEM_SIZE_PX
    })
  })

  useEffect(() => {
    if (!activeKey) return
    const activeEl = itemElementsRef.current.get(activeKey)
    if (typeof activeEl?.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' })
    }
  }, [activeKey, itemsKey])

  const transitionClass = animate
    ? 'transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'
    : 'transition-none'

  return (
    <div
      data-testid={testId}
      role="navigation"
      aria-label={ariaLabel}
      className={cn('flex h-full shrink-0 flex-col border-border-subtle border-r', className)}>
      <ScrollArea className="min-h-0 flex-1" viewportProps={{ className: 'overflow-x-hidden' }}>
        <div ref={containerRef} className="relative flex flex-col items-center gap-1 py-1.5">
          {indicator ? (
            <>
              <span
                aria-hidden="true"
                data-testid="model-selector-group-active-backdrop"
                className={cn(
                  'pointer-events-none absolute inset-x-0 top-0 z-0 mx-auto size-8 rounded-lg bg-accent will-change-transform',
                  transitionClass
                )}
                style={{ transform: `translateY(${indicator.offset}px)` }}
              />
              <span
                aria-hidden="true"
                data-testid="model-selector-group-indicator"
                className={cn(
                  'pointer-events-none absolute top-0 left-0.5 z-0 block h-4 w-0.5 rounded-full bg-primary will-change-transform',
                  transitionClass
                )}
                style={{
                  transform: `translateY(${indicator.offset + (indicator.size - INDICATOR_PILL_HEIGHT_PX) / 2}px)`
                }}
              />
            </>
          ) : null}

          {items.map((item) => {
            const isActive = item.key === activeKey

            return (
              <Tooltip
                key={item.key}
                placement="left"
                sideOffset={8}
                delay={150}
                portalContainer={portalContainer ?? undefined}
                content={
                  <span className="inline-flex items-center gap-1.5">
                    <span>{item.label}</span>
                    <span className="opacity-70 tabular-nums">{item.count}</span>
                  </span>
                }>
                <button
                  ref={(el) => {
                    registerItem(item.key, el)
                    if (el) {
                      itemElementsRef.current.set(item.key, el)
                    } else {
                      itemElementsRef.current.delete(item.key)
                    }
                  }}
                  type="button"
                  aria-label={item.label}
                  aria-pressed={isActive}
                  data-testid={item.testId}
                  onClick={() => onSelect(item.key)}
                  className={cn(
                    'relative z-10 flex size-8 cursor-pointer items-center justify-center rounded-lg transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/50',
                    isActive
                      ? 'text-accent-foreground'
                      : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                  )}>
                  {item.icon}
                </button>
              </Tooltip>
            )
          })}
        </div>
      </ScrollArea>
      {footer ? (
        <div className="flex shrink-0 flex-col items-center border-border-subtle border-t py-1.5">{footer}</div>
      ) : null}
    </div>
  )
}

import type { TFunction } from 'i18next'
import { ChevronDown, X } from 'lucide-react'
import {
  Fragment,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState
} from 'react'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { CommandContextMenu, type MenuAction, type MaybePromise } from '@renderer/components/command'

export interface RightPaneTab {
  key: string
  title: string
  path: string
  icon?: ReactNode
  status?: ReactNode
  dirty?: boolean
}

export function buildTabCloseMenuItems({
  keys,
  key,
  t,
  close,
  closeMany,
  enabled = true
}: {
  keys: readonly string[]
  key: string
  t: TFunction
  close: () => void
  closeMany: (keys: readonly string[]) => void
  enabled?: boolean
}): MenuAction[] {
  const others = keys.filter((candidate) => candidate !== key)
  const right = keys.slice(keys.indexOf(key) + 1)
  return [
    { type: 'command', id: 'resource-tab.close', label: t('tab.close'), enabled, run: close },
    {
      type: 'command',
      id: 'resource-tab.close-others',
      label: t('tab.close_others'),
      enabled: enabled && others.length > 0,
      run: () => closeMany(others)
    },
    {
      type: 'command',
      id: 'resource-tab.close-right',
      label: t('tab.close_to_right'),
      enabled: enabled && right.length > 0,
      run: () => closeMany(right)
    },
    {
      type: 'command',
      id: 'resource-tab.close-all',
      label: t('webview.tabs.close_all'),
      enabled,
      run: () => closeMany(keys)
    }
  ]
}

interface RightPaneTabsProps {
  tabs: RightPaneTab[]
  activeKey: string | null
  label?: string
  activeDirty?: boolean
  dirtyLabel?: string
  closeLabel: string | ((tab: RightPaneTab) => string)
  tabIdPrefix?: string
  panelId?: string
  triggerClassName?: string
  italicActive?: boolean
  overflowLabel: string
  dockGroup?: 'right' | 'bottom'
  onActivate: (key: string) => void
  onClose: (key: string, keyboard: boolean) => void
  onTabPointerDown?: (key: string, event: ReactPointerEvent<HTMLElement>) => void
  renderTab?: (tab: RightPaneTab, row: ReactNode) => ReactNode
  tabTooltip?: (tab: RightPaneTab) => ReactNode
  isTabTooltipDisabled?: (tab: RightPaneTab) => boolean
  getMenuItems?: (key: string) => MaybePromise<readonly MenuAction[]>
}

// Preferred tab width plus the gap; the overflow button (size-7) plus the gap.
const TAB_SLOT_PX = 116
const OVERFLOW_BUTTON_PX = 32

function preventTabMiddleClickDefault(event: ReactMouseEvent<HTMLDivElement>): boolean {
  // Portaled tooltips bubble through React even though they are outside the tab.
  if (event.button !== 1 || !event.nativeEvent.composedPath().includes(event.currentTarget)) return false
  event.preventDefault()
  return true
}

/** Keeps the active tab visible and moves overflow tabs into the menu; narrow strips may shrink the visible tab. */
export function fitPaneTabs<T extends { key: string }>(
  tabs: T[],
  activeKey: string | null,
  width: number
): { visible: T[]; hidden: T[] } {
  if (width <= 0 || tabs.length * TAB_SLOT_PX <= width) return { visible: tabs, hidden: [] }
  const capacity = Math.max(1, Math.floor((width - OVERFLOW_BUTTON_PX) / TAB_SLOT_PX))
  let visible = tabs.slice(0, capacity)
  const active = tabs.find((tab) => tab.key === activeKey)
  if (active && !visible.includes(active)) visible = [...visible.slice(0, capacity - 1), active]
  return { visible, hidden: tabs.filter((tab) => !visible.includes(tab)) }
}

export function RightPaneTabs({
  tabs,
  activeKey,
  label,
  activeDirty,
  dirtyLabel,
  closeLabel,
  tabIdPrefix,
  panelId,
  triggerClassName,
  italicActive = false,
  overflowLabel,
  dockGroup,
  onActivate,
  onClose,
  onTabPointerDown,
  renderTab,
  tabTooltip,
  isTabTooltipDisabled,
  getMenuItems
}: RightPaneTabsProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    setWidth(root.getBoundingClientRect().width)
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(root)
    return () => observer.disconnect()
  }, [])
  const { visible, hidden } = fitPaneTabs(tabs, activeKey, width)

  return (
    <Tabs
      ref={rootRef}
      variant="underline"
      value={activeKey ?? ''}
      onValueChange={onActivate}
      className="min-w-0 flex-1 flex-row items-center gap-1">
      <TabsList aria-label={label} className="min-w-0 flex-1 gap-1 overflow-hidden">
        {visible.map((tab) => {
          const active = tab.key === activeKey
          const tooltipContent = tabTooltip?.(tab)
          const showDirty = Boolean(tab.dirty || (active && activeDirty))
          const trigger = (
            <TabsTrigger
              id={tabIdPrefix ? `${tabIdPrefix}-${tab.key}` : undefined}
              aria-controls={tab.key === activeKey ? panelId : undefined}
              value={tab.key}
              title={tooltipContent ? undefined : tab.path}
              onKeyDown={(event) => {
                if (event.key === 'Delete' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  onClose(tab.key, true)
                }
              }}
              // Start-aligned with a truncating span: the shared trigger centres flex content, which clips both ends.
              className={cn(
                'min-w-0 flex-1 justify-start p-0 text-inherit data-[state=active]:text-inherit data-[state=active]:after:bg-transparent',
                triggerClassName
              )}>
              {tab.icon}
              <span className={cn('truncate', active && italicActive && 'pr-0.5 italic')}>{tab.title}</span>
              {tab.status}
            </TabsTrigger>
          )
          const row = (
            // The close button cannot nest inside the trigger button, so the row carries the tab surface.
            <div
              key={tab.key}
              data-workbench-tab-key={tab.key}
              data-workbench-dock-group={dockGroup}
              data-workbench-tab-active={active ? 'true' : 'false'}
              onPointerDown={(event) => {
                if (event.target instanceof Element && event.target.closest('[data-tab-close]')) return
                onTabPointerDown?.(tab.key, event)
              }}
              onMouseDown={preventTabMiddleClickDefault}
              onMouseUp={preventTabMiddleClickDefault}
              onAuxClick={(event) => {
                if (!preventTabMiddleClickDefault(event)) return
                event.stopPropagation()
                onClose(tab.key, false)
              }}
              className={cn(
                'flex h-7 min-w-0 items-center gap-1 rounded-md pr-1 pl-2 text-sm transition-[color,background-color] [-webkit-app-region:no-drag]',
                visible.length === 1 ? 'max-w-60 flex-initial' : 'max-w-48 flex-1 basis-28',
                active
                  ? 'bg-resource-list-row-selected text-resource-list-row-selected-foreground'
                  : 'text-muted-foreground hover:bg-resource-list-row-hover hover:text-foreground'
              )}>
              {tooltipContent ? (
                <Tooltip
                  content={tooltipContent}
                  placement="bottom"
                  delay={400}
                  isDisabled={isTabTooltipDisabled?.(tab)}
                  asChild>
                  {trigger}
                </Tooltip>
              ) : (
                trigger
              )}
              {showDirty ? (
                <span
                  className="size-1.5 shrink-0 rounded-full bg-warning"
                  aria-label={dirtyLabel}
                  title={dirtyLabel}
                />
              ) : null}
              <button
                type="button"
                data-tab-close="true"
                aria-label={typeof closeLabel === 'function' ? closeLabel(tab) : `${closeLabel} ${tab.title}`}
                className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={(event) => onClose(tab.key, event.detail === 0)}>
                <X size={12} />
              </button>
            </div>
          )
          const withMenu = getMenuItems ? (
            <CommandContextMenu
              key={tab.key}
              location="resource.context"
              resolveContributions={() => getMenuItems(tab.key)}>
              {row}
            </CommandContextMenu>
          ) : (
            row
          )
          return renderTab ? <Fragment key={tab.key}>{renderTab(tab, withMenu)}</Fragment> : withMenu
        })}
      </TabsList>
      {hidden.length ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label={overflowLabel}>
              <ChevronDown size={14} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-80 w-64 overflow-y-auto">
            {hidden.map((tab) => {
              const item = (
                <DropdownMenuItem key={tab.key} title={tab.path} onSelect={() => onActivate(tab.key)}>
                  {tab.icon}
                  <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                  {tab.status}
                </DropdownMenuItem>
              )
              return getMenuItems ? (
                <CommandContextMenu
                  key={tab.key}
                  location="resource.context"

                  resolveContributions={() => getMenuItems(tab.key)}>
                  {item}
                </CommandContextMenu>
              ) : (
                item
              )
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </Tabs>
  )
}

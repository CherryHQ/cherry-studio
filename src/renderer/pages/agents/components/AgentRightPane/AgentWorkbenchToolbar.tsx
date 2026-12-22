import { MoreHorizontal, PanelBottom, PanelRight, PinOff, SlidersHorizontal } from 'lucide-react'
import { memo, type ReactNode, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuItemContent,
  ContextMenuSeparator,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  ReorderableList,
  Tooltip
} from '@cherrystudio/ui'
import { TooltipLabelWithShortcut } from '@renderer/components/command'
import { cn } from '@renderer/utils/style'

import { AgentSessionDetailsToggle } from './AgentSessionDetails'
import {
  computeToolbarPinOverflow,
  useAgentWorkbench,
  WorkbenchToolIcon,
  type WorkbenchToolItem
} from './AgentWorkbenchContext'
import { useWorkbenchShortcutLabel } from './AgentWorkbenchShortcuts'

const toolbarButtonClass = 'size-6.5 shrink-0 rounded-lg [corner-shape:superellipse(1.35)]'
const TOPBAR_LEFT_RESERVED_WIDTH = 260
const TOPBAR_FIXED_RIGHT_RESERVE = 124
const DOCK_TOGGLES_WIDTH = 56

function ToolbarPinButton({
  tool,
  onSelect,
  onUnpin,
  onCustomize
}: {
  tool: WorkbenchToolItem
  onSelect: (tool: WorkbenchToolItem) => void
  onUnpin: (toolId: string) => void
  onCustomize: () => void
}) {
  const { t } = useTranslation()
  const ariaLabel = tool.warningLabel ?? tool.label

  return (
    <ContextMenu>
      <Tooltip content={ariaLabel} placement="bottom" delay={600} asChild>
        <ContextMenuTrigger asChild>
          <Button
            size="icon-sm"
            variant={tool.isActive ? 'secondary' : 'ghost'}
            aria-label={ariaLabel}
            aria-pressed={tool.isActive}
            data-testid={`workbench-pin-${tool.id}`}
            data-active={tool.isActive ? 'true' : undefined}
            className={cn(
              toolbarButtonClass,
              'relative',
              tool.isActive
                ? 'bg-accent text-foreground'
                : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
              tool.hasWarning && !tool.isActive && 'text-warning'
            )}
            onClick={() => onSelect(tool)}>
            <WorkbenchToolIcon icon={tool.icon} pluginId={tool.descriptor.pluginId} className="size-3.5" />
            {tool.hasWarning && (
              <span
                aria-hidden="true"
                data-testid={`workbench-pin-${tool.id}-warning`}
                className="absolute top-1 right-1 size-1.5 rounded-full bg-warning"
              />
            )}
          </Button>
        </ContextMenuTrigger>
      </Tooltip>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onUnpin(tool.id)}>
          <ContextMenuItemContent icon={<PinOff className="size-3.5" />}>
            {t('agent.workbench.unpin_from_toolbar')}
          </ContextMenuItemContent>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={onCustomize}>
          <ContextMenuItemContent icon={<SlidersHorizontal className="size-3.5" />}>
            {t('agent.workbench.customize_tools')}
          </ContextMenuItemContent>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

export const AgentWorkbenchToolbar = memo(function AgentWorkbenchToolbar({
  detailsContent
}: {
  detailsContent: ReactNode
}) {
  const { t } = useTranslation()
  const {
    dockState,
    rightWorkbenchOpen,
    pinnedTools,
    openTool,
    closeGroupAndRestoreFocus,
    reorderPins,
    togglePin,
    setCustomizeOpen
  } = useAgentWorkbench()

  const toolbarRef = useRef<HTMLDivElement>(null)
  const [availablePinWidth, setAvailablePinWidth] = useState<number | null>(null)

  useLayoutEffect(() => {
    const toolbarEl = toolbarRef.current
    if (!toolbarEl) return
    const topbarEl = toolbarEl.closest('[data-conversation-shell-topbar]')
    if (!(topbarEl instanceof HTMLElement)) return

    const updateAvailableWidth = () => {
      const topbarWidth = topbarEl.getBoundingClientRect().width || topbarEl.clientWidth
      if (topbarWidth <= 0) {
        setAvailablePinWidth(null)
        return
      }
      const reserve = TOPBAR_FIXED_RIGHT_RESERVE - (rightWorkbenchOpen ? DOCK_TOGGLES_WIDTH : 0)
      setAvailablePinWidth(Math.max(0, topbarWidth - TOPBAR_LEFT_RESERVED_WIDTH - reserve))
    }

    updateAvailableWidth()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateAvailableWidth)
    observer.observe(topbarEl)
    return () => observer.disconnect()
  }, [rightWorkbenchOpen])

  const { visiblePins, overflowPins } = useMemo(
    () => computeToolbarPinOverflow(pinnedTools, availablePinWidth),
    [availablePinWidth, pinnedTools]
  )

  const handlePinSelect = useCallback(
    (tool: WorkbenchToolItem) => {
      if (tool.isActive && tool.activeGroup) {
        const bothOpen = dockState.openByGroup.right && dockState.openByGroup.bottom
        if (!bothOpen || tool.activeGroup === dockState.lastFocusedGroup) {
          closeGroupAndRestoreFocus(tool.activeGroup)
          return
        }
      }
      openTool(tool.id, { manual: true })
    },
    [
      closeGroupAndRestoreFocus,
      dockState.lastFocusedGroup,
      dockState.openByGroup.bottom,
      dockState.openByGroup.right,
      openTool
    ]
  )

  const handleReorderVisiblePins = useCallback(
    (nextVisible: WorkbenchToolItem[]) => {
      reorderPins(nextVisible.map((item) => item.id))
    },
    [reorderPins]
  )

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t('agent.workbench.toolbar_label')}
      data-testid="agent-workbench-toolbar"
      className="inline-flex h-7 shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
      {overflowPins.length > 0 && (
        <DropdownMenu>
          <Tooltip content={t('agent.workbench.more_pinned_tools')} placement="bottom" delay={600} asChild>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t('agent.workbench.more_pinned_tools')}
                data-testid="workbench-pin-overflow"
                className={cn(toolbarButtonClass, 'text-muted-foreground hover:bg-accent/70 hover:text-foreground')}>
                <MoreHorizontal className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent align="end" data-testid="workbench-pin-overflow-menu" className="min-w-44">
            {overflowPins.map((tool) => (
              <DropdownMenuItem
                key={tool.id}
                data-testid={`workbench-pin-overflow-item-${tool.id}`}
                onSelect={() => handlePinSelect(tool)}>
                <WorkbenchToolIcon
                  icon={tool.icon}
                  pluginId={tool.descriptor.pluginId}
                  className={cn('size-3.5', tool.hasWarning && 'text-warning')}
                />
                <span className="min-w-0 flex-1 truncate">{tool.label}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {visiblePins.length > 0 && (
        <div data-testid="workbench-pinned-tools" className="flex shrink-0 items-center">
          <ReorderableList
            items={[...visiblePins]}
            getId={(item) => item.id}
            direction="horizontal"
            gap={2}
            className="flex shrink-0 items-center"
            onReorder={handleReorderVisiblePins}
            renderItem={(tool) => (
              <ToolbarPinButton
                tool={tool}
                onSelect={handlePinSelect}
                onUnpin={togglePin}
                onCustomize={() => setCustomizeOpen(true)}
              />
            )}
          />
        </div>
      )}

      {pinnedTools.length > 0 && (
        <div
          aria-hidden="true"
          data-testid="agent-workbench-toolbar-divider"
          className="mx-0.5 h-4 w-px shrink-0 bg-border"
        />
      )}

      <AgentSessionDetailsToggle buttonClassName={cn(toolbarButtonClass, 'hover:bg-accent/70 hover:text-foreground')}>
        {detailsContent}
      </AgentSessionDetailsToggle>

      {!rightWorkbenchOpen && <WorkbenchDockToggles />}
    </div>
  )
})

export function WorkbenchDockToggles() {
  const { t } = useTranslation()
  const {
    dockState,
    rightWorkbenchOpen,
    isWorkbenchOpen,
    hasCleanupWarning,
    cleanupWarningLabel,
    feasibility,
    bottomToggleRef,
    workbenchToggleRef,
    toggleWorkbench
  } = useAgentWorkbench()
  const toggleLabel =
    !isWorkbenchOpen && hasCleanupWarning && cleanupWarningLabel
      ? cleanupWarningLabel
      : t('agent.workbench.toggle_label')
  const bottomShortcut = useWorkbenchShortcutLabel('agent.workbench.toggle_bottom')
  const bottomDisabled = !dockState.openByGroup.bottom && !feasibility.bottom.feasible
  const bottomLabel = t('settings.shortcuts.workbench_toggle_bottom')

  return (
    <>
      {(['bottom', 'right'] as const).map((group) => {
        const bottom = group === 'bottom'
        const Icon = bottom ? PanelBottom : PanelRight
        const open = bottom ? dockState.openByGroup.bottom : rightWorkbenchOpen
        const warning = !bottom && !isWorkbenchOpen && hasCleanupWarning
        const label = bottom ? bottomLabel : open ? t('common.close_sidebar') : toggleLabel
        const tooltip =
          bottom && bottomDisabled ? (
            t('agent.workbench.dock_unavailable_short')
          ) : bottom && bottomShortcut ? (
            <TooltipLabelWithShortcut label={label} shortcutLabel={bottomShortcut} />
          ) : (
            label
          )
        return (
          <Tooltip key={group} content={tooltip} placement="bottom" delay={600} asChild>
            <Button
              ref={bottom ? bottomToggleRef : workbenchToggleRef}
              size="icon-sm"
              variant={open ? 'secondary' : 'ghost'}
              aria-label={label}
              aria-pressed={open}
              aria-disabled={bottom && bottomDisabled}
              data-testid={bottom ? 'agent-workbench-bottom-toggle' : 'agent-workbench-toggle'}
              className={cn(
                toolbarButtonClass,
                'relative aria-disabled:opacity-50',
                open ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground',
                warning && 'text-warning'
              )}
              onClick={() => toggleWorkbench(group)}>
              <Icon className="size-3.5" />
              {warning && (
                <span
                  aria-hidden="true"
                  data-testid="agent-workbench-toggle-warning"
                  className="absolute top-1 right-1 size-1.5 rounded-full bg-warning"
                />
              )}
            </Button>
          </Tooltip>
        )
      })}
    </>
  )
}

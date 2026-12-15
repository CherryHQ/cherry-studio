import {
  ArrowLeft,
  Check,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelBottom,
  PanelBottomClose,
  PanelRight,
  RotateCcw,
  SlidersHorizontal
} from 'lucide-react'
import { type ReactNode, use, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { RightSidebarCollapseIcon } from '@renderer/components/icons/SidebarToggleIcons'
import NavbarIcon from '@renderer/components/NavbarIcon'
import { cn } from '@renderer/utils/style'

import { HeaderSlotContext } from './AgentResourceTabs'
import { useAgentWorkbench } from './AgentWorkbenchContext'
import { WORKBENCH_LAUNCHER_PANE_ID } from './agentWorkbenchModel'
import type { WorkbenchDockGroup } from './agentWorkbenchTabLayout'

export function WorkbenchHeaderTrailing({
  group = 'right',
  activeTabKey,
  canMaximize = false
}: {
  group?: WorkbenchDockGroup
  activeTabKey?: string | null
  canMaximize?: boolean
}) {
  const { t } = useTranslation()
  const {
    dockState,
    feasibility,
    moveTabToGroup,
    setCustomizeOpen,
    restoreDefaults,
    toggleGroupMaximized,
    closeGroupAndRestoreFocus
  } = useAgentWorkbench()

  const isOpen = dockState.openByGroup[group]
  const isMaximized = dockState.maximizedGroup === group
  const onLauncher = dockState.launcherGroup === group
  const canMoveActiveTab = Boolean(activeTabKey && !onLauncher)

  const rightReason =
    !feasibility.right.feasible && feasibility.right.reason === 'too_narrow'
      ? t('agent.workbench.dock_unavailable_narrow')
      : undefined
  const bottomReason =
    !feasibility.bottom.feasible && feasibility.bottom.reason === 'too_short'
      ? t('agent.workbench.dock_unavailable_short')
      : undefined

  const slot = use(HeaderSlotContext)
  const [menuOpen, setMenuOpen] = useState(false)
  const skipResourceCloseFocusRef = useRef(false)
  const extraMenu = menuOpen && !onLauncher ? (slot?.getActiveMoreMenu() ?? null) : null

  const maximizeLabel = t(isMaximized ? 'common.minimize' : 'common.maximize')
  const MaximizeIcon = isMaximized ? Minimize2 : Maximize2
  const closeLabel = t(group === 'bottom' ? 'common.close' : 'common.close_sidebar')

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <Tooltip content={t('agent.workbench.more_actions')} placement="bottom" delay={600} asChild>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('agent.workbench.more_actions')}
              data-testid={group === 'bottom' ? 'workbench-bottom-more-button' : 'workbench-more-button'}
              data-workbench-more-button={group}
              className="size-6.5 shrink-0 text-muted-foreground hover:text-foreground [-webkit-app-region:no-drag]">
              <MoreHorizontal className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent
          align="end"
          className="max-h-[70vh] w-64 overflow-y-auto"
          onCloseAutoFocus={(event) => {
            if (skipResourceCloseFocusRef.current) {
              skipResourceCloseFocusRef.current = false
              return
            }
            extraMenu?.onCloseAutoFocus?.(event)
          }}>
          {canMoveActiveTab && activeTabKey && (
            <>
              <DropdownMenuItem
                disabled={group === 'right' || !feasibility.right.feasible || isMaximized}
                data-testid={group === 'bottom' ? 'workbench-move-tab-right' : 'workbench-dock-right'}
                onSelect={() => {
                  skipResourceCloseFocusRef.current = true
                  moveTabToGroup(activeTabKey, 'right')
                }}>
                <PanelRight className="size-3.5" />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span>{t('agent.workbench.move_tab_right')}</span>
                  {rightReason && <span className="text-[11px] text-muted-foreground">{rightReason}</span>}
                </div>
                {group === 'right' && <Check className="size-3.5 text-primary" />}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={group === 'bottom' || !feasibility.bottom.feasible || isMaximized}
                data-testid={group === 'right' ? 'workbench-move-tab-bottom' : 'workbench-dock-bottom'}
                onSelect={() => {
                  skipResourceCloseFocusRef.current = true
                  moveTabToGroup(activeTabKey, 'bottom')
                }}>
                <PanelBottom className="size-3.5" />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span>{t('agent.workbench.move_tab_bottom')}</span>
                  {bottomReason && <span className="text-[11px] text-muted-foreground">{bottomReason}</span>}
                </div>
                {group === 'bottom' && <Check className="size-3.5 text-primary" />}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem
            data-testid="workbench-customize-action"
            onSelect={() => {
              skipResourceCloseFocusRef.current = true
              setCustomizeOpen(true)
            }}>
            <SlidersHorizontal className="size-3.5" />
            {t('agent.workbench.customize_tools')}
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="workbench-restore-defaults"
            onSelect={() => {
              skipResourceCloseFocusRef.current = true
              restoreDefaults()
            }}>
            <RotateCcw className="size-3.5" />
            {t('agent.workbench.restore_defaults')}
          </DropdownMenuItem>
          {extraMenu && (
            <>
              <DropdownMenuSeparator />
              {extraMenu.label && (
                <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
                  {extraMenu.label}
                </DropdownMenuLabel>
              )}
              {extraMenu.items}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
        {(canMaximize || isMaximized) && (
          <Tooltip content={maximizeLabel} delay={800}>
            <NavbarIcon
              tone="conversation"
              className="shrink-0 [&_svg]:!size-3.5"
              data-testid={group === 'bottom' ? 'workbench-bottom-maximize-button' : 'workbench-maximize-button'}
              aria-label={maximizeLabel}
              aria-pressed={isMaximized}
              onClick={() => toggleGroupMaximized(group)}>
              <MaximizeIcon />
            </NavbarIcon>
          </Tooltip>
        )}
        <Tooltip content={closeLabel} delay={800} isDisabled={!isOpen}>
          <NavbarIcon
            tone="conversation"
            data-testid={group === 'bottom' ? 'workbench-bottom-close-button' : 'workbench-close-button'}
            aria-label={closeLabel}
            onClick={() => closeGroupAndRestoreFocus(group)}>
            {group === 'bottom' ? <PanelBottomClose className="size-3.5" /> : <RightSidebarCollapseIcon />}
          </NavbarIcon>
        </Tooltip>
      </div>
    </>
  )
}

export function AgentWorkbenchHeader({
  group = 'right',
  title,
  activeTabKey,
  canMaximize
}: {
  group?: WorkbenchDockGroup
  title?: ReactNode
  activeTabKey?: string | null
  canMaximize?: boolean
}) {
  const { t } = useTranslation()
  const { hasPreviousValidToolInGroup, returnFromLauncher } = useAgentWorkbench()
  const hasPrevious = hasPreviousValidToolInGroup(group)

  return (
    <div
      data-testid={group === 'bottom' ? 'agent-bottom-workbench-header' : 'agent-workbench-header'}
      data-workbench-group-header={group}
      className="flex min-h-(--navbar-height) min-w-0 shrink-0 items-center justify-between gap-2 border-b-[0.5px] border-border bg-card px-2 [-webkit-app-region:no-drag]">
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {hasPrevious && (
          <Tooltip content={t('common.back')} placement="bottom" delay={600} asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('common.back')}
              data-testid={group === 'bottom' ? 'workbench-bottom-back-button' : 'workbench-back-button'}
              className="size-6.5 shrink-0 text-muted-foreground hover:text-foreground [-webkit-app-region:no-drag]"
              onClick={() => returnFromLauncher(group)}>
              <ArrowLeft className="size-3.5" />
            </Button>
          </Tooltip>
        )}
        <div
          data-testid="shell-tab-title"
          className={cn('min-w-0 flex-1 truncate text-sm font-medium text-foreground', !hasPrevious && 'pl-1')}>
          {title ?? t('agent.workbench.title')}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <WorkbenchHeaderTrailing group={group} activeTabKey={activeTabKey} canMaximize={canMaximize} />
      </div>
    </div>
  )
}

export function AgentWorkbenchDockOverlay() {
  const { t } = useTranslation()
  const { dockDrag, dockState, feasibility } = useAgentWorkbench()
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null)
  const [existingPaneRect, setExistingPaneRect] = useState<{
    left: number
    top: number
    width: number
    height: number
  } | null>(null)

  useEffect(() => {
    if (!dockDrag.active || !dockDrag.sourceGroup) {
      setPortalTarget(null)
      setExistingPaneRect(null)
      return
    }
    const target = document.querySelector('[data-chat-app-shell-main-region]')
    if (!(target instanceof HTMLElement)) {
      setPortalTarget(null)
      setExistingPaneRect(null)
      return
    }
    setPortalTarget(target)

    const targetGroup = dockDrag.sourceGroup === 'right' ? 'bottom' : 'right'
    if (dockState.openByGroup[targetGroup]) {
      const existingEl = target.querySelector(targetGroup === 'bottom' ? '[data-bottom-pane]' : '[data-right-pane]')
      if (existingEl instanceof HTMLElement) {
        const mainRect = target.getBoundingClientRect()
        const paneRect = existingEl.getBoundingClientRect()
        if (paneRect.width > 0 && paneRect.height > 0) {
          setExistingPaneRect({
            left: Math.round(paneRect.left - mainRect.left),
            top: Math.round(paneRect.top - mainRect.top),
            width: Math.round(paneRect.width),
            height: Math.round(paneRect.height)
          })
          return
        }
      }
    }
    setExistingPaneRect(null)
  }, [dockDrag.active, dockDrag.sourceGroup, dockState.openByGroup])

  if (!dockDrag.active || !portalTarget || !dockDrag.sourceGroup) return null

  const { hoveredTarget, previewBounds, sourceGroup } = dockDrag
  const candidateTarget = sourceGroup === 'right' ? 'bottom' : 'right'
  const candidateFeasible = feasibility[candidateTarget].feasible
  const candidateHasOpenGroup = dockState.openByGroup[candidateTarget]

  const previewLabel = hoveredTarget
    ? hoveredTarget.mode === 'join-group'
      ? hoveredTarget.target === 'bottom'
        ? t('agent.workbench.drop_join_bottom')
        : t('agent.workbench.drop_join_right')
      : hoveredTarget.target === 'bottom'
        ? t('agent.workbench.drop_create_bottom')
        : t('agent.workbench.drop_create_right')
    : ''

  return createPortal(
    <div
      data-testid="workbench-dock-overlay"
      className="pointer-events-auto absolute inset-0 z-60 cursor-grabbing overflow-hidden select-none">
      {candidateFeasible && candidateTarget === 'right' && (
        <div
          data-testid="workbench-drop-zone-right"
          style={
            candidateHasOpenGroup && existingPaneRect
              ? {
                  left: existingPaneRect.left,
                  top: existingPaneRect.top,
                  width: existingPaneRect.width,
                  height: existingPaneRect.height
                }
              : undefined
          }
          className={cn(
            'pointer-events-none absolute flex items-center justify-center rounded-md border border-dashed transition-colors',
            !(candidateHasOpenGroup && existingPaneRect) && 'top-2 right-2 bottom-2 w-28',
            hoveredTarget?.target === 'right'
              ? 'border-primary/80 bg-primary/5 text-primary'
              : 'border-border/70 bg-background/40 text-muted-foreground'
          )}>
          <span className="rounded bg-card/90 px-2 py-0.5 text-[11px] font-medium shadow-xs">
            {candidateHasOpenGroup ? t('agent.workbench.drop_join_right') : t('agent.workbench.drop_create_right')}
          </span>
        </div>
      )}

      {candidateFeasible && candidateTarget === 'bottom' && (
        <div
          data-testid="workbench-drop-zone-bottom"
          style={
            candidateHasOpenGroup && existingPaneRect
              ? {
                  left: existingPaneRect.left,
                  top: existingPaneRect.top,
                  width: existingPaneRect.width,
                  height: existingPaneRect.height
                }
              : undefined
          }
          className={cn(
            'pointer-events-none absolute flex items-center justify-center rounded-md border border-dashed transition-colors',
            !(candidateHasOpenGroup && existingPaneRect) && 'right-2 bottom-2 left-2 h-20',
            hoveredTarget?.target === 'bottom'
              ? 'border-primary/80 bg-primary/5 text-primary'
              : 'border-border/70 bg-background/40 text-muted-foreground'
          )}>
          <span className="rounded bg-card/90 px-2 py-0.5 text-[11px] font-medium shadow-xs">
            {candidateHasOpenGroup ? t('agent.workbench.drop_join_bottom') : t('agent.workbench.drop_create_bottom')}
          </span>
        </div>
      )}

      {hoveredTarget && previewBounds && (
        <div
          data-testid="workbench-dock-preview"
          data-dock-target={hoveredTarget.target}
          data-dock-mode={hoveredTarget.mode}
          style={{
            left: previewBounds.left,
            top: previewBounds.top,
            width: previewBounds.width,
            height: previewBounds.height
          }}
          className="pointer-events-none absolute flex items-center justify-center rounded-md border-2 border-primary bg-primary/10 backdrop-blur-[1px]">
          <span className="rounded-md border border-primary/40 bg-card/95 px-2.5 py-1 text-xs font-medium text-foreground shadow-sm">
            {previewLabel}
          </span>
        </div>
      )}
    </div>,
    portalTarget
  )
}

export { WORKBENCH_LAUNCHER_PANE_ID }

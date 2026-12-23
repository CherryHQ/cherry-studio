import { EyeOff, Pin, PinOff, SlidersHorizontal } from 'lucide-react'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuItemContent,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Kbd,
  ReorderableList,
  ScrollArea,
  Tooltip
} from '@cherrystudio/ui'
import { TooltipLabelWithShortcut } from '@renderer/components/command'
import { isMac } from '@renderer/utils/platform'
import { cn } from '@renderer/utils/style'

import { useAgentWorkbench, WorkbenchToolIcon, type WorkbenchToolItem } from './AgentWorkbenchContext'
import { getWorkbenchLauncherQuickKey, getWorkbenchToolCommandId } from './agentWorkbenchModel'
import { useWorkbenchShortcutLabel } from './AgentWorkbenchShortcuts'
import type { WorkbenchDockGroup } from './agentWorkbenchTabLayout'

function hasVisibleBlockingOverlay(): boolean {
  const overlays = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="menu"]')
  return Array.from(overlays).some((overlay) => {
    if (overlay.getAttribute('data-state') === 'closed' || overlay.hasAttribute('data-onboarding-guide')) return false
    for (let node: Element | null = overlay; node; node = node.parentElement) {
      if (node.matches('[hidden], [inert], [aria-hidden="true"]') || (node instanceof HTMLElement && node.inert)) {
        return false
      }
      const style = getComputedStyle(node)
      if (style.display === 'none' || style.visibility === 'hidden') return false
    }
    return true
  })
}

function isLauncherTargetBlocked(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('[role="menu"], [role="dialog"], [role="alertdialog"], [data-terminal-surface="true"]')) {
    return true
  }
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'WEBVIEW') return true
  return target instanceof HTMLElement && target.isContentEditable
}

function LauncherToolTile({
  tool,
  group,
  replaceTabKey,
  showQuickKey,
  onOpen,
  onTogglePin,
  onHide,
  onCustomize
}: {
  tool: WorkbenchToolItem
  group: WorkbenchDockGroup
  replaceTabKey: string | null
  showQuickKey: boolean
  onOpen: (
    toolId: string,
    options: { manual: boolean; group: WorkbenchDockGroup; createNew: boolean; replaceTabKey: string | null }
  ) => void
  onTogglePin: (toolId: string) => void
  onHide: (toolId: string, hidden: boolean) => void
  onCustomize: () => void
}) {
  const { t } = useTranslation()
  const quickKey = getWorkbenchLauncherQuickKey(tool.id)
  const globalShortcut = useWorkbenchShortcutLabel(getWorkbenchToolCommandId(tool.id))
  const accessibleLabel = tool.warningLabel ? `${tool.label} — ${tool.warningLabel}` : tool.label
  const tooltipBaseLabel = tool.id === 'terminal' ? t('terminal.new_terminal') : tool.label
  const tooltipLabel = tool.warningLabel ? `${tooltipBaseLabel} — ${tool.warningLabel}` : tooltipBaseLabel
  const tooltipContent = globalShortcut ? (
    <span className="inline-flex items-center">
      <TooltipLabelWithShortcut label={tooltipLabel} shortcutLabel={globalShortcut} />
      {quickKey && <span className="sr-only"> ({quickKey})</span>}
    </span>
  ) : quickKey ? (
    <>
      {tooltipLabel}
      <span className="sr-only"> ({quickKey})</span>
    </>
  ) : (
    tooltipLabel
  )

  return (
    <ContextMenu>
      <Tooltip content={tooltipContent} placement="bottom" delay={500} asChild>
        <ContextMenuTrigger asChild>
          <button
            type="button"
            data-testid={`workbench-tool-tile-${tool.id}`}
            aria-label={accessibleLabel}
            aria-keyshortcuts={quickKey ?? undefined}
            className={cn(
              'group relative flex w-full flex-col items-center justify-start gap-1 rounded-lg px-2 py-2 text-center transition-colors',
              'hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring dark:hover:bg-resource-list-row-hover'
            )}
            onClick={() => onOpen(tool.id, { manual: true, group, createNew: true, replaceTabKey })}>
            {tool.isNew && (
              <Badge
                variant="secondary"
                data-testid={`workbench-tool-new-${tool.id}`}
                className="absolute top-1 left-1 px-1.5 py-0 text-[10px]">
                {t('agent.workbench.new_badge')}
              </Badge>
            )}
            {tool.hasWarning && (
              <span
                aria-hidden="true"
                data-testid={`workbench-tile-${tool.id}-warning`}
                className="absolute top-1.5 right-1.5 size-2 rounded-full bg-warning"
              />
            )}
            <div className="relative flex size-10 items-center justify-center rounded-xl bg-muted/65 text-foreground transition-colors group-hover:bg-accent">
              <WorkbenchToolIcon
                icon={tool.icon}
                pluginId={tool.descriptor.pluginId}
                className={cn('size-5', tool.hasWarning && 'text-warning')}
              />
              {quickKey && showQuickKey && (
                <Kbd
                  aria-hidden="true"
                  data-testid={`workbench-tool-shortcut-${tool.id}`}
                  className="pointer-events-none absolute -right-1 -bottom-1 h-4.5 min-w-4.5 rounded-sm border border-border/60 bg-muted px-1 py-0 text-[11px] leading-none font-normal text-muted-foreground shadow-none dark:bg-muted/70">
                  {quickKey}
                </Kbd>
              )}
            </div>
            <span className="w-full truncate text-xs leading-4 font-normal text-foreground">{tool.label}</span>
          </button>
        </ContextMenuTrigger>
      </Tooltip>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onTogglePin(tool.id)}>
          <ContextMenuItemContent icon={tool.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}>
            {tool.pinned ? t('agent.workbench.unpin_from_toolbar') : t('agent.workbench.pin_to_toolbar')}
          </ContextMenuItemContent>
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => onHide(tool.id, true)}>
          <ContextMenuItemContent icon={<EyeOff className="size-3.5" />}>
            {t('agent.workbench.hide_tool')}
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

export function AgentWorkbenchLauncher({
  active = true,
  group = 'right',
  replaceTabKey = null
}: {
  active?: boolean
  group?: WorkbenchDockGroup
  replaceTabKey?: string | null
}) {
  const { t } = useTranslation()
  const {
    gridTools,
    launcherFocusSeq,
    activeHint,
    dismissLauncherHint,
    disableAllTips,
    openTool,
    reorderGridTools,
    togglePin,
    setToolHidden,
    setCustomizeOpen,
    restoreDefaults
  } = useAgentWorkbench()

  const launcherRef = useRef<HTMLDivElement>(null)
  const lastHandledFocusSeqRef = useRef(0)
  const focusSeq = launcherFocusSeq[group]
  const [showQuickKeys, setShowQuickKeys] = useState(false)

  useEffect(() => {
    if (!active) {
      setShowQuickKeys(false)
      return
    }
    const modifierKey = isMac ? 'Meta' : 'Control'
    const reset = () => setShowQuickKeys(false)
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      const onlyPrimary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
      if (!onlyPrimary || event.altKey || event.shiftKey || event.isComposing || event.key !== modifierKey) {
        reset()
        return
      }
      setShowQuickKeys(true)
    }
    const handleWindowKeyUp = (event: globalThis.KeyboardEvent) => {
      if (!(isMac ? event.metaKey : event.ctrlKey)) reset()
    }
    window.addEventListener('keydown', handleWindowKeyDown, true)
    window.addEventListener('keyup', handleWindowKeyUp, true)
    window.addEventListener('blur', reset)
    document.addEventListener('visibilitychange', reset)
    return () => {
      reset()
      window.removeEventListener('keydown', handleWindowKeyDown, true)
      window.removeEventListener('keyup', handleWindowKeyUp, true)
      window.removeEventListener('blur', reset)
      document.removeEventListener('visibilitychange', reset)
    }
  }, [active])

  useEffect(() => {
    if (!active || focusSeq === 0 || focusSeq === lastHandledFocusSeqRef.current) return
    const node = launcherRef.current
    if (!node) return
    const focusLauncher = () => {
      lastHandledFocusSeqRef.current = focusSeq
      if (hasVisibleBlockingOverlay() || node.contains(document.activeElement)) return
      node.focus({ preventScroll: true })
    }
    // The persistent pane can still be inert until its host commits the open state.
    if (!node.closest('[inert]')) return focusLauncher()
    const frame = requestAnimationFrame(focusLauncher)
    return () => cancelAnimationFrame(frame)
  }, [active, focusSeq])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!active || event.defaultPrevented) return
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key === 'Process' || event.key === 'Dead') {
      return
    }
    if (isLauncherTargetBlocked(event.target)) return
    if (event.key.length !== 1) return

    const pressed = event.key.toUpperCase()
    const matched = gridTools.find((tool) => getWorkbenchLauncherQuickKey(tool.id) === pressed)
    if (!matched) return

    event.preventDefault()
    event.stopPropagation()
    openTool(matched.id, { manual: true, group, createNew: true, replaceTabKey })
  }

  return (
    <div
      ref={launcherRef}
      tabIndex={-1}
      data-testid="agent-workbench-launcher"
      onKeyDown={handleKeyDown}
      className="flex h-full min-h-0 flex-col outline-none">
      <ScrollArea className="min-h-0 flex-1">
        {gridTools.length > 0 ? (
          <div className="mx-auto w-full max-w-md px-3 py-2.5">
            <ReorderableList
              items={[...gridTools]}
              getId={(tool) => tool.id}
              layout="grid"
              gap={6}
              className="grid grid-cols-3 gap-1.5 sm:grid-cols-4"
              onReorder={(nextItems: WorkbenchToolItem[]) => reorderGridTools(nextItems.map((item) => item.id))}
              renderItem={(tool) => (
                <LauncherToolTile
                  tool={tool}
                  group={group}
                  replaceTabKey={replaceTabKey}
                  showQuickKey={showQuickKeys}
                  onOpen={openTool}
                  onTogglePin={togglePin}
                  onHide={setToolHidden}
                  onCustomize={() => setCustomizeOpen(true)}
                />
              )}
            />
          </div>
        ) : (
          <div
            data-testid="workbench-launcher-empty"
            className="flex min-h-56 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm font-medium text-foreground">{t('agent.workbench.launcher_empty_title')}</p>
            <p className="max-w-xs text-xs text-muted-foreground">{t('agent.workbench.launcher_empty_desc')}</p>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="default" onClick={() => setCustomizeOpen(true)}>
                {t('agent.workbench.customize_tools')}
              </Button>
              <Button size="sm" variant="outline" onClick={restoreDefaults}>
                {t('agent.workbench.restore_defaults')}
              </Button>
            </div>
          </div>
        )}
      </ScrollArea>

      {activeHint === 'launcher' && (
        <div
          data-testid="workbench-launcher-hint"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t-[0.5px] border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          <span>{t('agent.workbench.launcher_hint')}</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="text-[11px] underline-offset-2 hover:text-foreground hover:underline"
              onClick={disableAllTips}>
              {t('agent.workbench.dont_show_tips')}
            </button>
            <Button size="sm" variant="ghost" onClick={dismissLauncherHint}>
              {t('agent.workbench.dismiss')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

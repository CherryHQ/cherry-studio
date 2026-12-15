import { EyeOff, Pin, PinOff, SlidersHorizontal } from 'lucide-react'
import { useEffect } from 'react'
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
  ReorderableList,
  ScrollArea
} from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { useAgentWorkbench, type WorkbenchToolItem } from './AgentWorkbenchContext'
import type { WorkbenchDockGroup } from './agentWorkbenchTabLayout'

export function AgentWorkbenchLauncher({ active, group = 'right' }: { active: boolean; group?: WorkbenchDockGroup }) {
  const { t } = useTranslation()
  const {
    gridTools,
    customizeOpen,
    activeHint,
    dismissLauncherHint,
    disableAllTips,
    openTool,
    returnFromLauncher,
    reorderGridTools,
    togglePin,
    setToolHidden,
    setCustomizeOpen,
    restoreDefaults
  } = useAgentWorkbench()

  useEffect(() => {
    if (!active || customizeOpen) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const openFloatingLayer = document.querySelector(
        '[data-slot="dialog-content"], [data-slot="context-menu-content"], [data-slot="dropdown-menu-content"], [data-slot="popover-content"]'
      )
      if (openFloatingLayer) return
      event.preventDefault()
      returnFromLauncher(group)
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [active, customizeOpen, group, returnFromLauncher])

  return (
    <div data-testid="agent-workbench-launcher" className="flex h-full min-h-0 flex-col bg-card">
      <ScrollArea className="min-h-0 flex-1">
        {gridTools.length > 0 ? (
          <div className="p-4">
            <ReorderableList
              items={[...gridTools]}
              getId={(tool) => tool.id}
              layout="grid"
              gap={12}
              className="grid grid-cols-2 gap-3 sm:grid-cols-3"
              onReorder={(nextItems: WorkbenchToolItem[]) => reorderGridTools(nextItems.map((item) => item.id))}
              renderItem={(tool) => {
                const Icon = tool.icon
                return (
                  <ContextMenu>
                    <ContextMenuTrigger asChild>
                      <button
                        type="button"
                        data-testid={`workbench-tool-tile-${tool.id}`}
                        aria-label={tool.warningLabel ? `${tool.label} — ${tool.warningLabel}` : tool.label}
                        className={cn(
                          'group relative flex h-24 w-full flex-col items-center justify-center gap-2 rounded-xl border border-border/75 bg-background/60 px-3 py-3 text-center transition-colors',
                          'hover:border-border hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-ring'
                        )}
                        onClick={() => openTool(tool.id, { manual: true, group })}>
                        {tool.isNew && (
                          <Badge
                            variant="secondary"
                            data-testid={`workbench-tool-new-${tool.id}`}
                            className="absolute top-2 left-2 px-1.5 py-0 text-[10px]">
                            {t('agent.workbench.new_badge')}
                          </Badge>
                        )}
                        {tool.hasWarning && (
                          <span
                            aria-hidden="true"
                            data-testid={`workbench-tile-${tool.id}-warning`}
                            className="absolute top-2 right-2 size-2 rounded-full bg-warning"
                          />
                        )}
                        <div className="flex size-9 items-center justify-center rounded-lg bg-muted/70 text-foreground transition-colors group-hover:bg-background">
                          <Icon className={cn('size-5', tool.hasWarning && 'text-warning')} />
                        </div>
                        <span className="w-full truncate text-xs font-medium text-foreground">{tool.label}</span>
                      </button>
                    </ContextMenuTrigger>
                    <ContextMenuContent>
                      <ContextMenuItem onSelect={() => togglePin(tool.id)}>
                        <ContextMenuItemContent
                          icon={tool.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}>
                          {tool.pinned ? t('agent.workbench.unpin_from_toolbar') : t('agent.workbench.pin_to_toolbar')}
                        </ContextMenuItemContent>
                      </ContextMenuItem>
                      <ContextMenuItem onSelect={() => setToolHidden(tool.id, true)}>
                        <ContextMenuItemContent icon={<EyeOff className="size-3.5" />}>
                          {t('agent.workbench.hide_tool')}
                        </ContextMenuItemContent>
                      </ContextMenuItem>
                      <ContextMenuSeparator />
                      <ContextMenuItem onSelect={() => setCustomizeOpen(true)}>
                        <ContextMenuItemContent icon={<SlidersHorizontal className="size-3.5" />}>
                          {t('agent.workbench.customize_tools')}
                        </ContextMenuItemContent>
                      </ContextMenuItem>
                    </ContextMenuContent>
                  </ContextMenu>
                )
              }}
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

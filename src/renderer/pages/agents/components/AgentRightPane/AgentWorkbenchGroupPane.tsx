import { Icon } from '@iconify/react'
import {
  Bot,
  FileDiff,
  FolderOpen,
  GitBranch,
  Globe,
  LayoutGrid,
  LoaderCircle,
  PanelBottom,
  PanelRight,
  Plus,
  Puzzle,
  TerminalSquare,
  TriangleAlert,
  Waypoints
} from 'lucide-react'
import { Activity, type ReactNode, use, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import useSWR from 'swr'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Popover,
  PopoverAnchor,
  PopoverContent,
  Tooltip,
  TooltipSurface
} from '@cherrystudio/ui'
import { getArtifactPaneSelectionPath } from '@renderer/components/chat/panes/ArtifactPane'
import { getPathBasename } from '@renderer/components/chat/panes/artifactPanePath'
import { useArtifactPaneMenus } from '@renderer/components/chat/panes/useArtifactPaneMenus'
import { type CommandContextMenuExtraItem } from '@renderer/components/command'
import { type RightPaneTab, RightPaneTabs, buildTabCloseMenuItems } from '@renderer/components/RightPaneTabs'
import { useTerminalResources } from '@renderer/components/terminal/TerminalResourcesProvider'
import { useSessionBrowserTabMenu } from '@renderer/components/useSessionBrowserTabMenu'
import { ipcApi } from '@renderer/ipc'
import { agentBrowserRuntimeService as browserRuntime } from '@renderer/services/AgentBrowserRuntimeService'
import { getFileIconName } from '@renderer/utils/fileIconName'
import { cn } from '@renderer/utils/style'

import { AgentResourceHeaderProvider, HeaderSlotContext, useResourceTabPrefix } from './AgentResourceTabs'
import { useAgentWorkbench, type WorkbenchOpenTab } from './AgentWorkbenchContext'
import { AgentWorkbenchHeader, WorkbenchHeaderTrailing } from './AgentWorkbenchHeader'
import { AgentWorkbenchLauncher } from './AgentWorkbenchLauncher'
import { oppositeDockGroup, type WorkbenchDockGroup } from './agentWorkbenchTabLayout'

export interface WorkbenchGroupPaneRenderProps {
  readonly group: WorkbenchDockGroup
  readonly workspacePath?: string
  readonly attachPathToContext?: (path: string, kind: 'file' | 'directory', name?: string) => void
  readonly renderTabBody: (
    tab: WorkbenchOpenTab,
    options: { readonly active: boolean; readonly group: WorkbenchDockGroup; readonly resizeSuspended: boolean }
  ) => ReactNode
}

function getTabIconAndStatus(
  tab: WorkbenchOpenTab,
  t: ReturnType<typeof useTranslation>['t'],
  terminal: ReturnType<typeof useTerminalResources>,
  pluginIcons: ReadonlyMap<string, React.ComponentType<{ readonly className?: string }>>
): Pick<RightPaneTab, 'title' | 'path' | 'icon' | 'status' | 'dirty'> {
  switch (tab.kind) {
    case 'file-browser':
      return {
        title: t('agent.right_pane.tabs.files'),
        path: t('agent.right_pane.tabs.files'),
        icon: <FolderOpen className="size-3.5 shrink-0" aria-hidden />
      }
    case 'file':
      return {
        title: tab.file.displayName ?? getPathBasename(tab.file.filePath),
        path: getArtifactPaneSelectionPath(tab.file),
        icon: <Icon icon={getFileIconName(tab.file.filePath)} className="size-3.5 shrink-0" aria-hidden />,
        dirty: tab.dirty
      }
    case 'browser-empty':
      return {
        title: tab.label,
        path: tab.label,
        icon: <Globe className="size-3.5 shrink-0" aria-hidden />
      }
    case 'browser':
      return {
        title: tab.page.title || (tab.page.url === 'about:blank' ? t('agent.resources.new_web_page') : tab.page.url),
        path: tab.page.url,
        icon: tab.page.loading ? (
          <LoaderCircle className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
        ) : (
          <Globe className="size-3.5 shrink-0" aria-hidden />
        ),
        status: tab.page.executing ? (
          <Bot className="size-3.5 shrink-0 text-primary" aria-label={t('terminal.agent_active')} />
        ) : undefined
      }
    case 'terminal-empty':
      return {
        title: tab.label,
        path: tab.label,
        icon: <TerminalSquare className="size-3.5 shrink-0" aria-hidden />
      }
    case 'terminal': {
      const resource = terminal.resources.find((item) => item.id === tab.id)
      const unconfirmed = resource?.cleanup === 'unconfirmed' || resource?.process?.kind === 'lost'
      const agent = resource?.control?.kind === 'agent'
      const closing = terminal.closingIds.includes(tab.id)
      return {
        title: tab.title,
        path: tab.title,
        icon: <TerminalSquare className="size-3.5 shrink-0" aria-hidden />,
        status: closing ? (
          <span role="status" className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
            {t('terminal.closing')}
          </span>
        ) : unconfirmed ? (
          <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-label={t('terminal.cleanup.unconfirmed')} />
        ) : agent ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-primary">
            <Bot className="size-3" aria-hidden />
            {t(
              resource?.process?.kind === 'running' &&
                (resource.kind === 'pipe' || resource.shellFacts?.kind === 'program')
                ? 'terminal.agent_active'
                : 'terminal.agent_control'
            )}
          </span>
        ) : resource?.kind === 'pipe' && resource.process?.kind === 'running' ? (
          <span className="text-xs text-muted-foreground">{t('terminal.background')}</span>
        ) : undefined
      }
    }
    case 'cleanup':
      return {
        title: t('terminal.cleanup.unconfirmed'),
        path: tab.record.cwd,
        icon: <TriangleAlert className="size-3.5 shrink-0 text-warning" aria-hidden />
      }
    case 'changes':
      return {
        title: tab.label,
        path: tab.label,
        icon: <FileDiff className="size-3.5 shrink-0" aria-hidden />
      }
    case 'trace':
      return {
        title: tab.label,
        path: tab.label,
        icon: <Waypoints className="size-3.5 shrink-0" aria-hidden />
      }
    case 'flow':
      return {
        title: tab.label,
        path: tab.label,
        icon: <GitBranch className="size-3.5 shrink-0" aria-hidden />
      }
    case 'plugin': {
      const PluginIcon = pluginIcons.get(tab.id) ?? Puzzle
      return {
        title: tab.label,
        path: tab.label,
        icon: <PluginIcon className="size-3.5 shrink-0" />
      }
    }
  }
}

export function AgentWorkbenchGroupPane({
  group,
  workspacePath,
  attachPathToContext,
  renderTabBody
}: WorkbenchGroupPaneRenderProps) {
  return (
    <AgentResourceHeaderProvider>
      <WorkbenchGroupPaneInner
        group={group}
        workspacePath={workspacePath}
        attachPathToContext={attachPathToContext}
        renderTabBody={renderTabBody}
      />
    </AgentResourceHeaderProvider>
  )
}

function WorkbenchGroupPaneInner({
  group,
  workspacePath,
  attachPathToContext,
  renderTabBody
}: WorkbenchGroupPaneRenderProps) {
  const { t } = useTranslation()
  const workbench = useAgentWorkbench()
  const terminal = useTerminalResources()
  const slot = use(HeaderSlotContext)
  const prefix = useResourceTabPrefix()
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const batchRunningRef = useRef(false)
  const [closingBatch, setClosingBatch] = useState(false)

  const { dockState, tabMap, feasibility, dockDrag } = workbench
  const isGroupOpen = dockState.openByGroup[group]
  const onLauncher = dockState.launcherGroup === group
  const isCoveredByOtherMax = dockState.maximizedGroup !== null && dockState.maximizedGroup !== group
  const groupActive = isGroupOpen && !isCoveredByOtherMax

  const groupKeys = dockState.orderByGroup[group]
  const activeKey = dockState.activeKeyByGroup[group]
  const activeTab = activeKey ? (tabMap.get(activeKey) ?? null) : null
  const activeCanMaximize = workbench.canTabMaximize(activeKey, group)

  const pluginIcons = useMemo(() => {
    const map = new Map<string, React.ComponentType<{ readonly className?: string }>>()
    for (const tool of workbench.orderedTools) {
      map.set(tool.id, tool.icon)
    }
    return map
  }, [workbench.orderedTools])

  const groupTabs = useMemo<RightPaneTab[]>(() => {
    const items: RightPaneTab[] = []
    for (const key of groupKeys) {
      const tab = tabMap.get(key)
      if (!tab) continue
      items.push({
        key: tab.key,
        ...getTabIconAndStatus(tab, t, terminal, pluginIcons)
      })
    }
    return items
  }, [groupKeys, pluginIcons, t, tabMap, terminal])

  const cleanup = useSWR(plusMenuOpen ? 'terminal-cleanup-list' : null, () =>
    ipcApi.request('terminal.cleanup.list', {})
  )

  const getBrowserMenuItems = useSessionBrowserTabMenu({
    runtime: browserRuntime,
    sessionId: terminal.sessionId
  })
  const fileMenus = useArtifactPaneMenus({ workspacePath, onAttachPathToContext: attachPathToContext })

  const closeMany = async (targets: readonly string[]) => {
    if (batchRunningRef.current) return
    batchRunningRef.current = true
    setClosingBatch(true)
    try {
      for (const targetKey of targets) {
        const closed = await workbench.closeTabKey(targetKey)
        if (!closed) break
      }
    } finally {
      batchRunningRef.current = false
      setClosingBatch(false)
    }
  }

  const oppositeGroup = oppositeDockGroup(group)
  const oppositeFeasible = feasibility[oppositeGroup].feasible
  const isMaximized = dockState.maximizedGroup === group
  const unavailableReason =
    !oppositeFeasible && feasibility[oppositeGroup].reason === 'too_short'
      ? t('agent.workbench.dock_unavailable_short')
      : !oppositeFeasible && feasibility[oppositeGroup].reason === 'too_narrow'
        ? t('agent.workbench.dock_unavailable_narrow')
        : undefined

  const keptFileBrowserTabs = useMemo(
    () =>
      groupKeys
        .map((key) => tabMap.get(key))
        .filter((tab): tab is Extract<WorkbenchOpenTab, { kind: 'file-browser' }> => tab?.kind === 'file-browser'),
    [groupKeys, tabMap]
  )

  return (
    <div
      data-testid={group === 'bottom' ? 'agent-workbench-bottom-group' : 'agent-workbench-right-group'}
      data-workbench-group={group}
      className="flex size-full min-h-0 flex-col bg-background text-foreground">
      {!isGroupOpen ? null : onLauncher ? (
        <AgentWorkbenchHeader
          group={group}
          title={t('agent.workbench.title')}
          activeTabKey={activeKey}
          canMaximize={false}
        />
      ) : (
        <div
          className="flex min-h-(--navbar-height) min-w-0 shrink-0 items-center gap-1 border-b-[0.5px] border-border bg-card px-2 [-webkit-app-region:no-drag]"
          data-testid={group === 'bottom' ? 'agent-bottom-resource-header' : 'agent-resource-header'}
          data-workbench-group-header={group}>
          <RightPaneTabs
            dockGroup={group}
            tabs={groupTabs}
            activeKey={activeKey}
            label={t('agent.resources.tabs')}
            dirtyLabel={t('agent.preview_pane.edit.unsaved')}
            closeLabel={t('common.close')}
            overflowLabel={t('webview.tabs.all')}
            tabIdPrefix={prefix}
            panelId={activeKey?.startsWith('browser:') ? `${prefix}-browser-content` : undefined}
            onActivate={(key) => workbench.activateTabInGroup(group, key)}
            onClose={(key) => {
              if (!batchRunningRef.current) void workbench.closeTabKey(key)
            }}
            onTabPointerDown={(key, event) => dockDrag.startTabDrag(key, group, event)}
            tabTooltip={() => t('agent.workbench.tab_drag_tooltip')}
            isTabTooltipDisabled={() =>
              dockDrag.active || (workbench.activeHint === 'terminal-dock' && workbench.hintAnchorTabKey !== null)
            }
            renderTab={(tab, row) => {
              const showAnchoredHint =
                group === 'right' && workbench.activeHint === 'terminal-dock' && workbench.hintAnchorTabKey === tab.key
              if (!showAnchoredHint) return row

              return (
                <Popover open>
                  <PopoverAnchor className="inline-flex max-w-48 min-w-0 flex-1 basis-28">{row}</PopoverAnchor>
                  <PopoverContent
                    align="start"
                    side="bottom"
                    sideOffset={8}
                    data-testid="workbench-terminal-dock-hint"
                    className="w-72 p-3"
                    onOpenAutoFocus={(event) => event.preventDefault()}
                    onCloseAutoFocus={(event) => event.preventDefault()}
                    onInteractOutside={(event) => event.preventDefault()}>
                    <div className="flex flex-col gap-2.5 text-xs">
                      <p className="font-medium text-foreground">{t('agent.workbench.terminal_dock_hint')}</p>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          className="text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                          onClick={workbench.disableAllTips}>
                          {t('agent.workbench.dont_show_tips')}
                        </button>
                        <div className="flex items-center gap-1.5">
                          <Button size="sm" variant="ghost" onClick={workbench.dismissTerminalDockHint}>
                            {t('agent.workbench.dismiss')}
                          </Button>
                          <Button
                            size="sm"
                            variant="default"
                            onClick={() => workbench.moveTabToGroup(tab.key, 'bottom')}>
                            {t('agent.workbench.move_tab_to_bottom_action')}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </PopoverContent>
                </Popover>
              )
            }}
            getMenuItems={async (key): Promise<readonly CommandContextMenuExtraItem[]> => {
              const openTab = tabMap.get(key)
              if (!openTab) return []
              const extra: readonly CommandContextMenuExtraItem[] =
                openTab.kind === 'file'
                  ? await fileMenus.getTabMenuItems({ selection: openTab.file, active: key === activeKey })
                  : openTab.kind === 'browser'
                    ? [...getBrowserMenuItems(openTab.pageId)]
                    : []
              const moveItem: CommandContextMenuExtraItem = {
                type: 'item',
                id: 'workbench.move-tab',
                label:
                  oppositeGroup === 'bottom'
                    ? t('agent.workbench.move_tab_bottom')
                    : t('agent.workbench.move_tab_right'),
                description: unavailableReason,
                icon:
                  oppositeGroup === 'bottom' ? (
                    <PanelBottom className="size-3.5" />
                  ) : (
                    <PanelRight className="size-3.5" />
                  ),
                enabled: oppositeFeasible && !isMaximized,
                onSelect: () => workbench.moveTabToGroup(key, oppositeGroup)
              }
              return [
                ...extra,
                ...(extra.length ? [{ type: 'separator' as const }] : []),
                moveItem,
                { type: 'separator' as const },
                ...buildTabCloseMenuItems({
                  keys: groupKeys,
                  key,
                  t,
                  enabled: !closingBatch,
                  close: () => {
                    if (!batchRunningRef.current) void workbench.closeTabKey(key)
                  },
                  closeMany: (targets) => {
                    void closeMany(targets)
                  }
                })
              ]
            }}
          />

          <div ref={slot?.setElement} className="flex shrink-0 items-center gap-1" />

          <DropdownMenu open={plusMenuOpen} onOpenChange={setPlusMenuOpen}>
            <Tooltip content={t('agent.resources.open_create')}>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('agent.resources.open_create')}
                  data-testid={group === 'bottom' ? 'agent-bottom-resources-plus' : 'agent-resources-plus'}
                  className="relative shrink-0">
                  <Plus className="size-4" />
                  {terminal.truncated && (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('terminal.history_limited')}</p>
                  )}
                  {terminal.cleanupWarning && (
                    <span
                      className="absolute end-0 top-0 size-1.5 rounded-full bg-warning"
                      aria-label={t('terminal.cleanup.unconfirmed')}
                    />
                  )}
                </Button>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end" className="max-h-96 w-72 overflow-auto">
              <DropdownMenuItem
                disabled={terminal.creating}
                onSelect={() => workbench.openNewTerminalInGroup(group, { manual: true })}>
                <TerminalSquare className="size-4" />
                {t('terminal.new_terminal')}
              </DropdownMenuItem>
              {workbench.browserAvailable && (
                <DropdownMenuItem
                  onSelect={() => {
                    const pageId = browserRuntime.openStartPage(terminal.sessionId)
                    if (pageId) {
                      workbench.reportBrowserPageOpened(pageId, group)
                    } else {
                      workbench.openTool('browser', { manual: true, group })
                    }
                  }}>
                  <Globe className="size-4" />
                  {t('agent.resources.new_web_page')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => workbench.openTool('files', { manual: true, group })}>
                <FolderOpen className="size-4" />
                {t('agent.right_pane.tabs.files')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                data-testid={group === 'bottom' ? 'agent-bottom-resources-all-tools' : 'agent-resources-all-tools'}
                onSelect={() => workbench.openLauncher(group)}>
                <LayoutGrid className="size-4" />
                {t('agent.workbench.all_tools')}
              </DropdownMenuItem>
              {terminal.cleanupWarning && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-warning">{t('terminal.cleanup.unconfirmed')}</DropdownMenuLabel>
                  {cleanup.data?.map((record) => (
                    <DropdownMenuItem
                      key={record.id}
                      onSelect={() => {
                        terminal.openCleanup(record, { openPanel: false })
                        workbench.activateTabInGroup(group, `cleanup:${record.id}`)
                      }}>
                      <TriangleAlert className="size-4 shrink-0" />
                      <span className="truncate" title={record.cwd}>
                        {record.cwd}
                      </span>
                    </DropdownMenuItem>
                  ))}
                  {cleanup.error && (
                    <p role="alert" className="px-2 py-1.5 text-xs text-warning">
                      {t('terminal.cleanup.protected')}
                    </p>
                  )}
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          <WorkbenchHeaderTrailing group={group} activeTabKey={activeKey} canMaximize={activeCanMaximize} />
        </div>
      )}

      <TooltipSurface active={groupActive}>
        <div
          className={cn(
            'relative min-h-0 flex-1 overflow-hidden',
            group === 'bottom' ? 'flex flex-col' : 'flex flex-col'
          )}>
          {keptFileBrowserTabs.map((retainedTab) => {
            const tabVisible = isGroupOpen && !onLauncher && groupActive && retainedTab.key === activeKey
            return (
              <Activity key={retainedTab.key} mode={tabVisible ? 'visible' : 'hidden'}>
                {renderTabBody(retainedTab, {
                  active: tabVisible,
                  group,
                  resizeSuspended: dockDrag.active
                })}
              </Activity>
            )
          })}
          {!isGroupOpen ? null : onLauncher ? (
            <AgentWorkbenchLauncher active={groupActive} group={group} />
          ) : activeTab && activeTab.kind !== 'file-browser' ? (
            renderTabBody(activeTab, {
              active: groupActive,
              group,
              resizeSuspended: dockDrag.active
            })
          ) : null}
        </div>
      </TooltipSurface>
    </div>
  )
}

import {
  FileDiff,
  FolderOpen,
  Globe,
  LoaderCircle,
  MessageSquare,
  PanelBottom,
  PanelRight,
  Plus,
  Puzzle,
  TerminalSquare,
  Waypoints,
  Workflow
} from 'lucide-react'
import { Activity, type ReactNode, use, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverAnchor, PopoverContent, Tooltip, TooltipSurface } from '@cherrystudio/ui'
import { AgentAvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { SubagentAvatar } from '@renderer/components/Avatar/SubagentAvatar'
import { getArtifactPaneSelectionPath } from '@renderer/components/chat/panes/ArtifactPane'
import { getPathBasename } from '@renderer/components/chat/panes/artifactPanePath'
import { useArtifactPaneMenus } from '@renderer/components/chat/panes/useArtifactPaneMenus'
import { type MenuAction, TooltipLabelWithShortcut } from '@renderer/components/command'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { PluginStatusIcon } from '@renderer/components/plugins/PluginIcon'
import { type RightPaneTab, RightPaneTabs, buildTabCloseMenuItems } from '@renderer/components/RightPaneTabs'
import { useTerminalResources } from '@renderer/components/terminal/TerminalResourcesProvider'
import { useSessionBrowserTabMenu } from '@renderer/components/useSessionBrowserTabMenu'
import { agentBrowserRuntimeService as browserRuntime } from '@renderer/services/AgentBrowserRuntimeService'
import { cn } from '@renderer/utils/style'
import type { SurfacePageTab } from '@shared/utils/pluginSurfaces'

import { AgentResourceHeaderProvider, HeaderSlotContext, useResourceTabPrefix } from './AgentResourceHeaderSlot'
import { TaskStatusIcon } from './AgentSessionDetailsSections'
import { useAgentWorkbench, WorkbenchToolIcon, type WorkbenchOpenTab } from './AgentWorkbenchContext'
import { WorkbenchHeaderTrailing } from './AgentWorkbenchHeader'
import { AgentWorkbenchLauncher } from './AgentWorkbenchLauncher'
import { useWorkbenchShortcutLabel } from './AgentWorkbenchShortcuts'
import {
  isGroupShowingLauncher,
  isNewTabKey,
  oppositeDockGroup,
  type WorkbenchDockGroup
} from './agentWorkbenchTabLayout'

export interface WorkbenchGroupPaneRenderProps {
  readonly covered?: boolean
  readonly group: WorkbenchDockGroup
  readonly workspacePath?: string
  readonly attachPathToContext?: (path: string, kind: 'file' | 'directory', name?: string) => void
  readonly renderTabBody: (
    tab: WorkbenchOpenTab,
    options: { readonly active: boolean; readonly group: WorkbenchDockGroup; readonly resizeSuspended: boolean }
  ) => ReactNode
}

function retainWhenHidden(tab: WorkbenchOpenTab): boolean {
  return tab.kind === 'file-browser' || (tab.kind === 'plugin' && tab.whenHidden === 'keep')
}

function usePluginTabSnapshots(
  groupKeys: readonly string[],
  tabMap: ReadonlyMap<string, WorkbenchOpenTab>
): ReadonlyMap<string, SurfacePageTab> {
  const [, bump] = useReducer((count: number) => count + 1, 0)
  const snapshots = new Map<string, SurfacePageTab>()
  for (const key of groupKeys) {
    const tab = tabMap.get(key)
    if (tab?.kind !== 'plugin' || !tab.tab) continue
    const snapshot = tab.tab.getSnapshot()
    if (snapshot) snapshots.set(tab.key, snapshot)
  }
  const latestRef = useRef(snapshots)
  useLayoutEffect(() => {
    latestRef.current = snapshots
  })
  useEffect(() => {
    const unsubscribes: (() => void)[] = []
    for (const key of groupKeys) {
      const tab = tabMap.get(key)
      if (tab?.kind !== 'plugin' || !tab.tab) continue
      const store = tab.tab
      unsubscribes.push(store.subscribe(bump))
      if ((store.getSnapshot() ?? undefined) !== latestRef.current.get(tab.key)) bump()
    }
    return () => {
      for (const off of unsubscribes) off()
    }
  }, [groupKeys, tabMap])
  return snapshots
}

function AgentControlStatus({ avatar, label }: { avatar?: string; label: string }) {
  return (
    <span role="status" className="flex shrink-0 items-center gap-1 text-xs text-primary">
      <AgentAvatarGlyph avatar={avatar} size={14} />
      {label}
    </span>
  )
}

function getTabIconAndStatus(
  tab: WorkbenchOpenTab,
  t: ReturnType<typeof useTranslation>['t'],
  terminal: ReturnType<typeof useTerminalResources>,
  pluginIcons: ReadonlyMap<string, React.ComponentType<{ readonly className?: string }>>,
  pluginTabs: ReadonlyMap<string, SurfacePageTab>,
  agentAvatar?: string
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
        icon: <FileIcon path={tab.file.filePath} className="size-3.5 shrink-0" aria-hidden />,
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
          <AgentControlStatus avatar={agentAvatar} label={t('terminal.agent_active')} />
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
      const agent = resource?.control?.kind === 'agent' && resource.process.kind === 'running'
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
        ) : agent ? (
          <AgentControlStatus avatar={agentAvatar} label={t('terminal.agent_active')} />
        ) : resource?.kind === 'pipe' && resource.process?.kind === 'running' ? (
          <span className="text-xs text-muted-foreground">{t('terminal.background')}</span>
        ) : undefined
      }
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
    case 'flow': {
      const statusLabel = tab.status
        ? {
            pending: t('message.tools.pending'),
            in_progress: t('message.tools.status.running'),
            completed: t('common.completed'),
            error: t('message.tools.status.error'),
            stopped: t('message.tools.cancelled')
          }[tab.status]
        : undefined
      let icon: ReactNode
      switch (tab.flowKind) {
        case 'shell':
          icon = <TerminalSquare className="size-3.5 shrink-0" aria-hidden />
          break
        case 'workflow':
          icon = <Workflow className="size-3.5 shrink-0" aria-hidden />
          break
        case 'subagent':
          icon = (
            <SubagentAvatar
              toolCallId={tab.toolCallId}
              title={tab.label}
              agentId={tab.agentId}
              role={tab.role}
              size={16}
            />
          )
          break
        default: {
          const exhaustive: never = tab.flowKind
          icon = exhaustive
        }
      }
      return {
        title: tab.label,
        path: tab.label,
        icon,
        status: tab.status ? (
          <span
            role="status"
            className="flex shrink-0 items-center gap-1 text-xs whitespace-nowrap text-muted-foreground">
            <TaskStatusIcon compact status={tab.status} />
            {statusLabel}
          </span>
        ) : undefined
      }
    }
    case 'plugin': {
      const PluginIcon = pluginIcons.get(tab.id) ?? Puzzle
      const pluginTab = pluginTabs.get(tab.key)
      const title = pluginTab?.label ?? tab.label
      return {
        title,
        path: title,
        icon: pluginTab?.icon ? (
          <PluginStatusIcon icon={pluginTab.icon} className="size-3.5" />
        ) : (
          <WorkbenchToolIcon icon={PluginIcon} pluginId={tab.pluginId} className="size-3.5 shrink-0" />
        )
      }
    }
  }
}

export function AgentWorkbenchGroupPane({
  group,
  covered,
  workspacePath,
  attachPathToContext,
  renderTabBody
}: WorkbenchGroupPaneRenderProps) {
  return (
    <AgentResourceHeaderProvider>
      <WorkbenchGroupPaneInner
        group={group}
        covered={covered}
        workspacePath={workspacePath}
        attachPathToContext={attachPathToContext}
        renderTabBody={renderTabBody}
      />
    </AgentResourceHeaderProvider>
  )
}

function WorkbenchGroupPaneInner({
  group,
  covered,
  workspacePath,
  attachPathToContext,
  renderTabBody
}: WorkbenchGroupPaneRenderProps) {
  const { t } = useTranslation()
  const workbench = useAgentWorkbench()
  const terminal = useTerminalResources()
  const newTabShortcut = useWorkbenchShortcutLabel('agent.workbench.new_tab')
  const newTabTooltip = newTabShortcut ? (
    <TooltipLabelWithShortcut label={t('agent.workbench.open_new_tab')} shortcutLabel={newTabShortcut} />
  ) : (
    t('agent.workbench.open_new_tab')
  )
  const slot = use(HeaderSlotContext)
  const prefix = useResourceTabPrefix()
  const batchRunningRef = useRef(false)
  const pendingKeyboardFocusRef = useRef(false)
  const [closingBatch, setClosingBatch] = useState(false)

  const { dockState, tabMap, feasibility, dockDrag, agentAvatar } = workbench
  const isGroupOpen = dockState.openByGroup[group] && !covered
  const showingLauncher = isGroupShowingLauncher(dockState, group)
  const isCoveredByOtherMax = dockState.maximizedGroup !== null && dockState.maximizedGroup !== group
  const maximized = dockState.maximizedGroup === group
  const conversationSelected = maximized && Boolean(dockState.conversationSelected)
  const groupActive = isGroupOpen && !isCoveredByOtherMax && !conversationSelected

  const groupKeys = dockState.orderByGroup[group]
  const activeKey = dockState.activeKeyByGroup[group]
  const activeTab = activeKey && !isNewTabKey(activeKey) ? (tabMap.get(activeKey) ?? null) : null
  const activeCanMaximize = workbench.canTabMaximize(activeKey)
  const pluginTabs = usePluginTabSnapshots(groupKeys, tabMap)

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
      if (isNewTabKey(key)) {
        items.push({
          key,
          title: t('agent.workbench.new_tab'),
          path: t('agent.workbench.new_tab'),
          icon: <Plus className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        })
        continue
      }
      const tab = tabMap.get(key)
      if (!tab) continue
      items.push({
        key: tab.key,
        ...getTabIconAndStatus(tab, t, terminal, pluginIcons, pluginTabs, agentAvatar)
      })
    }
    return items
  }, [agentAvatar, groupKeys, pluginIcons, pluginTabs, t, tabMap, terminal])

  const getBrowserMenuItems = useSessionBrowserTabMenu({
    runtime: browserRuntime,
    sessionId: terminal.sessionId
  })
  const fileMenus = useArtifactPaneMenus({ workspacePath, onAttachPathToContext: attachPathToContext })

  const currentSessionIdRef = useRef(terminal.sessionId)
  currentSessionIdRef.current = terminal.sessionId

  const closeMany = async (targets: readonly string[]) => {
    if (batchRunningRef.current) return
    const batchSessionId = terminal.sessionId
    batchRunningRef.current = true
    setClosingBatch(true)
    try {
      for (const targetKey of targets) {
        if (currentSessionIdRef.current !== batchSessionId) break
        const closed = await workbench.closeTabKey(targetKey)
        if (!closed || currentSessionIdRef.current !== batchSessionId) break
      }
    } finally {
      batchRunningRef.current = false
      setClosingBatch(false)
    }
  }

  useEffect(() => {
    if (!pendingKeyboardFocusRef.current) return
    pendingKeyboardFocusRef.current = false
    if (!isGroupOpen || !activeKey) return
    const targetId = `${prefix}-${activeKey}`
    const frame = requestAnimationFrame(() => {
      document.getElementById(targetId)?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [activeKey, isGroupOpen, prefix])

  const oppositeGroup = oppositeDockGroup(group)
  const oppositeFeasible = feasibility[oppositeGroup].feasible
  const isMaximized = dockState.maximizedGroup === group
  const unavailableReason =
    !oppositeFeasible && feasibility[oppositeGroup].reason === 'too_short'
      ? t('agent.workbench.dock_unavailable_short')
      : !oppositeFeasible && feasibility[oppositeGroup].reason === 'too_narrow'
        ? t('agent.workbench.dock_unavailable_narrow')
        : undefined

  const retainedTabs = useMemo(
    () =>
      groupKeys.flatMap((key) => {
        const tab = tabMap.get(key)
        return tab && retainWhenHidden(tab) ? [tab] : []
      }),
    [groupKeys, tabMap]
  )

  return (
    <div
      data-testid={group === 'bottom' ? 'agent-workbench-bottom-group' : 'agent-workbench-right-group'}
      data-workbench-group={group}
      inert={isCoveredByOtherMax}
      onPointerDownCapture={() => workbench.focusGroup(group)}
      onFocusCapture={() => workbench.focusGroup(group)}
      className={cn(
        'flex size-full min-h-0 flex-col bg-background text-foreground',
        'dark:bg-sidebar dark:[--background:var(--sidebar)]',
        'dark:[--resource-list-row-hover:color-mix(in_oklab,var(--accent)_55%,transparent)]',
        'dark:[--muted-foreground:color-mix(in_oklab,var(--sidebar-foreground)_76%,var(--sidebar))]'
      )}>
      {!isGroupOpen ? null : (
        <div
          className="flex min-h-(--navbar-height) min-w-0 shrink-0 items-center gap-1 border-b-[0.5px] border-border px-2 [-webkit-app-region:no-drag]"
          data-testid={group === 'bottom' ? 'agent-bottom-resource-header' : 'agent-resource-header'}
          data-workbench-group-header={group}>
          {groupTabs.length > 0 ? (
            <>
              <div
                inert={!maximized}
                aria-hidden={!maximized}
                className={cn(
                  'shrink-0 overflow-clip [interpolate-size:allow-keywords] motion-safe:transition-[width,opacity,translate,margin,visibility] motion-safe:duration-200 motion-safe:ease-out',
                  maximized
                    ? 'w-auto motion-safe:delay-75 motion-safe:duration-300'
                    : 'invisible -mr-1 w-0 -translate-y-1 opacity-0'
                )}>
                <div className="w-max border-r border-border pr-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-pressed={conversationSelected}
                    className={cn(
                      'h-7 gap-1.5 text-xs',
                      conversationSelected ? 'bg-accent font-medium' : 'font-normal text-muted-foreground'
                    )}
                    onClick={workbench.selectConversation}>
                    <MessageSquare className="size-3.5" aria-hidden />
                    {t('agent.session.group.conversation')}
                  </Button>
                </div>
              </div>
              <RightPaneTabs
                dockGroup={group}
                tabs={groupTabs}
                activeKey={conversationSelected ? null : activeKey}
                label={t('agent.resources.tabs')}
                dirtyLabel={t('agent.preview_pane.edit.unsaved')}
                closeLabel={t('common.close')}
                overflowLabel={t('webview.tabs.all')}
                tabIdPrefix={prefix}
                panelId={activeKey?.startsWith('browser:') ? `${prefix}-browser-content` : undefined}
                triggerClassName="font-normal data-[state=active]:font-medium"
                onActivate={(key) => workbench.activateTabInGroup(group, key)}
                onClose={(key, keyboard) => {
                  if (batchRunningRef.current) return
                  if (keyboard && key === activeKey) {
                    pendingKeyboardFocusRef.current = true
                  }
                  void workbench.closeTabKey(key).then((closed) => {
                    if (!closed) pendingKeyboardFocusRef.current = false
                  })
                }}
                onTabPointerDown={(key, event) => {
                  if (!isNewTabKey(key)) dockDrag.startTabDrag(key, group, event)
                }}
                tabTooltip={(tab) => (isNewTabKey(tab.key) ? undefined : t('agent.workbench.tab_drag_tooltip'))}
                isTabTooltipDisabled={() =>
                  dockDrag.active || (workbench.activeHint === 'terminal-dock' && workbench.hintAnchorTabKey !== null)
                }
                renderTab={(tab, row) => {
                  if (isNewTabKey(tab.key)) return row
                  const showAnchoredHint =
                    group === 'right' &&
                    tab.key === activeKey &&
                    workbench.activeHint === 'terminal-dock' &&
                    workbench.hintAnchorTabKey === tab.key
                  if (!showAnchoredHint) return row

                  return (
                    <Popover open>
                      <PopoverAnchor className="inline-flex max-w-48 min-w-0 flex-1 basis-28">{row}</PopoverAnchor>
                      <PopoverContent
                        align="start"
                        side="bottom"
                        sideOffset={8}
                        data-testid="workbench-terminal-dock-hint"
                        data-onboarding-guide="terminal-dock"
                        className="w-72 p-3"
                        onOpenAutoFocus={(event) => event.preventDefault()}
                        onCloseAutoFocus={(event) => event.preventDefault()}
                        onFocusOutside={(event) => {
                          const target = event.detail.originalEvent.target
                          if (target instanceof Element && target.closest('[data-terminal-surface] [role="search"]')) {
                            workbench.dismissTerminalDockHint()
                          }
                        }}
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
                getMenuItems={async (key): Promise<readonly MenuAction[]> => {
                  if (isNewTabKey(key)) {
                    return buildTabCloseMenuItems({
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
                  }

                  const openTab = tabMap.get(key)
                  if (!openTab) return []
                  const terminalNewItem: MenuAction[] =
                    openTab.kind === 'terminal' || openTab.kind === 'terminal-empty'
                      ? [
                          {
                            type: 'command',
                            id: 'workbench.new-terminal',
                            label: t('terminal.new_terminal'),
                            icon: <TerminalSquare className="size-3.5" />,
                            shortcutCommand: 'agent.workbench.open_terminal',
                            enabled: !terminal.creating,
                            run: () => workbench.openNewTerminalInGroup(group, { manual: true })
                          }
                        ]
                      : []
                  const extra: readonly MenuAction[] =
                    openTab.kind === 'file'
                      ? await fileMenus.getTabMenuItems({ selection: openTab.file, active: key === activeKey })
                      : openTab.kind === 'browser'
                        ? [...getBrowserMenuItems(openTab.pageId)]
                        : []
                  const topItems = [...terminalNewItem, ...extra]
                  const moveItem: MenuAction = {
                    type: 'command',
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
                    run: () => workbench.moveTabToGroup(key, oppositeGroup)
                  }
                  return [
                    ...topItems,
                    ...(topItems.length ? [{ type: 'separator' as const }] : []),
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

              <div
                ref={slot?.setElement}
                className={cn('flex shrink-0 items-center gap-1', conversationSelected && 'hidden')}
              />

              <Tooltip content={newTabTooltip} placement="bottom" delay={600} asChild>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('agent.workbench.open_new_tab')}
                  data-testid={group === 'bottom' ? 'agent-bottom-resources-plus' : 'agent-resources-plus'}
                  className="size-6.5 shrink-0 text-muted-foreground [-webkit-app-region:no-drag] hover:text-foreground"
                  onClick={() => workbench.openNewTab(group)}>
                  <Plus className="size-4" />
                </Button>
              </Tooltip>
            </>
          ) : (
            <div className="min-w-0 flex-1" />
          )}

          <WorkbenchHeaderTrailing
            group={group}
            activeTabKey={conversationSelected ? null : activeKey}
            canMaximize={activeCanMaximize}
          />
        </div>
      )}

      <TooltipSurface active={groupActive}>
        <div
          inert={conversationSelected}
          className={cn(
            'relative flex min-h-0 flex-1 flex-col overflow-hidden',
            maximized && '[--chat-composer-inset:0px]',
            maximized && 'motion-safe:transition-[opacity,translate] motion-safe:duration-200 motion-safe:ease-out',
            conversationSelected && 'invisible translate-x-1 opacity-0'
          )}>
          {retainedTabs.map((retainedTab) => {
            const tabVisible = isGroupOpen && !showingLauncher && groupActive && retainedTab.key === activeKey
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
          {!isGroupOpen ? null : showingLauncher ? (
            <AgentWorkbenchLauncher
              active={groupActive}
              group={group}
              replaceTabKey={isNewTabKey(activeKey) ? activeKey : null}
            />
          ) : activeTab && !retainWhenHidden(activeTab) ? (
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

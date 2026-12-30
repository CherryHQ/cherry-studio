import { FileDiff, FolderOpen, Globe, Puzzle, TerminalSquare, Waypoints } from 'lucide-react'
import {
  type ComponentType,
  createContext,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { useTranslation } from 'react-i18next'

import { cacheService } from '@data/CacheService'
import { useSharedCacheValue } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import type { ArtifactPaneFileSelection } from '@renderer/components/chat/panes/ArtifactPane'
import { PROFILE_PANE_ID } from '@renderer/components/chat/panes/profile'
import {
  RESOURCE_PANE_TAB,
  type RightPanelInstance,
  useRightPanelActions,
  useRightPanelState
} from '@renderer/components/chat/panes/Shell'
import {
  ARTIFACT_RIGHT_PANE_CACHE_KEY,
  ARTIFACT_RIGHT_PANE_DEFAULT_WIDTH,
  getRightPaneWindowCacheKey
} from '@renderer/components/chat/shell/paneLayout'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import type { PluginRightPanelLauncherMeta } from '@renderer/components/plugins/usePluginRightPanelCapabilities'
import { useOptionalTerminalResources } from '@renderer/components/terminal/TerminalResourcesProvider'
import { PluginScopeProvider } from '@renderer/hooks/plugins/pluginScope'
import { useWindowScopedPersistCache } from '@renderer/hooks/useWindowScopedPersistCache'
import {
  type AgentBrowserResource,
  agentBrowserRuntimeService as browserRuntime
} from '@renderer/services/AgentBrowserRuntimeService'
import { getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import {
  AGENT_WORKBENCH_TAB_GROUPS_EMPTY_KEY,
  agentWorkbenchMaximizedKey,
  agentWorkbenchTabGroupsKey,
  isValidAgentWorkbenchSessionKeySegment
} from '@shared/data/cache/agentWorkbenchTabGroups'
import type { AgentWorkbenchSessionMaximizedState } from '@shared/data/cache/cacheValueTypes'
import type { AgentWorkbenchConfig, AgentWorkbenchHintsConfig } from '@shared/data/preference/preferenceTypes'
import type { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import type { AgentRunTask, AgentTaskFlowKind } from './agentRightPaneProjection'
import {
  computeToolbarPinOverflow,
  DEFAULT_AGENT_WORKBENCH_CONFIG,
  detectNewlyInstalledToolIds,
  movePinnedToolByDelta,
  moveToolByDelta,
  normalizeWorkbenchConfig,
  reconcileWorkbenchTools,
  reorderPinnedTools,
  reorderWorkbenchOrder,
  type ResolvedWorkbenchTool,
  setToolHidden as setToolHiddenInConfig,
  togglePinTool,
  type WorkbenchToolDescriptor,
  WORKBENCH_LAUNCHER_PANE_ID
} from './agentWorkbenchModel'
import {
  activateWorkbenchTabInGroup,
  closeWorkbenchGroup,
  closeWorkbenchTab,
  createInitialWorkbenchDockState,
  ensureAndActivateWorkbenchTab,
  getTabGroup,
  isGroupShowingLauncher,
  isNewTabKey,
  mergeAllTabsToRightGroup,
  moveWorkbenchTabToGroup,
  openWorkbenchNewTab,
  type PersistedSessionTabGroups,
  reconcileWorkbenchDockTabs,
  reorderTabsWithinGroup,
  replaceWorkbenchTabInGroup,
  serializeWorkbenchDockState,
  setWorkbenchGroupMaximized,
  type WorkbenchDockGroup,
  type WorkbenchDockState
} from './agentWorkbenchTabLayout'
import {
  computeTabDockPreviewBounds,
  evaluateWorkbenchDockFeasibility,
  isWorkbenchRightWidthCustomized,
  type MainRegionSize,
  resolveDockedBottomHeight,
  resolveTabDockDragTarget,
  resolveWorkbenchRightWidth,
  shouldAutoCollapseDockedWorkbench,
  type WorkbenchDockFeasibility,
  type WorkbenchPreviewBounds,
  type WorkbenchTabDragLayout,
  type WorkbenchTabDropTarget,
  WORKBENCH_RIGHT_CONVERSATION_MIN_WIDTH,
  WORKBENCH_RIGHT_MIN_WIDTH
} from './workbenchDockLayout'

export type WorkbenchActiveHint = 'launcher' | 'terminal-dock' | null

export interface WorkbenchPluginCapabilityMeta extends Readonly<RightPanelInstance> {
  readonly pluginId: string
  readonly titleKey?: string
}

function PluginIconErrorFallback() {
  return <Puzzle className="size-3.5 shrink-0" aria-hidden="true" />
}

export function WorkbenchToolIcon({
  icon: Icon,
  pluginId,
  className
}: {
  readonly icon: ComponentType<{ readonly className?: string }>
  readonly pluginId?: string
  readonly className?: string
}) {
  if (!pluginId) {
    return <Icon className={className} />
  }
  return (
    <ErrorBoundary fallbackComponent={PluginIconErrorFallback}>
      <PluginScopeProvider pluginId={pluginId}>
        <Icon className={className} />
      </PluginScopeProvider>
    </ErrorBoundary>
  )
}

function translatePluginTitleKey(
  pluginId: string,
  titleKey: string,
  i18n: ReturnType<typeof useTranslation>['i18n'],
  t: ReturnType<typeof useTranslation>['t']
): string {
  const namespaces = [getPluginI18nNamespace(pluginId), 'translation']
  return String(i18n?.t ? i18n.t(titleKey, { ns: namespaces }) : t(titleKey, { ns: namespaces }))
}

export type WorkbenchFlowTabKind = AgentTaskFlowKind

export interface WorkbenchFlowTabMeta {
  readonly toolCallId: string
  readonly title: string
  readonly agentId?: string
  readonly role?: string
  readonly flowKind: WorkbenchFlowTabKind
  readonly status?: AgentRunTask['status']
}

export type WorkbenchOpenTab =
  | { readonly kind: 'file-browser'; readonly key: 'files'; readonly label: string }
  | {
      readonly kind: 'file'
      readonly key: string
      readonly file: ArtifactPaneFileSelection
      readonly dirty: boolean
    }
  | { readonly kind: 'browser-empty'; readonly key: 'browser'; readonly label: string }
  | {
      readonly kind: 'browser'
      readonly key: string
      readonly pageId: string
      readonly page: AgentBrowserResource
    }
  | { readonly kind: 'terminal-empty'; readonly key: 'terminal'; readonly label: string }
  | {
      readonly kind: 'terminal'
      readonly key: string
      readonly id: string
      readonly title: string
    }
  | { readonly kind: 'changes'; readonly key: 'changes'; readonly label: string }
  | { readonly kind: 'trace'; readonly key: 'trace'; readonly label: string }
  | {
      readonly kind: 'flow'
      readonly key: string
      readonly toolCallId: string
      readonly label: string
      readonly agentId?: string
      readonly role?: string
      readonly flowKind: WorkbenchFlowTabKind
      readonly status?: AgentRunTask['status']
    }
  | {
      readonly kind: 'plugin'
      readonly key: string
      readonly instanceKey: string
      readonly whenHidden: RightPanelInstance['whenHidden']
      readonly id: string
      readonly pluginId: string
      readonly label: string
      readonly canMaximize: boolean
    }

export interface WorkbenchToolItem extends ResolvedWorkbenchTool<WorkbenchToolDescriptor> {
  readonly label: string
  readonly icon: ComponentType<{ readonly className?: string }>
  readonly isNew: boolean
  readonly isActive: boolean
  readonly activeGroup: WorkbenchDockGroup | null
}

export interface WorkbenchTabDragState {
  readonly active: boolean
  readonly draggedTabKey: string | null
  readonly sourceGroup: WorkbenchDockGroup | null
  readonly hoveredTarget: WorkbenchTabDropTarget | null
  readonly previewBounds: WorkbenchPreviewBounds | null
  readonly startTabDrag: (
    tabKey: string,
    sourceGroup: WorkbenchDockGroup,
    event: ReactPointerEvent<HTMLElement>
  ) => void
}

export interface AgentWorkbenchContextValue {
  readonly sessionId: string | null | undefined
  readonly agentAvatar?: string
  readonly browserAvailable: boolean
  readonly config: AgentWorkbenchConfig
  readonly hints: AgentWorkbenchHintsConfig
  readonly dockState: WorkbenchDockState
  readonly dockStateRef: RefObject<WorkbenchDockState>
  readonly launcherFocusSeq: Readonly<Record<WorkbenchDockGroup, number>>
  readonly feasibility: WorkbenchDockFeasibility
  readonly rightWorkbenchOpen: boolean
  readonly isWorkbenchOpen: boolean
  readonly availableTabs: readonly WorkbenchOpenTab[]
  readonly tabMap: ReadonlyMap<string, WorkbenchOpenTab>
  readonly canTabMaximize: (tabKey: string | null) => boolean
  readonly orderedTools: readonly WorkbenchToolItem[]
  readonly gridTools: readonly WorkbenchToolItem[]
  readonly pinnedTools: readonly WorkbenchToolItem[]
  readonly customizeOpen: boolean
  readonly setCustomizeOpen: (open: boolean) => void
  readonly activeHint: WorkbenchActiveHint
  readonly hintAnchorTabKey: string | null
  readonly dismissLauncherHint: () => void
  readonly dismissTerminalDockHint: () => void
  readonly disableAllTips: () => void
  readonly dockDrag: WorkbenchTabDragState
  readonly bottomToggleRef: RefObject<HTMLButtonElement | null>
  readonly workbenchToggleRef: RefObject<HTMLButtonElement | null>
  readonly rightWidthCustom: boolean
  readonly setRightWidthCustom: (custom: boolean) => void
  readonly bottomHeight: number | null
  readonly setBottomHeight: (height: number | null) => void
  readonly setMainRegionSize: (size: MainRegionSize | null) => void
  readonly setShortcutsBrowserEnabled: (enabled: boolean | undefined) => void
  readonly toggleWorkbench: (group: WorkbenchDockGroup) => void
  readonly openTool: (
    toolId: string,
    options?: {
      readonly manual?: boolean
      readonly group?: WorkbenchDockGroup
      readonly createNew?: boolean
      readonly replaceTabKey?: string | null
    }
  ) => void
  readonly notifyToolActivated: (
    toolId: string,
    options?: { manual?: boolean; group?: WorkbenchDockGroup; tabKey?: string }
  ) => void
  readonly activateTabInGroup: (group: WorkbenchDockGroup, tabKey: string) => void
  readonly moveTabToGroup: (tabKey: string, targetGroup: WorkbenchDockGroup, options?: { insertIndex?: number }) => void
  readonly reorderGroupTabs: (group: WorkbenchDockGroup, nextKeys: readonly string[]) => void
  readonly closeTabKey: (tabKey: string, options?: { skipPrompt?: boolean }) => Promise<boolean>
  readonly openNewTab: (group?: WorkbenchDockGroup) => void
  readonly selectConversation: () => void
  readonly focusGroup: (group: WorkbenchDockGroup) => void
  readonly closeGroup: (group: WorkbenchDockGroup) => void
  readonly closeGroupAndRestoreFocus: (group: WorkbenchDockGroup) => void
  readonly toggleGroupMaximized: (group: WorkbenchDockGroup) => void
  readonly restoreDockedAll: () => void
  readonly reorderGridTools: (nextOrderIds: readonly string[]) => void
  readonly moveTool: (toolId: string, delta: -1 | 1, scopeIds?: readonly string[]) => void
  readonly reorderPins: (nextPinnedIds: readonly string[]) => void
  readonly movePin: (toolId: string, delta: -1 | 1) => void
  readonly togglePin: (toolId: string) => void
  readonly setToolHidden: (toolId: string, hidden: boolean) => void
  readonly restoreDefaults: () => void
  readonly reportFileTabActivated: (file: ArtifactPaneFileSelection, group?: WorkbenchDockGroup) => void
  readonly reportFileBrowserOpened: (group?: WorkbenchDockGroup) => void
  readonly reportBrowserPageOpened: (pageId: string, group?: WorkbenchDockGroup) => void
  readonly openNewTerminalInGroup: (
    group?: WorkbenchDockGroup,
    options?: { readonly manual?: boolean; readonly replaceTabKey?: string | null }
  ) => void
  readonly reportTerminalTabActivated: (
    tabKey: string,
    options?: { manual?: boolean; group?: WorkbenchDockGroup }
  ) => void
}

const DOCK_DRAG_THRESHOLD_PX = 4
const EMPTY_BROWSER_PAGES: readonly AgentBrowserResource[] = []

export function buildFileTabKey(file: ArtifactPaneFileSelection): string {
  return `file:${JSON.stringify([file.workspacePath, file.filePath, file.previewType ?? 'artifact', Boolean(file.readOnly)])}`
}

export function getWorkbenchToolIdForTabKey(tabKey: string | null | undefined): string | null {
  if (!tabKey || isNewTabKey(tabKey)) return null
  if (tabKey === 'files' || tabKey.startsWith('file:')) return 'files'
  if (tabKey === 'browser' || tabKey.startsWith('browser:')) return 'browser'
  if (tabKey === 'terminal' || tabKey.startsWith('terminal:')) return 'terminal'
  if (tabKey === 'changes') return 'changes'
  if (tabKey === 'trace') return 'trace'
  if (tabKey.startsWith('flow:')) return null
  return tabKey
}

function getPanelIdForTabKey(tabKey: string | null | undefined, launcherActive: boolean): string | undefined {
  if (launcherActive || isNewTabKey(tabKey)) return WORKBENCH_LAUNCHER_PANE_ID
  if (!tabKey) return undefined
  if (tabKey === 'files' || tabKey.startsWith('file:')) return 'files'
  if (tabKey === 'browser' || tabKey.startsWith('browser:')) return 'browser'
  if (tabKey === 'terminal' || tabKey.startsWith('terminal:')) return 'terminal'
  if (tabKey === 'changes' || tabKey === 'trace' || tabKey.startsWith('flow:')) return tabKey
  return tabKey
}

function normalizeHintsConfig(raw: AgentWorkbenchHintsConfig | null | undefined): AgentWorkbenchHintsConfig {
  return {
    launcherHintDismissed: Boolean(raw?.launcherHintDismissed),
    terminalDockHintDismissed: Boolean(raw?.terminalDockHintDismissed),
    hasMovedDock: Boolean(raw?.hasMovedDock),
    tipsDisabled: Boolean(raw?.tipsDisabled),
    seenToolIds: Array.isArray(raw?.seenToolIds)
      ? raw.seenToolIds.filter((item): item is string => typeof item === 'string')
      : null
  }
}

function extractRestorableToolTabIds(
  saved: PersistedSessionTabGroups | null,
  pluginCapabilities: readonly WorkbenchPluginCapabilityMeta[],
  traceReady: boolean,
  changesReady = false
): string[] {
  if (!saved) return []
  const candidates = [...(saved.rightKeys ?? []), ...(saved.bottomKeys ?? [])]
  const pluginIds = new Set(pluginCapabilities.filter((cap) => cap.readiness === 'ready').map((cap) => cap.id))
  const result: string[] = []
  for (const key of candidates) {
    if ((key === 'changes' && changesReady) || (key === 'trace' && traceReady) || pluginIds.has(key)) {
      if (!result.includes(key)) result.push(key)
    }
  }
  return result
}

function extractSavedToolCandidates(saved: PersistedSessionTabGroups | null): string[] {
  if (!saved) return []
  const candidates = [...(saved.rightKeys ?? []), ...(saved.bottomKeys ?? [])]
  const result: string[] = []
  for (const key of candidates) {
    if (
      key === 'files' ||
      key === 'browser' ||
      key === 'terminal' ||
      key.startsWith('file:') ||
      key.startsWith('browser:') ||
      key.startsWith('terminal:') ||
      key.startsWith('flow:') ||
      key.startsWith('__workbench_')
    ) {
      continue
    }
    if (!result.includes(key)) result.push(key)
  }
  return result
}

function readSavedMaximizedForSession(
  targetSessionId: string | null | undefined
): AgentWorkbenchSessionMaximizedState | null {
  if (!targetSessionId || !isValidAgentWorkbenchSessionKeySegment(targetSessionId)) return null
  const saved = cacheService.get(agentWorkbenchMaximizedKey(targetSessionId))
  if (!saved || (saved.maximizedGroup !== 'right' && saved.maximizedGroup !== 'bottom')) return null
  return {
    maximizedGroup: saved.maximizedGroup,
    conversationSelected: Boolean(saved.conversationSelected)
  }
}

export function isWorkbenchPanelId(panelId: string | undefined): boolean {
  return Boolean(panelId && panelId !== RESOURCE_PANE_TAB && panelId !== PROFILE_PANE_ID)
}

function usePluginAnyI18nBundleVersion(i18nStore: unknown): number {
  const storeRef = i18nStore as
    | {
        on?: (event: string, listener: (...args: unknown[]) => void) => void
        off?: (event: string, listener: (...args: unknown[]) => void) => void
      }
    | undefined
  const versionRef = useMemo(() => ({ current: 0 }), [])

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!storeRef?.on || !storeRef?.off) return () => {}
      const handleBundleChange = (_lng: unknown, ns: unknown) => {
        if (typeof ns !== 'string' || !ns.startsWith('plugin:')) return
        versionRef.current += 1
        onStoreChange()
      }
      storeRef.on('added', handleBundleChange)
      storeRef.on('removed', handleBundleChange)
      return () => {
        storeRef.off?.('added', handleBundleChange)
        storeRef.off?.('removed', handleBundleChange)
      }
    },
    [storeRef, versionRef]
  )

  return useSyncExternalStore(
    subscribe,
    () => versionRef.current,
    () => 0
  )
}

const AgentWorkbenchContext = createContext<AgentWorkbenchContextValue | null>(null)

function decorateWorkbenchTool(
  entry: ResolvedWorkbenchTool<WorkbenchToolDescriptor>,
  params: {
    readonly activeBottomToolId: string | null
    readonly activeRightToolId: string | null
    readonly lastFocusedGroup: WorkbenchDockGroup
    readonly hintsTipsDisabled: boolean
    readonly i18n: ReturnType<typeof useTranslation>['i18n']
    readonly pendingNewToolSet: ReadonlySet<string>
    readonly pluginCapById: ReadonlyMap<string, WorkbenchPluginCapabilityMeta>
    readonly pluginMetaById: ReadonlyMap<string, PluginRightPanelLauncherMeta>
    readonly t: ReturnType<typeof useTranslation>['t']
  }
): WorkbenchToolItem {
  let label: string
  let icon: ComponentType<{ readonly className?: string }>

  if (entry.descriptor.kind === 'builtin') {
    if (entry.id === 'files') {
      label = params.t('agent.right_pane.tabs.files')
      icon = FolderOpen
    } else if (entry.id === 'changes') {
      label = params.t('agent.right_pane.tabs.changes')
      icon = FileDiff
    } else if (entry.id === 'browser') {
      label = params.t('agent.right_pane.tabs.browser')
      icon = Globe
    } else if (entry.id === 'terminal') {
      label = params.t('terminal.title')
      icon = TerminalSquare
    } else {
      label = params.t('trace.label')
      icon = Waypoints
    }
  } else {
    const pluginMeta = params.pluginMetaById.get(entry.id)
    const cap = params.pluginCapById.get(entry.id)
    if (pluginMeta?.titleKey) {
      label = translatePluginTitleKey(pluginMeta.pluginId, pluginMeta.titleKey, params.i18n, params.t)
    } else if (typeof cap?.title === 'string' && cap.title.length > 0) {
      label = cap.title
    } else if (cap?.titleKey) {
      label = translatePluginTitleKey(cap.pluginId, cap.titleKey, params.i18n, params.t)
    } else {
      label = entry.id
    }
    icon = pluginMeta?.icon ?? Puzzle
  }

  const activeInRight = params.activeRightToolId === entry.id
  const activeInBottom = params.activeBottomToolId === entry.id
  const activeGroup: WorkbenchDockGroup | null =
    activeInRight && activeInBottom
      ? params.lastFocusedGroup
      : activeInRight
        ? 'right'
        : activeInBottom
          ? 'bottom'
          : null

  return {
    ...entry,
    label,
    icon,
    isNew: !params.hintsTipsDisabled && params.pendingNewToolSet.has(entry.id),
    isActive: Boolean(activeGroup),
    activeGroup
  }
}

interface AgentWorkbenchActionDeps {
  readonly activeFileSelection: ArtifactPaneFileSelection | null
  readonly activeHint: WorkbenchActiveHint
  readonly bottomHeight: number | null
  readonly browserControlEnabled: boolean
  readonly browserProfile: AgentWorkbenchProviderProps['browserProfile']
  readonly browserUrl: string | null
  readonly canTabMaximize: (tabKey: string | null) => boolean
  readonly effectiveBrowserEnabled: boolean
  readonly feasibility: WorkbenchDockFeasibility
  readonly fileTabs: readonly ArtifactPaneFileSelection[]
  readonly onActivateFileSelection: (file: ArtifactPaneFileSelection) => void
  readonly onCloseFileSelection: (
    file: ArtifactPaneFileSelection,
    options?: { skipPrompt?: boolean }
  ) => Promise<boolean>
  readonly onCloseFlowTab?: (toolCallId: string) => void
  readonly orderedTools: readonly WorkbenchToolItem[]
  readonly pages: readonly AgentBrowserResource[]
  readonly panelActions: ReturnType<typeof useRightPanelActions>
  readonly panelActivePaneWidth: ReturnType<typeof useRightPanelState>['activePaneWidth']
  readonly pendingNewToolSet: ReadonlySet<string>
  readonly pinnedTools: readonly WorkbenchToolItem[]
  readonly rightWidthCustom: boolean
  readonly rightWorkbenchOpen: boolean
  readonly sessionId: string | null | undefined
  readonly setActiveHint: React.Dispatch<React.SetStateAction<WorkbenchActiveHint>>
  readonly setBrowserPlaceholderActive: React.Dispatch<React.SetStateAction<boolean>>
  readonly setDockState: React.Dispatch<React.SetStateAction<WorkbenchDockState>>
  readonly setDragState: React.Dispatch<
    React.SetStateAction<{
      active: boolean
      draggedTabKey: string | null
      sourceGroup: WorkbenchDockGroup | null
      hoveredTarget: WorkbenchTabDropTarget | null
      previewBounds: WorkbenchPreviewBounds | null
    }>
  >
  readonly setFilesPlaceholderActive: React.Dispatch<React.SetStateAction<boolean>>
  readonly setHintAnchorTabKey: React.Dispatch<React.SetStateAction<string | null>>
  readonly setLauncherFocusSeq: React.Dispatch<React.SetStateAction<Readonly<Record<WorkbenchDockGroup, number>>>>
  readonly setOpenToolTabIds: React.Dispatch<React.SetStateAction<string[]>>
  readonly setPendingNewToolIds: React.Dispatch<React.SetStateAction<string[]>>
  readonly setRawBottomHeight: (value: number | null) => void
  readonly setRawHints: (value: AgentWorkbenchHintsConfig) => Promise<void> | void
  readonly setRawRightWidthCustom: (value: boolean) => void
  readonly setRawStoredRightWidth: (value: number) => void
  readonly setRawWorkbenchConfig: (value: AgentWorkbenchConfig) => Promise<void> | void
  readonly setRightClaimSeq: React.Dispatch<React.SetStateAction<number>>
  readonly setTerminalPlaceholderActive: React.Dispatch<React.SetStateAction<boolean>>
  readonly storedRightWidth: number | null
  readonly tabMap: ReadonlyMap<string, WorkbenchOpenTab>
  readonly terminal: ReturnType<typeof useOptionalTerminalResources>
  readonly visibleTerminalTabs: readonly { readonly id: string; readonly title: string }[]
}

interface AgentWorkbenchActionRefs {
  readonly bottomToggleRef: React.RefObject<HTMLButtonElement | null>
  readonly configRef: React.RefObject<AgentWorkbenchConfig>
  readonly currentSessionIdRef: React.RefObject<string | null | undefined>
  readonly displayedNewToolIdsRef: React.RefObject<Set<string>>
  readonly dockStateRef: React.RefObject<WorkbenchDockState>
  readonly dragActiveRef: React.RefObject<boolean>
  readonly dragCleanupRef: React.RefObject<(() => void) | null>
  readonly hasLocalMutationForSessionRef: React.RefObject<boolean>
  readonly hintsRef: React.RefObject<AgentWorkbenchHintsConfig>
  readonly hydratedPlacementRef: React.RefObject<PersistedSessionTabGroups | null>
  readonly manualTerminalPendingRef: React.RefObject<{ group: WorkbenchDockGroup; targetKey?: string } | null>
  readonly pendingNewTabGroupRef: React.RefObject<WorkbenchDockGroup | null>
  readonly pendingRestorableToolIdsRef: React.RefObject<Set<string> | null>
  readonly pendingRestoreMaximizedRef: React.RefObject<AgentWorkbenchSessionMaximizedState | null | undefined>
  readonly pendingRestoreOpenRef: React.RefObject<{ right: boolean; bottom: boolean } | null>
  readonly rightClaimSeqRef: React.RefObject<number>
  readonly workbenchToggleRef: React.RefObject<HTMLButtonElement | null>
}

function createAgentWorkbenchActions(
  depsRef: { readonly current: AgentWorkbenchActionDeps },
  refs: AgentWorkbenchActionRefs
) {
  const requestLauncherFocus = (group: WorkbenchDockGroup) => {
    depsRef.current.setLauncherFocusSeq((current) => ({ ...current, [group]: current[group] + 1 }))
  }

  const claimRightWorkbench = () => {
    refs.rightClaimSeqRef.current += 1
    depsRef.current.setRightClaimSeq(refs.rightClaimSeqRef.current)
  }

  const persistMaximizedState = (nextState: WorkbenchDockState) => {
    const { sessionId } = depsRef.current
    if (!sessionId || !isValidAgentWorkbenchSessionKeySegment(sessionId)) return
    cacheService.set(
      agentWorkbenchMaximizedKey(sessionId),
      nextState.maximizedGroup
        ? {
            maximizedGroup: nextState.maximizedGroup,
            conversationSelected: Boolean(nextState.conversationSelected)
          }
        : null
    )
  }

  const persistDockState = (nextState: WorkbenchDockState) => {
    const { sessionId } = depsRef.current
    if (!sessionId || !isValidAgentWorkbenchSessionKeySegment(sessionId)) return
    const serialized = serializeWorkbenchDockState(nextState)
    refs.hasLocalMutationForSessionRef.current = true
    refs.hydratedPlacementRef.current = serialized
    refs.pendingRestoreMaximizedRef.current = null
    cacheService.setShared(agentWorkbenchTabGroupsKey(sessionId), {
      rightKeys: serialized.rightKeys ? [...serialized.rightKeys] : [],
      bottomKeys: serialized.bottomKeys ? [...serialized.bottomKeys] : [],
      rightActiveKey: serialized.rightActiveKey ?? null,
      bottomActiveKey: serialized.bottomActiveKey ?? null,
      rightOpen: Boolean(serialized.rightOpen),
      bottomOpen: Boolean(serialized.bottomOpen)
    })
    persistMaximizedState(nextState)
  }

  const updateHints = (patch: Partial<AgentWorkbenchHintsConfig>) => {
    const next: AgentWorkbenchHintsConfig = {
      ...refs.hintsRef.current,
      ...patch
    }
    refs.hintsRef.current = next
    void depsRef.current.setRawHints(next)
  }

  const updateConfig = (updater: (current: AgentWorkbenchConfig) => AgentWorkbenchConfig) => {
    const next = normalizeWorkbenchConfig(updater(refs.configRef.current))
    refs.configRef.current = next
    void depsRef.current.setRawWorkbenchConfig(next)
  }

  const dismissLauncherHint = () => {
    depsRef.current.setActiveHint((current) => (current === 'launcher' ? null : current))
    updateHints({ launcherHintDismissed: true })
  }

  const dismissTerminalDockHint = () => {
    depsRef.current.setActiveHint((current) => (current === 'terminal-dock' ? null : current))
    depsRef.current.setHintAnchorTabKey(null)
    updateHints({ terminalDockHintDismissed: true })
  }

  const disableAllTips = () => {
    depsRef.current.setActiveHint(null)
    depsRef.current.setHintAnchorTabKey(null)
    depsRef.current.setPendingNewToolIds([])
    refs.displayedNewToolIdsRef.current.clear()
    updateHints({
      tipsDisabled: true,
      launcherHintDismissed: true,
      terminalDockHintDismissed: true
    })
  }

  const restoreFocusToToggle = (group: WorkbenchDockGroup | null) => {
    const toggle = group === 'bottom' ? refs.bottomToggleRef : refs.workbenchToggleRef
    if (typeof requestAnimationFrame === 'undefined') {
      toggle.current?.focus()
      return
    }
    requestAnimationFrame(() => {
      toggle.current?.focus()
    })
  }

  const closeGroup = (group: WorkbenchDockGroup) => {
    if (refs.pendingRestoreOpenRef.current) refs.pendingRestoreOpenRef.current[group] = false
    const current = refs.dockStateRef.current
    if (!current.openByGroup[group]) return
    const next = closeWorkbenchGroup(current, group)
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistDockState(next)
  }

  const closeGroupAndRestoreFocus = (group: WorkbenchDockGroup) => {
    if (refs.pendingRestoreOpenRef.current) refs.pendingRestoreOpenRef.current[group] = false
    const next = closeWorkbenchGroup(refs.dockStateRef.current, group)
    const anyRemaining = next.openByGroup.right || next.openByGroup.bottom
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistDockState(next)
    if (!anyRemaining) {
      restoreFocusToToggle(group)
    }
  }

  const activateTabInGroup = (group: WorkbenchDockGroup, tabKey: string) => {
    const { onActivateFileSelection, sessionId, setDockState, tabMap, terminal } = depsRef.current
    if (refs.pendingRestoreOpenRef.current) refs.pendingRestoreOpenRef.current[group] = false
    const tab = tabMap.get(tabKey)
    if (tab?.kind === 'file') {
      onActivateFileSelection(tab.file)
    } else if (tab?.kind === 'browser' && sessionId) {
      browserRuntime.activate(sessionId, tab.pageId)
    } else if (tab?.kind === 'terminal') {
      terminal?.show(tab.id, tab.title, undefined, { openPanel: false })
    }
    if (group === 'right') claimRightWorkbench()
    const next = activateWorkbenchTabInGroup(refs.dockStateRef.current, group, tabKey)
    refs.dockStateRef.current = next
    setDockState(next)
    persistDockState(next)
    if (isNewTabKey(tabKey)) {
      requestLauncherFocus(group)
    }
  }

  const selectConversation = () => {
    const current = refs.dockStateRef.current
    if (!current.maximizedGroup || current.conversationSelected) return
    refs.pendingRestoreMaximizedRef.current = null
    const next = { ...current, conversationSelected: true }
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistMaximizedState(next)
  }

  const focusGroup = (group: WorkbenchDockGroup) => {
    const current = refs.dockStateRef.current
    if (current.lastFocusedGroup === group) return
    const next: WorkbenchDockState = { ...current, lastFocusedGroup: group }
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
  }

  const moveTabToGroup = (tabKey: string, targetGroup: WorkbenchDockGroup, options?: { insertIndex?: number }) => {
    const {
      activeHint,
      feasibility,
      onActivateFileSelection,
      sessionId,
      setActiveHint,
      setDockState,
      setHintAnchorTabKey,
      tabMap
    } = depsRef.current
    if (!feasibility[targetGroup].feasible) return
    if (refs.pendingRestoreOpenRef.current) refs.pendingRestoreOpenRef.current[targetGroup] = false
    if (targetGroup === 'right') claimRightWorkbench()
    const next = moveWorkbenchTabToGroup(refs.dockStateRef.current, tabKey, targetGroup, options)
    refs.dockStateRef.current = next
    setDockState(next)
    persistDockState(next)

    const tab = tabMap.get(tabKey)
    if (tab?.kind === 'file') {
      onActivateFileSelection(tab.file)
    } else if (tab?.kind === 'browser' && sessionId) {
      browserRuntime.activate(sessionId, tab.pageId)
    }

    if (activeHint === 'terminal-dock') {
      setActiveHint(null)
      setHintAnchorTabKey(null)
    }
    updateHints({ hasMovedDock: true, terminalDockHintDismissed: true })
  }

  const reorderGroupTabs = (group: WorkbenchDockGroup, nextKeys: readonly string[]) => {
    const next = reorderTabsWithinGroup(refs.dockStateRef.current, group, nextKeys)
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistDockState(next)
  }

  const closeTabKey = async (tabKey: string, options?: { skipPrompt?: boolean }): Promise<boolean> => {
    const {
      onCloseFileSelection,
      onCloseFlowTab,
      sessionId,
      setBrowserPlaceholderActive,
      setDockState,
      setFilesPlaceholderActive,
      setOpenToolTabIds,
      setTerminalPlaceholderActive,
      tabMap,
      terminal
    } = depsRef.current
    const targetSessionId = refs.currentSessionIdRef.current
    if (isNewTabKey(tabKey)) {
      const group = getTabGroup(refs.dockStateRef.current, tabKey)
      const next = closeWorkbenchTab(refs.dockStateRef.current, tabKey)
      const remainingOpen = next.openByGroup.right || next.openByGroup.bottom
      refs.dockStateRef.current = next
      setDockState(next)
      persistDockState(next)
      if (!remainingOpen) {
        restoreFocusToToggle(group)
      }
      return true
    }

    const tab = tabMap.get(tabKey)
    if (!tab) return true

    if (tab.kind === 'file-browser') {
      setFilesPlaceholderActive(false)
      terminal?.setTabs((current) => ({ ...current, fileBrowserOpen: false }))
    } else if (tab.kind === 'file') {
      const closed = await onCloseFileSelection(tab.file, options)
      if (refs.currentSessionIdRef.current !== targetSessionId) return false
      if (!closed) return false
    } else if (tab.kind === 'browser') {
      if (sessionId) browserRuntime.closePages(sessionId, [tab.pageId])
    } else if (tab.kind === 'browser-empty') {
      setBrowserPlaceholderActive(false)
    } else if (tab.kind === 'terminal') {
      if (!terminal) return false
      const result = await terminal.close(tab.id)
      if (refs.currentSessionIdRef.current !== targetSessionId) return false
      if (result !== 'closed') return false
    } else if (tab.kind === 'terminal-empty') {
      setTerminalPlaceholderActive(false)
    } else if (tab.kind === 'flow') {
      onCloseFlowTab?.(tab.toolCallId)
    } else if (tab.kind === 'changes' || tab.kind === 'trace' || tab.kind === 'plugin') {
      setOpenToolTabIds((current) => current.filter((id) => id !== tabKey))
    }

    if (refs.currentSessionIdRef.current !== targetSessionId) return false

    refs.pendingRestorableToolIdsRef.current?.delete(tabKey)
    const owningGroup = getTabGroup(refs.dockStateRef.current, tabKey)
    if (owningGroup && refs.pendingRestoreOpenRef.current) {
      refs.pendingRestoreOpenRef.current[owningGroup] = false
    }

    const next = closeWorkbenchTab(refs.dockStateRef.current, tabKey)
    const remainingOpen = next.openByGroup.right || next.openByGroup.bottom
    refs.dockStateRef.current = next
    setDockState(next)
    persistDockState(next)
    if (!remainingOpen) {
      restoreFocusToToggle(owningGroup)
    }
    return true
  }

  const notifyToolActivated = (
    toolId: string,
    options?: { manual?: boolean; group?: WorkbenchDockGroup; tabKey?: string }
  ) => {
    const { pendingNewToolSet, setPendingNewToolIds } = depsRef.current
    if (pendingNewToolSet.has(toolId)) {
      refs.displayedNewToolIdsRef.current.delete(toolId)
      setPendingNewToolIds((previous) => previous.filter((id) => id !== toolId))
    }
    if (toolId === 'terminal' && options?.manual) {
      refs.manualTerminalPendingRef.current = {
        group: options.group ?? 'right',
        targetKey: options.tabKey
      }
    }
  }

  const openNewTerminalInGroup = (
    group: WorkbenchDockGroup = 'right',
    options?: { manual?: boolean; replaceTabKey?: string | null }
  ) => {
    const { setDockState, setTerminalPlaceholderActive, terminal, visibleTerminalTabs } = depsRef.current
    if (!terminal || terminal.creating) return
    const targetSessionId = refs.currentSessionIdRef.current
    notifyToolActivated('terminal', { manual: options?.manual ?? true, group })
    refs.pendingNewTabGroupRef.current = group
    const replaceTabKey = options?.replaceTabKey ?? null
    if (!replaceTabKey && visibleTerminalTabs.length === 0) {
      if (group === 'right') claimRightWorkbench()
      setTerminalPlaceholderActive(true)
      const next = activateWorkbenchTabInGroup(refs.dockStateRef.current, group, 'terminal')
      refs.dockStateRef.current = next
      setDockState(next)
      persistDockState(next)
    }

    void terminal
      .create({ openPanel: false })
      .then((createdId) => {
        refs.pendingNewTabGroupRef.current = null
        depsRef.current.setTerminalPlaceholderActive(false)
        if (!createdId || refs.currentSessionIdRef.current !== targetSessionId) return
        if (group === 'right') claimRightWorkbench()
        const createdKey = `terminal:${createdId}`
        refs.manualTerminalPendingRef.current = { group, targetKey: createdKey }
        const current = refs.dockStateRef.current
        const oldKey = replaceTabKey && current.orderByGroup[group].includes(replaceTabKey) ? replaceTabKey : 'terminal'
        const updated = replaceWorkbenchTabInGroup(current, group, oldKey, createdKey, { forceTargetGroup: true })
        refs.dockStateRef.current = updated
        depsRef.current.setDockState(updated)
        persistDockState(updated)
      })
      .catch(() => {
        refs.pendingNewTabGroupRef.current = null
        depsRef.current.setTerminalPlaceholderActive(false)
      })
  }

  const reportFileTabActivated = (file: ArtifactPaneFileSelection, group?: WorkbenchDockGroup) => {
    const targetGroup = group ?? 'right'
    const key = buildFileTabKey(file)
    const next = ensureAndActivateWorkbenchTab(refs.dockStateRef.current, key, targetGroup)
    if (getTabGroup(next, key) === 'right') claimRightWorkbench()
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistDockState(next)
  }

  const reportFileBrowserOpened = (group: WorkbenchDockGroup = 'right') => {
    const { setDockState, setFilesPlaceholderActive, terminal } = depsRef.current
    setFilesPlaceholderActive(true)
    terminal?.setTabs((current) => (current.fileBrowserOpen ? current : { ...current, fileBrowserOpen: true }))
    const next = ensureAndActivateWorkbenchTab(refs.dockStateRef.current, 'files', group)
    if (getTabGroup(next, 'files') === 'right') claimRightWorkbench()
    refs.dockStateRef.current = next
    setDockState(next)
    persistDockState(next)
  }

  const reportBrowserPageOpened = (pageId: string, group: WorkbenchDockGroup = 'right') => {
    if (group === 'right') claimRightWorkbench()
    const key = `browser:${pageId}`
    const next = activateWorkbenchTabInGroup(refs.dockStateRef.current, group, key)
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistDockState(next)
  }

  const reportTerminalTabActivated = (tabKey: string, options?: { manual?: boolean; group?: WorkbenchDockGroup }) => {
    const preferred = options?.group ?? getTabGroup(refs.dockStateRef.current, tabKey) ?? 'right'
    notifyToolActivated('terminal', { manual: options?.manual, group: preferred, tabKey })
    const next = ensureAndActivateWorkbenchTab(refs.dockStateRef.current, tabKey, preferred)
    if (getTabGroup(next, tabKey) === 'right') claimRightWorkbench()
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistDockState(next)
  }

  const openTool = (
    toolId: string,
    options?: {
      readonly manual?: boolean
      readonly group?: WorkbenchDockGroup
      readonly createNew?: boolean
      readonly replaceTabKey?: string | null
    }
  ) => {
    const {
      activeFileSelection,
      browserControlEnabled,
      browserProfile,
      browserUrl,
      effectiveBrowserEnabled,
      fileTabs,
      onActivateFileSelection,
      pages,
      panelActions,
      sessionId,
      setBrowserPlaceholderActive,
      setDockState,
      setFilesPlaceholderActive,
      setOpenToolTabIds,
      terminal,
      visibleTerminalTabs
    } = depsRef.current
    const targetGroup: WorkbenchDockGroup = options?.group ?? 'right'
    const replaceTabKey = options?.replaceTabKey ?? null
    refs.pendingRestorableToolIdsRef.current?.delete(toolId)
    if (refs.pendingRestoreOpenRef.current) refs.pendingRestoreOpenRef.current[targetGroup] = false
    if (toolId === 'files') {
      if (!panelActions.canOpen('files')) return
      if (fileTabs.length > 0) {
        const preferredFile =
          activeFileSelection &&
          fileTabs.some((candidate) => buildFileTabKey(candidate) === buildFileTabKey(activeFileSelection))
            ? activeFileSelection
            : fileTabs[0]
        const key = buildFileTabKey(preferredFile)
        onActivateFileSelection(preferredFile)
        const next = replaceWorkbenchTabInGroup(refs.dockStateRef.current, targetGroup, replaceTabKey, key)
        if (getTabGroup(next, key) === 'right') claimRightWorkbench()
        refs.dockStateRef.current = next
        setDockState(next)
        persistDockState(next)
      } else {
        const existingOwner = getTabGroup(refs.dockStateRef.current, 'files')
        if (!existingOwner) {
          setFilesPlaceholderActive(true)
          terminal?.setTabs((current) => (current.fileBrowserOpen ? current : { ...current, fileBrowserOpen: true }))
        }
        const next = replaceWorkbenchTabInGroup(refs.dockStateRef.current, targetGroup, replaceTabKey, 'files')
        if (getTabGroup(next, 'files') === 'right') claimRightWorkbench()
        refs.dockStateRef.current = next
        setDockState(next)
        persistDockState(next)
      }
      notifyToolActivated('files', options)
      return
    }

    if (toolId === 'browser') {
      if (!effectiveBrowserEnabled || !browserControlEnabled || !panelActions.canOpen('browser')) return
      if (!options?.createNew && pages.length > 0) {
        const activePage = (sessionId ? browserRuntime.get(sessionId) : undefined) ?? pages[0]
        const key = `browser:${activePage.pageId}`
        if (sessionId) browserRuntime.activate(sessionId, activePage.pageId)
        const next = replaceWorkbenchTabInGroup(refs.dockStateRef.current, targetGroup, replaceTabKey, key)
        if (getTabGroup(next, key) === 'right') claimRightWorkbench()
        refs.dockStateRef.current = next
        setDockState(next)
        persistDockState(next)
      } else if (sessionId) {
        refs.pendingNewTabGroupRef.current = targetGroup
        const createdPageId =
          pages.length === 0 && browserUrl
            ? browserRuntime.openPage(sessionId, browserUrl, browserProfile)
            : browserRuntime.openStartPage(sessionId)
        if (createdPageId) {
          const key = `browser:${createdPageId}`
          const next = replaceWorkbenchTabInGroup(refs.dockStateRef.current, targetGroup, replaceTabKey, key, {
            forceTargetGroup: true
          })
          if (getTabGroup(next, key) === 'right') claimRightWorkbench()
          refs.dockStateRef.current = next
          setDockState(next)
          persistDockState(next)
        } else {
          refs.pendingNewTabGroupRef.current = null
          setBrowserPlaceholderActive(true)
          const next = replaceWorkbenchTabInGroup(refs.dockStateRef.current, targetGroup, replaceTabKey, 'browser', {
            forceTargetGroup: true
          })
          if (getTabGroup(next, 'browser') === 'right') claimRightWorkbench()
          refs.dockStateRef.current = next
          setDockState(next)
          persistDockState(next)
        }
      } else {
        setBrowserPlaceholderActive(true)
        const next = replaceWorkbenchTabInGroup(refs.dockStateRef.current, targetGroup, replaceTabKey, 'browser', {
          forceTargetGroup: true
        })
        if (getTabGroup(next, 'browser') === 'right') claimRightWorkbench()
        refs.dockStateRef.current = next
        setDockState(next)
        persistDockState(next)
      }
      notifyToolActivated('browser', options)
      return
    }

    if (toolId === 'terminal') {
      if (!panelActions.canOpen('terminal')) return
      if (options?.createNew || visibleTerminalTabs.length === 0) {
        openNewTerminalInGroup(targetGroup, { manual: options?.manual ?? true, replaceTabKey })
      } else {
        const preferredId =
          terminal?.tabs.selectedTerminalId &&
          visibleTerminalTabs.some((item) => item.id === terminal.tabs.selectedTerminalId)
            ? terminal.tabs.selectedTerminalId
            : visibleTerminalTabs[visibleTerminalTabs.length - 1].id
        const key = `terminal:${preferredId}`
        const owner = getTabGroup(refs.dockStateRef.current, key) ?? targetGroup
        const next = replaceWorkbenchTabInGroup(refs.dockStateRef.current, targetGroup, replaceTabKey, key)
        if (getTabGroup(next, key) === 'right') claimRightWorkbench()
        refs.dockStateRef.current = next
        setDockState(next)
        persistDockState(next)
        notifyToolActivated('terminal', { manual: options?.manual, group: owner, tabKey: key })
        terminal?.show(preferredId, undefined, undefined, { openPanel: false })
      }
      return
    }

    if (!panelActions.canOpen(toolId)) return
    setOpenToolTabIds((current) => (current.includes(toolId) ? current : [...current, toolId]))
    const next = replaceWorkbenchTabInGroup(refs.dockStateRef.current, targetGroup, replaceTabKey, toolId)
    if (getTabGroup(next, toolId) === 'right') claimRightWorkbench()
    refs.dockStateRef.current = next
    setDockState(next)
    persistDockState(next)
    notifyToolActivated(toolId, options)
  }

  const openNewTab = (group: WorkbenchDockGroup = 'right') => {
    if (refs.pendingRestoreOpenRef.current) refs.pendingRestoreOpenRef.current[group] = false
    if (group === 'right') claimRightWorkbench()
    const next = openWorkbenchNewTab(refs.dockStateRef.current, group)
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistDockState(next)
    requestLauncherFocus(group)
  }

  const toggleWorkbench = (group: WorkbenchDockGroup) => {
    const { feasibility, rightWorkbenchOpen, setDockState, tabMap } = depsRef.current
    // Opening or closing Right remounts both toggles in the opposite header.
    const current = refs.dockStateRef.current
    const activeKey = current.activeKeyByGroup[group]
    const hasTab = activeKey && tabMap.has(activeKey)
    const isGroupOpen = group === 'right' ? rightWorkbenchOpen : current.openByGroup[group]
    if (group === 'right' && (isGroupOpen || hasTab) && document.activeElement === refs.workbenchToggleRef.current)
      restoreFocusToToggle(group)
    if (isGroupOpen) {
      closeGroup(group)
      return
    }
    if (group === 'bottom' && !feasibility.bottom.feasible) return
    if (refs.pendingRestoreOpenRef.current) refs.pendingRestoreOpenRef.current[group] = false
    if (group === 'right') claimRightWorkbench()
    if (!hasTab) requestLauncherFocus(group)
    const next = hasTab
      ? activateWorkbenchTabInGroup(current, group, activeKey)
      : openWorkbenchNewTab({ ...current, maximizedGroup: null }, group)
    refs.dockStateRef.current = next
    setDockState(next)
    persistDockState(next)
  }

  const toggleGroupMaximized = (group: WorkbenchDockGroup) => {
    const current = refs.dockStateRef.current
    const activeKey = current.activeKeyByGroup[group]
    if (!depsRef.current.canTabMaximize(activeKey)) return
    refs.pendingRestoreMaximizedRef.current = null
    const nextMaximized = current.maximizedGroup !== group
    const next = setWorkbenchGroupMaximized(current, group, nextMaximized)
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistMaximizedState(next)
  }

  const restoreDockedAll = () => {
    refs.pendingRestoreMaximizedRef.current = null
    const next: WorkbenchDockState = { ...refs.dockStateRef.current, maximizedGroup: null, conversationSelected: false }
    refs.dockStateRef.current = next
    depsRef.current.setDockState(next)
    persistMaximizedState(next)
  }

  const reorderGridTools = (nextOrderIds: readonly string[]) => {
    depsRef.current.setActiveHint((current) => (current === 'launcher' ? null : current))
    updateHints({ launcherHintDismissed: true })
    updateConfig((current) => reorderWorkbenchOrder(current, nextOrderIds))
  }

  const moveTool = (toolId: string, delta: -1 | 1, scopeIds?: readonly string[]) => {
    depsRef.current.setActiveHint((current) => (current === 'launcher' ? null : current))
    updateHints({ launcherHintDismissed: true })
    const resolvedScope = scopeIds ?? depsRef.current.orderedTools.map((item) => item.id)
    updateConfig((current) => moveToolByDelta(current, toolId, delta, resolvedScope))
  }

  const reorderPins = (nextPinnedIds: readonly string[]) => {
    depsRef.current.setActiveHint((current) => (current === 'launcher' ? null : current))
    updateHints({ launcherHintDismissed: true })
    updateConfig((current) => reorderPinnedTools(current, nextPinnedIds))
  }

  const movePin = (toolId: string, delta: -1 | 1) => {
    depsRef.current.setActiveHint((current) => (current === 'launcher' ? null : current))
    updateHints({ launcherHintDismissed: true })
    const scopePinnedIds = depsRef.current.pinnedTools.map((item) => item.id)
    updateConfig((current) => movePinnedToolByDelta(current, toolId, delta, scopePinnedIds))
  }

  const togglePin = (toolId: string) => {
    depsRef.current.setActiveHint((current) => (current === 'launcher' ? null : current))
    updateHints({ launcherHintDismissed: true })
    updateConfig((current) => togglePinTool(current, toolId))
  }

  const setToolHidden = (toolId: string, hidden: boolean) => {
    updateConfig((current) => setToolHiddenInConfig(current, toolId, hidden))
  }

  const restoreDefaults = () => {
    const { setDockState, setRawBottomHeight, setRawRightWidthCustom, setRawStoredRightWidth, setRawWorkbenchConfig } =
      depsRef.current
    refs.pendingRestorableToolIdsRef.current?.clear()
    if (refs.pendingRestoreOpenRef.current) {
      refs.pendingRestoreOpenRef.current = { right: false, bottom: false }
    }
    void setRawWorkbenchConfig({
      ...DEFAULT_AGENT_WORKBENCH_CONFIG,
      order: [...DEFAULT_AGENT_WORKBENCH_CONFIG.order],
      pinnedIds: [...DEFAULT_AGENT_WORKBENCH_CONFIG.pinnedIds],
      hiddenIds: [...DEFAULT_AGENT_WORKBENCH_CONFIG.hiddenIds]
    })
    setRawRightWidthCustom(false)
    setRawStoredRightWidth(ARTIFACT_RIGHT_PANE_DEFAULT_WIDTH)
    setRawBottomHeight(null)
    const next = mergeAllTabsToRightGroup(refs.dockStateRef.current)
    refs.dockStateRef.current = next
    setDockState(next)
    persistDockState(next)
  }

  const startTabDrag = (tabKey: string, sourceGroup: WorkbenchDockGroup, event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || refs.dockStateRef.current.maximizedGroup !== null) return
    const mainRegionEl = event.currentTarget.closest('[data-chat-app-shell-main-region]')
    if (!(mainRegionEl instanceof HTMLElement)) return

    const startX = event.clientX
    const startY = event.clientY
    refs.dragCleanupRef.current?.()

    const resolvePreview = (clientX: number, clientY: number) => {
      const rect = mainRegionEl.getBoundingClientRect()
      const state = refs.dockStateRef.current
      const rightPaneEl = state.openByGroup.right ? mainRegionEl.querySelector('[data-right-pane]') : null
      const bottomPaneEl = state.openByGroup.bottom ? mainRegionEl.querySelector('[data-bottom-pane]') : null
      const rightRaw = rightPaneEl instanceof HTMLElement ? rightPaneEl.getBoundingClientRect() : null
      const bottomRaw = bottomPaneEl instanceof HTMLElement ? bottomPaneEl.getBoundingClientRect() : null

      const layout: WorkbenchTabDragLayout = {
        mainRect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        rightPaneRect:
          rightRaw && rightRaw.width > 0
            ? { left: rightRaw.left, top: rightRaw.top, width: rightRaw.width, height: rightRaw.height }
            : null,
        bottomPaneRect:
          bottomRaw && bottomRaw.height > 0
            ? { left: bottomRaw.left, top: bottomRaw.top, width: bottomRaw.width, height: bottomRaw.height }
            : null,
        sourceGroup
      }

      const {
        bottomHeight,
        feasibility,
        panelActivePaneWidth: panePolicy,
        rightWidthCustom,
        storedRightWidth
      } = depsRef.current
      const dropTarget = resolveTabDockDragTarget({ x: clientX, y: clientY }, layout, feasibility)
      if (!dropTarget) return { dropTarget: null, previewBounds: null }

      const effectiveRightMinWidth =
        rect.width >= WORKBENCH_RIGHT_MIN_WIDTH + WORKBENCH_RIGHT_CONVERSATION_MIN_WIDTH
          ? Math.max(panePolicy.minWidth, WORKBENCH_RIGHT_MIN_WIDTH)
          : panePolicy.minWidth
      const rightPolicy = { ...panePolicy, minWidth: effectiveRightMinWidth }
      const customizedRight = isWorkbenchRightWidthCustomized(rightWidthCustom, storedRightWidth)
      const resolvedRightWidth = resolveWorkbenchRightWidth(
        rect.width,
        customizedRight ? storedRightWidth : null,
        rightPolicy,
        !customizedRight
      )
      const resolvedBottomHeight = resolveDockedBottomHeight(rect.height, bottomHeight)
      const sourceWillCollapse = state.orderByGroup[sourceGroup].length <= 1
      return {
        dropTarget,
        previewBounds: computeTabDockPreviewBounds(
          dropTarget,
          layout,
          resolvedRightWidth,
          resolvedBottomHeight,
          sourceWillCollapse
        )
      }
    }

    const finish = (commitTarget: WorkbenchTabDropTarget | null) => {
      cleanup()
      depsRef.current.setDragState({
        active: false,
        draggedTabKey: null,
        sourceGroup: null,
        hoveredTarget: null,
        previewBounds: null
      })
      if (commitTarget) {
        moveTabToGroup(tabKey, commitTarget.target)
      }
    }

    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (!refs.dragActiveRef.current) {
        const distance = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY)
        if (distance < DOCK_DRAG_THRESHOLD_PX) return
        refs.dragActiveRef.current = true
      }
      const { dropTarget, previewBounds } = resolvePreview(moveEvent.clientX, moveEvent.clientY)
      depsRef.current.setDragState({
        active: true,
        draggedTabKey: tabKey,
        sourceGroup,
        hoveredTarget: dropTarget,
        previewBounds
      })
    }

    const handlePointerUp = (upEvent: PointerEvent) => {
      if (!refs.dragActiveRef.current) {
        finish(null)
        return
      }
      const { dropTarget } = resolvePreview(upEvent.clientX, upEvent.clientY)
      finish(dropTarget)
    }

    const handleKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault()
        keyEvent.stopPropagation()
        finish(null)
      }
    }

    const handleCancel = () => {
      finish(null)
    }

    const cleanup = () => {
      refs.dragActiveRef.current = false
      window.removeEventListener('pointermove', handlePointerMove, true)
      window.removeEventListener('pointerup', handlePointerUp, true)
      window.removeEventListener('pointercancel', handleCancel, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('blur', handleCancel)
      refs.dragCleanupRef.current = null
    }

    refs.dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', handlePointerMove, true)
    window.addEventListener('pointerup', handlePointerUp, true)
    window.addEventListener('pointercancel', handleCancel, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('blur', handleCancel)
  }

  const cleanupTabDrag = () => {
    refs.dragCleanupRef.current?.()
  }

  return {
    activateTabInGroup,
    claimRightWorkbench,
    cleanupTabDrag,
    closeGroup,
    closeGroupAndRestoreFocus,
    closeTabKey,
    disableAllTips,
    dismissLauncherHint,
    dismissTerminalDockHint,
    focusGroup,
    movePin,
    moveTabToGroup,
    moveTool,
    notifyToolActivated,
    openNewTab,
    openNewTerminalInGroup,
    openTool,
    persistDockState,
    persistMaximizedState,
    reorderGridTools,
    reorderGroupTabs,
    reorderPins,
    reportBrowserPageOpened,
    reportFileBrowserOpened,
    reportFileTabActivated,
    reportTerminalTabActivated,
    requestLauncherFocus,
    restoreDefaults,
    restoreDockedAll,
    selectConversation,
    setToolHidden,
    startTabDrag,
    toggleGroupMaximized,
    togglePin,
    toggleWorkbench,
    updateHints
  }
}

export interface AgentWorkbenchProviderProps {
  sessionId: string | null | undefined
  agentAvatar?: string
  workspaceKey?: string
  filesReadiness?: 'ready' | 'pending' | 'unavailable'
  browserEnabled?: boolean
  pluginLaunchers: readonly PluginRightPanelLauncherMeta[]
  pluginCapabilities: readonly WorkbenchPluginCapabilityMeta[]
  fileTabs: readonly ArtifactPaneFileSelection[]
  activeFileSelection: ArtifactPaneFileSelection | null
  dirtyFileKeys: ReadonlySet<string>
  flowTab: WorkbenchFlowTabMeta | null
  browserUrl: string | null
  browserProfile:
    | typeof WebviewSecurityProfile.AgentBrowser
    | typeof WebviewSecurityProfile.AgentDevPreview
    | typeof WebviewSecurityProfile.AgentHtmlArtifact
  onActivateFileSelection: (file: ArtifactPaneFileSelection) => void
  onCloseFileSelection: (file: ArtifactPaneFileSelection, options?: { skipPrompt?: boolean }) => Promise<boolean>
  onCloseFlowTab?: (toolCallId: string) => void
  onBottomOpenChange?: (open: boolean) => void
  children: ReactNode
}

export function AgentWorkbenchProvider({
  sessionId,
  agentAvatar,
  workspaceKey,
  filesReadiness = 'ready',
  browserEnabled = true,
  pluginLaunchers,
  pluginCapabilities,
  fileTabs,
  activeFileSelection,
  dirtyFileKeys,
  flowTab,
  browserUrl,
  browserProfile,
  onActivateFileSelection,
  onCloseFileSelection,
  onCloseFlowTab,
  onBottomOpenChange,
  children
}: AgentWorkbenchProviderProps) {
  const { t, i18n } = useTranslation()
  const pluginBundleVersion = usePluginAnyI18nBundleVersion(i18n?.store)
  const panel = useRightPanelState()
  const panelActions = useRightPanelActions()
  const terminal = useOptionalTerminalResources()

  const [rawWorkbenchConfig, setRawWorkbenchConfig] = usePreference('agent.workbench.config')
  const [rawHints, setRawHints] = usePreference('agent.workbench.hints')
  const [browserControlEnabled] = usePreference('app.browser.agent_control.enabled')
  const sessionTabGroupsKey =
    sessionId && isValidAgentWorkbenchSessionKeySegment(sessionId) ? agentWorkbenchTabGroupsKey(sessionId) : null
  const rawSavedForSession = useSharedCacheValue(sessionTabGroupsKey ?? AGENT_WORKBENCH_TAB_GROUPS_EMPTY_KEY)

  const [rawRightWidthCustom, setRawRightWidthCustom] = useWindowScopedPersistCache(
    'ui.agent.workbench.right_width_custom',
    'ui.window.agent.workbench.right_width_custom'
  )
  const [rawStoredRightWidth, setRawStoredRightWidth] = useWindowScopedPersistCache(
    ARTIFACT_RIGHT_PANE_CACHE_KEY,
    getRightPaneWindowCacheKey(ARTIFACT_RIGHT_PANE_CACHE_KEY)
  )
  const [rawBottomHeight, setRawBottomHeight] = useWindowScopedPersistCache(
    'ui.agent.workbench.bottom_height',
    'ui.window.agent.workbench.bottom_height'
  )

  const rightWidthCustom = typeof rawRightWidthCustom === 'boolean' ? rawRightWidthCustom : false
  const storedRightWidth =
    typeof rawStoredRightWidth === 'number' && Number.isFinite(rawStoredRightWidth) ? rawStoredRightWidth : null
  const bottomHeight = typeof rawBottomHeight === 'number' && Number.isFinite(rawBottomHeight) ? rawBottomHeight : null

  const [shortcutsBrowserEnabledOverride, setShortcutsBrowserEnabledOverride] = useState<boolean | undefined>(undefined)
  const effectiveBrowserEnabled = browserEnabled && (shortcutsBrowserEnabledOverride ?? true)

  const config = useMemo(() => normalizeWorkbenchConfig(rawWorkbenchConfig), [rawWorkbenchConfig])
  const hints = useMemo(() => normalizeHintsConfig(rawHints), [rawHints])
  const hintsRef = useRef(hints)
  const configRef = useRef(config)
  const currentSessionIdRef = useRef(sessionId)

  const pages = useSyncExternalStore(browserRuntime.subscribe, () =>
    sessionId ? browserRuntime.getPages(sessionId) : EMPTY_BROWSER_PAGES
  )

  const savedForSession = useMemo<PersistedSessionTabGroups | null>(() => {
    if (!sessionTabGroupsKey || !rawSavedForSession) return null
    return rawSavedForSession
  }, [rawSavedForSession, sessionTabGroupsKey])

  const hasLocalMutationForSessionRef = useRef(false)
  const suppressLateHydrationRef = useRef(false)
  const hydratedPlacementRef = useRef<PersistedSessionTabGroups | null>(savedForSession)

  const [trackedSessionId, setTrackedSessionId] = useState<string | null | undefined>(sessionId)
  const [openToolTabIds, setOpenToolTabIds] = useState<string[]>(() =>
    extractRestorableToolTabIds(
      savedForSession,
      pluginCapabilities,
      panelActions.canOpen('trace'),
      panelActions.canOpen('changes')
    )
  )
  const pendingRestorableToolIdsRef = useRef<Set<string> | null>(null)
  if (pendingRestorableToolIdsRef.current === null) {
    pendingRestorableToolIdsRef.current = new Set(
      extractSavedToolCandidates(savedForSession).filter((id) => !openToolTabIds.includes(id))
    )
  }
  const pendingRestoreOpenRef = useRef<{ right: boolean; bottom: boolean } | null>(null)
  if (pendingRestoreOpenRef.current === null) {
    pendingRestoreOpenRef.current = {
      right: Boolean(savedForSession?.rightOpen),
      bottom: Boolean(savedForSession?.bottomOpen)
    }
  }
  const initialSavedMaximized = readSavedMaximizedForSession(sessionId)
  const pendingRestoreMaximizedRef = useRef<AgentWorkbenchSessionMaximizedState | null | undefined>(undefined)
  if (pendingRestoreMaximizedRef.current === undefined) {
    pendingRestoreMaximizedRef.current = initialSavedMaximized
  }
  const lostSessionIdsRef = useRef<Set<string>>(new Set())
  const pendingClearRecoveredFilesRef = useRef<string | null>(null)
  const [terminalPlaceholderActive, setTerminalPlaceholderActive] = useState(false)
  const [filesPlaceholderActive, setFilesPlaceholderActive] = useState(false)
  const [browserPlaceholderActive, setBrowserPlaceholderActive] = useState(false)
  const [dockState, setDockState] = useState<WorkbenchDockState>(() =>
    createInitialWorkbenchDockState(savedForSession, initialSavedMaximized)
  )

  // Reset per-session dock state synchronously before child panes paint on session switch (AC8),
  // preserving carried-over workspace file tabs when staying in an open files pane within the same workspace.
  if (trackedSessionId !== sessionId) {
    const prevTrackedSessionId = trackedSessionId
    setTrackedSessionId(sessionId)
    hasLocalMutationForSessionRef.current = false
    setTerminalPlaceholderActive(false)
    setFilesPlaceholderActive(false)
    setBrowserPlaceholderActive(false)
    if (prevTrackedSessionId && !sessionId) {
      lostSessionIdsRef.current.add(prevTrackedSessionId)
    }
    const recoveredLostSession = Boolean(sessionId && lostSessionIdsRef.current.has(sessionId))
    if (sessionId && recoveredLostSession) {
      lostSessionIdsRef.current.delete(sessionId)
      pendingClearRecoveredFilesRef.current = sessionId
    }
    const restoredReady = recoveredLostSession
      ? []
      : extractRestorableToolTabIds(
          savedForSession,
          pluginCapabilities,
          panelActions.canOpen('trace'),
          panelActions.canOpen('changes')
        )
    setOpenToolTabIds(restoredReady)
    const keptWorkspaceFiles =
      !savedForSession && !recoveredLostSession && dockState.openByGroup.right && panel.activePanelId === 'files'
        ? fileTabs.filter((tab) => tab.previewType !== 'file')
        : []
    suppressLateHydrationRef.current = recoveredLostSession || keptWorkspaceFiles.length > 0
    if (recoveredLostSession) {
      pendingRestorableToolIdsRef.current = new Set()
      pendingRestoreOpenRef.current = { right: false, bottom: false }
      pendingRestoreMaximizedRef.current = null
      hydratedPlacementRef.current = null
      setDockState(createInitialWorkbenchDockState(null))
    } else if (keptWorkspaceFiles.length > 0) {
      const keptKeys = keptWorkspaceFiles.map(buildFileTabKey)
      const keptActiveKey =
        activeFileSelection && activeFileSelection.previewType !== 'file'
          ? buildFileTabKey(activeFileSelection)
          : keptKeys[0]
      const carriedState: WorkbenchDockState = {
        orderByGroup: { right: keptKeys, bottom: [] },
        activeKeyByGroup: { right: keptActiveKey, bottom: null },
        openByGroup: { right: true, bottom: false },
        maximizedGroup: null,
        lastFocusedGroup: 'right',
        preferredOpenGroups: { right: true, bottom: false }
      }
      pendingRestorableToolIdsRef.current = new Set()
      pendingRestoreOpenRef.current = { right: false, bottom: false }
      pendingRestoreMaximizedRef.current = null
      hydratedPlacementRef.current = serializeWorkbenchDockState(carriedState)
      setDockState(carriedState)
    } else {
      const savedMaximized = readSavedMaximizedForSession(sessionId)
      pendingRestorableToolIdsRef.current = new Set(
        extractSavedToolCandidates(savedForSession).filter((id) => !restoredReady.includes(id))
      )
      pendingRestoreOpenRef.current = {
        right: Boolean(savedForSession?.rightOpen),
        bottom: Boolean(savedForSession?.bottomOpen)
      }
      pendingRestoreMaximizedRef.current = savedMaximized
      hydratedPlacementRef.current = savedForSession
      setDockState(createInitialWorkbenchDockState(savedForSession, savedMaximized))
    }
  } else if (
    sessionId &&
    savedForSession &&
    hydratedPlacementRef.current === null &&
    !hasLocalMutationForSessionRef.current &&
    !suppressLateHydrationRef.current
  ) {
    const savedMaximized = readSavedMaximizedForSession(sessionId)
    const restoredReady = extractRestorableToolTabIds(
      savedForSession,
      pluginCapabilities,
      panelActions.canOpen('trace'),
      panelActions.canOpen('changes')
    )
    setOpenToolTabIds(restoredReady)
    pendingRestorableToolIdsRef.current = new Set(
      extractSavedToolCandidates(savedForSession).filter((id) => !restoredReady.includes(id))
    )
    pendingRestoreOpenRef.current = {
      right: Boolean(savedForSession.rightOpen),
      bottom: Boolean(savedForSession.bottomOpen)
    }
    pendingRestoreMaximizedRef.current = savedMaximized
    hydratedPlacementRef.current = savedForSession
    setDockState(createInitialWorkbenchDockState(savedForSession, savedMaximized))
  }

  const dockStateRef = useRef(dockState)
  dockStateRef.current = dockState
  const pendingNewTabGroupRef = useRef<WorkbenchDockGroup | null>(null)
  const [launcherFocusSeq, setLauncherFocusSeq] = useState<Readonly<Record<WorkbenchDockGroup, number>>>({
    right: 0,
    bottom: 0
  })
  const [mainRegionSize, setMainRegionSize] = useState<MainRegionSize | null>(null)
  const [customizeOpen, setCustomizeOpen] = useState(false)
  const [activeHint, setActiveHint] = useState<WorkbenchActiveHint>(null)
  const [hintAnchorTabKey, setHintAnchorTabKey] = useState<string | null>(null)
  const [pendingNewToolIds, setPendingNewToolIds] = useState<string[]>([])
  const displayedNewToolIdsRef = useRef<Set<string>>(new Set())
  const manualTerminalPendingRef = useRef<{ group: WorkbenchDockGroup; targetKey?: string } | null>(null)
  const hintedTerminalShownRef = useRef(false)
  const bottomToggleRef = useRef<HTMLButtonElement | null>(null)
  const workbenchToggleRef = useRef<HTMLButtonElement | null>(null)
  const expectedPanelSyncRef = useRef<{ open: boolean; panelId: string | undefined } | null>(null)
  const [rightClaimSeq, setRightClaimSeq] = useState(0)
  const rightClaimSeqRef = useRef(0)
  const handledRightClaimSeqRef = useRef(0)
  const prevObservedPanelRef = useRef<{
    sessionId: string | null | undefined
    open: boolean
    panelId: string | undefined
    seq: number
  }>({
    sessionId,
    open: false,
    panelId: undefined,
    seq: -1
  })
  const prevActiveFileKeyRef = useRef<string | null>(null)
  const prevTerminalShowSeqRef = useRef(terminal?.showSeq ?? 0)
  const [dragState, setDragState] = useState<{
    active: boolean
    draggedTabKey: string | null
    sourceGroup: WorkbenchDockGroup | null
    hoveredTarget: WorkbenchTabDropTarget | null
    previewBounds: WorkbenchPreviewBounds | null
  }>({
    active: false,
    draggedTabKey: null,
    sourceGroup: null,
    hoveredTarget: null,
    previewBounds: null
  })
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const dragActiveRef = useRef(false)

  const eligibleDescriptors = useMemo(() => {
    const items: WorkbenchToolDescriptor[] = []
    if (panelActions.canOpen('files')) {
      items.push({ id: 'files', kind: 'builtin', defaultOrder: 10, canMaximize: true })
    }
    if (panelActions.canOpen('changes')) {
      items.push({ id: 'changes', kind: 'builtin', defaultOrder: 15, canMaximize: true })
    }
    if (effectiveBrowserEnabled && browserControlEnabled && panelActions.canOpen('browser')) {
      items.push({ id: 'browser', kind: 'builtin', defaultOrder: 20, canMaximize: true })
    }
    if (panelActions.canOpen('terminal')) {
      items.push({ id: 'terminal', kind: 'builtin', defaultOrder: 30, canMaximize: true })
    }
    if (panelActions.canOpen('trace')) {
      items.push({ id: 'trace', kind: 'builtin', defaultOrder: 40, canMaximize: false })
    }
    for (const plugin of pluginLaunchers) {
      if (!panelActions.canOpen(plugin.id)) continue
      const identity = panelActions.getEntryIdentity?.(plugin.id)
      items.push({
        id: plugin.id,
        kind: 'plugin',
        pluginId: plugin.pluginId,
        defaultOrder: plugin.defaultOrder,
        canMaximize: identity?.canMaximize ?? true
      })
    }
    return items
  }, [browserControlEnabled, effectiveBrowserEnabled, panelActions, pluginLaunchers])

  const reconciled = useMemo(() => reconcileWorkbenchTools(config, eligibleDescriptors), [config, eligibleDescriptors])
  const pluginMetaById = useMemo(() => new Map(pluginLaunchers.map((meta) => [meta.id, meta])), [pluginLaunchers])
  const pluginCapById = useMemo(() => new Map(pluginCapabilities.map((cap) => [cap.id, cap])), [pluginCapabilities])

  const eligibleToolIds = useMemo(() => eligibleDescriptors.map((item) => item.id), [eligibleDescriptors])
  const allPluginIds = useMemo(() => pluginLaunchers.map((item) => item.id), [pluginLaunchers])

  const newToolDetection = useMemo(
    () => detectNewlyInstalledToolIds(hints.seenToolIds, eligibleToolIds, allPluginIds),
    [allPluginIds, eligibleToolIds, hints.seenToolIds]
  )

  const visibleTerminalTabs = useMemo(
    () =>
      terminal ? terminal.tabs.terminals.filter((item) => !terminal.tabs.hiddenTerminalIds.includes(item.id)) : [],
    [terminal]
  )

  const availableTabs = useMemo<WorkbenchOpenTab[]>(() => {
    pluginBundleVersion
    const result: WorkbenchOpenTab[] = []
    if (
      fileTabs.length === 0 &&
      (terminal?.tabs.fileBrowserOpen || filesPlaceholderActive) &&
      panelActions.canOpen('files')
    ) {
      result.push({ kind: 'file-browser', key: 'files', label: t('agent.right_pane.tabs.files') })
    }
    for (const file of fileTabs) {
      const key = buildFileTabKey(file)
      result.push({
        kind: 'file',
        key,
        file,
        dirty: dirtyFileKeys.has(key)
      })
    }
    if (browserPlaceholderActive && pages.length === 0) {
      result.push({ kind: 'browser-empty', key: 'browser', label: t('agent.right_pane.tabs.browser') })
    }
    for (const page of pages) {
      result.push({
        kind: 'browser',
        key: `browser:${page.pageId}`,
        pageId: page.pageId,
        page
      })
    }
    if (terminalPlaceholderActive && visibleTerminalTabs.length === 0) {
      result.push({ kind: 'terminal-empty', key: 'terminal', label: t('terminal.title') })
    }
    for (const item of visibleTerminalTabs) {
      const resource = terminal?.resources.find((candidate) => candidate.id === item.id)
      const title =
        (resource?.process.kind === 'running' && resource.shellFacts?.kind === 'program'
          ? resource.shellFacts.command?.replace(/\s+/gu, ' ').trim()
          : null) || item.title
      result.push({
        kind: 'terminal',
        key: `terminal:${item.id}`,
        id: item.id,
        title
      })
    }
    for (const toolId of openToolTabIds) {
      if (toolId === 'changes') {
        if (panelActions.canOpen('changes')) {
          result.push({ kind: 'changes', key: 'changes', label: t('agent.right_pane.tabs.changes') })
        }
        continue
      }
      if (toolId === 'trace') {
        if (panelActions.canOpen('trace')) {
          result.push({ kind: 'trace', key: 'trace', label: t('trace.label') })
        }
        continue
      }
      const cap = pluginCapById.get(toolId)
      if (!cap || cap.readiness !== 'ready') continue
      const label =
        typeof cap.title === 'string' && cap.title.length > 0
          ? cap.title
          : cap.titleKey
            ? translatePluginTitleKey(cap.pluginId, cap.titleKey, i18n, t)
            : cap.id
      result.push({
        kind: 'plugin',
        key: cap.id,
        id: cap.id,
        instanceKey: cap.instanceKey,
        whenHidden: cap.whenHidden,
        pluginId: cap.pluginId,
        label,
        canMaximize: cap.canMaximize ?? true
      })
    }
    if (flowTab) {
      result.push({
        kind: 'flow',
        key: `flow:${flowTab.toolCallId}`,
        toolCallId: flowTab.toolCallId,
        label: flowTab.title,
        agentId: flowTab.agentId,
        role: flowTab.role,
        flowKind: flowTab.flowKind,
        status: flowTab.status
      })
    }

    const terminalOrder = terminal?.tabs.order ?? []
    result.sort((a, b) => {
      const left = terminalOrder.indexOf(a.key)
      const right = terminalOrder.indexOf(b.key)
      if (left < 0 && right < 0) return 0
      return (left < 0 ? Number.POSITIVE_INFINITY : left) - (right < 0 ? Number.POSITIVE_INFINITY : right)
    })
    return result
  }, [
    browserPlaceholderActive,
    dirtyFileKeys,
    fileTabs,
    filesPlaceholderActive,
    flowTab,
    i18n,
    openToolTabIds,
    pages,
    panelActions,
    pluginBundleVersion,
    pluginCapById,
    t,
    terminal?.resources,
    terminal?.tabs.fileBrowserOpen,
    terminal?.tabs.order,
    terminalPlaceholderActive,
    visibleTerminalTabs
  ])

  const tabMap = useMemo(() => {
    const map = new Map<string, WorkbenchOpenTab>()
    for (const tab of availableTabs) {
      map.set(tab.key, tab)
    }
    return map
  }, [availableTabs])

  const availableKeys = useMemo(() => availableTabs.map((tab) => tab.key), [availableTabs])

  // Called synchronously during render by AgentWorkbenchGroupPane, so close over current render maps.
  const canTabMaximize = useCallback(
    (tabKey: string | null): boolean => {
      if (!tabKey || isNewTabKey(tabKey)) return false
      if (tabKey === 'trace' || tabKey.startsWith('flow:')) return false
      const tab = tabMap.get(tabKey)
      if (tab?.kind === 'plugin') return tab.canMaximize
      const cap = pluginCapById.get(tabKey)
      if (cap) return cap.canMaximize ?? true
      return true
    },
    [pluginCapById, tabMap]
  )

  const feasibility = useMemo(
    () => evaluateWorkbenchDockFeasibility(mainRegionSize, panel.activePaneWidth.minWidth),
    [mainRegionSize, panel.activePaneWidth.minWidth]
  )

  const isRightNonWorkbench = panel.presentationOpen && !isWorkbenchPanelId(panel.activePanelId)
  const rightWorkbenchOpen = dockState.openByGroup.right && !isRightNonWorkbench
  const bottomWorkbenchOpen = dockState.openByGroup.bottom
  const isWorkbenchOpen = rightWorkbenchOpen || bottomWorkbenchOpen

  const pendingNewToolSet = useMemo(() => new Set(pendingNewToolIds), [pendingNewToolIds])

  const activeRightToolId = rightWorkbenchOpen ? getWorkbenchToolIdForTabKey(dockState.activeKeyByGroup.right) : null
  const activeBottomToolId = bottomWorkbenchOpen ? getWorkbenchToolIdForTabKey(dockState.activeKeyByGroup.bottom) : null

  const decorateParams = useMemo(() => {
    pluginBundleVersion
    return {
      activeBottomToolId,
      activeRightToolId,
      lastFocusedGroup: dockState.lastFocusedGroup,
      hintsTipsDisabled: hints.tipsDisabled,
      i18n,
      pendingNewToolSet,
      pluginCapById,
      pluginMetaById,
      t
    }
  }, [
    activeBottomToolId,
    activeRightToolId,
    dockState.lastFocusedGroup,
    hints.tipsDisabled,
    i18n,
    pendingNewToolSet,
    pluginBundleVersion,
    pluginCapById,
    pluginMetaById,
    t
  ])

  const orderedTools = useMemo(
    () => reconciled.orderedTools.map((entry) => decorateWorkbenchTool(entry, decorateParams)),
    [decorateParams, reconciled.orderedTools]
  )
  const gridTools = useMemo(
    () => reconciled.gridTools.map((entry) => decorateWorkbenchTool(entry, decorateParams)),
    [decorateParams, reconciled.gridTools]
  )
  const pinnedTools = useMemo(
    () => reconciled.pinnedTools.map((entry) => decorateWorkbenchTool(entry, decorateParams)),
    [decorateParams, reconciled.pinnedTools]
  )

  // Sync depsRef before all other layout effects so every effect reads current commit state.
  const [depsRef] = useState<{ current: AgentWorkbenchActionDeps }>(() => ({
    current: {
      activeFileSelection,
      activeHint,
      bottomHeight,
      browserControlEnabled,
      browserProfile,
      browserUrl,
      canTabMaximize,
      effectiveBrowserEnabled,
      feasibility,
      fileTabs,
      onActivateFileSelection,
      onCloseFileSelection,
      onCloseFlowTab,
      orderedTools,
      pages,
      panelActions,
      panelActivePaneWidth: panel.activePaneWidth,
      pendingNewToolSet,
      pinnedTools,
      rightWidthCustom,
      rightWorkbenchOpen,
      sessionId,
      setActiveHint,
      setBrowserPlaceholderActive,
      setDockState,
      setDragState,
      setFilesPlaceholderActive,
      setHintAnchorTabKey,
      setLauncherFocusSeq,
      setOpenToolTabIds,
      setPendingNewToolIds,
      setRawBottomHeight,
      setRawHints,
      setRawRightWidthCustom,
      setRawStoredRightWidth,
      setRawWorkbenchConfig,
      setRightClaimSeq,
      setTerminalPlaceholderActive,
      storedRightWidth,
      tabMap,
      terminal,
      visibleTerminalTabs
    }
  }))
  useLayoutEffect(() => {
    hintsRef.current = hints
    configRef.current = config
    currentSessionIdRef.current = sessionId
    depsRef.current = {
      activeFileSelection,
      activeHint,
      bottomHeight,
      browserControlEnabled,
      browserProfile,
      browserUrl,
      canTabMaximize,
      effectiveBrowserEnabled,
      feasibility,
      fileTabs,
      onActivateFileSelection,
      onCloseFileSelection,
      onCloseFlowTab,
      orderedTools,
      pages,
      panelActions,
      panelActivePaneWidth: panel.activePaneWidth,
      pendingNewToolSet,
      pinnedTools,
      rightWidthCustom,
      rightWorkbenchOpen,
      sessionId,
      setActiveHint,
      setBrowserPlaceholderActive,
      setDockState,
      setDragState,
      setFilesPlaceholderActive,
      setHintAnchorTabKey,
      setLauncherFocusSeq,
      setOpenToolTabIds,
      setPendingNewToolIds,
      setRawBottomHeight,
      setRawHints,
      setRawRightWidthCustom,
      setRawStoredRightWidth,
      setRawWorkbenchConfig,
      setRightClaimSeq,
      setTerminalPlaceholderActive,
      storedRightWidth,
      tabMap,
      terminal,
      visibleTerminalTabs
    }
  }, [
    depsRef,
    activeFileSelection,
    activeHint,
    bottomHeight,
    browserControlEnabled,
    browserProfile,
    browserUrl,
    canTabMaximize,
    config,
    effectiveBrowserEnabled,
    feasibility,
    fileTabs,
    hints,
    onActivateFileSelection,
    onCloseFileSelection,
    onCloseFlowTab,
    orderedTools,
    pages,
    panel.activePaneWidth,
    panelActions,
    pendingNewToolSet,
    pinnedTools,
    rightWidthCustom,
    rightWorkbenchOpen,
    sessionId,
    setRawBottomHeight,
    setRawHints,
    setRawRightWidthCustom,
    setRawStoredRightWidth,
    setRawWorkbenchConfig,
    storedRightWidth,
    tabMap,
    terminal,
    visibleTerminalTabs
  ])
  const [actions] = useState(() =>
    createAgentWorkbenchActions(depsRef, {
      bottomToggleRef,
      configRef,
      currentSessionIdRef,
      displayedNewToolIdsRef,
      dockStateRef,
      dragActiveRef,
      dragCleanupRef,
      hasLocalMutationForSessionRef,
      hintsRef,
      hydratedPlacementRef,
      manualTerminalPendingRef,
      pendingNewTabGroupRef,
      pendingRestorableToolIdsRef,
      pendingRestoreMaximizedRef,
      pendingRestoreOpenRef,
      rightClaimSeqRef,
      workbenchToggleRef
    })
  )
  const {
    activateTabInGroup,
    claimRightWorkbench,
    closeGroup,
    closeGroupAndRestoreFocus,
    closeTabKey,
    disableAllTips,
    dismissLauncherHint,
    dismissTerminalDockHint,
    focusGroup,
    movePin,
    moveTabToGroup,
    moveTool,
    notifyToolActivated,
    openNewTab,
    openNewTerminalInGroup,
    openTool,
    persistDockState,
    persistMaximizedState,
    reorderGridTools,
    reorderGroupTabs,
    reorderPins,
    reportBrowserPageOpened,
    reportFileBrowserOpened,
    reportFileTabActivated,
    reportTerminalTabActivated,
    requestLauncherFocus,
    restoreDefaults,
    restoreDockedAll,
    selectConversation,
    setToolHidden,
    startTabDrag,
    toggleGroupMaximized,
    togglePin,
    toggleWorkbench,
    updateHints
  } = actions

  // Clear recovered lost-session file browser & saved open state cleanly before restoration runs.
  useLayoutEffect(() => {
    if (!sessionId || pendingClearRecoveredFilesRef.current !== sessionId) return
    pendingClearRecoveredFilesRef.current = null
    terminal?.setTabs((current) => (current.fileBrowserOpen ? { ...current, fileBrowserOpen: false } : current))
    persistDockState(createInitialWorkbenchDockState(null))
  }, [persistDockState, sessionId, terminal])

  // Ensure restored 'files' tab from saved placement opens the file browser cleanly when workspace has no open file tabs.
  useEffect(() => {
    const placement = hydratedPlacementRef.current
    if (!sessionId || !terminal || !placement) return
    const savedKeys = [...(placement.rightKeys ?? []), ...(placement.bottomKeys ?? [])]
    if (savedKeys.includes('files') && fileTabs.length === 0 && !terminal.tabs.fileBrowserOpen) {
      terminal.setTabs((current) => (current.fileBrowserOpen ? current : { ...current, fileBrowserOpen: true }))
    }
  }, [fileTabs.length, sessionId, terminal])

  // Clear ephemeral UI hint anchors when changing sessions.
  const prevSessionForHintsRef = useRef(sessionId)
  useLayoutEffect(() => {
    if (prevSessionForHintsRef.current === sessionId) return
    prevSessionForHintsRef.current = sessionId
    manualTerminalPendingRef.current = null
    hintedTerminalShownRef.current = false
    setHintAnchorTabKey(null)
    setActiveHint((current) => (current === 'terminal-dock' ? null : current))
  }, [sessionId])

  useEffect(() => {
    const currentSeen = hintsRef.current.seenToolIds
    if (currentSeen === null) {
      updateHints({ seenToolIds: newToolDetection.nextSeenToolIds })
      return
    }
    if (newToolDetection.newlyInstalledIds.length > 0) {
      updateHints({ seenToolIds: newToolDetection.nextSeenToolIds })
      if (!hintsRef.current.tipsDisabled) {
        setPendingNewToolIds((previous) => Array.from(new Set([...previous, ...newToolDetection.newlyInstalledIds])))
      }
    }
  }, [newToolDetection.newlyInstalledIds, newToolDetection.nextSeenToolIds, setRawHints, updateHints])

  useEffect(() => {
    if (hints.tipsDisabled) {
      setActiveHint(null)
      setHintAnchorTabKey(null)
      setPendingNewToolIds([])
      displayedNewToolIdsRef.current.clear()
    }
  }, [hints.tipsDisabled])

  // Retire temporary placeholders as soon as underlying state reflects the opened resource.
  useLayoutEffect(() => {
    if (browserPlaceholderActive && pages.length > 0) {
      const firstPageKey = `browser:${pages[0].pageId}`
      const current = dockStateRef.current
      const targetGroup = getTabGroup(current, 'browser') ?? 'right'
      const next = moveWorkbenchTabToGroup(closeWorkbenchTab(current, 'browser'), firstPageKey, targetGroup)
      const finalState: WorkbenchDockState = {
        ...next,
        openByGroup: {
          ...current.openByGroup,
          [targetGroup]: current.openByGroup[targetGroup] || next.openByGroup[targetGroup]
        },
        activeKeyByGroup: { ...next.activeKeyByGroup, [targetGroup]: firstPageKey }
      }
      setBrowserPlaceholderActive(false)
      dockStateRef.current = finalState
      setDockState(finalState)
      persistDockState(finalState)
    }
  }, [browserPlaceholderActive, pages, persistDockState, sessionId])

  useLayoutEffect(() => {
    if (filesPlaceholderActive && (terminal?.tabs.fileBrowserOpen || fileTabs.length > 0)) {
      setFilesPlaceholderActive(false)
    }
  }, [fileTabs.length, filesPlaceholderActive, terminal?.tabs.fileBrowserOpen])

  useLayoutEffect(() => {
    if (!terminalPlaceholderActive || visibleTerminalTabs.length === 0) return
    const firstNewTerminalKey = `terminal:${visibleTerminalTabs[0].id}`
    const current = dockStateRef.current
    const targetGroup = getTabGroup(current, 'terminal') ?? 'right'
    const next = moveWorkbenchTabToGroup(closeWorkbenchTab(current, 'terminal'), firstNewTerminalKey, targetGroup)
    // Preserve whether that group was open even if 'terminal' was the only tab before swapping.
    const finalState: WorkbenchDockState = {
      ...next,
      openByGroup: {
        ...current.openByGroup,
        [targetGroup]: current.openByGroup[targetGroup] || next.openByGroup[targetGroup]
      },
      activeKeyByGroup: { ...next.activeKeyByGroup, [targetGroup]: firstNewTerminalKey }
    }
    setTerminalPlaceholderActive(false)
    dockStateRef.current = finalState
    setDockState(finalState)
    persistDockState(finalState)
    if (hintAnchorTabKey === 'terminal' || manualTerminalPendingRef.current) {
      setHintAnchorTabKey(firstNewTerminalKey)
    }
  }, [hintAnchorTabKey, persistDockState, sessionId, terminalPlaceholderActive, visibleTerminalTabs])

  // Promote saved restorable tool tabs once async startup capabilities (developerMode, plugins) finish hydrating.
  useLayoutEffect(() => {
    const pending = pendingRestorableToolIdsRef.current
    if (!pending || pending.size === 0) return

    const promoted: string[] = []
    for (const id of pending) {
      const ready =
        id === 'changes'
          ? panelActions.canOpen('changes')
          : id === 'trace'
            ? panelActions.canOpen('trace')
            : pluginCapById.get(id)?.readiness === 'ready'
      if (ready) {
        promoted.push(id)
        pending.delete(id)
      }
    }
    if (promoted.length === 0) return

    setOpenToolTabIds((current) => {
      const merged = [...current]
      for (const id of promoted) {
        if (!merged.includes(id)) merged.push(id)
      }
      return merged.length === current.length ? current : merged
    })
  }, [panelActions, pluginCapById, sessionId])

  // Drop closed plugin/trace tool IDs when their readiness becomes unavailable (AC7) BEFORE
  // tab reconciliation runs, so the hosting group closes cleanly without activating a sibling tool.
  useLayoutEffect(() => {
    const removed: string[] = []
    const changesIdentity = panelActions.getEntryIdentity?.('changes')
    const changesAlive = changesIdentity ? changesIdentity.readiness !== 'unavailable' : panelActions.canOpen('changes')
    const traceIdentity = panelActions.getEntryIdentity?.('trace')
    const traceAlive = traceIdentity ? traceIdentity.readiness !== 'unavailable' : panelActions.canOpen('trace')
    const filtered = openToolTabIds.filter((id) => {
      const alive =
        id === 'changes'
          ? changesAlive
          : id === 'trace'
            ? traceAlive
            : Boolean(pluginCapById.get(id) && pluginCapById.get(id)?.readiness !== 'unavailable')
      if (!alive) removed.push(id)
      return alive
    })
    if (removed.length === 0) return

    setOpenToolTabIds(filtered)
    const currentDock = dockStateRef.current
    const nextOrder = {
      right: currentDock.orderByGroup.right.filter((k) => !removed.includes(k)),
      bottom: currentDock.orderByGroup.bottom.filter((k) => !removed.includes(k))
    }
    const rightHit = Boolean(currentDock.activeKeyByGroup.right && removed.includes(currentDock.activeKeyByGroup.right))
    const bottomHit = Boolean(
      currentDock.activeKeyByGroup.bottom && removed.includes(currentDock.activeKeyByGroup.bottom)
    )
    const nextMaximized =
      (rightHit && currentDock.maximizedGroup === 'right') || (bottomHit && currentDock.maximizedGroup === 'bottom')
        ? null
        : currentDock.maximizedGroup
    const nextState: WorkbenchDockState = {
      ...currentDock,
      orderByGroup: nextOrder,
      activeKeyByGroup: {
        right: rightHit ? null : currentDock.activeKeyByGroup.right,
        bottom: bottomHit ? null : currentDock.activeKeyByGroup.bottom
      },
      openByGroup: {
        right: rightHit || nextOrder.right.length === 0 ? false : currentDock.openByGroup.right,
        bottom: bottomHit || nextOrder.bottom.length === 0 ? false : currentDock.openByGroup.bottom
      },
      conversationSelected: Boolean(nextMaximized && currentDock.conversationSelected),
      maximizedGroup: nextMaximized,
      preferredOpenGroups: {
        right: rightHit ? false : currentDock.preferredOpenGroups.right,
        bottom: bottomHit ? false : currentDock.preferredOpenGroups.bottom
      }
    }
    if (rightHit) {
      expectedPanelSyncRef.current = { open: false, panelId: undefined }
    }
    dockStateRef.current = nextState
    setDockState(nextState)
    persistDockState(nextState)
  }, [openToolTabIds, panelActions, persistDockState, pluginCapById, sessionId])

  // Clear files tabs and resume preference when workspace changes within the same session or
  // files capability becomes unavailable after readiness settled, leaving cold boot hydration intact.
  const prevSessionIdRef = useRef(sessionId)
  const prevWorkspaceKeyRef = useRef(workspaceKey)
  const prevFilesReadinessRef = useRef(filesReadiness)
  useLayoutEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== sessionId
    const prevWorkspaceKey = prevWorkspaceKeyRef.current
    const prevFilesReadiness = prevFilesReadinessRef.current
    prevSessionIdRef.current = sessionId
    prevWorkspaceKeyRef.current = workspaceKey
    prevFilesReadinessRef.current = filesReadiness
    if (sessionChanged) return

    const hasPrevWorkspace = prevWorkspaceKey !== '' && prevWorkspaceKey !== '\0'
    const workspaceChanged = hasPrevWorkspace && prevWorkspaceKey !== workspaceKey
    const becameUnavailable = prevFilesReadiness !== 'unavailable' && filesReadiness === 'unavailable'
    if (!workspaceChanged && !becameUnavailable) return

    terminal?.setTabs((current) => (current.fileBrowserOpen ? { ...current, fileBrowserOpen: false } : current))
    const currentDock = dockStateRef.current
    const isFileKey = (key: string) => key === 'files' || key.startsWith('file:')
    const hadFile =
      currentDock.orderByGroup.right.some(isFileKey) ||
      currentDock.orderByGroup.bottom.some(isFileKey) ||
      Boolean(currentDock.activeKeyByGroup.right && isFileKey(currentDock.activeKeyByGroup.right)) ||
      Boolean(currentDock.activeKeyByGroup.bottom && isFileKey(currentDock.activeKeyByGroup.bottom))
    if (!hadFile) return

    const nextOrder = {
      right: currentDock.orderByGroup.right.filter((k) => !isFileKey(k)),
      bottom: currentDock.orderByGroup.bottom.filter((k) => !isFileKey(k))
    }
    const rightActiveLost = Boolean(currentDock.activeKeyByGroup.right && isFileKey(currentDock.activeKeyByGroup.right))
    const bottomActiveLost = Boolean(
      currentDock.activeKeyByGroup.bottom && isFileKey(currentDock.activeKeyByGroup.bottom)
    )
    const nextMaximized =
      (rightActiveLost && currentDock.maximizedGroup === 'right') ||
      (bottomActiveLost && currentDock.maximizedGroup === 'bottom')
        ? null
        : currentDock.maximizedGroup
    const nextState: WorkbenchDockState = {
      ...currentDock,
      orderByGroup: nextOrder,
      activeKeyByGroup: {
        right: rightActiveLost ? (nextOrder.right[0] ?? null) : currentDock.activeKeyByGroup.right,
        bottom: bottomActiveLost ? (nextOrder.bottom[0] ?? null) : currentDock.activeKeyByGroup.bottom
      },
      openByGroup: {
        right: nextOrder.right.length === 0 || rightActiveLost ? false : currentDock.openByGroup.right,
        bottom: nextOrder.bottom.length === 0 || bottomActiveLost ? false : currentDock.openByGroup.bottom
      },
      conversationSelected: Boolean(nextMaximized && currentDock.conversationSelected),
      maximizedGroup: nextMaximized,
      preferredOpenGroups: {
        right: rightActiveLost || nextOrder.right.length === 0 ? false : currentDock.preferredOpenGroups.right,
        bottom: bottomActiveLost || nextOrder.bottom.length === 0 ? false : currentDock.preferredOpenGroups.bottom
      }
    }
    if (rightActiveLost) {
      expectedPanelSyncRef.current = { open: false, panelId: undefined }
    }
    dockStateRef.current = nextState
    setDockState(nextState)
    persistDockState(nextState)
  }, [filesReadiness, persistDockState, sessionId, terminal, workspaceKey])

  // Reconcile per-tab group placement whenever open resources change, preserving group ownership and collapsing only empty groups.
  useLayoutEffect(() => {
    let next = reconcileWorkbenchDockTabs(
      dockStateRef.current,
      availableKeys,
      hydratedPlacementRef.current,
      pendingNewTabGroupRef.current ?? 'right'
    )
    if (!terminal?.creating) {
      pendingNewTabGroupRef.current = null
    }
    const pendingOpen = pendingRestoreOpenRef.current
    const pendingMax = pendingRestoreMaximizedRef.current
    if (pendingOpen || pendingMax) {
      const saved = hydratedPlacementRef.current
      let rightOpen = next.openByGroup.right
      let bottomOpen = next.openByGroup.bottom
      let rightActive = next.activeKeyByGroup.right
      let bottomActive = next.activeKeyByGroup.bottom
      let maximizedGroup = next.maximizedGroup
      let conversationSelected = Boolean(next.conversationSelected)
      let restoredAny = false
      if (pendingOpen?.right && next.orderByGroup.right.length > 0) {
        pendingOpen.right = false
        if (!rightOpen) {
          rightOpen = true
          if (saved?.rightActiveKey && next.orderByGroup.right.includes(saved.rightActiveKey)) {
            rightActive = saved.rightActiveKey
          }
          restoredAny = true
        }
      }
      if (pendingOpen?.bottom && next.orderByGroup.bottom.length > 0) {
        pendingOpen.bottom = false
        if (!bottomOpen) {
          bottomOpen = true
          if (saved?.bottomActiveKey && next.orderByGroup.bottom.includes(saved.bottomActiveKey)) {
            bottomActive = saved.bottomActiveKey
          }
          restoredAny = true
        }
      }
      if (pendingMax?.maximizedGroup) {
        const maxGroup = pendingMax.maximizedGroup
        const groupOpen = maxGroup === 'right' ? rightOpen : bottomOpen
        const groupActive = maxGroup === 'right' ? rightActive : bottomActive
        if (groupOpen && groupActive) {
          pendingRestoreMaximizedRef.current = null
          if (canTabMaximize(groupActive)) {
            const desiredConversationSelected = Boolean(pendingMax.conversationSelected)
            if (maximizedGroup !== maxGroup || conversationSelected !== desiredConversationSelected) {
              maximizedGroup = maxGroup
              conversationSelected = desiredConversationSelected
              restoredAny = true
            }
          }
        }
      }
      if (restoredAny) {
        next = {
          ...next,
          openByGroup: { right: rightOpen, bottom: bottomOpen },
          activeKeyByGroup: { right: rightActive, bottom: bottomActive },
          maximizedGroup,
          conversationSelected,
          preferredOpenGroups: { right: rightOpen, bottom: bottomOpen },
          lastFocusedGroup:
            maximizedGroup ?? (bottomOpen && !rightOpen ? 'bottom' : rightOpen ? 'right' : next.lastFocusedGroup)
        }
      }
    }
    if (next === dockStateRef.current) return
    dockStateRef.current = next
    setDockState(next)
  }, [availableKeys, canTabMaximize, terminal?.creating])

  // Notify parent provider when bottom pane opens/closes so terminal SWR polling stays active.
  useEffect(() => {
    onBottomOpenChange?.(bottomWorkbenchOpen)
  }, [bottomWorkbenchOpen, onBottomOpenChange])

  useLayoutEffect(() => {
    const activeFileKey = activeFileSelection ? buildFileTabKey(activeFileSelection) : null
    const fileSelectionChanged = prevActiveFileKeyRef.current !== activeFileKey
    prevActiveFileKeyRef.current = activeFileKey

    const terminalShowSeq = terminal?.showSeq ?? 0
    const sessionChanged = prevObservedPanelRef.current.sessionId !== sessionId
    const terminalShowChanged = !sessionChanged && prevTerminalShowSeqRef.current !== terminalShowSeq
    prevTerminalShowSeqRef.current = terminalShowSeq

    const prevObservedOpen = prevObservedPanelRef.current.open
    const panelChanged =
      prevObservedOpen !== panel.presentationOpen ||
      prevObservedPanelRef.current.panelId !== panel.activePanelId ||
      prevObservedPanelRef.current.seq !== panel.userOpenSeq
    prevObservedPanelRef.current = {
      sessionId,
      open: panel.presentationOpen,
      panelId: panel.activePanelId,
      seq: panel.userOpenSeq
    }

    const expected = expectedPanelSyncRef.current
    if (
      !terminalShowChanged &&
      panelChanged &&
      expected &&
      expected.open === panel.presentationOpen &&
      (!panel.presentationOpen || expected.panelId === panel.activePanelId)
    ) {
      expectedPanelSyncRef.current = null
      return
    }
    if (panelChanged) expectedPanelSyncRef.current = null

    if (panelChanged && panel.presentationOpen && !isWorkbenchPanelId(panel.activePanelId)) {
      handledRightClaimSeqRef.current = rightClaimSeqRef.current
    }

    // Ignore RightPanelProvider's transient close when session-scoped instanceKeys swap across sessions.
    if (
      !sessionChanged &&
      panelChanged &&
      prevObservedOpen &&
      !panel.presentationOpen &&
      dockStateRef.current.openByGroup.right
    ) {
      const next = closeWorkbenchGroup(dockStateRef.current, 'right')
      dockStateRef.current = next
      setDockState(next)
      persistDockState(next)
      return
    }

    if (panelChanged && panel.presentationOpen && isWorkbenchPanelId(panel.activePanelId) && panel.activePanelId) {
      const panelId = panel.activePanelId
      if (panelId === WORKBENCH_LAUNCHER_PANE_ID) {
        if (!isGroupShowingLauncher(dockStateRef.current, 'right')) {
          const next = openWorkbenchNewTab(dockStateRef.current, 'right')
          dockStateRef.current = next
          setDockState(next)
          persistDockState(next)
        }
        requestLauncherFocus('right')
        return
      }

      let targetKey: string | null = null
      if (panelId === 'files') {
        if (activeFileKey && tabMap.has(activeFileKey)) targetKey = activeFileKey
        else if (fileTabs.length === 0) {
          setFilesPlaceholderActive(true)
          terminal?.setTabs((current) => (current.fileBrowserOpen ? current : { ...current, fileBrowserOpen: true }))
          targetKey = 'files'
        } else {
          targetKey = buildFileTabKey(fileTabs[0])
        }
      } else if (panelId === 'browser') {
        const activeBrowser = sessionId ? browserRuntime.get(sessionId) : undefined
        if (activeBrowser) targetKey = `browser:${activeBrowser.pageId}`
        else if (pages[0]) targetKey = `browser:${pages[0].pageId}`
        else {
          setBrowserPlaceholderActive(true)
          targetKey = 'browser'
        }
      } else if (panelId === 'terminal') {
        if (terminal?.tabs.selectedTerminalId) targetKey = `terminal:${terminal.tabs.selectedTerminalId}`
        else if (visibleTerminalTabs[0]) targetKey = `terminal:${visibleTerminalTabs[0].id}`
        else {
          setTerminalPlaceholderActive(true)
          targetKey = 'terminal'
        }
      } else if (
        panelId === 'changes' ||
        panelId === 'trace' ||
        panelId.startsWith('flow:') ||
        pluginCapById.has(panelId)
      ) {
        if (panelId === 'changes' || panelId === 'trace' || pluginCapById.has(panelId)) {
          setOpenToolTabIds((current) => (current.includes(panelId) ? current : [...current, panelId]))
        }
        targetKey = panelId
      }

      if (targetKey) {
        const next = ensureAndActivateWorkbenchTab(dockStateRef.current, targetKey, 'right')
        if (getTabGroup(next, targetKey) === 'right') claimRightWorkbench()
        dockStateRef.current = next
        setDockState(next)
        persistDockState(next)
      }
      return
    }

    if (terminalShowChanged && terminal?.tabs.selectedTerminalId) {
      const targetKey = `terminal:${terminal.tabs.selectedTerminalId}`
      const next = ensureAndActivateWorkbenchTab(dockStateRef.current, targetKey, 'right')
      if (getTabGroup(next, targetKey) === 'right') claimRightWorkbench()
      dockStateRef.current = next
      setDockState(next)
      persistDockState(next)
      return
    }

    if (fileSelectionChanged && activeFileKey && tabMap.has(activeFileKey)) {
      const owner = getTabGroup(dockStateRef.current, activeFileKey)
      if (
        owner &&
        dockStateRef.current.activeKeyByGroup[owner] !== activeFileKey &&
        dockStateRef.current.openByGroup[owner]
      ) {
        const next = activateWorkbenchTabInGroup(dockStateRef.current, owner, activeFileKey)
        dockStateRef.current = next
        setDockState(next)
        persistDockState(next)
      }
    }
  }, [
    claimRightWorkbench,
    fileTabs,
    pages,
    panel.activePanelId,
    panel.presentationOpen,
    panel.userOpenSeq,
    persistDockState,
    pluginCapById,
    requestLauncherFocus,
    sessionId,
    tabMap,
    terminal,
    activeFileSelection,
    visibleTerminalTabs
  ])

  // Synchronize Right group state back into RightPanelProvider (for RightPaneHost sizing & non-workbench panels).
  useLayoutEffect(() => {
    const hasRightClaim = rightClaimSeq !== handledRightClaimSeqRef.current
    if (isRightNonWorkbench && !hasRightClaim) return

    const liveDock = dockStateRef.current
    const desiredOpen = liveDock.openByGroup.right
    const desiredPanelId = desiredOpen
      ? getPanelIdForTabKey(liveDock.activeKeyByGroup.right, isGroupShowingLauncher(liveDock, 'right'))
      : undefined

    if (desiredOpen && desiredPanelId) {
      if (!panel.presentationOpen || panel.activePanelId !== desiredPanelId) {
        if (panelActions.canOpen(desiredPanelId)) {
          handledRightClaimSeqRef.current = rightClaimSeq
          expectedPanelSyncRef.current = { open: true, panelId: desiredPanelId }
          panelActions.tryOpen(desiredPanelId, { userInitiated: true })
        }
      } else {
        handledRightClaimSeqRef.current = rightClaimSeq
      }
    } else if (!desiredOpen && panel.presentationOpen && isWorkbenchPanelId(panel.activePanelId)) {
      handledRightClaimSeqRef.current = rightClaimSeq
      expectedPanelSyncRef.current = { open: false, panelId: undefined }
      panelActions.close()
    } else if (!desiredOpen) {
      handledRightClaimSeqRef.current = rightClaimSeq
    }
  }, [
    dockState.activeKeyByGroup.right,
    dockState.openByGroup.right,
    dockState.orderByGroup.right.length,
    isRightNonWorkbench,
    panel.activePanelId,
    panel.presentationOpen,
    panelActions,
    rightClaimSeq
  ])

  // Keep RightPanel maximize state aligned with dockState.maximizedGroup === 'right'.
  useLayoutEffect(() => {
    if (isRightNonWorkbench) return
    const liveDock = dockStateRef.current
    const shouldRightMaximize = liveDock.maximizedGroup === 'right' && liveDock.openByGroup.right
    if (shouldRightMaximize && !panel.maximized) {
      panelActions.toggleMaximized()
    } else if (!shouldRightMaximize && panel.maximized) {
      panelActions.minimize()
    }
  }, [dockState.maximizedGroup, dockState.openByGroup.right, isRightNonWorkbench, panel.maximized, panelActions])

  // Restore docked layout immediately if the currently maximized pane switches to a non-maximizable view (AC10).
  useLayoutEffect(() => {
    const maxGroup = dockState.maximizedGroup
    if (!maxGroup) return
    const activeKey = dockState.activeKeyByGroup[maxGroup]
    if (!dockState.openByGroup[maxGroup] || !canTabMaximize(activeKey)) {
      const current = dockStateRef.current
      if (!current.maximizedGroup) return
      pendingRestoreMaximizedRef.current = null
      const next: WorkbenchDockState = { ...current, maximizedGroup: null, conversationSelected: false }
      dockStateRef.current = next
      setDockState(next)
      persistMaximizedState(next)
    }
  }, [
    canTabMaximize,
    dockState.activeKeyByGroup,
    dockState.maximizedGroup,
    dockState.openByGroup,
    persistMaximizedState,
    sessionId
  ])

  // Discovery hints & one-visit "New" badge lifecycle (AC4, AC7).
  const onAnyLauncher = isGroupShowingLauncher(dockState, 'right') || isGroupShowingLauncher(dockState, 'bottom')
  const rightActiveKey = rightWorkbenchOpen ? dockState.activeKeyByGroup.right : null
  const isRightTerminalActive = Boolean(
    rightActiveKey && (rightActiveKey === 'terminal' || rightActiveKey.startsWith('terminal:'))
  )

  const wasOnLauncherRef = useRef(false)
  useEffect(() => {
    if (onAnyLauncher) {
      wasOnLauncherRef.current = true
      for (const tool of gridTools) {
        if (tool.isNew) displayedNewToolIdsRef.current.add(tool.id)
      }
      if (!hintsRef.current.tipsDisabled && !hintsRef.current.launcherHintDismissed) {
        setActiveHint('launcher')
        updateHints({ launcherHintDismissed: true })
      }
      return
    }

    if (wasOnLauncherRef.current) {
      wasOnLauncherRef.current = false
      if (displayedNewToolIdsRef.current.size > 0) {
        const displayed = displayedNewToolIdsRef.current
        setPendingNewToolIds((previous) => previous.filter((id) => !displayed.has(id)))
        displayedNewToolIdsRef.current = new Set()
      }
      setActiveHint((current) => (current === 'launcher' ? null : current))
    }
  }, [gridTools, onAnyLauncher, setRawHints, updateHints])

  useEffect(() => {
    const canShowTerminalDockHint =
      isRightTerminalActive && rightActiveKey !== null && !dockState.maximizedGroup && feasibility.bottom.feasible

    const pending = manualTerminalPendingRef.current
    if (isRightTerminalActive && rightActiveKey) {
      if (pending && pending.group === 'right') {
        const matchesPending =
          !pending.targetKey || pending.targetKey === rightActiveKey || rightActiveKey === 'terminal'
        if (
          matchesPending &&
          canShowTerminalDockHint &&
          !hintsRef.current.tipsDisabled &&
          !hintsRef.current.terminalDockHintDismissed &&
          !hintsRef.current.hasMovedDock
        ) {
          manualTerminalPendingRef.current = null
          hintedTerminalShownRef.current = true
          setHintAnchorTabKey(rightActiveKey)
          setActiveHint('terminal-dock')
          updateHints({ terminalDockHintDismissed: true })
          return
        }
        manualTerminalPendingRef.current = null
      }

      if (activeHint === 'terminal-dock') {
        if (!canShowTerminalDockHint || (hintAnchorTabKey && hintAnchorTabKey !== rightActiveKey)) {
          // Allow seamless upgrade from temporary 'terminal' placeholder -> created 'terminal:<id>'.
          if (hintAnchorTabKey === 'terminal' && rightActiveKey.startsWith('terminal:') && canShowTerminalDockHint) {
            setHintAnchorTabKey(rightActiveKey)
            return
          }
          setActiveHint(null)
          setHintAnchorTabKey(null)
        }
      }
      return
    }

    manualTerminalPendingRef.current = null
    if (activeHint === 'terminal-dock') {
      setActiveHint(null)
      setHintAnchorTabKey(null)
    }
  }, [
    activeHint,
    dockState.maximizedGroup,
    feasibility.bottom.feasible,
    hintAnchorTabKey,
    isRightTerminalActive,
    rightActiveKey,
    setRawHints,
    updateHints
  ])

  // Extreme viewport shrink auto-collapses only the infeasible open axis while preserving resources & tab placements.
  useEffect(() => {
    if (!isWorkbenchOpen || dockState.maximizedGroup) return
    const rightShouldCollapse =
      rightWorkbenchOpen &&
      shouldAutoCollapseDockedWorkbench({
        dockPosition: 'right',
        mainRegion: mainRegionSize,
        rightMinWidth: panel.activePaneWidth.minWidth
      })
    const bottomShouldCollapse =
      bottomWorkbenchOpen &&
      shouldAutoCollapseDockedWorkbench({
        dockPosition: 'bottom',
        mainRegion: mainRegionSize,
        rightMinWidth: panel.activePaneWidth.minWidth
      })

    if (!rightShouldCollapse && !bottomShouldCollapse) return
    let next = dockStateRef.current
    if (rightShouldCollapse) next = closeWorkbenchGroup(next, 'right')
    if (bottomShouldCollapse) next = closeWorkbenchGroup(next, 'bottom')
    dockStateRef.current = next
    setDockState(next)
    persistDockState(next)
  }, [
    bottomWorkbenchOpen,
    dockState.maximizedGroup,
    isWorkbenchOpen,
    mainRegionSize,
    panel.activePaneWidth.minWidth,
    persistDockState,
    rightWorkbenchOpen,
    sessionId
  ])

  useEffect(() => actions.cleanupTabDrag, [actions])

  const dockDrag = useMemo<WorkbenchTabDragState>(
    () => ({
      active: dragState.active,
      draggedTabKey: dragState.draggedTabKey,
      sourceGroup: dragState.sourceGroup,
      hoveredTarget: dragState.hoveredTarget,
      previewBounds: dragState.previewBounds,
      startTabDrag
    }),
    [
      dragState.active,
      dragState.draggedTabKey,
      dragState.hoveredTarget,
      dragState.previewBounds,
      dragState.sourceGroup,
      startTabDrag
    ]
  )

  const value = useMemo<AgentWorkbenchContextValue>(
    () => ({
      sessionId,
      agentAvatar,
      browserAvailable: Boolean(effectiveBrowserEnabled && browserControlEnabled),
      config,
      hints,
      dockState,
      dockStateRef,
      launcherFocusSeq,
      feasibility,
      isWorkbenchOpen,
      rightWorkbenchOpen,
      availableTabs,
      tabMap,
      canTabMaximize,
      orderedTools,
      gridTools,
      pinnedTools,
      customizeOpen,
      setCustomizeOpen,
      activeHint,
      hintAnchorTabKey,
      dismissLauncherHint,
      dismissTerminalDockHint,
      disableAllTips,
      dockDrag,
      bottomToggleRef,
      workbenchToggleRef,
      rightWidthCustom,
      setRightWidthCustom: setRawRightWidthCustom,
      bottomHeight,
      setBottomHeight: setRawBottomHeight,
      setMainRegionSize,
      setShortcutsBrowserEnabled: setShortcutsBrowserEnabledOverride,
      toggleWorkbench,
      openTool,
      notifyToolActivated,
      activateTabInGroup,
      moveTabToGroup,
      reorderGroupTabs,
      closeTabKey,
      openNewTab,
      selectConversation,
      focusGroup,
      closeGroup,
      closeGroupAndRestoreFocus,
      toggleGroupMaximized,
      restoreDockedAll,
      reorderGridTools,
      moveTool,
      reorderPins,
      movePin,
      togglePin,
      setToolHidden,
      restoreDefaults,
      reportFileTabActivated,
      reportFileBrowserOpened,
      reportBrowserPageOpened,
      openNewTerminalInGroup,
      reportTerminalTabActivated
    }),
    [
      activateTabInGroup,
      activeHint,
      agentAvatar,
      availableTabs,
      bottomHeight,
      browserControlEnabled,
      canTabMaximize,
      closeGroup,
      closeGroupAndRestoreFocus,
      closeTabKey,
      config,
      customizeOpen,
      disableAllTips,
      dismissLauncherHint,
      dismissTerminalDockHint,
      dockDrag,
      dockState,
      effectiveBrowserEnabled,
      feasibility,
      gridTools,
      hintAnchorTabKey,
      hints,
      isWorkbenchOpen,
      rightWorkbenchOpen,
      launcherFocusSeq,
      movePin,
      moveTabToGroup,
      moveTool,
      notifyToolActivated,
      selectConversation,
      focusGroup,
      openNewTab,
      openNewTerminalInGroup,
      openTool,
      orderedTools,
      pinnedTools,
      reorderGridTools,
      reorderGroupTabs,
      reorderPins,
      reportBrowserPageOpened,
      reportFileBrowserOpened,
      reportFileTabActivated,
      reportTerminalTabActivated,
      restoreDefaults,
      restoreDockedAll,
      rightWidthCustom,
      sessionId,
      setRawBottomHeight,
      setRawRightWidthCustom,
      setToolHidden,
      tabMap,
      toggleGroupMaximized,
      togglePin,
      toggleWorkbench
    ]
  )

  return <AgentWorkbenchContext value={value}>{children}</AgentWorkbenchContext>
}

export function useAgentWorkbench(): AgentWorkbenchContextValue {
  const context = use(AgentWorkbenchContext)
  if (!context) throw new Error('useAgentWorkbench must be used within <AgentWorkbenchProvider>')
  return context
}

export function useOptionalAgentWorkbench(): AgentWorkbenchContextValue | null {
  return use(AgentWorkbenchContext)
}

export { computeToolbarPinOverflow }

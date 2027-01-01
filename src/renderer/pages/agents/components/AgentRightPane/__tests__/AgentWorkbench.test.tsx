import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { Puzzle } from 'lucide-react'
import { type PropsWithChildren, type ReactNode, StrictMode, useEffect, useSyncExternalStore } from 'react'
import { SWRConfig } from 'swr'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUi from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import {
  ResourcePaneCountButton,
  useRightPanelActions,
  useRightPanelState
} from '@renderer/components/chat/panes/Shell'
import type { RightPaneSizingPolicy } from '@renderer/components/chat/shell/RightPaneHost'
import { CommandContextKeyProvider, CommandProvider } from '@renderer/components/command'
import { FileEditSessionProvider } from '@renderer/components/FileEditSessionProvider'
import { useCommandContextKey } from '@renderer/hooks/command'
import { type PluginUiHostBridge, PluginUiHostProvider } from '@renderer/hooks/plugins/pluginScope'
import { TabIdContext, TabRouteActiveContext, TabsContext, type TabsContextValue } from '@renderer/hooks/tab'
import enUs from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import type * as RendererIpc from '@renderer/ipc'
import { agentBrowserRuntimeService as browserRuntime } from '@renderer/services/AgentBrowserRuntimeService'
import { attachPluginI18nBridge, uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { agentRightPanelSlot, type AgentRightPanelSlotContribution } from '@renderer/utils/agentPluginSlots'
import { isMac } from '@renderer/utils/platform'
import { defineUiPlugin } from '@renderer/utils/pluginUi'
import { agentWorkbenchMaximizedKey, agentWorkbenchTabGroupsKey } from '@shared/data/cache/agentWorkbenchTabGroups'
import type {
  AgentWorkbenchConfig,
  AgentWorkbenchHintsConfig,
  PreferenceKeyType
} from '@shared/data/preference/preferenceTypes'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import type { SurfacePageTab } from '@shared/utils/pluginSurfaces'
import { formatShortcutDisplay } from '@shared/utils/shortcut'

vi.unmock('@data/hooks/useCache')

const DEFAULT_CONFIG: AgentWorkbenchConfig = {
  order: ['files', 'changes', 'browser', 'terminal', 'trace'],
  pinnedIds: [],
  hiddenIds: [],
  dockPosition: 'right'
}

const DEFAULT_HINTS: AgentWorkbenchHintsConfig = {
  launcherHintDismissed: false,
  terminalDockHintDismissed: false,
  hasMovedDock: false,
  tipsDisabled: false,
  seenToolIds: null
}

const { prefStore, terminalState, ipcRequestMock, rightPaneResizeState } = vi.hoisted(() => {
  const values = new Map<string, unknown>()
  const listeners = new Set<() => void>()
  let version = 0

  const setPref = (key: string, nextValue: unknown) => {
    values.set(key, nextValue)
    version += 1
    for (const listener of listeners) listener()
  }

  return {
    prefStore: {
      values,
      listeners,
      getVersion: () => version,
      setPref,
      getPref: (key: string) => values.get(key),
      reset: () => {
        values.clear()
        version += 1
        for (const listener of listeners) listener()
      }
    },
    terminalState: {
      resources: [
        {
          id: 'term-1',
          host: { conversationId: 'session-wb', generation: 'gen-1' },
          title: 'Terminal 1',
          kind: 'pty',
          shell: 'zsh',
          createdAt: 1,
          retention: { kind: 'session' },
          process: { kind: 'running' },
          revision: 1,
          controlRevision: 1,
          cleanup: 'none'
        }
      ] as Array<Record<string, unknown>>,
      cleanupCount: 0,
      cleanupRecords: [] as Array<{ id: string; cwd: string }>,
      failCreate: false
    },
    ipcRequestMock: vi.fn(),
    rightPaneResizeState: ((): { mainRegionSize: { width: number; height: number } | null } => ({
      mainRegionSize: { width: 1200, height: 800 }
    }))()
  }
})

function useReactivePref<T>(key: string): [T, (next: T) => void] {
  useSyncExternalStore(
    (listener) => {
      prefStore.listeners.add(listener)
      return () => prefStore.listeners.delete(listener)
    },
    () => prefStore.getVersion(),
    () => 0
  )
  return [
    (prefStore.getPref(key) ?? getDefaultValue(key as PreferenceKeyType)) as T,
    async (next: T) => {
      prefStore.setPref(key, next)
    }
  ]
}

function useReactiveMultiplePrefs<T extends Record<string, string>>(
  keys: T
): [{ [K in keyof T]: unknown }, (patch: Partial<{ [K in keyof T]: unknown }>) => Promise<void>] {
  useSyncExternalStore(
    (listener) => {
      prefStore.listeners.add(listener)
      return () => prefStore.listeners.delete(listener)
    },
    () => prefStore.getVersion(),
    () => 0
  )
  const values = {} as { [K in keyof T]: unknown }
  for (const [alias, prefKey] of Object.entries(keys)) {
    values[alias as keyof T] = prefStore.getPref(prefKey) ?? getDefaultValue(prefKey as PreferenceKeyType)
  }
  return [
    values,
    async (patch: Partial<{ [K in keyof T]: unknown }>) => {
      for (const [alias, value] of Object.entries(patch)) {
        const prefKey = keys[alias as keyof T]
        if (prefKey) prefStore.setPref(prefKey, value)
      }
    }
  ]
}

const resizeObservers: Array<{ target: Element; callback: ResizeObserverCallback }> = []

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryUi>())

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: useReactivePref,
  useMultiplePreferences: useReactiveMultiplePrefs
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: useReactivePref,
  useMultiplePreferences: useReactiveMultiplePrefs
}))

vi.mock('@renderer/hooks/agent/useAgentDesktopControls', () => ({
  useAgentDesktopControls: () => ({
    controls: [],
    pending: new Set(),
    loading: false,
    failed: false,
    claim: vi.fn(),
    stop: vi.fn()
  })
}))

vi.mock('@renderer/ipc', async (importActual) => ({
  ...(await importActual<typeof RendererIpc>()),
  ipcApi: {
    ...(await importActual<typeof RendererIpc>()).ipcApi,
    request: (route: string, ...args: unknown[]) => {
      if (route === 'terminal.list') {
        return Promise.resolve({ resources: terminalState.resources, truncated: false })
      }
      if (route === 'terminal.cleanup.status') {
        return Promise.resolve({ count: terminalState.cleanupCount })
      }
      if (route === 'terminal.cleanup.list') {
        return Promise.resolve(terminalState.cleanupRecords)
      }
      if (route === 'terminal.create') {
        if (terminalState.failCreate) {
          return Promise.reject(new Error('Maximum running terminals reached'))
        }
        const payload = args[0] as { sessionId?: string } | undefined
        const nextId = `term-${terminalState.resources.length + 1}`
        const created = {
          id: nextId,
          host: { conversationId: payload?.sessionId ?? 'session-wb', generation: 'gen-1' },
          title: `Terminal ${terminalState.resources.length + 1}`,
          kind: 'pty',
          shell: 'zsh',
          createdAt: Date.now(),
          retention: { kind: 'session' },
          process: { kind: 'running' },
          revision: 1,
          controlRevision: 1,
          cleanup: 'none'
        }
        terminalState.resources = [...terminalState.resources, created]
        return Promise.resolve({ kind: 'resource', resource: created })
      }
      if (route === 'ai.session.get') {
        return Promise.resolve({ session: null })
      }
      return ipcRequestMock(route, ...args)
    }
  }
}))

vi.mock('@renderer/components/chat/shell/RightPaneHost', () => ({
  PersistentRightPaneHost: ({
    children,
    maximized,
    open,
    sizingPolicy,
    onMainRegionSizeChange
  }: PropsWithChildren<{
    maximized?: boolean
    open?: boolean
    sizingPolicy?: RightPaneSizingPolicy
    onMainRegionSizeChange?: (size: { width: number; height: number } | null) => void
  }>) => {
    const size = rightPaneResizeState.mainRegionSize
    const width = size?.width ?? 0
    const height = size?.height ?? 0
    useEffect(() => {
      onMainRegionSizeChange?.(width > 0 && height > 0 ? { width, height } : null)
    }, [height, onMainRegionSizeChange, width])
    return (
      <section
        data-testid="right-pane"
        data-right-pane
        data-open={String(Boolean(open))}
        data-maximized={String(Boolean(maximized))}
        data-has-sizing-policy={String(Boolean(sizingPolicy))}
        data-policy-default-width={
          sizingPolicy?.resolveDefaultWidth
            ? String(
                sizingPolicy.resolveDefaultWidth({
                  mainRegionWidth: width || null,
                  storedWidth: 280,
                  defaultWidth: 280,
                  minWidth: 255,
                  maxWidth: undefined,
                  cacheKey: 'ui.chat.artifact_pane.width'
                }) ?? ''
              )
            : ''
        }>
        {sizingPolicy && (
          <>
            <button
              type="button"
              data-testid="probe-right-commit-width"
              onClick={() => sizingPolicy.onUserCommitWidth?.(520)}
            />
            <button type="button" data-testid="probe-right-reset-width" onClick={() => sizingPolicy.onResetWidth?.()} />
          </>
        )}
        {children}
      </section>
    )
  }
}))

vi.mock('@renderer/components/chat/panes/profile', () => ({
  PROFILE_PANE_ID: 'profile',
  AgentProfilePane: () => <input aria-label="Profile selection" />
}))

vi.mock('@renderer/components/chat/shell/BottomPaneHost', () => ({
  BottomPaneHost: ({
    children,
    maximized,
    open,
    height,
    onHeightChange
  }: PropsWithChildren<{
    maximized?: boolean
    open?: boolean
    height?: number | null
    onHeightChange?: (height: number | null) => void
  }>) => (
    <section
      data-testid="bottom-pane"
      data-bottom-pane
      inert={!open}
      aria-hidden={!open || undefined}
      data-open={String(Boolean(open))}
      data-maximized={String(Boolean(maximized))}
      data-height={height === null || height === undefined ? '' : String(height)}>
      {onHeightChange && (
        <>
          <button type="button" data-testid="probe-bottom-commit-height" onClick={() => onHeightChange(296)} />
          <button type="button" data-testid="probe-bottom-reset-height" onClick={() => onHeightChange(null)} />
        </>
      )}
      {children}
    </section>
  )
}))

vi.mock('@renderer/components/chat/panes/ArtifactPane', () => ({
  ArtifactPaneView: () => <div data-testid="artifact-pane">Files content</div>,
  getArtifactPaneSelectionPath: (selection: { filePath?: string } | null) => selection?.filePath ?? '',
  resolveArtifactPaneFileSelection: () => null
}))

vi.mock('@renderer/components/chat/panes/useArtifactFileTreeModel', () => ({
  ARTIFACT_MISSING_WORKSPACE_TREE_OPTIONS: { maxDepth: 1, watchMissingRoot: true },
  isSelectableFileNode: () => false,
  useArtifactFileTreeModel: () => ({
    loading: false,
    hasLoaded: true,
    error: null,
    nodeById: new Map(),
    expandedIds: new Set(),
    rootChildren: []
  })
}))

vi.mock('@renderer/components/chat/trace/TracePane', () => ({
  TracePane: () => <div data-testid="trace-pane">Trace content</div>
}))

vi.mock('../AgentBrowserView', () => ({
  AgentBrowserView: (props: { initialUrl?: string }) => (
    <div data-testid="webview-browser" data-url={props.initialUrl ?? ''}>
      Browser content
    </div>
  )
}))

vi.mock('@renderer/components/terminal/TerminalPane', () => ({
  TerminalPane: ({
    sessionId,
    resourceId,
    renderHeader,
    renderHeaderMenu
  }: {
    sessionId: string
    resourceId?: string | null
    renderHeader?: (node: ReactNode) => ReactNode
    renderHeaderMenu?: (menu: { items: ReactNode; onCloseAutoFocus?: (event: Event) => void }) => ReactNode
  }) => (
    <div
      data-testid="terminal-pane"
      data-terminal-surface="true"
      tabIndex={-1}
      data-session-id={sessionId}
      data-resource-id={resourceId ?? ''}>
      {renderHeaderMenu
        ? renderHeaderMenu({ items: <div data-testid="terminal-header-menu-items">Terminal Menu Item</div> })
        : renderHeader?.(<span data-testid="terminal-header-slot" />)}
      Terminal live view ({resourceId ?? 'empty'})
    </div>
  )
}))

vi.mock('@renderer/components/FilePreview', () => ({
  FilePreviewNavigationProvider: ({ children }: PropsWithChildren) => <>{children}</>,
  hasRenderedFilePreview: () => false
}))

import { AgentRightPane, useOptionalAgentWorkbench } from '../index'

function ExplicitPluginTrigger({ panelId }: { readonly panelId: string }) {
  const actions = useRightPanelActions()
  return (
    <button
      type="button"
      data-testid={`open-explicit-${panelId}`}
      onClick={() => actions.tryOpen(panelId, { userInitiated: true })}>
      Open explicit plugin
    </button>
  )
}

function ToolbarHost({ browserEnabled }: { browserEnabled: boolean }) {
  const panel = useRightPanelState()
  const workbench = useOptionalAgentWorkbench()
  if (panel.presentationMaximized || workbench?.dockState.maximizedGroup) return null
  return (
    <div data-conversation-shell-topbar>
      <AgentRightPane.Shortcuts browserEnabled={browserEnabled} />
    </div>
  )
}

function PanelStateProbe() {
  const panel = useRightPanelState()
  const workbench = useOptionalAgentWorkbench()
  return (
    <>
      <output data-testid="probe-panel-id">{panel.activePanelId ?? ''}</output>
      <output data-testid="probe-maximized">{String(panel.presentationMaximized)}</output>
      <output data-testid="probe-maximized-group">{workbench?.dockState.maximizedGroup ?? 'none'}</output>
      <output data-testid="probe-conversation-selected">
        {String(Boolean(workbench?.dockState.conversationSelected))}
      </output>
      <output data-testid="probe-right-keys">{workbench?.dockState.orderByGroup.right.join(',') ?? ''}</output>
      <output data-testid="probe-bottom-keys">{workbench?.dockState.orderByGroup.bottom.join(',') ?? ''}</output>
      <output data-testid="probe-right-active">{workbench?.dockState.activeKeyByGroup.right ?? ''}</output>
      <output data-testid="probe-bottom-active">{workbench?.dockState.activeKeyByGroup.bottom ?? ''}</output>
    </>
  )
}

function WebviewFocusProbe({ focused }: { focused: boolean }) {
  useCommandContextKey('webview.focused', focused)
  return null
}

const testPluginHostBridge: PluginUiHostBridge = {
  invokeRpc: async () => null,
  subscribeEvent: () => () => {},
  usePersistCache: (_pluginId, _key, initialValue) => [initialValue, () => {}] as const,
  useSharedCache: (_pluginId, _key, initialValue) => [initialValue, () => {}] as const,
  useContextKey: () => {},
  useTranslation: () => ({ t: (key) => key })
}

function TestWorkbenchHarness({
  sessionId = 'session-wb',
  workspacePath = '/tmp/workbench-ws',
  browserEnabled = true,
  routeActive = true,
  activeTabId = 'tab-agent',
  webviewFocused = false,
  sessionList,
  extraChildren
}: {
  sessionId?: string | null
  workspacePath?: string | null
  browserEnabled?: boolean
  routeActive?: boolean
  activeTabId?: string
  webviewFocused?: boolean
  sessionList?: ReactNode
  extraChildren?: ReactNode
}) {
  return (
    <PluginUiHostProvider bridge={testPluginHostBridge}>
      <CommandContextKeyProvider>
        <CommandProvider>
          <WebviewFocusProbe focused={webviewFocused} />
          <TabsContext
            value={
              {
                tabs: [{ id: 'tab-agent', type: 'route', url: '/agents', title: 'Agent' }],
                activeTabId
              } as TabsContextValue
            }>
            <TabIdContext value="tab-agent">
              <TabRouteActiveContext value={routeActive}>
                <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}>
                  <FileEditSessionProvider>
                    <div data-chat-app-shell-main-region style={{ width: '1200px', height: '800px' }}>
                      <AgentRightPane.Scope
                        resourcePane={sessionList ? { label: 'Sessions', node: sessionList } : null}
                        sessionId={sessionId ?? undefined}
                        agentId="agent-1"
                        workspacePath={workspacePath ?? undefined}
                        workspaceType="user"
                        browserEnabled={browserEnabled}
                        messages={[]}
                        partsByMessageId={{}}>
                        <ToolbarHost browserEnabled={browserEnabled} />
                        <PanelStateProbe />
                        {extraChildren}
                        <AgentRightPane.BottomViewport />
                        <AgentRightPane.Viewport />
                      </AgentRightPane.Scope>
                    </div>
                  </FileEditSessionProvider>
                </SWRConfig>
              </TabRouteActiveContext>
            </TabIdContext>
          </TabsContext>
        </CommandProvider>
      </CommandContextKeyProvider>
    </PluginUiHostProvider>
  )
}

async function openLauncherViaPlus(user: ReturnType<typeof userEvent.setup>, group: 'right' | 'bottom' = 'right') {
  await user.click(screen.getByTestId(group === 'bottom' ? 'agent-bottom-resources-plus' : 'agent-resources-plus'))
}

const customPluginDisposables: Array<ReturnType<typeof uiPluginRegistry.registerPlugin>> = []

function registerCustomPlugin(mod: Parameters<typeof uiPluginRegistry.registerPlugin>[0]) {
  customPluginDisposables.push(uiPluginRegistry.registerPlugin(mod))
}

function disableExistingCustomPlugins() {
  while (customPluginDisposables.length > 0) {
    customPluginDisposables.pop()?.dispose()
  }
  for (const id of ['plugin.initial-inventory', 'plugin.opted-in', 'plugin.second', 'plugin.unlisted']) {
    uiPluginRegistry.disablePlugin(id)
  }
}

describe('AgentWorkbench (AC1–AC4, AC7, AC9–AC11)', () => {
  beforeAll(async () => {
    installDndDomStubs()
    await i18n.changeLanguage('en-US')
    attachPluginI18nBridge(uiPluginRegistry, i18n)
    vi.stubGlobal(
      'ResizeObserver',
      class {
        callback: ResizeObserverCallback
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback
        }
        observe(target: Element) {
          resizeObservers.push({ target, callback: this.callback })
        }
        unobserve() {}
        disconnect() {}
      }
    )
  })

  beforeEach(() => {
    vi.clearAllMocks()
    disableExistingCustomPlugins()
    resizeObservers.length = 0
    MockCacheUtils.resetMocks()
    prefStore.reset()
    prefStore.setPref('agent.workbench.config', {
      ...DEFAULT_CONFIG,
      order: [...DEFAULT_CONFIG.order],
      pinnedIds: [],
      hiddenIds: []
    })
    prefStore.setPref('agent.workbench.hints', { ...DEFAULT_HINTS })
    prefStore.setPref('app.developer_mode.enabled', true)
    prefStore.setPref('app.browser.agent_control.enabled', true)
    prefStore.setPref('agent.details.sections', getDefaultValue('agent.details.sections'))
    terminalState.resources = [
      {
        id: 'term-1',
        host: { conversationId: 'session-wb', generation: 'gen-1' },
        title: 'Terminal 1',
        kind: 'pty',
        shell: 'zsh',
        createdAt: 1,
        retention: { kind: 'session' },
        process: { kind: 'running' },
        revision: 1,
        controlRevision: 1,
        cleanup: 'none'
      }
    ]
    terminalState.cleanupCount = 0
    terminalState.cleanupRecords = []
    terminalState.failCreate = false
    rightPaneResizeState.mainRegionSize = { width: 1200, height: 800 }
    ipcRequestMock.mockResolvedValue({ ok: true })
  })

  it('AC1: default toolbar has Session details and independent pane toggles, details keeps geometry, launcher lists eligible tools & excludes disabled Browser', async () => {
    const user = userEvent.setup()
    const view = render(<TestWorkbenchHarness />)

    const toolbar = screen.getByTestId('agent-workbench-toolbar')
    const toolbarButtons = within(toolbar).getAllByRole('button')
    expect(toolbarButtons).toHaveLength(3)
    expect(toolbarButtons[0]).toHaveAccessibleName(enUs['agent.right_pane.tabs.details'])
    expect(toolbarButtons[1]).toHaveAccessibleName(enUs['settings.shortcuts.workbench_toggle_bottom'])
    expect(toolbarButtons[2]).toHaveAccessibleName(enUs['agent.workbench.toggle_label'])
    expect(screen.queryByTestId('agent-workbench-toolbar-divider')).not.toBeInTheDocument()

    // Session details popover opens without changing workbench panel state/geometry
    await user.click(toolbarButtons[0])
    expect(screen.getByRole('dialog', { name: enUs['agent.right_pane.tabs.details'] })).toBeInTheDocument()
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')

    // Opening Workbench opens launcher grid listing localized names
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    expect(within(toolbar).getByRole('button', { name: enUs['agent.right_pane.tabs.details'] })).toBeVisible()
    expect(
      within(toolbar).getByRole('button', { name: enUs['settings.shortcuts.workbench_toggle_bottom'] })
    ).toBeVisible()
    expect(within(toolbar).getByRole('button', { name: enUs['common.close_sidebar'], pressed: true })).toBeVisible()
    expect(screen.getByTestId('agent-workbench-launcher')).toBeVisible()
    expect(screen.getByTestId('workbench-tool-tile-files')).toHaveTextContent(enUs['agent.right_pane.tabs.files'])
    expect(screen.getByTestId('workbench-tool-tile-browser')).toHaveTextContent(enUs['agent.right_pane.tabs.browser'])
    expect(screen.getByTestId('workbench-tool-tile-terminal')).toHaveTextContent(enUs['terminal.title'])
    expect(screen.getByTestId('workbench-tool-tile-trace')).toHaveTextContent(enUs['trace.label'])

    // Disabling agent browser excludes Browser from grid without losing saved config
    view.rerender(<TestWorkbenchHarness browserEnabled={false} />)
    expect(screen.queryByTestId('workbench-tool-tile-browser')).not.toBeInTheDocument()
    const savedConfig = prefStore.getPref('agent.workbench.config') as AgentWorkbenchConfig
    expect(savedConfig.order).toContain('browser')
  })

  describe.each(['right', 'bottom'])('%s workbench tab focus', (group) => {
    async function openFilesAndNewTab() {
      const user = userEvent.setup()
      terminalState.resources = []
      render(<TestWorkbenchHarness />)
      await user.click(
        screen.getByTestId(group === 'right' ? 'agent-workbench-toggle' : 'agent-workbench-bottom-toggle')
      )
      const pane = within(screen.getByTestId(`${group}-pane`))
      await user.click(pane.getByTestId('workbench-tool-tile-files'))
      await user.click(pane.getByRole('button', { name: enUs['agent.workbench.open_new_tab'] }))
      return { user, pane }
    }

    it('focuses New tab after deleting Files and allows another Delete immediately', async () => {
      const { user, pane } = await openFilesAndNewTab()
      const files = pane.getByRole('tab', { name: 'Files' })
      await user.click(files)
      expect(files).toHaveFocus()
      await user.keyboard('{Delete}')

      expect(files).not.toBeInTheDocument()
      const newTab = pane.getByRole('tab', { name: 'New tab', selected: true })
      await waitFor(() => expect(newTab).toHaveFocus())
      await user.keyboard('{Delete}')
      expect(newTab).not.toBeInTheDocument()
    })

    it('focuses Files after deleting New tab', async () => {
      const { user, pane } = await openFilesAndNewTab()
      await user.click(pane.getByRole('tab', { name: 'New tab' }))
      await user.keyboard('{Delete}')
      await waitFor(() => expect(pane.getByRole('tab', { name: 'Files', selected: true })).toHaveFocus())
    })

    it('does not move focus to Files after a pointer close', async () => {
      const { user, pane } = await openFilesAndNewTab()
      await user.click(pane.getByRole('button', { name: 'Close New tab' }))
      const files = pane.getByRole('tab', { name: 'Files', selected: true })
      await new Promise(requestAnimationFrame)
      expect(files).not.toHaveFocus()
    })

    it('closes the middle-clicked tab without activating it', async () => {
      const { user, pane } = await openFilesAndNewTab()
      const files = pane.getByRole('tab', { name: 'Files', selected: false })
      const newTab = pane.getByRole('tab', { name: 'New tab', selected: true })

      await user.pointer({ target: files, keys: '[MouseMiddle]' })

      expect(files).not.toBeInTheDocument()
      expect(newTab).toHaveAttribute('aria-selected', 'true')

      await user.pointer({ target: newTab, keys: '[MouseMiddle]' })

      expect(newTab).not.toBeInTheDocument()
      expect(
        screen.getByTestId(group === 'right' ? 'agent-workbench-toggle' : 'agent-workbench-bottom-toggle')
      ).toHaveAttribute('aria-pressed', 'false')
    })
  })

  it('AC2: zero-tab launcher uses unified header without Back; + opens closable New tab; original tab/close return; terminal menu creates new terminal; More omits stale cleanup', async () => {
    const user = userEvent.setup()
    terminalState.resources = []
    terminalState.cleanupCount = 2
    terminalState.cleanupRecords = [{ id: 'cleanup-1', cwd: '/tmp/stale-terminal' }]

    render(<TestWorkbenchHarness />)

    expect(screen.getByTestId('agent-workbench-toggle')).toHaveAccessibleName(enUs['agent.workbench.toggle_label'])

    // Opening with 0 tabs shows the Launcher directly without a separate Workbench header, Back button, or New tab pill
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    expect(screen.getByTestId('agent-workbench-launcher')).toBeVisible()
    expect(screen.queryByTestId('agent-workbench-header')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workbench-back-button')).not.toBeInTheDocument()
    expect(document.querySelector('[data-workbench-tab-key="new-tab:right"]')).toBeNull()
    expect(screen.queryByTestId('workbench-tile-terminal-warning')).not.toBeInTheDocument()

    // Open Terminal from grid -> zero Back/Grid buttons; + exposes localized "New tab" label
    await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
    expect(await screen.findByTestId('terminal-pane')).toBeVisible()
    expect(screen.queryByTestId('workbench-grid-button')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workbench-bottom-grid-button')).not.toBeInTheDocument()
    const plusBtn = screen.getByTestId('agent-resources-plus')
    expect(plusBtn).toHaveAccessibleName(enUs['agent.workbench.open_new_tab'])

    // Clicking + appends a closable temporary "New tab" while preserving existing tabs and opening NO dropdown
    await user.click(plusBtn)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByTestId('agent-workbench-launcher')).toBeVisible()
    expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1,new-tab:right')
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('new-tab:right')
    const newTabEl = document.querySelector<HTMLElement>('[data-workbench-tab-key="new-tab:right"]')!
    expect(newTabEl).toHaveTextContent(enUs['agent.workbench.new_tab'])

    // Clicking the original tab switches back directly; reopening and closing New tab also returns cleanly
    await user.click(document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-1"] [role="tab"]')!)
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('terminal:term-1')
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('terminal')

    await user.click(screen.getByTestId('agent-resources-plus'))
    expect(screen.getByTestId('agent-workbench-launcher')).toBeVisible()
    await user.click(
      document.querySelector<HTMLElement>('[data-workbench-tab-key="new-tab:right"] [data-tab-close="true"]')!
    )
    expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1')
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('terminal:term-1')
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('terminal')

    // Terminal tab right-click menu offers "New terminal" with live shortcut
    fireEvent.contextMenu(document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-1"]')!)
    expect(await screen.findByRole('menuitem', { name: new RegExp(enUs['terminal.new_terminal']) })).toBeInTheDocument()
    await user.keyboard('{Escape}')

    // More omits stale cleanup and duplicate shortcuts
    expect(screen.queryByTestId('workbench-more-warning')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('workbench-more-button'))
    const moreMenu = await screen.findByRole('menu')
    expect(within(moreMenu).queryByText('/tmp/stale-terminal')).not.toBeInTheDocument()
    expect(within(moreMenu).queryByText(enUs['terminal.new_terminal'])).not.toBeInTheDocument()
    expect(within(moreMenu).queryByText(enUs['agent.right_pane.tabs.files'])).not.toBeInTheDocument()
    expect(within(moreMenu).queryByText(enUs['agent.workbench.all_tools'])).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    // Panel close returns focus to Workbench toggle
    await user.click(screen.getByRole('button', { name: enUs['common.close_sidebar'] }))
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('agent-workbench-toggle')))

    // Reopen resumes Terminal
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('terminal')
  })

  it('AC3: keyboard Customize dialog reorders, pins, hides all (auto-unpinning while keeping More reachable), and Restore defaults preserves open resources & hints', async () => {
    const user = userEvent.setup()
    prefStore.setPref('agent.workbench.hints', {
      launcherHintDismissed: true,
      terminalDockHintDismissed: true,
      hasMovedDock: true,
      tipsDisabled: false,
      seenToolIds: ['files', 'changes', 'browser', 'terminal', 'trace']
    })

    render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
    expect(await screen.findByTestId('terminal-pane')).toBeVisible()

    // Open Customize tools via More menu
    await user.click(screen.getByTestId('workbench-more-button'))
    await user.click(screen.getByTestId('workbench-customize-action'))
    const dialog = screen.getByTestId('workbench-customize-dialog')
    expect(dialog).toBeVisible()

    // Keyboard: Move Terminal up, Pin Files and Terminal, reorder Terminal before Files in toolbar
    await user.click(screen.getByTestId('workbench-customize-up-terminal'))
    await user.click(screen.getByTestId('workbench-customize-pin-files'))
    await user.click(screen.getByTestId('workbench-customize-pin-terminal'))
    await user.click(screen.getByTestId('workbench-customize-pin-up-terminal'))

    expect(screen.getByTestId('agent-workbench-toolbar-divider')).toBeInTheDocument()
    let config = prefStore.getPref('agent.workbench.config') as AgentWorkbenchConfig
    expect(config.pinnedIds).toEqual(['terminal', 'files'])
    expect(config.order.indexOf('terminal')).toBeLessThan(config.order.indexOf('browser'))

    // Hide all tools -> auto-unpins everything, More menu stays reachable
    for (const toolId of ['files', 'changes', 'browser', 'terminal', 'trace']) {
      await user.click(screen.getByTestId(`workbench-customize-visible-${toolId}`))
    }
    config = prefStore.getPref('agent.workbench.config') as AgentWorkbenchConfig
    expect(config.hiddenIds).toEqual(['files', 'changes', 'browser', 'terminal', 'trace'])
    expect(config.pinnedIds).toEqual([])
    expect(screen.queryByTestId('agent-workbench-toolbar-divider')).not.toBeInTheDocument()

    // Close dialog -> switch to All tools via + -> empty state visible while More menu still works
    await user.click(within(dialog).getAllByRole('button', { name: enUs['common.close'] })[0])
    await openLauncherViaPlus(user, 'right')
    expect(screen.getByTestId('workbench-launcher-empty')).toBeVisible()

    // Restore via More menu then closing temporary New tab returns to preserved Terminal without replaying dismissed hints
    await user.click(screen.getByTestId('workbench-more-button'))
    await user.click(screen.getByTestId('workbench-restore-defaults'))
    expect(screen.getByTestId('workbench-tool-tile-terminal')).toBeVisible()
    await user.click(
      document.querySelector<HTMLElement>('[data-workbench-tab-key="new-tab:right"] [data-tab-close="true"]')!
    )
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('terminal')
    config = prefStore.getPref('agent.workbench.config') as AgentWorkbenchConfig
    expect(config).toEqual(DEFAULT_CONFIG)
    expect(screen.queryByTestId('workbench-launcher-hint')).not.toBeInTheDocument()

    const hints = prefStore.getPref('agent.workbench.hints') as AgentWorkbenchHintsConfig
    expect(hints.launcherHintDismissed).toBe(true)
    expect(hints.hasMovedDock).toBe(true)
  })

  it('hands focus to New tab and replaces it with Browser on B despite inactive overlays', async ({
    onTestFinished
  }) => {
    onTestFinished(() => browserRuntime.close('session-wb'))
    terminalState.resources = []
    const user = userEvent.setup()
    render(
      <TestWorkbenchHarness
        extraChildren={
          <>
            <div role="dialog" data-state="closed" hidden inert />
            <div role="menu" data-state="closed" />
            <div style={{ display: 'none' }}>
              <div role="dialog" />
            </div>
            <div role="dialog" data-onboarding-guide="test" />
          </>
        }
      />
    )
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-files'))
    await openLauncherViaPlus(user)

    expect(screen.getByTestId('probe-right-keys')).toHaveTextContent(/^files,new-tab:right$/)
    expect(screen.getByTestId('agent-workbench-launcher')).toHaveFocus()
    await user.keyboard('b')
    expect(screen.getByTestId('probe-right-keys')).toHaveTextContent(/^files,browser:[^,]+$/)
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent(/^browser:/)
  })

  it.each(['dialog', 'alertdialog', 'menu'])('keeps focus in an open %s when New tab is requested', async (role) => {
    const user = userEvent.setup()
    render(<TestWorkbenchHarness extraChildren={<div role={role} data-state="open" tabIndex={-1} />} />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-files'))

    const overlay = screen.getByRole(role)
    overlay.focus()
    fireEvent.click(screen.getByTestId('agent-resources-plus'))
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('new-tab:right')
    expect(overlay).toHaveFocus()
  })

  it('focuses the bottom launcher while the right terminal dock hint stays open', async ({ onTestFinished }) => {
    onTestFinished(() => browserRuntime.close('session-wb'))
    const user = userEvent.setup()
    render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-bottom-toggle'))
    await user.click(within(screen.getByTestId('bottom-pane')).getByTestId('workbench-tool-tile-browser'))
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
    const hint = await screen.findByTestId('workbench-terminal-dock-hint')

    screen.getByTestId('agent-bottom-resources-plus').focus()
    await user.keyboard('{Enter}')
    const launcher = within(screen.getByTestId('bottom-pane')).getByTestId('agent-workbench-launcher')
    expect(hint).toBeVisible()
    expect(launcher).toHaveFocus()
    await user.keyboard('b')
    expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent(/^browser:/)
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent(/^terminal:/)
  })

  it('hands focus to New tab when leaving the terminal dock hint', async () => {
    const user = userEvent.setup()
    render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
    expect(await screen.findByTestId('workbench-terminal-dock-hint')).toBeInTheDocument()
    await openLauncherViaPlus(user)
    expect(screen.getByTestId('agent-workbench-launcher')).toHaveFocus()
  })

  it('AC4: progressive discovery hints show once anchored to the terminal tab without stealing focus, stop after dismissal/use/opt-out, and tab tooltip describes drag & menus', async () => {
    const user = userEvent.setup()
    const view = render(<TestWorkbenchHarness />)

    const toggle = screen.getByTestId('agent-workbench-toggle')
    toggle.focus()
    await user.click(toggle)

    // The launcher receives local shortcuts immediately, even with the footer hint.
    const launcherHint = screen.getByTestId('workbench-launcher-hint')
    expect(launcherHint).toHaveTextContent(enUs['agent.workbench.launcher_hint'])
    await waitFor(() => expect(screen.getByTestId('agent-workbench-launcher')).toHaveFocus())

    // Opening Terminal manually on right replaces launcher hint with terminal-tab-anchored dock popover without stealing focus
    const terminalTile = screen.getByTestId('workbench-tool-tile-terminal')
    terminalTile.focus()
    await user.click(terminalTile)
    expect(screen.queryByTestId('workbench-launcher-hint')).not.toBeInTheDocument()

    const dockHint = await screen.findByTestId('workbench-terminal-dock-hint')
    expect(dockHint).toHaveTextContent(enUs['agent.workbench.terminal_dock_hint'])
    expect(
      within(dockHint).getByRole('button', { name: enUs['agent.workbench.move_tab_to_bottom_action'] })
    ).toBeInTheDocument()
    expect(dockHint.contains(document.activeElement)).toBe(false)

    await user.click(within(dockHint).getByRole('button', { name: enUs['agent.workbench.dismiss'] }))
    expect(screen.queryByTestId('workbench-terminal-dock-hint')).not.toBeInTheDocument()

    // Tab hover and focus tooltip explains per-tab drag and menu moves
    expect(enUs['agent.workbench.tab_drag_tooltip']).toBe('Drag to dock')
    const termTabTrigger = document.querySelector<HTMLElement>(
      '[data-workbench-tab-key="terminal:term-1"] [role="tab"]'
    )!
    expect(termTabTrigger).not.toBeNull()
    await user.hover(termTabTrigger)
    await waitFor(
      () => {
        const tooltips = screen.queryAllByRole('tooltip')
        expect(tooltips.some((tip) => tip.textContent === enUs['agent.workbench.tab_drag_tooltip'])).toBe(true)
      },
      { timeout: 2000 }
    )
    await user.unhover(termTabTrigger)
    fireEvent.pointerMove(document.body, { clientX: 500, clientY: 500 })
    await waitFor(
      () => {
        const tooltips = screen.queryAllByRole('tooltip')
        expect(tooltips.some((tip) => tip.textContent === enUs['agent.workbench.tab_drag_tooltip'])).toBe(false)
      },
      { timeout: 2000 }
    )

    const origMatches = termTabTrigger.matches.bind(termTabTrigger)
    const matchesSpy = vi.spyOn(termTabTrigger, 'matches').mockImplementation((selector) => {
      return selector === ':focus-visible' ? true : origMatches(selector)
    })
    try {
      await user.keyboard('{Tab}')
      fireEvent.focus(termTabTrigger)
      await waitFor(
        () => {
          const tooltips = screen.queryAllByRole('tooltip')
          expect(tooltips.some((tip) => tip.textContent === enUs['agent.workbench.tab_drag_tooltip'])).toBe(true)
        },
        { timeout: 2000 }
      )
      fireEvent.blur(termTabTrigger)
      await waitFor(
        () => {
          const tooltips = screen.queryAllByRole('tooltip')
          expect(tooltips.some((tip) => tip.textContent === enUs['agent.workbench.tab_drag_tooltip'])).toBe(false)
        },
        { timeout: 2000 }
      )
    } finally {
      matchesSpy.mockRestore()
    }

    // Switching to launcher and remounting keeps hints suppressed
    await openLauncherViaPlus(user, 'right')
    expect(screen.queryByTestId('workbench-launcher-hint')).not.toBeInTheDocument()

    view.unmount()
    MockCacheUtils.resetMocks()
    const second = render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    expect(screen.queryByTestId('workbench-launcher-hint')).not.toBeInTheDocument()

    // Prior-use suppression: pinning stops launcher hint, and prior dock move skips Terminal dock prompt
    second.unmount()
    MockCacheUtils.resetMocks()
    prefStore.setPref('agent.workbench.hints', {
      launcherHintDismissed: false,
      terminalDockHintDismissed: false,
      hasMovedDock: true,
      tipsDisabled: false,
      seenToolIds: ['files', 'changes', 'browser', 'terminal', 'trace']
    })
    const third = render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
    expect(screen.queryByTestId('workbench-terminal-dock-hint')).not.toBeInTheDocument()

    // Verify "Don't show tips again" disables remaining hints & new badges without changing customization
    third.unmount()
    MockCacheUtils.resetMocks()
    prefStore.setPref('agent.workbench.config', {
      ...DEFAULT_CONFIG,
      pinnedIds: ['files']
    })
    prefStore.setPref('agent.workbench.hints', {
      launcherHintDismissed: false,
      terminalDockHintDismissed: false,
      hasMovedDock: false,
      tipsDisabled: false,
      seenToolIds: ['files', 'changes', 'browser', 'terminal', 'trace']
    })
    render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    const hintBanner = screen.getByTestId('workbench-launcher-hint')
    await user.click(within(hintBanner).getByText(enUs['agent.workbench.dont_show_tips']))
    expect(screen.queryByTestId('workbench-launcher-hint')).not.toBeInTheDocument()
    expect((prefStore.getPref('agent.workbench.hints') as AgentWorkbenchHintsConfig).tipsDisabled).toBe(true)
    expect((prefStore.getPref('agent.workbench.config') as AgentWorkbenchConfig).pinnedIds).toEqual(['files'])
  })

  it('AC5 & AC6: moves only one of two terminals via menu & pointer drag into bottom/existing groups, supports Escape cancel & simultaneous panes', async () => {
    const user = userEvent.setup()
    browserRuntime.declare('session-wb', 'wb-test-owner')
    try {
      render(<TestWorkbenchHarness />)

      const mainRegion = document.querySelector<HTMLElement>('[data-chat-app-shell-main-region]')!
      vi.spyOn(mainRegion, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 800))

      // Wait for SWR terminal.list to populate term-1, then open Terminal in Right (creates term-2)
      await waitFor(() => expect(document.querySelector('[data-workbench-tab-key="terminal:term-1"]')).toBeNull())
      await user.click(screen.getByTestId('agent-workbench-toggle'))
      await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
      await waitFor(() =>
        expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1,terminal:term-2')
      )

      // Select Terminal from New tab when Terminal 1 & 2 already exist -> creates Terminal 3 replacing new-tab:right in-place
      await openLauncherViaPlus(user, 'right')
      await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
      await waitFor(() => expect(screen.getByTestId('probe-right-keys').textContent).toContain('terminal:term-3'))
      expect(screen.getByTestId('probe-right-keys')).toHaveTextContent(
        'terminal:term-1,terminal:term-2,terminal:term-3'
      )
      expect(screen.getByTestId('probe-right-active')).toHaveTextContent('terminal:term-3')

      // Selecting Browser twice via + New tab creates two distinct web page instances replacing new-tab:right in-place
      await openLauncherViaPlus(user, 'right')
      await user.click(screen.getByTestId('workbench-tool-tile-browser'))
      await openLauncherViaPlus(user, 'right')
      await user.click(screen.getByTestId('workbench-tool-tile-browser'))
      const browserKeys = (screen.getByTestId('probe-right-keys').textContent ?? '')
        .split(',')
        .filter((key) => key.startsWith('browser:'))
      expect(browserKeys).toHaveLength(2)
      expect(new Set(browserKeys).size).toBe(2)

      // Activate Terminal 1, then move ONLY Terminal 2 to Bottom -> Terminal 1, Terminal 3 & browsers stay in Right
      await user.click(document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-1"] [role="tab"]')!)
      const term2Tab = document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-2"] [role="tab"]')!
      await user.click(term2Tab)
      await user.click(screen.getByTestId('workbench-more-button'))
      await user.click(screen.getByTestId('workbench-move-tab-bottom'))

      expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1,terminal:term-3')
      expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('terminal:term-2')
      expect(screen.getByTestId('probe-right-active')).toHaveTextContent('terminal:term-3')
      expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('terminal:term-2')
      expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'true')
      expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')

      // Bottom + opens New tab in Bottom without disturbing Right; clicking singleton Files reuses its group without yanking it
      const bottomPlus = screen.getByTestId('agent-bottom-resources-plus')
      expect(bottomPlus).toHaveAccessibleName(enUs['agent.workbench.open_new_tab'])
      await user.click(bottomPlus)
      expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('terminal:term-2,new-tab:bottom')
      expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1,terminal:term-3')
      await user.click(within(screen.getByTestId('bottom-pane')).getByTestId('workbench-tool-tile-files'))
      expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('terminal:term-2,files')
      expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('files')

      await user.click(screen.getByTestId('agent-resources-plus'))
      await user.click(within(screen.getByTestId('right-pane')).getByTestId('workbench-tool-tile-files'))
      expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('terminal:term-2,files')
      expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('files')
      expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1,terminal:term-3')
      expect(screen.getByTestId('probe-right-active')).toHaveTextContent(browserKeys[1])

      await user.click(document.querySelector<HTMLElement>('[data-workbench-tab-key="files"] [data-tab-close="true"]')!)
      expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('terminal:term-2')

      // Escape during pointer drag cancels without moving Terminal 1
      const rightPane = screen.getByTestId('right-pane')
      vi.spyOn(rightPane, 'getBoundingClientRect').mockReturnValue(new DOMRect(720, 0, 480, 800))
      const bottomPane = screen.getByTestId('bottom-pane')
      vi.spyOn(bottomPane, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 540, 720, 260))

      const term1Row = document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-1"]')!
      fireEvent.pointerDown(term1Row, { button: 0, clientX: 780, clientY: 20 })
      fireEvent.pointerMove(window, { clientX: 300, clientY: 650 })
      expect(screen.getByTestId('workbench-dock-preview')).toHaveAttribute('data-dock-mode', 'join-group')
      fireEvent.keyDown(window, { key: 'Escape' })
      expect(screen.queryByTestId('workbench-dock-preview')).not.toBeInTheDocument()
      expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1,terminal:term-3')
      expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('terminal:term-2')

      // Drag Terminal 2 back from Bottom into Right's existing tab group -> Bottom collapses cleanly
      const term2Row = document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-2"]')!
      fireEvent.pointerDown(term2Row, { button: 0, clientX: 120, clientY: 560 })
      fireEvent.pointerMove(window, { clientX: 900, clientY: 200 })
      expect(screen.getByTestId('workbench-dock-preview')).toHaveAttribute('data-dock-target', 'right')
      expect(screen.getByTestId('workbench-dock-preview')).toHaveAttribute('data-dock-mode', 'join-group')
      fireEvent.pointerUp(window, { clientX: 900, clientY: 200 })

      expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'false')
      expect(screen.getByTestId('probe-right-keys')).toHaveTextContent(
        `terminal:term-1,terminal:term-3,${browserKeys.join(',')},terminal:term-2`
      )
      expect(screen.getByTestId('probe-right-active')).toHaveTextContent('terminal:term-2')
    } finally {
      browserRuntime.close('session-wb')
    }
  })

  it('opens the bottom launcher independently and restores its active tab without opening Right', async () => {
    const user = userEvent.setup()
    terminalState.resources = []
    render(<TestWorkbenchHarness />)
    const bottom = () => screen.getByTestId('agent-workbench-bottom-toggle')
    const right = () => screen.getByTestId('agent-workbench-toggle')
    await user.click(bottom())
    expect(bottom()).toHaveAttribute('aria-pressed', 'true')
    expect(right()).toHaveAttribute('aria-pressed', 'false')
    await user.click(within(screen.getByTestId('bottom-pane')).getByTestId('workbench-tool-tile-files'))
    await user.click(right())
    act(() => {
      prefStore.setPref('shortcut.agent.workbench.toggle_bottom', {
        binding: ['CommandOrControl', 'Shift', 'J'],
        enabled: true
      })
    })
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', shiftKey: true, metaKey: isMac, ctrlKey: !isMac })
    expect(bottom()).toHaveAttribute('aria-pressed', 'false')
    expect(right()).toHaveAttribute('aria-pressed', 'true')
    await user.click(right())
    const toolbar = screen.getByTestId('agent-workbench-toolbar')
    expect(toolbar).toContainElement(right())
    expect(toolbar).toContainElement(bottom())
    await user.click(bottom())
    expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('files')
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')
  })

  it('AC5+AC10: moving the last Right tab to Bottom keeps the topbar Workbench toggle unpressed and clicking it opens the Right Launcher alongside Bottom', async () => {
    const user = userEvent.setup()
    terminalState.resources = []

    render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-files'))

    await user.click(screen.getByTestId('workbench-more-button'))
    await user.click(screen.getByTestId('workbench-move-tab-bottom'))

    expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('files')
    expect(screen.getByTestId('probe-right-keys')).toBeEmptyDOMElement()
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    const toggle = () => screen.getByTestId('agent-workbench-toggle')
    expect(toggle()).toHaveAttribute('aria-pressed', 'false')

    // Clicking the Workbench toggle opens the Right Launcher while preserving Bottom
    await user.click(toggle())
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'true')
    expect(screen.getByTestId('agent-workbench-launcher')).toBeVisible()
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    expect(toggle()).toHaveAttribute('aria-pressed', 'true')

    // Toggling again collapses only Right and keeps Bottom open
    await user.click(toggle())
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    expect(toggle()).toHaveAttribute('aria-pressed', 'false')
  })

  it('preserves built-in profile and session state across switches and reopening', async () => {
    function ClosePanel() {
      const actions = useRightPanelActions()
      return (
        <button type="button" onClick={actions.close}>
          Close profile
        </button>
      )
    }
    const user = userEvent.setup()
    render(
      <TestWorkbenchHarness
        sessionList={<input aria-label="Session search" />}
        extraChildren={
          <>
            <ExplicitPluginTrigger panelId="resources" />
            <ExplicitPluginTrigger panelId="profile" />
            <ClosePanel />
          </>
        }
      />
    )
    const sessions = screen.getByTestId('open-explicit-resources')
    await user.click(sessions)
    await user.type(screen.getByRole('textbox', { name: 'Session search' }), 'alpha')
    const open = screen.getByTestId('open-explicit-profile')
    await user.click(open)
    await user.type(screen.getByRole('textbox', { name: 'Profile selection' }), 'Outputs')
    await user.click(screen.getByRole('button', { name: 'Close profile' }))
    expect(screen.queryByRole('textbox', { name: 'Profile selection' })).toBeNull()
    await user.click(open)
    expect(screen.getByRole('textbox', { name: 'Profile selection' })).toHaveValue('Outputs')
    await user.click(sessions)
    expect(screen.getByRole('textbox', { name: 'Session search' })).toHaveValue('alpha')
  })

  it.each(['keep', 'close'] as const)(
    'gives the workbench sole ownership of %s panels behind the agent profile',
    async (selected) => {
      const user = userEvent.setup()
      registerCustomPlugin(
        defineUiPlugin({
          id: 'plugin.profile-test',
          setup(ctx) {
            for (const whenHidden of ['keep', 'close'] as const) {
              ctx.slots.register(agentRightPanelSlot, {
                id: 'draft-' + whenHidden,
                icon: Puzzle,
                whenHidden,
                resolve: (scope) => ({ instanceKey: scope.sessionId, title: whenHidden, readiness: 'ready' }),
                component: () => <input aria-label={'Draft ' + whenHidden} />
              })
            }
          }
        })
      )
      render(<TestWorkbenchHarness extraChildren={<ExplicitPluginTrigger panelId="profile" />} />)
      await user.click(screen.getByTestId('agent-workbench-toggle'))
      await user.click(screen.getByTestId('workbench-tool-tile-draft-keep'))
      const draft = screen.getByLabelText('Draft keep')
      await user.type(draft, 'saved')
      if (selected === 'close') {
        await openLauncherViaPlus(user)
        await user.click(screen.getByTestId('workbench-tool-tile-draft-close'))
        expect(screen.getByLabelText('Draft close')).toBeVisible()
      }
      await user.click(screen.getByTestId('open-explicit-profile'))
      expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('profile')
      expect(screen.queryByLabelText('Draft close')).toBeNull()
      expect(screen.getAllByLabelText('Draft keep')).toHaveLength(1)
      expect(draft).toHaveValue('saved')
      expect(draft).not.toBeVisible()
    }
  )

  it.each(['bottom', 'right'] as const)('retains plugin state while the %s dock is collapsed', async (group) => {
    const user = userEvent.setup()
    registerCustomPlugin(
      defineUiPlugin({
        id: 'plugin.draft',
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'draft',
            icon: Puzzle,
            whenHidden: 'keep',
            resolve: (scope) => ({ instanceKey: scope.sessionId, title: 'Draft', readiness: 'ready' }),
            component: () => <input aria-label="Draft" />
          })
        }
      })
    )
    render(<TestWorkbenchHarness />)
    const toggle = () =>
      screen.getByTestId(group === 'bottom' ? 'agent-workbench-bottom-toggle' : 'agent-workbench-toggle')
    await user.click(toggle())
    await user.click(screen.getByTestId('workbench-tool-tile-draft'))
    const draft = screen.getByRole('textbox', { name: 'Draft' })
    await user.type(draft, 'local edits')
    await user.click(toggle())
    expect(toggle()).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('textbox', { name: 'Draft' })).toBeNull()
    await user.click(toggle())
    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue('local edits')
    await user.click(toggle())
    act(() => uiPluginRegistry.disablePlugin('plugin.draft'))
    expect(draft).not.toBeInTheDocument()
  })

  it('retains a page label on an inactive tab and clears it immediately when the plugin tab store resets', async () => {
    const user = userEvent.setup()
    const tabState = new Map<string, SurfacePageTab | null>()
    const listeners = new Set<() => void>()
    const setTabFor = (id: string, tab: SurfacePageTab | null) => {
      tabState.set(id, tab)
      for (const notify of listeners) notify()
    }
    registerCustomPlugin(
      defineUiPlugin({
        id: 'plugin.review',
        setup(ctx) {
          for (const id of ['review', 'activity']) {
            ctx.slots.register(agentRightPanelSlot, {
              id,
              icon: Puzzle,
              whenHidden: 'close',
              resolve: (scope) => ({
                instanceKey: scope.sessionId,
                title: id,
                readiness: 'ready',
                tab: {
                  subscribe: (listener) => {
                    listeners.add(listener)
                    return () => listeners.delete(listener)
                  },
                  getSnapshot: () => tabState.get(id) ?? null
                }
              }),
              component: function Panel() {
                return (
                  <button type="button" onClick={() => setTabFor(id, { label: '#42 · Queued' })}>
                    Select {id}
                  </button>
                )
              }
            })
          }
        }
      })
    )
    render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    const openReview = () => user.click(screen.getByTestId('workbench-tool-tile-review'))
    await openReview()
    await user.click(screen.getByRole('button', { name: 'Select review' }))
    expect(screen.getByRole('tab', { name: '#42 · Queued' })).toHaveAttribute('aria-selected', 'true')
    await openLauncherViaPlus(user)
    await user.click(screen.getByTestId('workbench-tool-tile-activity'))
    expect(screen.getByRole('tab', { name: 'activity' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: '#42 · Queued' })).toHaveAttribute('aria-selected', 'false')
    expect(screen.queryByRole('button', { name: 'Select review' })).toBeNull()
    act(() => setTabFor('review', null))
    expect(screen.getByRole('tab', { name: 'review' })).toHaveAttribute('aria-selected', 'false')
  })

  it.each(['keep', 'close'] as const)(
    'honors plugin whenHidden=%s across tab switches and releases disabled panels',
    async (whenHidden) => {
      const user = userEvent.setup()
      const panel: AgentRightPanelSlotContribution = {
        id: 'inspector',
        icon: Puzzle,
        whenHidden,
        resolve: (scope) => ({ instanceKey: scope.sessionId, title: 'Inspector', readiness: 'ready' }),
        component: () => <input aria-label="Draft" />
      }
      registerCustomPlugin(
        defineUiPlugin({
          id: 'plugin.inspector',
          setup(ctx) {
            ctx.slots.register(agentRightPanelSlot, panel)
          }
        })
      )
      render(<TestWorkbenchHarness />)
      await user.click(screen.getByTestId('agent-workbench-toggle'))
      await user.click(screen.getByTestId('workbench-tool-tile-inspector'))
      const draft = screen.getByRole('textbox', { name: 'Draft' })
      await user.type(draft, 'local edits')
      await openLauncherViaPlus(user)
      if (whenHidden === 'keep') {
        expect(draft).toBeInTheDocument()
        expect(draft).not.toBeVisible()
      } else {
        expect(draft).not.toBeInTheDocument()
      }
      act(() => registerCustomPlugin(defineUiPlugin({ id: 'plugin.unrelated', setup() {} })))
      await user.click(screen.getByRole('tab', { name: 'Inspector' }))
      expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveValue(whenHidden === 'keep' ? 'local edits' : '')
      act(() => {
        uiPluginRegistry.disablePlugin('plugin.inspector')
        uiPluginRegistry.enablePlugin('plugin.inspector')
      })
      const fresh = screen.getByRole('textbox', { name: 'Draft' })
      expect(fresh).toHaveValue('')
      await openLauncherViaPlus(user)
      act(() => uiPluginRegistry.disablePlugin('plugin.inspector'))
      expect(fresh).not.toBeInTheDocument()
    }
  )

  it('retains the same sandboxed frame while its workbench tab is hidden', async ({ onTestFinished }) => {
    const user = userEvent.setup()
    const id = 'fixture.web'
    const request = vi.spyOn(ipcApi, 'request').mockResolvedValueOnce({
      id,
      engines: { cherry: 1 },
      execution: 'sandboxed-ui',
      contributes: {
        panels: [
          { id: 'preview', title: 'Preview', view: { mode: 'webview', entry: '<p>Preview</p>', whenHidden: 'keep' } }
        ]
      }
    })
    onTestFinished(async () => {
      request.mockRestore()
      await uiPluginRegistry.sync({ id, installState: 'installed-disabled' })
    })
    await uiPluginRegistry.sync({ id, installState: 'installed-enabled' })
    render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-plugin.fixture.web.preview'))
    const frame = screen.getByTitle('plugin.fixture.web.preview')
    await openLauncherViaPlus(user)
    expect(frame).not.toBeVisible()
    await user.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(screen.getByTitle('plugin.fixture.web.preview')).toBe(frame)
    expect(frame).toBeVisible()
  })

  it('AC7: opted-in plugin appears with one-visit New badge when installed dynamically; unlisted plugin stays explicit-only; disabling active plugin closes cleanly', async () => {
    const user = userEvent.setup()

    registerCustomPlugin(
      defineUiPlugin({
        id: 'plugin.initial-inventory',
        i18n: {
          resources: {
            'en-us': { 'plugin.localized_tool': 'Initial Inspector' }
          }
        },
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'initial-opted-panel',
            titleKey: 'plugin.localized_tool',
            icon: Puzzle,
            order: 50,
            resolve: (scope) => ({
              instanceKey: `initial:${scope.sessionId}`,
              readiness: 'ready'
            }),
            component: () => <div data-testid="initial-plugin-body">Initial Body</div>
          })
        }
      })
    )
    registerCustomPlugin(
      defineUiPlugin({
        id: 'plugin.unlisted',
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'unlisted-panel',
            resolve: (scope) => ({
              instanceKey: `unlisted:${scope.sessionId}`,
              title: 'Unlisted Tool',
              readiness: 'ready'
            }),
            component: () => <div data-testid="unlisted-plugin-body">Unlisted Body</div>
          })
        }
      })
    )

    render(<TestWorkbenchHarness extraChildren={<ExplicitPluginTrigger panelId="unlisted-panel" />} />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))

    // Unlisted contribution never appears in grid, can still open explicitly; initial opted-in plugin appears with localized key & NO "New" badge
    expect(screen.queryByTestId('workbench-tool-tile-unlisted-panel')).not.toBeInTheDocument()
    expect(screen.getByTestId('workbench-tool-tile-initial-opted-panel')).toHaveTextContent('Initial Inspector')
    expect(screen.queryByTestId('workbench-tool-new-initial-opted-panel')).not.toBeInTheDocument()
    await user.click(screen.getByTestId('open-explicit-unlisted-panel'))
    expect(screen.getByTestId('unlisted-plugin-body')).toBeVisible()

    // Install opted-in plugin dynamically -> appears in grid with one-visit "New" badge
    await openLauncherViaPlus(user, 'right')
    act(() => {
      registerCustomPlugin(
        defineUiPlugin({
          id: 'plugin.opted-in',
          setup(ctx) {
            ctx.slots.register(agentRightPanelSlot, {
              id: 'opted-panel',
              icon: Puzzle,
              order: 25,
              resolve: (scope) => ({
                instanceKey: `opted:${scope.sessionId}`,
                title: 'Custom Metrics',
                readiness: 'ready'
              }),
              component: () => <div data-testid="opted-plugin-body">Opted Body</div>
            })
          }
        })
      )
    })

    expect(screen.getByTestId('workbench-tool-tile-opted-panel')).toHaveTextContent('Custom Metrics')
    expect(screen.getByTestId('workbench-tool-new-opted-panel')).toHaveTextContent(enUs['agent.workbench.new_badge'])

    // Activating clears "New" badge
    await user.click(screen.getByTestId('workbench-tool-tile-opted-panel'))
    expect(screen.getByTestId('opted-plugin-body')).toBeVisible()
    await openLauncherViaPlus(user, 'right')
    expect(screen.queryByTestId('workbench-tool-new-opted-panel')).not.toBeInTheDocument()

    // Reopen opted-in plugin, then disable it -> closes without auto-opening another tool
    await user.click(screen.getByTestId('workbench-tool-tile-opted-panel'))
    expect(screen.getByTestId('opted-plugin-body')).toBeVisible()
    act(() => {
      uiPluginRegistry.disablePlugin('plugin.opted-in')
    })

    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')
    expect(screen.queryByTestId('workbench-pin-opted-panel')).not.toBeInTheDocument()

    // Next manual open shows launcher rather than another tool
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    expect(screen.getByTestId('agent-workbench-launcher')).toBeVisible()
  })

  it('AC9: narrowing toolbar overflows leftmost pins in saved pin order, widening restores them, removing last pin hides divider', async () => {
    const user = userEvent.setup()
    prefStore.setPref('agent.workbench.config', {
      ...DEFAULT_CONFIG,
      pinnedIds: ['files', 'browser', 'terminal', 'trace']
    })

    render(<TestWorkbenchHarness />)

    expect(screen.getByTestId('agent-workbench-toolbar-divider')).toBeInTheDocument()
    const observerEntry = resizeObservers.find((entry) => entry.target.matches('[data-conversation-shell-topbar]'))
    expect(observerEntry).toBeDefined()

    // At this width only the last pin fits beside the three fixed controls.
    vi.spyOn(observerEntry!.target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 445, 40))
    act(() => {
      observerEntry!.callback([], {} as ResizeObserver)
    })

    const overflowTrigger = screen.getByTestId('workbench-pin-overflow')
    await user.click(overflowTrigger)
    const menu = screen.getByTestId('workbench-pin-overflow-menu')
    const overflowItems = within(menu).getAllByRole('menuitem')
    expect(overflowItems.map((el) => el.getAttribute('data-testid'))).toEqual([
      'workbench-pin-overflow-item-files',
      'workbench-pin-overflow-item-browser',
      'workbench-pin-overflow-item-terminal'
    ])
    await user.keyboard('{Escape}')

    // Widen back -> all 4 pins restored inline & overflow trigger gone
    vi.spyOn(observerEntry!.target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1000, 40))
    act(() => {
      observerEntry!.callback([], {} as ResizeObserver)
    })
    expect(screen.queryByTestId('workbench-pin-overflow')).not.toBeInTheDocument()
    expect(screen.getByTestId('workbench-pin-files')).toBeInTheDocument()
    expect(screen.getByTestId('workbench-pin-trace')).toBeInTheDocument()

    // Right-clicking a toolbar pin opens its context menu despite Tooltip wrapper and unpins it
    fireEvent.contextMenu(screen.getByTestId('workbench-pin-files'))
    await user.click(await screen.findByRole('menuitem', { name: enUs['agent.workbench.unpin_from_toolbar'] }))
    expect(screen.queryByTestId('workbench-pin-files')).not.toBeInTheDocument()

    // Removing all remaining pins removes divider
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-more-button'))
    await user.click(screen.getByTestId('workbench-customize-action'))
    for (const id of ['browser', 'terminal', 'trace']) {
      await user.click(screen.getByTestId(`workbench-customize-pin-${id}`))
    }
    expect(screen.queryByTestId('agent-workbench-toolbar-divider')).not.toBeInTheDocument()
  })

  it('AC10 & AC11: restricted tools restore dock instead of maximizing, and infeasible dock targets disable with reason & suppress prompts', async () => {
    const user = userEvent.setup()
    rightPaneResizeState.mainRegionSize = { width: 1200, height: 400 }

    render(<TestWorkbenchHarness />)

    // Open Files and maximize it
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-files'))
    await user.click(screen.getByRole('button', { name: enUs['common.maximize'] }))
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('true')

    // Toolbar hides while maximized, and switching to Launcher (canMaximize: false) restores dock first
    expect(screen.queryByTestId('agent-workbench-toolbar')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: enUs['common.close_sidebar'] })).toBeVisible()
    expect(screen.getByRole('button', { name: enUs['settings.shortcuts.workbench_toggle_bottom'] })).toBeVisible()
    await openLauncherViaPlus(user, 'right')
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('false')
    expect(screen.getByTestId('agent-workbench-toolbar')).toBeVisible()
    expect(screen.queryByRole('button', { name: enUs['common.maximize'] })).not.toBeInTheDocument()

    // Short height makes Move tab to bottom infeasible -> manual Terminal open suppresses dock hint & Move menu item disabled with reason
    await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
    expect(screen.queryByTestId('workbench-terminal-dock-hint')).not.toBeInTheDocument()

    await user.click(screen.getByTestId('workbench-more-button'))
    const moveBottomItem = screen.getByTestId('workbench-move-tab-bottom')
    expect(moveBottomItem).toHaveAttribute('aria-disabled', 'true')
    expect(moveBottomItem).toHaveTextContent(enUs['agent.workbench.dock_unavailable_short'])
    // Group header exposes only the single Workbench More button (no duplicate header ellipsis button) and merges resource items
    const header = screen.getByTestId('agent-resource-header')
    const moreButtons = Array.from(header.querySelectorAll('button')).filter((btn) =>
      /more|actions|options/i.test(btn.getAttribute('aria-label') ?? '')
    )
    expect(moreButtons).toHaveLength(1)
    expect(screen.getByTestId('terminal-header-menu-items')).toBeInTheDocument()
    await user.keyboard('{Escape}')
  })

  it('AC3: preserves saved Right and Bottom restorable tabs across async cold-boot session/workspace/developerMode hydration', async () => {
    MockCacheUtils.setInitialState({
      shared: [
        [
          agentWorkbenchTabGroupsKey('session-cold'),
          {
            rightKeys: ['files'],
            bottomKeys: ['trace'],
            rightActiveKey: 'files',
            bottomActiveKey: 'trace',
            rightOpen: true,
            bottomOpen: true
          }
        ]
      ]
    })
    prefStore.setPref('app.developer_mode.enabled', false)

    const { rerender } = render(<TestWorkbenchHarness sessionId={null} workspacePath={null} />)

    rerender(<TestWorkbenchHarness sessionId="session-cold" workspacePath={null} />)
    rerender(<TestWorkbenchHarness sessionId="session-cold" workspacePath="/tmp/workbench-ws" />)
    await act(async () => {
      prefStore.setPref('app.developer_mode.enabled', true)
    })

    await waitFor(() => {
      expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'true')
      expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    })
    expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('files')
    expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('trace')
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('files')
    expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('trace')

    const persisted = cacheService.getShared(agentWorkbenchTabGroupsKey('session-cold'))
    expect(persisted).toMatchObject({
      rightKeys: ['files'],
      bottomKeys: ['trace'],
      rightOpen: true,
      bottomOpen: true
    })
  })

  it('AC3/ownership: hydrates late SharedCache arrival and wires Agent sizing/bottom-height persistence outside shared hosts', async () => {
    prefStore.setPref('agent.workbench.hints', { ...DEFAULT_HINTS, tipsDisabled: true })
    render(<TestWorkbenchHarness sessionId="session-late" />)

    // Before Cache_GetAllShared resolves, pane starts closed with default workbench policy active.
    const rightPane = screen.getByTestId('right-pane')
    expect(rightPane).toHaveAttribute('data-open', 'false')
    expect(rightPane).toHaveAttribute('data-has-sizing-policy', 'true')
    expect(rightPane).toHaveAttribute('data-policy-default-width', '480')

    // Async SharedCache sync arrives for session-late after initial render -> hydrates without clobbering.
    await act(async () => {
      cacheService.setShared(agentWorkbenchTabGroupsKey('session-late'), {
        rightKeys: ['changes'],
        bottomKeys: ['trace'],
        rightActiveKey: 'changes',
        bottomActiveKey: 'trace',
        rightOpen: true,
        bottomOpen: true
      })
    })

    await waitFor(() => {
      expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'true')
      expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    })
    expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('changes')
    expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('trace')

    // Independent right custom-width flag & bottom height persist in Agent layer and reset independently.
    await act(async () => {
      fireEvent.click(screen.getByTestId('probe-right-commit-width'))
      fireEvent.click(screen.getByTestId('probe-bottom-commit-height'))
    })
    expect(cacheService.getPersist('ui.agent.workbench.right_width_custom')).toBe(true)
    expect(cacheService.getPersist('ui.agent.workbench.bottom_height')).toBe(296)
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-height', '296')

    await act(async () => {
      fireEvent.click(screen.getByTestId('probe-right-reset-width'))
    })
    expect(cacheService.getPersist('ui.agent.workbench.right_width_custom')).toBe(false)
    expect(cacheService.getPersist('ui.agent.workbench.bottom_height')).toBe(296)

    await act(async () => {
      fireEvent.click(screen.getByTestId('probe-bottom-reset-height'))
    })
    expect(cacheService.getPersist('ui.agent.workbench.bottom_height')).toBeNull()
  })

  it('shortcuts & typography: Cmd/Ctrl+J spawns terminals in active group, Cmd/Ctrl+T is unbound, Launcher F/C/B/T/R are stable by ID with guards, and font weights follow 400/500 hierarchy', async () => {
    const user = userEvent.setup()
    const modInit = isMac ? { metaKey: true } : { ctrlKey: true }
    const terminalShortcutDisplay = formatShortcutDisplay(['CommandOrControl', 'J'], isMac)

    terminalState.resources = []
    prefStore.setPref('agent.workbench.hints', { ...DEFAULT_HINTS, tipsDisabled: true })
    prefStore.setPref('agent.workbench.config', {
      ...DEFAULT_CONFIG,
      // Reordered tools verify F/C/B/T/R follow tool IDs rather than tile grid positions.
      order: ['trace', 'browser', 'terminal', 'changes', 'files']
    })

    registerCustomPlugin(
      defineUiPlugin({
        id: 'plugin.shortcut-check',
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'custom-slot',
            icon: Puzzle,
            order: 50,
            resolve: (scope) => ({
              instanceKey: `custom:${scope.sessionId}`,
              title: 'Plugin Slot',
              readiness: 'ready'
            }),
            component: () => <div data-testid="plugin-slot-body">Plugin body</div>
          })
        }
      })
    )

    const composerRef: { current: HTMLTextAreaElement | null } = { current: null }
    const view = render(
      <TestWorkbenchHarness
        extraChildren={
          <textarea
            aria-label="Test composer"
            data-testid="test-composer-input"
            ref={(el) => {
              composerRef.current = el
            }}
          />
        }
      />
    )

    // 1. Cmd/Ctrl+T does NOT hijack topic.rename by default (workbench stays closed)
    fireEvent.keyDown(window, { key: 't', code: 'KeyT', ...modInit })
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')

    // 2. Click Workbench to open 0-tab Launcher, verify typography (400) & lightweight hints, and focus launcher for local single keys
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    const launcher = screen.getByTestId('agent-workbench-launcher')
    expect(launcher).toBeVisible()

    const primaryKey = isMac ? 'Meta' : 'Control'
    const primaryMod = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true }

    for (const [id, key] of [
      ['files', 'F'],
      ['changes', 'C'],
      ['browser', 'B'],
      ['terminal', 'T'],
      ['trace', 'R']
    ] as const) {
      const tile = screen.getByTestId(`workbench-tool-tile-${id}`)
      expect(tile).toHaveAttribute('aria-keyshortcuts', key)
      expect(tile.querySelectorAll('kbd')).toHaveLength(0)
      const labelSpan = tile.querySelector('span.truncate.text-xs')
      expect(labelSpan).toHaveClass('font-normal')
      expect(labelSpan).not.toHaveClass('font-medium')
      expect(screen.queryByTestId(`workbench-tool-shortcut-${id}`)).not.toBeInTheDocument()
    }
    expect(screen.getByTestId('workbench-tool-tile-custom-slot')).not.toHaveAttribute('aria-keyshortcuts')
    expect(screen.queryByTestId('workbench-tool-shortcut-custom-slot')).not.toBeInTheDocument()

    // Holding Command/Ctrl reveals lightweight single-key badges; releasing or blurring hides them
    fireEvent.keyDown(window, { key: primaryKey, ...primaryMod })
    for (const [id, key] of [
      ['files', 'F'],
      ['changes', 'C'],
      ['browser', 'B'],
      ['terminal', 'T'],
      ['trace', 'R']
    ] as const) {
      const tile = screen.getByTestId(`workbench-tool-tile-${id}`)
      expect(tile.querySelectorAll('kbd')).toHaveLength(1)
      const kbdEl = screen.getByTestId(`workbench-tool-shortcut-${id}`)
      expect(kbdEl.tagName).toBe('KBD')
      expect(kbdEl).toHaveAttribute('data-slot', 'kbd')
      expect(kbdEl).toHaveClass('font-normal')
      expect(kbdEl.textContent).toBe(key)
    }
    expect(screen.getByTestId('workbench-tool-shortcut-terminal').textContent).not.toContain('·')
    expect(screen.getByTestId('workbench-tool-shortcut-terminal').textContent).not.toContain(terminalShortcutDisplay)
    expect(screen.queryByTestId('workbench-tool-shortcut-custom-slot')).not.toBeInTheDocument()

    fireEvent.keyUp(window, { key: primaryKey, metaKey: false, ctrlKey: false })
    expect(screen.queryByTestId('workbench-tool-shortcut-files')).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: primaryKey, ...primaryMod })
    expect(screen.getByTestId('workbench-tool-shortcut-files')).toHaveTextContent('F')
    fireEvent.blur(window)
    expect(screen.queryByTestId('workbench-tool-shortcut-files')).not.toBeInTheDocument()

    // Pressing an ordinary key chord clears badges immediately while the modifier is still held
    fireEvent.keyDown(window, { key: primaryKey, ...primaryMod })
    expect(screen.getByTestId('workbench-tool-shortcut-files')).toHaveTextContent('F')
    fireEvent.keyDown(window, { key: 'c', code: 'KeyC', ...primaryMod })
    expect(screen.queryByTestId('workbench-tool-shortcut-files')).not.toBeInTheDocument()
    fireEvent.keyUp(window, { key: primaryKey, metaKey: false, ctrlKey: false })

    // Capture-phase stopPropagation from sibling window listeners (e.g., dictation shortcuts) must not strand badges
    const stopPropagationListener = (event: KeyboardEvent) => event.stopPropagation()
    window.addEventListener('keydown', stopPropagationListener, true)
    window.addEventListener('keyup', stopPropagationListener, true)
    try {
      const target = composerRef.current ?? launcher
      fireEvent.keyDown(window, { key: primaryKey, ...primaryMod })
      expect(screen.getByTestId('workbench-tool-shortcut-files')).toHaveTextContent('F')
      fireEvent.keyDown(target, { key: 'Alt', code: 'AltLeft', altKey: true, ...primaryMod })
      expect(screen.queryByTestId('workbench-tool-shortcut-files')).not.toBeInTheDocument()
      fireEvent.keyUp(target, { key: 'Alt', code: 'AltLeft', altKey: false, ...primaryMod })
      fireEvent.keyUp(target, { key: primaryKey, metaKey: false, ctrlKey: false })
      expect(screen.queryByTestId('workbench-tool-shortcut-files')).not.toBeInTheDocument()

      fireEvent.keyDown(window, { key: primaryKey, ...primaryMod })
      expect(screen.getByTestId('workbench-tool-shortcut-files')).toHaveTextContent('F')
      fireEvent.keyUp(target, { key: primaryKey, metaKey: false, ctrlKey: false })
      expect(screen.queryByTestId('workbench-tool-shortcut-files')).not.toBeInTheDocument()
    } finally {
      window.removeEventListener('keydown', stopPropagationListener, true)
      window.removeEventListener('keyup', stopPropagationListener, true)
    }

    // Tool hover/focus Tooltips expose live global chords while Launcher <Kbd> stays purely local single keys
    // and screen-reader local single key lives in .sr-only without duplicating visible <Kbd>
    const terminalTile = screen.getByTestId('workbench-tool-tile-terminal')
    await user.hover(terminalTile)
    await waitFor(() => {
      const tooltips = screen.queryAllByRole('tooltip')
      const tips = tooltips.map((el) => el.textContent ?? '')
      expect(
        tips.some(
          (t) => t.includes(enUs['terminal.new_terminal']) && t.includes(terminalShortcutDisplay) && t.includes('(T)')
        )
      ).toBe(true)
      const matching = tooltips.find((el) => el.textContent?.includes(enUs['terminal.new_terminal']))
      const srText = Array.from(matching?.querySelectorAll('.sr-only') ?? [])
        .map((el) => el.textContent ?? '')
        .join(' ')
      expect(srText).toContain('(T)')
      // Only global chord (inside TooltipLabelWithShortcut) renders visible <kbd>; local T is never duplicated as visible <kbd>
      expect(matching?.querySelectorAll('kbd')).toHaveLength(1)
      expect(matching?.querySelector('kbd')?.textContent).toBe(terminalShortcutDisplay)
    })
    await user.unhover(terminalTile)
    fireEvent.pointerMove(document.body, { clientX: 500, clientY: 500 })

    const origTerminalMatches = terminalTile.matches.bind(terminalTile)
    const terminalMatchesSpy = vi
      .spyOn(terminalTile, 'matches')
      .mockImplementation((selector) => (selector === ':focus-visible' ? true : origTerminalMatches(selector)))
    try {
      fireEvent.focus(terminalTile)
      await waitFor(() => {
        const tips = screen.queryAllByRole('tooltip').map((el) => el.textContent ?? '')
        expect(tips.some((t) => t.includes(enUs['terminal.new_terminal']) && t.includes(terminalShortcutDisplay))).toBe(
          true
        )
      })
      fireEvent.blur(terminalTile)
    } finally {
      terminalMatchesSpy.mockRestore()
    }

    const filesTile = screen.getByTestId('workbench-tool-tile-files')
    await user.hover(filesTile)
    await waitFor(() => {
      const tooltips = screen.queryAllByRole('tooltip')
      const matching = tooltips.find((el) => el.textContent?.includes(enUs['agent.right_pane.tabs.files']))
      expect(matching).toBeDefined()
      expect(matching?.querySelectorAll('kbd')).toHaveLength(0)
      expect(matching?.querySelector('.sr-only')?.textContent).toContain('(F)')
    })
    await user.unhover(filesTile)
    fireEvent.pointerMove(document.body, { clientX: 500, clientY: 500 })

    // Rebinding & disabling open_files updates Files Tooltip immediately without altering its F <Kbd>
    const customFilesDisplay = formatShortcutDisplay(['CommandOrControl', 'Shift', 'O'], isMac)
    act(() => {
      prefStore.setPref('shortcut.agent.workbench.open_files', {
        binding: ['CommandOrControl', 'Shift', 'O'],
        enabled: true
      })
    })
    await user.hover(filesTile)
    await waitFor(() => {
      const tips = screen.queryAllByRole('tooltip').map((el) => el.textContent ?? '')
      expect(tips.some((t) => t.includes(enUs['agent.right_pane.tabs.files']) && t.includes(customFilesDisplay))).toBe(
        true
      )
    })
    fireEvent.keyDown(window, { key: primaryKey, ...primaryMod })
    expect(screen.getByTestId('workbench-tool-shortcut-files')).toHaveTextContent('F')
    fireEvent.keyUp(window, { key: primaryKey, metaKey: false, ctrlKey: false })
    await user.unhover(filesTile)
    fireEvent.pointerMove(document.body, { clientX: 500, clientY: 500 })

    act(() => {
      prefStore.setPref('shortcut.agent.workbench.open_files', {
        binding: ['CommandOrControl', 'Shift', 'O'],
        enabled: false
      })
    })
    await user.hover(filesTile)
    await waitFor(() => {
      const tips = screen.queryAllByRole('tooltip').map((el) => el.textContent ?? '')
      expect(tips.some((t) => t.includes(enUs['agent.right_pane.tabs.files']) && t.includes('(F)'))).toBe(true)
      expect(tips.every((t) => !t.includes(customFilesDisplay))).toBe(true)
    })
    await user.unhover(filesTile)
    fireEvent.pointerMove(document.body, { clientX: 500, clientY: 500 })
    act(() => {
      prefStore.setPref('shortcut.agent.workbench.open_files', { binding: [], enabled: false })
    })

    // Rebinding & disabling open_terminal also updates Launcher Terminal Tooltip live while keeping T <Kbd>
    const reboundTerminalTooltipDisplay = formatShortcutDisplay(['CommandOrControl', 'Shift', 'J'], isMac)
    act(() => {
      prefStore.setPref('shortcut.agent.workbench.open_terminal', {
        binding: ['CommandOrControl', 'Shift', 'J'],
        enabled: true
      })
    })
    await user.hover(terminalTile)
    await waitFor(() => {
      const tips = screen.queryAllByRole('tooltip').map((el) => el.textContent ?? '')
      expect(
        tips.some((t) => t.includes(enUs['terminal.new_terminal']) && t.includes(reboundTerminalTooltipDisplay))
      ).toBe(true)
    })
    fireEvent.keyDown(window, { key: primaryKey, ...primaryMod })
    expect(screen.getByTestId('workbench-tool-shortcut-terminal')).toHaveTextContent('T')
    fireEvent.keyUp(window, { key: primaryKey, metaKey: false, ctrlKey: false })
    await user.unhover(terminalTile)
    fireEvent.pointerMove(document.body, { clientX: 500, clientY: 500 })

    act(() => {
      prefStore.setPref('shortcut.agent.workbench.open_terminal', {
        binding: ['CommandOrControl', 'Shift', 'J'],
        enabled: false
      })
    })
    await user.hover(terminalTile)
    await waitFor(() => {
      const tips = screen.queryAllByRole('tooltip').map((el) => el.textContent ?? '')
      expect(tips.some((t) => t.includes(enUs['terminal.new_terminal']) && t.includes('(T)'))).toBe(true)
      expect(tips.every((t) => !t.includes(reboundTerminalTooltipDisplay))).toBe(true)
    })
    await user.unhover(terminalTile)
    fireEvent.pointerMove(document.body, { clientX: 500, clientY: 500 })
    act(() => {
      prefStore.setPref('shortcut.agent.workbench.open_terminal', {
        binding: ['CommandOrControl', 'J'],
        enabled: true
      })
    })

    // Focus Launcher then single-key R opens Call Chain despite reordered grid (trace was first in config.order!)
    launcher.focus()
    fireEvent.keyDown(launcher, { key: 'r', code: 'KeyR' })
    await waitFor(() => {
      expect(screen.getByTestId('trace-pane')).toBeVisible()
    })
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('trace')

    // + button tooltip has NO Cmd/Ctrl+T shortcut by default
    const plusBtn = screen.getByTestId('agent-resources-plus')
    await user.hover(plusBtn)
    await waitFor(() => {
      const tipText = screen
        .queryAllByRole('tooltip')
        .map((el) => el.textContent ?? '')
        .join(' ')
      expect(tipText).toContain(enUs['agent.workbench.open_new_tab'])
      expect(tipText).not.toMatch(/⌘T|Ctrl\+T/i)
    })
    await user.unhover(plusBtn)

    // 3. Single-key R check finished; verify tab weight classes (400 regular, 500 active)
    const traceTrigger = document.querySelector<HTMLElement>('[data-workbench-tab-key="trace"] [role="tab"]')!
    expect(traceTrigger).toHaveClass('font-normal')
    expect(traceTrigger).toHaveClass('data-[state=active]:font-medium')

    // 4. Terminal context menu "New terminal" reflects live binding/rebind/disable & Launcher tooltip follows; Cmd/Ctrl+J spawns terminals
    prefStore.setPref('menu.presentation_mode', 'cherry')
    plusBtn.focus()
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', ...modInit })
    await waitFor(() => {
      expect(screen.getByTestId('probe-right-keys').textContent).toContain('terminal:term-1')
    })

    const termTabForMenu = document.querySelector<HTMLElement>(
      '[data-workbench-tab-key="terminal:term-1"] [role="tab"]'
    )!
    fireEvent.contextMenu(termTabForMenu)
    await waitFor(() => {
      const menuItem = screen.getByRole('menuitem', { name: new RegExp(enUs['terminal.new_terminal']) })
      expect(menuItem).toHaveTextContent(terminalShortcutDisplay)
    })
    await user.keyboard('{Escape}')

    const reboundTerminalDisplay = formatShortcutDisplay(['CommandOrControl', 'Shift', 'J'], isMac)
    act(() => {
      prefStore.setPref('shortcut.agent.workbench.open_terminal', {
        binding: ['CommandOrControl', 'Shift', 'J'],
        enabled: true
      })
    })
    fireEvent.contextMenu(termTabForMenu)
    await waitFor(() => {
      const menuItem = screen.getByRole('menuitem', { name: new RegExp(enUs['terminal.new_terminal']) })
      expect(menuItem).toHaveTextContent(reboundTerminalDisplay)
    })
    await user.keyboard('{Escape}')

    act(() => {
      prefStore.setPref('shortcut.agent.workbench.open_terminal', {
        binding: ['CommandOrControl', 'Shift', 'J'],
        enabled: false
      })
    })
    fireEvent.contextMenu(termTabForMenu)
    await waitFor(() => {
      const menuItem = screen.getByRole('menuitem', { name: new RegExp(enUs['terminal.new_terminal']) })
      expect(menuItem.textContent).toBe(enUs['terminal.new_terminal'])
    })
    await user.keyboard('{Escape}')

    act(() => {
      prefStore.setPref('shortcut.agent.workbench.open_terminal', {
        binding: ['CommandOrControl', 'J'],
        enabled: true
      })
    })

    plusBtn.focus()
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', ...modInit })
    await waitFor(() => {
      expect(screen.getByTestId('probe-right-keys').textContent).toContain('terminal:term-2')
    })
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', ...modInit })
    await waitFor(() => {
      expect(screen.getByTestId('probe-right-keys').textContent).toContain('terminal:term-3')
    })
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('terminal:term-3')

    // 5. Clicking + focuses New tab Launcher; single-key F opens Files in-place, and Move to Bottom lets Bottom become focused group
    await openLauncherViaPlus(user, 'right')
    const focusedLauncher = screen.getByTestId('agent-workbench-launcher')
    expect(document.activeElement).toBe(focusedLauncher)
    fireEvent.keyDown(focusedLauncher, { key: 'f', code: 'KeyF' })
    expect(screen.getByTestId('probe-right-keys').textContent).not.toContain('new-tab:right')
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('files')

    // Move terminal:term-2 to bottom so both groups are open; focusing Bottom makes + -> C / Cmd+J target Bottom without disturbing Right
    await user.click(document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-2"] [role="tab"]')!)
    await user.click(screen.getByTestId('workbench-more-button'))
    await user.click(screen.getByTestId('workbench-move-tab-bottom'))
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')

    const bottomGroupEl = screen.getByTestId('agent-workbench-bottom-group')
    fireEvent.pointerDown(bottomGroupEl, { button: 0 })
    await openLauncherViaPlus(user, 'bottom')
    const bottomLauncher = within(bottomGroupEl).getByTestId('agent-workbench-launcher')
    expect(document.activeElement).toBe(bottomLauncher)
    fireEvent.keyDown(bottomLauncher, { key: 'c', code: 'KeyC' })
    expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('changes')
    expect(screen.getByTestId('probe-right-keys').textContent).toContain('terminal:term-3')

    // Cmd/Ctrl+J when Bottom is focused opens Terminal 4 in Bottom
    screen.getByTestId('agent-bottom-resources-plus').focus()
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', ...modInit })
    await waitFor(() => {
      expect(screen.getByTestId('probe-bottom-keys').textContent).toContain('terminal:term-4')
    })
    expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('terminal:term-4')

    // Cmd/Ctrl+] (topic.sidebar.toggle) toggles Right independently while Bottom stays open
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', ...modInit })
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', ...modInit })
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'true')

    // 6. Custom global bindings for new_tab (Cmd/Ctrl+Shift+T) and open_files (Cmd/Ctrl+Shift+O) update hints & open in active group
    act(() => {
      prefStore.setPref('shortcut.agent.workbench.new_tab', {
        binding: ['CommandOrControl', 'Shift', 'T'],
        enabled: true
      })
      prefStore.setPref('shortcut.agent.workbench.open_files', {
        binding: ['CommandOrControl', 'Shift', 'O'],
        enabled: true
      })
    })
    fireEvent.pointerDown(screen.getByTestId('agent-workbench-right-group'), { button: 0 })
    screen.getByTestId('agent-resources-plus').focus()
    fireEvent.keyDown(window, { key: 't', code: 'KeyT', shiftKey: true, ...modInit })
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('new-tab:right')
    const rightLauncher = within(screen.getByTestId('agent-workbench-right-group')).getByTestId(
      'agent-workbench-launcher'
    )
    expect(document.activeElement).toBe(rightLauncher)
    expect(within(rightLauncher).queryByTestId('workbench-tool-shortcut-files')).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: isMac ? 'Meta' : 'Control', ...modInit })
    expect(within(rightLauncher).getByTestId('workbench-tool-shortcut-files')).toHaveTextContent('F')
    expect(within(rightLauncher).getByTestId('workbench-tool-shortcut-files').textContent).toBe('F')
    fireEvent.keyUp(window, { key: isMac ? 'Meta' : 'Control', metaKey: false, ctrlKey: false })

    // Press T on Launcher to open Terminal 5 in-place
    fireEvent.keyDown(rightLauncher, { key: 't', code: 'KeyT' })
    await waitFor(() => {
      expect(screen.getByTestId('probe-right-keys').textContent).toContain('terminal:term-5')
    })

    // 7. Guards: composer input, terminal surface, IME composing, disabled/hidden tools, webview.focused, and inactive tab must NOT fire
    const beforeCount = terminalState.resources.length

    // Composer textarea focus
    composerRef.current!.focus()
    fireEvent.keyDown(composerRef.current!, { key: 'j', code: 'KeyJ', ...modInit })
    fireEvent.keyDown(composerRef.current!, { key: 't', code: 'KeyT', shiftKey: true, ...modInit })
    expect(terminalState.resources).toHaveLength(beforeCount)

    // Terminal surface focus
    const termSurface = within(screen.getByTestId('agent-workbench-right-group')).getByTestId('terminal-pane')
    termSurface.focus()
    fireEvent.keyDown(termSurface, { key: 'j', code: 'KeyJ', ...modInit })
    expect(terminalState.resources).toHaveLength(beforeCount)

    // IME composition
    plusBtn.focus()
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', isComposing: true, keyCode: 229, ...modInit })
    await openLauncherViaPlus(user, 'right')
    const imeLauncher = within(screen.getByTestId('agent-workbench-right-group')).getByTestId(
      'agent-workbench-launcher'
    )
    fireEvent.keyDown(imeLauncher, { key: 'f', code: 'KeyF', isComposing: true, keyCode: 229 })
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('new-tab:right')

    // Disabled tool (`app.developer_mode.enabled = false` hides/disables trace -> custom shortcut & single-key R do not fire)
    act(() => {
      prefStore.setPref('app.developer_mode.enabled', false)
      prefStore.setPref('shortcut.agent.workbench.open_trace', {
        binding: ['CommandOrControl', 'Shift', 'R'],
        enabled: true
      })
    })
    fireEvent.keyDown(imeLauncher, { key: 'r', code: 'KeyR' })
    fireEvent.keyDown(window, { key: 'r', code: 'KeyR', shiftKey: true, ...modInit })
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('new-tab:right')

    // webview.focused & inactive tab block Cmd/Ctrl+J
    view.rerender(<TestWorkbenchHarness webviewFocused />)
    plusBtn.focus()
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', ...modInit })
    expect(terminalState.resources).toHaveLength(beforeCount)

    view.rerender(<TestWorkbenchHarness routeActive={false} />)
    plusBtn.focus()
    fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', ...modInit })
    expect(terminalState.resources).toHaveLength(beforeCount)

    uiPluginRegistry.disablePlugin('plugin.shortcut-check')
  })

  it('scopes opaque dark workbench surface, hover/selected, and muted contrast tokens without bg-card/bg-background stacking', async () => {
    const user = userEvent.setup()
    terminalState.resources = [
      {
        id: 'term-dark-1',
        host: { conversationId: 'session-wb', generation: 'gen-1' },
        title: 'zsh 1',
        kind: 'pty',
        shell: 'zsh',
        createdAt: Date.now(),
        retention: { kind: 'session' },
        process: { kind: 'running' },
        revision: 1,
        controlRevision: 1,
        cleanup: 'none'
      }
    ]

    render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))

    const rightGroup = screen.getByTestId('agent-workbench-right-group')
    expect(rightGroup.className).toContain('bg-background')
    expect(rightGroup.className).toContain('dark:bg-sidebar')
    expect(rightGroup.className).toContain('dark:[--background:var(--sidebar)]')
    expect(rightGroup.className).toContain(
      'dark:[--resource-list-row-hover:color-mix(in_oklab,var(--accent)_55%,transparent)]'
    )
    expect(rightGroup.className).toContain(
      'dark:[--muted-foreground:color-mix(in_oklab,var(--sidebar-foreground)_76%,var(--sidebar))]'
    )

    const rightHeader = screen.getByTestId('agent-resource-header')
    expect(rightHeader.className).not.toContain('bg-card')

    const launcher = screen.getByTestId('agent-workbench-launcher')
    expect(launcher.className).not.toContain('bg-background')
    expect(screen.getByTestId('workbench-tool-tile-files').className).toContain('dark:hover:bg-resource-list-row-hover')
    fireEvent.keyDown(window, { key: isMac ? 'Meta' : 'Control', metaKey: isMac, ctrlKey: !isMac })
    expect(screen.getByTestId('workbench-tool-shortcut-files').className).toContain('dark:bg-muted/70')
    fireEvent.keyUp(window, { key: isMac ? 'Meta' : 'Control', metaKey: false, ctrlKey: false })

    // Move a terminal to Bottom and verify Bottom group mirrors the exact same scoped dark tokens
    await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
    await waitFor(() => expect(screen.getByTestId('probe-right-keys').textContent).toContain('terminal:term-dark-1'))
    await user.click(screen.getByTestId('workbench-more-button'))
    await user.click(screen.getByTestId('workbench-move-tab-bottom'))

    const bottomGroup = screen.getByTestId('agent-workbench-bottom-group')
    expect(bottomGroup.className).toContain('dark:bg-sidebar')
    expect(bottomGroup.className).toContain('dark:[--background:var(--sidebar)]')
    expect(bottomGroup.className).toContain(
      'dark:[--muted-foreground:color-mix(in_oklab,var(--sidebar-foreground)_76%,var(--sidebar))]'
    )
    expect(screen.getByTestId('agent-bottom-resource-header').className).not.toContain('bg-card')
  })

  it('reuses upstream plugin icon/titleKey contract: respects resolve availability, hide/order/custom pin, and optional resolved.title fallback', async () => {
    const user = userEvent.setup()

    registerCustomPlugin(
      defineUiPlugin({
        id: 'plugin.upstream-contract',
        i18n: {
          resources: {
            'en-us': {
              'contract.fallback_title': 'Namespace Title',
              'contract.explicit_title': 'Configured Explicit Label'
            }
          }
        },
        setup(ctx) {
          ctx.slots.register(agentRightPanelSlot, {
            id: 'fallback-plugin',
            titleKey: 'contract.fallback_title',
            icon: Puzzle,
            order: 5,
            resolve: (scope) => ({
              instanceKey: `fallback:${scope.sessionId}`,
              readiness: 'ready'
            }),
            component: () => <div data-testid="fallback-plugin-body">Fallback Body</div>
          })
          ctx.slots.register(agentRightPanelSlot, {
            id: 'override-plugin',
            titleKey: 'contract.explicit_title',
            icon: Puzzle,
            order: 6,
            resolve: (scope) => ({
              instanceKey: `override:${scope.sessionId}`,
              title: 'Resolved Instance Title',
              readiness: 'ready'
            }),
            component: () => <div data-testid="override-plugin-body">Override Body</div>
          })
          ctx.slots.register(agentRightPanelSlot, {
            id: 'unavailable-plugin',
            titleKey: 'contract.explicit_title',
            icon: Puzzle,
            order: 7,
            resolve: () => null,
            component: () => <div>Unavailable</div>
          })
        }
      })
    )

    prefStore.setPref('agent.workbench.config', {
      order: ['override-plugin', 'fallback-plugin', 'files', 'changes', 'browser', 'terminal', 'trace'],
      pinnedIds: ['override-plugin'],
      hiddenIds: ['fallback-plugin'],
      dockPosition: 'right'
    })

    render(<TestWorkbenchHarness />)

    // Default capsule only shows pinned plugins (never unpinned fallback-plugin or null-resolved unavailable-plugin)
    expect(screen.getByTestId('workbench-pin-override-plugin')).toBeInTheDocument()
    expect(screen.queryByTestId('workbench-pin-fallback-plugin')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workbench-pin-unavailable-plugin')).not.toBeInTheDocument()

    // Open override-plugin -> open tab prefers explicit resolved.title
    await user.click(screen.getByTestId('workbench-pin-override-plugin'))
    expect(screen.getByTestId('override-plugin-body')).toBeVisible()
    expect(screen.getByRole('tab', { name: 'Resolved Instance Title' })).toBeInTheDocument()

    // Hidden & unavailable plugins are absent from Launcher grid
    await openLauncherViaPlus(user, 'right')
    expect(screen.queryByTestId('workbench-tool-tile-fallback-plugin')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workbench-tool-tile-unavailable-plugin')).not.toBeInTheDocument()

    // Unhide fallback-plugin via Customize -> appears in saved grid order and opens with translated titleKey fallback
    await user.click(screen.getByTestId('workbench-more-button'))
    await user.click(screen.getByTestId('workbench-customize-action'))
    await user.click(screen.getByTestId('workbench-customize-visible-fallback-plugin'))
    await user.click(
      within(screen.getByTestId('workbench-customize-dialog')).getAllByRole('button', { name: enUs['common.close'] })[0]
    )

    const tiles = Array.from(document.querySelectorAll('[data-testid^="workbench-tool-tile-"]')).map((el) =>
      el.getAttribute('data-testid')
    )
    expect(tiles.indexOf('workbench-tool-tile-override-plugin')).toBeLessThan(
      tiles.indexOf('workbench-tool-tile-fallback-plugin')
    )
    await user.click(screen.getByTestId('workbench-tool-tile-fallback-plugin'))
    expect(screen.getByTestId('fallback-plugin-body')).toBeVisible()
    expect(screen.getByRole('tab', { name: 'Namespace Title' })).toBeInTheDocument()
  })

  it('does not emit React setState-in-render warnings when persisting workbench dock mutations', async () => {
    const user = userEvent.setup()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    terminalState.resources = []

    try {
      render(
        <StrictMode>
          <TestWorkbenchHarness />
        </StrictMode>
      )

      // Open workbench -> open terminal from empty state (placeholder retirement inside useLayoutEffect) -> open files & reactivate terminal -> move & close groups
      await user.click(screen.getByTestId('agent-workbench-toggle'))
      await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
      await waitFor(() => expect(screen.getByTestId('probe-right-keys').textContent).toContain('terminal:term-1'))

      await openLauncherViaPlus(user, 'right')
      await user.click(screen.getByTestId('workbench-tool-tile-files'))
      await user.click(document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-1"] [role="tab"]')!)

      await user.click(screen.getByTestId('workbench-more-button'))
      await user.click(screen.getByTestId('workbench-move-tab-bottom'))
      await user.click(screen.getByTestId('workbench-bottom-close-button'))
      await user.click(screen.getByTestId('agent-workbench-toggle'))

      const reactSetStateWarnings = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('Cannot update a component'))
      )
      expect(reactSetStateWarnings).toEqual([])
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('opens the right workbench from an active right resource pane when it was previously closed', async () => {
    const user = userEvent.setup()
    render(
      <TestWorkbenchHarness
        sessionList={<div data-testid="right-session-list">Right sessions</div>}
        extraChildren={<ResourcePaneCountButton label="Sessions" count={2} />}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Sessions 2' }))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('resources')
    expect(screen.getByTestId('right-session-list')).toBeVisible()
    expect(screen.getByTestId('agent-workbench-toggle')).toHaveAttribute('aria-pressed', 'false')

    await user.click(screen.getByTestId('agent-workbench-toggle'))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('workbench-launcher')
    expect(screen.getByTestId('workbench-tool-tile-files')).toBeVisible()
  })

  it('clears the active toggle state on switching to resources and re-opens the right workbench cleanly', async () => {
    const user = userEvent.setup()
    render(
      <TestWorkbenchHarness
        sessionList={<div data-testid="right-session-list">Right sessions</div>}
        extraChildren={<ResourcePaneCountButton label="Sessions" count={2} />}
      />
    )

    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-files'))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('files')

    await user.click(screen.getByRole('button', { name: 'Sessions 2' }))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('resources')
    expect(screen.getByTestId('agent-workbench-toggle')).toHaveAttribute('aria-pressed', 'false')

    await user.click(screen.getByTestId('agent-workbench-toggle'))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('files')
    expect(screen.getByTestId('probe-right-active').textContent).toBeTruthy()
  })

  it('switches from the right resource pane to a pinned workbench tool and back without ping-ponging', async () => {
    const user = userEvent.setup()
    prefStore.setPref('agent.workbench.config', {
      ...DEFAULT_CONFIG,
      pinnedIds: ['files']
    })
    render(
      <TestWorkbenchHarness
        sessionList={<div data-testid="right-session-list">Right sessions</div>}
        extraChildren={<ResourcePaneCountButton label="Sessions" count={2} />}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Sessions 2' }))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('resources')

    await user.click(screen.getByTestId('workbench-pin-files'))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('files')

    await user.click(screen.getByRole('button', { name: 'Sessions 2' }))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('resources')
    expect(screen.getByTestId('right-session-list')).toBeVisible()
  })

  it('keeps resources visible when clicking a pin whose tab is owned by the collapsed bottom dock', async () => {
    const user = userEvent.setup()
    prefStore.setPref('agent.workbench.config', {
      ...DEFAULT_CONFIG,
      pinnedIds: ['files']
    })
    function Actions() {
      const workbench = useOptionalAgentWorkbench()
      return (
        <>
          <button
            type="button"
            data-testid="test-open-files-bottom"
            onClick={() => workbench?.openTool('files', { group: 'bottom' })}
          />
          <button type="button" data-testid="test-close-bottom" onClick={() => workbench?.closeGroup('bottom')} />
          <button
            type="button"
            data-testid="test-open-changes-right"
            onClick={() => workbench?.openTool('changes', { group: 'right' })}
          />
        </>
      )
    }
    render(
      <TestWorkbenchHarness
        sessionList={<div data-testid="right-session-list">Right sessions</div>}
        extraChildren={
          <>
            <ResourcePaneCountButton label="Sessions" count={2} />
            <Actions />
          </>
        }
      />
    )

    await user.click(screen.getByTestId('test-open-files-bottom'))
    expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('files')
    await user.click(screen.getByTestId('test-close-bottom'))
    await user.click(screen.getByTestId('test-open-changes-right'))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('changes')

    await user.click(screen.getByRole('button', { name: 'Sessions 2' }))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('resources')

    // Topbar pin calls openTool('files') with default targetGroup='right', but files is owned by bottom.
    await user.click(screen.getByTestId('workbench-pin-files'))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('resources')
    expect(screen.getByTestId('right-session-list')).toBeVisible()
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('files')
  })

  it('keeps resources visible when creating a new right terminal fails with existing terminals', async () => {
    const user = userEvent.setup()
    terminalState.failCreate = true
    function Actions() {
      const workbench = useOptionalAgentWorkbench()
      return (
        <>
          <button
            type="button"
            data-testid="test-open-changes-right"
            onClick={() => workbench?.openTool('changes', { group: 'right' })}
          />
          <button
            type="button"
            data-testid="test-new-terminal-right"
            onClick={() => workbench?.openTool('terminal', { createNew: true, group: 'right' })}
          />
        </>
      )
    }
    render(
      <TestWorkbenchHarness
        sessionList={<div data-testid="right-session-list">Right sessions</div>}
        extraChildren={
          <>
            <ResourcePaneCountButton label="Sessions" count={2} />
            <Actions />
          </>
        }
      />
    )

    await user.click(screen.getByTestId('test-open-changes-right'))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('changes')

    await user.click(screen.getByRole('button', { name: 'Sessions 2' }))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('resources')

    await user.click(screen.getByTestId('test-new-terminal-right'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('resources')
    expect(screen.getByTestId('right-session-list')).toBeVisible()
  })

  it('remembers per-session maximized group and conversation selection in memory cache across session switches', async () => {
    const user = userEvent.setup()
    function Actions() {
      const workbench = useOptionalAgentWorkbench()
      return (
        <>
          <button
            type="button"
            data-testid="test-open-changes-right"
            onClick={() => workbench?.openTool('changes', { group: 'right' })}
          />
          <button
            type="button"
            data-testid="test-open-changes-bottom"
            onClick={() => workbench?.openTool('changes', { group: 'bottom' })}
          />
          <button
            type="button"
            data-testid="test-maximize-bottom"
            onClick={() => workbench?.toggleGroupMaximized('bottom')}
          />
        </>
      )
    }

    const { rerender } = render(<TestWorkbenchHarness sessionId="session-mem-a" extraChildren={<Actions />} />)

    // Session A: open changes in right group, maximize it, and pin Conversation tab
    await user.click(screen.getByTestId('test-open-changes-right'))
    await user.click(screen.getByRole('button', { name: enUs['common.maximize'] }))
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('true')
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('right')

    await user.click(screen.getByRole('button', { name: enUs['agent.session.group.conversation'] }))
    expect(screen.getByTestId('probe-conversation-selected')).toHaveTextContent('true')
    expect(cacheService.get(agentWorkbenchMaximizedKey('session-mem-a'))).toEqual({
      maximizedGroup: 'right',
      conversationSelected: true
    })

    // Switch to Session B: starts unmaximized, then maximize its bottom group
    rerender(<TestWorkbenchHarness sessionId="session-mem-b" extraChildren={<Actions />} />)
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('false')
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('none')
    expect(screen.getByTestId('probe-conversation-selected')).toHaveTextContent('false')

    await user.click(screen.getByTestId('test-open-changes-bottom'))
    await user.click(screen.getByTestId('test-maximize-bottom'))
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('bottom')
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('false')
    expect(cacheService.get(agentWorkbenchMaximizedKey('session-mem-b'))).toEqual({
      maximizedGroup: 'bottom',
      conversationSelected: false
    })

    // Switch back to Session A: restores right maximization and selected Conversation tab
    rerender(<TestWorkbenchHarness sessionId="session-mem-a" extraChildren={<Actions />} />)
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('changes')
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('true')
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('right')
    expect(screen.getByTestId('probe-conversation-selected')).toHaveTextContent('true')

    // Switch back to Session B: restores bottom maximization without disturbing right panel
    rerender(<TestWorkbenchHarness sessionId="session-mem-b" extraChildren={<Actions />} />)
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('bottom')
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('false')
    expect(screen.getByTestId('probe-conversation-selected')).toHaveTextContent('false')

    // Switch back to Session A and minimize: remembers minimized state on subsequent switches
    rerender(<TestWorkbenchHarness sessionId="session-mem-a" extraChildren={<Actions />} />)
    await user.click(screen.getByRole('button', { name: enUs['common.minimize'] }))
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('false')
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('none')
    expect(screen.getByTestId('probe-conversation-selected')).toHaveTextContent('false')
    expect(cacheService.get(agentWorkbenchMaximizedKey('session-mem-a'))).toBeNull()

    rerender(<TestWorkbenchHarness sessionId="session-mem-b" extraChildren={<Actions />} />)
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('bottom')

    rerender(<TestWorkbenchHarness sessionId="session-mem-a" extraChildren={<Actions />} />)
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('changes')
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('false')
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('none')
  })

  it('keeps right-pane maximization intact when switching directly between two maximized right sessions', async () => {
    const user = userEvent.setup()
    function Actions() {
      const workbench = useOptionalAgentWorkbench()
      return (
        <button
          type="button"
          data-testid="test-open-changes-right"
          onClick={() => workbench?.openTool('changes', { group: 'right' })}
        />
      )
    }

    const { rerender } = render(<TestWorkbenchHarness sessionId="session-both-a" extraChildren={<Actions />} />)
    await user.click(screen.getByTestId('test-open-changes-right'))
    await user.click(screen.getByRole('button', { name: enUs['common.maximize'] }))
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('true')

    rerender(<TestWorkbenchHarness sessionId="session-both-b" extraChildren={<Actions />} />)
    await user.click(screen.getByTestId('test-open-changes-right'))
    await user.click(screen.getByRole('button', { name: enUs['common.maximize'] }))
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('true')

    // Switch directly between two right-maximized sessions with distinct session-scoped instanceKeys
    rerender(<TestWorkbenchHarness sessionId="session-both-a" extraChildren={<Actions />} />)
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('changes')
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('true')
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('right')

    rerender(<TestWorkbenchHarness sessionId="session-both-b" extraChildren={<Actions />} />)
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('changes')
    expect(screen.getByTestId('probe-maximized')).toHaveTextContent('true')
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('right')
  })

  it('restores cached maximized state once a deferred restored tab becomes available', async () => {
    cacheService.setShared(agentWorkbenchTabGroupsKey('session-async-max'), {
      rightKeys: ['files'],
      bottomKeys: [],
      rightActiveKey: 'files',
      bottomActiveKey: null,
      rightOpen: true,
      bottomOpen: false
    })
    cacheService.set(agentWorkbenchMaximizedKey('session-async-max'), {
      maximizedGroup: 'right',
      conversationSelected: true
    })

    const { rerender } = render(<TestWorkbenchHarness sessionId="session-async-max" workspacePath={null} />)
    expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('none')

    rerender(<TestWorkbenchHarness sessionId="session-async-max" workspacePath="/tmp/workbench-ws" />)
    await waitFor(() => {
      expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('files')
      expect(screen.getByTestId('probe-maximized')).toHaveTextContent('true')
      expect(screen.getByTestId('probe-maximized-group')).toHaveTextContent('right')
      expect(screen.getByTestId('probe-conversation-selected')).toHaveTextContent('true')
    })
  })
})

import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { Puzzle } from 'lucide-react'
import { type PropsWithChildren, type ReactNode, useEffect, useSyncExternalStore } from 'react'
import { SWRConfig } from 'swr'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { agentRightPanelSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import type * as CherryUi from '@cherrystudio/ui'
import { useRightPanelActions, useRightPanelState } from '@renderer/components/chat/panes/Shell'
import { FileEditSessionProvider } from '@renderer/components/FileEditSessionProvider'
import enUs from '@renderer/i18n/locales/en-us.json'
import type * as RendererIpc from '@renderer/ipc'
import { attachPluginI18nBridge, uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import type {
  AgentWorkbenchConfig,
  AgentWorkbenchHintsConfig,
  PreferenceKeyType
} from '@shared/data/preference/preferenceTypes'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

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
      cleanupRecords: [] as Array<{ id: string; cwd: string }>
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

const resizeObservers: Array<{ target: Element; callback: ResizeObserverCallback }> = []

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryUi>())

vi.mock('@renderer/data/hooks/usePreference', () => ({
  usePreference: useReactivePref
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: useReactivePref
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
    onMainRegionSizeChange
  }: PropsWithChildren<{
    maximized?: boolean
    open?: boolean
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
        data-maximized={String(Boolean(maximized))}>
        {children}
      </section>
    )
  }
}))

vi.mock('@renderer/components/chat/shell/BottomPaneHost', () => ({
  BottomPaneHost: ({
    children,
    maximized,
    open
  }: PropsWithChildren<{
    maximized?: boolean
    open?: boolean
  }>) => (
    <section
      data-testid="bottom-pane"
      data-bottom-pane
      inert={!open}
      aria-hidden={!open || undefined}
      data-open={String(Boolean(open))}
      data-maximized={String(Boolean(maximized))}>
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
    <div data-testid="terminal-pane" data-session-id={sessionId} data-resource-id={resourceId ?? ''}>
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
      <output data-testid="probe-right-keys">{workbench?.dockState.orderByGroup.right.join(',') ?? ''}</output>
      <output data-testid="probe-bottom-keys">{workbench?.dockState.orderByGroup.bottom.join(',') ?? ''}</output>
      <output data-testid="probe-right-active">{workbench?.dockState.activeKeyByGroup.right ?? ''}</output>
      <output data-testid="probe-bottom-active">{workbench?.dockState.activeKeyByGroup.bottom ?? ''}</output>
    </>
  )
}

function TestWorkbenchHarness({
  sessionId = 'session-wb',
  workspacePath = '/tmp/workbench-ws',
  browserEnabled = true,
  extraChildren
}: {
  sessionId?: string | null
  workspacePath?: string | null
  browserEnabled?: boolean
  extraChildren?: ReactNode
}) {
  return (
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, errorRetryCount: 0 }}>
      <FileEditSessionProvider>
        <div data-chat-app-shell-main-region style={{ width: '1200px', height: '800px' }}>
          <AgentRightPane.Scope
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
  )
}

async function openLauncherViaPlus(user: ReturnType<typeof userEvent.setup>, group: 'right' | 'bottom' = 'right') {
  await user.click(screen.getByTestId(group === 'bottom' ? 'agent-bottom-resources-plus' : 'agent-resources-plus'))
  await user.click(
    screen.getByTestId(group === 'bottom' ? 'agent-bottom-resources-all-tools' : 'agent-resources-all-tools')
  )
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
    MockUseCacheUtils.resetMocks()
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
    rightPaneResizeState.mainRegionSize = { width: 1200, height: 800 }
    ipcRequestMock.mockResolvedValue({ ok: true })
  })

  it('AC1: default toolbar has only Session details & Workbench, details keeps geometry, launcher lists eligible tools & excludes disabled Browser', async () => {
    const user = userEvent.setup()
    const view = render(<TestWorkbenchHarness />)

    const toolbar = screen.getByTestId('agent-workbench-toolbar')
    const toolbarButtons = within(toolbar).getAllByRole('button')
    expect(toolbarButtons).toHaveLength(2)
    expect(toolbarButtons[0]).toHaveAccessibleName(enUs['agent.right_pane.tabs.details'])
    expect(toolbarButtons[1]).toHaveAccessibleName(enUs['agent.workbench.toggle_label'])
    expect(screen.queryByTestId('agent-workbench-toolbar-divider')).not.toBeInTheDocument()

    // Session details popover opens without changing workbench panel state/geometry
    await user.click(toolbarButtons[0])
    expect(screen.getByRole('dialog', { name: enUs['agent.right_pane.tabs.details'] })).toBeInTheDocument()
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')

    // Opening Workbench opens launcher grid listing localized names
    await user.click(screen.getByTestId('agent-workbench-toggle'))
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

  it('AC2: Terminal -> Grid (Escape returns) -> collapse -> reopen resumes terminal; + menu has resource actions & All tools; close returns focus to toggle; cleanup warnings surface', async () => {
    const user = userEvent.setup()
    terminalState.cleanupCount = 2
    terminalState.cleanupRecords = [{ id: 'cleanup-1', cwd: '/tmp/stale-terminal' }]

    render(<TestWorkbenchHarness />)

    // Cleanup warning appears on collapsed Workbench toggle before opening
    await waitFor(() => expect(screen.getByTestId('agent-workbench-toggle-warning')).toBeInTheDocument())

    await user.click(screen.getByTestId('agent-workbench-toggle'))
    expect(screen.getByTestId('workbench-tile-terminal-warning')).toBeInTheDocument()

    // Open Terminal from grid
    await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
    expect(await screen.findByTestId('terminal-pane')).toBeVisible()
    expect(screen.queryByTestId('workbench-grid-button')).not.toBeInTheDocument()
    expect(screen.queryByTestId('workbench-bottom-grid-button')).not.toBeInTheDocument()

    // + menu includes existing resource actions and "All tools"
    await user.click(screen.getByTestId('agent-resources-plus'))
    const plusMenu = screen.getByRole('menu')
    expect(within(plusMenu).getByText(enUs['terminal.new_terminal'])).toBeInTheDocument()
    expect(within(plusMenu).getByText(enUs['agent.resources.new_web_page'])).toBeInTheDocument()
    expect(within(plusMenu).getByText(enUs['agent.right_pane.tabs.files'])).toBeInTheDocument()
    expect(screen.getByTestId('agent-resources-all-tools')).toHaveTextContent(enUs['agent.workbench.all_tools'])

    // Open Launcher via "+ -> All tools", then Back button & Escape return to Terminal
    await user.click(screen.getByTestId('agent-resources-all-tools'))
    expect(screen.getByTestId('agent-workbench-launcher')).toBeVisible()
    await user.click(screen.getByTestId('workbench-back-button'))
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('terminal')
    await openLauncherViaPlus(user, 'right')
    expect(screen.getByTestId('agent-workbench-launcher')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('terminal')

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

    // Restore via More menu then Escape returns to preserved Terminal without replaying dismissed hints
    await user.click(screen.getByTestId('workbench-more-button'))
    await user.click(screen.getByTestId('workbench-restore-defaults'))
    expect(screen.getByTestId('workbench-tool-tile-terminal')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.getByTestId('probe-panel-id')).toHaveTextContent('terminal')
    config = prefStore.getPref('agent.workbench.config') as AgentWorkbenchConfig
    expect(config).toEqual(DEFAULT_CONFIG)
    expect(screen.queryByTestId('workbench-launcher-hint')).not.toBeInTheDocument()

    const hints = prefStore.getPref('agent.workbench.hints') as AgentWorkbenchHintsConfig
    expect(hints.launcherHintDismissed).toBe(true)
    expect(hints.hasMovedDock).toBe(true)
  })

  it('AC4: progressive discovery hints show once anchored to the terminal tab without stealing focus, stop after dismissal/use/opt-out, and tab tooltip describes drag & menus', async () => {
    const user = userEvent.setup()
    const view = render(<TestWorkbenchHarness />)

    const toggle = screen.getByTestId('agent-workbench-toggle')
    toggle.focus()
    await user.click(toggle)

    // First launcher visit shows footer hint without stealing focus from toggle
    const launcherHint = screen.getByTestId('workbench-launcher-hint')
    expect(launcherHint).toHaveTextContent(enUs['agent.workbench.launcher_hint'])
    expect(document.activeElement).toBe(toggle)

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
    MockUseCacheUtils.resetMocks()
    const second = render(<TestWorkbenchHarness />)
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    expect(screen.queryByTestId('workbench-launcher-hint')).not.toBeInTheDocument()

    // Prior-use suppression: pinning stops launcher hint, and prior dock move skips Terminal dock prompt
    second.unmount()
    MockUseCacheUtils.resetMocks()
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
    MockUseCacheUtils.resetMocks()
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
    terminalState.resources = [
      ...terminalState.resources,
      {
        id: 'term-2',
        host: { conversationId: 'session-wb', generation: 'gen-1' },
        title: 'Terminal 2',
        kind: 'pty',
        shell: 'zsh',
        createdAt: 2,
        retention: { kind: 'session' },
        process: { kind: 'running' },
        revision: 1,
        controlRevision: 1,
        cleanup: 'none'
      }
    ]

    render(<TestWorkbenchHarness />)

    const mainRegion = document.querySelector<HTMLElement>('[data-chat-app-shell-main-region]')!
    vi.spyOn(mainRegion, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 800))

    // Wait for SWR terminal.list to populate term-1 and term-2 tabs, then open Terminal in Right
    await waitFor(() => expect(document.querySelector('[data-workbench-tab-key="terminal:term-2"]')).toBeNull())
    await user.click(screen.getByTestId('agent-workbench-toggle'))
    await user.click(screen.getByTestId('workbench-tool-tile-terminal'))
    await waitFor(() => expect(screen.getByTestId('probe-right-keys').textContent).toContain('terminal:term-2'))

    // Select Terminal 2 on Right and move ONLY Terminal 2 to Bottom via More menu
    const term2Tab = document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-2"] [role="tab"]')!
    await user.click(term2Tab)
    await user.click(screen.getByTestId('workbench-more-button'))
    await user.click(screen.getByTestId('workbench-move-tab-bottom'))

    expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1')
    expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('terminal:term-2')
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('terminal:term-1')
    expect(screen.getByTestId('probe-bottom-active')).toHaveTextContent('terminal:term-2')
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'true')
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')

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
    expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1')
    expect(screen.getByTestId('probe-bottom-keys')).toHaveTextContent('terminal:term-2')

    // Drag Terminal 2 back from Bottom into Right's existing tab group -> Bottom collapses cleanly
    const term2Row = document.querySelector<HTMLElement>('[data-workbench-tab-key="terminal:term-2"]')!
    fireEvent.pointerDown(term2Row, { button: 0, clientX: 120, clientY: 560 })
    fireEvent.pointerMove(window, { clientX: 900, clientY: 200 })
    expect(screen.getByTestId('workbench-dock-preview')).toHaveAttribute('data-dock-target', 'right')
    expect(screen.getByTestId('workbench-dock-preview')).toHaveAttribute('data-dock-mode', 'join-group')
    fireEvent.pointerUp(window, { clientX: 900, clientY: 200 })

    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'false')
    expect(screen.getByTestId('probe-right-keys')).toHaveTextContent('terminal:term-1,terminal:term-2')
    expect(screen.getByTestId('probe-right-active')).toHaveTextContent('terminal:term-2')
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
    const toggle = screen.getByTestId('agent-workbench-toggle')
    expect(toggle).toHaveAttribute('aria-pressed', 'false')

    // Clicking the Workbench toggle opens the Right Launcher while preserving Bottom
    await user.click(toggle)
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'true')
    expect(screen.getByTestId('agent-workbench-launcher')).toBeVisible()
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')

    // Toggling again collapses only Right and keeps Bottom open
    await user.click(toggle)
    expect(screen.getByTestId('right-pane')).toHaveAttribute('data-open', 'false')
    expect(screen.getByTestId('bottom-pane')).toHaveAttribute('data-open', 'true')
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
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
            launcher: {
              labelKey: 'plugin.localized_tool',
              icon: Puzzle,
              defaultOrder: 50
            },
            resolve: (scope) => ({
              instanceKey: `initial:${scope.sessionId}`,
              title: 'Initial Inspector',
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
              launcher: {
                label: 'Custom Metrics',
                icon: Puzzle,
                defaultOrder: 25
              },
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

    // Narrow topbar to force leftmost 2 pins ('files', 'browser') into overflow menu while keeping 2 inline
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
      'workbench-pin-overflow-item-browser'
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
    MockUseCacheUtils.setPersistCacheValue('ui.agent.workbench.tab_groups', {
      'session-cold': {
        rightKeys: ['files'],
        bottomKeys: ['trace'],
        rightActiveKey: 'files',
        bottomActiveKey: 'trace',
        rightOpen: true,
        bottomOpen: true
      }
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

    const persisted = MockUseCacheUtils.getPersistCacheValue('ui.agent.workbench.tab_groups')
    expect(persisted['session-cold']).toMatchObject({
      rightKeys: ['files'],
      bottomKeys: ['trace'],
      rightOpen: true,
      bottomOpen: true
    })
  })
})

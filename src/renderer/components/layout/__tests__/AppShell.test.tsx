// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { DragEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUI from '@cherrystudio/ui'
import { SIDEBAR_ICON_WIDTH } from '@renderer/components/Sidebar'
import type * as CommandHooks from '@renderer/hooks/command'
import { useDrag } from '@renderer/hooks/useDrag'
import { OPEN_MAIN_ROUTE_EVENT, type OpenMainRouteEvent } from '@renderer/services/mainWindowNavigation'
import { MIN_WINDOW_HEIGHT, SECOND_MIN_WINDOW_WIDTH } from '@shared/utils/window'

vi.mock('@cherrystudio/ui', async () => vi.importActual<typeof CherryStudioUI>('@cherrystudio/ui'))

const mocks = vi.hoisted(() => ({
  openTab: vi.fn(() => 'preview'),
  updateTab: vi.fn(),
  closeTab: vi.fn(),
  closeTabs: vi.fn(),
  detachTab: vi.fn(),
  setActiveTab: vi.fn(),
  commandHandlers: new Map<string, { handler: () => void; options?: CommandHooks.CommandHandlerOptions }>(),
  ipcHandlers: new Map<string, (value: unknown) => void>(),
  ipcRequest: vi.fn(() => Promise.resolve(false)),
  activeTabId: 'home',
  platformState: { isMac: false, isLinux: false },
  tabs: [
    {
      id: 'home',
      isDormant: false,
      title: 'Chat',
      type: 'route' as const,
      url: '/app/chat'
    }
  ],
  onTabUrlChange: undefined as ((url: string, options?: { replace: true }) => void) | undefined,
  tabBarProps: undefined as Record<string, unknown> | undefined,
  showSearchPopup: vi.fn(),
  hideSearchPopup: vi.fn()
}))

vi.mock('@renderer/hooks/useMacTransparentWindow', () => ({
  default: () => false
}))

vi.mock('@renderer/utils/platform', () => ({
  get platform() {
    return mocks.platformState.isMac ? 'darwin' : mocks.platformState.isLinux ? 'linux' : 'win32'
  },
  get isMac() {
    return mocks.platformState.isMac
  },
  get isLinux() {
    return mocks.platformState.isLinux
  }
}))

vi.mock('@renderer/hooks/command', async (importOriginal) => {
  const actual = await importOriginal<typeof CommandHooks>()
  return {
    ...actual,
    useCommandHandler: (
      command: Parameters<typeof actual.useCommandHandler>[0],
      handler: () => void,
      options?: Parameters<typeof actual.useCommandHandler>[2]
    ) => {
      mocks.commandHandlers.set(command, { handler, options })
      actual.useCommandHandler(command, handler, options)
    }
  }
})

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: mocks.ipcRequest
  },
  useIpcOn: (event: string, handler: (value: unknown) => void) => {
    mocks.ipcHandlers.set(event, handler)
  }
}))

vi.mock('@renderer/components/GlobalSearch/GlobalSearchPopup', () => ({
  default: {
    show: mocks.showSearchPopup,
    hide: mocks.hideSearchPopup
  },
  preloadGlobalSearchPanel: vi.fn()
}))

vi.mock('../../../hooks/tab', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('../../../hooks/tab')
  return {
    ...(actual as object),
    useMainWindowNavigation: vi.fn(),
    useTabs: () => ({
      activeTabId: mocks.activeTabId,
      closeTab: mocks.closeTab,
      closeTabs: mocks.closeTabs,
      detachTab: mocks.detachTab,
      openTab: mocks.openTab,
      pinTab: vi.fn(),
      reorderTabs: vi.fn(),
      setActiveTab: mocks.setActiveTab,
      tabs: mocks.tabs,
      unpinTab: vi.fn(),
      updateTab: mocks.updateTab
    })
  }
})

vi.mock('../../app/Sidebar', () => ({
  default: ({ alignContentWithTabs }: { alignContentWithTabs?: boolean }) => (
    <aside data-testid="sidebar" data-align-content-with-tabs={alignContentWithTabs || undefined} />
  )
}))

vi.mock('../../GlobalSearch/globalSearchGroups', () => ({
  createRecentRouteEntryFromTab: () => null,
  upsertGlobalSearchRecentEntry: (items: unknown[]) => items
}))

vi.mock('../../MiniApp/MiniAppTabsPool', () => ({
  default: () => <div data-testid="mini-app-pool" />
}))

vi.mock('../../ResourceViewSourceProvider', () => ({
  ResourceViewSourceProvider: ({ children }: { children: ReactNode }) => (
    <div data-testid="resource-view-source-provider">{children}</div>
  )
}))

vi.mock('../AppShellTabBar', () => ({
  AppShellTabBar: (props: Record<string, unknown>) => {
    mocks.tabBarProps = props
    return <header data-testid="tab-bar" />
  }
}))

vi.mock('../TabRouter', () => ({
  TabRouter: ({ tab, onUrlChange }: { tab: { id: string }; onUrlChange: typeof mocks.onTabUrlChange }) => {
    if (tab.id === mocks.activeTabId) mocks.onTabUrlChange = onUrlChange
    return <section data-testid="tab-router" data-tab-id={tab.id} />
  }
}))

import { CommandContextKeyProvider, CommandProvider } from '@renderer/components/command'
import { AppShell } from '@renderer/windows/main/AppShell'

function ShellWithCommands({ minimal = false } = {}) {
  return (
    <CommandContextKeyProvider>
      <CommandProvider>
        <AppShell minimalMode={minimal ? { isHome: true, returnHome: vi.fn() } : undefined} />
        <button type="button">Command target</button>
      </CommandProvider>
    </CommandContextKeyProvider>
  )
}

function pressShellCommand(key: string, shiftKey = false) {
  const event = new KeyboardEvent('keydown', { key, ctrlKey: true, shiftKey, bubbles: true, cancelable: true })
  act(() => {
    screen.getByRole('button', { name: 'Command target' }).dispatchEvent(event)
  })
  return event.defaultPrevented
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  MockUseCacheUtils.resetMocks()
  MockUsePreferenceUtils.resetMocks()
  mocks.commandHandlers.clear()
  mocks.ipcHandlers.clear()
  mocks.ipcRequest.mockResolvedValue(false)
  mocks.activeTabId = 'home'
  mocks.platformState.isMac = false
  mocks.platformState.isLinux = false
  mocks.onTabUrlChange = undefined
  mocks.tabs = [
    {
      id: 'home',
      isDormant: false,
      title: 'Chat',
      type: 'route',
      url: '/app/chat'
    }
  ]
  mocks.tabBarProps = undefined
})

describe('AppShell', () => {
  it.each(['Windows', 'Linux'])('aligns the sidebar inset with the floating tab inset on %s', (os) => {
    mocks.platformState.isLinux = os === 'Linux'
    MockUsePreferenceUtils.setPreferenceValue('ui.tabs.connected', true)
    const { container, rerender } = render(<AppShell />)
    const workspaceNavigation = container.querySelector<HTMLElement>('[data-ui="app.workspace-navigation"]')!
    const [back, forward] = within(workspaceNavigation).getAllByRole('button')
    const sidebar = screen.getByTestId('sidebar')
    const sidebarSpacer = sidebar.previousElementSibling
    expect(sidebarSpacer).toHaveAttribute('aria-hidden', 'true')
    expect(sidebarSpacer).toHaveClass('h-(--app-top-chrome-height)')

    MockUsePreferenceUtils.setPreferenceValue('ui.tabs.connected', false)
    rerender(<AppShell />)

    expect(back).not.toBeInTheDocument()
    expect(forward).not.toBeInTheDocument()
    expect(container.firstElementChild).not.toHaveAttribute('data-workspace-navigation')
    expect(sidebarSpacer).not.toBeInTheDocument()
    expect(sidebar).toHaveAttribute('data-align-content-with-tabs', 'true')
  })

  it.each(['Windows', 'Linux'])('hides workspace navigation with the sidebar on %s and keeps its history', (os) => {
    MockUsePreferenceUtils.setPreferenceValue('ui.tabs.connected', true)
    mocks.platformState.isLinux = os === 'Linux'
    const { container, rerender } = render(<AppShell />)
    const getControls = () => container.querySelector<HTMLElement>('[data-ui="app.workspace-navigation"]')
    expect(getControls()).toBeInTheDocument()

    MockUseCacheUtils.setPersistCacheValue('ui.sidebar.width', 0)
    rerender(<AppShell />)
    expect(getControls()).toBeNull()
    expect(mocks.tabBarProps).toHaveProperty('hasWorkspaceNavigation', false)

    const original = mocks.tabs[0]
    mocks.tabs = [{ ...original, url: '/app/launchpad' }]
    rerender(<AppShell />)
    expect(getControls()).toBeNull()

    MockUseCacheUtils.setPersistCacheValue('ui.sidebar.width', SIDEBAR_ICON_WIDTH)
    rerender(<AppShell />)
    const [back] = within(getControls()!).getAllByRole('button')
    fireEvent.click(back)
    expect(mocks.updateTab).toHaveBeenLastCalledWith(original.id, expect.objectContaining({ url: original.url }))
  })

  it('moves back and forward through workspace pages and truncates history after a new visit', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.tabs.connected', true)
    const original = mocks.tabs[0]
    const { container, rerender } = render(<AppShell />)
    const controls = container.querySelector<HTMLElement>('[data-ui="app.workspace-navigation"]')!
    const [back, forward] = within(controls).getAllByRole('button')
    const changePage = (url: string) => {
      mocks.tabs = [{ ...original, url }]
      rerender(<AppShell />)
    }

    expect(back).toBeDisabled()
    expect(forward).toBeDisabled()
    changePage('/app/launchpad')
    changePage('/app/notes?notePath=%2Fnote.md')
    act(() => mocks.onTabUrlChange?.('/app/notes', { replace: true }))
    changePage('/app/notes')

    fireEvent.click(back)
    expect(mocks.updateTab).toHaveBeenLastCalledWith(original.id, expect.objectContaining({ url: '/app/launchpad' }))
    changePage('/app/launchpad')
    fireEvent.click(forward)
    expect(mocks.updateTab).toHaveBeenLastCalledWith(original.id, expect.objectContaining({ url: '/app/notes' }))

    changePage('/app/notes')
    fireEvent.click(back)
    changePage('/app/launchpad')
    changePage('/app/files')
    expect(back).toBeEnabled()
    expect(forward).toBeDisabled()
  })

  it('revisits open tabs and skips a closed tab', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.tabs.connected', true)
    const original = mocks.tabs[0]
    const { container, rerender } = render(<AppShell />)
    const controls = container.querySelector<HTMLElement>('[data-ui="app.workspace-navigation"]')!
    const [back, forward] = within(controls).getAllByRole('button')

    mocks.tabs = [original, { ...original, id: 'other', url: '/app/usage' }]
    mocks.activeTabId = 'other'
    rerender(<AppShell />)
    fireEvent.click(back)
    expect(mocks.setActiveTab).toHaveBeenLastCalledWith('home')
    expect(mocks.updateTab).not.toHaveBeenCalled()

    mocks.activeTabId = 'home'
    rerender(<AppShell />)
    expect(forward).toBeEnabled()
    mocks.tabs = [original]
    rerender(<AppShell />)
    expect(back).toBeDisabled()
    expect(forward).toBeDisabled()
  })

  it('places workspace navigation after leading Linux window controls', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.tabs.connected', true)
    mocks.platformState.isLinux = true
    const overlay = Object.assign(new EventTarget(), {
      visible: true,
      getTitlebarAreaRect: () => new DOMRect(90, 0, 800, 40)
    })
    Object.defineProperty(navigator, 'windowControlsOverlay', { configurable: true, value: overlay })
    try {
      const { container, rerender } = render(<AppShell />)
      expect(container.firstElementChild).toHaveClass('[--workspace-navigation-offset:env(titlebar-area-x,0px)]')
      expect(container.querySelector('[data-ui="app.workspace-navigation"]')).toBeInTheDocument()
      expect(mocks.tabBarProps).toHaveProperty('hasWorkspaceNavigation', true)

      MockUsePreferenceUtils.setPreferenceValue('ui.tabs.connected', false)
      rerender(<AppShell />)
      expect(container.querySelector('[data-ui="app.workspace-navigation"]')).toBeNull()
      expect(screen.getByTestId('sidebar').previousElementSibling).toBe(
        screen.getByTestId('macos-traffic-light-spacer')
      )
    } finally {
      Reflect.deleteProperty(navigator, 'windowControlsOverlay')
    }
  })

  it('applies the compact minimum window size for the active chat tab and resets it on leaving', async () => {
    mocks.tabs = [
      ...mocks.tabs,
      {
        id: 'agents',
        isDormant: false,
        title: 'Agents',
        type: 'route',
        url: '/app/agents'
      },
      {
        id: 'files',
        isDormant: false,
        title: 'Files',
        type: 'route',
        url: '/app/files'
      }
    ]

    const { rerender } = render(<AppShell />)

    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('window.main.set_minimum_size', {
        width: SECOND_MIN_WINDOW_WIDTH,
        height: MIN_WINDOW_HEIGHT
      })
    })
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('window.main.reset_minimum_size')

    // Switching between two compact tabs must not re-issue the IPC pair.
    mocks.ipcRequest.mockClear()
    mocks.activeTabId = 'agents'
    rerender(<AppShell />)
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('window.main.set_minimum_size', expect.anything())

    mocks.activeTabId = 'files'
    rerender(<AppShell />)
    await waitFor(() => {
      expect(mocks.ipcRequest).toHaveBeenCalledWith('window.main.reset_minimum_size')
    })
  })

  it('opens global search from the shell-level shortcut', () => {
    render(<AppShell />)

    mocks.commandHandlers.get('app.search')?.handler()

    expect(mocks.showSearchPopup).toHaveBeenCalledTimes(1)
  })

  it('restores the tab that was active before Settings when the focused tab closes or detaches', () => {
    const workspaceTabs = [
      { id: 'first', isDormant: false, title: 'First', type: 'route' as const, url: '/app/chat' },
      { id: 'second', isDormant: false, title: 'Second', type: 'route' as const, url: '/app/files' },
      { id: 'third', isDormant: false, title: 'Third', type: 'route' as const, url: '/app/notes' }
    ]
    const settingsTab = {
      id: 'settings',
      isDormant: false,
      title: 'Settings',
      type: 'route' as const,
      url: '/settings/provider'
    }
    mocks.tabs = workspaceTabs
    mocks.activeTabId = 'first'
    const view = render(<AppShell />)

    mocks.tabs = [...workspaceTabs, settingsTab]
    mocks.activeTabId = settingsTab.id
    view.rerender(<AppShell />)

    const closeFocusedTab = mocks.tabBarProps?.closeTab as ((id: string) => void) | undefined
    closeFocusedTab?.(settingsTab.id)

    expect(mocks.closeTabs).toHaveBeenCalledWith([settingsTab.id], 'first')
    expect(mocks.closeTab).not.toHaveBeenCalled()

    const detachFocusedTab = mocks.tabBarProps?.detachTab as ((id: string) => void) | undefined
    detachFocusedTab?.(settingsTab.id)

    expect(mocks.detachTab).toHaveBeenCalledWith(settingsTab.id, 'first')
    expect(mocks.setActiveTab).not.toHaveBeenCalled()
  })

  it('restores the most recently accessed workspace tab when Settings is restored active', () => {
    const settingsTab = {
      id: 'settings',
      isDormant: false,
      lastAccessTime: 400,
      title: 'Settings',
      type: 'route' as const,
      url: '/settings/provider'
    }
    mocks.tabs = [
      { id: 'home', isDormant: true, lastAccessTime: 300, title: 'Home', type: 'route', url: '/app/chat' },
      { id: 'files', isDormant: true, lastAccessTime: 100, title: 'Files', type: 'route', url: '/app/files' },
      settingsTab,
      {
        id: 'translate',
        isDormant: true,
        lastAccessTime: 200,
        title: 'Translate',
        type: 'route',
        url: '/app/translate'
      }
    ]
    mocks.activeTabId = settingsTab.id

    render(<AppShell />)

    const closeFocusedTab = mocks.tabBarProps?.closeTab as ((id: string) => void) | undefined
    closeFocusedTab?.(settingsTab.id)
    expect(mocks.closeTabs).toHaveBeenCalledWith([settingsTab.id], 'home')

    const detachFocusedTab = mocks.tabBarProps?.detachTab as ((id: string) => void) | undefined
    detachFocusedTab?.(settingsTab.id)
    expect(mocks.detachTab).toHaveBeenCalledWith(settingsTab.id, 'home')
    expect(mocks.setActiveTab).not.toHaveBeenCalled()
  })

  it('blocks and dismisses global search while the Settings tab is focused', () => {
    mocks.tabs = [
      ...mocks.tabs,
      {
        id: 'settings',
        isDormant: false,
        title: 'Settings',
        type: 'route',
        url: '/settings/provider'
      }
    ]
    mocks.activeTabId = 'settings'

    render(<AppShell />)
    mocks.commandHandlers.get('app.search')?.handler()

    expect(mocks.showSearchPopup).not.toHaveBeenCalled()
    expect(mocks.hideSearchPopup).toHaveBeenCalledTimes(1)
  })

  it('exposes the maintained app content selector', () => {
    const { container } = render(<AppShell />)
    expect(container.firstElementChild?.matches('[data-ui~="app.shell"]')).toBe(true)
    expect(container.querySelectorAll('[data-ui~="app.shell"]')).toHaveLength(1)

    expect(screen.getByRole('main')).toHaveAttribute('data-ui', 'app.content')
  })

  it('uses the native titlebar area for the macOS traffic-light drag region', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.tabs.connected', true)
    mocks.platformState.isMac = true
    const { container } = render(<AppShell />)
    expect(container.firstElementChild?.matches('[data-ui~="app.shell"]')).toBe(true)
    expect(container.querySelectorAll('[data-ui~="app.shell"]')).toHaveLength(1)

    expect(screen.getByTestId('macos-traffic-light-drag-region')).toHaveClass('w-[env(titlebar-area-x)]')
    expect(container.querySelector('[data-ui="app.workspace-navigation"]')).toBeNull()
  })

  it('removes macOS traffic light placeholders when the window is fullscreen', async () => {
    mocks.platformState.isMac = true
    mocks.ipcRequest.mockResolvedValue(true)

    const { container } = render(<AppShell />)

    await waitFor(() => {
      expect(screen.queryByTestId('macos-traffic-light-spacer')).toBeNull()
    })

    const root = container.firstElementChild
    const sidebar = screen.getByTestId('sidebar')
    const tabBar = screen.getByTestId('tab-bar')
    const contentColumn = tabBar.parentElement

    if (!(root instanceof HTMLElement) || !(contentColumn instanceof HTMLElement)) {
      throw new Error('Expected AppShell to render a root and content column')
    }

    expect(mocks.ipcRequest).toHaveBeenCalledWith('window.is_full_screen')
    expect(screen.queryByTestId('macos-traffic-light-drag-region')).toBeNull()
    expect(sidebar.parentElement?.children).toHaveLength(1)
    expect(contentColumn.parentElement).toBe(root)
    expect(mocks.tabBarProps).toHaveProperty('isFullscreen', true)
  })

  it('updates macOS traffic light placeholders from fullscreen events', async () => {
    mocks.platformState.isMac = true

    render(<AppShell />)

    expect(await screen.findByTestId('macos-traffic-light-spacer')).toBeInTheDocument()

    act(() => {
      mocks.ipcHandlers.get('window.fullscreen_changed')?.(true)
    })

    await waitFor(() => {
      expect(screen.queryByTestId('macos-traffic-light-spacer')).toBeNull()
    })

    expect(screen.queryByTestId('macos-traffic-light-drag-region')).toBeNull()
    expect(mocks.tabBarProps).toHaveProperty('isFullscreen', true)

    act(() => {
      mocks.ipcHandlers.get('window.fullscreen_changed')?.(false)
    })

    expect(await screen.findByTestId('macos-traffic-light-spacer')).toBeInTheDocument()
    expect(screen.getByTestId('macos-traffic-light-drag-region')).toBeInTheDocument()
    expect(mocks.tabBarProps).toHaveProperty('isFullscreen', false)
  })

  it('opens the stable Personal Assistant route with the dedicated keyboard shortcut', () => {
    render(<ShellWithCommands />)

    expect(pressShellCommand('P', true)).toBe(true)
    expect(mocks.ipcRequest).toHaveBeenCalledWith('navigation.open_route_in_main', {
      path: '/app/personal-assistant'
    })
    expect(mocks.setActiveTab).not.toHaveBeenCalled()
  })

  it('cycles tabs via command handlers', () => {
    mocks.tabs = [
      ...mocks.tabs,
      { id: 'tab2', isDormant: false, title: 'Tab 2', type: 'route', url: '/app/files' },
      { id: 'tab3', isDormant: false, title: 'Tab 3', type: 'route', url: '/app/agents' }
    ]

    // home -> next -> tab2
    const { rerender } = render(<AppShell />)
    mocks.commandHandlers.get('tab.next')?.handler()
    expect(mocks.setActiveTab).toHaveBeenCalledWith('tab2')

    // tab3 -> next -> home
    mocks.activeTabId = 'tab3'
    rerender(<AppShell />)
    mocks.setActiveTab.mockClear()
    mocks.commandHandlers.get('tab.next')?.handler()
    expect(mocks.setActiveTab).toHaveBeenCalledWith('home')

    // tab2 -> prev -> home
    mocks.activeTabId = 'tab2'
    rerender(<AppShell />)
    mocks.setActiveTab.mockClear()
    mocks.commandHandlers.get('tab.prev')?.handler()
    expect(mocks.setActiveTab).toHaveBeenCalledWith('home')

    // home -> prev -> tab3
    mocks.activeTabId = 'home'
    rerender(<AppShell />)
    mocks.setActiveTab.mockClear()
    mocks.commandHandlers.get('tab.prev')?.handler()
    expect(mocks.setActiveTab).toHaveBeenCalledWith('tab3')
  })

  it('leaves tab cycling keys unconsumed until another tab is reachable', () => {
    const { rerender } = render(<ShellWithCommands />)
    expect(pressShellCommand('Tab')).toBe(false)
    expect(pressShellCommand('Tab', true)).toBe(false)

    mocks.tabs = [...mocks.tabs, { id: 'tab2', isDormant: false, title: 'Tab 2', type: 'route', url: '/app/files' }]
    mocks.activeTabId = 'missing'
    rerender(<ShellWithCommands />)
    expect(pressShellCommand('Tab')).toBe(false)
    expect(pressShellCommand('Tab', true)).toBe(false)

    mocks.activeTabId = 'home'
    rerender(<ShellWithCommands />)
    expect(pressShellCommand('Tab')).toBe(true)
    expect(mocks.setActiveTab).toHaveBeenCalledWith('tab2')
  })

  it('only switches to numbered tabs when the tab bar is available', () => {
    mocks.tabs = [...mocks.tabs, { id: 'tab2', isDormant: false, title: 'Tab 2', type: 'route', url: '/app/files' }]
    const { rerender } = render(<ShellWithCommands minimal />)
    const pressSecondTab = () =>
      fireEvent.keyDown(screen.getByRole('button', { name: 'Command target' }), {
        key: '2',
        code: 'Digit2',
        altKey: true
      })
    pressSecondTab()
    expect(mocks.setActiveTab).not.toHaveBeenCalled()
    rerender(<ShellWithCommands />)
    pressSecondTab()
    expect(mocks.setActiveTab).toHaveBeenCalledWith('tab2')
  })

  it('uses the full window height and left edge for notifications only in minimal mode', () => {
    const { container, rerender } = render(<AppShell />)
    const viewport = container.querySelector<HTMLElement>('[data-notification-viewport]')!
    const sidebarOffset = viewport.style.left
    expect(sidebarOffset).toContain('--notification-left')
    const { top, bottom } = viewport.style
    expect(top).toContain('--app-top-chrome-height')
    expect(bottom).toBe('6px')

    rerender(<AppShell minimalMode={{ isHome: true, returnHome: vi.fn() }} />)

    expect(viewport.style.top).toBe('0px')
    expect(viewport.style.bottom).toBe('0px')
    expect(viewport.style.left).toBe('0px')

    rerender(<AppShell />)
    expect(viewport.style.left).toBe(sidebarOffset)
    expect(viewport.style.top).toBe(top)
    expect(viewport.style.bottom).toBe(bottom)
  })

  it('returns home without closing tabs in minimal mode and restores normal close behavior', () => {
    const returnHome = vi.fn()
    mocks.tabs.push({ id: 'files', type: 'route', url: '/app/files', title: 'Files', isDormant: false })
    mocks.activeTabId = 'files'
    const { rerender } = render(<AppShell minimalMode={{ isHome: false, returnHome }} />)

    mocks.commandHandlers.get('tab.close')?.handler()
    expect(returnHome).toHaveBeenCalledTimes(1)
    expect(mocks.closeTab).not.toHaveBeenCalled()
    expect(mocks.commandHandlers.get('tab.next')?.options?.enabled).toBe(false)
    expect(mocks.commandHandlers.get('tab.prev')?.options?.enabled).toBe(false)

    mocks.activeTabId = 'home'
    rerender(<AppShell minimalMode={{ isHome: true, returnHome }} />)
    mocks.commandHandlers.get('tab.close')?.handler()
    expect(returnHome).toHaveBeenCalledTimes(1)
    expect(mocks.closeTab).not.toHaveBeenCalled()

    rerender(<AppShell />)
    mocks.commandHandlers.get('tab.close')?.handler()
    expect(mocks.closeTab).toHaveBeenCalledWith('home')
    expect(mocks.commandHandlers.get('tab.next')?.options?.enabled).toBe(true)
  })

  it('keeps the active feature until detach succeeds and chooses the minimal home as survivor', () => {
    mocks.tabs = [...mocks.tabs, { id: 'notes', title: 'Notes', url: '/app/notes', type: 'route', isDormant: false }]
    mocks.activeTabId = 'notes'
    const returnHome = vi.fn()
    render(
      <AppShell
        minimalMode={{ isHome: false, homeTabId: 'home', returnHome }}
        minimalToolbar={(detach) => (
          <button type="button" onClick={() => detach('notes')}>
            Detach
          </button>
        )}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Detach' }))
    expect(mocks.detachTab).toHaveBeenCalledWith('notes', 'home')
    expect(mocks.setActiveTab).not.toHaveBeenCalled()
    expect(returnHome).not.toHaveBeenCalled()
  })

  it('returns through all settings before leaving the minimal overview', () => {
    const shell = <AppShell minimalMode={{ isHome: false, returnHome: vi.fn() }} />
    const { rerender } = render(shell)
    const visit = (url: string) => {
      mocks.tabs = [
        ...mocks.tabs.slice(0, 1),
        { id: 'settings', title: 'Settings', url, type: 'route', isDormant: false }
      ]
      mocks.activeTabId = 'settings'
      rerender(<AppShell minimalMode={{ isHome: false, returnHome: vi.fn() }} />)
    }
    const opened: string[] = []
    const track = (event: Event) => {
      event.preventDefault()
      opened.push((event as OpenMainRouteEvent).detail.path)
    }
    window.addEventListener(OPEN_MAIN_ROUTE_EVENT, track)
    try {
      visit('/settings')
      visit('/settings/search')
      visit('/settings/general')
      mocks.commandHandlers.get('tab.close')?.handler()
      expect(opened).toEqual(['/settings/search'])
      visit('/settings/search')
      mocks.commandHandlers.get('tab.close')?.handler()
      expect(opened).toEqual(['/settings/search', '/settings'])
    } finally {
      window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, track)
    }
  })

  it('returns from a directly opened settings detail to the previous workspace tab', () => {
    const notes = { id: 'notes', type: 'route' as const, url: '/app/notes', title: 'Notes', isDormant: false }
    const settings = {
      id: 'settings',
      type: 'route' as const,
      url: '/settings/local-agents',
      title: 'Settings',
      isDormant: false
    }
    const returnHome = vi.fn()
    const shell = () => (
      <AppShell
        minimalMode={{ isHome: false, returnHome }}
        minimalToolbar={(_, goBack) => (
          <button type="button" onClick={goBack}>
            Back
          </button>
        )}
      />
    )
    mocks.tabs = [...mocks.tabs, notes, settings]
    mocks.activeTabId = notes.id
    const { rerender } = render(shell())
    mocks.activeTabId = settings.id
    rerender(shell())
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(mocks.setActiveTab).toHaveBeenCalledWith(notes.id)
    mocks.setActiveTab.mockClear()
    mocks.commandHandlers.get('tab.close')?.handler()
    expect(mocks.setActiveTab).toHaveBeenCalledWith(notes.id)
    expect(returnHome).not.toHaveBeenCalled()
  })

  it('returns to the settings overview when the detail was opened from there', () => {
    const settings = { id: 'settings', type: 'route' as const, url: '/settings', title: 'Settings', isDormant: false }
    const returnHome = vi.fn()
    const shell = () => (
      <AppShell
        minimalMode={{ isHome: false, returnHome }}
        minimalToolbar={(_, goBack) => (
          <button type="button" onClick={goBack}>
            Back
          </button>
        )}
      />
    )
    mocks.tabs = [...mocks.tabs, settings]
    mocks.activeTabId = settings.id
    const { rerender } = render(shell())
    mocks.tabs = mocks.tabs.map((tab) => (tab.id === settings.id ? { ...tab, url: '/settings/provider' } : tab))
    rerender(shell())
    const opened: string[] = []
    const trackRoute = (event: Event) => {
      event.preventDefault()
      opened.push((event as OpenMainRouteEvent).detail.path)
    }
    window.addEventListener(OPEN_MAIN_ROUTE_EVENT, trackRoute)
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Back' }))
      expect(opened).toEqual(['/settings'])
      expect(returnHome).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, trackRoute)
    }
  })

  it('closes the active tab from the tab-close shortcut', () => {
    mocks.platformState.isMac = true
    mocks.tabs = [...mocks.tabs, { id: 'tab2', isDormant: false, title: 'Tab 2', type: 'route', url: '/app/files' }]
    mocks.activeTabId = 'tab2'

    render(<AppShell />)
    mocks.commandHandlers.get('tab.close')?.handler()

    expect(mocks.closeTab).toHaveBeenCalledWith('tab2')
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('window.close')
  })

  it('protects the minimal home when it is the only remaining tab', () => {
    const returnHome = vi.fn()
    render(<AppShell minimalMode={{ isHome: true, returnHome }} />)
    mocks.commandHandlers.get('tab.close')?.handler()

    expect(mocks.closeTab).not.toHaveBeenCalled()
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('window.close')
    expect(returnHome).not.toHaveBeenCalled()
  })

  it('closes the main window from the shortcut when the last tab is open on macOS', () => {
    mocks.platformState.isMac = true

    render(<AppShell />)
    mocks.commandHandlers.get('tab.close')?.handler()

    expect(mocks.ipcRequest).toHaveBeenCalledWith('window.close')
    expect(mocks.closeTab).not.toHaveBeenCalled()
  })

  it('keeps the Launchpad fallback when the last tab is closed by the shortcut off macOS', () => {
    render(<AppShell />)
    mocks.commandHandlers.get('tab.close')?.handler()

    expect(mocks.closeTab).toHaveBeenCalledWith('home')
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('window.close')
  })

  it('keeps the last-tab close via the tab bar on the empty-state fallback on macOS', () => {
    mocks.platformState.isMac = true

    render(<AppShell />)
    const closeTab = mocks.tabBarProps?.closeTab as ((id: string) => void) | undefined
    closeTab?.('home')

    expect(mocks.closeTab).toHaveBeenCalledWith('home')
    expect(mocks.ipcRequest).not.toHaveBeenCalledWith('window.close')
  })

  it('leaves the tab-close key unconsumed when no tab is active', () => {
    mocks.activeTabId = 'missing'
    render(<ShellWithCommands />)
    expect(pressShellCommand('w')).toBe(false)
    expect(mocks.closeTab).not.toHaveBeenCalled()
  })
})

describe('window file drops', () => {
  const originalGetPathForFile = window.api.file.getPathForFile
  const getPathForFile = vi.fn<(file: File) => string>()

  function transfer(files: File[], items: unknown[] = [], types = ['Files']) {
    return { files, items, types, dropEffect: 'copy' }
  }

  function dispatch(target: EventTarget, type: string, dataTransfer: object) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer })
    act(() => {
      target.dispatchEvent(event)
    })
    return event
  }

  function setup(path = '/docs/notes.md') {
    window.api.file.getPathForFile = getPathForFile
    getPathForFile.mockReturnValue(path)
    const view = render(<AppShell />)
    return { ...view, target: screen.getByTestId('tab-router'), file: new File([''], 'notes.md') }
  }

  afterEach(() => {
    window.api.file.getPathForFile = originalGetPathForFile
    getPathForFile.mockReset()
  })

  it.each(['/docs/README.md', '/docs/notes.markdown', '/docs/component.mdx', '/docs/大 写 #?.MD'])(
    'opens an unclaimed Markdown drop for %s',
    (path) => {
      const { target, file } = setup(path)
      const event = dispatch(target, 'drop', transfer([file]))
      expect(event.defaultPrevented).toBe(true)
      expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith(`/app/file-preview?${new URLSearchParams({ path })}`, {
        title: path.split('/').at(-1),
        metadata: { filePreviewRefreshKey: 0 }
      })
    }
  )

  it.each(['preventDefault', 'stopPropagation'] as const)('respects descendant %s', (method) => {
    const { target, file } = setup()
    target.addEventListener('drop', (event) => event[method](), { once: true })
    const event = dispatch(target, 'drop', transfer([file]))
    expect(event.defaultPrevented).toBe(method === 'preventDefault')
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it('respects a same-document portal drop owner outside the React root container', () => {
    const { container, file, rerender } = setup()
    const onDrop = vi.fn((event: DragEvent<HTMLDivElement>) => event.preventDefault())
    rerender(
      <>
        <AppShell />
        {createPortal(<div data-testid="portal-drop-owner" onDrop={onDrop} />, document.body)}
      </>
    )

    const target = screen.getByTestId('portal-drop-owner')
    expect(document.body).toContainElement(target)
    expect(container).not.toContainElement(target)
    dispatch(target, 'drop', transfer([file]))

    expect(onDrop).toHaveBeenCalledTimes(1)
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it('respects a real useDrag consumer as the drop owner', () => {
    const { file, rerender } = setup()
    const onDrop = vi.fn()
    function DragConsumer() {
      const { handleDragOver, handleDrop } = useDrag<HTMLDivElement>((event) => onDrop(event.dataTransfer))
      return <div data-testid="drag-consumer" onDragOver={handleDragOver} onDrop={handleDrop} />
    }
    rerender(
      <>
        <AppShell />
        <DragConsumer />
      </>
    )

    const dataTransfer = transfer([file])
    dispatch(screen.getByTestId('drag-consumer'), 'drop', dataTransfer)

    expect(onDrop).toHaveBeenCalledExactlyOnceWith(dataTransfer)
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it('rejects multiple files, unsupported and invalid paths, and non-file payloads', () => {
    const { target, file } = setup()
    const other = new File([''], 'other.txt')
    dispatch(target, 'drop', transfer([file, file]))
    dispatch(target, 'drop', transfer([file, other]))
    for (const path of ['/docs/notes.txt', '', 'relative.md']) {
      getPathForFile.mockReturnValue(path)
      expect(dispatch(target, 'drop', transfer([file])).defaultPrevented).toBe(false)
    }
    dispatch(target, 'drop', transfer([], [], ['text/plain', 'text/uri-list']))
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it('rejects directory entries and accepts FileList-only transfers', () => {
    const { target, file } = setup()
    const directory = { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) }
    expect(dispatch(target, 'drop', transfer([file], [directory])).defaultPrevented).toBe(false)
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(dispatch(target, 'drop', transfer([file])).defaultPrevented).toBe(true)
    expect(mocks.openTab).toHaveBeenCalledTimes(1)
  })

  it('cancels file dragover but preserves text dragover and its drop effect', () => {
    const { target } = setup()
    expect(dispatch(target, 'dragover', transfer([])).defaultPrevented).toBe(true)
    const text = transfer([], [], ['text/plain'])
    expect(dispatch(target, 'dragover', text).defaultPrevented).toBe(false)
    expect(text.dropEffect).toBe('copy')
  })

  it('removes listeners on unmount and registers exactly once on remount', () => {
    const { file, unmount } = setup()
    unmount()
    dispatch(window, 'drop', transfer([file]))
    expect(mocks.openTab).not.toHaveBeenCalled()
    render(<AppShell />)
    dispatch(screen.getByTestId('tab-router'), 'drop', transfer([file]))
    expect(mocks.openTab).toHaveBeenCalledTimes(1)
  })
})

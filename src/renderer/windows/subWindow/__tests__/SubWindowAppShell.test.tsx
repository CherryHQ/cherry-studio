// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SubWindowInitData } from '@shared/types/subWindow'

type ShellTab = {
  id: string
  type: 'route'
  url: string
  title: string
}

const defaultTabs: ShellTab[] = [{ id: 'home', type: 'route', url: '/home', title: 'Home' }]
const openTab = vi.fn()
const closeTab = vi.fn()
const commandHandlers = new Map<string, () => void>()
const ipcListeners = new Map<string, (value: boolean) => void>()
let ipcRequest: ReturnType<typeof vi.fn> = vi.fn()

async function renderSubWindowAppShell({
  init = null,
  isMac = false,
  minimal = false,
  tabs = defaultTabs
}: {
  init?: SubWindowInitData | null
  isMac?: boolean
  minimal?: boolean
  tabs?: ShellTab[]
} = {}) {
  vi.resetModules()
  vi.doMock('@data/hooks/usePreference', () => ({ usePreference: () => [minimal ? 'minimal' : 'efficiency'] }))
  vi.doMock('@renderer/utils/platform', () => ({ isMac, isWin: false, isLinux: false }))
  vi.doMock('@renderer/ipc', () => {
    ipcRequest = vi.fn(() => new Promise<boolean>(() => {}))
    return {
      ipcApi: { request: ipcRequest },
      useIpcOn: (event: string, handler: (value: boolean) => void) => {
        ipcListeners.set(event, handler)
      }
    }
  })
  vi.doMock('@renderer/hooks/useWindowInitData', () => ({
    useWindowInitData: () => init
  }))
  vi.doMock('@renderer/hooks/command', () => ({
    useCommandHandler: (command: string, handler: () => void) => {
      commandHandlers.set(command, handler)
    }
  }))
  vi.doMock('@renderer/hooks/tab', async () => {
    const actual = await vi.importActual<Record<string, unknown>>('@renderer/hooks/tab')
    return {
      ...(actual as object),
      useTabs: () => ({
        tabs,
        activeTabId: 'home',
        setActiveTab: vi.fn(),
        closeTab,
        closeTabs: vi.fn(),
        updateTab: vi.fn(),
        addTab: vi.fn(),
        reorderTabs: vi.fn(),
        openTab,
        attachTab: openTab,
        pinTab: vi.fn(),
        unpinTab: vi.fn()
      })
    }
  })
  vi.doMock('@renderer/utils/routeTitle', () => ({
    getDefaultRouteTitle: (url: string) => url,
    isPageTitledRoute: () => false
  }))
  vi.doMock('@renderer/components/chat/shell/WindowFrameContext', () => ({
    WindowFrameProvider: ({ children }: { children: ReactNode }) => <>{children}</>
  }))
  vi.doMock('@renderer/components/layout/SubWindowControls', () => ({
    SubWindowControls: () => <div data-testid="sub-window-controls" />
  }))
  vi.doMock('@renderer/components/layout/SubWindowTitle', () => ({
    SubWindowTitle: () => <div data-testid="sub-window-title" />
  }))
  vi.doMock('@renderer/components/WindowControls', () => ({
    WINDOW_CONTROLS_OVERLAY_WIDTH: '0px'
  }))
  vi.doMock('../SubWindowTitleBar', () => ({
    SubWindowTitleBar: ({ isFullscreen }: { isFullscreen: boolean }) => (
      <header data-testid="sub-window-title-bar" data-fullscreen={String(isFullscreen)} />
    )
  }))
  vi.doMock('@renderer/components/layout/TabRouter', async () => {
    const { useMinimalMode, useIsMinimalHome } = await import('@renderer/hooks/useMinimalMode')
    const { useSidebarAvailable } = await import('@renderer/hooks/useSidebarAvailable')
    const { TabIdContext } = await import('@renderer/hooks/tab')
    function Page() {
      return (
        <section
          data-testid="tab-router"
          data-minimal={!!useMinimalMode()?.enabled}
          data-home={useIsMinimalHome()}
          data-sidebar={useSidebarAvailable()}
        />
      )
    }
    return {
      TabRouter: () => (
        <TabIdContext value="home">
          <Page />
        </TabIdContext>
      )
    }
  })
  vi.doMock('@renderer/components/MiniApp/MiniAppTabsPool', () => ({
    default: () => <div data-testid="mini-app-pool" />
  }))
  vi.doMock('@renderer/components/ResourceViewSourceProvider', () => ({
    ResourceViewSourceProvider: ({ children }: { children: ReactNode }) => (
      <div data-testid="resource-view-source-provider">{children}</div>
    )
  }))

  const { SubWindowAppShell } = await import('../SubWindowAppShell')
  render(<SubWindowAppShell />)
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.resetModules()
  commandHandlers.clear()
  ipcListeners.clear()
  ipcRequest = vi.fn()
})

describe('SubWindowAppShell', () => {
  it.each([
    { url: '/app/agents?sessionId=s1', minimal: true, home: true },
    { url: '/settings/archive', minimal: true, home: false },
    { url: '/app/agents?sessionId=s1', minimal: false, home: false }
  ])('inherits minimal=$minimal for $url', async ({ url, minimal, home }) => {
    await renderSubWindowAppShell({ minimal, tabs: [{ ...defaultTabs[0], url }] })
    const page = document.querySelector('[data-testid="tab-router"]')
    expect(page).toHaveAttribute('data-minimal', String(minimal))
    expect(page).toHaveAttribute('data-home', String(home))
    expect(page).toHaveAttribute('data-sidebar', String(!minimal))
  })

  it('opens the detached tab from WindowManager init data', async () => {
    await renderSubWindowAppShell({
      init: {
        tabId: 'detached-tab',
        url: '/app/chat?topicId=topic-1',
        title: 'Detached topic',
        icon: '🍒',
        isPinned: true
      }
    })

    await waitFor(() => {
      expect(openTab).toHaveBeenCalledWith({
        url: '/app/chat?topicId=topic-1',
        id: 'detached-tab',
        title: 'Detached topic',
        icon: '🍒',
        type: 'route',
        isPinned: true,
        metadata: undefined
      })
    })
    expect(openTab).toHaveBeenCalledOnce()
  })

  it('closes the detached window from the tab-close shortcut', async () => {
    await renderSubWindowAppShell()

    commandHandlers.get('tab.close')?.()

    expect(ipcRequest).toHaveBeenCalledWith('window.close')
  })
})

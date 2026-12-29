// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Tab } from '@shared/data/cache/cacheValueTypes'

const mocks = vi.hoisted(() => ({
  openTab: vi.fn(),
  setActiveTab: vi.fn(),
  updateTab: vi.fn(),
  attachTab: vi.fn(),
  closeTabs: vi.fn(),
  activeTabId: 'legacy',
  tabs: [] as Tab[],
  initData: null as
    | { kind: 'navigation'; to: string; requestId: number }
    | { kind: 'tab-attach'; tab: { id: string }; requestId: number }
    | null,
  ipcListeners: new Map<string, (payload: unknown) => void>(),
  ipcRequest: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest },
  useIpcOn: (event: string, handler: (payload: unknown) => void) => {
    mocks.ipcListeners.set(event, handler)
  }
}))

vi.mock('@renderer/i18n/resolver', () => ({
  default: {
    t: (key: string) => key
  }
}))

vi.mock('@renderer/hooks/useWindowInitData', () => ({
  useWindowInitData: () => mocks.initData
}))

vi.mock('../useTabs', () => ({
  useTabs: () => ({
    tabs: mocks.tabs,
    openTab: mocks.openTab,
    setActiveTab: mocks.setActiveTab,
    updateTab: mocks.updateTab,
    attachTab: mocks.attachTab,
    closeTabs: mocks.closeTabs,
    activeTabId: mocks.activeTabId
  })
}))

import { OPEN_MAIN_ROUTE_EVENT } from '@renderer/services/mainWindowNavigation'

import { useMainWindowNavigation } from '../useMainWindowNavigation'

function MainWindowNavigationHarness() {
  useMainWindowNavigation()
  return null
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  mocks.tabs = []
  mocks.activeTabId = 'legacy'
  mocks.initData = null
  mocks.ipcListeners.clear()
})

describe('scheduled task navigation', () => {
  const tasks = '/app/scheduled-tasks'
  const legacy = '/settings/scheduled-tasks'
  const ordinary: Tab = { id: 'tasks', type: 'route', title: 'Tasks', url: tasks }
  const pin: Tab = { ...ordinary, id: 'pin', isPinned: true, url: tasks + '?taskId=A&runId=r1' }
  const settings: Tab = { id: 'settings', type: 'route', title: 'Settings', url: '/settings/provider' }

  function navigate(to: string) {
    mocks.ipcListeners.get('navigation.open_route_requested')!({ to })
    expect(mocks.closeTabs).not.toHaveBeenCalled()
  }

  function expectTarget(url: string, taskId: string, runId?: string) {
    const route = new URL(url, 'https://example.org')
    expect(route.pathname).toBe(tasks)
    expect(Object.fromEntries(route.searchParams)).toEqual(runId ? { taskId, runId } : { taskId })
  }

  it('reuses one tab across repeated notifications, run changes and a task without a run', () => {
    mocks.tabs = [ordinary]
    const { rerender } = render(<MainWindowNavigationHarness />)
    function activate(path: string, taskId: string, runId?: string) {
      navigate(legacy + path)
      expect(mocks.openTab).not.toHaveBeenCalled()
      expect(mocks.setActiveTab).toHaveBeenCalledExactlyOnceWith(ordinary.id)
      mocks.activeTabId = mocks.setActiveTab.mock.calls[0][0]
      mocks.tabs = [{ ...mocks.tabs[0], ...mocks.updateTab.mock.lastCall?.[1] }]
      expectTarget(mocks.tabs[0].url, taskId, runId)
      vi.clearAllMocks()
      rerender(<MainWindowNavigationHarness />)
    }
    for (let i = 0; i < 3; i++) activate('/A?runId=r1', 'A', 'r1')
    activate('/A?runId=r2', 'A', 'r2')
    activate('/B%2F%2520?runId=r%2B3&notificationId=old', 'B/%20', 'r+3')
    activate('/B%2F%2520', 'B/%20')
  })

  it.each([
    [tasks + '?runId=r1&notificationId=old&taskId=A', '/A?runId=r1'],
    [legacy + '/A?runId=r1', '/A?runId=r1'],
    [tasks + '?taskId=A', '/A']
  ])('only focuses a matching pin at %s even with an active ordinary tab', (url, detail) => {
    mocks.tabs = [{ ...pin, url }, ordinary]
    mocks.activeTabId = ordinary.id
    render(<MainWindowNavigationHarness />)
    navigate(legacy + detail)
    expect(mocks.setActiveTab).toHaveBeenCalledExactlyOnceWith(pin.id)
    expect(mocks.updateTab).not.toHaveBeenCalled()
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it.each([
    [pin.url, 'B', 'r1'],
    [pin.url, 'A', 'r2'],
    [pin.url, 'A', undefined],
    [tasks + '?taskId=A', 'A', 'r1'],
    [legacy + '/A?runId=r1', 'B', 'r1']
  ] as const)('protects active pin %s when targeting %s with run %s', (url, taskId, runId) => {
    mocks.tabs = [{ ...pin, url }, ordinary]
    mocks.activeTabId = pin.id
    render(<MainWindowNavigationHarness />)
    navigate(legacy + '/' + taskId + (runId ? '?runId=' + runId : ''))
    expect(mocks.updateTab).toHaveBeenCalledExactlyOnceWith(ordinary.id, expect.anything())
    expectTarget(mocks.updateTab.mock.calls[0][1].url, taskId, runId)
    expect(mocks.setActiveTab).toHaveBeenCalledExactlyOnceWith(ordinary.id)
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it.each([pin, { ...settings, isPinned: true }])('opens one ordinary tab beside $url and reuses it', (pinned) => {
    mocks.tabs = [pinned]
    mocks.activeTabId = pinned.id
    const { rerender } = render(<MainWindowNavigationHarness />)
    navigate(legacy + '/B?runId=r3')
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith(expect.any(String))
    const url = mocks.openTab.mock.calls[0][0]
    expectTarget(url, 'B', 'r3')
    expect(mocks.updateTab).not.toHaveBeenCalled()
    mocks.tabs = [pinned, { ...ordinary, url }]
    mocks.activeTabId = ordinary.id
    rerender(<MainWindowNavigationHarness />)
    navigate(legacy + '/B?runId=r3')
    expect(mocks.setActiveTab).toHaveBeenCalledExactlyOnceWith(ordinary.id)
    expect(mocks.openTab).toHaveBeenCalledTimes(1)
    expect(mocks.updateTab).not.toHaveBeenCalled()
  })

  it.each([legacy + '/A', legacy, legacy + '/'])('converts dormant %s without taking over Settings', (url) => {
    mocks.tabs = [settings, { ...settings, id: 'old', url, icon: 'settings', isDormant: true }]
    mocks.activeTabId = settings.id
    render(<MainWindowNavigationHarness />)
    navigate(legacy + '/B?runId=%20')
    expect(mocks.updateTab).toHaveBeenCalledExactlyOnceWith(
      'old',
      expect.objectContaining({
        title: 'settings.scheduledTasks.title',
        icon: undefined
      })
    )
    expectTarget(mocks.updateTab.mock.calls[0][1].url, 'B')
    expect(mocks.setActiveTab).toHaveBeenCalledExactlyOnceWith('old')
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it.each([
    ['tasks', 'tasks'],
    ['settings', 'other']
  ])('selects the active or first eligible task tab with %s active', (active, expected) => {
    mocks.tabs = [settings, { ...ordinary, id: 'web', type: 'webview' }, { ...ordinary, id: 'other' }, ordinary]
    mocks.activeTabId = active
    render(<MainWindowNavigationHarness />)
    navigate(legacy + '/B')
    expect(mocks.updateTab).toHaveBeenCalledExactlyOnceWith(expected, expect.anything())
    expectTarget(mocks.updateTab.mock.calls[0][1].url, 'B')
    expect(mocks.setActiveTab).toHaveBeenCalledExactlyOnceWith(expected)
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it('leaves ordinary canonical task links to default tab opening', () => {
    mocks.tabs = [ordinary]
    render(<MainWindowNavigationHarness />)
    navigate(pin.url)
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith(pin.url)
    expect(mocks.updateTab).not.toHaveBeenCalled()
  })

  it.each([legacy, legacy + '/', legacy + '-other/A', legacy + '/A/extra', legacy + '/%ZZ'])(
    'keeps %s on the Settings path',
    (to) => {
      mocks.tabs = [ordinary, settings]
      render(<MainWindowNavigationHarness />)
      navigate(to)
      expect(mocks.updateTab).toHaveBeenCalledExactlyOnceWith(settings.id, expect.objectContaining({ url: to }))
    }
  )
})

describe('useMainWindowNavigation', () => {
  it('reuses a pending settings tab while restoring CodeMate and receiving another link', () => {
    mocks.tabs = [{ id: 'legacy', type: 'route', url: '/app/code?id=cursor', title: 'CodeMate' }]
    mocks.openTab.mockReturnValue('settings-new')
    const { rerender } = render(<MainWindowNavigationHarness />)
    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
        cancelable: true,
        detail: { path: '/app/code?tool=pi' }
      })
    )
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('/settings/local-agents?id=cursor', {
      title: 'settings.title'
    })
    mocks.tabs = [
      ...mocks.tabs,
      { id: 'settings-new', type: 'route', url: '/settings/local-agents?id=cursor', title: 'Settings' }
    ]
    mocks.activeTabId = 'settings-new'
    rerender(<MainWindowNavigationHarness />)
    expect(mocks.updateTab).toHaveBeenCalledWith(
      'settings-new',
      expect.objectContaining({ url: '/settings/local-agents?tool=pi' })
    )
    expect(mocks.closeTabs).toHaveBeenCalledWith(['legacy'], 'settings-new')
  })

  it('closes restored CodeMate tabs and keeps the current settings tab', () => {
    mocks.tabs = [
      { id: 'legacy', type: 'route', url: '/app/code?id=cursor', title: 'CodeMate' },
      { id: 'old-tool', type: 'route', url: '/app/code?tool=pi', title: 'Pi' },
      { id: 'settings', type: 'route', url: '/settings/provider', title: 'Settings' }
    ]
    render(<MainWindowNavigationHarness />)
    expect(mocks.updateTab).toHaveBeenCalledWith(
      'settings',
      expect.objectContaining({ url: '/settings/local-agents?id=cursor' })
    )
    expect(mocks.closeTabs).toHaveBeenCalledWith(['legacy', 'old-tool'], 'settings')
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it.each(['', '?id=cursor', '?tool=openai-codex'])(
    'redirects legacy CodeMate requests into existing settings: %s',
    (search) => {
      mocks.tabs = [{ id: 'settings', type: 'route', url: '/settings/provider', title: 'Settings' }]
      render(<MainWindowNavigationHarness />)
      window.dispatchEvent(
        new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
          cancelable: true,
          detail: { path: '/app/code' + search }
        })
      )
      expect(mocks.openTab).not.toHaveBeenCalled()
      expect(mocks.updateTab).toHaveBeenCalledWith(
        'settings',
        expect.objectContaining({ url: '/settings/local-agents' + search })
      )
      expect(mocks.setActiveTab).toHaveBeenCalledWith('settings')
    }
  )

  it('retargets the existing Notes tab instead of opening another editor', () => {
    mocks.tabs = [{ id: 'notes-1', type: 'route', url: '/app/notes', title: 'Notes' }]
    render(<MainWindowNavigationHarness />)
    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
        cancelable: true,
        detail: { path: '/app/notes?notePath=%2Fnotes%2FTopic.md' }
      })
    )
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.updateTab).toHaveBeenCalledWith('notes-1', { url: '/app/notes?notePath=%2Fnotes%2FTopic.md' })
    expect(mocks.setActiveTab).toHaveBeenCalledWith('notes-1')
  })

  it.each(['/app/knowledge', '/app/chat', '/app/agents'])(
    'activates the open tab for a bare %s request instead of opening another',
    (path) => {
      mocks.tabs = [
        { id: 'other-1', type: 'route', url: '/app/notes', title: 'Notes' },
        { id: 'route-1', type: 'route', url: `${path}?x=abc`, title: 'Page' }
      ]
      render(<MainWindowNavigationHarness />)

      window.dispatchEvent(new CustomEvent(OPEN_MAIN_ROUTE_EVENT, { detail: { path } }))

      expect(mocks.setActiveTab).toHaveBeenCalledWith('route-1')
      expect(mocks.openTab).not.toHaveBeenCalled()
      // The tab keeps the entity it is already showing.
      expect(mocks.updateTab).not.toHaveBeenCalled()
    }
  )

  it('opens a Knowledge tab for a bare request when none is open, and still opens distinct entity URLs', () => {
    mocks.tabs = [{ id: 'knowledge-1', type: 'route', url: '/app/knowledge?baseId=a', title: 'Knowledge' }]
    render(<MainWindowNavigationHarness />)

    window.dispatchEvent(new CustomEvent(OPEN_MAIN_ROUTE_EVENT, { detail: { path: '/app/knowledge?baseId=b' } }))
    expect(mocks.openTab).toHaveBeenCalledWith('/app/knowledge?baseId=b')

    mocks.tabs = []
    mocks.openTab.mockClear()
    cleanup()
    render(<MainWindowNavigationHarness />)
    window.dispatchEvent(new CustomEvent(OPEN_MAIN_ROUTE_EVENT, { detail: { path: '/app/knowledge' } }))
    expect(mocks.openTab).toHaveBeenCalledWith('/app/knowledge')
  })

  it('keeps consecutive saved-note requests in one newly opened Notes tab', () => {
    mocks.openTab.mockReturnValue('notes-new')
    render(<MainWindowNavigationHarness />)
    for (const name of ['first', 'second']) {
      window.dispatchEvent(
        new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
          cancelable: true,
          detail: { path: `/app/notes?notePath=%2Fnotes%2F${name}.md` }
        })
      )
    }
    expect(mocks.openTab).toHaveBeenCalledTimes(1)
    expect(mocks.updateTab).toHaveBeenCalledWith('notes-new', { url: '/app/notes?notePath=%2Fnotes%2Fsecond.md' })
    expect(mocks.setActiveTab).toHaveBeenCalledWith('notes-new')
  })
  it('announces readiness after mounting the navigation listeners', () => {
    render(<MainWindowNavigationHarness />)

    expect(mocks.ipcListeners.has('navigation.open_route_requested')).toBe(true)
    expect(mocks.ipcRequest).toHaveBeenCalledWith('navigation.protocol_dispatch_ready')
  })

  it('opens a settings tab for renderer settings-tab events', () => {
    render(<MainWindowNavigationHarness />)

    const event = new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
      cancelable: true,
      detail: { path: '/settings/provider?id=openai' }
    })
    window.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(mocks.openTab).toHaveBeenCalledWith('/settings/provider?id=openai', { title: 'settings.title' })
  })

  it('reuses the existing settings tab for another settings path', () => {
    mocks.tabs = [{ id: 'settings-1', type: 'route', url: '/settings/provider', title: 'settings.title' }]
    render(<MainWindowNavigationHarness />)

    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
        cancelable: true,
        detail: { path: '/settings/about' }
      })
    )

    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.updateTab).toHaveBeenCalledWith('settings-1', {
      url: '/settings/about',
      title: 'settings.title',
      lastAccessTime: expect.any(Number)
    })
    expect(mocks.setActiveTab).toHaveBeenCalledWith('settings-1')
  })

  it('does not create duplicate settings tabs for consecutive open requests before tabs refresh', () => {
    mocks.openTab.mockReturnValue('settings-1')
    const { rerender } = render(<MainWindowNavigationHarness />)

    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
        cancelable: true,
        detail: { path: '/settings/provider' }
      })
    )
    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
        cancelable: true,
        detail: { path: '/settings/about' }
      })
    )

    expect(mocks.openTab).toHaveBeenCalledTimes(1)
    expect(mocks.openTab).toHaveBeenCalledWith('/settings/provider', { title: 'settings.title' })

    mocks.tabs = [{ id: 'settings-1', type: 'route', url: '/settings/provider', title: 'settings.title' }]
    rerender(<MainWindowNavigationHarness />)

    expect(mocks.updateTab).toHaveBeenCalledWith('settings-1', {
      url: '/settings/about',
      title: 'settings.title',
      lastAccessTime: expect.any(Number)
    })
    expect(mocks.setActiveTab).toHaveBeenCalledWith('settings-1')
  })

  it('acknowledges main-window init data so it is not replayed after remount', () => {
    mocks.initData = { kind: 'navigation', to: '/settings/about', requestId: 1 }
    mocks.ipcRequest.mockImplementation((channel: string) => {
      if (channel === 'navigation.ack_open_route') mocks.initData = null
    })
    const { unmount } = render(<MainWindowNavigationHarness />)

    expect(mocks.openTab).toHaveBeenCalledWith('/settings/about', { title: 'settings.title' })
    expect(mocks.ipcRequest).toHaveBeenCalledWith('navigation.ack_open_route', { requestId: 1 })

    unmount()
    render(<MainWindowNavigationHarness />)
    expect(mocks.openTab).toHaveBeenCalledTimes(1)
  })

  it('opens a regular tab for non-settings navigation init data', () => {
    mocks.initData = { kind: 'navigation', to: '/agents', requestId: 1 }
    render(<MainWindowNavigationHarness />)

    expect(mocks.openTab).toHaveBeenCalledWith('/agents')
  })

  it('re-attaches a tab from tab-attach init data and acknowledges it', () => {
    const tab = { id: 'tab-detached', type: 'route', url: '/app/chat', title: 'Chat' }
    mocks.initData = { kind: 'tab-attach', tab, requestId: 1 }
    render(<MainWindowNavigationHarness />)

    expect(mocks.attachTab).toHaveBeenCalledWith(tab)
    expect(mocks.ipcRequest).toHaveBeenCalledWith('navigation.ack_open_route', { requestId: 1 })
  })

  it('does not re-attach the same tab-attach init data on re-render', () => {
    const tab = { id: 'tab-detached', type: 'route', url: '/app/chat', title: 'Chat' }
    mocks.initData = { kind: 'tab-attach', tab, requestId: 1 }
    const { rerender } = render(<MainWindowNavigationHarness />)

    expect(mocks.attachTab).toHaveBeenCalledTimes(1)

    rerender(<MainWindowNavigationHarness />)
    expect(mocks.attachTab).toHaveBeenCalledTimes(1)
  })

  it('opens a regular tab when a non-settings open_route_requested event arrives', () => {
    render(<MainWindowNavigationHarness />)

    mocks.ipcListeners.get('navigation.open_route_requested')?.({ to: '/knowledge' })

    expect(mocks.openTab).toHaveBeenCalledWith('/knowledge')
  })

  it('routes a settings path from the open_route_requested event through the settings singleton', () => {
    mocks.tabs = [{ id: 'settings-1', type: 'route', url: '/settings/provider', title: 'settings.title' }]
    render(<MainWindowNavigationHarness />)

    mocks.ipcListeners.get('navigation.open_route_requested')?.({ to: '/settings/about' })

    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.updateTab).toHaveBeenCalledWith('settings-1', {
      url: '/settings/about',
      title: 'settings.title',
      lastAccessTime: expect.any(Number)
    })
    expect(mocks.setActiveTab).toHaveBeenCalledWith('settings-1')
  })

  it('opens settings again when init data request id changes', () => {
    const { rerender } = render(<MainWindowNavigationHarness />)

    mocks.initData = { kind: 'navigation', to: '/settings/provider', requestId: 1 }
    rerender(<MainWindowNavigationHarness />)

    mocks.tabs = [{ id: 'settings-1', type: 'route', url: '/settings/provider', title: 'settings.title' }]
    mocks.initData = { kind: 'navigation', to: '/settings/about', requestId: 2 }
    rerender(<MainWindowNavigationHarness />)

    expect(mocks.openTab).toHaveBeenCalledWith('/settings/provider', { title: 'settings.title' })
    expect(mocks.updateTab).toHaveBeenCalledWith('settings-1', {
      url: '/settings/about',
      title: 'settings.title',
      lastAccessTime: expect.any(Number)
    })
  })

  it('does not replay the same init data request when tabs change', () => {
    mocks.initData = { kind: 'navigation', to: '/settings/provider', requestId: 1 }
    const { rerender } = render(<MainWindowNavigationHarness />)

    expect(mocks.openTab).toHaveBeenCalledTimes(1)

    mocks.tabs = [{ id: 'settings-1', type: 'route', url: '/settings/provider', title: 'settings.title' }]
    rerender(<MainWindowNavigationHarness />)

    expect(mocks.openTab).toHaveBeenCalledTimes(1)
    expect(mocks.updateTab).not.toHaveBeenCalled()
    expect(mocks.setActiveTab).not.toHaveBeenCalled()
  })

  it('routes non-settings main-route event paths to a regular tab', () => {
    render(<MainWindowNavigationHarness />)

    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
        cancelable: true,
        detail: { path: '/agents' }
      })
    )

    expect(mocks.openTab).toHaveBeenCalledWith('/agents')
  })

  it('removes the main-route event bridge on unmount', () => {
    const { unmount } = render(<MainWindowNavigationHarness />)
    unmount()

    const event = new CustomEvent(OPEN_MAIN_ROUTE_EVENT, {
      cancelable: true,
      detail: { path: '/agents' }
    })
    window.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(false)
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it('reuses a single /app/marketplace tab and preserves sub-view on bare Extensions clicks', () => {
    mocks.tabs = [{ id: 'ext-1', type: 'route', url: '/app/marketplace/plugins', title: 'extensions.title' }]
    render(<MainWindowNavigationHarness />)

    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, { cancelable: true, detail: { path: '/app/marketplace' } })
    )
    expect(mocks.setActiveTab).toHaveBeenCalledWith('ext-1')
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.updateTab).not.toHaveBeenCalled()

    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, { cancelable: true, detail: { path: '/app/marketplace/mcp' } })
    )
    expect(mocks.openTab).not.toHaveBeenCalled()
    expect(mocks.updateTab).toHaveBeenCalledWith('ext-1', {
      url: '/app/marketplace/mcp',
      lastAccessTime: expect.any(Number)
    })
  })

  it('redirects legacy /settings/{mcp,skills,plugins} requests into the Extensions tab without touching Settings', () => {
    mocks.tabs = [{ id: 'settings-1', type: 'route', url: '/settings/provider', title: 'settings.title' }]
    mocks.openTab.mockReturnValue('ext-new')
    const { rerender } = render(<MainWindowNavigationHarness />)

    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, { cancelable: true, detail: { path: '/settings/mcp/servers' } })
    )
    expect(mocks.openTab).toHaveBeenCalledWith('/app/marketplace/mcp')
    expect(mocks.updateTab).not.toHaveBeenCalled()

    mocks.tabs = [
      ...mocks.tabs,
      { id: 'ext-new', type: 'route', url: '/app/marketplace/mcp', title: 'extensions.title' }
    ]
    rerender(<MainWindowNavigationHarness />)

    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, { cancelable: true, detail: { path: '/settings/skills/s1?scope=system' } })
    )
    expect(mocks.updateTab).toHaveBeenCalledWith('ext-new', {
      url: '/app/marketplace/skills/s1?scope=system',
      lastAccessTime: expect.any(Number)
    })

    window.dispatchEvent(
      new CustomEvent(OPEN_MAIN_ROUTE_EVENT, { cancelable: true, detail: { path: '/settings/plugins/p1' } })
    )
    expect(mocks.updateTab).toHaveBeenCalledWith('ext-new', {
      url: '/app/marketplace/plugins/p1',
      lastAccessTime: expect.any(Number)
    })
  })

  it('migrates persisted legacy /settings/mcp tabs on mount into /app/marketplace/*', () => {
    mocks.tabs = [{ id: 'ext-legacy', type: 'route', url: '/settings/mcp/servers', title: 'Settings' }]
    render(<MainWindowNavigationHarness />)

    expect(mocks.updateTab).toHaveBeenCalledWith('ext-legacy', {
      url: '/app/marketplace/mcp',
      title: 'extensions.title'
    })
  })
})

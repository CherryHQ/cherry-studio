import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { appSidebarPageSlot, defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { cacheService } from '@data/CacheService'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'

import Sidebar from '../Sidebar'

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useCache')

const openWorkspaceMock = vi.fn()

vi.mock('@renderer/hooks/tab', () => ({ useTabs: () => ({ activeTab: null, updateTab: vi.fn() }) }))
vi.mock('@renderer/hooks/useSidebarShortcuts', () => ({
  useSidebarShortcuts: () => ({ shortcuts: [], remove: vi.fn(), reorder: vi.fn() })
}))
vi.mock('../sidebarShortcuts', () => ({
  useSidebarNavigationSnapshot: () => ({ url: '/' }),
  useResolvedSidebarShortcuts: () => [],
  useSidebarActivationGateway: () => ({ openWorkspace: openWorkspaceMock }),
  useSidebarShortcutActivation: () => vi.fn(),
  useSidebarShortcutRegistry: () => ({ resolve: vi.fn() })
}))
vi.mock('../../UserAccountPanel', () => ({ UserAccountPanel: () => null }))
vi.mock('../../layout/ShellTabBarActions', () => ({
  AppUpdateButton: () => null
}))

beforeEach(() => {
  MockCacheUtils.resetMocks()
  openWorkspaceMock.mockReset()
})

afterEach(() => {
  fireEvent.mouseUp(document)
  document.documentElement.style.removeProperty('--sidebar-width')
})

describe('app Sidebar continuous resize', () => {
  it('updates the old 50px icon width and aligns the shell to 48px', () => {
    cacheService.setPersist('ui.sidebar.width', 50)

    render(<Sidebar />)

    expect(cacheService.getPersist('ui.sidebar.width')).toBe(48)
    expect(document.documentElement.style.getPropertyValue('--sidebar-width')).toBe('48px')
  })

  it('remembers the width before a drag that hides the sidebar', () => {
    cacheService.setPersist('ui.sidebar.width', 170)
    cacheService.setPersist('ui.sidebar.last_visible_width', 50)
    const { container } = render(<Sidebar />)
    const resizeHandle = container.querySelector<HTMLElement>('.cursor-col-resize')!

    fireEvent.mouseDown(resizeHandle, { clientX: 170 })
    fireEvent.mouseMove(document, { clientX: 35 })
    fireEvent.mouseMove(document, { clientX: 6 })
    fireEvent.mouseUp(document)

    expect(cacheService.getPersist('ui.sidebar.width')).toBe(0)
    expect(cacheService.getPersist('ui.sidebar.last_visible_width')).toBe(170)
  })

  it.each([
    {
      name: 'hidden through icon width',
      startWidth: 0,
      firstMove: 25,
      previewWidth: '48px'
    },
    { name: 'hidden through an intermediate preview', startWidth: 0, firstMove: 80, previewWidth: '80px' },
    { name: 'full through hidden width', startWidth: 170, firstMove: 10, previewWidth: '0px' }
  ])('continues dragging from $name until release', ({ startWidth, firstMove, previewWidth }) => {
    cacheService.setPersist('ui.sidebar.width', startWidth)
    const { container } = render(<Sidebar />)
    const resizeHandle = container.querySelector<HTMLElement>('.cursor-col-resize')!

    fireEvent.mouseDown(resizeHandle, { clientX: startWidth })
    fireEvent.mouseMove(document, { clientX: firstMove })

    // The shell width must follow the drag across hidden, icon, and preview layouts.
    expect(document.documentElement.style.getPropertyValue('--sidebar-width')).toBe(previewWidth)

    fireEvent.mouseMove(document, { clientX: 170 })
    expect(document.documentElement.style.getPropertyValue('--sidebar-width')).toBe('170px')

    fireEvent.mouseUp(document)
    expect(cacheService.getPersist('ui.sidebar.width')).toBe(170)

    fireEvent.mouseMove(document, { clientX: 240 })
    expect(document.documentElement.style.getPropertyValue('--sidebar-width')).toBe('170px')
    expect(cacheService.getPersist('ui.sidebar.width')).toBe(170)
  })
})

describe('app Sidebar plugin entries navigation', () => {
  it.each([
    { layoutName: 'full layout', width: 170 },
    { layoutName: 'icon layout', width: 48 }
  ])('opens registered plugin sidebar page on click and middle-click in $layoutName', ({ width }) => {
    cacheService.setPersist('ui.sidebar.width', width)
    const DummyIcon = () => null
    const DummyPage = () => null
    const registration = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.sidebar-nav',
        i18n: {
          resources: {
            'en-US': { 'sidebar.page_title': 'Fixture Page' }
          }
        },
        setup(ctx) {
          ctx.slots.register(appSidebarPageSlot, {
            id: 'inbox',
            titleKey: 'sidebar.page_title',
            icon: DummyIcon,
            component: DummyPage
          })
        }
      })
    )

    try {
      const { unmount } = render(<Sidebar />)
      const button = screen.getByTestId('plugin-sidebar-entry-fixture.sidebar-nav-inbox')

      fireEvent.click(button)
      expect(openWorkspaceMock).toHaveBeenCalledTimes(1)
      const [descriptor, mode] = openWorkspaceMock.mock.calls[0]
      expect(descriptor).toMatchObject({ url: '/app/plugins/fixture.sidebar-nav/inbox' })
      expect(descriptor.matchesCurrent('/app/plugins/fixture.sidebar-nav/inbox?tab=1')).toBe(true)
      expect(descriptor.matchesTab('/app/plugins/fixture.sidebar-nav/other')).toBe(false)
      expect(descriptor.matchesTab('https://cherry.local/app/plugins/fixture.sidebar-nav/inbox')).toBe(false)
      expect(mode).toBe('current')

      openWorkspaceMock.mockClear()
      fireEvent.mouseDown(button, { button: 1 })
      fireEvent(button, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))
      expect(openWorkspaceMock).toHaveBeenCalledTimes(1)
      expect(openWorkspaceMock.mock.calls[0][0]).toMatchObject({ url: '/app/plugins/fixture.sidebar-nav/inbox' })
      expect(openWorkspaceMock.mock.calls[0][1]).toBe('new-tab')
      unmount()
    } finally {
      registration.dispose()
    }
  })
})

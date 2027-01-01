import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { MockCherrystudioUI } from '@test-mocks/renderer/CherrystudioUI'
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as UIModule from '@cherrystudio/ui'
import archiveIcon from '@renderer/assets/images/apps/launchpad-archive.svg'
import phoneRemoteIcon from '@renderer/assets/images/apps/launchpad-phone-remote.svg'
import { SidebarAvailableContext } from '@renderer/hooks/useSidebarAvailable'
import { WindowFrameContext } from '@renderer/hooks/useWindowFrame'
import esLocale from '@renderer/i18n/locales/es-es.json'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { appLaunchpadPageSlot, defineUiPlugin } from '@renderer/utils/pluginUi'
import type { SidebarAppId } from '@renderer/utils/sidebar'
import {
  createSidebarShortcutId,
  type SidebarShortcutItem,
  type SidebarShortcutTarget
} from '@shared/data/preference/preferenceTypes'
import type { SiteMiniApp } from '@shared/data/types/miniApp'

const mocks = vi.hoisted(() => ({
  useRealSortable: false,
  gatewayLabel: 'Unified Gateway',
  sortState: { dragging: false, overlay: false },
  navigate: vi.fn(),
  openWorkspace: vi.fn(),
  pinnedMiniApps: [] as any[],
  openedMiniApps: [] as any[],
  reorderMiniAppsByStatus: vi.fn(() => Promise.resolve()),
  setSidebarFavorites: vi.fn<(value: SidebarShortcutItem[]) => Promise<void>>(() => Promise.resolve()),
  sidebarFavorites: [] as SidebarShortcutItem[],
  setAppOrder: vi.fn(() => Promise.resolve()),
  appOrder: [] as SidebarAppId[],
  sortableCalls: [] as any[],
  toastError: vi.fn()
}))

vi.mock('@cherrystudio/ui', async () => {
  const { Icon, IndicatorLight, Tooltip, Sortable, SearchInput, Separator, ScrollArea } =
    await vi.importActual<typeof UIModule>('@cherrystudio/ui')
  return {
    Icon,
    IndicatorLight,
    Tooltip,
    Button: MockCherrystudioUI.Button,
    SearchInput,
    ScrollArea,
    Separator,
    Sortable: ({ items, itemKey, renderItem, ...props }: any) => {
      if (mocks.useRealSortable) return <Sortable {...props} items={items} itemKey={itemKey} renderItem={renderItem} />
      mocks.sortableCalls.push({ items, itemKey, renderItem, ...props })
      const getKey = typeof itemKey === 'function' ? itemKey : (item: any) => item[itemKey]

      return (
        <div data-testid={`sortable-${String(itemKey)}`}>
          {items.map((item: any) => (
            <div key={getKey(item)}>{renderItem(item, mocks.sortState)}</div>
          ))}
        </div>
      )
    }
  }
})

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    if (key === 'feature.paintings.default_provider') return ['zhipu', vi.fn()]
    if (key === 'ui.launchpad.app_order') return [mocks.appOrder, mocks.setAppOrder]
    return [mocks.sidebarFavorites, mocks.setSidebarFavorites]
  }
}))

vi.mock('@renderer/components/icons/SvgIcon', () => ({
  OpenClawSidebarIcon: (props: React.ComponentProps<'svg'>) => <svg aria-hidden="true" {...props} />
}))

vi.mock('@renderer/components/app/sidebarShortcuts', () => ({
  useSidebarActivationGateway: () => ({ openWorkspace: mocks.openWorkspace })
}))

vi.mock('@renderer/components/command', () => ({
  CommandContextMenu: ({
    children,
    contributions
  }: {
    children: ReactNode
    contributions?: Array<{ type: string; id: string; label: string; enabled?: boolean; run?: () => void }>
  }) =>
    mocks.useRealSortable ? (
      children
    ) : (
      <div>
        {children}
        {contributions?.map((item) =>
          item.type === 'command' ? (
            <button
              data-testid={`menu-${item.id}`}
              disabled={item.enabled === false}
              key={item.id}
              onClick={item.run}
              type="button">
              {item.label}
            </button>
          ) : null
        )}
      </div>
    )
}))

vi.mock('@renderer/components/MiniApp/MiniApp', () => ({
  default: ({ app, onOpen }: { app: { appId: string; name: string }; onOpen?: (appId: string) => void }) => (
    <button type="button" onClick={() => onOpen?.(app.appId)}>
      {app.name}
    </button>
  )
}))

vi.mock('@renderer/components/ProviderAvatar', () => ({
  ProviderAvatarPrimitive: () => <svg aria-hidden="true" />
}))

vi.mock('@renderer/hooks/useMiniApps', () => ({
  useMiniApps: () => ({
    openedKeepAliveMiniApps: mocks.openedMiniApps,
    pinned: mocks.pinnedMiniApps,
    reorderMiniAppsByStatus: mocks.reorderMiniAppsByStatus
  })
}))

vi.mock('@renderer/hooks/useSidebarShortcuts', () => ({
  useSidebarShortcuts: () => ({
    shortcuts: mocks.sidebarFavorites,
    isPinned: (target: SidebarShortcutTarget) =>
      mocks.sidebarFavorites.some((item) => item.id === createSidebarShortcutId(target)),
    setPinned: (target: SidebarShortcutTarget, pinned: boolean, fallbackLabel?: string) => {
      const id = createSidebarShortcutId(target)
      void mocks.setSidebarFavorites(
        pinned
          ? [...mocks.sidebarFavorites, { type: 'shortcut', id, target, fallbackLabel }]
          : mocks.sidebarFavorites.filter((item) => item.id !== id)
      )
    }
  })
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    error: mocks.toastError
  }
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      const label =
        {
          'common.search': 'Search',
          'common.close': 'Close',
          'common.next': 'Next',
          'common.previous': 'Previous',
          'common.no_results': 'No results',
          'agent.sidebar_title': 'Agent',
          'title.chat': 'Chat',
          'title.work': 'Agent',
          'title.paintings': 'Paintings',
          'extensions.title': 'Extensions',
          'settings.scheduledTasks.title': 'Scheduled Tasks',
          'assistants.presets.title': 'Library',
          'code.title': 'Agents',
          'deviceConnections.title': 'Mobile',
          'launchpad.api_gateway': mocks.gatewayLabel,
          'files.title': 'Files',
          'knowledge.title': 'Knowledge',
          'launchpad.apps': 'Apps',
          'launchpad.miniApps': 'Mini Apps',
          'launchpad.pin_to_sidebar': 'Add to Sidebar',
          'launchpad.unpin_from_sidebar': 'Remove from Sidebar',
          'miniApp.reorder_failed': 'Failed to reorder mini apps',
          'miniApp.title': 'Mini Apps',
          'notes.title': 'Notes',
          'openclaw.title': 'OpenClaw',
          'paintings.title': 'Paintings',
          'title.launchpad': 'Launchpad',
          'translate.title': 'Translate',
          'settings.data.trash.title': 'Archive',
          'settings.usage.title': mocks.useRealSortable ? esLocale['settings.usage.title'] : 'Usage'
        }[key] ??
        options?.defaultValue ??
        key

      return label.replace('{{name}}', options?.name ?? 'Agent')
    }
  })
}))

import { LaunchpadContent } from '../LaunchpadContent'
import LaunchpadPage from '../LaunchpadPage'

const shortcut = (providerId: string, resourceId: string): SidebarShortcutItem => {
  const target: SidebarShortcutTarget = { kind: 'resource', locator: { providerId, resourceId } }
  return { type: 'shortcut', id: createSidebarShortcutId(target), target }
}
const appFavorite = (id: SidebarAppId) => shortcut('core.app', id)
const createMiniApp = (appId: string, overrides: Partial<SiteMiniApp> = {}): SiteMiniApp => ({
  appId,
  kind: 'site',
  name: `${appId[0].toUpperCase()}${appId.slice(1)}`,
  logo: `${appId}-logo`,
  url: `https://${appId}.example.com`,
  presetMiniAppId: appId,
  status: 'pinned',
  orderKey: '',
  ...overrides
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  mocks.sortableCalls.length = 0
})

describe('LaunchpadPage', () => {
  beforeEach(() => {
    mocks.pinnedMiniApps = []
    mocks.openedMiniApps = []
    mocks.sidebarFavorites = [appFavorite('assistants')]
    mocks.appOrder = []
    mocks.sortableCalls.length = 0
    mocks.setSidebarFavorites.mockResolvedValue(undefined)
    mocks.setAppOrder.mockResolvedValue(undefined)
    mocks.reorderMiniAppsByStatus.mockResolvedValue(undefined)
  })

  it('searches across apps and mini apps without changing saved order', async () => {
    mocks.pinnedMiniApps = [createMiniApp('calculator')]
    render(<LaunchpadPage />)
    const search = screen.getByRole('searchbox')
    await userEvent.type(search, 'CALC')
    expect(screen.getByRole('button', { name: 'Calculator' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Translate' })).not.toBeInTheDocument()
    await userEvent.clear(search)
    await userEvent.type(search, 'unknown-launchpad-app')
    expect(screen.getByRole('status')).toHaveTextContent('No results')
    expect(mocks.setAppOrder).not.toHaveBeenCalled()
    expect(mocks.reorderMiniAppsByStatus).not.toHaveBeenCalled()
  })

  it('reaches later pages through pagination dots and returns to matching results when searching', async () => {
    mocks.pinnedMiniApps = Array.from({ length: 35 }, (_, i) =>
      createMiniApp(`tool${i}`, { orderKey: String(i).padStart(2, '0') })
    )
    const onOpen = vi.fn()
    render(<LaunchpadContent compact onOpen={onOpen} onDismiss={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Close' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Tool34' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Previous' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^3 \/ / }))
    await userEvent.click(screen.getByRole('button', { name: 'Tool34' }))
    expect(onOpen).toHaveBeenCalledWith('/app/mini-app/tool34')
    await userEvent.type(screen.getByRole('searchbox'), 'translate')
    expect(screen.getByRole('button', { name: 'Translate' })).toBeVisible()
    expect(screen.queryByRole('navigation', { name: 'Launchpad' })).not.toBeInTheDocument()
  })

  it('handles light swipes in both directions without paging on same-direction momentum', () => {
    mocks.pinnedMiniApps = Array.from({ length: 35 }, (_, i) =>
      createMiniApp(`tool${i}`, { orderKey: String(i).padStart(2, '0') })
    )
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      render(<LaunchpadContent compact onOpen={vi.fn()} onDismiss={vi.fn()} />)
      const apps = screen.getByRole('region', { name: 'Apps' })
      fireEvent.wheel(apps, { deltaX: 3, deltaY: 120 })
      fireEvent.wheel(apps, { deltaX: 120, ctrlKey: true })
      fireEvent.wheel(apps, { deltaX: 6, deltaY: 2 })
      fireEvent.wheel(apps, { deltaX: 6, deltaY: 2 })
      expect(screen.getByRole('button', { name: /^1 \/ /, current: 'page' })).toBeVisible()

      fireEvent.wheel(apps, { deltaX: 8, deltaY: 3 })
      expect(screen.getByRole('button', { name: /^2 \/ /, current: 'page' })).toBeVisible()

      fireEvent.wheel(apps, { deltaX: 120 })
      expect(screen.getByRole('button', { name: /^2 \/ /, current: 'page' })).toBeVisible()

      clock.mockReturnValue(1040)
      fireEvent.wheel(apps, { deltaX: -8, deltaY: 2 })
      expect(screen.getByRole('button', { name: /^2 \/ /, current: 'page' })).toBeVisible()
      fireEvent.wheel(apps, { deltaX: -12, deltaY: 3 })
      expect(screen.getByRole('button', { name: /^1 \/ /, current: 'page' })).toBeVisible()
      fireEvent.wheel(apps, { deltaX: -120 })
      expect(screen.getByRole('button', { name: /^1 \/ /, current: 'page' })).toBeVisible()

      clock.mockReturnValue(1050)
      fireEvent.wheel(apps, { deltaX: 21 })
      expect(screen.getByRole('button', { name: /^2 \/ /, current: 'page' })).toBeVisible()

      clock.mockReturnValue(1200)
      fireEvent.wheel(apps, { deltaX: 21 })
      expect(screen.getByRole('button', { name: /^3 \/ /, current: 'page' })).toBeVisible()

      clock.mockReturnValue(1350)
      fireEvent.wheel(apps, { deltaY: -120, shiftKey: true })
      expect(screen.getByRole('button', { name: /^2 \/ /, current: 'page' })).toBeVisible()

      act(() => {
        apps.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: 21 }))
        apps.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaX: -21 }))
      })
      expect(screen.getByRole('button', { name: /^2 \/ /, current: 'page' })).toBeVisible()
    } finally {
      clock.mockRestore()
    }
  })

  it('uses the pagination space for a fifth row when every app fits on one page', async () => {
    const user = userEvent.setup()
    mocks.pinnedMiniApps = Array.from({ length: 35 }, (_, i) =>
      createMiniApp(`capacity${i}`, { orderKey: String(i).padStart(2, '0') })
    )
    let resize: (height: number) => void = () => {}
    const observer = vi.spyOn(globalThis, 'ResizeObserver').mockImplementation(function (callback) {
      const instance = {
        observe(element: Element) {
          if (!element.querySelector('[role="region"]')) return
          resize = (height) =>
            callback([{ contentRect: new DOMRect(0, 0, 900, height) } as ResizeObserverEntry], instance)
        },
        unobserve() {},
        disconnect() {}
      }
      return instance
    })
    try {
      render(<LaunchpadContent compact onOpen={vi.fn()} onDismiss={vi.fn()} />)
      await user.type(screen.getByRole('searchbox'), 'capacity')
      act(() => resize(599))
      expect(screen.getByRole('button', { name: '2 / 2' })).toBeVisible()
      expect(screen.queryByRole('button', { name: 'Capacity34' })).not.toBeInTheDocument()

      act(() => resize(600))
      expect(screen.getByRole('button', { name: 'Capacity34' })).toBeVisible()
      expect(screen.queryByRole('navigation', { name: 'Launchpad' })).not.toBeInTheDocument()
    } finally {
      observer.mockRestore()
    }
  })

  it('hides sidebar shortcuts when unavailable and restores them without a host override', () => {
    const { rerender } = render(
      <SidebarAvailableContext value={false}>
        <LaunchpadPage />
      </SidebarAvailableContext>
    )
    expect(screen.queryByRole('button', { name: 'Add to Sidebar' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove from Sidebar' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Translate' })).toBeVisible()

    rerender(<LaunchpadPage />)
    expect(screen.getAllByRole('button', { name: 'Add to Sidebar' }).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Remove from Sidebar' })).toBeVisible()
  })

  describe('tile name tooltips', () => {
    const originalResizeObserver = globalThis.ResizeObserver
    const gateway = 'Puerta de enlace unificada'
    let width: number
    let resize: (() => void) | undefined

    beforeEach(() => {
      mocks.gatewayLabel = esLocale['launchpad.api_gateway']
      mocks.appOrder = ['api_gateway']
      width = 103
      resize = undefined
      vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) {
        return this.textContent === gateway ? 156 : 32
      })
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width)
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(private callback: () => void) {}
          observe(element: Element) {
            if (element.textContent === gateway) resize = this.callback
          }
          unobserve() {}
          disconnect() {}
        }
      )
    })

    afterEach(() => {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
      vi.stubGlobal('ResizeObserver', originalResizeObserver)
      mocks.gatewayLabel = 'Unified Gateway'
      mocks.sortState = { dragging: false, overlay: false }
    })

    it('reveals the full Spanish gateway name on hover', async () => {
      render(<LaunchpadPage />)
      await userEvent.hover(screen.getByRole('button', { name: gateway }))
      expect(await screen.findByRole('tooltip')).toHaveTextContent(gateway)
    })

    describe('sortable app tiles', () => {
      beforeEach(() => {
        installDndDomStubs()
        mocks.useRealSortable = true
        mocks.appOrder = ['api_gateway', 'assistants', 'notes']
      })

      afterEach(() => {
        mocks.useRealSortable = false
      })

      async function tabToGateway() {
        const user = userEvent.setup()
        render(<LaunchpadPage />)
        const button = screen.getByText(gateway).closest('button')!
        await waitFor(() => expect(button.closest('[aria-roledescription="draggable"]')).not.toBeNull())
        await user.tab()
        expect(screen.getByRole('searchbox')).toHaveFocus()
        await user.tab()
        return { user, button }
      }

      it.each([103, 95])(
        'shows the full name on the first Tab at %ipx label width and skips duplicate stops',
        async (labelWidth) => {
          width = labelWidth
          const { user, button } = await tabToGateway()
          expect(document.activeElement).toHaveAccessibleName(gateway)
          expect.soft(button).toHaveFocus()
          expect(screen.getByRole('tooltip')).toHaveTextContent(gateway)
          expect(button).toHaveAttribute('aria-roledescription', 'draggable')

          for (const name of ['Chat', 'Notes']) {
            await user.tab()
            expect(screen.getByRole('button', { name })).toHaveFocus()
            await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
          }
        }
      )

      it('opens the gateway with Enter on the first focus stop', async () => {
        const { user } = await tabToGateway()
        await user.keyboard('{Enter}')
        expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/api-gateway' })
      })

      it.each(['Space', 'Escape'])(
        'restores the focused tile tooltip after ending a keyboard drag with %s',
        async (key) => {
          const { user, button } = await tabToGateway()
          expect(button).toHaveFocus()
          expect(screen.getByRole('tooltip')).toHaveTextContent(gateway)
          await user.keyboard('[Space]')
          await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'true'))
          await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())

          await user.keyboard(`[${key}]`)
          await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'false'))
          expect(button).toHaveFocus()
          expect(await screen.findByRole('tooltip')).toHaveTextContent(gateway)
          expect(mocks.navigate).not.toHaveBeenCalled()

          if (key === 'Escape') {
            await user.keyboard('{Escape}')
            await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
          }
          await user.tab()
          expect(button).not.toHaveFocus()
          await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
          await user.tab({ shift: true })
          expect(button).toHaveFocus()
          expect(await screen.findByRole('tooltip')).toHaveTextContent(gateway)
        }
      )

      it('restores the tooltip when Escape cancels before the exit animation finishes', async () => {
        const { user, button } = await tabToGateway()
        expect(screen.getByRole('tooltip')).toHaveTextContent(gateway)
        await user.keyboard('[Space]')
        await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'true'))
        await user.keyboard('{Escape}')
        await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'false'))
        expect(button).toHaveFocus()
        await waitFor(() =>
          expect(button.closest('[data-slot="tooltip-trigger"]')).toHaveAccessibleDescription(gateway)
        )
      })

      it('does not show a tooltip after dropping an untruncated tile', async () => {
        const { user } = await tabToGateway()
        await user.tab()
        const chat = screen.getByRole('button', { name: 'Chat' })
        expect(chat).toHaveFocus()
        await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
        await user.keyboard('[Space]')
        await waitFor(() => expect(chat).toHaveAttribute('aria-grabbed', 'true'))
        await user.keyboard('[Space]')
        await waitFor(() => expect(chat).toHaveAttribute('aria-grabbed', 'false'))
        expect(chat).toHaveFocus()
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      })

      it('keeps the focused tile tooltip hidden during and after a canceled pointer drag', async () => {
        const { user, button } = await tabToGateway()
        expect(screen.getByRole('tooltip')).toHaveTextContent(gateway)
        await user.pointer([
          { target: button, keys: '[MouseLeft>]', coords: { x: 10, y: 10 } },
          { target: button, coords: { x: 25, y: 10 } }
        ])
        await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'true'))
        await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
        await user.keyboard('{Escape}')
        await waitFor(() => expect(button).toHaveAttribute('aria-grabbed', 'false'))
        expect(button).toHaveFocus()
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
        expect(mocks.navigate).not.toHaveBeenCalled()
      })
    })

    it('reveals a previously fitting name after the grid narrows', async () => {
      width = 160
      render(<LaunchpadPage />)
      const button = screen.getByRole('button', { name: gateway })
      act(() => button.focus())
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      act(() => button.blur())
      width = 95
      act(() => resize?.())
      fireEvent.pointerMove(button)
      expect(await screen.findByRole('tooltip')).toHaveTextContent(gateway)
    })

    it.each(['short', 'dragging', 'overlay'] as const)('keeps tooltips hidden for %s tiles', async (state) => {
      if (state !== 'short') mocks.sortState[state] = true
      render(<LaunchpadPage />)
      const button = screen.getByRole('button', { name: state === 'short' ? 'Chat' : gateway })
      vi.useFakeTimers()
      try {
        fireEvent.pointerMove(button)
        await act(() => vi.advanceTimersByTimeAsync(500))
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
        act(() => button.focus())
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
      } finally {
        vi.useRealTimers()
      }
    })
  })

  it('opens the unified gateway from its launchpad tile', async () => {
    render(<LaunchpadPage />)
    await userEvent.click(screen.getByRole('button', { name: 'Unified Gateway' }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/api-gateway' })
  })

  it('opens Mobile from a tile with its own icon', async () => {
    render(<LaunchpadPage />)
    const tile = screen.getByRole('button', { name: 'Mobile' })
    expect(tile.querySelector('img')).toHaveAttribute('src', phoneRemoteIcon)
    await userEvent.click(tile)
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/phone-remote' })
  })

  it('opens a Launchpad app in a new tab without navigating away from Launchpad', async () => {
    const user = userEvent.setup()
    render(<LaunchpadPage />)

    await user.click(screen.getByTestId('menu-launchpad.open-in-new-tab.api_gateway'))
    expect(mocks.openWorkspace).toHaveBeenCalledWith({ url: '/app/api-gateway', title: 'Unified Gateway' }, 'new-tab')
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it('disables new tabs but still allows new windows in a detached Launchpad', () => {
    render(
      <WindowFrameContext value={{ mode: 'window' }}>
        <LaunchpadPage />
      </WindowFrameContext>
    )

    expect(screen.getByTestId('menu-launchpad.open-in-new-tab.api_gateway')).toBeDisabled()
    expect(screen.getByTestId('menu-launchpad.open-in-new-window.api_gateway')).toBeEnabled()
  })

  it('opens Archive from its own tile', async () => {
    render(<LaunchpadPage />)
    const tile = screen.getByRole('button', { name: 'Archive' })
    expect(tile.querySelector('img')).toHaveAttribute('src', archiveIcon)
    await userEvent.click(tile)
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/archive' })
  })

  it('pins and removes Archive without changing other shortcuts', async () => {
    const user = userEvent.setup()
    const existing = [appFavorite('assistants'), appFavorite('knowledge')]
    mocks.sidebarFavorites = existing
    const { rerender } = render(<LaunchpadPage />)
    await user.click(screen.getByTestId('menu-launchpad.pin-to-sidebar.archive'))
    const pinned = [...existing, { ...appFavorite('archive'), fallbackLabel: 'Archive' }]
    expect(mocks.setSidebarFavorites).toHaveBeenCalledWith(pinned)
    mocks.sidebarFavorites = pinned
    rerender(<LaunchpadPage />)
    await user.click(screen.getByTestId('menu-launchpad.unpin-from-sidebar.archive'))
    expect(mocks.setSidebarFavorites).toHaveBeenLastCalledWith(existing)
  })

  it('omits the usage tile even when legacy launchpad order contains usage', () => {
    mocks.appOrder = ['usage' as SidebarAppId, 'api_gateway']
    render(<LaunchpadPage />)
    expect(screen.queryByRole('button', { name: 'Usage' })).not.toBeInTheDocument()
  })

  it('opens the marketplace from its launchpad tile', async () => {
    render(<LaunchpadPage />)
    await userEvent.click(screen.getByRole('button', { name: 'Extensions' }))
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace' })
  })

  it('orders app tiles by the configured launchpad order', () => {
    // Launchpad app order is independent of the sidebar favorites order.
    mocks.appOrder = ['translate', 'assistants', 'agents']
    mocks.sidebarFavorites = [appFavorite('assistants')]

    render(<LaunchpadPage />)

    const appLabels = screen
      .getAllByRole('button')
      .map((button) => button.textContent)
      .filter((label): label is string =>
        [
          'Translate',
          'Chat',
          'Agent',
          'Scheduled Tasks',
          'Paintings',
          'Library',
          'Mini Apps',
          'Knowledge',
          'Files',
          'Agents',
          'Notes',
          'OpenClaw'
        ].includes(label ?? '')
      )

    expect(appLabels.slice(0, 3)).toEqual(['Translate', 'Chat', 'Agent'])
  })

  it('keeps hidden app positions when sorting the compact launchpad', () => {
    mocks.appOrder = ['agents', 'translate', 'assistants', 'knowledge', 'notes']
    render(<LaunchpadContent compact onOpen={vi.fn()} onDismiss={vi.fn()} />)
    const apps = mocks.sortableCalls.find((call) => call.itemKey === 'id')
    act(() => {
      apps.onSortEnd({ oldIndex: 0, newIndex: 2 })
    })
    const [order] = mocks.setAppOrder.mock.calls.at(-1) as unknown as [SidebarAppId[]]
    expect(order.slice(0, 5)).toEqual(['agents', 'knowledge', 'assistants', 'notes', 'translate'])
  })

  it('sorts every app tile and persists to the launchpad app order, not the sidebar favorites', () => {
    mocks.appOrder = ['translate', 'assistants', 'agents']

    render(<LaunchpadPage />)

    const systemSortable = mocks.sortableCalls.find((call) => call.itemKey === 'id')

    // Every renderable app is in a single sortable (stored order first, canonical rest).
    expect(systemSortable.items.map((item: { id: string }) => item.id).slice(0, 3)).toEqual([
      'translate',
      'assistants',
      'agents'
    ])

    act(() => {
      systemSortable.onSortEnd({ oldIndex: 0, newIndex: 2 })
    })

    const [persisted] = mocks.setAppOrder.mock.calls.at(-1) as unknown as [SidebarAppId[]]
    expect(persisted.slice(0, 3)).toEqual(['assistants', 'agents', 'translate'])
    expect(persisted).toHaveLength(systemSortable.items.length)
    expect(mocks.setSidebarFavorites).not.toHaveBeenCalled()
  })

  it('opens the standalone Agent Services page in the current launchpad tab', async () => {
    const user = userEvent.setup()
    render(<LaunchpadPage />)

    await user.click(screen.getByRole('button', { name: 'Agents' }))

    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({ to: '/app/local-agents' })
  })

  it.each([
    { label: 'Knowledge', path: '/app/knowledge' },
    { label: 'Scheduled Tasks', path: '/app/scheduled-tasks' }
  ])('navigates $label inside the current launchpad tab', async ({ label, path }) => {
    const user = userEvent.setup()

    render(<LaunchpadPage />)

    await user.click(screen.getByRole('button', { name: label }))

    expect(mocks.navigate).toHaveBeenCalledWith({ to: path })
  })

  it('suppresses only the dragged launchpad item click', () => {
    render(<LaunchpadPage />)

    const systemSortable = mocks.sortableCalls.find((call) => call.itemKey === 'id')
    act(() => {
      systemSortable.onDragStart({ activeId: 'knowledge' })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Knowledge' }))
    fireEvent.click(screen.getByRole('button', { name: 'Chat' }))

    expect(mocks.navigate).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/chat' })
  })

  it('opens chat and agent apps fresh in the current tab', async () => {
    const user = userEvent.setup()

    render(<LaunchpadPage />)

    await user.click(screen.getByRole('button', { name: 'Chat' }))
    await user.click(screen.getByRole('button', { name: 'Agent' }))

    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/chat' })
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/agents' })
  })

  it('sorts every pinned mini app by order key and persists to order keys, not favorites', () => {
    const calculator = createMiniApp('calculator', { orderKey: 'a' })
    const docs = createMiniApp('docs', { orderKey: 'b' })
    // Order-key order is 'a' < 'b', regardless of the array order passed in.
    mocks.pinnedMiniApps = [docs, calculator]
    mocks.sidebarFavorites = [appFavorite('assistants')]

    render(<LaunchpadPage />)

    const miniAppSortable = mocks.sortableCalls.find((call) => call.itemKey === 'appId')

    expect(miniAppSortable.items.map((app: { appId: string }) => app.appId)).toEqual(['calculator', 'docs'])

    act(() => {
      miniAppSortable.onSortEnd({ oldIndex: 0, newIndex: 1 })
    })

    // The launchpad persists mini app order to the shared order key (independent of
    // the sidebar favorites), never writing `ui.sidebar_shortcut`.
    expect(mocks.reorderMiniAppsByStatus).toHaveBeenCalledWith('pinned', [
      expect.objectContaining({ appId: 'docs' }),
      expect.objectContaining({ appId: 'calculator' })
    ])
    expect(mocks.setSidebarFavorites).not.toHaveBeenCalled()
  })

  it('reports a mini app reorder persistence failure', async () => {
    mocks.pinnedMiniApps = [createMiniApp('calculator', { orderKey: 'a' }), createMiniApp('docs', { orderKey: 'b' })]
    mocks.reorderMiniAppsByStatus.mockRejectedValueOnce(new Error('write failed'))

    render(<LaunchpadPage />)

    act(() => {
      const miniAppSortable = mocks.sortableCalls.find((call) => call.itemKey === 'appId')
      miniAppSortable.onSortEnd({ oldIndex: 0, newIndex: 1 })
    })

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('Failed to reorder mini apps')
    })
  })

  it('holds the dropped mini app order optimistically before the data refetches', () => {
    const calculator = createMiniApp('calculator', { orderKey: 'a' })
    const docs = createMiniApp('docs', { orderKey: 'b' })
    mocks.pinnedMiniApps = [calculator, docs]

    render(<LaunchpadPage />)

    act(() => {
      const miniAppSortable = mocks.sortableCalls.find((call) => call.itemKey === 'appId')
      miniAppSortable.onSortEnd({ oldIndex: 0, newIndex: 1 })
    })

    // Upstream `pinned` has NOT changed (no refetch yet); the sortable still shows
    // the dropped order from local optimistic state, so the tile never snaps back.
    const latestMiniAppSortable = mocks.sortableCalls.filter((call) => call.itemKey === 'appId').at(-1)
    expect(latestMiniAppSortable.items.map((app: { appId: string }) => app.appId)).toEqual(['docs', 'calculator'])
  })

  it('replaces the optimistic mini app order when the refreshed pinned set changes', async () => {
    const calculator = createMiniApp('calculator', { orderKey: 'a' })
    const docs = createMiniApp('docs', { orderKey: 'b' })
    const weather = createMiniApp('weather', { orderKey: 'c' })
    mocks.pinnedMiniApps = [calculator, docs]

    const { rerender } = render(<LaunchpadPage />)

    act(() => {
      const miniAppSortable = mocks.sortableCalls.find((call) => call.itemKey === 'appId')
      miniAppSortable.onSortEnd({ oldIndex: 0, newIndex: 1 })
    })

    mocks.pinnedMiniApps = [docs, weather]
    rerender(<LaunchpadPage />)

    await waitFor(() => {
      const latestMiniAppSortable = mocks.sortableCalls.filter((call) => call.itemKey === 'appId').at(-1)
      expect(latestMiniAppSortable.items.map((app: { appId: string }) => app.appId)).toEqual(['docs', 'weather'])
    })
    expect(screen.queryByRole('button', { name: 'Calculator' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Weather' })).toBeInTheDocument()
  })

  it('adopts fresh mini app objects when the order is unchanged', async () => {
    const calculator = createMiniApp('calculator', { orderKey: 'a' })
    mocks.pinnedMiniApps = [calculator]

    const { rerender } = render(<LaunchpadPage />)

    expect(screen.getByRole('button', { name: 'Calculator' })).toBeInTheDocument()

    mocks.pinnedMiniApps = [{ ...calculator, name: 'Calculator Pro' }]
    rerender(<LaunchpadPage />)

    expect(await screen.findByRole('button', { name: 'Calculator Pro' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Calculator' })).not.toBeInTheDocument()
  })

  it('shows only launchpad-pinned mini apps, excluding opened-but-unpinned ones', () => {
    const calculator = createMiniApp('calculator', { orderKey: 'a' })
    const scratch = createMiniApp('scratch', { orderKey: 'b', status: 'enabled' })
    mocks.pinnedMiniApps = [calculator]
    // scratch is opened (e.g. via the sidebar) but not added to the launchpad —
    // launchpad membership must stay independent of what is merely opened.
    mocks.openedMiniApps = [calculator, scratch]

    render(<LaunchpadPage />)

    // Launchpad membership is driven by pinned status, not by what is merely opened.
    expect(screen.getByRole('button', { name: 'Calculator' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Scratch' })).not.toBeInTheDocument()
  })

  it('hides the mini apps section when only opened-but-unpinned apps exist', () => {
    const scratch = createMiniApp('scratch', { orderKey: 'b', status: 'enabled' })
    mocks.pinnedMiniApps = []
    mocks.openedMiniApps = [scratch]

    render(<LaunchpadPage />)

    expect(screen.queryByRole('button', { name: 'Scratch' })).not.toBeInTheDocument()
  })

  it('adds an app icon to the sidebar from the context menu', async () => {
    const user = userEvent.setup()

    render(<LaunchpadPage />)

    expect(screen.getByTestId('menu-launchpad.unpin-from-sidebar.assistants')).toHaveTextContent('Remove from Sidebar')
    expect(screen.getByTestId('menu-launchpad.pin-to-sidebar.knowledge')).toHaveTextContent('Add to Sidebar')

    await user.click(screen.getByTestId('menu-launchpad.pin-to-sidebar.knowledge'))

    expect(mocks.setSidebarFavorites).toHaveBeenCalledWith([
      appFavorite('assistants'),
      { ...appFavorite('knowledge'), fallbackLabel: 'Knowledge' }
    ])
  })

  it('removes the final sidebar app icon from the context menu', async () => {
    const user = userEvent.setup()
    mocks.sidebarFavorites = [appFavorite('knowledge')]

    render(<LaunchpadPage />)

    expect(screen.getByTestId('menu-launchpad.unpin-from-sidebar.knowledge')).toHaveTextContent('Remove from Sidebar')

    await user.click(screen.getByTestId('menu-launchpad.unpin-from-sidebar.knowledge'))

    expect(mocks.setSidebarFavorites).toHaveBeenCalledWith([])
  })

  it('renders enabled plugin Launchpad pages with svgIcon tiles, navigates on click, pins to sidebar, and updates on disable', async () => {
    const user = userEvent.setup()
    const FallbackComponentIcon = () => <svg data-testid="plugin-component-tile-icon" />
    const PageBody = () => null
    const registration = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.launchpad',
        setup(ctx) {
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'board',
            titleKey: 'page.board',
            svgIcon: '<svg viewBox="0 0 16 16"><rect width="16" height="16"/></svg>',
            order: 10,
            component: PageBody
          })
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'fallback',
            titleKey: 'page.fallback',
            icon: FallbackComponentIcon,
            order: 20,
            component: PageBody
          })
        }
      })
    )

    try {
      mocks.pinnedMiniApps = [createMiniApp('calculator')]
      const { rerender } = render(<LaunchpadPage />)

      const sectionHeading = screen.getByRole('button', { name: 'settings.plugins.title' })
      const apps = screen.getByRole('region', { name: 'Apps' })
      const plugins = screen.getByRole('region', { name: 'settings.plugins.title' })
      const miniApps = screen.getByRole('region', { name: 'Mini Apps' })
      expect(plugins).toContainElement(sectionHeading)
      expect(apps.compareDocumentPosition(plugins) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(plugins.compareDocumentPosition(miniApps) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(miniApps).toContainElement(screen.getByRole('button', { name: 'Calculator' }))

      const boardButton = screen.getByRole('button', { name: 'page.board' })
      expect(plugins).toContainElement(boardButton)
      const boardImg = boardButton.querySelector('img')
      expect(boardImg).toHaveAttribute('src', expect.stringMatching(/^data:image\/svg\+xml;charset=utf-8,/))
      expect(screen.getByTestId('plugin-component-tile-icon')).toBeInTheDocument()

      await user.click(boardButton)
      expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/plugins/fixture.launchpad/board' })

      await user.click(sectionHeading)
      expect(mocks.navigate).toHaveBeenCalledWith({ to: '/app/marketplace/plugins' })

      await user.click(screen.getByTestId('menu-launchpad.pin-to-sidebar.plugin.fixture.launchpad.board'))
      const expectedTarget = {
        kind: 'resource' as const,
        locator: { providerId: 'core.plugin-page', resourceId: 'fixture.launchpad/board' }
      }
      expect(mocks.setSidebarFavorites).toHaveBeenLastCalledWith([
        appFavorite('assistants'),
        {
          type: 'shortcut',
          id: createSidebarShortcutId(expectedTarget),
          target: expectedTarget,
          fallbackLabel: 'page.board'
        }
      ])

      mocks.sidebarFavorites = [
        {
          type: 'shortcut',
          id: createSidebarShortcutId(expectedTarget),
          target: expectedTarget
        }
      ]
      rerender(<LaunchpadPage />)
      await user.click(screen.getByTestId('menu-launchpad.unpin-from-sidebar.plugin.fixture.launchpad.board'))
      expect(mocks.setSidebarFavorites).toHaveBeenLastCalledWith([])

      act(() => {
        uiPluginRegistry.disablePlugin('fixture.launchpad')
      })
      expect(screen.queryByRole('button', { name: 'page.board' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'settings.plugins.title' })).not.toBeInTheDocument()
    } finally {
      registration.dispose()
    }
  })

  it('runs the action of a built-in plugin instead of opening a page, and lights up while it runs', async () => {
    const user = userEvent.setup()
    const run = vi.fn()
    const onOpen = vi.fn()
    const onDismiss = vi.fn()
    let setRunning = (_: boolean) => {}
    const registration = uiPluginRegistry.registerPlugin(
      defineUiPlugin({
        id: 'fixture.action',
        setup(ctx) {
          ctx.slots.register(appLaunchpadPageSlot, {
            id: 'start',
            titleKey: 'action.start',
            icon: () => <svg />,
            run,
            useRunning: () => {
              const [running, update] = useState(false)
              setRunning = update
              return running
            }
          })
        }
      })
    )

    try {
      render(<LaunchpadContent compact onOpen={onOpen} onDismiss={onDismiss} />)
      const tile = screen.getByRole('button', { name: 'action.start' })
      await user.click(tile)
      expect(run).toHaveBeenCalledOnce()
      expect(onDismiss).toHaveBeenCalledOnce()
      expect(onOpen).not.toHaveBeenCalled()

      const light = () => tile.querySelector('.animate-pulse')
      expect(light()).toBeNull()
      act(() => setRunning(true))
      expect(light()).toBeInTheDocument()

      cleanup()
      render(<LaunchpadPage />)
      expect(screen.getByTestId('menu-launchpad.pin-to-sidebar.plugin.fixture.action.start')).toBeInTheDocument()
      expect(screen.queryByTestId('menu-launchpad.open-in-new-tab.plugin.fixture.action.start')).toBeNull()
      expect(screen.queryByTestId('menu-launchpad.open-in-new-window.plugin.fixture.action.start')).toBeNull()
    } finally {
      registration.dispose()
    }
  })
})

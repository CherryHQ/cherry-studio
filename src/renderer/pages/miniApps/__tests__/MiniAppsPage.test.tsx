import type * as DndKitReact from '@dnd-kit/react'
import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type React from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUI from '@cherrystudio/ui'
import type * as DragDropRootModule from '@cherrystudio/ui/components/composites/sortable/drag-drop-root'
import type * as UseCacheModule from '@data/hooks/useCache'
import enUS from '@renderer/i18n/locales/en-us.json'
import zhCN from '@renderer/i18n/locales/zh-cn.json'
import type * as MiniAppPresets from '@shared/data/presets/miniApps'
import type { MiniApp, SiteMiniApp } from '@shared/data/types/miniApp'

import MiniAppsPage from '../MiniAppsPage'

const stubApp = (overrides: Partial<SiteMiniApp> & Pick<SiteMiniApp, 'appId' | 'name' | 'url'>): MiniApp => ({
  kind: 'site',
  appId: overrides.appId,
  presetMiniAppId: 'presetMiniAppId' in overrides ? (overrides.presetMiniAppId ?? null) : overrides.appId,
  status: overrides.status ?? 'enabled',
  orderKey: overrides.orderKey ?? 'a0',
  name: overrides.name,
  nameKey: overrides.nameKey,
  url: overrides.url,
  logo: overrides.logo ?? `${overrides.appId}-logo`,
  bordered: overrides.bordered,
  background: overrides.background,
  supportedRegions: overrides.supportedRegions,
  configuration: overrides.configuration
})

const mocks = vi.hoisted(() => ({
  language: 'zh-CN' as 'zh-CN' | 'en-US',
  apps: [] as MiniApp[],
  allApps: [] as MiniApp[],
  pinned: [] as MiniApp[],
  openedKeepAliveMiniApps: [] as MiniApp[],
  updateAppStatus: vi.fn().mockResolvedValue(undefined),
  hideMiniApp: vi.fn().mockResolvedValue(undefined),
  removeCustomMiniApp: vi.fn().mockResolvedValue(undefined),
  reorderMiniAppsByStatus: vi.fn().mockResolvedValue(undefined),
  setMiniAppPinned: vi.fn(),
  openTab: vi.fn(),
  request: vi.fn().mockResolvedValue(null),
  toastError: vi.fn(),
  useMiniAppVisibility: vi.fn(() => ({
    visible: [],
    hidden: [],
    swap: vi.fn(),
    reset: vi.fn(),
    hide: vi.fn(),
    show: vi.fn(),
    reorderVisible: vi.fn(),
    reorderHidden: vi.fn()
  }))
}))

const dnd = vi.hoisted(() => ({ manager: null as ReturnType<typeof DndKitReact.useDragDropManager> }))

vi.mock('@cherrystudio/ui/components/composites/sortable/drag-drop-root', async (importOriginal) => {
  const actual = await importOriginal<typeof DragDropRootModule>()
  const { useDragDropManager } = await vi.importActual<typeof DndKitReact>('@dnd-kit/react')
  const ManagerProbe = () => {
    dnd.manager = useDragDropManager()
    return null
  }
  return {
    ...actual,
    DragDropRoot: ({ children, ...props }: React.ComponentProps<typeof actual.DragDropRoot>) => (
      <actual.DragDropRoot {...props}>
        <ManagerProbe />
        {children}
      </actual.DragDropRoot>
    )
  }
})

vi.mock('@renderer/hooks/useMiniApps', () => ({
  useMiniApps: () => ({
    allApps: mocks.allApps,
    miniApps: mocks.apps,
    pinned: mocks.pinned,
    openedKeepAliveMiniApps: mocks.openedKeepAliveMiniApps,
    currentMiniAppId: '',
    miniAppShow: false,
    setOpenedKeepAliveMiniApps: vi.fn(),
    updateAppStatus: mocks.updateAppStatus,
    hideMiniApp: mocks.hideMiniApp,
    removeCustomMiniApp: mocks.removeCustomMiniApp,
    reorderMiniAppsByStatus: mocks.reorderMiniAppsByStatus,
    isLoading: false,
    error: null
  })
}))

vi.mock('@renderer/hooks/useSidebarShortcuts', () => ({
  useSidebarShortcuts: () => ({ shortcuts: [], setPinned: mocks.setMiniAppPinned })
}))

vi.mock('@renderer/hooks/tab', () => ({
  useTabs: () => ({
    // TabsProvider recreates openTab when its tab list changes.
    openTab: (url: string, options: unknown) => mocks.openTab(url, options)
  })
}))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request } }))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: mocks.toastError, success: vi.fn() }
}))

// Partial: the installed tile reads `useSharedCacheValue` from the same module.
vi.mock('@data/hooks/useCache', async (importOriginal) => ({
  ...(await importOriginal<typeof UseCacheModule>()),
  useCache: () => ['/opt/cherry/resources']
}))

// The shipped catalog is empty this release; the offer section needs entries to render.
vi.mock('@shared/data/presets/miniApps', async (importOriginal) => ({
  ...(await importOriginal<typeof MiniAppPresets>()),
  BUILTIN_MINI_APPS: [
    { appId: 'com.cherrystudio.miniapp.notes', name: { en: 'Notes' }, icon: 'icon.webp' },
    { appId: 'com.cherrystudio.miniapp.draw', name: { en: 'Draw' }, icon: 'icon.webp' }
  ]
}))

vi.mock('@renderer/components/command', () => ({
  CommandContextMenu: ({
    children,
    extraItems
  }: React.PropsWithChildren<{
    extraItems?: Array<{ type: string; id: string; label: string; onSelect?: () => void }>
  }>) => (
    <div>
      {children}
      {extraItems?.map((item) =>
        item.type === 'item' ? (
          <button key={item.id} type="button" onClick={item.onSelect}>
            {item.label}
          </button>
        ) : null
      )}
    </div>
  )
}))

vi.mock('@cherrystudio/ui', async () => {
  const actual = await vi.importActual<typeof CherryStudioUI>('@cherrystudio/ui')

  return {
    ...actual,
    EmptyState: ({ title }: { title: string }) => <div>{title}</div>,
    ContextMenu: ({ children }: React.PropsWithChildren) => <div data-testid="context-menu">{children}</div>,
    ContextMenuTrigger: ({ children }: React.PropsWithChildren<{ asChild?: boolean }>) => (
      <div data-testid="context-menu-trigger">{children}</div>
    ),
    ContextMenuContent: ({ children }: React.PropsWithChildren) => (
      <div data-testid="context-menu-content">{children}</div>
    ),
    ContextMenuItem: ({ children, onSelect }: React.PropsWithChildren<{ onSelect?: () => void }>) => (
      <button data-testid="context-menu-item" type="button" onClick={onSelect}>
        {children}
      </button>
    ),
    ConfirmDialog: ({
      open,
      title,
      description,
      confirmText,
      cancelText,
      onOpenChange,
      onConfirm
    }: {
      open?: boolean
      title: React.ReactNode
      description?: React.ReactNode
      confirmText?: string
      cancelText?: string
      onOpenChange?: (open: boolean) => void
      onConfirm?: () => void | Promise<void>
    }) =>
      open ? (
        <div role="dialog">
          <div>{title}</div>
          <div>{description}</div>
          <button type="button" onClick={() => onOpenChange?.(false)}>
            {cancelText}
          </button>
          <button type="button" onClick={onConfirm}>
            {confirmText}
          </button>
        </div>
      ) : null
  }
})

vi.mock('@renderer/components/Navbar', () => ({
  Navbar: ({ children }: React.PropsWithChildren) => <div data-testid="navbar">{children}</div>,
  NavbarCenter: ({ children }: React.PropsWithChildren) => <div>{children}</div>
}))

vi.mock('@renderer/components/icons/MiniAppIcon', () => ({
  default: ({ app, size }: { app: MiniApp; size: number }) => (
    <img alt={app.name} data-testid={`mini-app-icon-${app.appId}`} height={size} src={app.logo} width={size} />
  )
}))

vi.mock('@renderer/components/MarqueeText', () => ({
  default: ({ children }: React.PropsWithChildren) => <span>{children}</span>
}))

vi.mock('react-spinners/BeatLoader', () => ({
  default: () => <div data-testid="beat-loader" />
}))

vi.mock('../MiniAppSettings/useMiniAppVisibility', () => ({
  useMiniAppVisibility: mocks.useMiniAppVisibility
}))

vi.mock('../MiniAppSettings/MiniAppSettingsPanel', () => ({
  default: ({ open }: { open: boolean }) => (open ? <div data-testid="mini-app-settings-panel" /> : null)
}))

vi.mock('../MiniAppSettings/MiniAppListPair', () => ({
  default: () => <div data-testid="mini-app-list-pair" />
}))

vi.mock('../MiniAppSettings/MiniAppDisplaySettings', () => ({
  default: () => <div data-testid="mini-app-display-settings" />
}))

vi.mock('../NewMiniAppPanel', () => ({
  default: ({ open, app }: { open: boolean; app?: MiniApp | null }) =>
    open ? (
      <div
        data-testid="new-mini-app-panel"
        data-app-id={app?.appId ?? ''}
        data-configuration={app?.kind === 'site' ? JSON.stringify(app.configuration) : undefined}
      />
    ) : null
}))

vi.mock('../InstallMiniAppPanel', () => ({
  default: ({ builtinAppId, onClose }: { builtinAppId?: string; onClose?: () => void }) => (
    <div data-testid="install-mini-app-panel" data-builtin-app-id={builtinAppId}>
      <button type="button" onClick={onClose}>
        close-install
      </button>
    </div>
  )
}))

const dragTranslationKeys = new Set([
  'miniApp.drag.instructions',
  'chat.input.toolbar.drag.picked_up',
  'chat.input.toolbar.drag.over',
  'chat.input.toolbar.drag.dropped',
  'chat.input.toolbar.drag.cancelled'
])

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) => {
      const translations: Record<string, string> = mocks.language === 'zh-CN' ? zhCN : enUS
      if (key === 'mini_apps.yuanbao') return translations['miniApps.tencent-yuanbao']
      if (!dragTranslationKeys.has(key)) return key
      return translations[key].replace(/\{\{(name|over)\}\}/g, (_, field: string) => values?.[field] ?? '')
    },
    i18n: { language: mocks.language, resolvedLanguage: mocks.language }
  })
}))

function appGridOrder() {
  const [, addTile] = screen.getAllByRole('button', { name: 'miniApp.add.title' })
  return within(addTile.parentElement!)
    .getAllByRole('button')
    .flatMap((button) => button.getAttribute('aria-label') ?? [])
}

async function movePointerPastDragThreshold(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.pointer({
    keys: '[MouseLeft>]',
    target: screen.getByRole('button', { name }),
    coords: { clientX: 100, clientY: 100 }
  })
  await user.pointer({ target: document.body, coords: { clientX: 120, clientY: 100 } })
}

async function dragApp(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  targetId: string,
  { disabled = false } = {}
) {
  await movePointerPastDragThreshold(user, name)
  if (disabled) {
    expect(dnd.manager?.dragOperation.status.idle).toBe(true)
  } else {
    await waitFor(() => expect(dnd.manager?.dragOperation.status.dragging).toBe(true))
    // jsdom has no grid geometry, so supply the collision target to the real manager.
    act(() => void dnd.manager?.actions.setDropTarget(targetId))
  }
  await user.pointer({ keys: '[/MouseLeft]', target: document.body })
}

async function getDragHandle(tile: HTMLElement) {
  const handle = tile.closest<HTMLElement>('[role="group"]')!
  await waitFor(() => expect(handle).toHaveAttribute('aria-describedby'))
  return handle
}

async function expectKeyboardDragBlocked(user: ReturnType<typeof userEvent.setup>, tile: HTMLElement) {
  const handle = await getDragHandle(tile)
  expect(handle).toHaveAttribute('aria-disabled', 'false')
  expect(tile).not.toHaveAttribute('aria-disabled', 'true')
  expect(tile.closest('[aria-disabled="true"]')).toBeNull()

  act(() => handle.focus())
  expect(handle).toHaveFocus()
  await user.keyboard(' ')
  expect(dnd.manager?.dragOperation.status.idle).toBe(true)
  await user.keyboard('{Enter}')
  expect(dnd.manager?.dragOperation.status.idle).toBe(true)
}

describe('MiniAppsPage', () => {
  beforeAll(installDndDomStubs)

  beforeEach(() => {
    mocks.language = 'zh-CN'
    mocks.apps = [
      stubApp({ appId: 'chatgpt', name: 'ChatGPT', url: 'https://chat.openai.com', logo: 'chat-logo' }),
      stubApp({ appId: 'gemini', name: 'Gemini', url: 'https://gemini.google.com', logo: 'gemini-logo' })
    ]
    mocks.allApps = []
    mocks.pinned = []
    mocks.openedKeepAliveMiniApps = []
    mocks.updateAppStatus.mockClear()
    mocks.hideMiniApp.mockReset().mockImplementation((appId: string) => mocks.updateAppStatus(appId, 'disabled'))
    mocks.removeCustomMiniApp.mockClear()
    mocks.reorderMiniAppsByStatus.mockReset().mockResolvedValue(undefined)
    mocks.openTab.mockClear()
    mocks.request.mockReset().mockResolvedValue(null)
    mocks.toastError.mockClear()
    mocks.useMiniAppVisibility.mockClear()
    ;(window as unknown as { toast: { success: () => void; error: () => void; warning: () => void } }).toast = {
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn()
    }
  })

  it('filters mini apps by search', () => {
    render(<MiniAppsPage />)

    expect(screen.getByText('ChatGPT')).toBeInTheDocument()
    expect(screen.getByText('Gemini')).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('common.search'), { target: { value: 'chat' } })

    expect(screen.getByText('ChatGPT')).toBeInTheDocument()
    expect(screen.queryByText('Gemini')).not.toBeInTheDocument()
  })

  it('announces localized display names across drag start, over, end, and cancel without exposing raw app IDs', async () => {
    const user = userEvent.setup()
    mocks.apps.push(
      stubApp({ appId: 'yuanbao', name: 'Yuanbao', nameKey: 'mini_apps.yuanbao', url: 'https://yuanbao.tencent.com' })
    )
    render(<MiniAppsPage />)

    const handle = await getDragHandle(screen.getByRole('button', { name: '腾讯元宝' }))
    const instructions = document.getElementById(handle.getAttribute('aria-describedby')!)
    expect(instructions?.textContent).toBe(zhCN['miniApp.drag.instructions'])
    expect(instructions?.textContent).not.toContain('To pick up a draggable item')

    const expectAnnouncement = async (message: string) => {
      await waitFor(
        () => {
          const liveRegion = document.body.querySelector('[role="status"][aria-live="polite"]')
          expect(liveRegion?.textContent).toBe(message)
          expect(liveRegion?.textContent).not.toMatch(/yuanbao|chatgpt|Picked up draggable item/)
        },
        { timeout: 1500 }
      )
    }

    await movePointerPastDragThreshold(user, '腾讯元宝')
    await waitFor(() => expect(dnd.manager?.dragOperation.status.dragging).toBe(true))
    await expectAnnouncement('已拿起 腾讯元宝。')

    // The live region debounces drag-over updates, so wait before releasing the pointer.
    act(() => void dnd.manager?.actions.setDropTarget('chatgpt'))
    await expectAnnouncement('腾讯元宝 移动到 ChatGPT 上方。')
    await user.pointer({ keys: '[/MouseLeft]', target: document.body })
    await expectAnnouncement('已放下 腾讯元宝。')

    await movePointerPastDragThreshold(user, 'ChatGPT')
    await waitFor(() => expect(dnd.manager?.dragOperation.status.dragging).toBe(true))
    await expectAnnouncement('已拿起 ChatGPT。')
    await user.keyboard('{Escape}')
    await expectAnnouncement('已取消对 ChatGPT 的重新排序。')
    await user.pointer({ keys: '[/MouseLeft]', target: document.body })
  })

  it('refreshes drag screen-reader instructions when the UI language changes', async () => {
    const { rerender } = render(<MiniAppsPage />)
    const handle = await getDragHandle(screen.getByRole('button', { name: 'ChatGPT' }))
    expect(document.getElementById(handle.getAttribute('aria-describedby')!)?.textContent).toBe(
      zhCN['miniApp.drag.instructions']
    )

    mocks.language = 'en-US'
    rerender(<MiniAppsPage />)

    const nextHandle = await getDragHandle(screen.getByRole('button', { name: 'ChatGPT' }))
    await waitFor(() =>
      expect(document.getElementById(nextHandle.getAttribute('aria-describedby')!)?.textContent).toBe(
        enUS['miniApp.drag.instructions']
      )
    )
  })

  it('shows the new visible order while saving and resumes sorting after the list refreshes', async () => {
    const user = userEvent.setup()
    const [chatgpt, defaultGemini] = mocks.apps
    const gemini: MiniApp = { ...defaultGemini, status: 'pinned', orderKey: 'a1' }
    const claude = stubApp({ appId: 'claude', name: 'Claude', url: 'https://claude.ai', orderKey: 'a2' })
    mocks.apps = [chatgpt, gemini, claude]
    mocks.allApps = mocks.apps
    mocks.pinned = [gemini]
    const save = Promise.withResolvers<void>()
    mocks.reorderMiniAppsByStatus.mockReturnValueOnce(save.promise)
    const { rerender } = render(<MiniAppsPage />)

    await dragApp(user, 'Claude', chatgpt.appId)

    expect(appGridOrder()).toEqual(['Claude', 'ChatGPT', 'Gemini', 'miniApp.add.title'])
    const catalog = screen.getByRole('heading', { name: 'miniApp.builtin.not_installed' }).closest('section')!
    expect(within(catalog).getByRole('button', { name: 'Notes' })).toBeInTheDocument()
    expect(within(catalog).getByRole('button', { name: 'Draw' })).toBeInTheDocument()
    expect(mocks.reorderMiniAppsByStatus).toHaveBeenCalledExactlyOnceWith('visible', [claude, chatgpt, gemini])

    const geminiTile = screen.getByRole('button', { name: 'Gemini' })
    await expectKeyboardDragBlocked(user, geminiTile)
    await dragApp(user, 'Gemini', claude.appId, { disabled: true })
    expect(mocks.reorderMiniAppsByStatus).toHaveBeenCalledTimes(1)
    geminiTile.focus()
    await user.keyboard('{Enter}')
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('/app/mini-app/gemini', {
      title: 'Gemini',
      icon: 'gemini-logo'
    })
    await user.click(geminiTile)
    expect(mocks.openTab).toHaveBeenCalledTimes(2)
    expect(mocks.openTab).toHaveBeenLastCalledWith('/app/mini-app/gemini', { title: 'Gemini', icon: 'gemini-logo' })

    await act(async () => save.resolve())
    const renamedClaude = { ...claude, name: 'Claude Updated' }
    mocks.apps = [renamedClaude, chatgpt, gemini]
    rerender(<MiniAppsPage />)
    expect(appGridOrder()).toEqual(['Claude Updated', 'ChatGPT', 'Gemini', 'miniApp.add.title'])

    await dragApp(user, 'Gemini', claude.appId)
    expect(mocks.reorderMiniAppsByStatus).toHaveBeenNthCalledWith(2, 'visible', [gemini, renamedClaude, chatgpt])
  })

  it('opens a dragged app only on the subsequent independent click', async () => {
    const user = userEvent.setup()
    render(<MiniAppsPage />)

    await dragApp(user, 'ChatGPT', 'gemini')
    expect(mocks.openTab).toHaveBeenCalledTimes(0)

    await user.click(screen.getByRole('button', { name: 'ChatGPT' }))
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('/app/mini-app/chatgpt', {
      title: 'ChatGPT',
      icon: 'chat-logo'
    })
  })

  it('restores the saved order and allows retry when saving fails', async () => {
    const user = userEvent.setup()
    const [chatgpt, gemini] = mocks.apps
    const save = Promise.withResolvers<void>()
    mocks.reorderMiniAppsByStatus.mockReturnValueOnce(save.promise)
    render(<MiniAppsPage />)

    await dragApp(user, 'Gemini', chatgpt.appId)
    expect(appGridOrder()).toEqual(['Gemini', 'ChatGPT', 'miniApp.add.title'])

    await act(async () => save.reject(new Error('Save failed')))
    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith('miniApp.reorder_failed')
    expect(appGridOrder()).toEqual(['ChatGPT', 'Gemini', 'miniApp.add.title'])

    await dragApp(user, 'Gemini', chatgpt.appId)
    expect(mocks.reorderMiniAppsByStatus).toHaveBeenNthCalledWith(2, 'visible', [gemini, chatgpt])
  })

  it('keeps search results clickable and allows sorting again after clearing search', async () => {
    const user = userEvent.setup()
    const [chatgpt, gemini] = mocks.apps
    const claude = stubApp({ appId: 'claude', name: 'Claude', url: 'https://claude.ai' })
    mocks.apps = [chatgpt, gemini, claude]
    render(<MiniAppsPage />)

    const search = screen.getByPlaceholderText('common.search')
    await user.type(search, '.com')
    const chatgptTile = screen.getByRole('button', { name: 'ChatGPT' })
    await expectKeyboardDragBlocked(user, chatgptTile)
    await dragApp(user, 'ChatGPT', gemini.appId, { disabled: true })
    expect(mocks.reorderMiniAppsByStatus).not.toHaveBeenCalled()
    expect(appGridOrder()).toEqual(['ChatGPT', 'Gemini', 'miniApp.add.title'])
    await user.click(chatgptTile)
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('/app/mini-app/chatgpt', {
      title: 'ChatGPT',
      icon: 'chat-logo'
    })

    chatgptTile.focus()
    await user.keyboard('{Enter}')
    expect(mocks.openTab).toHaveBeenCalledTimes(2)
    expect(mocks.openTab).toHaveBeenLastCalledWith('/app/mini-app/chatgpt', { title: 'ChatGPT', icon: 'chat-logo' })

    await user.clear(search)
    await dragApp(user, 'Gemini', chatgpt.appId)
    expect(mocks.reorderMiniAppsByStatus).toHaveBeenCalledExactlyOnceWith('visible', [gemini, chatgpt, claude])
  })

  it('tabs directly to an installed tile and launches it with Enter in the grid and during search', async () => {
    const user = userEvent.setup()
    render(<MiniAppsPage />)

    // Let dnd-kit's accessibility plugin update the drag activators before testing Tab order.
    await waitFor(() => expect(document.querySelector('[aria-roledescription="draggable"]')).not.toBeNull())

    const search = screen.getByPlaceholderText('common.search')
    const chatgpt = screen.getByRole('button', { name: 'ChatGPT' })
    search.focus()
    await user.tab()
    expect(chatgpt).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('/app/mini-app/chatgpt', {
      title: 'ChatGPT',
      icon: 'chat-logo'
    })
    expect(dnd.manager?.dragOperation.status.idle).toBe(true)

    const [, addTile] = screen.getAllByRole('button', { name: 'miniApp.add.title' })
    const grid = addTile.parentElement!
    for (const tile of [chatgpt, screen.getByRole('button', { name: 'Gemini' })]) {
      const interactiveAncestor = tile.parentElement!.closest('[role="button"], [tabindex="0"]')
      expect(grid.contains(interactiveAncestor)).toBe(false)
    }

    mocks.openTab.mockClear()
    await user.type(search, 'chat')
    screen.getByRole('button', { name: 'common.clear' }).focus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'ChatGPT' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(mocks.openTab).toHaveBeenCalledExactlyOnceWith('/app/mini-app/chatgpt', {
      title: 'ChatGPT',
      icon: 'chat-logo'
    })
  })

  it('finds a translated tile by its displayed name, original name, and URL', async () => {
    const user = userEvent.setup()
    mocks.apps.push(
      stubApp({ appId: 'yuanbao', name: 'Yuanbao', nameKey: 'mini_apps.yuanbao', url: 'https://yuanbao.tencent.com' })
    )
    render(<MiniAppsPage />)

    const search = screen.getByPlaceholderText('common.search')
    expect(screen.getByRole('button', { name: '腾讯元宝' })).toBeInTheDocument()
    for (const query of ['腾讯元宝', '元宝', 'YUANBAO', 'tencent.com']) {
      await user.clear(search)
      await user.type(search, query)
      expect(screen.getByRole('button', { name: '腾讯元宝' })).toBeInTheDocument()
      expect(screen.queryByText('Gemini')).not.toBeInTheDocument()
    }
  })

  it('edits the latest app data after a non-visual configuration update', async () => {
    const user = userEvent.setup()
    mocks.apps = [
      stubApp({
        appId: 'custom',
        name: 'Custom App',
        url: 'https://custom.example.com',
        presetMiniAppId: null,
        configuration: { theme: 'light' }
      })
    ]
    const view = render(<MiniAppsPage />)

    mocks.apps = [
      stubApp({
        appId: 'custom',
        name: 'Custom App',
        url: 'https://custom.example.com',
        presetMiniAppId: null,
        configuration: { theme: 'dark' }
      })
    ]
    view.rerender(<MiniAppsPage />)

    await user.click(screen.getByRole('button', { name: 'common.edit' }))
    expect(screen.getByTestId('new-mini-app-panel')).toHaveAttribute('data-configuration', '{"theme":"dark"}')
  })

  it('opens the selected mini app without changing the tab contract', () => {
    render(<MiniAppsPage />)

    fireEvent.click(screen.getByRole('button', { name: 'ChatGPT' }))

    expect(mocks.openTab).toHaveBeenCalledWith('/app/mini-app/chatgpt', {
      title: 'ChatGPT',
      icon: 'chat-logo'
    })
  })

  it('keeps context menu actions wired to mini app mutations', async () => {
    mocks.apps = [
      stubApp({
        appId: 'custom',
        name: 'Custom App',
        url: 'https://custom.example.com',
        logo: 'custom-logo',
        presetMiniAppId: null
      })
    ]

    render(<MiniAppsPage />)

    fireEvent.click(screen.getByRole('button', { name: 'miniApp.add_to_launchpad' }))
    await waitFor(() => expect(mocks.updateAppStatus).toHaveBeenCalledWith('custom', 'pinned'))

    fireEvent.click(screen.getByRole('button', { name: 'miniApp.sidebar.hide.title' }))
    await waitFor(() => expect(mocks.updateAppStatus).toHaveBeenCalledWith('custom', 'disabled'))

    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }))
    expect(screen.getByTestId('new-mini-app-panel')).toHaveAttribute('data-app-id', 'custom')

    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }))
    expect(mocks.removeCustomMiniApp).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toHaveTextContent('settings.miniApps.custom.remove_confirm_title')

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
    expect(mocks.removeCustomMiniApp).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'common.delete' }))
    await waitFor(() => expect(mocks.removeCustomMiniApp).toHaveBeenCalledWith('custom'))
  })

  it('adds a launchpad entry that opens the add dialog in create mode', () => {
    render(<MiniAppsPage />)
    // The install panel has no toolbar entry of its own any more: packages are a tab of
    // the add dialog, and only a builtin tile mounts the standalone panel.
    expect(screen.queryByRole('button', { name: 'miniApp.install.title' })).toBeNull()
    expect(screen.queryByTestId('new-mini-app-panel')).toBeNull()

    const addEntries = screen.getAllByRole('button', { name: 'miniApp.add.title' })
    expect(addEntries).toHaveLength(2)

    fireEvent.click(addEntries[1])
    expect(screen.getByTestId('new-mini-app-panel')).toHaveAttribute('data-app-id', '')
  })

  it('requests an install preview for a dropped .miniapp package', async () => {
    const fileApi = window.api.file as typeof window.api.file & { getPathForFile: (file: File) => string }
    const nativeFile = new File(['package'], 'example.miniapp')
    const convertedFile = new File(['package'], 'example.miniapp')
    fileApi.getPathForFile = vi.fn((file) => (file === nativeFile ? '/tmp/example.miniapp' : ''))
    const { container } = render(<MiniAppsPage />)
    const page = container.querySelector('[data-ui="mini-apps.view"]')
    const item = { kind: 'file', type: '', getAsFile: () => convertedFile }

    fireEvent.dragEnter(page!, { dataTransfer: { files: [], items: [item], types: ['Files'], dropEffect: 'none' } })
    expect(await within(page as HTMLElement).findByRole('status')).toHaveTextContent('miniApp.install.drop_here')

    fireEvent.drop(page!, {
      dataTransfer: { files: [nativeFile], items: [item], types: ['Files'], dropEffect: 'none' }
    })

    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith('mini_app.install.preview_file', {
        filePath: '/tmp/example.miniapp'
      })
    })
    expect(fileApi.getPathForFile).toHaveBeenCalledWith(nativeFile)
    expect(within(page as HTMLElement).queryByRole('status')).toBeNull()
  })

  it('rejects drops that are not exactly one .miniapp package', async () => {
    const fileApi = window.api.file as typeof window.api.file & { getPathForFile: (file: File) => string }
    fileApi.getPathForFile = vi.fn(() => '/tmp/notes.txt')
    const { container } = render(<MiniAppsPage />)
    const page = container.querySelector('[data-ui="mini-apps.view"]')

    fireEvent.drop(page!, {
      dataTransfer: { files: [new File(['notes'], 'notes.txt')], types: ['Files'], dropEffect: 'none' }
    })

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('miniApp.install.drop_invalid'))
    expect(fileApi.getPathForFile).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalledWith('mini_app.install.preview_file', expect.anything())
  })

  it('leaves file drag handling to the add dialog while it is open', () => {
    const fileApi = window.api.file as typeof window.api.file & { getPathForFile: (file: File) => string }
    fileApi.getPathForFile = vi.fn(() => '/tmp/example.miniapp')
    const { container } = render(<MiniAppsPage />)
    const page = container.querySelector('[data-ui="mini-apps.view"]')
    const file = new File(['package'], 'example.miniapp')
    const dataTransfer = { files: [file], types: ['Files'], dropEffect: 'none' }

    fireEvent.click(screen.getAllByRole('button', { name: 'miniApp.add.title' })[0])
    fireEvent.dragEnter(page!, { dataTransfer })
    fireEvent.drop(page!, { dataTransfer })

    expect(within(page as HTMLElement).queryByRole('status')).toBeNull()
    expect(fileApi.getPathForFile).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalledWith('mini_app.install.preview_file', expect.anything())
  })

  it('offers an uninstalled builtin, and routes it to consent rather than open', () => {
    mocks.apps = []
    mocks.allApps = []
    render(<MiniAppsPage />)

    expect(screen.getByText('miniApp.builtin.not_installed')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Notes' }))

    // The id goes to the CONSENT flow (the panel requests `preview_builtin` itself);
    // the installed tile's handler would open a tab for an app with no files on disk.
    expect(screen.getByTestId('install-mini-app-panel')).toHaveAttribute(
      'data-builtin-app-id',
      'com.cherrystudio.miniapp.notes'
    )
    expect(mocks.openTab).not.toHaveBeenCalled()
  })

  it('drops installed builtins from the offer', () => {
    // `stubApp` defaults `presetMiniAppId` to `appId`, which is what the installer
    // writes for an official package — the real predicate, not a stand-in.
    const installed = ['com.cherrystudio.miniapp.notes', 'com.cherrystudio.miniapp.draw'].map((appId) =>
      stubApp({ appId, name: appId, url: `cherry-miniapp://${appId}/index.html` })
    )
    mocks.apps = installed
    mocks.allApps = installed

    render(<MiniAppsPage />)

    // BOTH catalog entries installed, or the section stays up for the remaining offer
    // and the assertion tests the fixture, not the filter.
    expect(screen.queryByText('miniApp.builtin.not_installed')).toBeNull()
  })

  it('does not re-offer an installed builtin the user disabled', () => {
    // `allApps` is the load-bearing choice: `miniApps` omits disabled rows, so a
    // disabled official app would be re-offered an install that must fail on its id.
    const hidden = ['com.cherrystudio.miniapp.notes', 'com.cherrystudio.miniapp.draw'].map((appId) =>
      stubApp({ appId, name: appId, url: `cherry-miniapp://${appId}/index.html`, status: 'disabled' })
    )
    mocks.apps = []
    mocks.allApps = hidden

    render(<MiniAppsPage />)

    expect(screen.queryByText('miniApp.builtin.not_installed')).toBeNull()
  })
})

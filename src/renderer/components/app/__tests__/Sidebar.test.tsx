// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactElement, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as UIModule from '@cherrystudio/ui'
import enUs from '@renderer/i18n/locales/en-us.json'
import i18n from '@renderer/i18n/resolver'
import { createSidebarShortcutId, type SidebarShortcutItem } from '@shared/data/preference/preferenceTypes'

import { createSidebarShortcutTarget } from '../../../utils/sidebar'
import type { ResolvedSidebarEntry } from '../../Sidebar'
import type * as SidebarConstantsModule from '../../Sidebar/constants'
import type * as SidebarFooterModule from '../../Sidebar/SidebarFooter'

const mocks = vi.hoisted(() => ({
  isLinux: false,
  isMac: false,
  isWin: false,
  hasUnread: false,
  activate: vi.fn(),
  edition: 'cn' as 'cn' | 'global',
  registryResolve: vi.fn(),
  remove: vi.fn(),
  reorder: vi.fn(),
  setSidebarWidth: vi.fn(),
  lastVisibleWidth: 50,
  setLastVisibleWidth: vi.fn(),
  resolutions: [] as any[],
  sidebarWidth: 170,
  subscribePromptSeen: true,
  shortcuts: [] as any[],
  showUpdatePopup: vi.fn()
}))

vi.unmock('@cherrystudio/ui')

vi.mock(import('@renderer/utils/platform'), async (importOriginal) => ({
  ...(await importOriginal()),
  get isLinux() {
    return mocks.isLinux
  },
  get isMac() {
    return mocks.isMac
  },
  get isWin() {
    return mocks.isWin
  }
}))

vi.mock('@renderer/hooks/useAppEdition', () => ({
  useAppEdition: () => mocks.edition
}))

vi.mock('@data/hooks/useCache', () => ({
  usePersistCache: (key: string) =>
    key === 'ui.sidebar.last_visible_width'
      ? [mocks.lastVisibleWidth, mocks.setLastVisibleWidth]
      : [
          key === 'ui.cherry_cloud.subscribe_prompt_seen' ? mocks.subscribePromptSeen : mocks.sidebarWidth,
          mocks.setSidebarWidth
        ],
  useCache: () => [{ available: false, downloaded: false, info: null }, vi.fn()]
}))
vi.mock('@data/hooks/usePreference', () => ({ usePreference: () => ['User', vi.fn()] }))
vi.mock('@renderer/hooks/useAvatar', () => ({ default: () => null }))
vi.mock('@renderer/hooks/useMiniAppPopup', () => ({ useMiniAppPopup: () => ({ openSmartMiniApp: vi.fn() }) }))
vi.mock('@renderer/hooks/useOpenReleaseNotes', () => ({ useOpenReleaseNotes: () => vi.fn() }))
vi.mock('@renderer/hooks/useSidebarShortcuts', () => ({
  useSidebarShortcuts: () => ({ shortcuts: mocks.shortcuts, remove: mocks.remove, reorder: mocks.reorder })
}))
vi.mock('../sidebarShortcuts', () => ({
  useSidebarNavigationSnapshot: () => ({ url: '/' }),
  useResolvedSidebarShortcuts: (shortcuts: SidebarShortcutItem[]) =>
    shortcuts.map((item) =>
      item.target.locator.providerId === 'core.launchpad'
        ? { status: 'resolved', shortcut: item, resource: { label: 'title.launchpad', renderIcon: () => null } }
        : mocks.resolutions.find(({ shortcut }) => shortcut.id === item.id)
    ),
  useSidebarShortcutActivation: () => mocks.activate,
  useSidebarShortcutRegistry: () => ({ resolve: mocks.registryResolve })
}))
vi.mock('../../UserAccountPanel', async () => {
  const { DropdownMenuItem } = await vi.importActual<typeof UIModule>('@cherrystudio/ui')
  return {
    UserAccountPanel: ({ onRequestClose, children }: { onRequestClose?: () => void; children?: ReactNode }) => (
      <>
        <DropdownMenuItem data-testid="account-menu" onSelect={() => onRequestClose?.()}>
          account-menu
        </DropdownMenuItem>
        {children}
      </>
    )
  }
})
vi.mock('../../layout/ShellTabBarActions', () => ({
  AppUpdateButton: () => (
    <button type="button" aria-label="Install update" onClick={mocks.showUpdatePopup}>
      update
    </button>
  )
}))
vi.mock('../../NotificationCenter', () => ({
  useNotificationCenter: () => ({ hasUnread: mocks.hasUnread })
}))

vi.mock('../../Sidebar', async () => {
  const constants = await vi.importActual<typeof SidebarConstantsModule>('../../Sidebar/constants')
  const { SidebarFooter } = await vi.importActual<typeof SidebarFooterModule>('../../Sidebar/SidebarFooter')

  const renderEntry = (entry: ResolvedSidebarEntry) => (
    <li key={entry.key} aria-label={entry.label}>
      <button
        type="button"
        data-ui={entry.dataUi}
        aria-disabled={entry.disabled || undefined}
        onClick={() => !entry.disabled && entry.onOpen()}>
        {entry.label}
      </button>
      {entry.contextMenuItems
        ?.filter((item) => item.type === 'command')
        .map((item) => (
          <button key={item.id} type="button" disabled={item.enabled === false} onClick={item.run}>
            {item.label}
          </button>
        ))}
    </li>
  )

  return {
    getSidebarDisplayWidthCss: constants.getSidebarDisplayWidthCss,
    getSidebarLayout: constants.getSidebarLayout,
    normalizeSidebarWidth: constants.normalizeSidebarWidth,
    SIDEBAR_ICON_WIDTH: constants.SIDEBAR_ICON_WIDTH,
    Sidebar: ({
      width = 170,
      entries,
      fixedEntry,
      isFloating = false,
      floatingOpen = true,
      onEntriesReorder,
      onHoverChange,
      actions,
      renderUserTrigger,
      user,
      userAction
    }: {
      width?: number
      entries: ResolvedSidebarEntry[]
      fixedEntry?: ResolvedSidebarEntry
      isFloating?: boolean
      floatingOpen?: boolean
      onEntriesReorder: (event: { oldIndex: number; newIndex: number }) => void
      onHoverChange?: (visible: boolean) => void
      actions?: ReactNode | ((layout: 'full' | 'icon', onOverlayOpenChange?: (open: boolean) => void) => ReactNode)
      renderUserTrigger?: (trigger: ReactElement) => ReactElement
      user?: { name: string; avatar?: string; indicator?: ReactNode; onClick?: () => void }
      userAction?: ReactNode | ((layout: 'full' | 'icon', onOverlayOpenChange?: (open: boolean) => void) => ReactNode)
    }) => {
      if (isFloating && !floatingOpen) return null

      const shellLayout = constants.getSidebarLayout(width)
      // The real dock passes its visible band through. A hidden dock's flyout is a full sheet.
      const footerLayout = !isFloating && shellLayout === 'icon' ? 'icon' : 'full'

      return (
        <div
          data-testid={isFloating ? 'floating-sidebar' : 'docked-sidebar'}
          onMouseEnter={() => onHoverChange?.(true)}>
          <div data-testid="sidebar-footer-user">
            <SidebarFooter
              layout={footerLayout}
              actions={actions}
              user={user}
              userAction={userAction}
              renderUserTrigger={renderUserTrigger}
            />
          </div>
          <ol aria-label="shortcuts">{entries.map(renderEntry)}</ol>
          {fixedEntry && <ul aria-label="fixed shortcut">{renderEntry(fixedEntry)}</ul>}
          <button type="button" onClick={() => onEntriesReorder({ oldIndex: 0, newIndex: 1 })}>
            reorder
          </button>
        </div>
      )
    }
  }
})
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

import Sidebar from '../Sidebar'
import { CORE_SIDEBAR_SHORTCUT_PROVIDERS } from '../sidebarShortcuts/providers'

function shortcut(providerId: string, resourceId: string, fallbackLabel?: string): SidebarShortcutItem {
  const target = createSidebarShortcutTarget(providerId, resourceId)
  return { type: 'shortcut', id: createSidebarShortcutId(target), target, fallbackLabel }
}

function renderedShortcutLabels(): Array<string | null> {
  return within(screen.getByRole('list', { name: 'shortcuts' }))
    .getAllByRole('listitem')
    .map((item) => item.getAttribute('aria-label'))
}

describe('app Sidebar', () => {
  beforeEach(() => {
    mocks.isLinux = false
    mocks.hasUnread = false
    vi.clearAllMocks()
    mocks.isMac = false
    mocks.isWin = false
    mocks.shortcuts = []
    mocks.resolutions = []
    mocks.sidebarWidth = 170
    mocks.subscribePromptSeen = true
    mocks.registryResolve.mockReturnValue({ activate: mocks.activate })
    mocks.activate.mockResolvedValue(undefined)
    mocks.reorder.mockResolvedValue(undefined)
  })

  it('shows one fixed Launchpad entry and reorders only saved shortcuts', async () => {
    const marketplace = shortcut('core.app', 'marketplace')
    const notes = shortcut('core.app', 'notes')
    mocks.shortcuts = [marketplace, notes]
    mocks.resolutions = mocks.shortcuts.map((item) => ({
      status: 'resolved',
      shortcut: item,
      resource: { label: item.target.locator.resourceId, renderIcon: () => null }
    }))
    const user = userEvent.setup()
    render(<Sidebar />)

    const entry = within(screen.getByRole('list', { name: 'fixed shortcut' })).getByRole('listitem', {
      name: 'title.launchpad'
    })
    expect(screen.getAllByRole('button', { name: 'title.launchpad' })).toHaveLength(1)
    expect(within(entry).queryByRole('button', { name: 'launchpad.unpin_from_sidebar' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'reorder' }))
    expect(mocks.reorder).toHaveBeenCalledWith([notes, marketplace])
  })

  it('opens the fixed Launchpad entry with an empty preference and dismisses the floating sidebar', async () => {
    const launchpad = shortcut('core.launchpad', 'launchpad')
    mocks.sidebarWidth = 0
    const user = userEvent.setup()
    render(<Sidebar />)
    fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))

    const floating = screen.getByTestId('floating-sidebar')
    await user.click(within(floating).getByRole('button', { name: 'title.launchpad' }))

    expect(mocks.activate).toHaveBeenCalledWith(
      expect.anything(),
      launchpad.target,
      expect.objectContaining({ label: 'title.launchpad' }),
      'current'
    )
    expect(floating).not.toBeInTheDocument()
  })

  it.each([
    [170, 'sidebar', 'tabs', 0],
    [0, 'tabs', 'sidebar', 170]
  ])('switches the navigation mode from an account menu at sidebar width %s', async (width, current, next, target) => {
    mocks.sidebarWidth = width
    mocks.lastVisibleWidth = 170
    const user = userEvent.setup()
    render(<Sidebar />)
    if (width === 0) fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))
    const sidebar = screen.getByTestId(width === 0 ? 'floating-sidebar' : 'docked-sidebar')
    await user.click(within(sidebar).getByRole('button', { name: 'User' }))
    act(() => screen.getByRole('menuitem', { name: 'sidebar.navigation_mode' }).focus())
    await user.keyboard('{ArrowRight}')

    const currentMode = await screen.findByRole('menuitemradio', { name: `sidebar.navigation_mode.${current}` })
    expect(currentMode).toHaveAttribute('aria-checked', 'true')
    await user.click(screen.getByRole('menuitemradio', { name: `sidebar.navigation_mode.${next}` }))

    await waitFor(() => expect(mocks.setSidebarWidth).toHaveBeenCalledWith(target))
    if (next === 'tabs') expect(mocks.setLastVisibleWidth).toHaveBeenCalledWith(width)
    // Let the mode switch hand off focus before the next test mounts its account menu.
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    expect(screen.queryByLabelText('sidebar.account_menu')).not.toBeInTheDocument()
  })

  it.each([50, 170, 0])('dismisses the account menu on window blur at sidebar width %s', async (width) => {
    mocks.sidebarWidth = width
    const user = userEvent.setup()
    render(<Sidebar />)
    if (width === 0) fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))
    const sidebar = screen.getByTestId(width === 0 ? 'floating-sidebar' : 'docked-sidebar')
    await user.click(within(sidebar).getByRole('button', { name: 'User' }))
    expect(screen.getByLabelText('sidebar.account_menu')).toBeVisible()
    fireEvent.blur(within(screen.getByLabelText('sidebar.account_menu')).getAllByRole('menuitem')[0])
    expect(screen.getByLabelText('sidebar.account_menu')).toBeVisible()
    fireEvent.blur(window)
    expect(screen.queryByLabelText('sidebar.account_menu')).not.toBeInTheDocument()
    fireEvent.focus(window)
    expect(screen.queryByLabelText('sidebar.account_menu')).not.toBeInTheDocument()
  })

  describe.each(['macOS', 'Windows', 'Linux'] as const)('%s sidebar settings', (platform) => {
    it.each([170, 50, 0])('uses the account menu without a separate settings button at width %s', async (width) => {
      mocks.isLinux = platform === 'Linux'
      mocks.isMac = platform === 'macOS'
      mocks.isWin = platform === 'Windows'
      mocks.sidebarWidth = width
      const user = userEvent.setup()
      render(<Sidebar isFullscreen={mocks.isMac} />)
      if (width === 0) fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))
      const sidebar = screen.getByTestId(width === 0 ? 'floating-sidebar' : 'docked-sidebar')
      expect(within(sidebar).queryByRole('button', { name: 'settings.title' })).not.toBeInTheDocument()
      await user.click(within(sidebar).getByRole('button', { name: 'User' }))
      expect(screen.getByLabelText('sidebar.account_menu')).toBeVisible()
    })
  })

  it('shows unread state on the account trigger without clearing it when opening the menu', async () => {
    mocks.hasUnread = true
    const user = userEvent.setup()
    const view = render(<Sidebar />)
    expect(screen.getByRole('button', { name: 'User' })).toHaveAccessibleDescription('notification.center.unread')
    await user.click(screen.getByRole('button', { name: 'User' }))
    expect(screen.getByTestId('account-menu')).toBeVisible()
    expect(screen.getByRole('button', { name: 'User' })).toHaveAccessibleDescription('notification.center.unread')
    mocks.hasUnread = false
    view.rerender(<Sidebar />)
    expect(screen.getByRole('button', { name: 'User' })).not.toHaveAttribute('aria-describedby')
  })

  it('opens and closes the anchored account menu from the sidebar identity', async () => {
    const user = userEvent.setup()
    render(<Sidebar />)

    expect(screen.queryByTestId('account-menu')).not.toBeInTheDocument()

    await user.click(within(screen.getByTestId('sidebar-footer-user')).getByRole('button', { name: 'User' }))
    expect(screen.getByTestId('account-menu')).toBeVisible()
    expect(screen.getByLabelText('sidebar.account_menu')).toBeVisible()

    await user.click(screen.getByTestId('account-menu'))
    expect(screen.queryByTestId('account-menu')).not.toBeInTheDocument()
  })

  it('returns focus to the avatar on close and focuses the first account action for keyboard access', async () => {
    const user = userEvent.setup()
    render(<Sidebar />)
    const avatar = screen.getByRole('button', { name: 'User' })

    await user.click(avatar)
    expect(screen.getByTestId('account-menu')).toBeVisible()

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('account-menu')).not.toBeInTheDocument())
    await waitFor(() => expect(avatar).toHaveFocus())
    await user.keyboard('{Enter}')

    await waitFor(() => expect(screen.getByTestId('account-menu')).toHaveFocus())
  })

  it('marks the account avatar until a Subscribe touchpoint has been used', async () => {
    mocks.subscribePromptSeen = false
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) =>
      route === 'cherry_cloud.account.get'
        ? {
            ok: true,
            data: {
              status: { phase: 'signed-out', accountId: null, displayName: null, scopeId: 'out', revision: 1 },
              reason: 'initial',
              account: { freshness: 'unknown', error: null },
              models: { freshness: 'unknown', error: null },
              plans: { freshness: 'unknown', error: null }
            }
          }
        : { ok: true, data: undefined }
    )
    const { unmount } = render(<Sidebar />)

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'User' })).toHaveAccessibleDescription(
        'settings.subscription.go_to_subscribe'
      )
    )

    unmount()
    mocks.subscribePromptSeen = true
    render(<Sidebar />)

    expect(screen.getByRole('button', { name: 'User' })).not.toHaveAccessibleDescription()
  })

  it('does not mark the account avatar in the global edition', async () => {
    mocks.subscribePromptSeen = false
    mocks.edition = 'global'
    vi.mocked(window.api.ipcApi.request).mockImplementation(async (route) =>
      route === 'cherry_cloud.account.get'
        ? {
            ok: true,
            data: {
              status: { phase: 'signed-out', accountId: null, displayName: null, scopeId: 'out', revision: 1 },
              reason: 'initial',
              account: { freshness: 'unknown', error: null },
              models: { freshness: 'unknown', error: null },
              plans: { freshness: 'unknown', error: null }
            }
          }
        : { ok: true, data: undefined }
    )

    try {
      render(<Sidebar />)
      // A signed-out status would light the dot in the China edition as soon as it resolves.
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)))

      expect(screen.queryByRole('status', { name: 'settings.subscription.go_to_subscribe' })).not.toBeInTheDocument()
    } finally {
      mocks.edition = 'cn'
    }
  })

  it('does not reopen the account menu after resizing the sidebar to hidden', async () => {
    const user = userEvent.setup()
    const view = render(<Sidebar />)

    await user.click(within(screen.getByTestId('sidebar-footer-user')).getByRole('button', { name: 'User' }))
    expect(screen.getByTestId('account-menu')).toBeVisible()

    mocks.sidebarWidth = 0
    view.rerender(<Sidebar />)
    fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))

    expect(screen.getByTestId('floating-sidebar')).toBeVisible()
    expect(screen.queryByTestId('account-menu')).not.toBeInTheDocument()
  })

  it('clears a previous hover reveal when hiding the sidebar again', () => {
    mocks.sidebarWidth = 0
    const view = render(<Sidebar />)
    fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))
    expect(screen.getByTestId('floating-sidebar')).toBeVisible()

    mocks.sidebarWidth = 200
    view.rerender(<Sidebar />)
    mocks.sidebarWidth = 0
    view.rerender(<Sidebar />)

    expect(screen.queryByTestId('floating-sidebar')).not.toBeInTheDocument()
    fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))
    expect(screen.getByTestId('floating-sidebar')).toBeVisible()
  })

  it('keeps the update action independent from the account menu', async () => {
    const user = userEvent.setup()
    render(<Sidebar />)

    await user.click(screen.getByRole('button', { name: 'Install update' }))

    expect(mocks.showUpdatePopup).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('account-menu')).not.toBeInTheDocument()
  })

  it.each([170, 50, 0])('moves help into the account menu at sidebar width %s', async (width) => {
    mocks.sidebarWidth = width
    const user = userEvent.setup()
    render(<Sidebar />)
    if (width === 0) fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))
    const sidebar = screen.getByTestId(width === 0 ? 'floating-sidebar' : 'docked-sidebar')

    expect(screen.queryByRole('button', { name: 'help.title' })).not.toBeInTheDocument()

    await user.click(within(sidebar).getByRole('button', { name: 'User' }))
    const accountMenu = screen.getByLabelText('sidebar.account_menu')
    await user.click(within(accountMenu).getByRole('menuitem', { name: 'help.title' }))

    expect(screen.getByRole('menuitem', { name: 'help.whats_new' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: 'help.guide' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: 'settings.about.feedback.diagnostics.title' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: 'help.feedback' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: 'settings.doctor.entry.title' })).toBeVisible()

    await user.keyboard('{ArrowRight}{Enter}')
    await waitFor(() => expect(screen.queryByLabelText('sidebar.account_menu')).not.toBeInTheDocument())
    // Opening a tab does not move DOM focus, so focus returns to the avatar instead of the document.
    // A hidden sidebar's flyout unmounts with the menu, so there is no avatar to return to.
    if (width !== 0) await waitFor(() => expect(within(sidebar).getByRole('button', { name: 'User' })).toHaveFocus())
  })

  it('closes the help submenu and then the account menu on successive Escape presses', async () => {
    const user = userEvent.setup()
    render(<Sidebar />)
    const avatar = screen.getByRole('button', { name: 'User' })

    act(() => avatar.focus())
    await user.keyboard('{Enter}')
    expect(screen.getByLabelText('sidebar.account_menu')).toBeVisible()

    const trigger = screen.getByRole('menuitem', { name: 'help.title' })
    act(() => trigger.focus())
    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'help.whats_new' })).toHaveFocus())

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'help.whats_new' })).not.toBeInTheDocument())
    expect(screen.getByLabelText('sidebar.account_menu')).toBeVisible()
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByLabelText('sidebar.account_menu')).not.toBeInTheDocument())
    await waitFor(() => expect(avatar).toHaveFocus())
  })

  it('closes both menus and gives focus to the feedback dialog', async () => {
    const user = userEvent.setup()
    render(<Sidebar />)

    await user.click(screen.getByRole('button', { name: 'User' }))
    await user.click(screen.getByRole('menuitem', { name: 'help.title' }))
    await user.keyboard('{ArrowRight}{ArrowDown}{ArrowDown}{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'help.feedback' })).toHaveFocus()
    await user.keyboard('{Enter}')

    const dialog = await screen.findByRole('dialog', { name: 'settings.about.feedback.dialog.title' })
    expect(screen.queryByLabelText('sidebar.account_menu')).not.toBeInTheDocument()
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: /settings.about.feedback.diagnostics.title/ })).toHaveFocus()
    )
  })

  it('starts dismissing the floating sidebar before shortcut activation finishes', async () => {
    const user = userEvent.setup()
    const target = shortcut('core.app', 'scheduled_tasks')
    mocks.sidebarWidth = 0
    mocks.shortcuts = [target]
    mocks.resolutions = [
      { status: 'resolved', shortcut: target, resource: { label: 'Scheduled Tasks', renderIcon: () => null } }
    ]
    mocks.activate.mockReturnValueOnce(new Promise<void>(() => {}))
    render(<Sidebar />)

    fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))
    const floating = screen.getByTestId('floating-sidebar')
    await user.click(within(floating).getByRole('button', { name: 'Scheduled Tasks' }))

    expect(mocks.activate).toHaveBeenCalledOnce()
    expect(floating).not.toBeInTheDocument()
  })

  it.each([
    [170, 'core.app', 'scheduled_tasks'],
    [50, 'core.launchpad', 'launchpad'],
    [0, 'core.app', 'scheduled_tasks']
  ] as const)('opens a shortcut in a new tab from the menu at sidebar width %s', async (width, providerId, id) => {
    const user = userEvent.setup()
    const item = shortcut(providerId, id)
    const provider = CORE_SIDEBAR_SHORTCUT_PROVIDERS.find((candidate) => candidate.id === providerId)!
    const resource = (await provider.resolveMany([item.target])).get(item.id)
    const isLaunchpad = providerId === 'core.launchpad'
    mocks.sidebarWidth = width
    mocks.registryResolve.mockReturnValue(provider)
    if (!isLaunchpad) {
      mocks.shortcuts = [item]
      mocks.resolutions = [{ status: 'resolved', shortcut: item, resource }]
    }
    render(<Sidebar />)
    if (width === 0) fireEvent.mouseEnter(screen.getByTestId('docked-sidebar'))

    const sidebar = within(screen.getByTestId(width === 0 ? 'floating-sidebar' : 'docked-sidebar'))
    const shortcuts = within(sidebar.getByRole('list', { name: isLaunchpad ? 'fixed shortcut' : 'shortcuts' }))
    expect(shortcuts.getByRole('button', { name: 'tab.open_in_new_window' })).toBeVisible()
    await user.click(shortcuts.getByRole('button', { name: 'common.open_in_new_tab' }))
    expect(mocks.activate).toHaveBeenCalledWith(
      provider,
      item.target,
      isLaunchpad ? expect.objectContaining({ label: 'title.launchpad' }) : resource,
      'new-tab'
    )
  })

  it.each([
    [170, 'personal_assistant', 'Personal Assistant'],
    [50, 'personal_assistant', 'Personal Assistant'],
    [170, 'projects', 'Projects'],
    [50, 'projects', 'Projects']
  ] as const)('wires the app shortcut in the sidebar at width %s (%s)', async (width, app, name) => {
    const user = userEvent.setup()
    await i18n.init({ lng: 'en-US', resources: { 'en-US': { translation: enUs } }, keySeparator: false })
    const item = shortcut('core.app', app)
    const provider = CORE_SIDEBAR_SHORTCUT_PROVIDERS.find((candidate) => candidate.id === 'core.app')!
    const resource = (await provider.resolveMany([item.target])).get(item.id)
    expect(resource?.label).toBe(name)

    mocks.sidebarWidth = width
    mocks.registryResolve.mockReturnValue(provider)
    mocks.shortcuts = [item]
    mocks.resolutions = [{ status: 'resolved', shortcut: item, resource }]
    render(<Sidebar />)

    const shortcuts = within(screen.getByRole('list', { name: 'shortcuts' }))
    await user.click(shortcuts.getByRole('button', { name }))
    expect(mocks.activate).toHaveBeenCalledWith(provider, item.target, resource, 'current')

    await user.click(shortcuts.getByRole('button', { name: 'tab.open_in_new_window' }))
    expect(mocks.activate).toHaveBeenLastCalledWith(provider, item.target, resource, 'new-window')
  })

  it('keeps a missing resource in place, disables activation, and allows removal', () => {
    const missing = shortcut('core.knowledge-base', 'missing', 'Lost Knowledge Base')
    mocks.shortcuts = [missing]
    mocks.resolutions = [{ status: 'missing', shortcut: missing }]

    render(<Sidebar />)

    expect(screen.getByRole('button', { name: 'Lost Knowledge Base' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Lost Knowledge Base' }))
    expect(mocks.activate).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'launchpad.unpin_from_sidebar' }))
    expect(mocks.remove).toHaveBeenCalledWith(missing.target)
  })

  it('keeps the dropped order visible until the preference write confirms it', async () => {
    const first = shortcut('core.knowledge-base', 'one', 'One')
    const second = shortcut('core.topic', 'two', 'Two')
    const firstResolution = { status: 'missing', shortcut: first }
    const secondResolution = { status: 'unavailable', shortcut: second }
    let finishReorder: () => void = vi.fn()
    mocks.reorder.mockReturnValue(
      new Promise<void>((resolve) => {
        finishReorder = resolve
      })
    )
    mocks.shortcuts = [first, second]
    mocks.resolutions = [firstResolution, secondResolution]

    const { rerender } = render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'reorder' }))

    expect(renderedShortcutLabels()).toEqual(['Two', 'One'])
    expect(mocks.reorder).toHaveBeenCalledWith([second, first])

    mocks.shortcuts = [second, first]
    mocks.resolutions = [secondResolution, firstResolution]
    rerender(<Sidebar />)
    act(() => finishReorder())

    await waitFor(() => expect(renderedShortcutLabels()).toEqual(['Two', 'One']))
  })

  it('restores the persisted order when a drag write fails', async () => {
    const first = shortcut('core.knowledge-base', 'one', 'One')
    const second = shortcut('core.topic', 'two', 'Two')
    mocks.reorder.mockRejectedValue(new Error('write failed'))
    mocks.shortcuts = [first, second]
    mocks.resolutions = [
      { status: 'missing', shortcut: first },
      { status: 'unavailable', shortcut: second }
    ]

    render(<Sidebar />)
    fireEvent.click(screen.getByRole('button', { name: 'reorder' }))

    expect(renderedShortcutLabels()).toEqual(['Two', 'One'])
    await waitFor(() => expect(renderedShortcutLabels()).toEqual(['One', 'Two']))
  })

  it('exposes data-ui="sidebar.extensions" on the core.app:marketplace list entry and not in the footer', () => {
    const agents = shortcut('core.app', 'agents')
    const marketplace = shortcut('core.app', 'marketplace')
    mocks.shortcuts = [agents, marketplace]
    mocks.resolutions = [
      {
        status: 'resolved',
        shortcut: agents,
        resource: { label: 'title.work', renderIcon: () => null }
      },
      {
        status: 'resolved',
        shortcut: marketplace,
        resource: { label: 'extensions.title', renderIcon: () => null }
      }
    ]

    render(<Sidebar />)

    expect(
      within(screen.getByTestId('sidebar-footer-user')).queryByRole('button', { name: 'extensions.title' })
    ).not.toBeInTheDocument()

    const list = screen.getByRole('list', { name: 'shortcuts' })
    const agentsButton = within(list).getByRole('button', { name: 'title.work' })
    const extensionsButton = within(list).getByRole('button', { name: 'extensions.title' })

    expect(agentsButton).not.toHaveAttribute('data-ui')
    expect(extensionsButton).toHaveAttribute('data-ui', 'sidebar.extensions')

    fireEvent.click(extensionsButton)
    expect(mocks.activate).toHaveBeenCalledWith(
      expect.anything(),
      marketplace.target,
      mocks.resolutions[1].resource,
      'current'
    )
  })
})

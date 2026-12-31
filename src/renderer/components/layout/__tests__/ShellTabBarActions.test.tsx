// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import type * as UpdateCheckModule from '@renderer/services/AppUpdateCheckService'
import type * as Platform from '@renderer/utils/platform'
let appUpdateCheckService: typeof UpdateCheckModule.appUpdateCheckService

import type * as UpdateButtonModule from '../AppUpdateButton'
import type * as ShellModule from '../ShellTabBarActions'
let AppUpdateButton: typeof UpdateButtonModule.AppUpdateButton
let ShellTabBarActions: typeof ShellModule.ShellTabBarActions

beforeEach(async () => {
  vi.resetModules()
  ;({ appUpdateCheckService } = await import('@renderer/services/AppUpdateCheckService'))
  appUpdateCheckService.registerUpdateDialog(async () => ({ show: mocks.showUpdatePopup }))
  ;({ AppUpdateButton } = await import('../AppUpdateButton'))
  ;({ ShellTabBarActions } = await import('../ShellTabBarActions'))
})

const { mocks, updateState } = vi.hoisted(() => ({
  mocks: {
    showSearchPopup: vi.fn(),
    showUpdatePopup: vi.fn(),
    hasUnread: false,
    subscribe: false,
    isMac: true
  },
  updateState: {
    available: false,
    downloaded: false,
    info: null as { version: string } | null
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn()
    })
  }
}))

vi.unmock('@cherrystudio/ui')
vi.unmock('@data/hooks/useCache')

vi.mock('@renderer/hooks/useAppUpdateState', () => ({
  useAppUpdateState: () => ({ appUpdateState: updateState, updateAppUpdateState: vi.fn() })
}))

vi.mock('@renderer/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof Platform>()),
  get isMac() {
    return mocks.isMac
  }
}))

vi.mock('@renderer/components/GlobalSearch/GlobalSearchPopup', () => ({
  default: {
    show: mocks.showSearchPopup
  },
  preloadGlobalSearchPanel: vi.fn()
}))

vi.mock('@renderer/components/command', () => ({
  CommandTooltip: ({ children }: { children: React.ReactNode }) => children
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'globalSearch.open': 'Open global search',
        'settings.about.updateAvailable': 'Found new version',
        'settings.title': 'Settings',
        'sidebar.account_menu': 'Account menu'
      })[key] ?? key
  })
}))

vi.mock('../../WindowControls', () => ({
  WindowControls: () => null
}))
vi.mock('../../NotificationCenter', () => ({ useNotificationCenter: () => ({ hasUnread: mocks.hasUnread }) }))
vi.mock('@renderer/hooks/useCherryCloudPlans', () => ({ useCherryCloudSubscribeReminder: () => mocks.subscribe }))

vi.mock('../../UserAccountPanel', () => ({ UserAccountPanel: () => <div>Account actions</div> }))
vi.mock('../HelpMenu', () => ({ HelpMenu: () => null }))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  MockCacheUtils.resetMocks()
  mocks.isMac = true
  mocks.hasUnread = false
  mocks.subscribe = false
  updateState.available = false
  updateState.downloaded = false
  updateState.info = null
})

describe('ShellTabBarActions', () => {
  it('does not duplicate the notification bell while the sidebar is visible', () => {
    render(<ShellTabBarActions />)
    expect(screen.queryByRole('button', { name: 'Notification center' })).not.toBeInTheDocument()
  })
  it('opens global search from the action area', async () => {
    const user = userEvent.setup()

    render(<ShellTabBarActions />)

    await user.click(screen.getByRole('button', { name: 'Open global search' }))

    expect(mocks.showSearchPopup).toHaveBeenCalledTimes(1)
  })

  it('shows a ready update and opens its dialog directly', async () => {
    const user = userEvent.setup()
    updateState.available = true
    updateState.downloaded = true
    updateState.info = { version: '2.0.0' }

    render(<AppUpdateButton />)

    const updateButton = screen.getByRole('button', { name: 'Found new version' })

    await user.click(updateButton)

    await waitFor(() => {
      expect(mocks.showUpdatePopup).toHaveBeenCalledWith({ releaseInfo: updateState.info })
    })
  })

  it('does not open a stale release when the channel session changes while the dialog loads', async () => {
    updateState.available = true
    updateState.downloaded = true
    updateState.info = { version: '2.0.0' }
    render(<ShellTabBarActions />)

    // The click returns before the dialog import settles, so the session can change first.
    const presented = vi.spyOn(appUpdateCheckService, 'presentDownloadedUpdate')
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Found new version' }))
      const presentation = presented.mock.results[0]?.value
      if (!(presentation instanceof Promise)) throw new Error('presentDownloadedUpdate did not return its promise')
      const epoch = appUpdateCheckService.invalidateSharedUpdateCheck()
      expect(appUpdateCheckService.isActiveUpdateSession()).toBe(false)
      appUpdateCheckService.resumeSharedUpdateSession(epoch)
      expect(appUpdateCheckService.isActiveUpdateSession()).toBe(true)
      appUpdateCheckService.setUpdateNotice('settings.about.updateNotAvailable')
      await presentation

      expect(mocks.showUpdatePopup).not.toHaveBeenCalled()
      expect(appUpdateCheckService.readUpdateNotice()).toBe('settings.about.updateNotAvailable')
    } finally {
      presented.mockRestore()
    }
  })

  it('keeps the update action hidden until the update is ready to install', () => {
    updateState.available = true
    updateState.info = { version: '2.0.0' }

    render(<AppUpdateButton />)

    expect(screen.queryByRole('button', { name: 'Found new version' })).not.toBeInTheDocument()
  })

  it('keeps the ready update out of the tab bar when the full sidebar owns it', () => {
    cacheService.setPersist('ui.sidebar.width', 180)
    updateState.available = true
    updateState.downloaded = true
    updateState.info = { version: '2.0.0' }

    render(<ShellTabBarActions />)

    expect(screen.queryByRole('button', { name: 'Found new version' })).not.toBeInTheDocument()
  })

  it('opens the account menu from the right action area when the sidebar is hidden', async () => {
    cacheService.setPersist('ui.sidebar.width', 0)
    const user = userEvent.setup()
    render(<ShellTabBarActions />)

    const trigger = screen.getByRole('button', { name: 'Account menu' })
    expect(within(trigger).getByRole('img')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument()
    await user.click(trigger)
    expect(within(screen.getByRole('menu', { name: 'Account menu' })).getByText('Account actions')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu', { name: 'Account menu' })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('announces outstanding reminders on the tab bar account button until each is cleared', () => {
    cacheService.setPersist('ui.sidebar.width', 0)
    mocks.hasUnread = mocks.subscribe = true
    const { rerender } = render(<ShellTabBarActions />)
    const trigger = screen.getByRole('button', { name: 'Account menu' })
    expect(trigger).toHaveAccessibleDescription('notification.center.unread · settings.subscription.go_to_subscribe')
    mocks.hasUnread = false
    rerender(<ShellTabBarActions />)
    expect(trigger).toHaveAccessibleDescription('settings.subscription.go_to_subscribe')
    mocks.subscribe = false
    rerender(<ShellTabBarActions />)
    expect(trigger).not.toHaveAccessibleDescription()
  })

  it('leaves the non-macOS account menu out of the right action area when the sidebar is hidden', () => {
    mocks.isMac = false
    cacheService.setPersist('ui.sidebar.width', 0)
    render(<ShellTabBarActions />)

    expect(screen.queryByRole('button', { name: 'Account menu' })).not.toBeInTheDocument()
  })

  it.each([50, 170])('leaves the account menu to the sidebar at width %s', (width) => {
    cacheService.setPersist('ui.sidebar.width', width)
    render(<ShellTabBarActions />)

    expect(screen.queryByRole('button', { name: 'Account menu' })).not.toBeInTheDocument()
  })
})

// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as RendererIpc from '@renderer/ipc'
import type * as AppErrorDetailService from '@renderer/services/AppErrorDetailService'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { MiniApp as MiniAppType } from '@shared/data/types/miniApp'

const calculatorApp: MiniAppType = {
  kind: 'site',
  appId: 'calculator',
  presetMiniAppId: 'calculator',
  status: 'pinned',
  orderKey: 'a0',
  name: 'Calculator',
  url: 'https://calc.example',
  logo: 'calculator-logo'
}

const mocks = vi.hoisted(() => ({
  openTab: vi.fn(),
  updateAppStatus: vi.fn(() => Promise.resolve()),
  hideMiniApp: vi.fn(() => Promise.resolve()),
  removeCustomMiniApp: vi.fn(() => Promise.resolve()),
  toggleMiniApp: vi.fn(),
  pinned: [] as MiniAppType[],
  openedKeepAliveMiniApps: [] as MiniAppType[],
  sidebarFavoriteIds: [] as string[],
  ipcRequest: vi.fn(),
  openErrorDetail: vi.fn()
}))

vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof RendererIpc>()),
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@renderer/services/AppErrorDetailService', async (importOriginal) => ({
  ...(await importOriginal<typeof AppErrorDetailService>()),
  appErrorDetailService: { openAppErrorDetail: mocks.openErrorDetail }
}))

vi.mock('../PermissionChecklist', () => ({ PermissionChecklist: () => null }))

vi.mock('@cherrystudio/ui', () => ({
  Alert: ({ children, role }: { children: ReactNode; role?: string }) => <div role={role ?? 'alert'}>{children}</div>,
  Button: ({ children, loading, variant, size, ...props }: Record<string, any>) => {
    void loading
    void variant
    void size
    return (
      <button type="button" {...props}>
        {children}
      </button>
    )
  },
  Dialog: ({
    children,
    open,
    onOpenChange
  }: {
    children: ReactNode
    open: boolean
    onOpenChange?: (open: boolean) => void
  }) =>
    open ? (
      <div data-testid="ui-dialog">
        {children}
        <button type="button" onClick={() => onOpenChange?.(false)}>
          dismiss-dialog
        </button>
      </div>
    ) : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  ConfirmDialog: ({ open }: { open?: boolean }) => (open ? <div role="dialog" /> : null),
  IndicatorLight: () => <div data-testid="indicator-light" />,
  // The hover text is rendered inline so a case can read what the dot means.
  Tooltip: ({ children, content, isDisabled }: { children: ReactNode; content?: ReactNode; isDisabled?: boolean }) => (
    <div>
      {children}
      {!isDisabled && content}
    </div>
  )
}))

// An independently tested child (its own suite next door); the real panel pulls the
// model selector, which needs far more of `@cherrystudio/ui` than this file's stand-in.
// A call-recording boundary: it shows which app it was opened for and can ask to close.
vi.mock('../MiniAppDetailPanel', () => ({
  default: ({ appId, open, onClose }: { appId: string; open?: boolean; onClose?: () => void }) => (
    <div role="dialog" aria-label="mini-app-detail" data-app-id={appId} hidden={!open}>
      <button type="button" onClick={onClose}>
        close-detail
      </button>
    </div>
  )
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn()
    })
  }
}))

vi.mock('@renderer/components/command', () => ({
  CommandContextMenu: ({
    children,
    contributions
  }: {
    children: ReactNode
    contributions: Array<{ id: string; label: string; run: () => void }>
  }) => (
    <div>
      {children}
      {contributions.map((item) => (
        <button key={item.id} type="button" onClick={item.run}>
          {item.label}
        </button>
      ))}
    </div>
  )
}))

vi.mock('@renderer/components/icons/MiniAppIcon', () => ({
  default: ({ app }: { app: MiniAppType }) => <div data-testid={`mini-app-icon-${app.appId}`} />
}))

vi.mock('@renderer/components/MarqueeText', () => ({
  default: ({ children }: { children: ReactNode }) => <span>{children}</span>
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'

import MiniApp from '../MiniApp'

type TestMiniAppProps = Omit<
  ComponentProps<typeof MiniApp>,
  | 'onOpen'
  | 'onUpdateStatus'
  | 'onHide'
  | 'onRemoveCustom'
  | 'onToggleSidebarFavorite'
  | 'isPinned'
  | 'isSidebarFavorite'
  | 'isOpened'
  | 'isActive'
>

const TestMiniApp = (props: TestMiniAppProps) => {
  const { app } = props
  return (
    <MiniApp
      {...props}
      onOpen={(appId, displayName, icon) =>
        mocks.openTab(`/app/mini-app/${appId}`, {
          title: displayName,
          icon
        })
      }
      onUpdateStatus={mocks.updateAppStatus}
      onHide={mocks.hideMiniApp}
      onRemoveCustom={mocks.removeCustomMiniApp}
      onToggleSidebarFavorite={mocks.toggleMiniApp}
      isPinned={mocks.pinned.some((item) => item.appId === app.appId)}
      isSidebarFavorite={mocks.sidebarFavoriteIds.includes(app.appId)}
      isOpened={mocks.openedKeepAliveMiniApps.some((item) => item.appId === app.appId)}
      isActive={false}
    />
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  MockUseCacheUtils.resetMocks()
  mocks.pinned = []
  mocks.openedKeepAliveMiniApps = []
  mocks.sidebarFavoriteIds = []
})

describe('MiniApp launchpad pin menu', () => {
  it.each(['Enter', ' '])('opens the mini app tab with the %j key', (key) => {
    render(<TestMiniApp app={calculatorApp} variant="launchpad" />)
    fireEvent.keyDown(screen.getByRole('button', { name: 'Calculator' }), { key })

    expect(mocks.openTab).toHaveBeenCalledWith('/app/mini-app/calculator', {
      title: 'Calculator',
      icon: 'calculator-logo'
    })
  })

  it('adds an enabled mini app to launchpad by pinning status', () => {
    const enabledApp = { ...calculatorApp, status: 'enabled' as const }

    render(<TestMiniApp app={enabledApp} variant="launchpad" />)
    fireEvent.click(screen.getByRole('button', { name: 'miniApp.add_to_launchpad' }))

    expect(mocks.updateAppStatus).toHaveBeenCalledWith('calculator', 'pinned')
  })

  it('keeps Details on a failed pin under the status-change step', async () => {
    mocks.updateAppStatus.mockImplementationOnce(() => Promise.reject(new Error('database is locked')))

    render(<TestMiniApp app={{ ...calculatorApp, status: 'enabled' }} variant="launchpad" />)
    fireEvent.click(screen.getByRole('button', { name: 'miniApp.add_to_launchpad' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'miniApp.pin_failed',
          data: expect.objectContaining({
            errorContext: expect.objectContaining({ operation: 'miniapp.update_status', source: 'miniapp' })
          })
        })
      )
    )
  })

  // Another window can delete the row first; the factory's English text must not be the only copy, nor Details lost.
  it.each([
    ['pin', 'miniApp.add_to_launchpad', mocks.updateAppStatus],
    ['hide', 'miniApp.sidebar.hide.title', mocks.hideMiniApp]
  ])('names a stale app on a failed %s and keeps the cause in Details', async (_, action, mutation) => {
    mutation.mockImplementationOnce(() => Promise.reject(DataApiErrorFactory.notFound('MiniApp', 'calculator')))

    render(<TestMiniApp app={{ ...calculatorApp, status: 'enabled' }} variant="launchpad" />)
    fireEvent.click(screen.getByRole('button', { name: action }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    const payload = vi.mocked(toast.error).mock.calls[0][0] as { title: string; data: Record<string, any> }
    expect(payload.title).toBe('miniApp.error.not_found')
    expect(payload.data.suppressDetail).toBeUndefined()
    expect(payload.data.errorContext).toMatchObject({
      message: "MiniApp with id 'calculator' not found",
      operation: 'miniapp.update_status',
      recordId: 'calculator',
      source: 'miniapp'
    })
  })

  it('adds a mini app to sidebar favorites', () => {
    const enabledApp = { ...calculatorApp, status: 'enabled' as const }

    render(<TestMiniApp app={enabledApp} variant="launchpad" />)
    fireEvent.click(screen.getByRole('button', { name: 'miniApp.add_to_sidebar' }))

    expect(mocks.toggleMiniApp).toHaveBeenCalledWith('calculator')
  })

  it('removes a mini app from sidebar favorites', () => {
    mocks.sidebarFavoriteIds = ['calculator', 'weather']
    mocks.pinned = [calculatorApp]

    render(<TestMiniApp app={calculatorApp} variant="launchpad" />)
    fireEvent.click(screen.getByRole('button', { name: 'miniApp.remove_from_sidebar' }))

    expect(mocks.toggleMiniApp).toHaveBeenCalledWith('calculator')
  })

  it('removes a pinned mini app from launchpad by restoring enabled status', () => {
    mocks.pinned = [calculatorApp]

    render(<TestMiniApp app={calculatorApp} variant="launchpad" />)
    fireEvent.click(screen.getByRole('button', { name: 'miniApp.remove_from_launchpad' }))

    expect(mocks.updateAppStatus).toHaveBeenCalledWith('calculator', 'enabled')
  })
})

describe('MiniApp installed-app menu', () => {
  const installedApp: MiniAppType = {
    appId: 'com.example.mygame',
    presetMiniAppId: null,
    kind: 'app',
    version: '1.0.0',
    nameI18n: { en: 'My Game' },
    aiModelId: null,
    aiQuickModelId: null,
    status: 'pinned',
    orderKey: 'a0',
    name: 'My Game',
    url: 'cherry-miniapp://com.example.mygame/index.html'
  }

  it('offers view-details but neither edit nor delete for an installed app', () => {
    // An installed app's `presetMiniAppId` is null too, so the old condition showed both —
    // and the service layer now refuses them, turning a rule into an error toast.
    render(<TestMiniApp app={installedApp} variant="launchpad" onEditCustom={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'miniApp.detail.open' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'common.edit' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'common.delete' })).toBeNull()
  })

  it('still offers edit and delete for a user-added site', () => {
    // Negative control: gating on `kind` must not take the menu away from the rows it
    // was written for. Without this, hiding the items unconditionally also passes.
    const site: MiniAppType = { ...calculatorApp, appId: 'my-site', presetMiniAppId: null }

    render(<TestMiniApp app={site} variant="launchpad" onEditCustom={vi.fn()} />)

    expect(screen.getByRole('button', { name: 'common.edit' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.delete' })).toBeInTheDocument()
  })

  it('opens the detail panel for THIS app from the menu and takes it down on close', () => {
    // The bug this guards: a "View details" entry that exists but is wired to nothing,
    // or a panel that cannot be dismissed — the menu case above proves only the label.
    render(<TestMiniApp app={installedApp} variant="launchpad" />)
    expect(screen.queryByRole('dialog', { name: 'mini-app-detail' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'miniApp.detail.open' }))
    expect(screen.getByRole('dialog', { name: 'mini-app-detail' })).toHaveAttribute('data-app-id', installedApp.appId)

    fireEvent.click(screen.getByRole('button', { name: 'close-detail' }))
    expect(screen.queryByRole('dialog', { name: 'mini-app-detail' })).toBeNull()
  })
})

describe('MiniApp attention badge', () => {
  it('lights the badge on the app the host flagged, and on no other', () => {
    // Two tiles, one flagged: a badge keyed on "any app needs attention" rather than
    // THIS app lights both, and a single-tile case cannot tell the two apart.
    const weatherApp: MiniAppType = { ...calculatorApp, appId: 'weather', presetMiniAppId: 'weather', name: 'Weather' }
    MockUseCacheUtils.setSharedCacheValue('mini_app.attention', [
      { appId: 'weather', updateVersion: '1.2.0', pendingPermissions: [], updating: null }
    ])

    render(
      <>
        <TestMiniApp app={calculatorApp} variant="launchpad" />
        <TestMiniApp app={weatherApp} variant="launchpad" />
      </>
    )

    const badges = screen.getAllByTestId('attention-badge')
    expect(badges).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Weather' })).toContainElement(badges[0])
  })

  it('shows the download wedge instead of the dot while an update lands, and offers no second update', () => {
    MockUseCacheUtils.setSharedCacheValue('mini_app.attention', [
      {
        appId: calculatorApp.appId,
        updateVersion: '1.2.0',
        pendingPermissions: [],
        updating: { version: '1.2.0', fraction: 0.4 }
      }
    ])
    render(<TestMiniApp app={calculatorApp} variant="launchpad" />)

    expect(screen.getByTestId('update-progress')).toBeInTheDocument()
    expect(screen.queryByTestId('attention-badge')).toBeNull()
    expect(screen.getByText('miniApp.attention.updating')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'miniApp.menu.updating' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'miniApp.menu.update' })).toBeNull()
  })

  // The dialog traps focus, so a Details entry that only lives in the window-level toast is unreachable by keyboard.
  it('keeps a failed pending grant inside its dialog with keyboard-reachable Details, cleared on retry and close', async () => {
    MockUseCacheUtils.setSharedCacheValue('mini_app.attention', [
      { appId: calculatorApp.appId, updateVersion: null, pendingPermissions: ['storage.clear'], updating: null }
    ])
    mocks.ipcRequest.mockRejectedValueOnce(new Error('grant store locked')).mockRejectedValueOnce(new Error('again'))
    const user = userEvent.setup()
    render(<TestMiniApp app={calculatorApp} variant="launchpad" />)

    await user.click(screen.getByRole('button', { name: 'miniApp.menu.grant_pending' }))
    await user.click(screen.getByRole('button', { name: 'miniApp.detail.grant_pending' }))

    const alert = await within(screen.getByTestId('ui-dialog')).findByRole('alert')
    expect(alert).toHaveTextContent('miniApp.detail.action_failed')
    expect(alert).not.toHaveTextContent('grant store locked')
    expect(toast.error).not.toHaveBeenCalled()

    const details = within(alert).getByRole('button', { name: /common\.detail/ })
    for (let step = 0; step < 20 && document.activeElement !== details; step++) await user.tab()
    expect(details).toHaveFocus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(mocks.openErrorDetail).toHaveBeenCalledTimes(1))
    expect(mocks.openErrorDetail.mock.calls[0][0].context).toMatchObject({
      message: 'grant store locked',
      operation: 'miniapp.grant.approve_pending',
      recordId: calculatorApp.appId,
      source: 'miniapp'
    })

    // A retry replaces the old failure with its own.
    await user.click(screen.getByRole('button', { name: 'miniApp.detail.grant_pending' }))
    await waitFor(() => expect(mocks.ipcRequest).toHaveBeenCalledTimes(2))
    await user.click(within(screen.getByRole('alert')).getByRole('button', { name: /common\.detail/ }))
    await waitFor(() => expect(mocks.openErrorDetail).toHaveBeenCalledTimes(2))
    expect(mocks.openErrorDetail.mock.calls[1][0].context).toMatchObject({ message: 'again' })

    await user.click(screen.getByRole('button', { name: 'dismiss-dialog' }))
    await user.click(screen.getByRole('button', { name: 'miniApp.menu.grant_pending' }))
    expect(within(screen.getByTestId('ui-dialog')).queryByRole('alert')).toBeNull()
  })

  // Escape closes the dialog mid-request; the late failure has no dialog left to show it in.
  it('reports a pending grant that fails after the dialog closed through a toast, not on the next open', async () => {
    MockUseCacheUtils.setSharedCacheValue('mini_app.attention', [
      { appId: calculatorApp.appId, updateVersion: null, pendingPermissions: ['storage.clear'], updating: null }
    ])
    const answer = Promise.withResolvers<never>()
    mocks.ipcRequest.mockReturnValueOnce(answer.promise)
    const user = userEvent.setup()
    render(<TestMiniApp app={calculatorApp} variant="launchpad" />)

    await user.click(screen.getByRole('button', { name: 'miniApp.menu.grant_pending' }))
    await user.click(screen.getByRole('button', { name: 'miniApp.detail.pending_snooze' }))
    await user.click(screen.getByRole('button', { name: 'dismiss-dialog' }))
    const failure = new Error('grant store locked')
    await act(async () => answer.reject(failure))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'miniApp.detail.action_failed',
          cause: failure,
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              source: 'miniapp',
              operation: 'miniapp.grant.snooze_pending',
              recordId: calculatorApp.appId
            })
          })
        })
      )
    )
    await user.click(screen.getByRole('button', { name: 'miniApp.menu.grant_pending' }))
    expect(within(screen.getByTestId('ui-dialog')).queryByRole('alert')).toBeNull()
  })

  it('says why on hover and offers the action in the menu', async () => {
    // The dot alone is a riddle: hovering the icon names the reason, and the context menu
    // carries the matching action — an update item, a grant item, or both.
    MockUseCacheUtils.setSharedCacheValue('mini_app.attention', [
      { appId: calculatorApp.appId, updateVersion: '1.2.0', pendingPermissions: ['storage.clear'], updating: null }
    ])
    render(<TestMiniApp app={calculatorApp} variant="launchpad" />)

    expect(screen.getByText('miniApp.attention.update')).toBeInTheDocument()
    expect(screen.getByText('miniApp.attention.pending')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'miniApp.menu.update' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'miniApp.menu.grant_pending' })).toBeInTheDocument()
  })
})

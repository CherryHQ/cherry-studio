import { EventEmitter } from 'events'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  platformState,
  windowManagerMock,
  mainWindowServiceMock,
  createFakeWindow,
  plantWindow,
  preferenceServiceMock
} = vi.hoisted(() => {
  const platformState = { isMac: false, isWin: false, isLinux: true }

  const preferenceServiceMock = {
    get: vi.fn((key: string): unknown => (key === 'app.zoom_factor' ? 1.5 : false)),
    subscribeChange: vi.fn(() => vi.fn())
  }

  const createFakeWindow = () => {
    let destroyed = false
    const window = Object.assign(new EventEmitter(), {
      webContents: { on: vi.fn(), setWindowOpenHandler: vi.fn(), setZoomFactor: vi.fn() },
      isDestroyed: () => destroyed,
      destroy: () => {
        destroyed = true
        window.emit('closed')
        window.removeAllListeners()
      }
    })
    return window
  }

  const windows = new Map<string, unknown>()
  const plantWindow = (id: string, window: unknown) => {
    windows.set(id, window)
  }

  let createdListener: ((managed: { id: string; window: unknown }) => void) | undefined
  let nextId = 1
  const windowManagerMock = {
    onWindowCreatedByType: vi.fn((_type: string, listener: (managed: { id: string; window: unknown }) => void) => {
      createdListener = listener
      return { dispose: () => (createdListener = undefined) }
    }),
    open: vi.fn(() => {
      const id = `quick-${nextId++}`
      const window = createFakeWindow()
      windows.set(id, window)
      createdListener?.({ id, window })
      return id
    }),
    close: vi.fn((id: string) => {
      ;(windows.get(id) as ReturnType<typeof createFakeWindow> | undefined)?.destroy?.()
      windows.delete(id)
    }),
    getWindow: vi.fn((id: string) => windows.get(id))
  }

  let mainCreatedListener: ((window: unknown) => void) | undefined
  const mainWindowServiceMock = {
    onMainWindowCreated: vi.fn((listener: (window: unknown) => void) => {
      mainCreatedListener = listener
      return { dispose: () => (mainCreatedListener = undefined) }
    }),
    fireMainWindowCreated: (window: unknown) => mainCreatedListener?.(window)
  }

  return {
    platformState,
    windowManagerMock,
    mainWindowServiceMock,
    createFakeWindow,
    plantWindow,
    preferenceServiceMock
  }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    WindowManager: windowManagerMock,
    MainWindowService: mainWindowServiceMock,
    PreferenceService: preferenceServiceMock
  })
})

vi.mock('@main/core/platform', () => ({
  get isMac() {
    return platformState.isMac
  },
  get isWin() {
    return platformState.isWin
  },
  get isLinux() {
    return platformState.isLinux
  }
}))

const { appHideMock } = vi.hoisted(() => ({
  appHideMock: vi.fn()
}))

vi.mock('electron', () => ({
  app: { hide: appHideMock },
  BrowserWindow: { getFocusedWindow: vi.fn(() => null) },
  screen: {
    getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
    getDisplayNearestPoint: vi.fn(() => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }))
  }
}))

import { BaseService } from '@main/core/lifecycle'

import { QuickAssistantService } from '../QuickAssistantService'

const trackedDisposableCount = (service: QuickAssistantService) =>
  (service as unknown as { _disposables: unknown[] })._disposables.length

describe('QuickAssistantService disposable tracking', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    // Keep platform at the upstream default; the Windows suite below mutates
    // platformState and must not leak into these tests if order ever changes.
    platformState.isMac = false
    platformState.isWin = false
    platformState.isLinux = true
  })

  it('does not accumulate disposables across quick window recreation', async () => {
    const service = new QuickAssistantService()
    await service._doInit()
    const baseline = trackedDisposableCount(service)

    for (let i = 0; i < 5; i++) {
      await service._doActivate()
      await service._doDeactivate()
    }

    expect(trackedDisposableCount(service)).toBe(baseline)
  })

  it('does not accumulate disposables across main window recreation', async () => {
    const service = new QuickAssistantService()
    await service._doInit()
    const baseline = trackedDisposableCount(service)

    for (let i = 0; i < 5; i++) {
      const mainWindow = createFakeWindow()
      mainWindowServiceMock.fireMainWindowCreated(mainWindow)
      mainWindow.destroy()
    }

    expect(trackedDisposableCount(service)).toBe(baseline)
  })
})

function createMockWindow(overrides: Record<string, unknown> = {}) {
  return {
    isDestroyed: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isMinimized: vi.fn(() => false),
    isFocused: vi.fn(() => true),
    setAlwaysOnTop: vi.fn(),
    setOpacity: vi.fn(),
    minimize: vi.fn(),
    restore: vi.fn(),
    hide: vi.fn(),
    show: vi.fn(),
    blur: vi.fn(),
    focus: vi.fn(),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 550, height: 400 })),
    setPosition: vi.fn(),
    setBounds: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    ...overrides
  }
}

describe('QuickAssistantService Windows hide/toggle (#23292)', () => {
  let svc: QuickAssistantService

  beforeEach(() => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    platformState.isMac = false
    platformState.isWin = true
    platformState.isLinux = false
    svc = new QuickAssistantService()
    // showQuickAssistant is gated on activation; tests drive hide/toggle directly.
    ;(svc as any)._activated = true
    ;(svc as any).windowId = 'quick-id'
  })

  function driveWith(win: ReturnType<typeof createMockWindow>) {
    plantWindow('quick-id', win)
    return win
  }

  it('demotes from alwaysOnTop before blur()+hide() on Windows so the previous app regains focus', () => {
    const win = driveWith(createMockWindow())

    svc.hideQuickAssistant()

    expect(win.setOpacity).toHaveBeenCalledWith(0)
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(false)
    expect(win.blur).toHaveBeenCalledTimes(1)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(win.minimize).not.toHaveBeenCalled()
    // Demotion must precede blur(): Chromium's activation walk stays within the
    // source window's z-order band, so blur() while still topmost cannot reach
    // the previous non-topmost app.
    expect(win.setAlwaysOnTop.mock.invocationCallOrder[0]).toBeLessThan(win.blur.mock.invocationCallOrder[0])
    expect(win.blur.mock.invocationCallOrder[0]).toBeLessThan(win.hide.mock.invocationCallOrder[0])
  })

  it('skips blur() when the window is already blurred (blur auto-hide path)', () => {
    const win = driveWith(createMockWindow({ isFocused: vi.fn(() => false) }))

    svc.hideQuickAssistant()

    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(false)
    expect(win.blur).not.toHaveBeenCalled()
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(win.minimize).not.toHaveBeenCalled()
  })

  it('toggle hides a visible, non-minimized window', () => {
    const win = driveWith(createMockWindow())

    svc.toggleQuickAssistant()

    expect(win.hide).toHaveBeenCalledTimes(1)
  })

  it('toggle re-shows a minimized window instead of hiding again', () => {
    // Electron 45 contract: a minimized window reports isVisible() === false.
    const win = driveWith(
      createMockWindow({
        isVisible: vi.fn(() => false),
        isMinimized: vi.fn(() => true)
      })
    )

    svc.toggleQuickAssistant()

    // Must go through show path (which recovers opacity/position), not hide again.
    expect(win.hide).not.toHaveBeenCalled()
    expect(win.minimize).not.toHaveBeenCalled()
    expect(win.show).toHaveBeenCalled()
    expect(win.setOpacity).toHaveBeenCalledWith(1)
  })

  it('show recovers a legacy minimized window without restore() (multi-display scale bug)', () => {
    // Electron 45 contract: a minimized window reports isVisible() === false.
    const win = driveWith(createMockWindow({ isVisible: vi.fn(() => false), isMinimized: vi.fn(() => true) }))
    ;(svc as any).mainWindowRef = null

    svc.showQuickAssistant()

    expect(win.setOpacity).toHaveBeenCalledWith(0)
    expect(win.show).toHaveBeenCalled()
    expect(win.restore).not.toHaveBeenCalled()
    expect(win.setOpacity).toHaveBeenCalledWith(1)
  })

  it('hide is a no-op when the window is already hidden (collapses re-entrant blur hide)', () => {
    const win = driveWith(createMockWindow({ isVisible: vi.fn(() => false), isFocused: vi.fn(() => false) }))

    svc.hideQuickAssistant()

    expect(win.setOpacity).not.toHaveBeenCalled()
    expect(win.setAlwaysOnTop).not.toHaveBeenCalled()
    expect(win.blur).not.toHaveBeenCalled()
    expect(win.hide).not.toHaveBeenCalled()
  })

  it('close delegates to the Windows hide path so focus is handed back', () => {
    const win = driveWith(createMockWindow())

    svc.closeQuickAssistant()

    expect(win.setOpacity).toHaveBeenCalledWith(0)
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(false)
    expect(win.blur).toHaveBeenCalledTimes(1)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(win.minimize).not.toHaveBeenCalled()
  })

  it('close on macOS uses plain hide without app.hide() (stale show-time focus must not hide settings)', () => {
    platformState.isWin = false
    platformState.isMac = true
    ;(process as any).getSystemVersion = vi.fn(() => '14.0.0')
    try {
      const win = driveWith(createMockWindow())
      // Stale show-time flag that would trigger app.hide() via hideQuickAssistant().
      ;(svc as any).wasMainWindowFocused = false

      svc.closeQuickAssistant()

      expect(win.hide).toHaveBeenCalledTimes(1)
      expect(appHideMock).not.toHaveBeenCalled()
    } finally {
      delete (process as any).getSystemVersion
    }
  })
})

describe('QuickAssistantService zoom factor', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    preferenceServiceMock.get.mockReset()
    preferenceServiceMock.get.mockImplementation((key: string): unknown => (key === 'app.zoom_factor' ? 1.5 : false))
  })

  it('applies the persisted application zoom to a new window and preserves it when resized', () => {
    const service = new QuickAssistantService()
    const webContents = Object.assign(new EventEmitter(), {
      setZoomFactor: vi.fn(),
      setWindowOpenHandler: vi.fn()
    })
    const window = Object.assign(new EventEmitter(), {
      isDestroyed: vi.fn(() => false),
      webContents
    })

    service['setupQuickAssistant']('quick-test', window as never)

    expect(webContents.setZoomFactor).toHaveBeenLastCalledWith(1.5)

    preferenceServiceMock.get.mockReturnValue(1.8)
    window.emit('will-resize')

    expect(webContents.setZoomFactor).toHaveBeenLastCalledWith(1.8)
  })

  it('reapplies startup zoom after the render frame is ready, reading the current preference', () => {
    const service = new QuickAssistantService()
    const webContents = Object.assign(new EventEmitter(), { setZoomFactor: vi.fn(), setWindowOpenHandler: vi.fn() })
    const window = Object.assign(new EventEmitter(), { isDestroyed: vi.fn(() => false), webContents })
    service['setupQuickAssistant']('quick-test', window as never)
    webContents.setZoomFactor.mockClear()
    preferenceServiceMock.get.mockReturnValue(2)
    window.emit('ready-to-show')
    expect(webContents.setZoomFactor).toHaveBeenCalledWith(2)
    window.isDestroyed.mockReturnValue(true)
    webContents.setZoomFactor.mockClear()
    window.emit('ready-to-show')
    expect(webContents.setZoomFactor).not.toHaveBeenCalled()
  })
})

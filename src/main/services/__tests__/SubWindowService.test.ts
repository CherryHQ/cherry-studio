import { EventEmitter } from 'events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hoisted state mirrors the pattern in MainWindowService.test.ts: platform flags are
// per-test mutable, mocks use getters to preserve live-binding semantics.
const {
  platformState,
  nativeThemeState,
  applicationMock,
  windowManagerMock,
  ipcApiServiceMock,
  openTabInMainWindowMock
} = vi.hoisted(() => {
  const platformState = { isMac: false, isWin: false, isLinux: false }
  const nativeThemeState = { shouldUseDarkColors: false, on: vi.fn(), removeListener: vi.fn() }
  const preferenceServiceMock = { get: vi.fn(() => 1.3) }
  const windowManagerMock = {
    open: vi.fn<(type: string, args?: { initData?: unknown; options?: Record<string, unknown> }) => string>(
      () => 'mock-window-id'
    ),
    getInitData: vi.fn<(id: string) => unknown>(),
    setInitData: vi.fn<(id: string, data: unknown) => void>(),
    close: vi.fn<(id: string) => boolean>(() => true),
    getWindow: vi.fn<(id: string) => unknown>(() => undefined),
    getWindowType: vi.fn<(id: string) => string | undefined>(() => undefined),
    getWindowsByType: vi.fn<(type: string) => unknown[]>(() => []),
    getWindowInfosByType: vi.fn<(type: string) => Array<{ id: string }>>(() => []),
    getWindowIdByWebContents: vi.fn<(wc: unknown) => string | undefined>(() => undefined),
    broadcastToType: vi.fn<(type: string, channel: string, ...rest: unknown[]) => void>(),
    onWindowCreatedByType: vi.fn(() => vi.fn()),
    behavior: { setAlwaysOnTop: vi.fn<(id: string, enabled: boolean) => void>() }
  }
  const ipcApiServiceMock = {
    broadcastToType: vi.fn<(type: string, event: string, payload: unknown) => void>()
  }
  const openTabInMainWindowMock = vi.fn()
  const applicationMock = {
    get: vi.fn((name: string) => {
      if (name === 'WindowManager') return windowManagerMock
      if (name === 'IpcApiService') return ipcApiServiceMock
      if (name === 'PreferenceService') return preferenceServiceMock
      throw new Error(`unexpected service: ${name}`)
    }),
    getPath: vi.fn(() => '/mock/app/root')
  }
  return {
    platformState,
    nativeThemeState,
    applicationMock,
    windowManagerMock,
    ipcApiServiceMock,
    openTabInMainWindowMock
  }
})

vi.mock('@main/core/platform', () => ({
  isDev: false,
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

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
  }
}))

vi.mock('@application', () => ({ application: applicationMock }))

// attachTab delegates delivery to openTabInMainWindow (live event vs cold-start init data);
// its own live/cold split is covered in mainWindowNavigation.test.ts.
vi.mock('@main/services/mainWindowNavigation', () => ({
  openTabInMainWindow: openTabInMainWindowMock
}))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  ipcMain: { on: vi.fn(), removeListener: vi.fn() },
  get nativeTheme() {
    return nativeThemeState
  }
}))

// Tab_MoveWindow stays on native ipcMain and gates on validateSender; the test events are minimal
// ({ sender: {} }) so force the gate open — the handler returns early otherwise.
vi.mock('@main/core/security/validateSender', () => ({ validateSender: () => true }))

vi.mock('@main/core/lifecycle', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@main/core/lifecycle')
  class StubBase {
    ipcHandle = vi.fn()
    ipcOn = vi.fn()
    registerDisposable = <T>(d: T) => d
  }
  return { ...actual, BaseService: StubBase }
})

import { BrowserWindow, ipcMain } from 'electron'

// Import after mocks
import { WindowType } from '@main/core/window/types'

import { SubWindowService } from '../SubWindowService'

interface MockBrowserWindow extends EventEmitter {
  isDestroyed: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  isVisible: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  show: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setContentBounds: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setPosition: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setOpacity: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  getOpacity: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  getBounds: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  getContentBounds: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setAlwaysOnTop: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setTitleBarOverlay: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  webContents: {
    isDestroyed: ReturnType<typeof vi.fn<() => boolean>>
    isLoadingMainFrame: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    setZoomFactor: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    setBackgroundThrottling: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  }
}

function createMockWindow(overrides: Partial<MockBrowserWindow> = {}): MockBrowserWindow {
  const win = new EventEmitter() as MockBrowserWindow
  win.isDestroyed = vi.fn(() => false)
  win.isVisible = vi.fn(() => true)
  win.show = vi.fn()
  win.setContentBounds = vi.fn()
  win.setPosition = vi.fn()
  win.setOpacity = vi.fn()
  win.getOpacity = vi.fn(() => 1)
  win.getBounds = vi.fn(() => ({ x: 100, y: 100, width: 1200, height: 800 }))
  win.getContentBounds = vi.fn(() => ({ x: 100, y: 100, width: 800, height: 600 }))
  win.setAlwaysOnTop = vi.fn()
  win.setTitleBarOverlay = vi.fn()
  // Fresh (still-loading) window by default; reused-pool tests override isLoadingMainFrame → false.
  win.webContents = {
    isDestroyed: vi.fn(() => false),
    isLoadingMainFrame: vi.fn(() => true),
    setZoomFactor: vi.fn(),
    setBackgroundThrottling: vi.fn()
  }
  Object.assign(win, overrides)
  return win
}

function lastOpenCall() {
  const call = windowManagerMock.open.mock.calls.at(-1)
  if (!call) throw new Error('wm.open was not called')
  const [type, args] = call
  return { type, args: args ?? {} }
}

function getNativeOnHandler(channel: string) {
  const call = vi.mocked(ipcMain.on).mock.calls.find(([c]) => c === channel)
  if (!call) throw new Error(`ipcMain.on handler not registered for channel: ${channel}`)
  return call[1] as (event: any, payload: any) => void
}

function getOnWindowCreatedListener(): (managed: { window: unknown }) => void {
  const calls = windowManagerMock.onWindowCreatedByType.mock.calls as unknown as Array<
    [string, (managed: { window: unknown }) => void]
  >
  if (calls.length === 0) throw new Error('onWindowCreatedByType was not subscribed')
  return (managed) => calls.forEach(([, listener]) => listener(managed))
}

describe('SubWindowService', () => {
  let svc: SubWindowService

  beforeEach(async () => {
    platformState.isMac = false
    platformState.isWin = false
    platformState.isLinux = false
    nativeThemeState.shouldUseDarkColors = false
    windowManagerMock.open.mockReset().mockReturnValue('mock-window-id')
    windowManagerMock.close.mockReset().mockReturnValue(true)
    windowManagerMock.getWindow.mockReset().mockReturnValue(undefined)
    windowManagerMock.getWindowType.mockReset().mockReturnValue(undefined)
    windowManagerMock.getWindowsByType.mockReset().mockReturnValue([])
    windowManagerMock.getWindowInfosByType.mockReset().mockReturnValue([])
    windowManagerMock.getWindowIdByWebContents.mockReset().mockReturnValue(undefined)
    windowManagerMock.broadcastToType.mockReset()
    windowManagerMock.behavior.setAlwaysOnTop.mockReset()
    ipcApiServiceMock.broadcastToType.mockReset()
    openTabInMainWindowMock.mockReset()
    vi.mocked(BrowserWindow.fromWebContents).mockReset()

    svc = new SubWindowService()
    // Service registers its handlers in onInit; drive it manually since we stubbed BaseService.
    await (svc as any).onInit()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('createWindow - options injection', () => {
    it('carries the unsent painting draft into the detached window init payload', () => {
      const paintingDraft = {
        id: 'unsent-painting',
        mode: 'generate' as const,
        prompt: 'A lighthouse at dusk',
        attachments: []
      }
      svc.createWindow({ id: 'painting-tab', url: '/app/paintings', paintingDraft })

      expect(lastOpenCall().args.initData).toMatchObject({ tabId: 'painting-tab', paintingDraft })
    })

    it('threads initData shape for a pinned webview tab', () => {
      const win = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({
        id: 'tab-3',
        url: 'cherry://agent',
        title: 'Agent',
        type: 'webview',
        isPinned: true
      })

      const { args } = lastOpenCall()
      expect(args.initData).toEqual({
        tabId: 'tab-3',
        url: 'cherry://agent',
        title: 'Agent',
        type: 'webview',
        isPinned: true
      })
    })

    it('threads tab.icon through initData when supplied (mini-app logo / emoji descriptor)', () => {
      const win = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({
        id: 'tab-mini',
        url: '/app/mini-app/chatgpt',
        title: 'ChatGPT',
        icon: 'chatgpt'
      })

      const { args } = lastOpenCall()
      expect(args.initData).toMatchObject({ icon: 'chatgpt' })
    })

    it('omits icon from initData when blank or absent', () => {
      const win = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({ id: 'tab-no-icon', url: '/app/chat', title: 'Chat' })

      const { args } = lastOpenCall()
      expect(args.initData).not.toHaveProperty('icon')
    })

    it('coerces unknown tab type to "route" in initData (renderer relies on the narrow union)', () => {
      const win = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({ id: 'tab-4', url: 'cherry://x', type: 'bogus' })

      const { args } = lastOpenCall()
      expect((args.initData as { type?: string }).type).toBe('route')
    })

    it('passes through initial x/y when provided; omits them otherwise', () => {
      const win = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({ id: 'tab-5', url: 'u', x: 50, y: 60 })
      expect(lastOpenCall().args.options).toMatchObject({ x: 50, y: 60 })

      windowManagerMock.open.mockClear()
      svc.createWindow({ id: 'tab-6', url: 'u' })
      const opts = lastOpenCall().args.options
      expect(opts).not.toHaveProperty('x')
      expect(opts).not.toHaveProperty('y')
    })
  })

  describe('zoom factor', () => {
    it('injects the persisted app.zoom_factor via options.webPreferences and applies it to the window', () => {
      const win = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({ id: 'tab-zoom', url: 'u', title: 'Chat' })

      const { args } = lastOpenCall()
      expect(args.options).toMatchObject({ webPreferences: { zoomFactor: 1.3 } })
      // Covers the pooled-standby path: a popped standby was constructed at warmup time
      // with the default zoom, so options.webPreferences alone would not reach it.
      expect(win.webContents.setZoomFactor).toHaveBeenCalledWith(1.3)
    })

    it('subscribes zoom tracking for SubWindow instances via onWindowCreatedByType', () => {
      expect(windowManagerMock.onWindowCreatedByType).toHaveBeenCalledWith('subWindow', expect.any(Function))
    })

    it('re-applies app.zoom_factor on will-resize/restore so a standby does not snap back to 100%', () => {
      const win = createMockWindow()
      getOnWindowCreatedListener()({ window: win })

      win.emit('will-resize')
      win.emit('restore')
      expect(win.webContents.setZoomFactor).toHaveBeenCalledTimes(2)
      expect(win.webContents.setZoomFactor).toHaveBeenLastCalledWith(1.3)
    })

    it('re-applies zoom on plain resize on Linux only (resize fires instead of will-resize there)', async () => {
      platformState.isLinux = true
      const linuxSvc = new SubWindowService()
      await (linuxSvc as any).onInit()

      const win = createMockWindow()
      getOnWindowCreatedListener()({ window: win })

      win.emit('resize')
      expect(win.webContents.setZoomFactor).toHaveBeenCalledWith(1.3)
    })

    it('skips zoom re-apply on a destroyed window', () => {
      const win = createMockWindow()
      getOnWindowCreatedListener()({ window: win })
      win.isDestroyed = vi.fn(() => true)

      win.emit('will-resize')
      expect(win.webContents.setZoomFactor).not.toHaveBeenCalled()
    })
  })

  describe('createWindow - tabId → windowId mapping + cleanup', () => {
    it('shows immediately (no ready-to-show wait) when no initial position was provided', () => {
      const win = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({ id: 'tab-noxy', url: 'u' })

      // Unconditional + immediate show (mirrors SelectionService.showActionWindow): the window is
      // shown synchronously inside createWindow, not deferred to a ready-to-show listener.
      expect(win.show).toHaveBeenCalledTimes(1)
    })

    it('does not show here when an initial position was provided (Tab_MoveWindow shows it)', () => {
      const win = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({ id: 'tab-xy', url: 'u', x: 10, y: 10 })

      expect(win.show).not.toHaveBeenCalled()
    })

    it('shows a reused (already-loaded) standby immediately — no dependence on isLoadingMainFrame', () => {
      // Negative control for the old stuck-hidden bug: a reused standby's ready-to-show already
      // fired during pre-warm and never fires again. isLoadingMainFrame() returns false here, yet
      // the window must still be shown synchronously (the old conditional would have skipped or
      // hung on a ready-to-show wait).
      const win = createMockWindow()
      win.webContents.isLoadingMainFrame.mockReturnValue(false)
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({ id: 'tab-reused', url: 'u' })

      expect(win.show).toHaveBeenCalledTimes(1)
    })

    it('does not stay hidden when the load never completes (no ready-to-show fallback needed)', () => {
      // Regression for the stuck-hidden failure mode: previously a still-loading window
      // (isLoadingMainFrame === true) waited on ready-to-show, which on a failed load never fires,
      // leaving the window hidden forever. Unconditional show removes that dependency entirely:
      // even with a still-loading window and no ready-to-show emission, show() is called.
      const win = createMockWindow()
      win.webContents.isLoadingMainFrame.mockReturnValue(true)
      windowManagerMock.getWindow.mockReturnValue(win)

      svc.createWindow({ id: 'tab-stuck', url: 'u' })

      // No ready-to-show emitted, yet the window is already shown.
      expect(win.show).toHaveBeenCalledTimes(1)
    })
  })

  describe('acknowledgeTransfer', () => {
    it('removes only the delivered draft from the detached window init data', () => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.SubWindow)
      const identity = { tabId: 'painting-tab', url: '/app/paintings', title: 'Drawing', isPinned: true }
      windowManagerMock.getInitData.mockReturnValue({ ...identity, paintingDraft: { prompt: 'Private draft' } })

      svc.acknowledgeTransfer('painting-tab', 'sub1')

      expect(windowManagerMock.setInitData).toHaveBeenCalledWith('sub1', identity)
    })

    it('does not consume a different tab handoff', () => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.SubWindow)
      windowManagerMock.getInitData.mockReturnValue({ tabId: 'newer-tab', paintingDraft: { prompt: 'Private draft' } })

      svc.acknowledgeTransfer('older-tab', 'sub1')

      expect(windowManagerMock.setInitData).not.toHaveBeenCalled()
    })

    it.each([null, 'main1'])('does not consume init data from a non-detached caller %s', (senderId) => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.Main)

      svc.acknowledgeTransfer('painting-tab', senderId)

      expect(windowManagerMock.getInitData).not.toHaveBeenCalled()
      expect(windowManagerMock.setInitData).not.toHaveBeenCalled()
    })
  })

  describe('attachTab', () => {
    const tab = { id: 'tab-1', title: 'T' } as Parameters<SubWindowService['attachTab']>[0]

    it('closes the detached window after delivering its tab to main', () => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.SubWindow)
      svc.attachTab(tab, 'sub1')
      expect(openTabInMainWindowMock).toHaveBeenCalledWith(tab)
      expect(windowManagerMock.close).toHaveBeenCalledWith('sub1')
    })

    it('rejects attach from a non-subwindow', () => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.Main)
      expect(() => svc.attachTab(tab, 'main1')).toThrow('Only a detached window')
      expect(openTabInMainWindowMock).not.toHaveBeenCalled()
    })

    it('surfaces delivery errors without closing the source window', () => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.SubWindow)
      openTabInMainWindowMock.mockImplementationOnce(() => {
        throw new Error('delivery failed')
      })
      expect(() => svc.attachTab(tab, 'sub1')).toThrow('delivery failed')
      expect(windowManagerMock.close).not.toHaveBeenCalled()
    })
  })

  describe('setAlwaysOnTop', () => {
    it('pins a SubWindow caller and returns true', () => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.SubWindow)

      expect(svc.setAlwaysOnTop('sub1', true)).toBe(true)
      expect(windowManagerMock.behavior.setAlwaysOnTop).toHaveBeenCalledWith('sub1', true)
    })

    it('rejects (false) a non-SubWindow caller without touching setAlwaysOnTop', () => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.Main)

      expect(svc.setAlwaysOnTop('main1', true)).toBe(false)
      expect(windowManagerMock.behavior.setAlwaysOnTop).not.toHaveBeenCalled()
    })

    it('rejects (false) a null sender', () => {
      expect(svc.setAlwaysOnTop(null, true)).toBe(false)
      expect(windowManagerMock.behavior.setAlwaysOnTop).not.toHaveBeenCalled()
    })
  })

  describe('Tab_MoveWindow handler', () => {
    it('moves the new detached window after returning the tab and closing its old window', () => {
      const oldWindow = createMockWindow()
      const newWindow = createMockWindow()
      const senderWindow = createMockWindow()
      windowManagerMock.open.mockReturnValueOnce('old').mockReturnValueOnce('new')
      windowManagerMock.getWindow.mockImplementation((id) => (id === 'old' ? oldWindow : newWindow))
      windowManagerMock.getWindowType.mockReturnValue(WindowType.SubWindow)
      vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(senderWindow as any)

      svc.createWindow({ id: 'returned', url: '/app/mini-app/a' })
      svc.attachTab({ id: 'returned' } as Parameters<SubWindowService['attachTab']>[0], 'old')
      svc.createWindow({ id: 'returned', url: '/app/mini-app/a' })
      oldWindow.emit('closed')
      getNativeOnHandler('tab:move-window')({ sender: {} } as any, { tabId: 'returned', x: 120, y: 230 })

      expect(newWindow.setPosition).toHaveBeenCalledWith(120, 230)
      expect(oldWindow.setPosition).not.toHaveBeenCalled()
      expect(senderWindow.setPosition).not.toHaveBeenCalled()
    })

    it('prefers tabId lookup over event.sender', () => {
      const targetWin = createMockWindow()
      const senderWin = createMockWindow()
      windowManagerMock.getWindow.mockImplementation((id) => (id === 'wid-target' ? targetWin : undefined))
      ;(svc as any).tabIdToWindowId.set('tab-move', 'wid-target')
      vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(senderWin as any)

      const handler = getNativeOnHandler('tab:move-window')
      handler({ sender: {} } as any, { tabId: 'tab-move', x: 100, y: 200 })

      // moved target window, not sender
      if (platformState.isWin || platformState.isLinux) {
        expect(targetWin.setContentBounds).toHaveBeenCalled()
      } else {
        expect(targetWin.setPosition).toHaveBeenCalledWith(100, 200)
      }
      expect(senderWin.setContentBounds).not.toHaveBeenCalled()
      expect(senderWin.setPosition).not.toHaveBeenCalled()
    })

    it('falls back to sender webContents when tabId is not mapped', () => {
      const senderWin = createMockWindow()
      vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(senderWin as any)

      const handler = getNativeOnHandler('tab:move-window')
      handler({ sender: {} } as any, { tabId: 'unknown-tab', x: 10, y: 20 })

      expect(senderWin.setPosition).toHaveBeenCalledWith(10, 20)
    })
  })

  describe('background throttling after initial paint', () => {
    it('enables background throttling once ready-to-show fires on a created SubWindow', () => {
      const win = createMockWindow()
      const onCreated = getOnWindowCreatedListener()
      onCreated({ window: win })

      expect(win.webContents.setBackgroundThrottling).not.toHaveBeenCalled()
      win.emit('ready-to-show')
      expect(win.webContents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(true)

      win.emit('ready-to-show')
      expect(win.webContents.setBackgroundThrottling).toHaveBeenCalledOnce()
    })

    it('skips background throttling when the SubWindow or its webContents is destroyed', () => {
      const win = createMockWindow()
      const onCreated = getOnWindowCreatedListener()
      onCreated({ window: win })

      win.webContents.isDestroyed.mockReturnValue(true)
      expect(() => win.emit('ready-to-show')).not.toThrow()
      expect(win.webContents.setBackgroundThrottling).not.toHaveBeenCalled()
    })
  })
})

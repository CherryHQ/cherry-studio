import { EventEmitter } from 'events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setImmediate as nextImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { createMockApplication } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Hoisted state lets individual tests mutate platform flags / preferences without
// re-mocking modules. The mock factories below read these via getters, preserving
// live-binding semantics so each test sees the current value.
const {
  platformState,
  prefValues,
  prefChangeListeners,
  trayServiceMock,
  applicationMock,
  getEdition,
  windowManagerMock,
  loggerMock,
  previewSessionMock,
  agentDevSessionMock,
  agentBrowserSessionMock,
  agentArtifactSessionMock,
  sessionFromPartitionMock,
  defaultSessionMock
} = vi.hoisted(() => {
  const createSessionMock = () => ({
    getUserAgent: vi.fn(() => 'CherryStudio/1.0 Electron/1.0 Browser/1.0'),
    on: vi.fn(),
    removeListener: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setUserAgent: vi.fn(),
    webRequest: {
      onBeforeRequest: vi.fn()
    }
  })
  const platformState = { isMac: false, isWin: false, isLinux: false, isDev: false }
  const prefValues: Record<string, unknown> = {
    'app.tray.enabled': false,
    'app.tray.on_close': false,
    'app.tray.on_launch': false,
    'app.zoom_factor': 1,
    'app.spell_check.enabled': false,
    'app.spell_check.languages': [],
    'app.use_system_title_bar': false
  }
  const windowManagerMock = {
    getWindowsByType: vi.fn<() => unknown[]>(() => []),
    getWindow: vi.fn(),
    getWindowId: vi.fn(),
    getWindowIdByWebContents: vi.fn(),
    getWindowType: vi.fn(),
    // Mirrors the real shape: runtime behavior setters live on `wm.behavior`
    // (see BehaviorController in src/main/core/window/behavior.ts).
    behavior: {
      setMacShowInDockByType: vi.fn()
    },
    onWindowCreated: vi.fn<(listener: (event: { type: WindowType; window: MockBrowserWindow }) => void) => () => void>(
      () => vi.fn()
    ),
    onWindowCreatedByType: vi.fn(() => vi.fn()),
    onWindowDestroyedByType: vi.fn(() => vi.fn()),
    open: vi.fn<(type: WindowType, args?: OpenWindowArgs) => string>(() => 'mock-window-id'),
    pushInitDataToType: vi.fn(),
    // Bounds are restored declaratively by WindowManager; setupMainWindow reads
    // the saved maximized flag back through this to re-apply maximize itself.
    peekWindowBounds: vi.fn()
  }
  const loggerMock = {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn()
  }
  const previewSessionMock = createSessionMock()
  const agentDevSessionMock = createSessionMock()
  const agentBrowserSessionMock = createSessionMock()
  const agentArtifactSessionMock = createSessionMock()
  const sessionFromPartitionMock = vi.fn((partition: string) => {
    if (partition === 'persist:agent-browser') return agentBrowserSessionMock
    if (partition === 'agent-dev-preview') return agentDevSessionMock
    if (partition === 'agent-html-artifact') return agentArtifactSessionMock
    return previewSessionMock
  })
  const defaultSessionMock = {
    setSpellCheckerEnabled: vi.fn(),
    setSpellCheckerLanguages: vi.fn()
  }
  const prefChangeListeners: Array<() => void> = []
  const trayServiceMock = { state: 'created', isActivated: false }
  const getEdition = vi.fn<() => 'cn' | 'global'>(() => 'global')
  const applicationMock = {
    get startupPanel(): Electron.BrowserWindow | undefined {
      return undefined
    },
    remainingStartupFeedbackMs: 250,
    dismissStartupPanel: vi.fn(),
    isQuitting: false,
    quit: vi.fn(),
    relaunch: vi.fn(),
    forceExit: vi.fn(),
    get: vi.fn((name: string) => {
      if (name === 'PreferenceService') {
        return {
          get: (key: string) => prefValues[key],
          subscribeMultipleChanges: (_keys: string[], listener: () => void) => {
            prefChangeListeners.push(listener)
            return () => {}
          }
        }
      }
      if (name === 'PluginPageService') return { isReady: false }
      if (name === 'TrayService') {
        return trayServiceMock
      }
      if (name === 'WindowManager') {
        return windowManagerMock
      }
      return createMockApplication().get(name)
    }),
    getPath: vi.fn((key: string, filename?: string) => (filename ? `/mock/${key}/${filename}` : `/mock/${key}`))
  }
  return {
    platformState,
    prefValues,
    prefChangeListeners,
    trayServiceMock,
    applicationMock,
    getEdition,
    windowManagerMock,
    loggerMock,
    previewSessionMock,
    agentDevSessionMock,
    agentBrowserSessionMock,
    agentArtifactSessionMock,
    sessionFromPartitionMock,
    defaultSessionMock
  }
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
  },
  isLinuxWayland: false,
  get isDev() {
    return platformState.isDev
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => loggerMock
  }
}))

vi.mock('@application', () => ({
  application: applicationMock
}))

vi.mock('@main/services/DesktopRegionService', () => ({
  desktopRegionService: { getEdition }
}))

vi.mock('electron', () => ({
  app: {
    dock: { hide: vi.fn(), show: vi.fn() },
    focus: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    getLocale: vi.fn(() => 'en-US'),
    runningUnderARM64Translation: false
  },
  dialog: { showMessageBox: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn() },
  nativeImage: { createFromPath: vi.fn(() => ({})) },
  nativeTheme: { shouldUseDarkColors: false, on: vi.fn(), removeListener: vi.fn() },
  session: { fromPartition: sessionFromPartitionMock, defaultSession: defaultSessionMock },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  screen: { getDisplayMatching: vi.fn() }
}))

vi.mock('@electron-toolkit/utils', () => ({ optimizer: { watchWindowShortcuts: vi.fn() } }))

vi.mock('@main/utils/windowUtil', () => ({
  getWindowsBackgroundMaterial: vi.fn(() => undefined),
  replaceDevtoolsFont: vi.fn()
}))

vi.mock('../ContextMenu', () => ({ contextMenu: { contextMenu: vi.fn() } }))
vi.mock('../../utils/externalUrlSafety', () => ({ isSafeExternalUrl: vi.fn(() => false) }))

// `?asset` import resolves to a string at build time; in tests we just stub the path.
vi.mock('../../../../build/icon.png?asset', () => ({ default: '/mock/icon.png' }))

// BaseService.ipcHandle/ipcOn/registerDisposable rely on real ipc internals; bypass them here.
vi.mock('@main/core/lifecycle', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@main/core/lifecycle')
  class StubBase {
    ipcHandle = vi.fn()
    ipcOn = vi.fn()
    registerDisposable = <T>(d: T) => d
  }
  return { ...actual, BaseService: StubBase }
})

import { app, dialog, session } from 'electron'
import { shell } from 'electron'
import { type Display, screen } from 'electron'

import { type OpenWindowArgs, WindowType, type WindowOptions } from '@main/core/window/types'
import { mergeWindowOptions } from '@main/core/window/windowRegistry'
import type * as ExternalUrlSafety from '@main/utils/externalUrlSafety'
import { isSafeExternalUrl } from '@main/utils/externalUrlSafety'
import { HTML_ARTIFACT_PREVIEW_DATA_URL_PREFIX, HTML_ARTIFACT_PREVIEW_PARTITION } from '@shared/utils/htmlArtifact'
import { getWebviewPartition, WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { contextMenu } from '../ContextMenu'
import { markMainRendererReadyForTabAttach, resetMainRendererTabAttachDelivery } from '../mainWindowNavigation'
import { MainWindowService } from '../MainWindowService'

interface MockBrowserWindow extends EventEmitter {
  isDestroyed: ReturnType<typeof vi.fn>
  isFullScreen: ReturnType<typeof vi.fn>
  isMinimized: ReturnType<typeof vi.fn>
  isVisible: ReturnType<typeof vi.fn>
  isFocused: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  hide: ReturnType<typeof vi.fn>
  show: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
  restore: ReturnType<typeof vi.fn>
  minimize: ReturnType<typeof vi.fn>
  maximize: ReturnType<typeof vi.fn>
  setOpacity: ReturnType<typeof vi.fn>
  setSkipTaskbar: ReturnType<typeof vi.fn>
  setTitleBarOverlay: ReturnType<typeof vi.fn>
  setVisibleOnAllWorkspaces: ReturnType<typeof vi.fn>
  setFullScreen: ReturnType<typeof vi.fn>
  getMinimumSize: ReturnType<typeof vi.fn<() => number[]>>
  setMinimumSize: ReturnType<typeof vi.fn>
  setBounds: ReturnType<typeof vi.fn>
  webContents: {
    id: number
    getURL: ReturnType<typeof vi.fn<() => string>>
    isDestroyed: ReturnType<typeof vi.fn<() => boolean>>
    removeListener: ReturnType<typeof vi.fn>
    reload: ReturnType<typeof vi.fn>
    setZoomFactor: ReturnType<typeof vi.fn>
    setBackgroundThrottling: ReturnType<typeof vi.fn>
    on: ReturnType<typeof vi.fn>
    once: ReturnType<typeof vi.fn>
    off: ReturnType<typeof vi.fn>
    emit: ReturnType<typeof vi.fn<(event: string, ...args: unknown[]) => boolean>>
    setWindowOpenHandler: ReturnType<typeof vi.fn>
    send: ReturnType<typeof vi.fn>
  }
}

function createMockWindow(): MockBrowserWindow {
  const win = new EventEmitter() as MockBrowserWindow
  win.isDestroyed = vi.fn(() => false)
  win.isFullScreen = vi.fn(() => false)
  win.isMinimized = vi.fn(() => false)
  win.isVisible = vi.fn(() => true)
  win.isFocused = vi.fn(() => true)
  win.close = vi.fn()
  win.hide = vi.fn()
  win.show = vi.fn()
  win.focus = vi.fn()
  win.restore = vi.fn()
  win.minimize = vi.fn()
  win.maximize = vi.fn()
  win.setOpacity = vi.fn()
  win.setSkipTaskbar = vi.fn()
  win.setTitleBarOverlay = vi.fn()
  win.setVisibleOnAllWorkspaces = vi.fn()
  win.setFullScreen = vi.fn()
  win.getMinimumSize = vi.fn(() => [960, 600])
  win.setMinimumSize = vi.fn()
  win.setBounds = vi.fn()
  // Event-capable webContents: `on`/`once`/`removeListener` record calls (for
  // mock.calls-based listener capture) and actually register/remove so tests
  // can deliver native events via `emit`.
  const webContentsEmitter = new EventEmitter()
  webContentsEmitter.setMaxListeners(0)
  type WebContentsListener = (...args: any[]) => void
  const on = vi.fn((event: string, listener: WebContentsListener) => {
    webContentsEmitter.on(event, listener)
  })
  const once = vi.fn((event: string, listener: WebContentsListener) => {
    webContentsEmitter.once(event, listener)
  })
  const removeListener = vi.fn((event: string, listener: WebContentsListener) => {
    webContentsEmitter.removeListener(event, listener)
  })
  const off = vi.fn((event: string, listener: WebContentsListener) => {
    webContentsEmitter.removeListener(event, listener)
  })
  win.webContents = {
    id: 1,
    getURL: vi.fn(() => 'https://app.local/index.html'),
    isDestroyed: vi.fn(() => false),
    removeListener,
    reload: vi.fn(),
    setZoomFactor: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    on,
    once,
    off,
    emit: vi.fn((event: string, ...args: unknown[]) => webContentsEmitter.emit(event, ...args)),
    setWindowOpenHandler: vi.fn(),
    send: vi.fn()
  }
  return win
}

function attachCloseListener(svc: MainWindowService, win: MockBrowserWindow) {
  // Private method — invoked directly so we can capture the registered close handler.

  ;(svc as any).setupWindowLifecycleEvents(win)
}

function attachCrashMonitor(svc: MainWindowService, win: MockBrowserWindow) {
  ;(svc as any).setupMainWindowMonitor(win)
}

function getCrashListener(win: MockBrowserWindow): (event: unknown, details: unknown) => void {
  const call = win.webContents.on.mock.calls.find(([event]) => event === 'render-process-gone')
  if (!call) throw new Error('render-process-gone listener not registered')
  return call[1]
}

function makeCloseEvent() {
  return { preventDefault: vi.fn() }
}

describe('MainWindowService', () => {
  let svc: MainWindowService
  let win: MockBrowserWindow

  beforeEach(() => {
    platformState.isMac = false
    platformState.isWin = false
    platformState.isLinux = false
    platformState.isDev = false
    prefValues['app.tray.enabled'] = false
    prefValues['app.tray.on_close'] = false
    prefValues['app.spell_check.enabled'] = false
    prefValues['app.spell_check.languages'] = []
    trayServiceMock.state = 'created'
    trayServiceMock.isActivated = false
    prefChangeListeners.length = 0
    defaultSessionMock.setSpellCheckerEnabled.mockReset()
    defaultSessionMock.setSpellCheckerLanguages.mockReset()
    applicationMock.isQuitting = false
    applicationMock.quit.mockReset()
    applicationMock.forceExit.mockReset()
    windowManagerMock.behavior.setMacShowInDockByType.mockReset()
    windowManagerMock.getWindowId.mockReset()
    windowManagerMock.getWindowIdByWebContents.mockReset()
    windowManagerMock.getWindowType.mockReset()
    windowManagerMock.getWindow.mockReset()
    windowManagerMock.open.mockClear()
    windowManagerMock.pushInitDataToType.mockClear()
    loggerMock.error.mockReset()
    previewSessionMock.getUserAgent.mockClear()
    previewSessionMock.on.mockClear()
    previewSessionMock.removeListener.mockClear()
    previewSessionMock.setPermissionCheckHandler.mockClear()
    previewSessionMock.setPermissionRequestHandler.mockClear()
    previewSessionMock.setUserAgent.mockClear()
    previewSessionMock.webRequest.onBeforeRequest.mockClear()
    for (const restrictedSession of [agentDevSessionMock, agentArtifactSessionMock]) {
      restrictedSession.getUserAgent.mockClear()
      restrictedSession.on.mockClear()
      restrictedSession.removeListener.mockClear()
      restrictedSession.setPermissionCheckHandler.mockClear()
      restrictedSession.setPermissionRequestHandler.mockClear()
      restrictedSession.setUserAgent.mockClear()
      restrictedSession.webRequest.onBeforeRequest.mockClear()
    }
    sessionFromPartitionMock.mockClear()

    svc = new MainWindowService()
    win = createMockWindow()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
  })

  describe('main window minimum size', () => {
    let bounds: { x: number; y: number; width: number; height: number }
    let minimum: [number, number]
    let nativeWindow: MockBrowserWindow & Record<string, any>

    beforeEach(() => {
      bounds = { x: 100, y: 100, width: 1440, height: 900 }
      minimum = [960, 600]
      nativeWindow = Object.assign(win, {
        isMaximized: vi.fn(() => false),
        getBounds: () => ({ ...bounds }),
        setMinimumSize: (width: number, height: number) => {
          minimum = [width, height]
        },
        setBounds: vi.fn((next: typeof bounds) => {
          bounds = next
        })
      })
      ;(svc as any).mainWindow = nativeWindow
      vi.mocked(screen.getDisplayMatching).mockReturnValue({
        workArea: { x: 0, y: 25, width: 800, height: 540 }
      } as any)
    })

    it('clamps the minimum size to a small work area without shrinking a larger restored window', () => {
      svc.resetMainWindowMinimumSize()
      expect(nativeWindow.setBounds).not.toHaveBeenCalled()
      expect(bounds).toEqual({ x: 100, y: 100, width: 1440, height: 900 })
      expect(minimum).toEqual([800, 540])
    })

    it('expands a compact window up to a small work area minimum when resetting', () => {
      bounds = { x: 100, y: 100, width: 520, height: 400 }
      svc.resetMainWindowMinimumSize()
      expect(bounds).toEqual({ x: 0, y: 25, width: 800, height: 540 })
      expect(minimum).toEqual([800, 540])
    })

    it('preserves a restored window larger than the display work area when resetting or lowering the minimum', () => {
      bounds = { x: 0, y: 0, width: 1100, height: 800 }
      vi.mocked(screen.getDisplayMatching).mockReturnValue({
        workArea: { x: 0, y: 0, width: 1024, height: 768 }
      } as Display)
      svc.resetMainWindowMinimumSize()
      expect(nativeWindow.setBounds).not.toHaveBeenCalled()
      expect(bounds).toEqual({ x: 0, y: 0, width: 1100, height: 800 })
      expect(minimum).toEqual([960, 600])

      svc.setMainWindowMinimumSize(520, 600)
      expect(nativeWindow.setBounds).not.toHaveBeenCalled()
      expect(bounds).toEqual({ x: 0, y: 0, width: 1100, height: 800 })
      expect(minimum).toEqual([520, 600])
    })

    it('grows compact geometry to the normal floor without placing it off-screen', () => {
      bounds = { x: 1700, y: 900, width: 520, height: 300 }
      vi.mocked(screen.getDisplayMatching).mockReturnValue({
        workArea: { x: 0, y: 0, width: 1920, height: 1040 }
      } as any)
      svc.resetMainWindowMinimumSize()
      expect(bounds).toEqual({ x: 960, y: 440, width: 960, height: 600 })
      expect(minimum).toEqual([960, 600])
    })

    it('preserves user geometry when lowering the minimum for a compact page', () => {
      bounds = { x: 0, y: 25, width: 600, height: 400 }
      svc.setMainWindowMinimumSize(520, 300)
      expect(bounds).toEqual({ x: 0, y: 25, width: 600, height: 400 })
      expect(minimum).toEqual([520, 300])
    })

    it.each(['isMaximized', 'isFullScreen', 'isMinimized'])(
      'updates the minimum without resizing while %s',
      (state) => {
        nativeWindow[state].mockReturnValue(true)
        svc.setMainWindowMinimumSize(520, 300)
        expect(bounds).toEqual({ x: 100, y: 100, width: 1440, height: 900 })
        expect(minimum).toEqual([520, 300])
      }
    )
  })

  describe('Apple Silicon architecture warning', () => {
    beforeEach(() => {
      platformState.isMac = true
      Object.assign(app, { runningUnderARM64Translation: true })
      prefValues['app.language'] = 'en-US'
      getEdition.mockReturnValue('global')
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false })
    })

    afterEach(() => {
      Object.assign(app, { runningUnderARM64Translation: false })
      delete prefValues['app.language']
    })

    it.each([
      ['cn', 'en-US', 'https://cherryai.com.cn/download'],
      ['cn', 'zh-CN', 'https://cherryai.com.cn/download'],
      ['global', 'zh-CN', 'https://cherryai.com/download'],
      ['global', 'en-US', 'https://cherryai.com/download']
    ] as const)('opens the %s download page with %s UI only after confirmation', async (edition, language, url) => {
      getEdition.mockReturnValue(edition)
      prefValues['app.language'] = language
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false })
      ;(svc as any).setupWindowEvents(win)

      expect(shell.openExternal).not.toHaveBeenCalled()
      win.emit('show')

      await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledWith(url))
      expect(dialog.showMessageBox).toHaveBeenCalledWith(
        win,
        expect.objectContaining({ type: 'warning', cancelId: 1, detail: expect.stringContaining('Apple') })
      )
    })

    it('defers a hidden launch until first show and does not repeat after reopening or rebuilding', async () => {
      ;(svc as any).suppressInitialLaunchShow = true
      ;(svc as any).setupWindowEvents(win)
      win.emit('ready-to-show')
      expect(dialog.showMessageBox).not.toHaveBeenCalled()

      win.emit('show')
      win.emit('show')
      const rebuilt = createMockWindow()
      ;(svc as any).setupWindowEvents(rebuilt)
      rebuilt.emit('show')
      await Promise.resolve()

      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
      expect(shell.openExternal).not.toHaveBeenCalled()
    })

    it.each([
      [true, false],
      [false, true]
    ])('does not warn when isMac=%s and translated=%s', async (isMac, translated) => {
      platformState.isMac = isMac
      Object.assign(app, { runningUnderARM64Translation: translated })
      ;(svc as any).setupWindowEvents(win)
      win.emit('show')
      await Promise.resolve()

      expect(dialog.showMessageBox).not.toHaveBeenCalled()
      expect(shell.openExternal).not.toHaveBeenCalled()
    })
  })

  it('keeps tab delivery ready during child loading and in-page navigation, but queues during a main-document reload', async () => {
    await (svc as any).onInit()
    const created = (
      windowManagerMock.onWindowCreatedByType.mock.calls as unknown as [
        string,
        (event: { window: MockBrowserWindow }) => void
      ][]
    )[0][1]
    created({ window: win })
    Object.assign(win.webContents, { isLoadingMainFrame: () => false, isCrashed: () => false })
    windowManagerMock.getWindowsByType.mockReturnValue([win])
    windowManagerMock.getWindowId.mockReturnValue('main-ready-test')
    windowManagerMock.getWindowType.mockReturnValue(WindowType.Main)
    windowManagerMock.getWindow.mockReturnValue(win)
    const ipc = createMockApplication().get('IpcApiService') as { send: ReturnType<typeof vi.fn> }
    const emit = (event: string, ...args: unknown[]) => {
      for (const [name, listener] of win.webContents.on.mock.calls) if (name === event) listener(...args)
    }
    try {
      markMainRendererReadyForTabAttach('main-ready-test')
      ipc.send.mockClear()
      emit('did-start-loading')
      emit('did-start-navigation', {}, 'https://child.test/', false, false)
      svc.openBrowserTab('https://first.test/')
      expect(ipc.send).toHaveBeenCalledWith(
        'main-ready-test',
        'tab.attached',
        expect.objectContaining({
          url: '/app/browser?url=https%3A%2F%2Ffirst.test%2F'
        })
      )
      ipc.send.mockClear()
      emit('did-start-navigation', {}, 'http://localhost:5173/#route', true, true)
      svc.openBrowserTab('https://second.test/')
      expect(ipc.send).toHaveBeenCalledOnce()
      ipc.send.mockClear()
      emit('did-start-navigation', {}, 'http://localhost:5173/', false, true)
      svc.openBrowserTab('https://queued.test/')
      expect(ipc.send).not.toHaveBeenCalled()
      markMainRendererReadyForTabAttach('main-ready-test')
      expect(ipc.send).toHaveBeenCalledWith(
        'main-ready-test',
        'tab.attached',
        expect.objectContaining({
          url: '/app/browser?url=https%3A%2F%2Fqueued.test%2F'
        })
      )
    } finally {
      resetMainRendererTabAttachDelivery()
      windowManagerMock.getWindowsByType.mockReturnValue([])
    }
  })

  describe('website links', () => {
    it('waits for explicit confirmation before dispatching the normalized application URL', async () => {
      let confirm!: (value: Electron.MessageBoxReturnValue) => void
      vi.mocked(dialog.showMessageBox).mockReturnValue(
        new Promise((resolve) => {
          confirm = resolve
        })
      )
      const pending = svc.openWebsite('SIYUAN://blocks/old/../Note?flag&x=1&x=2#Case', true, { activate: false })
      expect(shell.openExternal).not.toHaveBeenCalled()
      expect(dialog.showMessageBox).toHaveBeenCalledWith({
        type: 'warning',
        message: 'Open this link in an external application?',
        detail: 'siyuan://blocks/Note?flag&x=1&x=2#Case',
        buttons: ['Cancel', 'Open application'],
        defaultId: 0,
        cancelId: 0,
        noLink: true
      })
      confirm({ response: 1, checkboxChecked: false })
      await pending
      expect(shell.openExternal).toHaveBeenCalledTimes(1)
      expect(shell.openExternal).toHaveBeenCalledWith('siyuan://blocks/Note?flag&x=1&x=2#Case', { activate: false })
    })
    it.each([0, -1])('does not dispatch on cancel/close (%s)', async (response) => {
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response, checkboxChecked: false })
      await svc.openWebsite('obsidian://new?file=Private')
      expect(shell.openExternal).not.toHaveBeenCalled()
      expect(loggerMock.warn).toHaveBeenCalledWith('External URL opening cancelled', { protocol: 'obsidian:' })
    })
    it('does not prompt for invalid or web/mail URLs', async () => {
      vi.mocked(dialog.showMessageBox).mockClear()
      await svc.openWebsite('obsidian://daily')
      expect(shell.openExternal).not.toHaveBeenCalled()
      await svc.openWebsite('http://example.test')
      await svc.openWebsite('https://example.test')
      await svc.openWebsite('mailto:u@example.test')
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
      expect(shell.openExternal).toHaveBeenCalledTimes(3)
    })
    it('never treats an application query containing a legacy file URL as a local file', async () => {
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false })
      ;(svc as any).setupWebContentsHandlers(win)
      const popup = win.webContents.setWindowOpenHandler.mock.calls.at(-1)![0]
      const getPath = applicationMock.getPath
      getPath.mockClear()
      expect(popup({ url: 'zotero://select/items/Note?redirect=http://file/a' })).toEqual({ action: 'deny' })
      await nextImmediate()
      expect(getPath).not.toHaveBeenCalled()
      expect(dialog.showMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({ detail: 'zotero://select/items/Note?redirect=http://file/a' })
      )
      expect(shell.openExternal).not.toHaveBeenCalled()
    })
    it('delegates application popups from non-main windows while denying the new window', async () => {
      await (svc as any).onInit()
      windowManagerMock.onWindowCreated.mock.calls[0][0]({ type: WindowType.SubWindow, window: win })
      const opener = vi.spyOn(svc, 'openWebsite').mockResolvedValue(undefined)
      const popup = win.webContents.setWindowOpenHandler.mock.calls.at(-1)![0]
      expect(popup({ url: 'zotero://select/items/Note' })).toEqual({ action: 'deny' })
      expect(opener).toHaveBeenCalledExactlyOnceWith('zotero://select/items/Note')
    })

    beforeEach(async () => {
      const actual = await vi.importActual<typeof ExternalUrlSafety>('@main/utils/externalUrlSafety')
      vi.mocked(isSafeExternalUrl).mockImplementation(actual.isSafeExternalUrl)
    })
    afterEach(() => vi.mocked(isSafeExternalUrl).mockReturnValue(false))
    afterEach(() => {
      delete prefValues['app.browser.open_links_in_browser']
    })
    it('routes other windows through the website preference and stops routing on close', async () => {
      await (svc as any).onInit()
      const created = windowManagerMock.onWindowCreated.mock.calls[0][0]
      created({ type: WindowType.SubWindow, window: win })
      const popup = win.webContents.setWindowOpenHandler.mock.calls.at(-1)![0]
      const navigate = win.webContents.on.mock.calls.find(([event]) => event === 'will-navigate')![1]
      prefValues['app.browser.open_links_in_browser'] = false
      expect(popup({ url: 'https://external.test/' })).toEqual({ action: 'deny' })
      expect(shell.openExternal).toHaveBeenCalledWith('https://external.test/', undefined)
      vi.mocked(shell.openExternal).mockClear()
      popup({ url: 'file:///tmp/private.html' })
      navigate({}, 'https://app.local/same-origin')
      navigate({}, 'javascript:alert(1)')
      expect(shell.openExternal).not.toHaveBeenCalled()

      prefValues['app.browser.open_links_in_browser'] = true
      navigate({}, 'https://internal.test/')
      const navigation = createMockApplication().get('MainWindowService') as MainWindowService
      expect(navigation.showMainWindow).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'tab-attach',
          tab: expect.objectContaining({ url: '/app/browser?url=https%3A%2F%2Finternal.test%2F' })
        })
      )
      expect(shell.openExternal).not.toHaveBeenCalled()
      win.emit('closed')
      const closedPopup = win.webContents.setWindowOpenHandler.mock.calls.at(-1)![0]
      expect(closedPopup({ url: 'https://after-close.test/' })).toEqual({ action: 'deny' })
      expect(shell.openExternal).not.toHaveBeenCalled()
    })

    it('leaves main-window OAuth handling to its specialized policy', async () => {
      await (svc as any).onInit()
      const created = windowManagerMock.onWindowCreated.mock.calls[0][0]
      ;(svc as any).setupWebContentsHandlers(win)
      created({ type: WindowType.Main, window: win })
      const popup = win.webContents.setWindowOpenHandler.mock.calls.at(-1)![0]
      expect(popup({ url: 'https://console.inferera.com/token?state=test' })).toMatchObject({ action: 'allow' })
      expect(shell.openExternal).not.toHaveBeenCalled()
    })

    it('opens an encoded shared-browser route when enabled, even with Agent control off', async () => {
      prefValues['app.browser.open_links_in_browser'] = true
      const url = 'http://192.168.1.2:8080/page?q=a&lang=zh#part'
      await svc.openWebsite(url)
      const navigation = createMockApplication().get('MainWindowService') as MainWindowService
      expect(navigation.showMainWindow).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'tab-attach',
          tab: expect.objectContaining({
            type: 'route',
            title: '192.168.1.2',
            url: `/app/browser?${new URLSearchParams({ url })}`
          })
        })
      )
      expect(shell.openExternal).not.toHaveBeenCalled()
    })
    it('preserves explicit external opening and non-website schemes', async () => {
      prefValues['app.browser.open_links_in_browser'] = true
      await svc.openWebsite('https://example.com', true)
      await svc.openWebsite('mailto:test@example.com')
      await svc.openWebsite('javascript:alert(1)')
      expect(vi.mocked(shell.openExternal).mock.calls).toEqual([
        ['https://example.com', undefined],
        ['mailto:test@example.com', undefined]
      ])
    })
    it('keeps explicit browser-tab navigation internal regardless of the global website preference', () => {
      prefValues['app.browser.open_links_in_browser'] = false
      const url = 'https://www.bilibili.com/video/BV1Satr6zETw/?p=2#part'
      svc.openBrowserTab(url)
      const navigation = createMockApplication().get('MainWindowService') as MainWindowService
      expect(navigation.showMainWindow).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'tab-attach',
          tab: expect.objectContaining({ url: `/app/browser?${new URLSearchParams({ url })}` })
        })
      )
      expect(shell.openExternal).not.toHaveBeenCalled()
      vi.mocked(navigation.showMainWindow).mockClear()
      for (const invalid of ['javascript:alert(1)', 'https://user:pass@example.com'])
        expect(() => svc.openBrowserTab(invalid)).toThrow('Unsupported browser URL')
      expect(navigation.showMainWindow).not.toHaveBeenCalled()
    })
    it('opens an explicit local HTML URL in a browser tab', () => {
      const url = 'file:///tmp/local%20page.html'
      svc.openBrowserTab(url)
      const navigation = createMockApplication().get('MainWindowService') as MainWindowService
      expect(navigation.showMainWindow).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'tab-attach',
          tab: expect.objectContaining({ url: `/app/browser?${new URLSearchParams({ url })}` })
        })
      )
      expect(shell.openExternal).not.toHaveBeenCalled()
    })
    it('uses the system browser by default', async () => {
      await svc.openWebsite('https://example.com')
      expect(shell.openExternal).toHaveBeenCalledWith('https://example.com', undefined)
    })
  })

  describe('spell check', () => {
    it('carries a disabled preference across restarts, against Electron’s enabled-by-default session', () => {
      ;(svc as any).setupSpellCheck()

      expect(defaultSessionMock.setSpellCheckerEnabled).toHaveBeenCalledWith(false)
      expect(defaultSessionMock.setSpellCheckerLanguages).not.toHaveBeenCalled()
    })

    it('restores the saved languages when spell check is enabled', () => {
      prefValues['app.spell_check.enabled'] = true
      prefValues['app.spell_check.languages'] = ['en-US', 'de']

      ;(svc as any).setupSpellCheck()

      expect(defaultSessionMock.setSpellCheckerEnabled).toHaveBeenCalledWith(true)
      expect(defaultSessionMock.setSpellCheckerLanguages).toHaveBeenCalledWith(['en-US', 'de'])
    })

    it('applies later preference edits without a restart', () => {
      ;(svc as any).setupSpellCheck()
      defaultSessionMock.setSpellCheckerEnabled.mockClear()

      prefValues['app.spell_check.enabled'] = true
      prefValues['app.spell_check.languages'] = ['fr']
      prefChangeListeners.forEach((listener) => listener())

      expect(defaultSessionMock.setSpellCheckerEnabled).toHaveBeenCalledWith(true)
      expect(defaultSessionMock.setSpellCheckerLanguages).toHaveBeenCalledWith(['fr'])
    })

    it('keeps spell check enabled when Electron rejects a saved language code', () => {
      prefValues['app.spell_check.enabled'] = true
      prefValues['app.spell_check.languages'] = ['not-a-language']
      defaultSessionMock.setSpellCheckerLanguages.mockImplementation(() => {
        throw new Error('Invalid language code')
      })

      expect(() => (svc as any).setupSpellCheck()).not.toThrow()
      expect(defaultSessionMock.setSpellCheckerEnabled).toHaveBeenCalledWith(true)
    })
  })

  describe('WebView security profiles', () => {
    it('locks interactive previews to an isolated sandbox without a preload', () => {
      ;(svc as any).setupWebviewSecurityProfiles(win)
      const listener = win.webContents.on.mock.calls.find(([event]) => event === 'will-attach-webview')?.[1]
      if (!listener) throw new Error('will-attach-webview listener was not registered')
      const event = { preventDefault: vi.fn() }
      const webPreferences = {
        allowRunningInsecureContent: true,
        contextIsolation: false,
        nodeIntegration: true,
        nodeIntegrationInSubFrames: true,
        preload: '/unsafe/preload.js',
        safeDialogs: false,
        sandbox: false,
        webSecurity: false
      }

      listener(event, webPreferences, {
        partition: HTML_ARTIFACT_PREVIEW_PARTITION,
        src: `${HTML_ARTIFACT_PREVIEW_DATA_URL_PREFIX}%3Ch1%3EPreview%3C%2Fh1%3E`
      })

      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(webPreferences).toEqual({
        allowRunningInsecureContent: false,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        safeDialogs: true,
        sandbox: true,
        webSecurity: true
      })
    })

    it('rejects non-data entry points for the interactive preview partition', () => {
      ;(svc as any).setupWebviewSecurityProfiles(win)
      const listener = win.webContents.on.mock.calls.find(([event]) => event === 'will-attach-webview')?.[1]
      if (!listener) throw new Error('will-attach-webview listener was not registered')
      const event = { preventDefault: vi.fn() }

      listener(event, {}, { partition: HTML_ARTIFACT_PREVIEW_PARTITION, src: 'https://example.com' })

      expect(event.preventDefault).toHaveBeenCalledTimes(1)
    })

    it('rejects late plugin attachments while the page service is stopped', () => {
      ;(svc as any).setupWebviewSecurityProfiles(win)
      const listener = win.webContents.on.mock.calls.find(([event]) => event === 'will-attach-webview')?.[1]
      if (!listener) throw new Error('will-attach-webview listener was not registered')
      const event = { preventDefault: vi.fn() }
      listener(event, {}, { partition: 'plugin-page:0', src: 'https://expired.plugin.invalid/' })
      expect(event.preventDefault).toHaveBeenCalledOnce()
    })

    it('rejects WebViews that do not declare a known security profile', () => {
      ;(svc as any).setupWebviewSecurityProfiles(win)
      const listener = win.webContents.on.mock.calls.find(([event]) => event === 'will-attach-webview')?.[1]
      if (!listener) throw new Error('will-attach-webview listener was not registered')
      const event = { preventDefault: vi.fn() }

      listener(event, {}, { partition: 'persist:undeclared', src: 'https://example.com' })

      expect(event.preventDefault).toHaveBeenCalledTimes(1)
    })

    it.each([WebviewSecurityProfile.AgentDevPreview, WebviewSecurityProfile.AgentHtmlArtifact])(
      'keeps the narrow annotation preload for the %s profile',
      (securityProfile) => {
        ;(svc as any).setupWebviewSecurityProfiles(win)
        const listener = win.webContents.on.mock.calls.find(([event]) => event === 'will-attach-webview')?.[1]
        if (!listener) throw new Error('will-attach-webview listener was not registered')
        const event = { preventDefault: vi.fn() }
        const webPreferences = {
          allowRunningInsecureContent: true,
          contextIsolation: false,
          nodeIntegration: true,
          nodeIntegrationInSubFrames: true,
          preload: '/unsafe/preload.js',
          safeDialogs: false,
          sandbox: false,
          webSecurity: false
        }

        listener(event, webPreferences, {
          partition: getWebviewPartition(securityProfile),
          src: ''
        })

        expect(event.preventDefault).not.toHaveBeenCalled()
        expect(webPreferences).toEqual({
          allowRunningInsecureContent: false,
          contextIsolation: true,
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          preload: '/mock/feature.webview.preload_file',
          safeDialogs: true,
          sandbox: true,
          webSecurity: true
        })
      }
    )

    it('rejects an Agent profile whose declared entry point belongs to another profile', () => {
      ;(svc as any).setupWebviewSecurityProfiles(win)
      const listener = win.webContents.on.mock.calls.find(([event]) => event === 'will-attach-webview')?.[1]
      if (!listener) throw new Error('will-attach-webview listener was not registered')
      const artifactEvent = { preventDefault: vi.fn() }
      const devEvent = { preventDefault: vi.fn() }

      listener(
        artifactEvent,
        {},
        {
          partition: getWebviewPartition(WebviewSecurityProfile.AgentHtmlArtifact),
          src: 'https://example.com'
        }
      )
      listener(
        devEvent,
        {},
        {
          partition: getWebviewPartition(WebviewSecurityProfile.AgentDevPreview),
          src: 'file:///tmp/index.html'
        }
      )

      expect(artifactEvent.preventDefault).toHaveBeenCalledOnce()
      expect(devEvent.preventDefault).toHaveBeenCalledOnce()
    })

    it('rejects a remote file authority for the Agent artifact profile', () => {
      ;(svc as any).setupWebviewSecurityProfiles(win)
      const listener = win.webContents.on.mock.calls.find(([event]) => event === 'will-attach-webview')?.[1]
      if (!listener) throw new Error('will-attach-webview listener was not registered')
      const event = { preventDefault: vi.fn() }

      listener(
        event,
        {},
        {
          partition: getWebviewPartition(WebviewSecurityProfile.AgentHtmlArtifact),
          src: 'file://attacker/share/index.html'
        }
      )

      expect(event.preventDefault).toHaveBeenCalledOnce()
    })

    it('denies guest popups and top-level navigation away from the generated document', () => {
      ;(svc as any).setupWebviewSecurityProfiles(win)
      const listener = win.webContents.on.mock.calls.find(([event]) => event === 'did-attach-webview')?.[1]
      if (!listener) throw new Error('did-attach-webview listener was not registered')
      const guestWebContents = {
        on: vi.fn(),
        session: previewSessionMock,
        setWindowOpenHandler: vi.fn()
      }

      listener({}, guestWebContents)

      const windowOpenHandler = guestWebContents.setWindowOpenHandler.mock.calls[0][0]
      expect(windowOpenHandler()).toEqual({ action: 'deny' })

      const navigationHandler = guestWebContents.on.mock.calls.find(([event]) => event === 'will-navigate')?.[1]
      if (!navigationHandler) throw new Error('will-navigate listener was not registered')
      const externalNavigation = { preventDefault: vi.fn() }
      navigationHandler(externalNavigation, 'https://example.com')
      expect(externalNavigation.preventDefault).toHaveBeenCalledTimes(1)

      const generatedDocumentNavigation = { preventDefault: vi.fn() }
      navigationHandler(generatedDocumentNavigation, `${HTML_ARTIFACT_PREVIEW_DATA_URL_PREFIX}%3Ch1%3ENext%3C%2Fh1%3E`)
      expect(generatedDocumentNavigation.preventDefault).not.toHaveBeenCalled()
    })

    it('denies permissions, downloads, local targets, and identifying user-agent tokens', () => {
      ;(svc as any).setupHtmlArtifactPreviewSession()

      expect(previewSessionMock.setUserAgent).toHaveBeenCalledWith('Browser/1.0')
      expect(previewSessionMock.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false)

      const permissionCallback = vi.fn()
      previewSessionMock.setPermissionRequestHandler.mock.calls[0][0](null, null, permissionCallback)
      expect(permissionCallback).toHaveBeenCalledWith(false)

      const requestHandler = previewSessionMock.webRequest.onBeforeRequest.mock.calls[0][1]
      const publicRequestCallback = vi.fn()
      requestHandler({ url: 'https://example.com/style.css' }, publicRequestCallback)
      expect(publicRequestCallback).toHaveBeenCalledWith({ cancel: false })

      const localRequestCallback = vi.fn()
      requestHandler({ url: 'http://127.0.0.1/private' }, localRequestCallback)
      expect(localRequestCallback).toHaveBeenCalledWith({ cancel: true })

      const fileRequestCallback = vi.fn()
      requestHandler({ url: 'file:///etc/passwd' }, fileRequestCallback)
      expect(fileRequestCallback).toHaveBeenCalledWith({ cancel: true })
    })

    it('sets up isolated Agent sessions with denied permissions and downloads', async () => {
      await (svc as any).onInit()

      expect(session.fromPartition).toHaveBeenCalledWith(getWebviewPartition(WebviewSecurityProfile.AgentDevPreview))
      expect(session.fromPartition).toHaveBeenCalledWith(getWebviewPartition(WebviewSecurityProfile.AgentHtmlArtifact))

      for (const restrictedSession of [agentDevSessionMock, agentArtifactSessionMock]) {
        expect(restrictedSession.setUserAgent).toHaveBeenCalledWith('Browser/1.0')
        expect(restrictedSession.setPermissionCheckHandler.mock.calls[0]?.[0]()).toBe(false)
        const permissionCallback = vi.fn()
        restrictedSession.setPermissionRequestHandler.mock.calls[0]?.[0](null, null, permissionCallback)
        expect(permissionCallback).toHaveBeenCalledWith(false)
        const downloadEvent = { preventDefault: vi.fn() }
        restrictedSession.on.mock.calls.find(([event]) => event === 'will-download')?.[1](downloadEvent)
        expect(downloadEvent.preventDefault).toHaveBeenCalledOnce()
      }
    })

    it('allows ordinary HTTP(S) including LAN while denying privileged schemes and URL credentials', async () => {
      await (svc as any).onInit()
      const handler = agentBrowserSessionMock.webRequest.onBeforeRequest.mock.calls[0]?.[1]
      const dispatch = (url: string, resourceType = 'mainFrame') =>
        new Promise((resolve) => handler({ url, resourceType, webContentsId: 42 }, resolve))
      for (const url of ['https://example.com/', 'http://localhost:9520/', 'http://192.168.1.2/', 'http://[::1]:9520/'])
        await expect(dispatch(url)).resolves.toEqual({ cancel: false })
      for (const url of [
        'file:///etc/passwd',
        'javascript:alert(1)',
        'data:text/html,secret',
        'https://user:pass@example.com/'
      ])
        await expect(dispatch(url)).resolves.toEqual({ cancel: true })
      await expect(dispatch('blob:https://example.com/fixture', 'image')).resolves.toEqual({ cancel: false })
      expect(agentBrowserSessionMock.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false)
      expect(agentBrowserSessionMock.on.mock.calls.some(([event]) => event === 'will-download')).toBe(false)
    })

    it('enforces the bound dev origin for programmatic main-frame loads', async () => {
      await (svc as any).onInit()
      const requestHandler = agentDevSessionMock.webRequest.onBeforeRequest.mock.calls[0]?.[1]
      if (!requestHandler) throw new Error('Agent dev request handler was not registered')
      const dispatch = (url: string) =>
        new Promise<{ cancel: boolean }>((resolve) => {
          requestHandler({ resourceType: 'mainFrame', url, webContentsId: 42 }, resolve)
        })

      await expect(dispatch('http://localhost:5173/')).resolves.toEqual({ cancel: false })
      await expect(dispatch('http://localhost:5173/dashboard')).resolves.toEqual({ cancel: false })
      await expect(dispatch('http://localhost:4173/')).resolves.toEqual({ cancel: true })
    })

    it('cancels remote requests from a bound Agent HTML artifact', async () => {
      const tempDirectory = await mkdtemp(path.join(tmpdir(), 'cherry-agent-artifact-session-'))
      const artifactPath = path.join(tempDirectory, 'index.html')
      await writeFile(artifactPath, '<script src="https://cdn.example.com/app.js"></script>')

      try {
        await (svc as any).onInit()
        const requestHandler = agentArtifactSessionMock.webRequest.onBeforeRequest.mock.calls[0]?.[1]
        if (!requestHandler) throw new Error('Agent artifact request handler was not registered')
        const dispatch = (url: string, resourceType: string) =>
          new Promise<{ cancel: boolean }>((resolve) => {
            requestHandler({ resourceType, url, webContentsId: 42 }, resolve)
          })

        await expect(dispatch(pathToFileURL(artifactPath).toString(), 'mainFrame')).resolves.toEqual({ cancel: false })
        await expect(dispatch('https://cdn.example.com/app.js', 'script')).resolves.toEqual({ cancel: true })
        await expect(dispatch('file://attacker/share/app.js', 'script')).resolves.toEqual({ cancel: true })
      } finally {
        await rm(tempDirectory, { recursive: true, force: true })
      }
    })
  })

  it('replays the existing main window to late subscribers', () => {
    ;(svc as any).mainWindow = win
    const listener = vi.fn()

    svc.onMainWindowCreated(listener)

    expect(listener).toHaveBeenCalledWith(win)
  })

  it('logs late subscriber replay failures without throwing', () => {
    ;(svc as any).mainWindow = win
    const error = new Error('listener failed')
    const listener = vi.fn(() => {
      throw error
    })

    expect(() => svc.onMainWindowCreated(listener)).not.toThrow()

    expect(listener).toHaveBeenCalledWith(win)
  })

  describe('close handler', () => {
    it('does nothing when application.isQuitting is true (lets native close proceed)', () => {
      applicationMock.isQuitting = true
      attachCloseListener(svc, win)
      const event = makeCloseEvent()

      win.emit('close', event)

      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(win.hide).not.toHaveBeenCalled()
      expect(applicationMock.quit).not.toHaveBeenCalled()
    })

    describe.each([
      ['isWin', false],
      ['isWin', true],
      ['isLinux', false],
      ['isLinux', true]
    ] as const)('direct exit on %s with tray enabled=%s', (platform, trayEnabled) => {
      beforeEach(() => {
        platformState[platform] = true
        prefValues['app.tray.enabled'] = trayEnabled
        prefValues['app.tray.on_close'] = false
        attachCloseListener(svc, win)
      })

      it('preserves the window on repeated closes while quit is blocked', async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const event = new Event('close', { cancelable: true })
          win.emit('close', event)
          expect(event.defaultPrevented).toBe(true)
          await nextImmediate()
        }

        expect(applicationMock.quit).toHaveBeenCalledTimes(2)
        expect(win.hide).not.toHaveBeenCalled()
        expect(win.minimize).not.toHaveBeenCalled()
      })

      it('finishes cancelling the original close before allowing an accepted quit to close the window', async () => {
        const quitClose = new Event('close', { cancelable: true })
        applicationMock.quit.mockImplementation(() => {
          applicationMock.isQuitting = true
          win.emit('close', quitClose)
        })
        const originalClose = new Event('close', { cancelable: true })

        win.emit('close', originalClose)

        expect(originalClose.defaultPrevented).toBe(true)
        expect(applicationMock.quit).not.toHaveBeenCalled()
        await nextImmediate()
        expect(applicationMock.quit).toHaveBeenCalledTimes(1)
        expect(quitClose.defaultPrevented).toBe(false)
      })
    })

    it('preventDefaults and hides after minimizing on Win when tray + on_close are both enabled', () => {
      platformState.isWin = true
      prefValues['app.tray.enabled'] = true
      prefValues['app.tray.on_close'] = true
      trayServiceMock.state = 'ready'
      trayServiceMock.isActivated = true
      attachCloseListener(svc, win)
      const event = makeCloseEvent()

      win.emit('close', event)

      expect(applicationMock.quit).not.toHaveBeenCalled()
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).toHaveBeenCalledWith(true)
      expect(win.minimize).toHaveBeenCalledTimes(1)
      expect(win.hide).toHaveBeenCalledTimes(1)
      expect(win.setSkipTaskbar.mock.invocationCallOrder[0]).toBeLessThan(win.minimize.mock.invocationCallOrder[0])
      expect(win.minimize.mock.invocationCallOrder[0]).toBeLessThan(win.hide.mock.invocationCallOrder[0])
      expect(win.show).not.toHaveBeenCalled()
      expect(win.restore).not.toHaveBeenCalled()
      expect(win.focus).not.toHaveBeenCalled()
    })

    it.each([
      [false, true],
      [true, false]
    ])('quits on Windows with tray enabled=%s and on_close=%s despite an active tray', async (trayEnabled, onClose) => {
      platformState.isWin = true
      prefValues['app.tray.enabled'] = trayEnabled
      prefValues['app.tray.on_close'] = onClose
      trayServiceMock.state = 'ready'
      trayServiceMock.isActivated = true
      attachCloseListener(svc, win)
      const event = makeCloseEvent()

      win.emit('close', event)

      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(applicationMock.quit).not.toHaveBeenCalled()
      await nextImmediate()
      expect(applicationMock.quit).toHaveBeenCalledTimes(1)
      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).not.toHaveBeenCalled()
      expect(win.minimize).not.toHaveBeenCalled()
      expect(win.hide).not.toHaveBeenCalled()
    })

    it.each([
      ['Windows', 'ready'],
      ['Windows', 'stopped'],
      ['Windows', 'created'],
      ['Windows', 'initializing'],
      ['Windows', 'destroyed'],
      ['Linux', 'ready'],
      ['Linux', 'stopped'],
      ['Linux', 'created'],
      ['Linux', 'initializing'],
      ['Linux', 'destroyed']
    ])('quits on %s with an inactive tray in state %s', async (platform, state) => {
      platformState.isWin = platform === 'Windows'
      platformState.isLinux = platform === 'Linux'
      prefValues['app.tray.enabled'] = true
      prefValues['app.tray.on_close'] = true
      trayServiceMock.state = state
      trayServiceMock.isActivated = false
      attachCloseListener(svc, win)
      const event = makeCloseEvent()

      win.emit('close', event)

      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(applicationMock.quit).not.toHaveBeenCalled()
      await nextImmediate()
      expect(applicationMock.quit).toHaveBeenCalledTimes(1)
      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).not.toHaveBeenCalled()
      expect(win.minimize).not.toHaveBeenCalled()
      expect(win.hide).not.toHaveBeenCalled()
    })

    it('rechecks tray activation on each close', async () => {
      platformState.isWin = true
      prefValues['app.tray.enabled'] = true
      prefValues['app.tray.on_close'] = true
      trayServiceMock.state = 'ready'
      trayServiceMock.isActivated = true
      attachCloseListener(svc, win)
      const firstEvent = makeCloseEvent()

      win.emit('close', firstEvent)

      expect(applicationMock.quit).not.toHaveBeenCalled()
      expect(firstEvent.preventDefault).toHaveBeenCalledTimes(1)
      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).toHaveBeenCalledWith(true)
      expect(win.minimize).toHaveBeenCalledTimes(1)
      expect(win.hide).toHaveBeenCalledTimes(1)
      expect(win.setSkipTaskbar.mock.invocationCallOrder[0]).toBeLessThan(win.minimize.mock.invocationCallOrder[0])
      expect(win.minimize.mock.invocationCallOrder[0]).toBeLessThan(win.hide.mock.invocationCallOrder[0])
      expect(win.show).not.toHaveBeenCalled()
      expect(win.restore).not.toHaveBeenCalled()
      expect(win.focus).not.toHaveBeenCalled()

      ;(svc as any).mainWindow = win
      svc.showMainWindow()
      win.setOpacity.mockClear()
      win.setSkipTaskbar.mockClear()
      win.minimize.mockClear()
      win.hide.mockClear()
      trayServiceMock.state = 'stopped'
      trayServiceMock.isActivated = false
      const secondEvent = makeCloseEvent()

      win.emit('close', secondEvent)

      expect(secondEvent.preventDefault).toHaveBeenCalledTimes(1)
      expect(applicationMock.quit).not.toHaveBeenCalled()
      await nextImmediate()
      expect(applicationMock.quit).toHaveBeenCalledTimes(1)
      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).not.toHaveBeenCalled()
      expect(win.minimize).not.toHaveBeenCalled()
      expect(win.hide).not.toHaveBeenCalled()
    })

    it('exposes the window once per show across repeated Windows close-to-tray cycles', () => {
      platformState.isWin = true
      prefValues['app.tray.enabled'] = true
      prefValues['app.tray.on_close'] = true
      trayServiceMock.state = 'ready'
      trayServiceMock.isActivated = true
      ;(svc as any).mainWindow = win
      attachCloseListener(svc, win)

      for (let cycle = 1; cycle <= 2; cycle++) {
        const event = makeCloseEvent()
        win.emit('close', event)

        expect(event.preventDefault).toHaveBeenCalledTimes(1)
        expect(applicationMock.quit).not.toHaveBeenCalled()
        expect(win.hide).toHaveBeenCalledTimes(cycle)
        expect(win.minimize).toHaveBeenCalledTimes(cycle)
        expect(win.show).toHaveBeenCalledTimes(cycle - 1)
        expect(win.restore).toHaveBeenCalledTimes(cycle - 1)
        expect(win.focus).toHaveBeenCalledTimes(cycle - 1)
        win.isVisible.mockReturnValue(false)
        win.isMinimized.mockReturnValue(true)

        svc.showMainWindow()

        expect(win.restore).toHaveBeenCalledTimes(cycle)
        expect(win.show).toHaveBeenCalledTimes(cycle)
        expect(win.focus).toHaveBeenCalledTimes(cycle)
        expect(win.hide).toHaveBeenCalledTimes(cycle)
        expect(win.minimize).toHaveBeenCalledTimes(cycle)
        expect(win.hide.mock.invocationCallOrder[cycle - 1]).toBeLessThan(win.show.mock.invocationCallOrder[cycle - 1])
        win.isVisible.mockReturnValue(true)
        win.isMinimized.mockReturnValue(false)
      }
    })

    it('hides on macOS by default (system handles dock + relaunch)', () => {
      platformState.isMac = true
      prefValues['app.tray.enabled'] = false
      attachCloseListener(svc, win)
      const event = makeCloseEvent()

      win.emit('close', event)

      // No quit on macOS even with tray disabled — system follows the standard
      // "close hides, app stays in Dock" pattern; quit is reserved for Cmd+Q.
      expect(applicationMock.quit).not.toHaveBeenCalled()
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(win.hide).toHaveBeenCalledTimes(1)
      // Critical: must NOT suppress Dock on standard mac close. Previous regression
      // hid the Dock icon along with the window, breaking macOS native semantics
      // (Dock tracks app liveness, not window visibility).
      expect(windowManagerMock.behavior.setMacShowInDockByType).not.toHaveBeenCalled()
    })

    it('does not preventDefault when window is fullscreen on macOS+tray (lets native close exit fullscreen)', () => {
      platformState.isMac = true
      prefValues['app.tray.enabled'] = true
      prefValues['app.tray.on_close'] = true
      win.isFullScreen.mockReturnValue(true)
      attachCloseListener(svc, win)
      const event = makeCloseEvent()

      win.emit('close', event)

      expect(event.preventDefault).not.toHaveBeenCalled()
      // hide is still called — the native close path will tear down fullscreen first.
      expect(win.hide).toHaveBeenCalledTimes(1)
    })

    it('suppresses Main-type Dock contribution on macOS + tray on_close', () => {
      platformState.isMac = true
      prefValues['app.tray.enabled'] = true
      prefValues['app.tray.on_close'] = true
      attachCloseListener(svc, win)
      const event = makeCloseEvent()

      win.emit('close', event)

      // wm.behavior.setMacShowInDockByType(Main, false) must be called BEFORE hide so the
      // Dock update resolves to hidden before the window transition lands.
      expect(windowManagerMock.behavior.setMacShowInDockByType).toHaveBeenCalledWith('main', false)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(win.hide).toHaveBeenCalledTimes(1)
    })

    it.each(['Windows', 'Linux'])('does not touch Dock override on %s tray close (Dock is macOS-only)', (platform) => {
      platformState.isWin = platform === 'Windows'
      platformState.isLinux = platform === 'Linux'
      prefValues['app.tray.enabled'] = true
      prefValues['app.tray.on_close'] = true
      trayServiceMock.state = 'ready'
      trayServiceMock.isActivated = true
      attachCloseListener(svc, win)
      const event = makeCloseEvent()

      win.emit('close', event)

      expect(applicationMock.quit).not.toHaveBeenCalled()
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      if (platform === 'Linux') {
        expect(win.hide).toHaveBeenCalledTimes(1)
      }
      expect(windowManagerMock.behavior.setMacShowInDockByType).not.toHaveBeenCalled()
    })
  })

  describe('requestClose', () => {
    it('starts the native close flow only for the current main window', () => {
      ;(svc as any).mainWindow = win
      windowManagerMock.getWindowId.mockReturnValue('main-window')

      expect(svc.requestClose('main-window')).toBe(true)
      expect(win.close).toHaveBeenCalledOnce()
    })

    it('leaves non-main close requests to their lifecycle owner', () => {
      ;(svc as any).mainWindow = win
      windowManagerMock.getWindowId.mockReturnValue('main-window')

      expect(svc.requestClose('sub-window')).toBe(false)
      expect(win.close).not.toHaveBeenCalled()
    })
  })

  describe('toggleMainWindow', () => {
    it('hides a focused visible main window even when tray-close is disabled', () => {
      ;(svc as any).mainWindow = win
      prefValues['app.tray.on_close'] = false

      svc.toggleMainWindow()

      expect(win.hide).toHaveBeenCalledTimes(1)
      expect(windowManagerMock.behavior.setMacShowInDockByType).not.toHaveBeenCalled()
    })

    it('hides after minimizing a focused visible main window on Win even with tray-close disabled', () => {
      platformState.isWin = true
      ;(svc as any).mainWindow = win

      svc.toggleMainWindow()

      expect(applicationMock.quit).not.toHaveBeenCalled()
      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).toHaveBeenCalledWith(true)
      expect(win.minimize).toHaveBeenCalledTimes(1)
      expect(win.hide).toHaveBeenCalledTimes(1)
      expect(win.setSkipTaskbar.mock.invocationCallOrder[0]).toBeLessThan(win.minimize.mock.invocationCallOrder[0])
      expect(win.minimize.mock.invocationCallOrder[0]).toBeLessThan(win.hide.mock.invocationCallOrder[0])
      expect(win.show).not.toHaveBeenCalled()
      expect(win.restore).not.toHaveBeenCalled()
      expect(win.focus).not.toHaveBeenCalled()
      expect(windowManagerMock.behavior.setMacShowInDockByType).not.toHaveBeenCalled()
    })

    it('focuses a visible unfocused main window instead of hiding it', () => {
      ;(svc as any).mainWindow = win
      win.isFocused.mockReturnValue(false)

      svc.toggleMainWindow()

      expect(win.focus).toHaveBeenCalledTimes(1)
      expect(win.hide).not.toHaveBeenCalled()
    })

    it('keeps Dock suppression when hiding on macOS with tray-close enabled', () => {
      platformState.isMac = true
      prefValues['app.tray.on_close'] = true
      ;(svc as any).mainWindow = win

      svc.toggleMainWindow()

      expect(windowManagerMock.behavior.setMacShowInDockByType).toHaveBeenCalledWith('main', false)
      expect(win.hide).toHaveBeenCalledTimes(1)
    })
  })

  describe('Windows taskbar recovery', () => {
    it.each(['restore', 'show'])('restores the taskbar entry on %s events without changing opacity', (event) => {
      platformState.isWin = true
      ;(svc as any).setupWindowEvents(win)

      win.emit(event)

      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).toHaveBeenCalledExactlyOnceWith(false)
      expect(win.show).not.toHaveBeenCalled()
      expect(win.restore).not.toHaveBeenCalled()
      expect(win.focus).not.toHaveBeenCalled()
    })

    it.each(['restore', 'show'])('skips taskbar recovery on %s events from a destroyed window', (event) => {
      platformState.isWin = true
      ;(svc as any).setupWindowEvents(win)
      win.isDestroyed.mockReturnValue(true)

      win.emit(event)

      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).not.toHaveBeenCalled()
      expect(win.show).not.toHaveBeenCalled()
      expect(win.restore).not.toHaveBeenCalled()
      expect(win.focus).not.toHaveBeenCalled()
    })

    it('does not apply Windows taskbar recovery on other platforms', () => {
      ;(svc as any).setupWindowEvents(win)

      win.emit('restore')
      win.emit('show')

      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).not.toHaveBeenCalled()
    })
  })

  describe.each(['showMainWindow', 'toggleMainWindow'] as const)('%s Windows recovery', (action) => {
    it.each([
      ['hidden + minimized', false, true],
      ['hidden + non-minimized', false, false],
      ['visible + minimized', true, true]
    ] as const)('restores the taskbar entry and exposes a %s window before focus', (_state, visible, minimized) => {
      platformState.isWin = true
      ;(svc as any).mainWindow = win
      win.isVisible.mockReturnValue(visible)
      win.isMinimized.mockReturnValue(minimized)
      win.isFocused.mockReturnValue(false)

      svc[action]()

      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).toHaveBeenCalledExactlyOnceWith(false)
      expect(win.show).toHaveBeenCalledTimes(1)
      expect(win.focus).toHaveBeenCalledTimes(1)
      expect(win.minimize).not.toHaveBeenCalled()
      expect(win.hide).not.toHaveBeenCalled()
      if (minimized) {
        expect(win.restore).toHaveBeenCalledTimes(1)
        expect(win.setSkipTaskbar.mock.invocationCallOrder[0]).toBeLessThan(win.restore.mock.invocationCallOrder[0])
        expect(win.restore.mock.invocationCallOrder[0]).toBeLessThan(win.show.mock.invocationCallOrder[0])
      } else {
        expect(win.restore).not.toHaveBeenCalled()
        expect(win.setSkipTaskbar.mock.invocationCallOrder[0]).toBeLessThan(win.show.mock.invocationCallOrder[0])
      }
      expect(win.show.mock.invocationCallOrder[0]).toBeLessThan(win.focus.mock.invocationCallOrder[0])
      expect(win.setMinimumSize).not.toHaveBeenCalled()
    })
  })

  it.each([
    [520, 600],
    [960, 600],
    [800, 540]
  ])('temporarily clears the native minimum of %i × %i during Windows tray recovery', (width, height) => {
    platformState.isWin = true
    prefValues['app.tray.enabled'] = true
    prefValues['app.tray.on_close'] = true
    trayServiceMock.isActivated = true
    ;(svc as any).mainWindow = win
    attachCloseListener(svc, win)
    win.getMinimumSize.mockReturnValue([width, height])

    win.emit('close', makeCloseEvent())
    expect(win.setMinimumSize).not.toHaveBeenCalled()
    win.isVisible.mockReturnValue(false)
    win.isMinimized.mockReturnValue(true)
    win.restore.mockImplementation(() => win.isMinimized.mockReturnValue(false))
    win.show.mockImplementation(() => win.isVisible.mockReturnValue(true))

    svc.showMainWindow()

    expect(win.setMinimumSize.mock.calls).toEqual([
      [0, 0],
      [width, height]
    ])
    const [clearMinimum, restoreMinimum] = win.setMinimumSize.mock.invocationCallOrder
    expect(win.setOpacity).not.toHaveBeenCalled()
    expect(clearMinimum).toBeLessThan(win.restore.mock.invocationCallOrder[0])
    expect(win.show.mock.invocationCallOrder[0]).toBeLessThan(restoreMinimum)
    expect(restoreMinimum).toBeLessThan(win.focus.mock.invocationCallOrder[0])
    expect(win.setBounds).not.toHaveBeenCalled()
  })

  it('clears and restores the native minimum when toggling the Windows window to tray and back', () => {
    platformState.isWin = true
    ;(svc as any).mainWindow = win
    win.minimize.mockImplementation(() => win.isMinimized.mockReturnValue(true))
    win.hide.mockImplementation(() => win.isVisible.mockReturnValue(false))

    svc.toggleMainWindow()
    expect(win.hide).toHaveBeenCalledOnce()
    expect(win.setMinimumSize).not.toHaveBeenCalled()
    svc.toggleMainWindow()

    expect(win.setMinimumSize.mock.calls).toEqual([
      [0, 0],
      [960, 600]
    ])
    expect(win.setBounds).not.toHaveBeenCalled()
  })

  describe('Windows recovery after closing to tray', () => {
    beforeEach(() => {
      platformState.isWin = true
      prefValues['app.tray.enabled'] = true
      prefValues['app.tray.on_close'] = true
      trayServiceMock.isActivated = true
    })

    it.each(['showMainWindow', 'toggleMainWindow'] as const)(
      'leaves the native minimum alone when %s restores a later ordinary minimize',
      (action) => {
        ;(svc as any).mainWindow = win
        attachCloseListener(svc, win)
        win.emit('close', makeCloseEvent())
        win.isMinimized.mockReturnValue(true)
        win.isVisible.mockReturnValue(false)
        win.restore.mockImplementation(() => win.isMinimized.mockReturnValue(false))
        win.show.mockImplementation(() => win.isVisible.mockReturnValue(true))

        svc.showMainWindow()
        expect(win.setMinimumSize.mock.calls).toEqual([
          [0, 0],
          [960, 600]
        ])
        win.setMinimumSize.mockClear()
        win.isMinimized.mockReturnValue(true)
        win.isVisible.mockReturnValue(false)
        svc[action]()

        expect(win.setMinimumSize).not.toHaveBeenCalled()
      }
    )

    it.each(['restore', 'show'])('leaves the native minimum alone after an external %s', (event) => {
      ;(svc as any).mainWindow = win
      attachCloseListener(svc, win)
      ;(svc as any).setupWindowEvents(win)
      win.emit('close', makeCloseEvent())
      win.emit(event)
      win.isMinimized.mockReturnValue(true)
      win.isVisible.mockReturnValue(false)

      svc.showMainWindow()

      expect(win.setMinimumSize).not.toHaveBeenCalled()
    })

    it('leaves the native minimum alone when a rebuilt window was only minimized', async () => {
      await (svc as any).onInit()
      const created = (windowManagerMock.onWindowCreatedByType.mock.calls as any[])[0][1]
      const destroyed = (windowManagerMock.onWindowDestroyedByType.mock.calls as any[])[0][1]
      created({ window: win })
      win.emit('close', makeCloseEvent())
      win.isDestroyed.mockReturnValue(true)
      win.emit('closed')
      destroyed()

      const rebuilt = createMockWindow()
      created({ window: rebuilt })
      rebuilt.isMinimized.mockReturnValue(true)
      rebuilt.isVisible.mockReturnValue(false)
      svc.showMainWindow()

      expect(rebuilt.setMinimumSize).not.toHaveBeenCalled()
    })
  })

  describe('macOS main window activation', () => {
    it.each([false, true])('brings the existing app forward when minimized=%s', (minimized) => {
      platformState.isMac = true
      win.isMinimized.mockReturnValue(minimized)
      ;(svc as any).mainWindow = win
      let frontmost = false
      vi.mocked(app.focus).mockImplementation((options) => {
        if (options?.steal) frontmost = true
      })
      svc.showMainWindow()
      expect(frontmost).toBe(true)
    })
  })

  describe('showMainWindow init data', () => {
    it('restores a hidden macOS window without transforming the app process type', () => {
      platformState.isMac = true
      win.isVisible.mockReturnValue(false)
      ;(svc as any).mainWindow = win

      svc.showMainWindow()

      expect(win.setVisibleOnAllWorkspaces).not.toHaveBeenCalled()
      expect(win.show).toHaveBeenCalledOnce()
      expect(win.focus).toHaveBeenCalledOnce()
    })

    it.each([false, true])(
      'pushes init data after focusing an existing Windows window with minimized=%s',
      (minimized) => {
        const initData = { kind: 'navigation' as const, to: '/settings/about' as const, requestId: 1 }
        platformState.isWin = true
        ;(svc as any).mainWindow = win
        win.isVisible.mockReturnValue(false)
        win.isMinimized.mockReturnValue(minimized)

        svc.showMainWindow(initData)

        expect(windowManagerMock.pushInitDataToType).toHaveBeenCalledWith(WindowType.Main, initData)
        expect(win.focus.mock.invocationCallOrder[0]).toBeLessThan(
          windowManagerMock.pushInitDataToType.mock.invocationCallOrder[0]
        )
        expect(windowManagerMock.open).not.toHaveBeenCalled()
      }
    )

    it.each(['macOS', 'Windows', 'Linux'])('aligns native controls with the main tab bar on %s', (platform) => {
      platformState.isMac = platform === 'macOS'
      platformState.isWin = platform === 'Windows'
      platformState.isLinux = platform === 'Linux'

      svc.showMainWindow()

      const [type, args] = windowManagerMock.open.mock.calls[0]
      const options = mergeWindowOptions(type, args?.options)
      expect(options.titleBarOverlay).toMatchObject({ height: 42 })
      if (platform === 'macOS') expect(options.trafficLightPosition?.y).toBe(14)
    })

    it('provides screen fitting for fresh main window construction', () => {
      vi.mocked(screen.getDisplayMatching).mockReturnValue({
        workArea: { x: -800, y: 25, width: 800, height: 540 }
      } as any)
      svc.showMainWindow()
      const args = windowManagerMock.open.mock.calls.at(-1)?.[1]
      const config: WindowOptions = { x: -700, y: 100, width: 1200, height: 760 }

      args?.configureOptions?.(config)

      expect(config).toEqual({ x: -800, y: 25, width: 800, height: 540, minWidth: 800, minHeight: 540 })
    })

    it.each(['missing', 'destroyed'])('passes init data into WindowManager when the main window is %s', (state) => {
      const initData = { kind: 'navigation' as const, to: '/settings/provider' as const, requestId: 1 }
      platformState.isWin = true
      if (state === 'destroyed') {
        ;(svc as any).mainWindow = win
        win.isDestroyed.mockReturnValue(true)
      }

      svc.showMainWindow(initData)

      expect(windowManagerMock.open).toHaveBeenCalledWith(
        WindowType.Main,
        expect.objectContaining({
          initData
        })
      )
      expect(windowManagerMock.pushInitDataToType).not.toHaveBeenCalled()
      expect(win.setOpacity).not.toHaveBeenCalled()
      expect(win.setSkipTaskbar).not.toHaveBeenCalled()
      expect(win.restore).not.toHaveBeenCalled()
      expect(win.show).not.toHaveBeenCalled()
      expect(win.focus).not.toHaveBeenCalled()
    })
  })

  describe('initial window presentation', () => {
    const dockShowMock = (app.dock as NonNullable<typeof app.dock>).show
    const tabAttachInitData = {
      kind: 'tab-attach' as const,
      tab: { id: 'tab-1', type: 'route' as const, url: '/app/chat', title: 'Chat' },
      requestId: 1
    }

    // Boot the service the way the lifecycle container does: onInit registers
    // the window callbacks, onReady arms the launch-to-tray flag and creates
    // the initial window. The mocked WindowManager does not replay created
    // events, so tests drive the captured callbacks manually.
    async function bootWith(onLaunch: boolean) {
      prefValues['app.tray.on_launch'] = onLaunch
      await (svc as any).onInit()
      await (svc as any).onReady()
      const created = (windowManagerMock.onWindowCreatedByType.mock.calls as any[])[0]?.[1]
      const destroyed = (windowManagerMock.onWindowDestroyedByType.mock.calls as any[])[0]?.[1]
      if (!created || !destroyed) throw new Error('window lifecycle callbacks not registered')
      return { created, destroyed }
    }

    // Rebuild the main window the way showMainWindow does on cold start and
    // replay the created callback so setupWindowEvents attaches `ready-to-show`.
    function rebuildAndShow(svc: MainWindowService, created: (event: { window: MockBrowserWindow }) => void) {
      ;(svc as any).mainWindow = null
      svc.showMainWindow(tabAttachInitData)
      const rebuilt = createMockWindow()
      created({ window: rebuilt })
      return rebuilt
    }

    it('hides the initial launch window ONCE when tray-on-launch is armed, then shows rebuilds', async () => {
      platformState.isMac = true
      const { created } = await bootWith(true)

      // First window: created by onReady with launch-to-tray — stays hidden.
      const initial = createMockWindow()
      created({ window: initial })
      initial.emit('ready-to-show')
      windowManagerMock.getWindow.mockReturnValue(initial)
      svc.reportStartupState('main', 'painted')
      await Promise.resolve()
      expect(initial.show).not.toHaveBeenCalled()
      expect(dockShowMock).not.toHaveBeenCalled()

      // Runtime rebuild (tab attach cold path): must become visible even
      // though app.tray.on_launch is still enabled.
      const rebuilt = rebuildAndShow(svc, created)
      rebuilt.emit('ready-to-show')
      expect(rebuilt.show).toHaveBeenCalledTimes(1)
      expect(rebuilt.webContents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(true)
      // WindowManager owns the Dock; showing it here would override a Dock hold.
      expect(dockShowMock).not.toHaveBeenCalled()
    })

    it.each(['content-first', 'paint-first'] as const)(
      'enables background throttling once both ready-to-show and painted settle (%s)',
      async (order) => {
        const { created } = await bootWith(false)
        const main = createMockWindow()
        windowManagerMock.getWindow.mockReturnValue(main)
        created({ window: main })

        if (order === 'content-first') svc.reportStartupState('main', 'painted')
        else main.emit('ready-to-show')
        await Promise.resolve()
        expect(main.webContents.setBackgroundThrottling).not.toHaveBeenCalled()

        if (order === 'content-first') main.emit('ready-to-show')
        else svc.reportStartupState('main', 'painted')
        await Promise.resolve()
        expect(main.webContents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(true)
      }
    )

    it('enables background throttling for a hidden launch-to-tray window once initial paint finishes and does not repeat on show', async () => {
      const { created } = await bootWith(true)
      const main = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(main)
      created({ window: main })

      main.emit('ready-to-show')
      expect(main.webContents.setBackgroundThrottling).not.toHaveBeenCalled()
      svc.reportStartupState('main', 'painted')
      await Promise.resolve()
      expect(main.show).not.toHaveBeenCalled()
      expect(main.webContents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(true)

      svc.showMainWindow()
      await Promise.resolve()
      expect(main.show).toHaveBeenCalledOnce()
      expect(main.webContents.setBackgroundThrottling).toHaveBeenCalledOnce()
    })

    it('skips enabling background throttling if the window or webContents is destroyed before ready-to-show', async () => {
      const { created } = await bootWith(false)
      const { win: main, contents, markDestroyed } = createDestroyableMockWindow()
      windowManagerMock.getWindow.mockReturnValue(main)
      created({ window: main })

      svc.reportStartupState('main', 'painted')
      markDestroyed({ window: false, webContents: true })
      expect(() => main.emit('ready-to-show')).not.toThrow()
      expect(contents.setBackgroundThrottling).not.toHaveBeenCalled()
    })

    it('dismisses the upgrade panel immediately when launching hidden to tray', async ({ onTestFinished }) => {
      const startupPanel = createMockWindow()
      const panel = vi
        .spyOn(applicationMock, 'startupPanel', 'get')
        .mockReturnValue(startupPanel as unknown as Electron.BrowserWindow)
      onTestFinished(() => panel.mockRestore())

      const { created } = await bootWith(true)
      const initial = createMockWindow()
      created({ window: initial })
      initial.emit('ready-to-show')
      await Promise.resolve()

      expect(applicationMock.dismissStartupPanel).toHaveBeenCalledOnce()
      expect(initial.show).not.toHaveBeenCalled()
    })

    it('keeps the upgrade panel focused on activation until the main screen paints', async ({ onTestFinished }) => {
      const startupPanel = createMockWindow()
      const panel = vi
        .spyOn(applicationMock, 'startupPanel', 'get')
        .mockReturnValue(startupPanel as unknown as Electron.BrowserWindow)
      onTestFinished(() => panel.mockRestore())
      const { created } = await bootWith(false)
      const main = createMockWindow()
      main.show.mockImplementation(() => {
        main.emit('show')
      })
      created({ window: main })
      main.emit('ready-to-show')
      windowManagerMock.getWindow.mockImplementation((id) => (id === 'main' ? main : undefined))
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
      await vi.advanceTimersByTimeAsync(2000)
      svc.showMainWindow()
      expect(startupPanel.focus).toHaveBeenCalled()
      svc.reportStartupState('secondary', 'painted')
      expect(main.show).not.toHaveBeenCalled()
      expect(applicationMock.dismissStartupPanel).not.toHaveBeenCalled()
      svc.reportStartupState('main', 'painted')
      svc.reportStartupState('main', 'painted')
      await Promise.resolve()
      expect(main.show).toHaveBeenCalledOnce()
      expect(applicationMock.dismissStartupPanel).toHaveBeenCalledOnce()
    })

    it('offers restart after a main-frame load failure and keeps duplicate activations on the error dialog', async ({
      onTestFinished
    }) => {
      const panel = vi
        .spyOn(applicationMock, 'startupPanel', 'get')
        .mockReturnValue(createMockWindow() as unknown as Electron.BrowserWindow)
      onTestFinished(() => panel.mockRestore())
      const decision = Promise.withResolvers<Electron.MessageBoxReturnValue>()
      vi.mocked(dialog.showMessageBox).mockReturnValue(decision.promise)
      const { created } = await bootWith(false)
      created({ window: win })
      windowManagerMock.getWindow.mockReturnValue(win)
      const loadError = win.webContents.on.mock.calls.find(([event]) => event === 'did-fail-load')![1]
      loadError({}, -3, 'ERR_ABORTED', 'file:///index.html', true)
      loadError({}, -6, 'ERR_FILE_NOT_FOUND', 'file:///frame.html', false)
      expect(dialog.showMessageBox).not.toHaveBeenCalled()

      loadError({}, -6, 'ERR_FILE_NOT_FOUND', 'file:///index.html', true)
      expect(applicationMock.dismissStartupPanel).toHaveBeenCalledOnce()
      svc.showMainWindow()
      svc.reportStartupState('main', 'painted')
      win.emit('ready-to-show')
      expect(win.show).not.toHaveBeenCalled()
      expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: 'error',
          defaultId: 0,
          cancelId: 1
        })
      )
      decision.resolve({ response: 0, checkboxChecked: false })
      await decision.promise
      expect(applicationMock.relaunch).toHaveBeenCalledOnce()
    })

    it('defers a failed tray launch until an explicit activation and honors Quit', async () => {
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false })
      const { created } = await bootWith(true)
      created({ window: win })
      windowManagerMock.getWindow.mockReturnValue(win)
      svc.reportStartupState('main', 'failed')
      win.emit('ready-to-show')
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
      svc.showMainWindow()
      await Promise.resolve()
      expect(dialog.showMessageBox).toHaveBeenCalledOnce()
      expect(applicationMock.quit).toHaveBeenCalledOnce()
      expect(win.show).not.toHaveBeenCalled()
    })

    it.each(['content-first', 'paint-first'] as const)(
      'presents a fast first screen once drawable (%s)',
      async (order) => {
        const { created } = await bootWith(false)
        const main = createMockWindow()
        main.show.mockImplementation(() => {
          main.emit('show')
        })
        windowManagerMock.getWindow.mockReturnValue(main)
        created({ window: main })
        if (order === 'content-first') svc.reportStartupState('main', 'painted')
        else main.emit('ready-to-show')
        await Promise.resolve()
        expect(main.show).not.toHaveBeenCalled()
        if (order === 'content-first') main.emit('ready-to-show')
        else svc.reportStartupState('main', 'painted')
        await Promise.resolve()
        expect(main.show).toHaveBeenCalledOnce()
      }
    )

    it('skips the Logo if content mounts just before the deadline and paints afterwards', async ({
      onTestFinished
    }) => {
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
      const { created } = await bootWith(false)
      const main = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(main)
      created({ window: main })
      main.emit('ready-to-show')
      await vi.advanceTimersByTimeAsync(249)
      svc.reportStartupState('main', 'mounted')
      await vi.advanceTimersByTimeAsync(100)
      expect(main.show).not.toHaveBeenCalled()
      svc.reportStartupState('main', 'painted')
      await Promise.resolve()
      expect(main.show).toHaveBeenCalledOnce()
    })

    it('reveals the Logo after the time remaining since bootstrap and never reopens a closed window', async ({
      onTestFinished
    }) => {
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
      for (const closed of [false, true]) {
        const { created } = await bootWith(false)
        const main = createMockWindow()
        created({ window: main })
        main.emit('ready-to-show')
        await vi.advanceTimersByTimeAsync(249)
        expect(main.show).not.toHaveBeenCalled()
        if (closed) main.emit('closed')
        await vi.advanceTimersByTimeAsync(1)
        expect(main.show).toHaveBeenCalledTimes(closed ? 0 : 1)
      }
    })

    it('clears the flag when the initial window is destroyed before ready-to-show', async () => {
      platformState.isMac = true
      const { created, destroyed } = await bootWith(true)

      // Initial window destroyed before it ever became ready — the armed flag
      // must not survive into the next window's ready-to-show.
      created({ window: createMockWindow() })
      destroyed()

      const rebuilt = rebuildAndShow(svc, created)
      rebuilt.emit('ready-to-show')
      expect(rebuilt.show).toHaveBeenCalledTimes(1)
    })

    // Mirrors Electron's BrowserWindow/WebContents destruction semantics: accessing
    // win.webContents after win.isDestroyed() or removing listeners on a destroyed
    // webContents throws TypeError('Object has been destroyed').
    function createDestroyableMockWindow() {
      const win = createMockWindow()
      const contents = win.webContents
      let windowDestroyed = false
      let contentsDestroyed = false
      win.isDestroyed.mockImplementation(() => windowDestroyed)
      contents.isDestroyed.mockImplementation(() => contentsDestroyed)
      contents.removeListener.mockImplementation(() => {
        if (contentsDestroyed) {
          throw new TypeError('Object has been destroyed')
        }
      })
      Object.defineProperty(win, 'webContents', {
        configurable: true,
        get() {
          if (windowDestroyed) {
            throw new TypeError('Object has been destroyed')
          }
          return contents
        }
      })
      return {
        win,
        contents,
        markDestroyed({ window = true, webContents = true } = {}) {
          windowDestroyed = window
          contentsDestroyed = webContents
        }
      }
    }

    it('cleans up safely when a launch-to-tray window is destroyed before ever showing', async () => {
      platformState.isMac = true
      const { created } = await bootWith(true)
      const { win: initial, contents, markDestroyed } = createDestroyableMockWindow()
      created({ window: initial })
      initial.emit('ready-to-show')
      windowManagerMock.getWindow.mockReturnValue(initial)
      svc.reportStartupState('main', 'painted')
      await Promise.resolve()
      expect(initial.show).not.toHaveBeenCalled()

      windowManagerMock.open.mockClear()
      markDestroyed()
      expect(() => initial.emit('closed')).not.toThrow()
      expect(contents.removeListener).not.toHaveBeenCalled()
      expect(applicationMock.dismissStartupPanel).toHaveBeenCalledOnce()

      svc.reportStartupState('main', 'failed')
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
      svc.showMainWindow()
      expect(windowManagerMock.open).toHaveBeenCalledOnce()
    })

    it('cancels the logo timer and cleans up when a foreground window is destroyed before paint', async ({
      onTestFinished
    }) => {
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
      const { created } = await bootWith(false)
      const { win: main, contents, markDestroyed } = createDestroyableMockWindow()
      created({ window: main })
      main.emit('ready-to-show')

      markDestroyed()
      expect(() => main.emit('closed')).not.toThrow()
      expect(contents.removeListener).not.toHaveBeenCalled()
      expect(applicationMock.dismissStartupPanel).toHaveBeenCalledOnce()

      await vi.advanceTimersByTimeAsync(300)
      expect(main.show).not.toHaveBeenCalled()
    })

    it('skips listener removal when closed with a live window but destroyed webContents', async () => {
      const { created } = await bootWith(true)
      const { win: initial, contents, markDestroyed } = createDestroyableMockWindow()
      created({ window: initial })

      markDestroyed({ window: false, webContents: true })
      expect(() => initial.emit('closed')).not.toThrow()
      expect(contents.removeListener).not.toHaveBeenCalled()
      expect(applicationMock.dismissStartupPanel).toHaveBeenCalledOnce()

      svc.showMainWindow()
      expect(initial.show).toHaveBeenCalledOnce()
    })

    it('cleans up safely when closed after a main-frame load failure', async () => {
      vi.mocked(dialog.showMessageBox).mockReturnValueOnce(new Promise(() => {}))
      const { created } = await bootWith(false)
      const { win: main, contents, markDestroyed } = createDestroyableMockWindow()
      created({ window: main })
      const loadError = contents.on.mock.calls.find(([event]) => event === 'did-fail-load')![1]
      loadError({}, -6, 'ERR_FILE_NOT_FOUND', 'file:///index.html', true)
      expect(dialog.showMessageBox).toHaveBeenCalledOnce()
      expect(applicationMock.dismissStartupPanel).toHaveBeenCalledOnce()

      applicationMock.dismissStartupPanel.mockClear()
      windowManagerMock.open.mockClear()
      markDestroyed()
      expect(() => main.emit('closed')).not.toThrow()
      expect(contents.removeListener).not.toHaveBeenCalled()
      expect(applicationMock.dismissStartupPanel).toHaveBeenCalledOnce()

      svc.showMainWindow()
      expect(windowManagerMock.open).toHaveBeenCalledOnce()
    })

    it('restores a tray-hidden window on explicit request once mounted, without waiting for painted (#26960)', async () => {
      platformState.isWin = true
      const { created } = await bootWith(true)
      const initial = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(initial)
      created({ window: initial })
      // Drawable + mounted arrive, but the `painted` signal never does.
      initial.emit('ready-to-show')
      svc.reportStartupState('main', 'mounted')
      expect(initial.show).not.toHaveBeenCalled()

      svc.showMainWindow()

      expect(initial.show).toHaveBeenCalledTimes(1)
      expect(initial.setSkipTaskbar).toHaveBeenCalledWith(false)
      // Tray hiding no longer writes opacity (it would add WS_EX_LAYERED);
      // the deferred show must not reintroduce it.
      expect(initial.setOpacity).not.toHaveBeenCalled()
    })

    it('forces show after an explicit restore timeout when first paint never arrives (#26960)', async ({
      onTestFinished
    }) => {
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false })
      vi.mocked(dialog.showMessageBox).mockClear()
      const { created } = await bootWith(true)
      const initial = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(initial)
      created({ window: initial })
      // Slow boot: neither ready-to-show nor mounted/painted has arrived yet.
      svc.showMainWindow()
      expect(initial.show).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(2000)

      expect(initial.show).toHaveBeenCalledTimes(1)
      // Failure recovery must stay armed after the forced show. Deliver a real
      // native main-frame failure through the event-capable webContents mock:
      // removing the production `did-fail-load` registration makes this emit a
      // no-op, so the dialog assertion below fails.
      initial.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///index.html', true)
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
      // Exactly one dialog: further native/renderer failure reports are no-ops.
      initial.webContents.emit('preload-error', {}, '/preload/index.js', new Error('preload failed'))
      svc.reportStartupState('main', 'failed')
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    })

    it('keeps preload-error recovery armed after an explicit restore timeout (#26960)', async ({ onTestFinished }) => {
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false })
      vi.mocked(dialog.showMessageBox).mockClear()
      const { created } = await bootWith(true)
      const initial = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(initial)
      created({ window: initial })
      svc.showMainWindow()
      await vi.advanceTimersByTimeAsync(2000)
      expect(initial.show).toHaveBeenCalledTimes(1)

      // Delivering the native preload failure proves the registration itself
      // survived the forced show (a renderer `failed` report cannot).
      initial.webContents.emit('preload-error', {}, '/preload/index.js', new Error('preload failed'))
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    })

    it('keeps renderer failure recovery armed after an explicit restore timeout (#26960)', async ({
      onTestFinished
    }) => {
      vi.useFakeTimers()
      onTestFinished(() => {
        vi.useRealTimers()
      })
      vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false })
      vi.mocked(dialog.showMessageBox).mockClear()
      const { created } = await bootWith(true)
      const initial = createMockWindow()
      windowManagerMock.getWindow.mockReturnValue(initial)
      created({ window: initial })
      svc.showMainWindow()
      await vi.advanceTimersByTimeAsync(2000)
      expect(initial.show).toHaveBeenCalledTimes(1)
      expect(dialog.showMessageBox).not.toHaveBeenCalled()

      // The renderer `failed` report is the FIRST failure after the forced
      // show: it is routed through pendingMainContent, so this fails if the
      // timeout path clears the pending presentation (native listeners alone
      // would not catch that).
      svc.reportStartupState('main', 'failed')
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1)
    })
  })

  describe('crash recovery', () => {
    it('reloads webContents on first crash', () => {
      attachCrashMonitor(svc, win)
      const listener = getCrashListener(win)

      listener(null, { reason: 'crashed' })

      expect(win.webContents.reload).toHaveBeenCalledTimes(1)
      expect(applicationMock.forceExit).not.toHaveBeenCalled()
    })

    it('forceExits on second crash within 60 seconds', () => {
      attachCrashMonitor(svc, win)
      const listener = getCrashListener(win)
      const realNow = Date.now
      try {
        Date.now = vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(1500)
        listener(null, { reason: 'crashed' })
        listener(null, { reason: 'crashed' })
      } finally {
        Date.now = realNow
      }

      expect(applicationMock.forceExit).toHaveBeenCalledWith(1)
    })

    // Regression guard for the "A JavaScript error occurred in the main process" dialog:
    // render-process-gone can arrive after the window is already destroyed.
    it('neither reloads nor forceExits when the window is already destroyed', () => {
      attachCrashMonitor(svc, win)
      const listener = getCrashListener(win)
      // Only the window is gone: the webContents arm is covered on its own below,
      // so each half of the guard is exercised by itself.
      win.isDestroyed.mockReturnValue(true)
      win.webContents.reload.mockImplementation(() => {
        throw new TypeError('Object has been destroyed')
      })

      expect(() => listener(null, { reason: 'crashed' })).not.toThrow()

      expect(win.webContents.reload).not.toHaveBeenCalled()
      expect(applicationMock.forceExit).not.toHaveBeenCalled()
      // The crash is still reported — only the recovery attempt is skipped.
      expect(loggerMock.error).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          operation: 'window.renderer.exit',
          failure: { source: 'application', kind: 'reliability', reason: 'crashed', outcome: 'failed' }
        })
      )
    })

    it('neither reloads nor forceExits when only the webContents is destroyed', () => {
      attachCrashMonitor(svc, win)
      const listener = getCrashListener(win)
      // Window object still alive (teardown in flight) but its renderer side is gone.
      win.webContents.isDestroyed.mockReturnValue(true)
      win.webContents.reload.mockImplementation(() => {
        throw new TypeError('Object has been destroyed')
      })

      expect(() => listener(null, { reason: 'crashed' })).not.toThrow()

      expect(win.webContents.reload).not.toHaveBeenCalled()
      expect(applicationMock.forceExit).not.toHaveBeenCalled()
    })
  })

  // Maximize restore stays consumer-side (WindowManager restores position/size
  // declaratively; the service re-applies the maximized flag on its own show
  // schedule because tray-on-launch must defer it to the first show).
  describe('setupMaximize restore', () => {
    const setupMaximize = (isMaximized: boolean) => (svc as any).setupMaximize(win, isMaximized)

    it('restores maximized bounds only when the hidden window is presented', () => {
      setupMaximize(true)
      expect(win.maximize).not.toHaveBeenCalled()
      win.emit('show')
      expect(win.maximize).toHaveBeenCalledOnce()
    })

    it('does nothing when the saved state was not maximized', () => {
      prefValues['app.tray.on_launch'] = false
      setupMaximize(false)
      win.emit('show')
      expect(win.maximize).not.toHaveBeenCalled()
    })
  })

  // The wiring itself: setupMainWindow must read the saved maximized flag back
  // from WindowManager (bounds are restored declaratively by WM; the service only
  // re-applies maximize). Tested via setupMainWindow (not setupMaximize directly)
  // so a regression that read the wrong type or dropped the call would be caught.
  describe('setupMainWindow → maximize wiring', () => {
    beforeEach(() => {
      // Stub the other (heavy) setup steps so this isolates the read-back path.
      for (const m of [
        'setupWebviewSecurityProfiles',
        'setupSpellCheck',
        'setupWindowEvents',
        'setupWebContentsHandlers',
        'setupWindowLifecycleEvents',
        'setupMainWindowMonitor'
      ]) {
        vi.spyOn(svc as any, m).mockImplementation(() => {})
      }
      prefValues['app.tray.on_launch'] = false
    })

    it('reads the saved maximized flag from WindowManager and re-applies maximize', () => {
      windowManagerMock.peekWindowBounds.mockReturnValue({
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        isMaximized: true,
        displayBounds: { x: 0, y: 0, width: 1920, height: 1080 }
      })

      ;(svc as any).setupMainWindow(win)

      expect(windowManagerMock.peekWindowBounds).toHaveBeenCalledWith(WindowType.Main)
      expect(win.maximize).not.toHaveBeenCalled()
      win.emit('show')
      expect(win.maximize).toHaveBeenCalledOnce()
    })

    it('does not maximize when WindowManager has no saved bounds', () => {
      windowManagerMock.peekWindowBounds.mockReturnValue(undefined)

      ;(svc as any).setupMainWindow(win)

      expect(windowManagerMock.peekWindowBounds).toHaveBeenCalledWith(WindowType.Main)
      expect(win.maximize).not.toHaveBeenCalled()
    })
  })

  // Context-menu attach is app-level: one 'web-contents-created' listener owned by
  // onInit covers the main window's webContents and every webview. Guards the
  // regression where per-window registration stacked one app listener per singleton
  // main-window rebuild, popping duplicate menus.
  describe('context menu registration', () => {
    beforeEach(() => {
      // Stub the heavy per-window setup steps; this block only cares about wiring.
      for (const m of [
        'setupSpellCheck',
        'setupWindowEvents',
        'setupWebContentsHandlers',
        'setupWindowLifecycleEvents',
        'setupMainWindowMonitor'
      ]) {
        vi.spyOn(svc as any, m).mockImplementation(() => {})
      }
      prefValues['app.tray.on_launch'] = false
      windowManagerMock.peekWindowBounds.mockReturnValue(undefined)
    })

    const webContentsCreatedRegistrations = () =>
      (app.on as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((call) => call[0] === 'web-contents-created')

    it('registers one app-level web-contents-created listener across main-window rebuilds', async () => {
      await (svc as any).onInit()

      expect(webContentsCreatedRegistrations()).toHaveLength(1)

      const createdCallback = (windowManagerMock.onWindowCreatedByType.mock.calls as any[])[0]?.[1]
      expect(createdCallback).toBeDefined()

      // Singleton rebuild: destroy + recreate fires onWindowCreatedByType again.
      createdCallback({ window: createMockWindow() })
      createdCallback({ window: createMockWindow() })

      expect(webContentsCreatedRegistrations()).toHaveLength(1)
      // No direct per-window attach — the app-level handler owns it.
      expect(contextMenu.contextMenu).not.toHaveBeenCalled()
    })

    it('attaches the context menu to each webContents via the app-level handler', async () => {
      await (svc as any).onInit()

      const handler = webContentsCreatedRegistrations()[0]?.[1]
      expect(handler).toBeDefined()

      const first = { id: 1 }
      const second = { id: 2 }
      handler(null, first)
      handler(null, second)

      expect(contextMenu.contextMenu).toHaveBeenNthCalledWith(1, first)
      expect(contextMenu.contextMenu).toHaveBeenNthCalledWith(2, second)
    })
  })

  it('leaves MiniApp site webviews to the WebviewService preload gate', () => {
    ;(svc as any).setupWebviewSecurityProfiles(win)
    const listener = win.webContents.on.mock.calls.find(([event]) => event === 'will-attach-webview')?.[1]
    if (!listener) throw new Error('will-attach-webview listener was not registered')
    const webPreferences = {}
    const preventDefault = vi.fn()

    listener({ preventDefault }, webPreferences, {
      partition: getWebviewPartition(WebviewSecurityProfile.MiniApp),
      src: 'https://example.com'
    })

    // `persist:webview` lockdown and preload live in WebviewService.attachWebviewPreload.
    expect(preventDefault).not.toHaveBeenCalled()
    expect(webPreferences).toEqual({})
  })

  it.each([
    'https://console.inferera.com/token?state=test',
    'https://dash.302.ai/sso/login',
    'https://maas.aiionly.com/login'
  ])('preserves the opener without exposing Node or preload APIs for %s', (url) => {
    ;(svc as any).setupWebContentsHandlers(win)
    const handler = win.webContents.setWindowOpenHandler.mock.calls[0]?.[0]
    if (!handler) throw new Error('window open handler was not registered')

    expect(handler({ url })).toEqual({
      action: 'allow',
      overrideBrowserWindowOptions: {
        webPreferences: {
          partition: getWebviewPartition(WebviewSecurityProfile.MiniApp),
          sandbox: false,
          nodeIntegration: false,
          contextIsolation: true,
          preload: undefined,
          webviewTag: false
        }
      }
    })
  })

  it.each([
    'https://account.siliconflow.cn/oauth?client_id=retired',
    'https://account.siliconflow.cn/oauth/callback',
    'https://account.siliconflow.cn/oauth-evil',
    'https://account.siliconflow.cn.evil.example/oauth',
    'http://account.siliconflow.cn/oauth'
  ])('does not grant popup privileges to %s', (url) => {
    ;(svc as any).setupWebContentsHandlers(win)
    const handler = win.webContents.setWindowOpenHandler.mock.calls[0]?.[0]
    expect(handler({ url })).toEqual({ action: 'deny' })
  })

  it('keeps billing popups sandboxed', () => {
    ;(svc as any).setupWebContentsHandlers(win)
    const handler = win.webContents.setWindowOpenHandler.mock.calls[0]?.[0]
    expect(handler({ url: 'https://dash.302.ai/charge' }).overrideBrowserWindowOptions.webPreferences.sandbox).toBe(
      true
    )
  })

  // The origin/app-root decision itself is covered by validateSender's tests; these
  // only pin that the guard is wired to it and blocks everything else.
  describe('will-navigate guard', () => {
    // `applicationMock.getPath` resolves 'app.root' to this, matching packaged builds
    // where the renderer is loaded from disk with loadFile().
    const APP_ROOT = '/mock/app.root'

    const navigateTo = (url: string) => {
      const call = win.webContents.on.mock.calls.find(([event]) => event === 'will-navigate')
      if (!call) throw new Error('will-navigate listener not registered')
      const event = { preventDefault: vi.fn() }
      ;(call[1] as (event: unknown, url: string) => void)(event, url)
      return event
    }

    beforeEach(() => {
      ;(svc as any).setupWebContentsHandlers(win)
    })

    it('allows navigation within the dev-server origin', () => {
      vi.stubEnv('ELECTRON_RENDERER_URL', 'http://127.0.0.1:4173')

      expect(navigateTo('http://127.0.0.1:4173/windows/main/index.html').preventDefault).not.toHaveBeenCalled()
    })

    it('allows navigation to a packaged renderer page when no dev server is configured', () => {
      vi.stubEnv('ELECTRON_RENDERER_URL', undefined)

      expect(
        navigateTo(pathToFileURL(`${APP_ROOT}/out/renderer/windows/main/index.html`).href).preventDefault
      ).not.toHaveBeenCalled()
    })

    it('blocks a remote URL that merely carries the dev-server address as text', () => {
      vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5173')

      // Regression guard: the previous substring check let this navigate in-window.
      expect(navigateTo('https://example.com/?next=http://localhost:5173').preventDefault).toHaveBeenCalledOnce()
    })

    it('blocks a dev-server port mismatch and local files outside the app root', () => {
      vi.stubEnv('ELECTRON_RENDERER_URL', 'http://127.0.0.1:4173')

      expect(navigateTo('http://127.0.0.1:5173/windows/main/index.html').preventDefault).toHaveBeenCalledOnce()
      expect(navigateTo('file:///Users/victim/Downloads/evil.html').preventDefault).toHaveBeenCalledOnce()
    })
  })

  describe('quoteToMainWindow routing', () => {
    const ipcApi = createMockApplication().get('IpcApiService') as { send: ReturnType<typeof vi.fn> }

    // The main-window leg defers its send via setTimeout(100); fake timers make
    // that callback reachable at assertion time instead of leaking past the test.
    beforeEach(() => {
      vi.useFakeTimers()
      ipcApi.send.mockClear()
      ;(svc as any).mainWindow = win
      windowManagerMock.getWindowId.mockReturnValue('main-window-1')
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it.each([WindowType.SubWindow, WindowType.SelectionAgent])(
      'routes quotes from a %s window into its own composer',
      (type) => {
        windowManagerMock.getWindowType.mockReturnValue(type)
        windowManagerMock.getWindow.mockReturnValue(createMockWindow())

        svc.quoteToMainWindow('Selected text', 'sub-window-1')
        vi.advanceTimersByTime(100)

        expect(ipcApi.send).toHaveBeenCalledExactlyOnceWith('sub-window-1', 'window.quote_received', 'Selected text')
        // Must NOT force the main window to the front when quoting from a sub window.
        expect(win.show).not.toHaveBeenCalled()
        expect(win.focus).not.toHaveBeenCalled()
      }
    )

    it('routes quotes from the main window back to the main window', () => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.Main)

      svc.quoteToMainWindow('Selected text', 'main-window-1')

      // showMainWindow focuses the main window so the quote lands in its composer.
      expect(win.show).toHaveBeenCalled()
      expect(win.focus).toHaveBeenCalled()
      vi.advanceTimersByTime(100)
      expect(ipcApi.send).toHaveBeenCalledExactlyOnceWith('main-window-1', 'window.quote_received', 'Selected text')
    })

    it('routes quotes from a non-SubWindow helper window (selection toolbar) to the main window', () => {
      windowManagerMock.getWindowType.mockReturnValue(WindowType.SelectionToolbar)

      svc.quoteToMainWindow('Selected text', 'toolbar-window-1')

      expect(win.show).toHaveBeenCalled()
      expect(win.focus).toHaveBeenCalled()
      vi.advanceTimersByTime(100)
      expect(ipcApi.send).toHaveBeenCalledExactlyOnceWith('main-window-1', 'window.quote_received', 'Selected text')
    })

    it('falls back to the main window when the caller is not a managed window', () => {
      svc.quoteToMainWindow('Selected text', null)

      expect(win.show).toHaveBeenCalled()
      expect(win.focus).toHaveBeenCalled()
      vi.advanceTimersByTime(100)
      expect(ipcApi.send).toHaveBeenCalledExactlyOnceWith('main-window-1', 'window.quote_received', 'Selected text')
    })

    it('falls back to the main window when the SubWindow has been destroyed', () => {
      const subWindow = createMockWindow()
      subWindow.isDestroyed.mockReturnValue(true)
      windowManagerMock.getWindowType.mockReturnValue(WindowType.SubWindow)
      windowManagerMock.getWindow.mockReturnValue(subWindow)

      svc.quoteToMainWindow('Selected text', 'sub-window-1')

      expect(win.show).toHaveBeenCalled()
      expect(win.focus).toHaveBeenCalled()
      vi.advanceTimersByTime(100)
      expect(ipcApi.send).toHaveBeenCalledExactlyOnceWith('main-window-1', 'window.quote_received', 'Selected text')
    })

    it('falls back to reopening via WindowManager when there is no main window', () => {
      ;(svc as any).mainWindow = null

      svc.quoteToMainWindow('Selected text', null)
      vi.advanceTimersByTime(100)

      // The rebuild goes through WindowManager's open path and, with no live
      // main window at send time, nothing is delivered anywhere.
      expect(windowManagerMock.open).toHaveBeenCalled()
      expect(ipcApi.send).not.toHaveBeenCalled()
    })
  })
})

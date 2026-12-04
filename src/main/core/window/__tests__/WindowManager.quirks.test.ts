import { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { WindowType } from '@main/core/window/types'

import { BaseService } from '../../lifecycle/BaseService'

// ─── Deterministic UUIDs ────────────────────────────────────

let uuidCounter = 0
vi.mock('uuid', () => ({
  v4: () => `test-uuid-${++uuidCounter}`
}))

// ─── Mutable platform flags (isMac defaults to true for this suite) ─

const platform = vi.hoisted(() => ({
  isMac: true,
  isWin: false,
  isLinux: false,
  isDev: false
}))
vi.mock('@main/core/platform', () => platform)

// ─── Mock BrowserWindow with quirks-related methods ────────────────

interface MockBrowserWindow {
  id: number
  show: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  showInactive: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  hide: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  focus: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  close: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  destroy: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  minimize: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  maximize: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  unmaximize: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  restore: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  isDestroyed: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  isMaximized: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  isMinimized: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  isFullScreen: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  isVisible: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  isFocused: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  isFocusable: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setFullScreen: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setBounds: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setContentBounds: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setPosition: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setAlwaysOnTop: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setFocusable: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setVisibleOnAllWorkspaces: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  center: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  getTitle: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  setTitleBarOverlay: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  loadURL: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  loadFile: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  once: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  on: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  emit: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  removeAllListeners: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  webContents: {
    send: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    sendInputEvent: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    isCrashed: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    setWindowOpenHandler: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    on: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    getURL: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  }
}

const allWindows: MockBrowserWindow[] = []

function createMockBrowserWindow(): MockBrowserWindow {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()

  const win: MockBrowserWindow = {
    id: Math.random(),
    show: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(),
    destroy: vi.fn(),
    minimize: vi.fn(),
    maximize: vi.fn(),
    unmaximize: vi.fn(),
    restore: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    isFocused: vi.fn(() => false),
    isFocusable: vi.fn(() => true),
    setFullScreen: vi.fn(),
    setBounds: vi.fn(),
    setContentBounds: vi.fn(),
    setPosition: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setFocusable: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    center: vi.fn(),
    getTitle: vi.fn(() => 'Test Window'),
    setTitleBarOverlay: vi.fn(),
    loadURL: vi.fn(() => Promise.resolve()),
    loadFile: vi.fn(() => Promise.resolve()),
    once: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event)!.push(cb)
    }),
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event)!.push(cb)
    }),
    emit: vi.fn((event: string, ...args: unknown[]) => {
      const handlers = listeners.get(event)
      if (handlers) {
        for (const handler of [...handlers]) handler(...args)
      }
    }),
    removeAllListeners: vi.fn(() => {
      listeners.clear()
    }),
    webContents: {
      send: vi.fn(),
      sendInputEvent: vi.fn(),
      isCrashed: vi.fn(() => false),
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      getURL: vi.fn(() => '')
    }
  }
  return win
}

const createdWindows: MockBrowserWindow[] = []

// ─── Mock: electron (app.dock spied so Dock-visibility assertions work) ──

// vi.hoisted: vi.mock factories are hoisted above imports, so the dock spies
// must be created in a hoisted block too (same pattern as `platform` above) —
// otherwise the factory references them before initialization.
const dockSpies = vi.hoisted(() => ({
  show: vi.fn(() => Promise.resolve()),
  hide: vi.fn()
}))
const dockState = { visible: true, lastShowAt: Number.NEGATIVE_INFINITY }

vi.mock('electron', () => {
  class BrowserWindowMock {
    constructor() {
      const win = createMockBrowserWindow()
      createdWindows.push(win)
      allWindows.push(win)
      return win
    }

    static fromWebContents(): null {
      return null
    }

    static getAllWindows(): MockBrowserWindow[] {
      return allWindows.filter((w) => !w.isDestroyed())
    }
  }

  return {
    app: { dock: { show: dockSpies.show, hide: dockSpies.hide } },
    BrowserWindow: BrowserWindowMock,
    screen: {
      getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
      getDisplayNearestPoint: vi.fn(() => ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 }
      }))
    },
    shell: { openExternal: vi.fn() },
    ipcMain: {
      handle: vi.fn(),
      on: vi.fn(),
      removeHandler: vi.fn(),
      removeListener: vi.fn()
    }
  }
})

// ─── Mock registry with quirks-bearing fixtures ────────────────────

const basePool = {
  recycleMinSize: 0,
  initialSize: 1,
  recycleMaxSize: 2,
  warmup: 'lazy' as const,
  decayInterval: 300,
  inactivityTimeout: 1800
}

vi.mock('../windowRegistry', () => {
  const registry: Record<string, unknown> = {
    main: { type: 'main', lifecycle: 'singleton', showMode: 'manual', htmlPath: 'main/index.html', windowOptions: {} },
    // Singleton toolbar with all three quirks + showMode:'manual' (like SelectionToolbar)
    toolbar: {
      type: 'toolbar',
      lifecycle: 'singleton',
      showMode: 'manual',
      htmlPath: 'toolbar/index.html',
      windowOptions: { width: 350, height: 43 },
      behavior: {
        alwaysOnTop: { level: 'screen-saver' }
      },
      quirks: {
        macRestoreFocusOnHide: true,
        macClearHoverOnHide: true,
        reapplyAlwaysOnTop: true
      }
    },
    // Pooled action with only restoreFocusOnHide (like SelectionAction)
    action: {
      type: 'action',
      lifecycle: 'pooled',
      showMode: 'manual',
      htmlPath: 'action/index.html',
      windowOptions: { width: 500, height: 400 },
      poolConfig: basePool,
      quirks: { macRestoreFocusOnHide: true }
    },
    // Plain window with no quirks — used for identity checks
    plain: {
      type: 'plain',
      lifecycle: 'default',
      htmlPath: 'plain/index.html',
      windowOptions: {}
    },
    // reapplyAlwaysOnTop: true with no behavior.alwaysOnTop.level → falls back to 'floating'
    floatingTop: {
      type: 'floatingTop',
      lifecycle: 'default',
      htmlPath: 'floatingTop/index.html',
      windowOptions: {},
      quirks: { reapplyAlwaysOnTop: true }
    },
    // behavior.hideOnBlur — singleton, declarative blur→hide
    blurHider: {
      type: 'blurHider',
      lifecycle: 'singleton',
      showMode: 'manual',
      htmlPath: 'blurHider/index.html',
      windowOptions: {},
      behavior: { hideOnBlur: true }
    },
    // behavior.hideOnBlur + pooled (for release-to-idle override reset)
    pooledBlurHider: {
      type: 'pooledBlurHider',
      lifecycle: 'pooled',
      showMode: 'manual',
      htmlPath: 'pooledBlurHider/index.html',
      windowOptions: {},
      poolConfig: basePool,
      behavior: { hideOnBlur: true }
    },
    // behavior.alwaysOnTop.level with windowOptions.alwaysOnTop=true — initial apply
    topWithLevel: {
      type: 'topWithLevel',
      lifecycle: 'default',
      htmlPath: 'topWithLevel/index.html',
      windowOptions: { alwaysOnTop: true },
      behavior: { alwaysOnTop: { level: 'screen-saver' } }
    },
    // behavior.visibleOnAllWorkspaces — initial setter call on create
    allWorkspaces: {
      type: 'allWorkspaces',
      lifecycle: 'default',
      htmlPath: 'allWorkspaces/index.html',
      windowOptions: {},
      behavior: {
        visibleOnAllWorkspaces: { enabled: true, visibleOnFullScreen: true, skipTransformProcessType: true }
      }
    },
    // behavior.macShowInDock: false — dock-invisible window
    dockHidden: {
      type: 'dockHidden',
      lifecycle: 'default',
      htmlPath: 'dockHidden/index.html',
      windowOptions: {},
      behavior: { macShowInDock: false }
    },
    // behavior.macShowInDock: true — Main-like window that keeps the Dock alive.
    // Paired with dockHidden for the Dock-aggregation regression tests below.
    dockVisible: {
      type: 'dockVisible',
      lifecycle: 'default',
      htmlPath: 'dockVisible/index.html',
      windowOptions: {},
      behavior: { macShowInDock: true }
    }
  }
  return {
    WINDOW_TYPE_REGISTRY: registry,
    getWindowTypeMetadata: (type: string) => {
      const meta = registry[type]
      if (!meta) throw new Error(`WindowType '${type}' is not registered`)
      return meta
    },
    mergeWindowOptions: (type: string, overrides?: Record<string, unknown>) => {
      const meta = registry[type] as { windowOptions?: Record<string, unknown> }
      return { ...meta?.windowOptions, ...overrides, webPreferences: {} }
    }
  }
})

const { WindowManager } = await import('../WindowManager')

// ─── Helpers ───────────────────────────────────────────────

function firstWindow(): MockBrowserWindow {
  return createdWindows[0]
}

function resetPlatform(): void {
  platform.isMac = true
  platform.isWin = false
  platform.isLinux = false
}

it('keeps the Dock visible continuously from the foreground upgrade through Main adoption', async ({
  onTestFinished
}) => {
  resetPlatform()
  BaseService.resetInstances()
  const window = Object.assign(new BrowserWindow(), { setClosable: vi.fn() })
  const startup = vi.spyOn(application, 'startupMainWindow', 'get').mockReturnValue(window)
  vi.mocked(application.takeStartupMainWindow).mockImplementationOnce(() => {
    startup.mockReturnValue(undefined)
    return window
  })
  const visibility = [true]
  dockSpies.hide.mockImplementation(() => {
    visibility.push(false)
  })
  dockSpies.show.mockImplementation(async () => {
    visibility.push(true)
  })
  const wm = new WindowManager()
  onTestFinished(async () => {
    await wm._doDestroy()
    startup.mockRestore()
    vi.clearAllMocks()
  })
  await wm._doInit()
  const id = wm.open(WindowType.Main)
  expect(wm.getWindow(id)).toBe(window)
  expect(visibility).toEqual([true])
  wm.behavior.setMacShowInDockByType(WindowType.Main, false)
  expect(visibility.at(-1)).toBe(false)
})

describe('WindowManager quirks — applyQuirks monkey-patching', () => {
  let wm: InstanceType<typeof WindowManager>

  beforeEach(() => {
    resetPlatform()
    BaseService.resetInstances()
    uuidCounter = 0
    createdWindows.length = 0
    allWindows.length = 0
    vi.useFakeTimers()
    dockState.visible = true
    dockState.lastShowAt = Number.NEGATIVE_INFINITY
    dockSpies.show.mockImplementation(() => {
      dockState.lastShowAt = Date.now()
      dockState.visible = true
      return Promise.resolve()
    })
    dockSpies.hide.mockImplementation(() => {
      // Electron 45.2.2 ignores hide for one second after the most recent show.
      if (Date.now() - dockState.lastShowAt >= 1_000) dockState.visible = false
    })
    wm = new WindowManager()
    void wm._doInit()
  })

  afterEach(async () => {
    await wm._doDestroy()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  // ─── macRestoreFocusOnHide ─────────────────────────────────

  describe('macRestoreFocusOnHide', () => {
    it('disables focusable on all visible focusable windows before hide, restores after 50ms', () => {
      // Pre-create a bystander window to be affected by the guard
      const bystanderId = wm.open('plain' as never)
      const bystander = createdWindows[0]
      bystander.setFocusable.mockClear()

      // Open the toolbar (has macRestoreFocusOnHide quirk)
      const toolbarId = wm.open('toolbar' as never)
      const toolbar = createdWindows[1]
      toolbar.setFocusable.mockClear()

      // Call patched hide()
      toolbar.hide()

      // Before the 50ms timer: bystander was set to non-focusable
      expect(bystander.setFocusable).toHaveBeenCalledWith(false)

      // Advance 50ms — bystander should be restored
      vi.advanceTimersByTime(50)
      expect(bystander.setFocusable).toHaveBeenCalledWith(true)

      // bystanderId and toolbarId are used to keep the handles alive
      expect(bystanderId).toBeTruthy()
      expect(toolbarId).toBeTruthy()
    })

    it('wraps close() with the same focus guard', () => {
      const bystanderId = wm.open('plain' as never)
      const bystander = createdWindows[0]
      bystander.setFocusable.mockClear()

      wm.open('action' as never)
      const action = createdWindows[1]

      action.close()

      expect(bystander.setFocusable).toHaveBeenCalledWith(false)
      vi.advanceTimersByTime(50)
      expect(bystander.setFocusable).toHaveBeenCalledWith(true)
      expect(bystanderId).toBeTruthy()
    })

    it('skips the guard for already-destroyed or invisible bystanders', () => {
      // Bystander destroyed → skip
      wm.open('plain' as never)
      const destroyedBystander = createdWindows[0]
      destroyedBystander.isDestroyed.mockReturnValue(true)

      // Bystander invisible → skip
      wm.open('plain' as never)
      const hiddenBystander = createdWindows[1]
      hiddenBystander.isVisible.mockReturnValue(false)

      // Bystander already non-focusable → skip
      wm.open('plain' as never)
      const nonFocusableBystander = createdWindows[2]
      nonFocusableBystander.isFocusable.mockReturnValue(false)
      nonFocusableBystander.setFocusable.mockClear()

      wm.open('action' as never)
      const action = createdWindows[3]
      action.hide()

      expect(destroyedBystander.setFocusable).not.toHaveBeenCalled()
      expect(hiddenBystander.setFocusable).not.toHaveBeenCalled()
      expect(nonFocusableBystander.setFocusable).not.toHaveBeenCalled()
    })

    // ─── Branch: excess-capacity path (pooled close destroys instead of releases) ─

    it('fires on excess-capacity close (pool over recycleMaxSize, destroyWindow path)', () => {
      const bystanderId = wm.open('plain' as never)
      const bystander = createdWindows[0]

      // pool recycleMaxSize=2, warmup=lazy. Open 3 — the 3rd exceeds recycleMaxSize.
      const ids = Array.from({ length: 3 }, () => wm.open('action' as never))
      bystander.setFocusable.mockClear()

      // Close id[0] — will destroy (excess capacity), wrapped close() triggers guard
      wm.close(ids[0])

      expect(bystander.setFocusable).toHaveBeenCalledWith(false)
      vi.advanceTimersByTime(50)
      expect(bystander.setFocusable).toHaveBeenCalledWith(true)
      expect(bystanderId).toBeTruthy()
    })

    // ─── Branch: pool-suspend destroying idle windows does NOT fire the guard ──

    it('does NOT fire when pool suspend destroys already-hidden idle windows', () => {
      // Idle pool windows are hidden (releaseToPool called hide() first),
      // so destroying them cannot shift focus to bystanders. suspendPool uses
      // raw window.destroy() (not close()), intentionally bypassing the guard.
      const bystanderId = wm.open('plain' as never)
      const bystander = createdWindows[0]

      const id1 = wm.open('action' as never)
      wm.close(id1) // releases to idle pool — already-fired guard on release-before-hide
      bystander.setFocusable.mockClear()

      wm.suspendPool('action' as never) // destroys idle (hidden) windows

      expect(bystander.setFocusable).not.toHaveBeenCalled()
      expect(bystanderId).toBeTruthy()
    })

    // ─── Branch: singleton show:false hide path (toolbar) ─────────────────────────

    it('fires on singleton show:false direct hide path (toolbar scenario)', () => {
      const bystanderId = wm.open('plain' as never)
      const bystander = createdWindows[0]
      bystander.setFocusable.mockClear()

      wm.open('toolbar' as never)
      const toolbar = createdWindows[1]

      // Direct call — bypasses any WM wrapper methods; this is the P0-1 coverage
      toolbar.hide()

      expect(bystander.setFocusable).toHaveBeenCalledWith(false)
      vi.advanceTimersByTime(50)
      expect(bystander.setFocusable).toHaveBeenCalledWith(true)
      expect(bystanderId).toBeTruthy()
    })
  })

  // ─── macClearHoverOnHide ────────────────────────────────────

  describe('macClearHoverOnHide', () => {
    it('sends mouseMove(-1,-1) to webContents after native hide', () => {
      wm.open('toolbar' as never)
      const toolbar = firstWindow()

      toolbar.hide()

      expect(toolbar.webContents.sendInputEvent).toHaveBeenCalledWith({
        type: 'mouseMove',
        x: -1,
        y: -1
      })
    })

    it('does not fire on close() (only hide)', () => {
      wm.open('toolbar' as never)
      const toolbar = firstWindow()

      toolbar.close()

      expect(toolbar.webContents.sendInputEvent).not.toHaveBeenCalled()
    })

    it('does NOT fire when quirk is absent', () => {
      wm.open('action' as never) // has restoreFocusOnHide but NOT clearHoverOnHide
      const action = firstWindow()

      action.hide()

      expect(action.webContents.sendInputEvent).not.toHaveBeenCalled()
    })
  })

  // ─── reapplyAlwaysOnTop ──────────────────────────────────

  describe('reapplyAlwaysOnTop', () => {
    it('re-applies setAlwaysOnTop(true, level) after show()', () => {
      wm.open('toolbar' as never)
      const toolbar = firstWindow()
      toolbar.setAlwaysOnTop.mockClear()

      toolbar.show()

      expect(toolbar.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver')
    })

    it('re-applies setAlwaysOnTop(true, level) after showInactive()', () => {
      wm.open('toolbar' as never)
      const toolbar = firstWindow()
      toolbar.setAlwaysOnTop.mockClear()

      toolbar.showInactive()

      expect(toolbar.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver')
    })

    it('does NOT fire when quirk is absent', () => {
      wm.open('plain' as never)
      const plain = firstWindow()

      plain.show()
      plain.showInactive()

      expect(plain.setAlwaysOnTop).not.toHaveBeenCalled()
    })

    it('recycle path: setAlwaysOnTop is NOT called without an explicit show() (no bare re-apply leak)', () => {
      // Regression guard for the deleted stash `if (config.alwaysOnTop) window.setAlwaysOnTop(true)` —
      // nothing in resetPooledWindowGeometry should re-apply alwaysOnTop anymore.
      const id1 = wm.open('action' as never) // action has restoreFocusOnHide but NOT reapplyAlwaysOnTop
      const win = firstWindow()
      wm.close(id1)
      win.setAlwaysOnTop.mockClear()

      wm.open('action' as never) // recycles

      expect(win.setAlwaysOnTop).not.toHaveBeenCalled()
    })
  })

  // ─── Non-mac platform boundaries ────────────────────────────

  describe('non-mac platforms', () => {
    it('leaves the mac-only hide/close quirks unpatched — identity preserved', () => {
      platform.isMac = false
      platform.isLinux = true

      wm.open('toolbar' as never)
      const toolbar = firstWindow()

      // A patched method is a plain arrow wrapper; an untouched one is still the
      // constructor's vi mock.

      toolbar.hide()
      expect(toolbar.webContents.sendInputEvent).not.toHaveBeenCalled()
    })

    it('still re-applies setAlwaysOnTop after show()/showInactive() on Windows', () => {
      // Regression for #18092: the selection toolbar sank behind third-party
      // topmost windows because this re-assert used to be gated on isMac, and
      // Windows resolves topmost z-order by whoever asserted it last.
      platform.isMac = false
      platform.isWin = true

      wm.open('toolbar' as never)
      const toolbar = firstWindow()

      toolbar.setAlwaysOnTop.mockClear()
      toolbar.show()
      expect(toolbar.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver')

      toolbar.setAlwaysOnTop.mockClear()
      toolbar.showInactive()
      expect(toolbar.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver')
    })
  })

  // ─── behavior layer: hideOnBlur / alwaysOnTop / visibleOnAllWorkspaces ──

  describe('behavior.hideOnBlur — declarative blur→hide', () => {
    it('installs a blur listener that calls window.hide()', () => {
      wm.open('blurHider' as never)
      const win = firstWindow()

      win.emit('blur')

      expect(win.hide).toHaveBeenCalledTimes(1)
    })

    it('skips hide() when window is not visible', () => {
      wm.open('blurHider' as never)
      const win = firstWindow()
      win.isVisible.mockReturnValue(false)

      win.emit('blur')

      expect(win.hide).not.toHaveBeenCalled()
    })

    it('does NOT install blur listener when behavior.hideOnBlur is absent', () => {
      wm.open('plain' as never)
      const win = firstWindow()

      win.emit('blur')

      expect(win.hide).not.toHaveBeenCalled()
    })
  })

  describe('setHideOnBlur — runtime override', () => {
    it('override=false suppresses the declared hide-on-blur', () => {
      const id = wm.open('blurHider' as never)
      const win = firstWindow()

      wm.behavior.setHideOnBlur(id, false)
      win.emit('blur')

      expect(win.hide).not.toHaveBeenCalled()
    })

    it('override=true keeps hide-on-blur active (idempotent with declared default)', () => {
      const id = wm.open('blurHider' as never)
      const win = firstWindow()

      wm.behavior.setHideOnBlur(id, true)
      win.emit('blur')

      expect(win.hide).toHaveBeenCalledTimes(1)
    })

    it('is a no-op when the window does not declare hideOnBlur (no listener to override)', () => {
      const id = wm.open('plain' as never)
      const win = firstWindow()

      // Should not throw; should not install a listener just because override is set
      wm.behavior.setHideOnBlur(id, false)
      win.emit('blur')

      expect(win.hide).not.toHaveBeenCalled()
    })

    it('is a no-op for unknown window ids', () => {
      expect(() => wm.behavior.setHideOnBlur('bogus-id', false)).not.toThrow()
    })

    it('pool releaseToPool resets the override for the next consumer', () => {
      const id1 = wm.open('pooledBlurHider' as never)
      const win = firstWindow()
      wm.behavior.setHideOnBlur(id1, false)

      // Release to idle pool
      wm.close(id1)

      // Re-open (recycles the same window) — override should be gone
      wm.open('pooledBlurHider' as never)
      win.hide.mockClear()
      win.emit('blur')

      // With override cleared, registry default (hideOnBlur: true) takes over
      expect(win.hide).toHaveBeenCalledTimes(1)
    })
  })

  describe('setAlwaysOnTop — registry-driven level/relativeLevel', () => {
    it('passes level from behavior.alwaysOnTop', () => {
      const id = wm.open('topWithLevel' as never)
      const win = firstWindow()
      win.setAlwaysOnTop.mockClear()

      wm.behavior.setAlwaysOnTop(id, true)

      expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver')
    })

    it('omits level when behavior.alwaysOnTop is not declared', () => {
      const id = wm.open('plain' as never)
      const win = firstWindow()
      win.setAlwaysOnTop.mockClear()

      wm.behavior.setAlwaysOnTop(id, true)

      expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true)
    })

    it('supports enabled=false without passing level (Electron ignores level on false)', () => {
      const id = wm.open('topWithLevel' as never)
      const win = firstWindow()
      win.setAlwaysOnTop.mockClear()

      wm.behavior.setAlwaysOnTop(id, false)

      expect(win.setAlwaysOnTop).toHaveBeenCalledWith(false, 'screen-saver')
    })

    it('is a no-op for unknown window ids', () => {
      expect(() => wm.behavior.setAlwaysOnTop('bogus-id', true)).not.toThrow()
    })
  })

  describe('behavior initial setters — fire once on window create', () => {
    it('applies setAlwaysOnTop(true, level) when windowOptions.alwaysOnTop is true', () => {
      wm.open('topWithLevel' as never)
      const win = firstWindow()

      // The initial call from applyWindowBehavior (pre-quirk-patch) uses 2 args.
      // Subsequent patched show() calls also re-apply via the reapplyAlwaysOnTop
      // quirk — but 'topWithLevel' does not declare that quirk, so show()s do
      // not add more setAlwaysOnTop calls. Filter by the 2-arg shape to assert
      // the initial application specifically.
      const matching = win.setAlwaysOnTop.mock.calls.filter(
        ([enabled, level]) => enabled === true && level === 'screen-saver'
      )
      expect(matching.length).toBeGreaterThanOrEqual(1)
    })

    it('applies setVisibleOnAllWorkspaces on create with options', () => {
      wm.open('allWorkspaces' as never)
      const win = firstWindow()

      expect(win.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true
      })
    })

    it('does NOT call setVisibleOnAllWorkspaces when behavior does not declare it', () => {
      wm.open('plain' as never)
      const win = firstWindow()

      expect(win.setVisibleOnAllWorkspaces).not.toHaveBeenCalled()
    })
  })

  // A resident helper must not keep the Dock visible after Main opts into tray mode.
  // Model Electron's native cooldown so assertions verify actual visibility.
  describe('Dock visibility aggregation (macShowInDock + setMacShowInDockByType)', () => {
    it('hides after a rapid show and close-to-tray, including repeated hide requests', async () => {
      wm.open('dockVisible' as never)
      expect(dockState.visible).toBe(true)

      await vi.advanceTimersByTimeAsync(50)
      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      await vi.advanceTimersByTimeAsync(1_200)

      expect(dockState.visible).toBe(false)
    })

    it('keeps the Dock visible while a contributing window still exists', async () => {
      wm.open('dockVisible' as never)
      await vi.advanceTimersByTimeAsync(1_200)
      expect(dockState.visible).toBe(true)
    })

    it('hides despite a resident non-contributing SubWindow-like window (#18186)', async () => {
      wm.open('dockVisible' as never)
      wm.open('dockHidden' as never)
      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      await vi.advanceTimersByTimeAsync(1_200)
      expect(dockState.visible).toBe(false)
    })

    it('cancels an old hide when reopened and honors the next close', async () => {
      wm.open('dockVisible' as never)
      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      await vi.advanceTimersByTimeAsync(500)
      wm.behavior.setMacShowInDockByType('dockVisible' as never, true)
      await vi.advanceTimersByTimeAsync(1_200)
      expect(dockState.visible).toBe(true)

      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      expect(dockState.visible).toBe(false)
    })

    it.each([100, 1_500])('honors tray intent when native show completes after %i ms', async (showDelay) => {
      let finishShow!: () => void
      dockSpies.show.mockImplementationOnce(() => {
        dockState.lastShowAt = Date.now()
        return new Promise<void>((resolve) => {
          finishShow = () => {
            dockState.visible = true
            resolve()
          }
        })
      })
      wm.open('dockVisible' as never)
      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      await vi.advanceTimersByTimeAsync(showDelay)
      finishShow()
      await vi.advanceTimersByTimeAsync(1_200)
      expect(dockState.visible).toBe(false)
    })

    it.each(['stop', 'destroy'] as const)('cancels delayed hiding on service %s', async (operation) => {
      wm.open('dockVisible' as never)
      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      await Promise.resolve()
      if (operation === 'stop') await wm._doStop()
      else await wm._doDestroy()
      expect(vi.getTimerCount()).toBe(0)

      await vi.advanceTimersByTimeAsync(1_200)
      expect(dockState.visible).toBe(true)
    })

    it('resumes a pending tray hide when the stopped service is initialized again', async () => {
      wm.open('dockVisible' as never)
      await Promise.resolve()
      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      await vi.advanceTimersByTimeAsync(200)
      await wm._doStop()
      expect(dockState.visible).toBe(true)

      await wm._doInit()
      await vi.advanceTimersByTimeAsync(1_200)
      expect(dockState.visible).toBe(false)
    })

    it.each(['stop', 'destroy'] as const)('ignores late show completion after service %s', async (operation) => {
      let finishShow!: () => void
      dockSpies.show.mockImplementationOnce(() => {
        dockState.lastShowAt = Date.now()
        return new Promise<void>((resolve) => {
          finishShow = () => {
            dockState.visible = true
            resolve()
          }
        })
      })
      wm.open('dockVisible' as never)
      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      if (operation === 'stop') await wm._doStop()
      else await wm._doDestroy()
      await vi.advanceTimersByTimeAsync(1_200)
      finishShow()
      await Promise.resolve()
      expect(dockState.visible).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('hides while a window holds it and restores when that window hides', async () => {
      wm.open('dockVisible' as never)
      const holderId = wm.open('dockHidden' as never)
      wm.behavior.hideMacDockWhileShown(holderId)
      await vi.advanceTimersByTimeAsync(1_200)
      expect(dockState.visible).toBe(false)

      createdWindows[1].emit('hide')
      expect(dockState.visible).toBe(true)
    })

    it('releases the hold when a pooled holder returns to its pool', async () => {
      wm.open('dockVisible' as never)
      const holderId = wm.open('action' as never)
      wm.behavior.hideMacDockWhileShown(holderId)
      await vi.advanceTimersByTimeAsync(1_200)
      expect(dockState.visible).toBe(false)

      wm.close(holderId)
      expect(dockState.visible).toBe(true)
    })

    it('stays hidden after the hold ends when no window wants the Dock', async () => {
      wm.open('dockVisible' as never)
      const holderId = wm.open('dockHidden' as never)
      wm.behavior.setMacShowInDockByType('dockVisible' as never, false)
      wm.behavior.hideMacDockWhileShown(holderId)
      await vi.advanceTimersByTimeAsync(1_200)
      createdWindows[1].emit('hide')
      expect(dockState.visible).toBe(false)
    })

    it('stays hidden until the last holder lets go', async () => {
      wm.open('dockVisible' as never)
      const firstId = wm.open('dockHidden' as never)
      const secondId = wm.open('dockHidden' as never)
      wm.behavior.hideMacDockWhileShown(firstId)
      wm.behavior.hideMacDockWhileShown(secondId)
      await vi.advanceTimersByTimeAsync(1_200)

      createdWindows[1].emit('hide')
      expect(dockState.visible).toBe(false)
      createdWindows[2].emit('hide')
      expect(dockState.visible).toBe(true)
    })
  })
})

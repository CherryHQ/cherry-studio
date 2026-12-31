import { EventEmitter } from 'node:events'
import type * as NodeFs from 'node:fs'

import type { Display } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { showSupportedMessageBox } from '@main/core/preboot/nativeErrorDialog'
import { WindowType } from '@main/core/window/types'
import type { deliverToReadyMain } from '@main/services/mainWindowNavigation'
import type { DetectedWindow } from '@shared/types/screenshot'
import { isAppErrorContext } from '@shared/utils/appError'

import { ScreenshotChatService } from '../../ScreenshotChatService'
import type { CaptureResult, RawWindowInfo } from '../types'

// ─── Mutable platform flags (macOS is this suite's default) ───────────────────

const platform = vi.hoisted(() => ({ isMac: true, isWin: false, isLinux: false, isDev: false }))
vi.mock('@main/core/platform', () => platform)

// ─── Capture engine, OCR readiness, i18n ──────────────────────────────────────

// Two mocks because the TCC gate lives outside this module: it answers for the whole
// process, and routing it through the barrel would pull this service into every launch.
const capture = vi.hoisted(() => ({
  captureAllMonitors: vi.fn(),
  listMonitors: vi.fn(),
  getScreenCapturePermissionStatus: vi.fn(),
  requestScreenCapturePermission: vi.fn(),
  openScreenCaptureSettings: vi.fn()
}))
vi.mock('../screenCapture', () => capture)
vi.mock('@main/utils/screenCapturePermission', () => capture)

const enumerator = vi.hoisted(() => ({ listWindowsOffThread: vi.fn() }))
vi.mock('../windowEnumerator', () => enumerator)

const localModel = vi.hoisted(() => ({ isDefaultModelReady: vi.fn(() => true) }))
vi.mock('@main/i18n', () => ({
  getAppLanguage: () => 'zh-CN',
  t: (key: string, _params?: unknown, language?: string) => (language ? `${language}:${key}` : key)
}))

const handoff = vi.hoisted(() => ({
  deliverToReadyMain: vi.fn<typeof deliverToReadyMain>(() => false),
  showSupportedMessageBox: vi.fn<typeof showSupportedMessageBox>(async () => 0)
}))
vi.mock('@main/services/mainWindowNavigation', () => ({
  deliverToReadyMain: handoff.deliverToReadyMain
}))
vi.mock('@main/core/preboot/nativeErrorDialog', () => ({
  showSupportedMessageBox: handoff.showSupportedMessageBox
}))

const nativeOcr = vi.hoisted(() => ({ recognize: vi.fn(), OcrAccuracy: { Accurate: 1 } }))
vi.mock('@napi-rs/system-ocr', () => nativeOcr)

// ─── OCR pipeline ─────────────────────────────────────────────────────────────

// Tags the crop with the region's x so a test can tell which request reached the
// inference service; the real one would need decodable PNG bytes.
vi.mock('@main/utils/image', () => ({
  cropPng: vi.fn(async (_bytes: Uint8Array, region: { x: number }) => new Uint8Array([region.x]))
}))

// ─── Electron ─────────────────────────────────────────────────────────────────

const electron = vi.hoisted(() => ({
  displays: [] as unknown[],
  cursorDisplay: undefined as unknown,
  primaryDisplay: undefined as unknown,
  app: {
    getName: vi.fn(() => 'Product'),
    getLocale: () => 'en-US',
    focus: vi.fn(),
    hide: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn()
  },
  browserWindows: [] as unknown[],
  clipboard: { write: vi.fn<(items: { data: Record<string, Blob> }[]) => Promise<void>>(async () => {}) },
  dialog: { showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
  // isEmpty() is what distinguishes a decoded image from the empty one
  // createFromBuffer hands back for undecodable input.
  nativeImage: {
    createFromBuffer: vi.fn(() => ({ isEmpty: (): boolean => false }))
  }
}))
vi.mock('electron', () => ({
  app: electron.app,
  BrowserWindow: {
    getAllWindows: () => electron.browserWindows,
    getFocusedWindow: () => electron.browserWindows[0] ?? null
  },
  clipboard: electron.clipboard,
  ClipboardItem: class {
    constructor(readonly data: Record<string, Blob>) {}
  },
  dialog: electron.dialog,
  nativeImage: electron.nativeImage,
  protocol: { handle: vi.fn(), unhandle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  screen: {
    getAllDisplays: () => electron.displays,
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getDisplayNearestPoint: () => electron.cursorDisplay ?? electron.displays[0],
    getPrimaryDisplay: () => electron.primaryDisplay ?? electron.displays[0]
  }
}))

/** A stand-in for an encoded PNG; only its identity matters to these assertions. */
const PNG_BYTES = new Uint8Array([137, 80, 78, 71])

const { writeFileSyncMock, rmSyncMock } = vi.hoisted(() => ({ writeFileSyncMock: vi.fn(), rmSyncMock: vi.fn() }))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>()
  return { ...actual, default: actual, writeFileSync: writeFileSyncMock, rmSync: rmSyncMock }
})

// ─── Lifecycle base ───────────────────────────────────────────────────────────

vi.mock('@main/core/lifecycle', () => {
  class MockBaseService {
    protected registerDisposable<T>(disposable: T): T {
      return disposable
    }
  }
  return {
    BaseService: MockBaseService,
    Injectable: () => (target: unknown) => target,
    ServicePhase: () => (target: unknown) => target,
    DependsOn: () => (target: unknown) => target,
    Phase: { WhenReady: 'whenReady' }
  }
})

// ─── Service container ────────────────────────────────────────────────────────

type FakeWindow = ReturnType<typeof createFakeWindow>

function createFakeWindow() {
  return {
    setOpacity: vi.fn(),
    setBounds: vi.fn(),
    setWindowButtonVisibility: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    show: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    restore: vi.fn(),
    isVisible: vi.fn(() => true),
    webContents: Object.assign(new EventEmitter(), { zoomFactor: 1 })
  }
}

const container = vi.hoisted(() => {
  const preferences = new Map<string, unknown>()
  const mediaEntries = new Map<string, Buffer>()
  const windows = new Map<string, unknown>()
  const createdListeners: Array<(managed: unknown) => void> = []
  let mediaSeq = 0

  const preferenceService = {
    get: (key: string) => preferences.get(key),
    subscribeChange: vi.fn<(key: string, callback: (value: boolean) => void) => () => void>(() => vi.fn())
  }

  const mediaProtocolService = {
    store: vi.fn((_kind: string, data: Buffer) => {
      const id = `media-${++mediaSeq}`
      mediaEntries.set(id, data)
      return id
    }),
    remove: vi.fn((_kind: string, id: string) => mediaEntries.delete(id)),
    has: vi.fn((_kind: string, id: string) => mediaEntries.has(id)),
    getUrl: vi.fn((kind: string, id: string) => `cherry-media://${kind}/${id}`)
  }

  const openCalls: Array<{ id: string; args: any }> = []
  const windowManager = {
    onWindowDestroyed: vi.fn(() => ({ dispose: vi.fn() })),
    onWindowReleasedToPool: vi.fn(() => ({ dispose: vi.fn() })),
    // Keyed on the display origin, so the same display hands back the same window
    // on a later session — the pooled-recycle behaviour this service must survive.
    open: vi.fn((type: string, args: any) => {
      const id = `overlay-${args.options.x}-${args.options.y}`
      let window = windows.get(id)
      if (!window) {
        window = createFakeWindow()
        windows.set(id, window)
        for (const listener of createdListeners) listener({ id, window, type })
      }
      openCalls.push({ id, args })
      return id
    }),
    getWindow: vi.fn((id: string) => windows.get(id)),
    getWindowId: vi.fn((window: unknown) => [...windows].find(([, candidate]) => candidate === window)?.[0]),
    behavior: { setAlwaysOnTopLevel: vi.fn() },
    close: vi.fn(() => true),
    setInitData: vi.fn(),
    suspendPool: vi.fn(() => 0),
    resumePool: vi.fn(),
    onWindowCreatedByType: vi.fn((_type: string, listener: (managed: unknown) => void) => {
      createdListeners.push(listener)
      return { dispose: vi.fn() }
    })
  }

  const ipcApiService = { send: vi.fn(), broadcast: vi.fn(), broadcastToType: vi.fn() }

  const ocrInferenceService = {
    recognize: vi.fn<(source: { imageBytes: Uint8Array }) => Promise<{ text: string; lines: unknown[] }>>()
  }

  return {
    preferences,
    mediaEntries,
    windows,
    createdListeners,
    openCalls,
    overrides: {
      ScreenshotOverlayService: {
        startCapture: (...args: Parameters<InstanceType<typeof ScreenshotOverlayService>['startCapture']>) =>
          service.startCapture(...args)
      },
      PreferenceService: preferenceService,
      MediaProtocolService: mediaProtocolService,
      WindowManager: windowManager,
      IpcApiService: ipcApiService,
      OcrInferenceService: ocrInferenceService,
      LocalModelService: localModel
    },
    preferenceService,
    mediaProtocolService,
    windowManager,
    ipcApiService,
    ocrInferenceService,
    reset() {
      preferences.clear()
      mediaEntries.clear()
      windows.clear()
      createdListeners.length = 0
      openCalls.length = 0
      mediaSeq = 0
    }
  }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory(container.overrides)
})

const { ScreenshotOverlayService } = await import('../ScreenshotOverlayService')
const { ScreenCapturePermissionError } = await import('../types')

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const makeDisplay = (id: number, x: number, y: number, width = 1920, height = 1080, scaleFactor = 1) =>
  ({ id, bounds: { x, y, width, height }, scaleFactor }) as unknown as Display

const makeCapture = (width = 1920, height = 1080): CaptureResult => ({
  buffer: Buffer.from([1, 2, 3]),
  width,
  height
})

const makeWindowInfo = (over: Partial<RawWindowInfo> = {}): RawWindowInfo => ({
  pid: 4242,
  title: 'Notes',
  x: 10,
  y: 20,
  width: 400,
  height: 300,
  isMinimized: false,
  ...over
})

let service: InstanceType<typeof ScreenshotOverlayService>

const fakeWindow = (id: string) => container.windows.get(id) as FakeWindow

const initDataOf = (id: string) => {
  const call = [...container.openCalls].reverse().find((c) => c.id === id)
  return call?.args.initData
}

/**
 * Hold the enumeration open, so a test can assert what the capture path does while
 * it is still running. Returns the release, which also flushes the resulting push.
 */
const holdEnumeration = (windows: RawWindowInfo[]) => {
  let release!: () => void
  enumerator.listWindowsOffThread.mockReturnValue(
    new Promise<RawWindowInfo[]>((resolve) => {
      release = () => resolve(windows)
    })
  )
  return async () => {
    release()
    await vi.advanceTimersByTimeAsync(0)
  }
}

/** Let the already-resolved enumeration reach the overlays. */
const settleSnapTargets = () => vi.advanceTimersByTimeAsync(0)

/** Every overlay that was told to drop its selection, in order. */
const resetOverlayTargets = (): string[] =>
  container.ipcApiService.send.mock.calls
    .filter((call) => call[1] === 'screenshot.reset_overlay')
    .map((call) => call[0])

/** Every snap-target push one overlay received, in order, as title lists. */
const snapTargetPushesTo = (id: string): string[][] =>
  container.ipcApiService.send.mock.calls
    .filter((call) => call[0] === id && call[1] === 'screenshot.snap_targets')
    .map((call) => call[2].windows.map((w: DetectedWindow) => w.title))

/** The snap targets last pushed to one overlay, or undefined if it never got any. */
const snapTargetsOf = (id: string): DetectedWindow[] | undefined =>
  [...container.ipcApiService.send.mock.calls]
    .reverse()
    .find((call) => call[0] === id && call[1] === 'screenshot.snap_targets')?.[2].windows

const startService = () => {
  service = new ScreenshotOverlayService()
  ;(service as unknown as { onInit(): void }).onInit()
}

/** An OCR request rect, tagged by `x` so the fake recognizer can name it. */
const ocrRegion = (tag: number) => ({ x: tag, y: 0, width: 100, height: 100 })

/** How long the fake recognizer occupies the inference service, in fake-timer ms. */
const FAKE_RECOGNITION_MS = 10

/**
 * Replaces the inference service with one that takes measurable time, recording which
 * regions actually reached it. Timer-driven rather than manually released, so a broken
 * implementation fails an assertion instead of hanging on a gate nobody opens.
 */
function gateInferenceService() {
  const reached: number[] = []
  let announceStart: (() => void) | null = null

  container.ocrInferenceService.recognize.mockImplementation(async (source: { imageBytes: Uint8Array }) => {
    reached.push(source.imageBytes[0])
    announceStart?.()
    announceStart = null
    await new Promise<void>((resolve) => setTimeout(resolve, FAKE_RECOGNITION_MS))
    return { text: '', lines: [] }
  })

  return {
    reached,
    /** Arm before issuing a request, await after, to know the worker really started. */
    nextStart: () => new Promise<void>((resolve) => (announceStart = resolve))
  }
}

/** Single 1920×1080 display at the origin, authorized, feature on. */
const singleDisplaySetup = () => {
  electron.displays = [makeDisplay(1, 0, 0)]
  electron.cursorDisplay = electron.displays[0]
  capture.captureAllMonitors.mockReturnValue(new Map([[1, makeCapture()]]))
  capture.listMonitors.mockReturnValue([
    { id: 1, name: 'M1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true }
  ])
}

describe('ScreenshotOverlayService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    electron.dialog.showSaveDialog.mockReset()
    writeFileSyncMock.mockReset()
    vi.useFakeTimers()
    container.reset()
    platform.isMac = true
    platform.isWin = false
    platform.isLinux = false
    platform.isDev = false
    electron.displays = []
    electron.cursorDisplay = undefined
    electron.primaryDisplay = undefined
    electron.browserWindows = []
    container.preferences.set('feature.screenshot.enabled', true)
    container.preferences.set('feature.screenshot.auto_ocr', true)
    capture.getScreenCapturePermissionStatus.mockReturnValue('authorized')
    enumerator.listWindowsOffThread.mockResolvedValue([])
    capture.listMonitors.mockReturnValue([])
    capture.captureAllMonitors.mockReturnValue(new Map())
    localModel.isDefaultModelReady.mockReturnValue(true)
    nativeOcr.recognize.mockReset().mockResolvedValue({ text: '', confidence: 1, lines: [] })
    container.ocrInferenceService.recognize.mockResolvedValue({ text: '', lines: [] })
    handoff.deliverToReadyMain.mockReset()
    handoff.deliverToReadyMain.mockReturnValue(false)
    handoff.showSupportedMessageBox.mockReset()
    handoff.showSupportedMessageBox.mockResolvedValue(0)
    startService()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('chat delivery integration', () => {
    let chatService: ScreenshotChatService
    beforeEach(() => {
      chatService = new ScreenshotChatService()
      ;(chatService as any).onInit()
    })
    it('keeps a macOS fullscreen source visible throughout capture and dismissal', async () => {
      singleDisplaySetup()
      const chat = createFakeWindow()
      chat.isFullScreen.mockReturnValue(true)
      chat.hide.mockImplementation(() => {
        throw new Error('Hiding a fullscreen source would orphan its Space')
      })
      container.windows.set('chat', chat)
      await chatService.startCapture('chat')
      expect(container.openCalls).toHaveLength(1)
      service.dismiss()
      expect(chat.hide).not.toHaveBeenCalled()
      expect(chat.show).not.toHaveBeenCalled()
    })

    it.each([false, true])(
      'handles a late receipt after dismissal without affecting a new capture (accepted: %s)',
      async (accepted) => {
        singleDisplaySetup()
        container.windows.set('chat', createFakeWindow())
        chatService.setTarget('chat', 'draft')
        await chatService.startCapture('chat')
        const sending = service.submitResult({ pngBytes: PNG_BYTES, text: 'message' })
        const rejected = expect(sending).rejects.toThrow('could not accept')
        const delivery = container.ipcApiService.send.mock.calls.find(
          (call) => call[1] === 'chat.screenshot.attachment'
        )![2]
        service.dismiss()
        await rejected
        expect(rmSyncMock).not.toHaveBeenCalled()
        await chatService.startCapture('chat')
        chatService.receiveResult('wrong-window', delivery.deliveryId, false)
        expect(rmSyncMock).not.toHaveBeenCalled()
        chatService.receiveResult('chat', delivery.deliveryId, accepted)
        if (accepted) expect(rmSyncMock).not.toHaveBeenCalled()
        else expect(rmSyncMock).not.toHaveBeenCalled()
        expect(container.mediaEntries.size).toBe(1)
        rmSyncMock.mockClear()
        chatService.receiveResult('chat', delivery.deliveryId, false)
        expect(rmSyncMock).not.toHaveBeenCalled()
      }
    )

    it('uses the most recently focused chat rather than the most recently registered chat', async () => {
      singleDisplaySetup()
      const first = createFakeWindow()
      const second = createFakeWindow()
      container.windows.set('first', first)
      container.windows.set('second', second)
      electron.browserWindows = [first]
      chatService.setTarget('first', 'first-draft')
      chatService.setTarget('second', 'second-draft')
      const focusListener = electron.app.on.mock.calls.find(([event]) => event === 'browser-window-focus')![1]
      focusListener({}, second)
      electron.browserWindows = []
      await chatService.startCapture()
      const sending = service.submitResult({ pngBytes: PNG_BYTES, text: '' })
      const delivery = container.ipcApiService.send.mock.calls.find((call) => call[1] === 'chat.screenshot.attachment')!
      expect(delivery[0]).toBe('second')
      expect(delivery[2].scopeKey).toBe('second-draft')
      chatService.receiveResult('second', delivery[2].deliveryId, true)
      await sending
    })

    it('delivers a global shortcut capture to the last focused chat while another app is active', async () => {
      singleDisplaySetup()
      const chat = createFakeWindow()
      container.windows.set('chat', chat)
      electron.browserWindows = [chat]
      chatService.setTarget('chat', 'draft')
      electron.browserWindows = []
      await chatService.startCapture()
      expect(container.openCalls[0].args.initData.canSubmitResult).toBe(true)
      const sending = service.submitResult({ pngBytes: PNG_BYTES, text: 'From another app' })
      const delivery = container.ipcApiService.send.mock.calls.find((call) => call[1] === 'chat.screenshot.attachment')!
      expect(delivery[0]).toBe('chat')
      expect(delivery[2].scopeKey).toBe('draft')
      chatService.receiveResult('chat', delivery[2].deliveryId, true)
      await sending
    })

    it('does not use a closed last-focused chat for a global capture', async () => {
      singleDisplaySetup()
      const chat = createFakeWindow()
      container.windows.set('chat', chat)
      electron.browserWindows = [chat]
      chatService.setTarget('chat', 'draft')
      electron.browserWindows = []
      chat.isDestroyed.mockReturnValue(true)
      await chatService.startCapture()
      expect(container.openCalls[0].args.initData.canSubmitResult).toBe(false)
    })

    it.each([false, true])(
      'hides the in-app source before capture and restores it (capture failure: %s)',
      async (fails) => {
        singleDisplaySetup()
        const chat = createFakeWindow()
        let visible = true
        chat.hide.mockImplementation(() => {
          visible = false
        })
        chat.show.mockImplementation(() => {
          visible = true
        })
        container.windows.set('chat', chat)
        capture.captureAllMonitors.mockImplementation(() => {
          expect(visible).toBe(false)
          if (fails) throw new Error('capture failed')
          return new Map([[1, makeCapture()]])
        })
        await chatService.startCapture('chat')
        if (!fails) {
          expect(visible).toBe(false)
          service.dismiss()
        }
        expect(visible).toBe(true)
      }
    )

    it('does not use another chat when the shortcut source has no composer', async () => {
      singleDisplaySetup()
      const focused = createFakeWindow()
      electron.browserWindows = [focused]
      container.windows.set('focused', focused)
      container.windows.set('other', createFakeWindow())
      chatService.setTarget('other', 'topic-b')
      await chatService.startCapture()
      expect(container.openCalls[0].args.initData.canSubmitResult).toBe(false)
    })

    it('keeps a rejected capture available for correction and retry', async () => {
      singleDisplaySetup()
      container.windows.set('chat', createFakeWindow())
      chatService.setTarget('chat', 'draft')
      await chatService.startCapture('chat')
      const sending = service.submitResult({ pngBytes: PNG_BYTES, text: 'too long' })
      const result = expect(sending).rejects.toThrow('complete screenshot')
      const payload = container.ipcApiService.send.mock.calls.findLast(
        (call) => call[1] === 'chat.screenshot.attachment'
      )![2]
      chatService.receiveResult('chat', payload.deliveryId, false)
      await result
      expect(rmSyncMock).not.toHaveBeenCalled()
      expect(container.mediaEntries.size).toBe(1)
      const retry = service.submitResult({ pngBytes: PNG_BYTES, text: '' })
      const retried = container.ipcApiService.send.mock.calls.findLast(
        (call) => call[1] === 'chat.screenshot.attachment'
      )![2]
      chatService.receiveResult('chat', retried.deliveryId, true)
      await retry
      expect(container.mediaEntries.size).toBe(0)
      expect(rmSyncMock).not.toHaveBeenCalledWith(retried.path, expect.anything())
    })

    it('reuses the delivery id and file after an unconfirmed timeout', async () => {
      singleDisplaySetup()
      container.windows.set('chat', createFakeWindow())
      chatService.setTarget('chat', 'draft')
      await chatService.startCapture('chat')
      vi.useFakeTimers()
      const sending = service.submitResult({ pngBytes: PNG_BYTES, text: 'note' })
      const result = expect(sending).rejects.toThrow('not been confirmed')
      const payload = container.ipcApiService.send.mock.calls.findLast(
        (call) => call[1] === 'chat.screenshot.attachment'
      )![2]
      await vi.advanceTimersByTimeAsync(10000)
      await result
      expect(container.mediaEntries.size).toBe(2)
      expect(rmSyncMock).not.toHaveBeenCalled()
      const retry = service.submitResult({ pngBytes: PNG_BYTES, text: 'note' })
      const retried = container.ipcApiService.send.mock.calls.findLast(
        (call) => call[1] === 'chat.screenshot.attachment'
      )![2]
      expect(retried).toEqual(payload)
      chatService.receiveResult('chat', retried.deliveryId, true)
      await retry
      expect(writeFileSyncMock).not.toHaveBeenCalled()
      expect(rmSyncMock).not.toHaveBeenCalled()
    })
    it('does not redirect an unregistered source window to another window chat', async () => {
      singleDisplaySetup()
      container.windows.set('other-window', createFakeWindow())
      chatService.setTarget('other-window', 'topic-b')
      await chatService.startCapture('source-window')
      expect(container.openCalls[0].args.initData.canSubmitResult).toBe(false)
      await expect(service.submitResult({ pngBytes: PNG_BYTES, text: '' })).rejects.toThrow('No result consumer')
      expect(writeFileSyncMock).not.toHaveBeenCalled()
    })

    it('delivers the annotated PNG and message only to the capture source chat', async () => {
      singleDisplaySetup()
      container.windows.set('chat-window', createFakeWindow())
      chatService.setTarget('chat-window', 'topic-a')
      await chatService.startCapture('chat-window')
      expect(container.openCalls[0].args.initData.canSubmitResult).toBe(true)
      const sending = service.submitResult({ pngBytes: PNG_BYTES, text: 'Explain this' })
      const delivery = container.ipcApiService.send.mock.calls.find((call) => call[1] === 'chat.screenshot.attachment')
      expect(delivery).toEqual([
        'chat-window',
        'chat.screenshot.attachment',
        {
          deliveryId: expect.any(String),
          imageUrl: expect.stringMatching(/^cherry-media:\/\/image\//),
          name: expect.stringMatching(/^screenshot_.*\.png$/),
          size: PNG_BYTES.byteLength,
          scopeKey: 'topic-a',
          text: 'Explain this'
        }
      ])
      expect(writeFileSyncMock).not.toHaveBeenCalled()
      expect(container.mediaEntries.get(delivery![2].imageUrl.split('/').pop())).toEqual(Buffer.from(PNG_BYTES))
      expect(container.mediaEntries.size).toBe(2)
      chatService.receiveResult('wrong-window', delivery![2].deliveryId, true)
      expect(container.mediaEntries.size).toBe(2)
      chatService.receiveResult('chat-window', delivery![2].deliveryId, true)
      await sending
      expect(container.mediaEntries.size).toBe(0)
    })

    it('keeps the capture open and does not deliver to a different chat after the target changes', async () => {
      singleDisplaySetup()
      container.windows.set('chat-window', createFakeWindow())
      chatService.setTarget('chat-window', 'topic-a')
      await chatService.startCapture('chat-window')
      chatService.setTarget('chat-window', 'topic-b')
      await expect(service.submitResult({ pngBytes: PNG_BYTES, text: '' })).rejects.toThrow('no longer available')
      expect(writeFileSyncMock).not.toHaveBeenCalled()
      expect(container.mediaEntries.size).toBe(1)
    })
  })

  describe('session lifecycle', () => {
    it('opens exactly one overlay per display, at that display floored bounds', async () => {
      // Electron reports fractional bounds under DPI scaling; the leftover fraction
      // shows up as a 1px uncovered strip at the display edge.
      electron.displays = [makeDisplay(1, 0, 0, 1919.9999, 1080.4), makeDisplay(2, 1920, 0)]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )

      await service.startCapture()

      expect(container.openCalls).toHaveLength(2)
      expect(container.openCalls[0].args.options).toEqual({ x: 0, y: 0, width: 1919, height: 1080 })
      expect(container.openCalls[1].args.options).toEqual({ x: 1920, y: 0, width: 1920, height: 1080 })
    })

    it('is re-entrant safe: a second startCapture while overlays are open is a no-op', async () => {
      singleDisplaySetup()

      await service.startCapture()
      await service.startCapture()

      expect(container.openCalls).toHaveLength(1)
      expect(capture.captureAllMonitors).toHaveBeenCalledTimes(1)
    })

    it('starts one session only when a second hotkey press lands while the capture is in flight', async () => {
      singleDisplaySetup()
      capture.captureAllMonitors.mockReturnValue(Promise.resolve(new Map([[1, makeCapture()]])))

      const first = service.startCapture()
      const second = service.startCapture()
      await Promise.all([first, second])

      // Nothing is recorded until the capture resolves, so an overlay-list guard alone
      // lets the second press through: two captures, two media entries, two overlay sets
      // over one screen, and a session generation neither of them owns.
      expect(capture.captureAllMonitors).toHaveBeenCalledTimes(1)
      expect(container.openCalls).toHaveLength(1)
      expect(container.mediaEntries.size).toBe(1)
    })

    it('does not capture at all when the feature preference is off', async () => {
      singleDisplaySetup()
      container.preferences.set('feature.screenshot.enabled', false)

      await service.startCapture()

      expect(capture.captureAllMonitors).not.toHaveBeenCalled()
      expect(container.openCalls).toHaveLength(0)
    })

    it('restores the declared window level when a session ends while the text editor is open', async () => {
      electron.displays = [makeDisplay(1, 0, 0)]
      capture.captureAllMonitors.mockReturnValue(new Map([[1, makeCapture()]]))
      await service.startCapture()
      const [overlayId] = [...container.windows.keys()]
      service.markOverlayActive(overlayId)
      service.setTextEditing(overlayId, true)

      service.dismiss()

      // Overlays are pooled, so an override left behind comes back on the next capture:
      // the whole overlay would sit at the text editor's level and stop covering the Dock.
      const calls = container.windowManager.behavior.setAlwaysOnTopLevel.mock.calls
      expect(calls.at(-1)).toEqual([overlayId, null])
    })

    it('releases every stored media entry AND session capture on dismiss', async () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      await service.startCapture()
      const storedIds = container.mediaProtocolService.store.mock.results.map((r) => r.value as string)
      expect(storedIds).toHaveLength(2)

      service.dismiss()

      // Media entries are never reclaimed automatically, so a missed remove() is a
      // permanent multi-MB leak that nothing else would surface.
      for (const id of storedIds) expect(container.mediaProtocolService.has('image', id)).toBe(false)
    })

    it('closes the overlays it already opened when a later display throws', async () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      container.mediaProtocolService.store
        .mockImplementationOnce(() => 'media-1')
        .mockImplementationOnce(() => {
          throw new Error('out of memory')
        })

      await service.startCapture()

      // Freeing the bookkeeping alone would strand a full-screen, always-on-top
      // window that nothing owns any more.
      expect(container.windowManager.close).toHaveBeenCalledWith('overlay-0-0')
      expect(service.isSessionOverlay('overlay-0-0')).toBe(false)
    })

    it('closes a window open() handed out but WindowManager can no longer resolve', async () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      container.windowManager.getWindow.mockImplementationOnce(() => undefined)

      await service.startCapture()

      // It never enters the session bookkeeping, so dismiss() would never close it and
      // the pooled window would hold one of the four recycle slots forever.
      expect(container.windowManager.close).toHaveBeenCalledWith('overlay-0-0')
      expect(service.isSessionOverlay('overlay-1920-0')).toBe(true)
    })

    it('treats a session in which no overlay could be opened as a failed capture', async () => {
      singleDisplaySetup()
      container.windowManager.getWindow.mockImplementationOnce(() => undefined)

      await service.startCapture()
      expect(container.mediaEntries.size).toBe(0)
    })
  })

  describe('overlay authorization', () => {
    it('isSessionOverlay accepts only the ids of the live session overlays', async () => {
      singleDisplaySetup()
      await service.startCapture()

      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)
      expect(service.isSessionOverlay('some-other-window')).toBe(false)
    })

    it('isSessionOverlay rejects every id once the session is dismissed', async () => {
      singleDisplaySetup()
      await service.startCapture()
      service.dismiss()

      expect(service.isSessionOverlay('overlay-0-0')).toBe(false)
    })

    it('isActiveOverlay rejects a session overlay that is no longer the active one', async () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      await service.startCapture()

      service.markOverlayActive('overlay-0-0')
      service.markOverlayActive('overlay-1920-0')

      // The stale overlay is still part of the session, so session scope alone would
      // let its delayed commit copy a selection the user has already abandoned.
      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)
      expect(service.isActiveOverlay('overlay-0-0')).toBe(false)
      expect(service.isActiveOverlay('overlay-1920-0')).toBe(true)
    })

    it('binds active result authorization to the current capture of a recycled window', async () => {
      singleDisplaySetup()
      await service.startCapture()
      const windowId = 'overlay-0-0'
      const oldMediaId = initDataOf(windowId).mediaId
      expect(service.isActiveCapture(windowId, oldMediaId)).toBe(false)
      service.markOverlayActive(windowId)
      expect(service.isActiveCapture(windowId, oldMediaId)).toBe(true)
      expect(service.isActiveCapture('another-overlay', oldMediaId)).toBe(false)
      expect(service.isActiveCapture(windowId, 'another-capture')).toBe(false)

      service.dismiss()
      expect(service.isActiveCapture(windowId, oldMediaId)).toBe(false)
      await service.startCapture()
      service.markOverlayActive(windowId)
      const newMediaId = initDataOf(windowId).mediaId
      expect(newMediaId).not.toBe(oldMediaId)
      expect(service.isActiveCapture(windowId, oldMediaId)).toBe(false)
      expect(service.isActiveCapture(windowId, newMediaId)).toBe(true)
    })

    it('stops treating an overlay as active once the session is dismissed', async () => {
      singleDisplaySetup()
      await service.startCapture()
      service.markOverlayActive('overlay-0-0')

      service.dismiss()

      // isActiveOverlay is the whole gate on commit and save; leaving the id set lets a
      // request that lost the race write a result for a session that no longer exists.
      expect(service.isActiveOverlay('overlay-0-0')).toBe(false)
    })

    it('resets the previously active overlay when a different one takes over', async () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      await service.startCapture()

      service.markOverlayActive('overlay-0-0')
      service.markOverlayActive('overlay-1920-0')

      expect(resetOverlayTargets()).toEqual(['overlay-0-0'])
    })

    it('does not reset the active overlay when the same one re-reports activity', async () => {
      singleDisplaySetup()
      await service.startCapture()

      service.markOverlayActive('overlay-0-0')
      service.markOverlayActive('overlay-0-0')

      expect(resetOverlayTargets()).toEqual([])
    })
  })

  describe('display matching', () => {
    it('falls back to coordinate matching when display ids do not line up with monitor ids', async () => {
      electron.displays = [makeDisplay(100, 0, 0)]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(new Map([[1, makeCapture()]]))
      capture.listMonitors.mockReturnValue([
        { id: 1, name: 'M1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true }
      ])

      await service.startCapture()

      expect(container.openCalls).toHaveLength(1)
    })

    it('normalizes native origins by the primary scale factor on Windows HiDPI', async () => {
      // Electron reports DIP while the native backend reports physical pixels in the
      // PRIMARY display's grid, so a secondary monitor never matches without tier 3.
      platform.isMac = false
      platform.isWin = true
      electron.displays = [makeDisplay(100, 0, 0, 1920, 1080, 1.5), makeDisplay(101, 1920, 0, 1920, 1080, 1)]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [10, makeCapture(2880, 1620)],
          [11, makeCapture()]
        ])
      )
      capture.listMonitors.mockReturnValue([
        { id: 10, name: 'M1', x: 0, y: 0, width: 2880, height: 1620, scaleFactor: 1.5, isPrimary: true },
        { id: 11, name: 'M2', x: 2880, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: false }
      ])

      await service.startCapture()

      expect(container.openCalls.map((c) => c.id)).toEqual(['overlay-0-0', 'overlay-1920-0'])
    })

    it('matches a mixed-DPI secondary display left of the Windows primary', async () => {
      platform.isMac = false
      platform.isWin = true
      electron.displays = [makeDisplay(100, 0, 0, 1920, 1080, 1.5), makeDisplay(101, -1920, 0, 1920, 1080, 1.25)]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [10, makeCapture(2880, 1620)],
          [11, makeCapture(2400, 1350)]
        ])
      )
      capture.listMonitors.mockReturnValue([
        { id: 10, name: 'M1', x: 0, y: 0, width: 2880, height: 1620, scaleFactor: 1.5, isPrimary: true },
        { id: 11, name: 'M2', x: -2400, y: 0, width: 2400, height: 1350, scaleFactor: 1.25, isPrimary: false }
      ])

      await service.startCapture()

      expect(container.openCalls.map((c) => c.id)).toEqual(['overlay-0-0', 'overlay--1920-0'])
    })

    it('takes the reference scale factor from the primary display, not from a display at the origin', async () => {
      // Under DPI scaling Electron reports fractional bounds, so no display sits exactly
      // at (0,0); guessing then silently falls back to 1 and tier 3 stops matching.
      platform.isMac = false
      platform.isWin = true
      electron.displays = [makeDisplay(100, 0.4, 0, 1920, 1080, 1.5), makeDisplay(101, 1920, 0, 1920, 1080, 1)]
      electron.primaryDisplay = electron.displays[0]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [10, makeCapture(2880, 1620)],
          [11, makeCapture()]
        ])
      )
      capture.listMonitors.mockReturnValue([
        { id: 10, name: 'M1', x: 0, y: 0, width: 2880, height: 1620, scaleFactor: 1.5, isPrimary: true },
        { id: 11, name: 'M2', x: 2880, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: false }
      ])

      await service.startCapture()

      expect(container.openCalls.map((c) => c.id)).toEqual(['overlay-0-0', 'overlay-1920-0'])
    })

    it('gives a display with no matching capture no overlay and no media entry', async () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      capture.captureAllMonitors.mockReturnValue(new Map([[1, makeCapture()]]))
      capture.listMonitors.mockReturnValue([
        { id: 1, name: 'M1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true }
      ])

      await service.startCapture()

      expect(container.openCalls.map((c) => c.id)).toEqual(['overlay-0-0'])
      expect(container.mediaProtocolService.store).toHaveBeenCalledTimes(1)
    })
  })

  describe('hit-test list', () => {
    it('opens every overlay without waiting for the enumeration', async () => {
      // The whole point: enumeration costs hundreds of milliseconds, and blocking the
      // overlays on it put that squarely on the shortcut's critical path.
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      const release = holdEnumeration([
        makeWindowInfo({ title: 'OnLeft' }),
        makeWindowInfo({ title: 'OnRight', x: 2000, y: 20 })
      ])

      await service.startCapture()

      expect(container.openCalls.map((c) => c.id)).toEqual(['overlay-0-0', 'overlay-1920-0'])
      expect(snapTargetsOf('overlay-0-0')).toBeUndefined()

      await release()

      expect(snapTargetsOf('overlay-0-0')?.map((w) => w.title)).toEqual(['OnLeft'])
      expect(snapTargetsOf('overlay-1920-0')?.map((w) => w.title)).toEqual(['OnRight'])
    })

    it('starts the enumeration before the capture, so the two overlap', async () => {
      // Sequencing it after the capture would add its cost to the session instead of
      // hiding it behind the PNG encode.
      singleDisplaySetup()
      let enumeratedDuringCapture = false
      capture.captureAllMonitors.mockImplementation(async () => {
        enumeratedDuringCapture = enumerator.listWindowsOffThread.mock.calls.length > 0
        return new Map([[1, makeCapture()]])
      })
      enumerator.listWindowsOffThread.mockResolvedValue([])

      await service.startCapture()

      expect(enumeratedDuringCapture).toBe(true)
    })

    it('drops targets belonging to a session that ended before the enumeration finished', async () => {
      // A pooled overlay is only hidden, so its renderer would apply these to a
      // capture it no longer shows.
      singleDisplaySetup()
      const release = holdEnumeration([makeWindowInfo({ title: 'Visible' })])

      await service.startCapture()
      service.dismiss()
      await release()

      expect(snapTargetsOf('overlay-0-0')).toBeUndefined()
    })

    it('pushes the targets again when they landed before the overlay reported ready', async () => {
      // The enumeration can beat the renderer: a cold one has not subscribed yet, and a
      // pooled one clears the previous session's targets on new init data. Either drops
      // that push, and hover-to-window snapping is gone for the whole capture.
      singleDisplaySetup()
      enumerator.listWindowsOffThread.mockResolvedValue([makeWindowInfo({ title: 'Visible' })])

      await service.startCapture()
      await settleSnapTargets()
      expect(snapTargetPushesTo('overlay-0-0')).toEqual([['Visible']])

      service.markOverlayReady('overlay-0-0', initDataOf('overlay-0-0').mediaId)

      expect(snapTargetPushesTo('overlay-0-0')).toEqual([['Visible'], ['Visible']])
    })

    it('does not repeat the push to an overlay that was ready before the targets landed', async () => {
      singleDisplaySetup()
      const release = holdEnumeration([makeWindowInfo({ title: 'Visible' })])

      await service.startCapture()
      service.markOverlayReady('overlay-0-0', initDataOf('overlay-0-0').mediaId)
      await release()

      expect(snapTargetPushesTo('overlay-0-0')).toEqual([['Visible']])
    })

    it('excludes our own windows and minimized windows from the hit-test list', async () => {
      singleDisplaySetup()
      enumerator.listWindowsOffThread.mockResolvedValue([
        makeWindowInfo({ title: 'Our own window', pid: process.pid }),
        makeWindowInfo({ title: 'Minimized', isMinimized: true }),
        makeWindowInfo({ title: 'Visible' })
      ])

      await service.startCapture()
      await settleSnapTargets()

      expect(snapTargetsOf('overlay-0-0')?.map((w) => w.title)).toEqual(['Visible'])
    })

    it('drops the macOS Dock overlay by title, never by its localized owner name', async () => {
      singleDisplaySetup()
      enumerator.listWindowsOffThread.mockResolvedValue([
        makeWindowInfo({ title: 'Dock', x: 0, y: 0, width: 1920, height: 1080 }),
        makeWindowInfo({ title: 'Visible' })
      ])

      await service.startCapture()
      await settleSnapTargets()

      expect(snapTargetsOf('overlay-0-0')?.map((w) => w.title)).toEqual(['Visible'])
    })

    it('keeps a window titled Dock off macOS', async () => {
      // Negative control: a title-only filter missing its platform guard would pass
      // the previous test and silently drop a real window on Windows.
      platform.isMac = false
      platform.isWin = true
      singleDisplaySetup()
      enumerator.listWindowsOffThread.mockResolvedValue([makeWindowInfo({ title: 'Dock' })])

      await service.startCapture()
      await settleSnapTargets()

      expect(snapTargetsOf('overlay-0-0')?.map((w) => w.title)).toEqual(['Dock'])
    })

    it('clips windows to the display, drops non-overlapping ones and edge slivers', async () => {
      electron.displays = [makeDisplay(1, 100, 100, 800, 600)]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(new Map([[1, makeCapture(800, 600)]]))
      enumerator.listWindowsOffThread.mockResolvedValue([
        makeWindowInfo({ title: 'Partial', x: 0, y: 150, width: 250, height: 100 }),
        makeWindowInfo({ title: 'Outside', x: 1000, y: 1000, width: 100, height: 100 }),
        makeWindowInfo({ title: 'EdgeLine', x: 100, y: 100, width: 1, height: 600 })
      ])

      await service.startCapture()
      await settleSnapTargets()

      expect(snapTargetsOf('overlay-100-100')).toEqual([{ title: 'Partial', x: 0, y: 50, width: 150, height: 100 }])
    })

    it('converts window rects with each display own scale factor on Windows', async () => {
      // Using the primary's factor for the secondary display is the classic
      // mixed-DPI bug: every highlight there comes back offset and mis-sized.
      platform.isMac = false
      platform.isWin = true
      electron.displays = [makeDisplay(1, 0, 0, 1920, 1080, 1.5), makeDisplay(2, 1920, 0, 1920, 1080, 1)]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture(2880, 1620)],
          [2, makeCapture()]
        ])
      )
      enumerator.listWindowsOffThread.mockResolvedValue([
        makeWindowInfo({ title: 'OnPrimary', x: 300, y: 150, width: 600, height: 450 }),
        makeWindowInfo({ title: 'OnSecondary', x: 3000, y: 100, width: 400, height: 300 })
      ])

      await service.startCapture()
      await settleSnapTargets()

      expect(snapTargetsOf('overlay-0-0')).toEqual([{ title: 'OnPrimary', x: 200, y: 100, width: 400, height: 300 }])
      expect(snapTargetsOf('overlay-1920-0')).toEqual([
        { title: 'OnSecondary', x: 120, y: 100, width: 400, height: 300 }
      ])
    })
  })

  describe('overlay reveal', () => {
    it.each([0.8, 1.2])('restores display coordinates after the pooled overlay was zoomed to %s', async (zoom) => {
      singleDisplaySetup()
      await service.startCapture()
      service.dismiss()
      const overlay = fakeWindow('overlay-0-0')
      overlay.webContents.zoomFactor = zoom

      await service.startCapture()

      expect(fakeWindow('overlay-0-0').webContents.zoomFactor).toBe(1)
    })

    it('passes initData through open() so a recycled window receives the new capture', async () => {
      singleDisplaySetup()

      await service.startCapture()
      const firstMediaId = initDataOf('overlay-0-0').mediaId
      service.dismiss()
      await service.startCapture()
      const secondMediaId = initDataOf('overlay-0-0').mediaId

      // setInitData only writes storage; it fires no reuse event, and a recycled
      // window's renderer never re-reads it — it would keep showing the old capture.
      expect(container.windowManager.setInitData).not.toHaveBeenCalled()
      expect(secondMediaId).not.toBe(firstMediaId)
      expect(initDataOf('overlay-0-0').imageUrl).toContain(secondMediaId)
    })

    it('re-applies fullscreen coverage without joining all Spaces when a pooled overlay is reused on macOS', async () => {
      singleDisplaySetup()
      await service.startCapture()
      service.dismiss()
      const window = fakeWindow('overlay-0-0')
      window.setVisibleOnAllWorkspaces.mockClear()

      await service.startCapture()

      // macOS drops the fullscreen-auxiliary behavior when a pooled overlay is hidden.
      // Reapply it without canJoinAllSpaces so the frozen image cannot follow a Space switch.
      expect(window.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(false, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true
      })
    })

    it('shows every overlay window, not merely sets its opacity', async () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )

      await service.startCapture()

      // The window type declares showMode 'manual', so nothing else ever shows it and
      // setOpacity() on a hidden window is a no-op — the overlay would stay invisible.
      expect(fakeWindow('overlay-0-0').showInactive).toHaveBeenCalled()
      expect(fakeWindow('overlay-1920-0').showInactive).toHaveBeenCalled()
    })

    it('reveals an overlay on its renderer handshake and keys only the cursor display', async () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      electron.cursorDisplay = electron.displays[1]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      await service.startCapture()

      service.markOverlayReady('overlay-0-0', initDataOf('overlay-0-0').mediaId)
      service.markOverlayReady('overlay-1920-0', initDataOf('overlay-1920-0').mediaId)

      expect(fakeWindow('overlay-0-0').setOpacity).toHaveBeenLastCalledWith(1)
      expect(fakeWindow('overlay-1920-0').setOpacity).toHaveBeenLastCalledWith(1)
      // show(), not focus(): focus() on a background app's non-activating panel is
      // handed back by AppKit within the same second, and Esc then reaches nothing.
      expect(fakeWindow('overlay-1920-0').show).toHaveBeenCalled()
      expect(fakeWindow('overlay-1920-0').focus).not.toHaveBeenCalled()
      // Every overlay taking the keyboard makes the winner depend on event-loop order.
      expect(fakeWindow('overlay-0-0').show).not.toHaveBeenCalled()
    })

    it('takes the keyboard with focus() off macOS, where no panel window type exists', async () => {
      platform.isMac = false
      platform.isWin = true
      singleDisplaySetup()
      await service.startCapture()

      service.markOverlayReady('overlay-0-0', initDataOf('overlay-0-0').mediaId)

      // show() would activate the app on Windows; only macOS needs it to hold key state.
      expect(fakeWindow('overlay-0-0').focus).toHaveBeenCalled()
      expect(fakeWindow('overlay-0-0').show).not.toHaveBeenCalled()
    })

    it('ignores a ready report naming a previous session capture', async () => {
      singleDisplaySetup()
      await service.startCapture()
      const staleMediaId = initDataOf('overlay-0-0').mediaId
      service.dismiss()
      await service.startCapture()
      const window = fakeWindow('overlay-0-0')
      window.setOpacity.mockClear()

      service.markOverlayReady('overlay-0-0', staleMediaId)

      // A recycled overlay can report the old frame before it processes the new init
      // data; honouring that would uncover a window still showing the last capture.
      expect(window.setOpacity).not.toHaveBeenCalledWith(1)
    })

    it('still reveals the first session when startCapture is re-triggered before its timer fires', async () => {
      singleDisplaySetup()
      await service.startCapture()

      // Blocked by the re-entrance guard — and must not touch the generation on its
      // way out, or the live session's pending reveal becomes a no-op forever.
      await service.startCapture()
      vi.advanceTimersByTime(1000)

      expect(fakeWindow('overlay-0-0').setOpacity).toHaveBeenLastCalledWith(1)
    })

    it('aborts the session when an overlay renderer goes away, instead of revealing a dead window', async () => {
      singleDisplaySetup()
      await service.startCapture()
      const window = fakeWindow('overlay-0-0')
      window.setOpacity.mockClear()

      window.webContents.emit('render-process-gone', {}, { reason: 'crashed' })

      // setOpacity(1) cannot restore key handling: revealing it would leave a
      // full-screen, always-on-top window that swallows clicks and ignores Esc.
      expect(container.windowManager.close).toHaveBeenCalledWith('overlay-0-0')
      expect(service.isSessionOverlay('overlay-0-0')).toBe(false)
      expect(window.setOpacity).not.toHaveBeenCalledWith(1)
      vi.advanceTimersByTime(5000)
      expect(window.setOpacity).not.toHaveBeenCalledWith(1)
    })

    it('keeps the session alive through a benign load failure, and only aborts on a main-frame one', async () => {
      singleDisplaySetup()
      await service.startCapture()
      const window = fakeWindow('overlay-0-0')

      // A cancelled/superseded navigation and a subframe failure both leave a perfectly
      // usable overlay; tearing the session down there makes the shortcut look broken.
      window.webContents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'about:blank', true)
      window.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///frame.html', false)
      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)

      window.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'file:///overlay.html', true)

      expect(service.isSessionOverlay('overlay-0-0')).toBe(false)
    })
  })

  describe('results', () => {
    it('copies the result to the clipboard and keeps the session open', async () => {
      singleDisplaySetup()
      await service.startCapture()

      await service.copy({ pngBytes: PNG_BYTES })

      expect(electron.nativeImage.createFromBuffer).toHaveBeenCalledWith(Buffer.from(PNG_BYTES))
      const [[items]] = electron.clipboard.write.mock.calls
      expect(Object.keys(items[0].data)).toEqual(['image/png'])
      expect(new Uint8Array(await items[0].data['image/png'].arrayBuffer())).toEqual(PNG_BYTES)
      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)
    })

    it('copies the result to the clipboard and ends the session', async () => {
      singleDisplaySetup()
      await service.startCapture()

      await service.commit({ pngBytes: PNG_BYTES })

      expect(electron.nativeImage.createFromBuffer).toHaveBeenCalledWith(Buffer.from(PNG_BYTES))
      // The captured bytes must reach the clipboard verbatim, tagged as a PNG.
      const [[items]] = electron.clipboard.write.mock.calls
      expect(Object.keys(items[0].data)).toEqual(['image/png'])
      expect(new Uint8Array(await items[0].data['image/png'].arrayBuffer())).toEqual(PNG_BYTES)
      expect(service.isSessionOverlay('overlay-0-0')).toBe(false)
    })

    it('still dismisses the overlays when the clipboard write throws', async () => {
      singleDisplaySetup()
      await service.startCapture()
      electron.clipboard.write.mockRejectedValueOnce(new Error('clipboard busy'))

      await service.commit({ pngBytes: PNG_BYTES })

      expect(service.isSessionOverlay('overlay-0-0')).toBe(false)
    })

    it('leaves a newer session alone when a slow clipboard write lands late', async () => {
      singleDisplaySetup()
      await service.startCapture()

      let finishWrite: () => void = () => {}
      electron.clipboard.write.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishWrite = resolve
        })
      )
      const pending = service.commit({ pngBytes: PNG_BYTES })

      // Esc ends the session while the write is still in flight, and the user starts
      // another capture. The pool hands back the same overlay, so an unguarded
      // dismiss() from the stale commit would tear down the live session's window.
      service.dismiss()
      await service.startCapture()

      finishWrite()
      await pending

      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)
    })

    it('leaves the clipboard untouched when the result bytes cannot be decoded', async () => {
      singleDisplaySetup()
      await service.startCapture()
      electron.nativeImage.createFromBuffer.mockReturnValueOnce({ isEmpty: () => true })

      await service.commit({ pngBytes: new Uint8Array([1, 2]) })

      // createFromBuffer returns an EMPTY image instead of throwing, so writing it
      // replaces the clipboard with nothing while the user is told it was copied.
      expect(electron.clipboard.write).not.toHaveBeenCalled()
    })

    it('writes no file when the result bytes cannot be decoded', async () => {
      singleDisplaySetup()
      await service.startCapture()
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: '/tmp/shot.png' })
      electron.nativeImage.createFromBuffer.mockReturnValueOnce({ isEmpty: () => true })

      await service.save({ pngBytes: new Uint8Array([1, 2]) })

      // Undecodable bytes written straight through would be a corrupt .png the log calls saved.
      expect(writeFileSyncMock).not.toHaveBeenCalled()
    })

    it('writes no file when the session ends while the save dialog is open', async () => {
      singleDisplaySetup()
      await service.startCapture()
      electron.dialog.showSaveDialog.mockImplementationOnce(async () => {
        // screenshot.cancel is session-scoped, so Esc on any overlay lands here — the
        // modal's parent is hidden and pooled while the user still sees the panel.
        service.dismiss()
        return { canceled: false, filePath: '/tmp/shot.png' }
      })

      await service.save({ pngBytes: PNG_BYTES })

      expect(writeFileSyncMock).not.toHaveBeenCalled()
    })

    it('hides the overlays and opens a parentless save panel on macOS', async () => {
      singleDisplaySetup()
      await service.startCapture()
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: false, filePath: '/tmp/shot.png' })

      await service.save({ pngBytes: PNG_BYTES })

      // A parent window would render this as a sheet, and a sheet is invisible on a
      // transparent frameless overlay — the user would see a frozen screen instead.
      expect(electron.dialog.showSaveDialog).toHaveBeenCalledTimes(1)
      expect(electron.dialog.showSaveDialog.mock.calls[0]).toHaveLength(1)
      expect(fakeWindow('overlay-0-0').hide).toHaveBeenCalled()
      expect(electron.app.focus).toHaveBeenCalledWith({ steal: true })
      // The renderer's own PNG, not a round-trip through nativeImage's encoder.
      expect(writeFileSyncMock).toHaveBeenCalledWith('/tmp/shot.png', PNG_BYTES)
    })

    it('restores the overlays when the macOS save dialog is cancelled', async () => {
      singleDisplaySetup()
      await service.startCapture()
      service.markOverlayActive('overlay-0-0')
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined })

      await service.save({ pngBytes: PNG_BYTES })

      // Left hidden, the session would be stuck: nothing visible on screen, yet the
      // re-entrance guard still blocks every new capture.
      const window = fakeWindow('overlay-0-0')
      expect(window.show).toHaveBeenCalled()
      expect(window.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(false, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true
      })
      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)
    })

    it.each(['cancel', 'throw'] as const)(
      'keeps a newer save session hidden when the old dialog finishes with %s',
      async (outcome) => {
        singleDisplaySetup()
        await service.startCapture()
        const windowId = 'overlay-0-0'
        const window = fakeWindow(windowId)
        let visible = true
        window.isVisible.mockImplementation(() => visible)
        window.show.mockImplementation(() => {
          visible = true
        })
        window.showInactive.mockImplementation(() => {
          visible = true
        })
        window.hide.mockImplementation(() => {
          visible = false
        })
        service.markOverlayActive(windowId)
        service.markOverlayReady(windowId, initDataOf(windowId).mediaId)

        let cancelOldDialog!: (result: Electron.SaveDialogReturnValue) => void
        let rejectOldDialog!: (error: Error) => void
        electron.dialog.showSaveDialog.mockReturnValueOnce(
          new Promise<Electron.SaveDialogReturnValue>((resolve, reject) => {
            cancelOldDialog = resolve
            rejectOldDialog = reject
          })
        )
        const oldSave = service.save({ pngBytes: PNG_BYTES })
        expect(window.isVisible()).toBe(false)
        service.dismiss()
        await service.startCapture()
        service.markOverlayActive(windowId)
        service.markOverlayReady(windowId, initDataOf(windowId).mediaId)
        expect(window.isVisible()).toBe(true)

        let cancelNewDialog!: (result: Electron.SaveDialogReturnValue) => void
        electron.dialog.showSaveDialog.mockReturnValueOnce(
          new Promise<Electron.SaveDialogReturnValue>((resolve) => {
            cancelNewDialog = resolve
          })
        )
        let newSaveSettled = false
        const newSave = service.save({ pngBytes: PNG_BYTES }).then(() => {
          newSaveSettled = true
        })
        expect(window.isVisible()).toBe(false)

        if (outcome === 'throw') {
          const rejected = expect(oldSave).rejects.toThrow('old dialog failed')
          rejectOldDialog(new Error('old dialog failed'))
          await rejected
        } else {
          cancelOldDialog({ canceled: true, filePath: '' })
          await oldSave
        }
        expect.soft(window.isVisible(), 'The newer save panel must remain above its hidden overlay').toBe(false)
        expect(service.isSessionOverlay(windowId)).toBe(true)
        expect(service.isActiveOverlay(windowId)).toBe(true)
        expect(newSaveSettled).toBe(false)

        cancelNewDialog({ canceled: true, filePath: '' })
        await newSave
        expect(window.isVisible()).toBe(true)
        expect(service.isSessionOverlay(windowId)).toBe(true)
        service.dismiss()
      }
    )

    it('keeps one save panel pending and allows another save after cancellation', async () => {
      singleDisplaySetup()
      await service.startCapture()
      const windowId = 'overlay-0-0'
      service.markOverlayActive(windowId)
      const window = fakeWindow(windowId)
      let visible = true
      window.isVisible.mockImplementation(() => visible)
      window.hide.mockImplementation(() => {
        visible = false
      })
      window.show.mockImplementation(() => {
        visible = true
      })
      const dialogs: Array<(result: Electron.SaveDialogReturnValue) => void> = []
      electron.dialog.showSaveDialog.mockImplementation(
        () => new Promise<Electron.SaveDialogReturnValue>((resolve) => dialogs.push(resolve))
      )
      const files = new Map<string, Uint8Array>()
      writeFileSyncMock.mockImplementation((path: string, bytes: Uint8Array) => files.set(path, bytes))

      const first = service.save({ pngBytes: PNG_BYTES })
      await service.save({ pngBytes: new Uint8Array([9]) })
      expect(dialogs).toHaveLength(1)
      expect(window.isVisible()).toBe(false)
      expect(files.size).toBe(0)
      dialogs[0]({ canceled: true, filePath: '' })
      await first
      expect(window.isVisible()).toBe(true)
      expect(service.isSessionOverlay(windowId)).toBe(true)

      const retry = service.save({ pngBytes: PNG_BYTES })
      expect(dialogs).toHaveLength(2)
      dialogs[1]({ canceled: false, filePath: '/tmp/retry.png' })
      await retry
      expect(files).toEqual(new Map([['/tmp/retry.png', PNG_BYTES]]))
      expect(service.isSessionOverlay(windowId)).toBe(false)
    })

    it('does not release a newer save panel lock when an older session finishes', async () => {
      singleDisplaySetup()
      await service.startCapture()
      const windowId = 'overlay-0-0'
      service.markOverlayActive(windowId)
      const dialogs: Array<(result: Electron.SaveDialogReturnValue) => void> = []
      electron.dialog.showSaveDialog.mockImplementation(
        () => new Promise<Electron.SaveDialogReturnValue>((resolve) => dialogs.push(resolve))
      )
      const oldSave = service.save({ pngBytes: PNG_BYTES })
      service.dismiss()
      await service.startCapture()
      service.markOverlayActive(windowId)
      const newSave = service.save({ pngBytes: PNG_BYTES })
      dialogs[0]({ canceled: true, filePath: '' })
      await oldSave
      await service.save({ pngBytes: PNG_BYTES })
      expect(dialogs).toHaveLength(2)
      expect(service.isSessionOverlay(windowId)).toBe(true)
      dialogs[1]({ canceled: true, filePath: '' })
      await newSave
      service.dismiss()
    })

    it('parents the save dialog to the active overlay off macOS', async () => {
      platform.isMac = false
      platform.isWin = true
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      await service.startCapture()
      service.markOverlayActive('overlay-1920-0')
      electron.dialog.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined })

      await service.save({ pngBytes: PNG_BYTES })

      // Modal ownership is what puts the dialog on the display the user selected on;
      // a parentless dialog opens on the primary monitor instead.
      expect(electron.dialog.showSaveDialog.mock.calls[0][0]).toBe(fakeWindow('overlay-1920-0'))
      expect(fakeWindow('overlay-0-0').hide).not.toHaveBeenCalled()
    })
  })

  describe('permission', () => {
    it('does not stack a custom dialog on top of the OS prompt on a first ask in production', async () => {
      singleDisplaySetup()
      capture.getScreenCapturePermissionStatus.mockReturnValue('not-determined')
      capture.requestScreenCapturePermission.mockResolvedValue('authorized')

      await service.startCapture()
      await vi.runAllTimersAsync()

      expect(capture.requestScreenCapturePermission).toHaveBeenCalled()
      expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
      expect(capture.captureAllMonitors).not.toHaveBeenCalled()
    })

    it('shows the custom dialog on a first ask in development, where no OS prompt appears', async () => {
      platform.isDev = true
      singleDisplaySetup()
      capture.getScreenCapturePermissionStatus.mockReturnValue('not-determined')
      capture.requestScreenCapturePermission.mockResolvedValue('not-determined')
      electron.dialog.showMessageBox.mockResolvedValue({ response: 1 })

      await service.startCapture()
      await vi.runAllTimersAsync()

      expect(electron.dialog.showMessageBox).toHaveBeenCalled()
      // A dev run uses the generic Electron binary, so the System Settings entry the
      // user has to find is named after it, not after the product.
      expect(electron.app.getName).not.toHaveBeenCalled()
    })

    it('opens System Settings when the user picks that button after a denial', async () => {
      singleDisplaySetup()
      capture.getScreenCapturePermissionStatus.mockReturnValue('denied')
      electron.dialog.showMessageBox.mockResolvedValue({ response: 0 })

      await service.startCapture()
      await vi.runAllTimersAsync()

      expect(capture.requestScreenCapturePermission).not.toHaveBeenCalled()
      expect(capture.openScreenCaptureSettings).toHaveBeenCalled()
    })

    it('guides to permission rather than logging an error when the capture itself is denied', async () => {
      singleDisplaySetup()
      capture.captureAllMonitors.mockImplementation(() => {
        throw new ScreenCapturePermissionError()
      })
      electron.dialog.showMessageBox.mockResolvedValue({ response: 1 })

      await service.startCapture()
      await vi.runAllTimersAsync()

      expect(electron.dialog.showMessageBox).toHaveBeenCalled()
    })
  })

  describe('region OCR', () => {
    beforeEach(() => {
      platform.isMac = false
      platform.isLinux = true
    })

    it.each(['macOS', 'Windows'])(
      'enables %s OCR without a downloaded model and scales to the clamped crop',
      async (os) => {
        platform.isMac = os === 'macOS'
        platform.isWin = os === 'Windows'
        platform.isLinux = false
        localModel.isDefaultModelReady.mockReturnValue(false)
        nativeOcr.recognize.mockResolvedValue({
          text: 'native',
          confidence: 1,
          lines: [{ text: 'native', confidence: 1, boundingBox: { x: 0.25, y: 0.5, width: 0.5, height: 0.25 } }]
        })
        singleDisplaySetup()
        await service.startCapture()
        const initData = initDataOf('overlay-0-0')

        expect(initData.ocrAvailable).toBe(true)
        const result = await service.recognizeText('overlay-0-0', initData.mediaId, {
          x: 1900,
          y: 1070,
          width: 100,
          height: 100
        })
        expect(result).toEqual({
          status: 'ok',
          lines: [{ text: 'native', box: { x: 5, y: 5, width: 10, height: 2.5 } }]
        })
        expect(container.ocrInferenceService.recognize).not.toHaveBeenCalled()
      }
    )

    it('drops native OCR results after a pooled overlay starts a new session', async () => {
      platform.isMac = true
      platform.isLinux = false
      let resolveOld: (result: unknown) => void = () => {}
      let announceStart: () => void = () => {}
      const started = new Promise<void>((resolve) => {
        announceStart = resolve
      })
      nativeOcr.recognize.mockImplementationOnce(() => {
        announceStart()
        return new Promise((resolve) => {
          resolveOld = resolve
        })
      })
      singleDisplaySetup()
      await service.startCapture()
      const pending = service.recognizeText('overlay-0-0', initDataOf('overlay-0-0').mediaId, ocrRegion(1))
      await started
      service.dismiss()
      await service.startCapture()
      resolveOld({ text: 'stale', confidence: 1, lines: [] })

      expect(await pending).toEqual({ status: 'rejected' })
      expect(await service.recognizeText('overlay-0-0', initDataOf('overlay-0-0').mediaId, ocrRegion(2))).toEqual({
        status: 'ok',
        lines: []
      })
    })

    /** Two 1920×1080 displays side by side, each with its own capture. */
    const twoDisplaySetup = () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      capture.listMonitors.mockReturnValue([
        { id: 1, name: 'M1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true },
        { id: 2, name: 'M2', x: 1920, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: false }
      ])
    }

    it('rejects a media id belonging to another display of the same session', async () => {
      // Both overlays are session members, so session scope alone cannot stop display
      // A from asking for a recognition of display B's screen contents.
      twoDisplaySetup()
      await service.startCapture()
      const foreignMediaId = initDataOf('overlay-1920-0').mediaId

      const result = await service.recognizeText('overlay-0-0', foreignMediaId, ocrRegion(1))

      expect(result).toEqual({ status: 'rejected' })
      expect(container.ocrInferenceService.recognize).not.toHaveBeenCalled()
    })

    it('reports unavailable when the model is removed while the overlay is open', async () => {
      // initData said the model was ready; the user can delete it in settings minutes
      // later, and reporting "no text" there sends them looking for the wrong problem.
      singleDisplaySetup()
      await service.startCapture()
      localModel.isDefaultModelReady.mockReturnValue(false)

      const result = await service.recognizeText('overlay-0-0', initDataOf('overlay-0-0').mediaId, ocrRegion(1))

      expect(result).toEqual({ status: 'unavailable' })
      expect(container.ocrInferenceService.recognize).not.toHaveBeenCalled()
    })

    it('trims a region whose extent overshoots the capture', async () => {
      const cropPng = vi.mocked((await import('@main/utils/image')).cropPng)
      singleDisplaySetup()
      await service.startCapture()
      const mediaId = initDataOf('overlay-0-0').mediaId

      // Rounding a scaled selection can put the rect a pixel past the edge.
      await service.recognizeText('overlay-0-0', mediaId, { x: 1900, y: 1070, width: 100, height: 100 })

      expect(cropPng.mock.calls[0][1]).toEqual({ x: 1900, y: 1070, width: 20, height: 10 })
    })

    it('rejects a region whose origin is outside the capture instead of cropping a sliver', async () => {
      singleDisplaySetup()
      await service.startCapture()

      const result = await service.recognizeText('overlay-0-0', initDataOf('overlay-0-0').mediaId, {
        x: 1920,
        y: 0,
        width: 100,
        height: 100
      })

      // Clamping the origin yields a 1px-wide slice that recognizes nothing, presenting
      // the caller's coordinate bug to the user as "there is no text here".
      expect(result).toEqual({ status: 'rejected' })
      expect(container.ocrInferenceService.recognize).not.toHaveBeenCalled()
    })

    // Serialization itself is OcrInferenceService's PQueue(concurrency: 1) and is covered
    // by its own tests; what this module owes is that a superseded request paints nothing.
    it('keeps only the newest of a burst, and never sends the superseded ones to the worker', async () => {
      singleDisplaySetup()
      await service.startCapture()
      const mediaId = initDataOf('overlay-0-0').mediaId
      const gate = gateInferenceService()

      // The first request must actually reach the worker before the rest are fired:
      // issued in one synchronous burst, even it would look superseded.
      const firstStarted = gate.nextStart()
      const first = service.recognizeText('overlay-0-0', mediaId, ocrRegion(1))
      await firstStarted

      const second = service.recognizeText('overlay-0-0', mediaId, ocrRegion(2))
      const third = service.recognizeText('overlay-0-0', mediaId, ocrRegion(3))
      const fourth = service.recognizeText('overlay-0-0', mediaId, ocrRegion(4))
      const fifth = service.recognizeText('overlay-0-0', mediaId, ocrRegion(5))

      await vi.advanceTimersByTimeAsync(1000)

      expect(await second).toEqual({ status: 'rejected' })
      expect(await third).toEqual({ status: 'rejected' })
      expect(await fourth).toEqual({ status: 'rejected' })
      expect(await fifth).toEqual({ status: 'ok', lines: [] })
      // The first is superseded by the time it returns, but it was already running —
      // it is the queued middle that is dropped without touching the worker.
      expect(await first).toEqual({ status: 'rejected' })
      expect(gate.reached).toEqual([1, 5])
    })

    it('answers the display the user switched to, not the one they left', async () => {
      twoDisplaySetup()
      await service.startCapture()
      const gate = gateInferenceService()

      const firstStarted = gate.nextStart()
      const onFirstDisplay = service.recognizeText('overlay-0-0', initDataOf('overlay-0-0').mediaId, ocrRegion(1))
      await firstStarted

      const onSecondDisplay = service.recognizeText(
        'overlay-1920-0',
        initDataOf('overlay-1920-0').mediaId,
        ocrRegion(2)
      )
      await vi.advanceTimersByTimeAsync(1000)

      // A per-window token would leave both live and let display A's late result paint
      // over the overlay the user actually moved to.
      expect(await onFirstDisplay).toEqual({ status: 'rejected' })
      expect(await onSecondDisplay).toEqual({ status: 'ok', lines: [] })
    })

    it('rejects a recognition that finishes after the pooled window entered a new session', async () => {
      singleDisplaySetup()
      await service.startCapture()
      const gate = gateInferenceService()

      const started = gate.nextStart()
      const pending = service.recognizeText('overlay-0-0', initDataOf('overlay-0-0').mediaId, ocrRegion(1))
      await started

      service.dismiss()
      await service.startCapture() // same pooled window id, new capture
      await vi.advanceTimersByTimeAsync(1000)

      // The overlay's React tree survives a pool recycle, so an `ok` here would paint
      // the previous capture's text onto the new one.
      expect(await pending).toEqual({ status: 'rejected' })
    })

    it('lets a new session recognize while the previous session request is still running', async () => {
      singleDisplaySetup()
      await service.startCapture()
      const gate = gateInferenceService()

      const started = gate.nextStart()
      const stale = service.recognizeText('overlay-0-0', initDataOf('overlay-0-0').mediaId, ocrRegion(1))
      await started

      service.dismiss()
      await service.startCapture()
      const fresh = service.recognizeText('overlay-0-0', initDataOf('overlay-0-0').mediaId, ocrRegion(2))
      await vi.advanceTimersByTimeAsync(1000)

      // The stale one must not resolve `ok`, or a pooled overlay would paint the
      // previous capture's text over the new one.
      expect(await stale).toEqual({ status: 'rejected' })
      expect(await fresh).toEqual({ status: 'ok', lines: [] })
    })
  })

  describe('keyboard focus', () => {
    it('focuses a hovered overlay without resetting the other display selection', async () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      await service.startCapture()
      service.markOverlayActive('overlay-0-0')

      service.focusOverlay('overlay-1920-0')

      // Hovering must only redirect the keyboard: routing it through
      // markOverlayActive would wipe the selection the user is still building.
      expect(fakeWindow('overlay-1920-0').show).toHaveBeenCalled()
      expect(resetOverlayTargets()).toEqual([])
      expect(service.isActiveOverlay('overlay-0-0')).toBe(true)
    })

    it('ignores a focus request from a window outside the session', async () => {
      singleDisplaySetup()
      await service.startCapture()

      service.focusOverlay('some-other-window')

      expect(fakeWindow('overlay-0-0').show).not.toHaveBeenCalled()
    })
  })

  describe('pool', () => {
    it('releases the warm overlay windows when the feature is switched off', () => {
      const subscriber = container.preferenceService.subscribeChange.mock.calls.at(-1)?.[1]

      subscriber?.(false)

      expect(container.windowManager.suspendPool).toHaveBeenCalledWith(WindowType.Screenshot)
    })

    it('makes the pool usable again when the feature is switched back on', () => {
      // Positive control: an implementation that suspends unconditionally passes the
      // test above, and every later capture would then pay a cold window creation.
      const subscriber = container.preferenceService.subscribeChange.mock.calls.at(-1)?.[1]
      subscriber?.(false)
      container.windowManager.resumePool.mockClear()

      subscriber?.(true)

      expect(container.windowManager.resumePool).toHaveBeenCalledWith(WindowType.Screenshot)
      expect(container.windowManager.suspendPool).toHaveBeenCalledTimes(1)
    })
  })

  describe('permission warm-up', () => {
    const subscribeChange = () => container.preferenceService.subscribeChange.mock.calls.at(-1)?.[1]

    it('leaves the native backend alone when the feature is switched off', async () => {
      subscribeChange()?.(false)
      await vi.runAllTimersAsync()

      expect(capture.listMonitors).not.toHaveBeenCalled()
    })
  })

  describe('capture failure presentation', () => {
    const failureStack = 'OverlayOpenError: overlay open failed\n    at WindowManager.open (overlay.ts:12)'

    const twoDisplaySetup = () => {
      electron.displays = [makeDisplay(1, 0, 0), makeDisplay(2, 1920, 0)]
      electron.cursorDisplay = electron.displays[0]
      capture.captureAllMonitors.mockReturnValue(
        new Map([
          [1, makeCapture()],
          [2, makeCapture()]
        ])
      )
      capture.listMonitors.mockReturnValue([
        { id: 1, name: 'M1', x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: true },
        { id: 2, name: 'M2', x: 1920, y: 0, width: 1920, height: 1080, scaleFactor: 1, isPrimary: false }
      ])
    }

    /** Opens the first display, then throws the original capture error on the second. */
    const failOnSecondOverlayOpen = () => {
      const openOverlay = container.windowManager.open.getMockImplementation()
      if (!openOverlay) throw new Error('missing overlay open mock')
      const error = new Error('overlay open failed')
      error.name = 'OverlayOpenError'
      error.stack = failureStack
      let opened = 0
      container.windowManager.open.mockImplementation((type: string, args: { options: { x: number } }) => {
        opened += 1
        if (opened === 2) throw error
        return openOverlay(type, args)
      })
      return {
        error,
        restore() {
          container.windowManager.open.mockImplementation(openOverlay)
        }
      }
    }

    const deliveredContext = () => {
      const call = handoff.deliverToReadyMain.mock.calls.find(([channel]) => channel === 'app.error.open')
      const payload = call?.[1]
      if (!isAppErrorContext(payload)) throw new Error('missing context delivered on app.error.open')
      return payload
    }

    it('hands the original capture fault to a ready main window and leaves the next capture free', async () => {
      twoDisplaySetup()
      handoff.deliverToReadyMain.mockReturnValue(true)
      const failingOpen = failOnSecondOverlayOpen()

      try {
        await service.startCapture()

        // The shortcut already failed in front of the user. The main window's existing
        // fault flow is what offers analysis, report, and update — not another OK box.
        expect(handoff.deliverToReadyMain).toHaveBeenCalledTimes(1)
        expect(deliveredContext()).toEqual({
          id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
          occurredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
          source: 'screenshot',
          operation: 'screenshot.capture',
          message: 'overlay open failed',
          name: 'OverlayOpenError',
          stack: failureStack
        })
        expect(deliveredContext()).not.toHaveProperty('params')
        expect(handoff.showSupportedMessageBox).not.toHaveBeenCalled()
        expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
        expect(container.windowManager.close).toHaveBeenCalledWith('overlay-0-0')
        expect(container.mediaEntries.size).toBe(0)
        expect(service.isSessionOverlay('overlay-0-0')).toBe(false)
      } finally {
        failingOpen.restore()
      }

      await service.startCapture()

      expect(container.openCalls).toHaveLength(3)
      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)
      expect(service.isSessionOverlay('overlay-1920-0')).toBe(true)
      expect(handoff.showSupportedMessageBox).not.toHaveBeenCalled()
    })

    it.each([
      ['is not ready', false],
      ['throws', true]
    ])('keeps the original cause on the supported native dialog when main %s', async (_label, handoffThrows) => {
      twoDisplaySetup()
      if (handoffThrows) {
        handoff.deliverToReadyMain.mockImplementation(() => {
          throw new Error('main window handoff exploded')
        })
      } else {
        handoff.deliverToReadyMain.mockReturnValue(false)
      }
      const failingOpen = failOnSecondOverlayOpen()

      try {
        await service.startCapture()

        expect(deliveredContext()).toMatchObject({
          source: 'screenshot',
          operation: 'screenshot.capture',
          message: 'overlay open failed',
          name: 'OverlayOpenError',
          stack: failureStack
        })
        expect(handoff.showSupportedMessageBox).toHaveBeenCalledTimes(1)
        expect(handoff.showSupportedMessageBox).toHaveBeenCalledWith({
          language: 'zh-CN',
          box: {
            type: 'error',
            title: 'zh-CN:dialog.screenshot_failed.title',
            message: 'zh-CN:dialog.screenshot_failed.message',
            buttons: ['zh-CN:dialog.screenshot_failed.ok'],
            defaultId: 0
          },
          technicalDetail: `OverlayOpenError\noverlay open failed\n${failureStack}`
        })
        const copied = handoff.showSupportedMessageBox.mock.calls[0]?.[0]?.technicalDetail
        if (!copied) throw new Error('missing technical detail')
        expect(copied).not.toContain('main window handoff exploded')
        // Copy, feedback, releases, and the analysis-unavailable line belong to the
        // supported dialog. A bare OK box would have called Electron directly.
        expect(electron.dialog.showMessageBox).not.toHaveBeenCalled()
        expect(container.windowManager.close).toHaveBeenCalledWith('overlay-0-0')
        expect(container.mediaEntries.size).toBe(0)
        expect(service.isSessionOverlay('overlay-0-0')).toBe(false)
      } finally {
        failingOpen.restore()
      }

      await service.startCapture()

      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)
      expect(service.isSessionOverlay('overlay-1920-0')).toBe(true)
    })

    it('copies a non-Error capture failure without inventing a name or stack', async () => {
      singleDisplaySetup()
      capture.captureAllMonitors.mockImplementation(() => {
        throw 'wayland: no portal'
      })

      await service.startCapture()

      expect(deliveredContext()).toMatchObject({
        source: 'screenshot',
        operation: 'screenshot.capture',
        message: 'wayland: no portal'
      })
      expect(deliveredContext().name).toBeUndefined()
      expect(deliveredContext().stack).toBeUndefined()
      expect(deliveredContext()).not.toHaveProperty('params')
      expect(handoff.showSupportedMessageBox).toHaveBeenCalledWith({
        language: 'zh-CN',
        box: {
          type: 'error',
          title: 'zh-CN:dialog.screenshot_failed.title',
          message: 'zh-CN:dialog.screenshot_failed.message',
          buttons: ['zh-CN:dialog.screenshot_failed.ok'],
          defaultId: 0
        },
        technicalDetail: 'wayland: no portal'
      })

      capture.captureAllMonitors.mockReturnValue(new Map([[1, makeCapture()]]))
      await service.startCapture()
      expect(container.openCalls).toHaveLength(1)
      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)
    })
  })

  describe('overlay renderer failure', () => {
    const fault = {
      id: '00000000-0000-4000-8000-000000000000',
      occurredAt: '2026-01-01T00:00:00.000Z',
      source: 'screenshotWindow',
      operation: 'react.render',
      message: 'overlay boom',
      name: 'TypeError'
    } as const

    const startWithHiddenSource = async () => {
      singleDisplaySetup()
      const source = createFakeWindow()
      container.windows.set('chat', source)
      await service.startCapture('chat')
      expect(source.hide).toHaveBeenCalled()
      return source
    }

    it('restores the source before raising main, so the restored window cannot cover the notice', async () => {
      const source = await startWithHiddenSource()
      handoff.deliverToReadyMain.mockReturnValue(true)

      await service.failFromOverlay('overlay-0-0', fault)

      expect(handoff.deliverToReadyMain).toHaveBeenCalledWith('app.error.open', fault)
      expect(source.show.mock.invocationCallOrder[0]).toBeLessThan(
        handoff.deliverToReadyMain.mock.invocationCallOrder[0]
      )
      expect(service.isSessionOverlay('overlay-0-0')).toBe(false)
      expect(handoff.showSupportedMessageBox).not.toHaveBeenCalled()
    })

    it('presents the native fallback itself, after every overlay is closed, when main is unavailable', async () => {
      await startWithHiddenSource()

      await service.failFromOverlay('overlay-0-0', fault)

      expect(handoff.showSupportedMessageBox).toHaveBeenCalledWith(
        expect.objectContaining({ technicalDetail: 'TypeError\noverlay boom' })
      )
      expect(container.windowManager.close.mock.invocationCallOrder[0]).toBeLessThan(
        handoff.showSupportedMessageBox.mock.invocationCallOrder[0]
      )
    })

    it('leaves the live session alone when the failing window is not one of its overlays', async () => {
      await startWithHiddenSource()

      await service.failFromOverlay('idle-pooled-overlay', fault)

      expect(service.isSessionOverlay('overlay-0-0')).toBe(true)
      expect(handoff.showSupportedMessageBox).toHaveBeenCalledOnce()
    })
  })
})

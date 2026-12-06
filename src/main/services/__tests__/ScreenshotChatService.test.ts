import { MockApplicationUtils } from '@test-mocks/main/application'
import type { BrowserWindow as ElectronBrowserWindow } from 'electron'
import { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { MediaKind } from '@main/services/mediaProtocol'
import type { ScreenshotChatEventSchemas } from '@shared/ipc/schemas/screenshotChat'

import { ScreenshotChatService } from '../ScreenshotChatService'

describe('ScreenshotChatService', () => {
  type StartCapture = ReturnType<typeof application.get<'ScreenshotOverlayService'>>['startCapture']
  const chatWindow = {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn()
  } as unknown as ElectronBrowserWindow
  const popup = {} as ElectronBrowserWindow
  const overlay = { startCapture: vi.fn<StartCapture>().mockResolvedValue(undefined) }
  const media = { store: vi.fn(() => 'media-id'), getUrl: vi.fn(() => 'media://screenshot'), remove: vi.fn() }
  const screenshot = { pngBytes: Buffer.from('png-bytes'), text: '' }
  const send = () => vi.mocked(application.get('IpcApiService').send)
  const payload = () => send().mock.lastCall?.[2] as ScreenshotChatEventSchemas['chat.screenshot.attachment']
  let focused: ElectronBrowserWindow | null
  let svc: ScreenshotChatService

  const wm = () =>
    application.get('WindowManager') as unknown as {
      getWindow: ReturnType<typeof vi.fn>
      getWindowId: ReturnType<typeof vi.fn>
      onWindowReleasedToPool: ReturnType<typeof vi.fn>
      onWindowDestroyed: ReturnType<typeof vi.fn>
    }

  beforeEach(async () => {
    vi.clearAllMocks()
    BaseService.resetInstances()
    MockApplicationUtils.setService('ScreenshotOverlayService', overlay)
    MockApplicationUtils.setService('MediaProtocolService', media)
    vi.mocked(chatWindow.isDestroyed).mockReturnValue(false)
    focused = chatWindow
    Object.assign(BrowserWindow, { getFocusedWindow: vi.fn(() => focused) })
    wm().getWindow.mockImplementation((id: string) => (id === 'chat' ? chatWindow : undefined))
    wm().getWindowId.mockImplementation((window: unknown) =>
      window === chatWindow ? 'chat' : window === popup ? 'popup' : undefined
    )
    svc = new ScreenshotChatService()
    await svc._doInit()
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  it('delivers a capture taken from another app to the chat window that was last in front', async () => {
    svc.setTarget('chat', 'topic-1')
    focused = null

    await svc.startCapture()

    expect(overlay.startCapture).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ submit: expect.any(Function) })
    )
  })

  it('stops delivering to a chat window once it is closed back into the pool', async () => {
    svc.setTarget('chat', 'topic-1')
    focused = null
    const onReleased = wm().onWindowReleasedToPool.mock.calls[0]?.[0] as (managed: { id: string }) => void

    onReleased({ id: 'chat' })
    await svc.startCapture()

    expect(overlay.startCapture).toHaveBeenCalledWith(undefined)
  })
  it('uses one attachment and ACK path for a web page PNG and a pop-out region capture', async () => {
    svc.setTarget('chat', 'scope-a', 'agent-session:a')
    svc.registerCaptureOriginResolver((id) =>
      id === 'popup' ? { windowId: 'chat', conversationKey: 'agent-session:a' } : undefined
    )

    const sending = svc.deliverPngToTarget('chat', 'agent-session:a', screenshot.pngBytes, '', {
      focusTargetWindow: false
    })
    const first = payload()
    expect(send()).toHaveBeenLastCalledWith(
      'chat',
      'chat.screenshot.attachment',
      expect.objectContaining({
        scopeKey: 'scope-a',
        imageUrl: 'media://screenshot',
        size: screenshot.pngBytes.length
      })
    )
    svc.receiveResult('other-window', first.deliveryId, true)
    expect(media.remove).not.toHaveBeenCalled()
    svc.receiveResult('chat', first.deliveryId, true)
    await expect(sending).resolves.toBe(true)
    expect(chatWindow.focus).not.toHaveBeenCalled()

    focused = popup
    await svc.startCapture()
    const [hiddenWindowId, consumer] = overlay.startCapture.mock.lastCall!
    expect(hiddenWindowId).toBeUndefined()
    const submitting = consumer!.submit(screenshot)
    expect(payload()).toMatchObject({ scopeKey: first.scopeKey, size: first.size })
    svc.receiveResult('chat', payload().deliveryId, true)
    await submitting
    expect(media.store).toHaveBeenCalledTimes(2)
    expect(media.remove).toHaveBeenCalledTimes(2)
    expect(media.remove).toHaveBeenLastCalledWith(MediaKind.Image, 'media-id')
    expect(chatWindow.focus).toHaveBeenCalledOnce()
  })

  it('uses a bare overlay for an inactive origin even when another chat is the last target', async () => {
    svc.setTarget('chat', 'scope-b', 'topic-b')
    const unregister = svc.registerCaptureOriginResolver(() => ({ windowId: 'chat', conversationKey: 'topic-a' }))
    await svc.startCapture('popup')
    expect(overlay.startCapture).toHaveBeenLastCalledWith(undefined)
    expect(media.store).not.toHaveBeenCalled()
    unregister()
    await svc.startCapture('popup')
    expect(overlay.startCapture).toHaveBeenLastCalledWith('popup')
  })

  it('checks the originally selected conversation again when a region capture is submitted', async () => {
    svc.setTarget('chat', 'scope-a', 'topic-a')
    svc.registerCaptureOriginResolver(() => ({ windowId: 'chat', conversationKey: 'topic-a' }))
    await svc.startCapture('popup')
    const consumer = overlay.startCapture.mock.lastCall?.[1]
    svc.setTarget('chat', 'scope-b', 'topic-b')
    await expect(consumer!.submit(screenshot)).rejects.toThrow('no longer available')
    await expect(svc.deliverPngToTarget('chat', 'topic-a', screenshot.pngBytes, '')).resolves.toBe(false)
    expect(media.store).not.toHaveBeenCalled()
    expect(send()).not.toHaveBeenCalled()
  })

  it.each(['switch', 'close'])(
    'releases a pending PNG once when the source conversation changes by %s',
    async (change) => {
      svc.setTarget('chat', 'scope-a', 'topic-a')
      const sending = svc.deliverPngToTarget('chat', 'topic-a', screenshot.pngBytes, '')
      const rejected = expect(sending).rejects.toThrow('could not accept')
      if (change === 'switch') svc.setTarget('chat', 'scope-b', 'topic-b')
      else wm().onWindowDestroyed.mock.lastCall![0]({ id: 'chat' })
      await rejected
      svc.receiveResult('chat', payload().deliveryId, true)
      expect(media.remove).toHaveBeenCalledOnce()
      expect(send()).toHaveBeenCalledOnce()
      expect(chatWindow.focus).not.toHaveBeenCalled()
    }
  )

  it('releases a toolbar screenshot when the 10-second ACK deadline expires', async () => {
    vi.useFakeTimers()
    try {
      svc.setTarget('chat', 'scope-a', 'topic-a')
      const sending = svc.deliverPngToTarget('chat', 'topic-a', screenshot.pngBytes, '')
      const rejected = expect(sending).rejects.toThrow('not been confirmed')
      await vi.advanceTimersByTimeAsync(9999)
      expect(media.remove).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await rejected
      expect(media.remove).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })
})

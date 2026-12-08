import { randomUUID } from 'node:crypto'

import dayjs from 'dayjs'
import { app, BrowserWindow } from 'electron'

import { application } from '@application'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { MediaKind } from '@main/services/mediaProtocol'
import type { ScreenshotChatEventSchemas } from '@shared/ipc/schemas/screenshotChat'
import type { WindowId } from '@shared/ipc/types'
import type { ScreenshotResultData } from '@shared/types/screenshot'

interface CaptureOrigin {
  windowId: WindowId
  conversationKey: string
}

type CaptureOriginResolver = (sourceWindowId: WindowId) => CaptureOrigin | undefined

interface Delivery {
  windowId: WindowId
  mediaId: string
  bytes: Uint8Array
  conversationKey?: string
  payload: ScreenshotChatEventSchemas['chat.screenshot.attachment']
  outcome?: boolean
  settle?: (accepted: boolean) => void
}

/** Coordinates screenshot delivery; the capture service knows only its result consumer. */
@Injectable('ScreenshotChatService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['ScreenshotOverlayService', 'WindowManager', 'MediaProtocolService'])
export class ScreenshotChatService extends BaseService {
  private targets = new Map<WindowId, { scopeKey: string; conversationKey?: string }>()
  private captureOriginResolver?: CaptureOriginResolver
  private lastWindowId: WindowId | null = null
  private deliveries = new Map<string, Delivery>()

  protected onInit(): void {
    const rememberWindow = (_event: Electron.Event, window: BrowserWindow) => {
      const id = application.get('WindowManager').getWindowId(window)
      if (id && this.targets.has(id)) this.lastWindowId = id
    }
    const manager = application.get('WindowManager')
    this.registerDisposable(manager.onWindowDestroyed(({ id }) => this.forgetWindow(id)))
    // A pooled window keeps its renderer, and so its registered target, until its next open.
    this.registerDisposable(manager.onWindowReleasedToPool(({ id }) => this.forgetWindow(id)))
    app.on('browser-window-focus', rememberWindow)
    this.registerDisposable(() => app.removeListener('browser-window-focus', rememberWindow))
  }

  protected onDestroy(): void {
    for (const delivery of this.deliveries.values()) this.release(delivery)
    this.targets.clear()
  }

  setTarget(windowId: WindowId, scopeKey: string | null, conversationKey?: string | null): void {
    if (scopeKey === null) this.targets.delete(windowId)
    else {
      this.targets.set(windowId, { scopeKey, conversationKey: conversationKey ?? undefined })
      const focused = BrowserWindow.getFocusedWindow()
      if (focused && application.get('WindowManager').getWindowId(focused) === windowId) this.lastWindowId = windowId
    }
    for (const delivery of this.deliveries.values()) {
      if (
        delivery.windowId === windowId &&
        delivery.conversationKey !== undefined &&
        (delivery.conversationKey !== conversationKey || delivery.payload.scopeKey !== scopeKey)
      ) {
        delivery.outcome = false
        this.release(delivery)
      }
    }
  }

  registerCaptureOriginResolver(resolver: CaptureOriginResolver): () => void {
    this.captureOriginResolver = resolver
    return () => {
      if (this.captureOriginResolver === resolver) this.captureOriginResolver = undefined
    }
  }

  hasMatchingTarget(windowId: WindowId, conversationKey: string): boolean {
    const window = application.get('WindowManager').getWindow(windowId)
    const target = this.targets.get(windowId)
    return !!window && !window.isDestroyed() && !!target?.scopeKey && target.conversationKey === conversationKey
  }

  async deliverPngToTarget(
    windowId: WindowId,
    conversationKey: string,
    pngBytes: Uint8Array,
    text: string,
    options?: { focusTargetWindow?: boolean }
  ): Promise<boolean> {
    if (!this.hasMatchingTarget(windowId, conversationKey)) return false
    const consumer = this.createDeliveryConsumer(windowId, this.targets.get(windowId)!.scopeKey, {
      conversationKey,
      focusTargetWindow: options?.focusTargetWindow
    })
    try {
      await consumer.submit({ pngBytes, text })
      return true
    } finally {
      consumer.dispose()
    }
  }

  async startCapture(sourceWindowId?: WindowId): Promise<void> {
    const manager = application.get('WindowManager')
    const focused = BrowserWindow.getFocusedWindow()
    const activeWindowId = sourceWindowId ?? (focused ? manager.getWindowId(focused) : undefined)
    const origin = activeWindowId ? this.captureOriginResolver?.(activeWindowId) : undefined
    const overlay = application.get('ScreenshotOverlayService')
    if (origin) {
      const target = this.targets.get(origin.windowId)
      if (!target || !this.hasMatchingTarget(origin.windowId, origin.conversationKey)) {
        await overlay.startCapture(undefined)
        return
      }
      await overlay.startCapture(undefined, this.createDeliveryConsumer(origin.windowId, target.scopeKey, origin))
      return
    }

    const windowId = activeWindowId ?? (focused ? undefined : this.lastWindowId)
    const window = windowId && manager.getWindow(windowId)
    const target = windowId && this.targets.get(windowId)
    if (!windowId || !window || window.isDestroyed() || !target || !target.scopeKey) {
      await overlay.startCapture(sourceWindowId)
      return
    }
    await overlay.startCapture(sourceWindowId, this.createDeliveryConsumer(windowId, target.scopeKey))
  }

  private createDeliveryConsumer(
    windowId: WindowId,
    scopeKey: string,
    options?: { conversationKey?: string; focusTargetWindow?: boolean }
  ) {
    const window = application.get('WindowManager').getWindow(windowId)
    let delivery: Delivery | undefined
    return {
      submit: async (result: Pick<ScreenshotResultData, 'pngBytes'> & { text: string }) => {
        const target = this.targets.get(windowId)
        const matchesScope = target?.scopeKey === scopeKey
        if (
          !window ||
          window.isDestroyed() ||
          (options?.conversationKey !== undefined
            ? !matchesScope || target?.conversationKey !== options.conversationKey
            : !delivery && !matchesScope)
        ) {
          if (delivery) this.release(delivery)
          delivery = undefined
          throw new Error('The capture chat is no longer available')
        }

        if (delivery?.outcome === false) {
          this.release(delivery)
          delivery = undefined
        }
        if (delivery?.settle) throw new Error('Screenshot delivery is already pending')
        if (
          delivery &&
          (delivery.payload.text !== result.text || !Buffer.from(delivery.bytes).equals(result.pngBytes))
        ) {
          throw new Error('Retry the original screenshot while its delivery is unconfirmed')
        }
        if (!delivery) {
          delivery = this.createDelivery(windowId, scopeKey, result.pngBytes, result.text, options?.conversationKey)
        }
        const current = delivery
        const accepted = current.outcome ?? (await this.awaitDelivery(current))
        this.release(current)
        delivery = undefined
        if (!accepted) throw new Error('The chat could not accept the complete screenshot and message')
        if (options?.focusTargetWindow !== false && !window.isDestroyed()) {
          if (window.isMinimized()) window.restore()
          window.show()
          window.focus()
        }
      },
      dispose: () => {
        if (delivery) this.release(delivery)
        delivery = undefined
      }
    }
  }

  private createDelivery(
    windowId: WindowId,
    scopeKey: string,
    pngBytes: Uint8Array,
    text: string,
    conversationKey?: string
  ): Delivery {
    const media = application.get('MediaProtocolService')
    const bytes = Buffer.from(pngBytes)
    const mediaId = media.store(MediaKind.Image, bytes, 'image/png')
    const delivery: Delivery = {
      windowId,
      mediaId,
      bytes,
      conversationKey,
      payload: {
        deliveryId: randomUUID(),
        imageUrl: media.getUrl(MediaKind.Image, mediaId),
        name: `screenshot_${dayjs().format('YYYYMMDD_HHmmss')}.png`,
        size: bytes.byteLength,
        text,
        scopeKey
      }
    }
    this.deliveries.set(delivery.payload.deliveryId, delivery)
    return delivery
  }

  private awaitDelivery(delivery: Delivery): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        delivery.settle = undefined
        reject(new Error('Screenshot delivery has not been confirmed; retry without changing the content'))
      }, 10000)
      delivery.settle = (accepted) => {
        clearTimeout(timer)
        delivery.settle = undefined
        resolve(accepted)
      }
      try {
        application.get('IpcApiService').send(delivery.windowId, 'chat.screenshot.attachment', delivery.payload)
      } catch (error) {
        clearTimeout(timer)
        delivery.settle = undefined
        delivery.outcome = false
        this.release(delivery)
        reject(error)
      }
    })
  }

  receiveResult(windowId: WindowId, deliveryId: string, accepted: boolean): void {
    const delivery = this.deliveries.get(deliveryId)
    if (!delivery || delivery.windowId !== windowId) return
    // The receiver owns a Blob before accepting, so release never invalidates its draft.
    delivery.outcome = accepted
    if (delivery.settle) delivery.settle(accepted)
    else this.release(delivery)
  }

  private forgetWindow(windowId: WindowId): void {
    this.targets.delete(windowId)
    if (this.lastWindowId === windowId) this.lastWindowId = null
    for (const delivery of this.deliveries.values()) {
      if (delivery.windowId === windowId) {
        delivery.outcome = false
        this.release(delivery)
      }
    }
  }

  private release(delivery: Delivery): void {
    if (!this.deliveries.delete(delivery.payload.deliveryId)) return
    delivery.settle?.(false)
    application.get('MediaProtocolService').remove(MediaKind.Image, delivery.mediaId)
  }
}

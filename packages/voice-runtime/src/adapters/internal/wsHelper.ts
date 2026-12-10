import { VoiceRuntimeError } from '../../contracts/errors'
import type { WebSocketFactory, WebSocketLike, WebSocketMessageEventLike } from '../../contracts/sessions'
import type { VoiceVendorId } from '../../contracts/vendors'

export function resolveWebSocketFactory(factory?: WebSocketFactory): WebSocketFactory {
  if (!factory) throw new VoiceRuntimeError('unsupported', 'Authenticated voice connections require createWebSocket.')
  return factory
}

// About 250–500 ms at 16–24 kHz. Drop stale microphone input before encoding, never control messages.
export function canSendAudio(socket: WebSocketLike): boolean {
  return socket.readyState === 1 && socket.bufferedAmount < 16 * 1024
}

export function normalizeWsBinaryData(data: WebSocketMessageEventLike['data']): Uint8Array | null {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return null
}

export async function openWebSocket(ws: WebSocketLike, vendorId: VoiceVendorId, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    try {
      ws.close()
    } catch {
      // Ignore close error on already-aborted connect.
    }
    throw new VoiceRuntimeError('aborted', `${vendorId} WebSocket connection aborted.`, {
      vendorId
    })
  }
  if (ws.readyState === 1) return

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      ws.removeEventListener('open', onOpen)
      ws.removeEventListener('error', onError)
      ws.removeEventListener('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }
    const onOpen = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onError = (event: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new VoiceRuntimeError('network', `${vendorId} WebSocket failed to connect.`, {
          vendorId,
          cause: event
        })
      )
    }
    const onClose = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new VoiceRuntimeError('network', `${vendorId} WebSocket closed before opening.`, {
          vendorId
        })
      )
    }
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      try {
        ws.close()
      } catch {
        // Ignore close error on abort.
      }
      reject(
        new VoiceRuntimeError('aborted', `${vendorId} WebSocket connection aborted.`, {
          vendorId
        })
      )
    }

    ws.addEventListener('open', onOpen)
    ws.addEventListener('error', onError)
    ws.addEventListener('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function toWebSocketUrl(httpUrl: string): string {
  if (httpUrl.startsWith('https://')) return `wss://${httpUrl.slice(8)}`
  if (httpUrl.startsWith('http://')) return `ws://${httpUrl.slice(7)}`
  return httpUrl
}

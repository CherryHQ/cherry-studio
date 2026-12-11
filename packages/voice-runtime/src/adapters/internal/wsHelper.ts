import { VoiceRuntimeError } from '../../contracts/errors'
import type { WebSocketFactory, WebSocketLike, WebSocketMessageEventLike } from '../../contracts/sessions'
import type { VoiceVendorId } from '../../contracts/vendors'

export function resolveWebSocketFactory(factory?: WebSocketFactory): WebSocketFactory {
  if (factory) return factory
  const GlobalWebSocket = globalThis.WebSocket as
    | (new (url: string, protocols?: string | string[] | { headers?: Record<string, string> }) => WebSocketLike)
    | undefined
  if (!GlobalWebSocket) {
    throw new VoiceRuntimeError('unsupported', 'WebSocket is unavailable in this runtime.')
  }
  return (url, options) => {
    if (options?.headers && Object.keys(options.headers).length > 0) {
      return new GlobalWebSocket(url, options)
    }
    return options?.protocols?.length ? new GlobalWebSocket(url, options.protocols) : new GlobalWebSocket(url)
  }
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

import type {
  WebSocketFactory,
  WebSocketLike,
  WebSocketListenerMap,
  WebSocketMessageEventLike
} from '../../contracts/sessions'

export class MockWebSocket implements WebSocketLike {
  bufferedAmount = 0
  readyState = 0
  binaryType = 'arraybuffer'
  readonly sent: Array<string | ArrayBuffer | Uint8Array> = []
  closedWith: { code?: number; reason?: string } | null = null
  private readonly listeners = new Map<keyof WebSocketListenerMap, Set<(...args: never[]) => void>>()

  constructor(
    readonly url: string,
    readonly options?: { readonly headers?: Record<string, string>; readonly protocols?: string[] }
  ) {}

  addEventListener<K extends keyof WebSocketListenerMap>(type: K, listener: WebSocketListenerMap[K]): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener<K extends keyof WebSocketListenerMap>(type: K, listener: WebSocketListenerMap[K]): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith = { code, reason }
    this.emit('close', { code, reason })
  }

  emitOpen(): void {
    this.readyState = 1
    this.emit('open')
  }

  emitMessage(data: string | ArrayBuffer | Uint8Array): void {
    const event: WebSocketMessageEventLike = { data }
    this.emit('message', event)
  }

  emitError(err: unknown): void {
    this.emit('error', err)
  }

  private emit<K extends keyof WebSocketListenerMap>(type: K, ...args: Parameters<WebSocketListenerMap[K]>): void {
    for (const listener of this.listeners.get(type) ?? []) {
      ;(listener as (...a: Parameters<WebSocketListenerMap[K]>) => void)(...args)
    }
  }
}

export function createMockWsFactory(): {
  readonly sockets: MockWebSocket[]
  readonly createWebSocket: WebSocketFactory
} {
  const sockets: MockWebSocket[] = []
  return {
    sockets,
    createWebSocket: (url, options) => {
      const ws = new MockWebSocket(url, options)
      sockets.push(ws)
      queueMicrotask(() => ws.emitOpen())
      return ws
    }
  }
}

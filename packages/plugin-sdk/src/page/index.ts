import { type ClientLink, createORPCClient } from '@orpc/client'
import type { AnyContractRouter, ContractRouterClient } from '@orpc/contract'

// Both host slots and isolated documents use the same contract client. Only the transport knows its caller.
export function createRpcClient<C extends AnyContractRouter>(
  invoke: (path: readonly string[], input: unknown, signal?: AbortSignal) => Promise<unknown>
): ContractRouterClient<C> {
  const link: ClientLink<Record<string, never>> = {
    call: (path, input, options) => invoke(path, input, options.signal)
  }
  return createORPCClient<ContractRouterClient<C>>(link)
}

export interface PageModel<T> {
  readonly route: string
  readonly locale: string
  readonly dark: boolean
  readonly data: T
  readonly previewLimit: number
  readonly cacheVersion: number
}

export class PageError extends Error {
  constructor(readonly reason: 'unavailable' | 'rejected' | 'cancelled' | 'failed') {
    super(reason)
    this.name = 'PageError'
  }
}

/** A new model retires the previous model's requests, including callbacks captured by an older render. */
export async function readPage<T>(signal?: AbortSignal) {
  const response = await fetch('/model', { cache: 'no-store', signal })
  if (!response.ok) throw new PageError('unavailable')
  const { modelId, ...model }: PageModel<T> & { modelId: string } = await response.json()
  async function send(endpoint: '/model' | '/intent' | '/refresh', intent: unknown, signal?: AbortSignal) {
    const result = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId, intent }),
      signal
    })
    if (!result.ok) throw new PageError('rejected')
    return result.status === 204 ? undefined : result.json()
  }
  function query<R = unknown>(input: unknown, signal?: AbortSignal): Promise<R> {
    return send('/model', input, signal)
  }
  async function propose<R = void>(intent: unknown, signal?: AbortSignal): Promise<R> {
    const reply = await send('/intent', intent, signal)
    if (reply.status !== 'done') throw new PageError(reply.status === 'cancelled' ? 'cancelled' : 'failed')
    return reply.data
  }
  /** Only the plugin server may choose which procedures a page can reach as queries or gesture-gated actions. */
  function client<C extends AnyContractRouter>(isQuery: (method: string) => boolean): ContractRouterClient<C> {
    return createRpcClient<C>((path, input, signal) => {
      const method = path.join('.')
      return (isQuery(method) ? query : propose)({ method, input }, signal)
    })
  }
  const listeners = new Set<() => void>()
  let current = model.cacheVersion
  let changes: EventSource | undefined

  function disconnect() {
    changes?.close()
    changes = undefined
  }

  function connect() {
    if (typeof document !== 'undefined' && document.hidden) return disconnect()
    if (changes || !listeners.size) return
    const source = new EventSource('/changes')
    changes = source
    source.onmessage = ({ data }) => {
      const next = Number(data)
      if (source !== changes || !Number.isSafeInteger(next) || next <= current) return
      current = next
      for (const notify of listeners) notify()
    }
  }

  function reconnect() {
    disconnect()
    connect()
  }

  /** One stream for a visible document. Closing it releases the Server's active reads. */
  function onInvalidate(listener: () => void) {
    listeners.add(listener)
    if (listeners.size === 1) {
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', connect)
      if (typeof window !== 'undefined') window.addEventListener('online', reconnect)
      connect()
    }
    return () => {
      listeners.delete(listener)
      if (!listeners.size) {
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', connect)
        if (typeof window !== 'undefined') window.removeEventListener('online', reconnect)
        disconnect()
      }
    }
  }
  function onRefreshClick(focus?: string) {
    // The host accepts one request per guest input. A retired or busy model cannot be refreshed.
    return send('/refresh', focus ?? null).catch(() => undefined)
  }
  return { ...model, query, propose, client, onInvalidate, onRefreshClick }
}

export type PluginPage<T> = Awaited<ReturnType<typeof readPage<T>>>

import { type Disposable, DisposableStore, PluginError, PluginErrorCode, toDisposable } from '@cherrystudio/plugin-sdk'
import {
  type AnyRouter,
  type CallContext,
  type HookHandler,
  type HookMode,
  type HookToken,
  ORPCError,
  PluginRpcRouterRegistry,
  type ServerPluginContext,
  type ServerPluginLogger
} from '@cherrystudio/plugin-sdk/server'

import { type PortRpcClient, PortRpcError } from './portRpc'
import { STDIO_RPC_METHODS } from './protocol'

export interface AsyncPluginCacheHandle {
  get<T = unknown>(key: string): Promise<T | undefined>
  set<T>(key: string, value: T, opts?: { readonly ttlMs?: number }): Promise<void>
  delete(key: string): Promise<void>
  clear(): Promise<void>
}

export interface RemotePluginStoredRecord<T = unknown> {
  readonly value: T
  readonly revision: number
  readonly updatedAt: number
}

export interface RemotePluginStorageHandle {
  readonly kv: {
    get<T = unknown>(key: string): Promise<RemotePluginStoredRecord<T> | undefined>
    set<T>(key: string, value: T): Promise<{ readonly revision: number }>
    delete(key: string): Promise<void>
    list(prefix?: string): Promise<readonly { readonly key: string; readonly record: RemotePluginStoredRecord }[]>
  }
  readonly entity: {
    get<T = unknown>(
      entityType: string,
      entityId: string,
      namespace: string,
      key: string
    ): Promise<RemotePluginStoredRecord<T> | undefined>
    set<T>(
      entityType: string,
      entityId: string,
      namespace: string,
      key: string,
      value: T
    ): Promise<{ readonly revision: number }>
    delete(entityType: string, entityId: string, namespace: string, key: string): Promise<void>
    listByEntity(
      entityType: string,
      entityId: string,
      namespace?: string
    ): Promise<
      readonly { readonly namespace: string; readonly key: string; readonly record: RemotePluginStoredRecord }[]
    >
    listByEntities(
      entityType: string,
      entityIds: readonly string[],
      namespace: string,
      key?: string
    ): Promise<Readonly<Record<string, readonly { readonly key: string; readonly record: RemotePluginStoredRecord }[]>>>
  }
  batch(ops: readonly Record<string, unknown>[]): Promise<void>
}

export interface RemoteFetchInit extends RequestInit {
  readonly connectionId?: string
  readonly stream?: boolean
}

export interface RemotePluginNetworkHandle {
  fetch(input: string | URL | Request, init?: RemoteFetchInit): Promise<Response>
  stream(input: string | URL | Request, init?: RemoteFetchInit): Promise<Response>
}

export interface RemoteServerPluginContext extends Omit<
  ServerPluginContext,
  'memoryCache' | 'persistCache' | 'storage' | 'secrets' | 'paths'
> {
  readonly memoryCache: AsyncPluginCacheHandle
  readonly persistCache: AsyncPluginCacheHandle
  readonly storage: RemotePluginStorageHandle
  readonly network: RemotePluginNetworkHandle
}

export interface RemotePluginContextRuntime {
  readonly context: RemoteServerPluginContext
  readonly rpcRouters: PluginRpcRouterRegistry
  readonly hookMap: Map<string, HookHandler<unknown, unknown>[]>
  readonly fetchShim: (input: string | URL | Request, init?: RemoteFetchInit) => Promise<Response>
  getHookTokenIds(): string[]
  isDisposed(): boolean
  dispose(): Promise<void>
}

interface NetworkFetchPayload {
  readonly status: number
  readonly statusText?: string
  readonly headers?: Record<string, string> | [string, string][]
  readonly bodyEncoding?: 'utf8' | 'base64'
  readonly body?: Uint8Array | string | null
}

function toPluginError(err: unknown, signal?: AbortSignal): PluginError {
  if (err instanceof PluginError) return err
  if (err instanceof PortRpcError) {
    return new PluginError(String(err.code), err.message, {
      outcome: err.outcome,
      data: err.data
    })
  }
  if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
    return new PluginError(PluginErrorCode.CANCELLED, 'Plugin operation was cancelled', {
      outcome: 'unknown'
    })
  }
  if (err instanceof ORPCError) {
    const code =
      err.code === 'BAD_REQUEST' || err.code === 'INPUT_VALIDATION_FAILED' ? PluginErrorCode.INVALID_ARGUMENT : err.code
    return new PluginError(code, err.message, {
      outcome: 'response-received',
      data: err.data
    })
  }
  if (err instanceof Error) {
    return new PluginError(PluginErrorCode.INTERNAL, err.message, {
      outcome: 'response-received'
    })
  }
  return new PluginError(PluginErrorCode.INTERNAL, String(err), {
    outcome: 'response-received'
  })
}

export function normalizeWorkerError(err: unknown, signal?: AbortSignal): PluginError {
  return toPluginError(err, signal)
}

function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304
}

function serializeHeaders(input: HeadersInit | undefined, requestHeaders?: Headers): Record<string, string> {
  const merged = new Headers(requestHeaders)
  if (input !== undefined) {
    const override = new Headers(input)
    override.forEach((value, key) => {
      merged.set(key, value)
    })
  }
  const out: Record<string, string> = {}
  merged.forEach((value, key) => {
    out[key] = value
  })
  return out
}

async function serializeBody(
  body: BodyInit | null | undefined,
  requestInput: Request | undefined,
  method: string
): Promise<Uint8Array | string | undefined> {
  if (body === undefined) {
    if (requestInput && requestInput.body !== null && method !== 'GET' && method !== 'HEAD') {
      return new Uint8Array(await requestInput.arrayBuffer())
    }
    return undefined
  }
  if (body === null) return undefined
  if (typeof body === 'string') return body
  if (body instanceof Uint8Array) {
    if (body.byteOffset === 0 && body.byteLength === body.buffer.byteLength && body.buffer instanceof ArrayBuffer) {
      return body
    }
    return new Uint8Array(body)
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body)
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength))
  }
  if (body instanceof URLSearchParams) {
    return body.toString()
  }
  if (typeof (body as Blob).arrayBuffer === 'function') {
    return new Uint8Array(await (body as Blob).arrayBuffer())
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      total += value.byteLength
    }
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

function toUint8Array(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk)
  if (typeof chunk === 'object' && chunk !== null && 'data' in chunk) {
    const record = chunk as { readonly encoding?: unknown; readonly data: unknown }
    if (record.encoding === 'base64' && typeof record.data === 'string') {
      return new Uint8Array(Buffer.from(record.data, 'base64'))
    }
    return toUint8Array(record.data)
  }
  return new Uint8Array(0)
}

export function createRemotePluginContext(options: {
  readonly pluginId: string
  readonly generation: number
  readonly version: string
  readonly portRpc: PortRpcClient
}): RemotePluginContextRuntime {
  const { pluginId, generation, version, portRpc } = options
  const store = new DisposableStore()
  const asyncCleanups: Array<() => void | Promise<void>> = []
  const rpcRouters = new PluginRpcRouterRegistry()
  const hookMap = new Map<string, HookHandler<unknown, unknown>[]>()
  let draining = false
  let disposed = false

  const isRegisterBlocked = () => draining || disposed || portRpc.isDisposed
  const isStale = () => disposed || portRpc.isDisposed

  const assertActive = () => {
    if (isStale()) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin "${pluginId}" context is disposed`, {
        outcome: 'not-dispatched'
      })
    }
  }

  const callCapability = async <T>(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> => {
    assertActive()
    try {
      return (await portRpc.request(method, params, { signal })) as T
    } catch (err) {
      throw toPluginError(err, signal)
    }
  }

  const logger: ServerPluginLogger = {
    debug(message, meta) {
      if (isStale()) return
      portRpc.notify(STDIO_RPC_METHODS.PLUGIN_LOG, {
        level: 'debug',
        message,
        ...(meta !== undefined ? { meta } : {})
      })
    },
    info(message, meta) {
      if (isStale()) return
      portRpc.notify(STDIO_RPC_METHODS.PLUGIN_LOG, {
        level: 'info',
        message,
        ...(meta !== undefined ? { meta } : {})
      })
    },
    warn(message, meta) {
      if (isStale()) return
      portRpc.notify(STDIO_RPC_METHODS.PLUGIN_LOG, {
        level: 'warn',
        message,
        ...(meta !== undefined ? { meta } : {})
      })
    },
    error(message, err, meta) {
      if (isStale()) return
      const serializedError =
        err instanceof Error
          ? { name: err.name, message: err.message, ...(err.stack ? { stack: err.stack } : {}) }
          : err !== undefined
            ? { name: 'Error', message: String(err) }
            : undefined
      portRpc.notify(STDIO_RPC_METHODS.PLUGIN_LOG, {
        level: 'error',
        message,
        ...(serializedError !== undefined ? { error: serializedError } : {}),
        ...(meta !== undefined ? { meta } : {})
      })
    }
  }

  const createCacheHandle = (tier: 'memory' | 'persist'): AsyncPluginCacheHandle => ({
    get: <T = unknown>(key: string) => callCapability<T | undefined>(STDIO_RPC_METHODS.CAP_CACHE_GET, { tier, key }),
    set: <T>(key: string, value: T, opts?: { readonly ttlMs?: number }) =>
      callCapability<void>(STDIO_RPC_METHODS.CAP_CACHE_SET, {
        tier,
        key,
        value,
        ...(opts?.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {})
      }),
    delete: (key: string) => callCapability<void>(STDIO_RPC_METHODS.CAP_CACHE_DELETE, { tier, key }),
    clear: () => callCapability<void>(STDIO_RPC_METHODS.CAP_CACHE_CLEAR, { tier })
  })

  const storage: RemotePluginStorageHandle = {
    kv: {
      get: <T = unknown>(key: string) =>
        callCapability<RemotePluginStoredRecord<T> | undefined>(STDIO_RPC_METHODS.CAP_STORAGE_KV_GET, { key }),
      set: <T>(key: string, value: T) =>
        callCapability<{ readonly revision: number }>(STDIO_RPC_METHODS.CAP_STORAGE_KV_SET, { key, value }),
      delete: (key: string) => callCapability<void>(STDIO_RPC_METHODS.CAP_STORAGE_KV_DELETE, { key }),
      list: (prefix?: string) =>
        callCapability<readonly { readonly key: string; readonly record: RemotePluginStoredRecord }[]>(
          STDIO_RPC_METHODS.CAP_STORAGE_KV_LIST,
          prefix !== undefined ? { prefix } : {}
        )
    },
    entity: {
      get: <T = unknown>(entityType: string, entityId: string, namespace: string, key: string) =>
        callCapability<RemotePluginStoredRecord<T> | undefined>(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_GET, {
          entityType,
          entityId,
          namespace,
          key
        }),
      set: <T>(entityType: string, entityId: string, namespace: string, key: string, value: T) =>
        callCapability<{ readonly revision: number }>(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_SET, {
          entityType,
          entityId,
          namespace,
          key,
          value
        }),
      delete: (entityType: string, entityId: string, namespace: string, key: string) =>
        callCapability<void>(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_DELETE, {
          entityType,
          entityId,
          namespace,
          key
        }),
      listByEntity: (entityType: string, entityId: string, namespace?: string) =>
        callCapability<
          readonly { readonly namespace: string; readonly key: string; readonly record: RemotePluginStoredRecord }[]
        >(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_LIST_BY_ENTITY, {
          entityType,
          entityId,
          ...(namespace !== undefined ? { namespace } : {})
        }),
      listByEntities: (entityType: string, entityIds: readonly string[], namespace: string, key?: string) =>
        callCapability<
          Readonly<Record<string, readonly { readonly key: string; readonly record: RemotePluginStoredRecord }[]>>
        >(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_LIST_BY_ENTITIES, {
          entityType,
          entityIds: [...entityIds],
          namespace,
          ...(key !== undefined ? { key } : {})
        })
    },
    batch: (ops: readonly Record<string, unknown>[]) =>
      callCapability<void>(STDIO_RPC_METHODS.CAP_STORAGE_BATCH, { ops: [...ops] })
  }

  const prepareFetchParams = async (input: string | URL | Request, init?: RemoteFetchInit) => {
    const requestInput = input instanceof Request ? input : undefined
    const url = requestInput ? requestInput.url : input instanceof URL ? input.toString() : String(input)
    const method = (init?.method ?? requestInput?.method ?? 'GET').toUpperCase()
    const headers = serializeHeaders(init?.headers, requestInput?.headers)
    const body = await serializeBody(init?.body, requestInput, method)
    const signal = init?.signal ?? requestInput?.signal
    const connectionId = init?.connectionId
    const params: Record<string, unknown> = {
      url,
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(connectionId !== undefined ? { connectionId } : {})
    }
    return { params, signal }
  }

  const network: RemotePluginNetworkHandle = {
    async fetch(input, init) {
      assertActive()
      const { params, signal } = await prepareFetchParams(input, init)
      const res = await callCapability<NetworkFetchPayload>(STDIO_RPC_METHODS.CAP_NETWORK_FETCH, params, signal)
      const bodyInit =
        isNullBodyStatus(res.status) || res.body === undefined || res.body === null
          ? null
          : res.body instanceof Uint8Array
            ? new Uint8Array(res.body)
            : res.bodyEncoding === 'base64' && typeof res.body === 'string'
              ? new Uint8Array(Buffer.from(res.body, 'base64'))
              : res.body
      return new Response(bodyInit, {
        status: res.status,
        statusText: res.statusText ?? '',
        headers: res.headers
      })
    },
    async stream(input, init) {
      assertActive()
      const { params, signal } = await prepareFetchParams(input, init)
      const stream = portRpc.requestStream(STDIO_RPC_METHODS.CAP_NETWORK_STREAM, params, { signal })
      const iter = stream[Symbol.asyncIterator]()
      let first: IteratorResult<unknown>
      try {
        first = await iter.next()
      } catch (err) {
        throw toPluginError(err, signal)
      }

      let status = 200
      let statusText = ''
      let headers: Record<string, string> | [string, string][] | undefined
      let bufferedFirstBody: Uint8Array | undefined

      if (!first.done && first.value !== null && typeof first.value === 'object') {
        const meta = first.value as Record<string, unknown>
        if (meta.type === 'headers') {
          if (typeof meta.status === 'number') status = meta.status
          if (typeof meta.statusText === 'string') statusText = meta.statusText
          if (meta.headers !== undefined) {
            headers = meta.headers as Record<string, string> | [string, string][]
          }
        } else {
          bufferedFirstBody = toUint8Array(first.value)
        }
      } else if (!first.done) {
        bufferedFirstBody = toUint8Array(first.value)
      }

      if (isNullBodyStatus(status)) {
        stream.cancel()
        return new Response(null, { status, statusText, headers })
      }

      const bodyStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (bufferedFirstBody !== undefined) {
            const chunk = bufferedFirstBody
            bufferedFirstBody = undefined
            if (chunk.byteLength > 0) {
              controller.enqueue(chunk)
              return
            }
          }
          try {
            const next = await iter.next()
            if (next.done) {
              await stream.done
              controller.close()
              return
            }
            const bytes = toUint8Array(next.value)
            if (bytes.byteLength > 0) {
              controller.enqueue(bytes)
            }
          } catch (err) {
            controller.error(toPluginError(err, signal))
          }
        },
        cancel() {
          stream.cancel()
        }
      })

      return new Response(bodyStream, { status, statusText, headers })
    }
  }

  const fetchShim = async (input: string | URL | Request, init?: RemoteFetchInit): Promise<Response> => {
    if (init?.stream) {
      return network.stream(input, init)
    }
    return network.fetch(input, init)
  }

  const context: RemoteServerPluginContext = {
    pluginId,
    version,
    logger,
    memoryCache: createCacheHandle('memory'),
    persistCache: createCacheHandle('persist'),
    storage,
    network,
    events: {
      emit: (event, payload, scope) => {
        if (isStale()) return
        portRpc.notify(STDIO_RPC_METHODS.PLUGIN_EVENT, {
          event,
          payload,
          ...(scope !== undefined ? { scope } : {})
        })
      }
    },
    hooks: {
      tap: <TInput, TOutput, TMode extends HookMode>(
        token: HookToken<TInput, TOutput, TMode>,
        handler: HookHandler<TInput, TOutput>
      ): Disposable => {
        if (isRegisterBlocked()) return toDisposable(() => {})
        const list = hookMap.get(token.id) ?? []
        const typedHandler = handler as HookHandler<unknown, unknown>
        list.push(typedHandler)
        hookMap.set(token.id, list)
        return store.add(
          toDisposable(() => {
            const current = hookMap.get(token.id)
            if (!current) return
            const next = current.filter((item) => item !== typedHandler)
            if (next.length > 0) hookMap.set(token.id, next)
            else hookMap.delete(token.id)
          })
        )
      }
    },
    registerRpcRouter: (router: AnyRouter): Disposable => {
      if (isRegisterBlocked()) return toDisposable(() => {})
      return store.add(rpcRouters.register(pluginId, generation, router))
    },
    registerProvider: (): Disposable => {
      throw new PluginError(
        PluginErrorCode.UNAVAILABLE,
        'registerProvider is not supported in Phase 1 sandboxed plugins',
        { outcome: 'not-dispatched' }
      )
    },
    getProviders: (): readonly never[] => {
      return []
    },
    onDispose: (cleanup: () => void | Promise<void>): Disposable => {
      if (isRegisterBlocked()) {
        void Promise.resolve()
          .then(() => cleanup())
          .catch(() => undefined)
        return toDisposable(() => {})
      }
      asyncCleanups.push(cleanup)
      return toDisposable(() => {
        const index = asyncCleanups.indexOf(cleanup)
        if (index >= 0) asyncCleanups.splice(index, 1)
      })
    }
  }

  return {
    context,
    rpcRouters,
    hookMap,
    fetchShim,
    getHookTokenIds: () => [...hookMap.keys()],
    isDisposed: () => disposed,
    async dispose(): Promise<void> {
      if (draining || disposed) return
      draining = true
      try {
        store.dispose()
      } catch (err) {
        logger.error(`Error disposing sync resources for plugin "${pluginId}"`, err)
      }
      const cleanups = asyncCleanups.splice(0).reverse()
      for (const cleanup of cleanups) {
        try {
          await cleanup()
        } catch (err) {
          logger.error(`Error running async cleanup for plugin "${pluginId}"`, err)
        }
      }
      disposed = true
    }
  }
}

export function buildWorkerCallContext(
  pluginId: string,
  generation: number,
  signal: AbortSignal,
  requestId?: string,
  idempotencyKey?: string
): CallContext {
  return {
    signal,
    pluginId,
    generation,
    ...(requestId !== undefined ? { requestId } : {}),
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {})
  }
}

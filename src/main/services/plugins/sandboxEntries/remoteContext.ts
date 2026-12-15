import { type Disposable, DisposableStore, PluginError, PluginErrorCode, toDisposable } from '@cherrystudio/plugin-sdk'
import {
  type AnyRouter,
  type AsyncPluginCacheHandle,
  type CallContext,
  type HookHandler,
  type HookMode,
  type HookToken,
  ORPCError,
  type PluginEntityType,
  type PluginNetworkFetchInit,
  type PluginNetworkHandle,
  PluginRpcRouterRegistry,
  type PluginStorageBatchOp,
  type PluginStorageHandle,
  type PluginStoredRecord,
  type SandboxedServerPluginContext,
  type ServerPluginLogger
} from '@cherrystudio/plugin-sdk/server'

import { type PortRpcClient, PortRpcError } from './portRpc'
import { isCapabilityEnvelope, isStreamErrorFrame, type RegisteredHookTap, STDIO_RPC_METHODS } from './protocol'

export const MAX_FETCH_REQUEST_BODY_BYTES = 1024 * 1024 // 1 MiB matching PluginNetworkBroker

export type { AsyncPluginCacheHandle }
export type RemotePluginStoredRecord<T = unknown> = PluginStoredRecord<T>
export type RemotePluginStorageHandle = PluginStorageHandle
export type RemoteFetchInit = PluginNetworkFetchInit
export type RemotePluginNetworkHandle = PluginNetworkHandle
export type RemoteServerPluginContext = SandboxedServerPluginContext

export interface RemotePluginContextRuntime {
  readonly context: RemoteServerPluginContext
  readonly rpcRouters: PluginRpcRouterRegistry
  readonly hookMap: Map<string, HookHandler<unknown, unknown>[]>
  readonly hookTaps: Map<string, { readonly tokenId: string; readonly handler: HookHandler<unknown, unknown> }>
  readonly fetchShim: (input: string | URL | Request, init?: RemoteFetchInit) => Promise<Response>
  getHookTokenIds(): string[]
  getHookTaps(): readonly RegisteredHookTap[]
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

function isNullBodyResponse(method: string, status: number): boolean {
  return method === 'HEAD' || status === 204 || status === 205 || status === 304
}

interface EncodedBinaryBody {
  readonly bodyEncoding: 'base64'
  readonly body: string
}

function assertUploadWithinCap(byteLength: number): void {
  if (byteLength > MAX_FETCH_REQUEST_BODY_BYTES) {
    throw new PluginError(
      PluginErrorCode.QUOTA_EXCEEDED,
      `Request body exceeds ${MAX_FETCH_REQUEST_BODY_BYTES} byte limit`,
      { outcome: 'not-dispatched' }
    )
  }
}

function encodeBinaryBody(bytes: Uint8Array): EncodedBinaryBody {
  assertUploadWithinCap(bytes.byteLength)
  return {
    bodyEncoding: 'base64',
    body: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
}

async function readBoundedReadableStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  maxBytes = MAX_FETCH_REQUEST_BODY_BYTES
): Promise<Uint8Array> {
  if (signal?.aborted) {
    await stream.cancel().catch(() => undefined)
    throw new PluginError(PluginErrorCode.CANCELLED, 'Request upload aborted', { outcome: 'not-dispatched' })
  }

  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let rejectAbort: ((err: unknown) => void) | undefined
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        rejectAbort = reject
      })
    : undefined
  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
    rejectAbort?.(new PluginError(PluginErrorCode.CANCELLED, 'Request upload aborted', { outcome: 'not-dispatched' }))
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined)
        throw new PluginError(PluginErrorCode.CANCELLED, 'Request upload aborted', { outcome: 'not-dispatched' })
      }
      const next = abortPromise ? await Promise.race([reader.read(), abortPromise]) : await reader.read()
      if (signal?.aborted) {
        throw new PluginError(PluginErrorCode.CANCELLED, 'Request upload aborted', { outcome: 'not-dispatched' })
      }
      const { done, value } = next
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw new PluginError(
            PluginErrorCode.QUOTA_EXCEEDED,
            `Request body exceeds ${MAX_FETCH_REQUEST_BODY_BYTES} byte limit`,
            { outcome: 'not-dispatched' }
          )
        }
        chunks.push(new Uint8Array(value))
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }

  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

function normalizeLineBreaks(value: string): string {
  return value.replace(/\r\n|\r|\n/g, '\r\n')
}

function escapeMultipartValue(value: string): string {
  return value.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22')
}

function escapeMultipartName(value: string): string {
  return escapeMultipartValue(normalizeLineBreaks(value))
}

function assertNormalizedTextWithinCap(value: string, currentBytes: number): void {
  // Fast-fail O(1) lower bound before scanning or encoding oversized strings.
  assertUploadWithinCap(currentBytes + value.length)
  let bytes = currentBytes
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code === 13) {
      if (i + 1 < value.length && value.charCodeAt(i + 1) === 10) {
        i++
      }
      bytes += 2
    } else if (code === 10) {
      bytes += 2
    } else if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) {
        i++
        bytes += 4
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
    if (bytes > MAX_FETCH_REQUEST_BODY_BYTES) {
      assertUploadWithinCap(bytes)
    }
  }
}

async function serializeFormData(
  formData: FormData,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<EncodedBinaryBody> {
  const boundary = `----CherryFormBoundary${crypto.randomUUID().replace(/-/g, '')}`
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === 'content-type') {
      delete headers[existingKey]
    }
  }
  headers['content-type'] = `multipart/form-data; boundary=${boundary}`

  const encoder = new TextEncoder()
  const parts: Uint8Array[] = []
  let totalBytes = 0
  const appendBytes = (bytes: Uint8Array) => {
    totalBytes += bytes.byteLength
    assertUploadWithinCap(totalBytes)
    if (bytes.byteLength > 0) parts.push(bytes)
  }

  const crlf = encoder.encode('\r\n')
  for (const [name, value] of formData.entries()) {
    if (signal?.aborted) {
      throw new PluginError(PluginErrorCode.CANCELLED, 'Request upload aborted', { outcome: 'not-dispatched' })
    }
    assertNormalizedTextWithinCap(name, totalBytes)
    const safeName = escapeMultipartName(name)
    if (typeof value === 'string') {
      const partHeader = `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n`
      appendBytes(encoder.encode(partHeader))
      assertNormalizedTextWithinCap(value, totalBytes)
      appendBytes(encoder.encode(normalizeLineBreaks(value)))
      appendBytes(crlf)
      continue
    }

    const blob = value as Blob & { readonly name?: string }
    const filenameAttr = typeof blob.name === 'string' ? `; filename="${escapeMultipartValue(blob.name)}"` : ''
    const typeHeader = `Content-Type: ${blob.type || 'application/octet-stream'}\r\n`
    const partHeader = `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"${filenameAttr}\r\n${typeHeader}\r\n`
    appendBytes(encoder.encode(partHeader))
    assertUploadWithinCap(totalBytes + blob.size)
    const remaining = MAX_FETCH_REQUEST_BODY_BYTES - totalBytes
    const fileBytes = await readBoundedReadableStream(blob.stream(), signal, remaining)
    appendBytes(fileBytes)
    appendBytes(crlf)
  }

  appendBytes(encoder.encode(`--${boundary}--\r\n`))

  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const part of parts) {
    merged.set(part, offset)
    offset += part.byteLength
  }
  return encodeBinaryBody(merged)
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

function hasContentTypeHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')
}

async function serializeBody(
  body: BodyInit | null | undefined,
  requestInput: Request | undefined,
  method: string,
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<EncodedBinaryBody | string | undefined> {
  if (signal?.aborted) {
    throw new PluginError(PluginErrorCode.CANCELLED, 'Request aborted before dispatch', { outcome: 'not-dispatched' })
  }
  if (body === undefined) {
    if (requestInput && requestInput.body !== null && method !== 'GET' && method !== 'HEAD') {
      const bytes = await readBoundedReadableStream(requestInput.body, signal)
      return encodeBinaryBody(bytes)
    }
    return undefined
  }
  if (body === null) return undefined
  if (typeof body === 'string') {
    assertUploadWithinCap(Buffer.byteLength(body, 'utf8'))
    return body
  }
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    return await serializeFormData(body, headers, signal)
  }
  if (body instanceof Uint8Array) {
    return encodeBinaryBody(body)
  }
  if (body instanceof ArrayBuffer) {
    return encodeBinaryBody(new Uint8Array(body))
  }
  if (ArrayBuffer.isView(body)) {
    return encodeBinaryBody(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  }
  if (body instanceof URLSearchParams) {
    if (!hasContentTypeHeader(headers)) {
      headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8'
    }
    const serialized = body.toString()
    assertUploadWithinCap(Buffer.byteLength(serialized, 'utf8'))
    return serialized
  }
  if (typeof (body as Blob).arrayBuffer === 'function') {
    const blob = body as Blob
    assertUploadWithinCap(blob.size)
    if (blob.type && !hasContentTypeHeader(headers)) {
      headers['content-type'] = blob.type
    }
    return encodeBinaryBody(new Uint8Array(await blob.arrayBuffer()))
  }
  const bytes = await readBoundedReadableStream(body as ReadableStream<Uint8Array>, signal)
  return encodeBinaryBody(bytes)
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
  const hookTaps = new Map<string, { readonly tokenId: string; readonly handler: HookHandler<unknown, unknown> }>()
  let nextTapSeq = 0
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
      const raw = await portRpc.request(method, params, { signal })
      if (isCapabilityEnvelope(raw)) {
        if (!raw.ok) {
          throw PluginError.fromJSON(raw.error)
        }
        return raw.data as T
      }
      return raw as T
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
    get: async <T = unknown>(key: string) => {
      const res = await callCapability<{ readonly hit: boolean; readonly value?: T } | null | undefined>(
        STDIO_RPC_METHODS.CAP_CACHE_GET,
        { tier, key }
      )
      if (!res || !res.hit) return undefined
      return res.value
    },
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
      get: async <T = unknown>(key: string) => {
        const res = await callCapability<RemotePluginStoredRecord<T> | null | undefined>(
          STDIO_RPC_METHODS.CAP_STORAGE_KV_GET,
          { key }
        )
        return res ?? undefined
      },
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
      get: async <T = unknown>(entityType: PluginEntityType, entityId: string, namespace: string, key: string) => {
        const res = await callCapability<RemotePluginStoredRecord<T> | null | undefined>(
          STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_GET,
          {
            entityType,
            entityId,
            namespace,
            key
          }
        )
        return res ?? undefined
      },
      set: <T>(entityType: PluginEntityType, entityId: string, namespace: string, key: string, value: T) =>
        callCapability<{ readonly revision: number }>(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_SET, {
          entityType,
          entityId,
          namespace,
          key,
          value
        }),
      delete: (entityType: PluginEntityType, entityId: string, namespace: string, key: string) =>
        callCapability<void>(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_DELETE, {
          entityType,
          entityId,
          namespace,
          key
        }),
      listByEntity: (entityType: PluginEntityType, entityId: string, namespace?: string) =>
        callCapability<
          readonly { readonly namespace: string; readonly key: string; readonly record: RemotePluginStoredRecord }[]
        >(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_LIST_BY_ENTITY, {
          entityType,
          entityId,
          ...(namespace !== undefined ? { namespace } : {})
        }),
      listByEntities: (entityType: PluginEntityType, entityIds: readonly string[], namespace: string, key?: string) =>
        callCapability<
          Readonly<Record<string, readonly { readonly key: string; readonly record: RemotePluginStoredRecord }[]>>
        >(STDIO_RPC_METHODS.CAP_STORAGE_ENTITY_LIST_BY_ENTITIES, {
          entityType,
          entityIds: [...entityIds],
          namespace,
          ...(key !== undefined ? { key } : {})
        })
    },
    batch: (ops: readonly PluginStorageBatchOp[]) =>
      callCapability<void>(STDIO_RPC_METHODS.CAP_STORAGE_BATCH, { ops: [...ops] })
  }

  const prepareFetchParams = async (input: string | URL | Request, init?: RemoteFetchInit) => {
    const requestInput = input instanceof Request ? input : undefined
    const signal = init?.signal ?? requestInput?.signal
    if (signal?.aborted) {
      throw new PluginError(PluginErrorCode.CANCELLED, 'Fetch aborted before dispatch', {
        outcome: 'not-dispatched'
      })
    }
    const url = requestInput ? requestInput.url : input instanceof URL ? input.toString() : String(input)
    const method = (init?.method ?? requestInput?.method ?? 'GET').toUpperCase()
    const headers = serializeHeaders(init?.headers, requestInput?.headers)
    const body = await serializeBody(init?.body, requestInput, method, headers, signal)
    const connectionId = init?.connectionId
    let redirect: 'error' | 'follow' | 'manual' | undefined
    if (init?.redirect !== undefined) {
      if (init.redirect !== 'error' && init.redirect !== 'follow' && init.redirect !== 'manual') {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid redirect mode "${String(init.redirect)}"`, {
          outcome: 'not-dispatched'
        })
      }
      redirect = init.redirect
    } else if (requestInput?.redirect === 'manual' || requestInput?.redirect === 'error') {
      redirect = requestInput.redirect
    }
    const params: Record<string, unknown> = {
      url,
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(connectionId !== undefined ? { connectionId } : {}),
      ...(redirect !== undefined ? { redirect } : {})
    }
    return { params, method, signal }
  }

  const network: RemotePluginNetworkHandle = {
    async fetch(input, init) {
      assertActive()
      const { params, method, signal } = await prepareFetchParams(input, init)
      const res = await callCapability<NetworkFetchPayload>(STDIO_RPC_METHODS.CAP_NETWORK_FETCH, params, signal)
      const bodyInit =
        isNullBodyResponse(method, res.status) || res.body === undefined || res.body === null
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
      const { params, method, signal } = await prepareFetchParams(input, init)
      const stream = portRpc.requestStream(STDIO_RPC_METHODS.CAP_NETWORK_STREAM, params, { signal })
      const iter = stream[Symbol.asyncIterator]()
      let first: IteratorResult<unknown>
      try {
        first = await iter.next()
      } catch (err) {
        throw toPluginError(err, signal)
      }

      if (!first.done && isStreamErrorFrame(first.value)) {
        stream.cancel()
        throw toPluginError(PluginError.fromJSON(first.value.error), signal)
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

      if (isNullBodyResponse(method, status)) {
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
            if (isStreamErrorFrame(next.value)) {
              stream.cancel()
              controller.error(toPluginError(PluginError.fromJSON(next.value.error), signal))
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
        const tapId = `${token.id}#${++nextTapSeq}`
        const list = hookMap.get(token.id) ?? []
        const typedHandler = handler as HookHandler<unknown, unknown>
        list.push(typedHandler)
        hookMap.set(token.id, list)
        hookTaps.set(tapId, { tokenId: token.id, handler: typedHandler })
        return store.add(
          toDisposable(() => {
            hookTaps.delete(tapId)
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
    hookTaps,
    fetchShim,
    getHookTokenIds: () => [...hookMap.keys()],
    getHookTaps: () => [...hookTaps.entries()].map(([tapId, entry]) => ({ tapId, tokenId: entry.tokenId })),
    isDisposed: () => disposed,
    async dispose(): Promise<void> {
      if (draining || disposed) return
      draining = true
      try {
        store.dispose()
      } catch (err) {
        logger.error(`Error disposing sync resources for plugin "${pluginId}"`, err)
      }
      hookTaps.clear()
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

import type { Readable, Writable } from 'node:stream'

import { CancellationTokenSource, createMessageConnection, type Message, ResponseError } from 'vscode-jsonrpc/node'

import { deferred } from '../host/deferred.js'
import type { JsonObject, JsonValue, RpcLimits, RpcPeer, RpcStream, RpcStreamOptions, RpcStreamSink } from '../types.js'
import { BoundedMessageReader, BoundedMessageWriter } from './framing.js'
import {
  DEFAULT_RPC_LIMITS,
  isRpcError,
  MAX_TIMEOUT_MS,
  RPC_JSON_ERROR_CODES,
  RPC_PROTOCOL_VERSION,
  RpcError,
  resolveRpcLimits
} from './RpcError.js'

export { DEFAULT_RPC_LIMITS, isRpcError, RPC_JSON_ERROR_CODES, RPC_PROTOCOL_VERSION, RpcError, resolveRpcLimits }

const RESERVED_METHOD_PREFIXES = ['sandbox.', '$/'] as const
const DEFAULT_STREAM_CREDITS = 16
const MAX_STREAM_CREDITS = 256

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isReservedMethod(method: string): boolean {
  return RESERVED_METHOD_PREFIXES.some((prefix) => method.startsWith(prefix))
}

function isOutboundRequestMessage(msg: Message): msg is Message & { id: string | number; method: string } {
  return (
    'method' in msg &&
    typeof msg.method === 'string' &&
    'id' in msg &&
    (typeof msg.id === 'string' || typeof msg.id === 'number')
  )
}

interface RequestDispatchState {
  dispatched: boolean
  cancelledBeforeDispatch: boolean
  writeError?: RpcError
}

function validateTimeout(timeout: number): void {
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT_MS) {
    throw new RpcError('Invalid RPC timeout', {
      source: 'local',
      code: 'INVALID_INPUT',
      outcome: 'not-dispatched'
    })
  }
}

export interface RpcPeerOptions {
  authorize(method: string, params: JsonObject, kind: 'request' | 'notification'): Promise<boolean>
  limits?: Partial<RpcLimits>
  role?: 'host' | 'guest'
  handshake?: 'required' | 'none'
  onError?(error: Error): void
  onShutdown?(): void
  onReady?(): void
  onListenerError?(method: string, error: unknown): void
}

export interface RpcPeerController extends RpcPeer {
  readonly ready: Promise<void>
  readonly closed: Promise<void>
  readonly limits: RpcLimits
  handshake(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RpcLimits>
  sendShutdown(): Promise<boolean>
  dispose(): void
}

interface ConsumerStreamState {
  readonly id: string
  readonly queue: JsonValue[]
  readonly done: ReturnType<typeof deferred<JsonValue>>
  readonly abort: AbortController
  readonly creditWindow: number
  remainingCredits: number
  consumedSinceRefill: number
  expectedSeq: number
  ended: boolean
  error: unknown
  wake?: () => void
}

interface ProducerStreamState {
  readonly id: string
  readonly abort: AbortController
  credits: number
  seq: number
  wakeCredit?: () => void
}

/** Bidirectional JSON-RPC 2.0 / Content-Length peer with bounded framing, streaming, handshake, and graceful shutdown. */
export function createRpcPeer(input: Readable, output: Writable, options: RpcPeerOptions): RpcPeerController {
  let limits = resolveRpcLimits(options.limits)
  const role = options.role ?? 'guest'
  const requireHandshake = options.handshake === 'required'

  let handshakeState: 'idle' | 'hello-received' | 'ready' = requireHandshake ? 'idle' : 'ready'
  const readySignal = deferred<void>()
  const closedSignal = deferred<void>()
  if (!requireHandshake) readySignal.resolve()

  let disposed = false
  let shuttingDown = false
  let activeHandlers = 0
  let pendingRequests = 0
  let streamSeq = 0
  let captureNextRequestId: ((id: string | number) => void) | undefined

  const requestDispatchState = new Map<string | number, RequestDispatchState>()
  const handlers = new Map<string, (params: JsonObject, signal: AbortSignal) => Promise<JsonValue>>()
  const streamHandlers = new Map<
    string,
    (params: JsonObject, sink: RpcStreamSink, signal: AbortSignal) => Promise<JsonValue | void>
  >()
  const listeners = new Map<string, Set<(params: JsonObject) => void>>()
  const activeConsumerStreams = new Map<string, ConsumerStreamState>()
  const activeProducerStreams = new Map<string, ProducerStreamState>()
  const disposals = new Set<() => void>()
  const inboundHandlerAborts = new Set<() => void>()
  const notifTimestamps: number[] = []

  const reader = new BoundedMessageReader(input, limits, {
    isLiveRequestId: (id) => requestDispatchState.has(id)
  })
  const writer = new BoundedMessageWriter(output, limits, {
    isCancelled(msg) {
      return isOutboundRequestMessage(msg) && requestDispatchState.get(msg.id)?.cancelledBeforeDispatch === true
    },
    onDispatch(msg) {
      if (isOutboundRequestMessage(msg)) {
        const state = requestDispatchState.get(msg.id)
        if (state) state.dispatched = true
      }
    },
    onWriteRejected(msg, error) {
      if (isOutboundRequestMessage(msg)) {
        const state = requestDispatchState.get(msg.id)
        if (state && !state.writeError) state.writeError = error
      }
    }
  })

  const origWrite = writer.write.bind(writer)
  writer.write = (msg) => {
    if (captureNextRequestId && isOutboundRequestMessage(msg)) {
      const cb = captureNextRequestId
      captureNextRequestId = undefined
      cb(msg.id)
    }
    return origWrite(msg)
  }

  const connection = createMessageConnection(reader, writer, undefined, {
    connectionStrategy: {
      cancelUndispatched(msg, next) {
        reader.releaseDispatched(msg)
        reader.releaseCurrentMessage()
        return next(msg)
      }
    },
    messageStrategy: {
      handleMessage(msg, next) {
        reader.releaseDispatched(msg)
        return next(msg)
      }
    }
  })

  const failAllStreams = (error: RpcError) => {
    for (const stream of activeConsumerStreams.values()) {
      if (!stream.ended) {
        stream.ended = true
        stream.error = error
        stream.done.reject(error)
        stream.wake?.()
      }
    }
    activeConsumerStreams.clear()
    for (const producer of activeProducerStreams.values()) {
      producer.abort.abort(error)
      producer.wakeCredit?.()
    }
    activeProducerStreams.clear()
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    const disconnectError = new RpcError('RPC disconnected', {
      source: 'local',
      code: 'DISCONNECTED',
      outcome: 'unknown'
    })
    readySignal.reject(disconnectError)
    for (const cancel of disposals) cancel()
    disposals.clear()
    for (const abort of inboundHandlerAborts) abort()
    inboundHandlerAborts.clear()
    failAllStreams(disconnectError)
    handlers.clear()
    streamHandlers.clear()
    listeners.clear()
    requestDispatchState.clear()
    connection.dispose()
    reader.dispose()
    writer.dispose()
    closedSignal.resolve()
  }

  const failProtocol = (message: string) => {
    const error = new RpcError(message, {
      source: 'local',
      code: 'PROTOCOL_ERROR',
      outcome: 'unknown'
    })
    readySignal.reject(error)
    options.onError?.(error)
    dispose()
    return error
  }

  connection.onClose(dispose)
  connection.onError(([error]) => {
    const wrapped = isRpcError(error)
      ? error
      : new RpcError(error.message || 'RPC transport error', {
          source: 'local',
          code: 'PROTOCOL_ERROR',
          outcome: 'unknown'
        })
    readySignal.reject(wrapped)
    options.onError?.(wrapped)
    dispose()
  })

  const checkNotificationRate = (): boolean => {
    const now = Date.now()
    const cutoff = now - 1000
    while (notifTimestamps.length > 0 && notifTimestamps[0] <= cutoff) notifTimestamps.shift()
    if (notifTimestamps.length >= limits.maxNotificationsPerSecond) return false
    notifTimestamps.push(now)
    return true
  }

  const sendStreamControl = (method: string, params: JsonObject) => {
    if (disposed) return
    void connection.sendNotification(method, params).catch(() => undefined)
  }

  const handleStreamOpen = async (
    params: unknown,
    token: { isCancellationRequested: boolean; onCancellationRequested(cb: () => void): { dispose(): void } }
  ) => {
    if (handshakeState !== 'ready') {
      failProtocol('RPC stream opened before handshake completed')
      throw new ResponseError(RPC_JSON_ERROR_CODES.INVALID_REQUEST, 'RPC is not ready')
    }
    if (shuttingDown) throw new ResponseError(RPC_JSON_ERROR_CODES.CANCELLED, 'Peer is shutting down')
    if (
      !isJsonObject(params) ||
      typeof params.streamId !== 'string' ||
      !params.streamId ||
      typeof params.method !== 'string' ||
      isReservedMethod(params.method) ||
      !isJsonObject(params.params) ||
      typeof params.credits !== 'number' ||
      !Number.isSafeInteger(params.credits) ||
      params.credits <= 0 ||
      params.credits > MAX_STREAM_CREDITS
    ) {
      throw new ResponseError(RPC_JSON_ERROR_CODES.INVALID_PARAMS, 'Invalid stream open parameters')
    }
    const { streamId, method, params: innerParams, credits } = params
    if (activeProducerStreams.has(streamId)) {
      throw new ResponseError(RPC_JSON_ERROR_CODES.INVALID_PARAMS, 'Duplicate stream id')
    }
    const handler = streamHandlers.get(method)
    if (!handler) throw new ResponseError(RPC_JSON_ERROR_CODES.METHOD_NOT_FOUND, 'Method not found')
    if (activeHandlers >= limits.maxActiveHandlers) {
      throw new ResponseError(RPC_JSON_ERROR_CODES.BUSY, 'Too many active handlers')
    }

    activeHandlers++
    const abort = new AbortController()
    const producer: ProducerStreamState = { id: streamId, abort, credits, seq: 0 }
    activeProducerStreams.set(streamId, producer)
    const cancel = () => {
      abort.abort()
      producer.wakeCredit?.()
    }
    const cancelled = token.onCancellationRequested(() => {
      reader.releaseCurrentMessage()
      cancel()
    })
    inboundHandlerAborts.add(cancel)
    const timer = setTimeout(cancel, limits.defaultHandlerTimeoutMs)
    const sink: RpcStreamSink = {
      async push(chunk) {
        if (disposed || shuttingDown || abort.signal.aborted) {
          throw new RpcError('RPC stream cancelled', {
            source: 'local',
            code: 'CANCELLED',
            outcome: 'not-dispatched'
          })
        }
        while (producer.credits <= 0) {
          await new Promise<void>((resolve) => {
            producer.wakeCredit = resolve
          })
          producer.wakeCredit = undefined
          if (disposed || shuttingDown || abort.signal.aborted) {
            throw new RpcError('RPC stream cancelled', {
              source: 'local',
              code: 'CANCELLED',
              outcome: 'not-dispatched'
            })
          }
        }
        producer.credits--
        const seq = producer.seq++
        await connection.sendNotification('$/stream.chunk', { streamId, seq, data: chunk })
      }
    }

    try {
      if (token.isCancellationRequested) cancel()
      let authorized = false
      try {
        authorized = await options.authorize(method, innerParams, 'request')
      } catch {
        authorized = false
      }
      if (!authorized) throw new ResponseError(RPC_JSON_ERROR_CODES.UNAUTHORIZED, 'Access denied')
      if (disposed || shuttingDown || abort.signal.aborted) {
        throw new ResponseError(RPC_JSON_ERROR_CODES.CANCELLED, 'Request cancelled')
      }
      const result = await handler(innerParams, sink, abort.signal)
      return { result: result === undefined ? null : result }
    } catch (error) {
      if (error instanceof ResponseError) throw error
      if (abort.signal.aborted) throw new ResponseError(RPC_JSON_ERROR_CODES.CANCELLED, 'Request cancelled')
      const message = error instanceof Error ? error.message : 'Handler failed'
      throw new ResponseError(RPC_JSON_ERROR_CODES.HANDLER_FAILED, message)
    } finally {
      activeHandlers--
      activeProducerStreams.delete(streamId)
      producer.wakeCredit?.()
      clearTimeout(timer)
      cancelled.dispose()
      inboundHandlerAborts.delete(cancel)
    }
  }

  connection.onRequest(async (method, params, token) => {
    if (method === 'sandbox.hello') {
      if (role !== 'host' || handshakeState !== 'idle') {
        failProtocol('Unexpected sandbox.hello request')
        throw new ResponseError(RPC_JSON_ERROR_CODES.INVALID_REQUEST, 'Unexpected sandbox.hello')
      }
      if (!isJsonObject(params) || params.version !== RPC_PROTOCOL_VERSION) {
        failProtocol('Unsupported sandbox RPC protocol version')
        throw new ResponseError(RPC_JSON_ERROR_CODES.INVALID_PARAMS, 'Unsupported protocol version')
      }
      handshakeState = 'hello-received'
      return { version: RPC_PROTOCOL_VERSION, limits }
    }
    if (method === '$/stream.open') {
      return await handleStreamOpen(params, token)
    }
    if (isReservedMethod(method)) {
      failProtocol(`Unsupported control method: ${method}`)
      throw new ResponseError(RPC_JSON_ERROR_CODES.METHOD_NOT_FOUND, 'Method not found')
    }
    if (handshakeState !== 'ready') {
      failProtocol(`RPC request ${method} received before handshake completed`)
      throw new ResponseError(RPC_JSON_ERROR_CODES.INVALID_REQUEST, 'RPC is not ready')
    }
    if (shuttingDown) throw new ResponseError(RPC_JSON_ERROR_CODES.CANCELLED, 'Peer is shutting down')
    const handler = handlers.get(method)
    if (!handler) throw new ResponseError(RPC_JSON_ERROR_CODES.METHOD_NOT_FOUND, 'Method not found')
    if (!isJsonObject(params)) throw new ResponseError(RPC_JSON_ERROR_CODES.INVALID_PARAMS, 'Expected object params')
    if (activeHandlers >= limits.maxActiveHandlers) {
      throw new ResponseError(RPC_JSON_ERROR_CODES.BUSY, 'Too many active handlers')
    }
    activeHandlers++
    const abort = new AbortController()
    const cancel = () => abort.abort()
    const cancelled = token.onCancellationRequested(() => {
      reader.releaseCurrentMessage()
      cancel()
    })
    inboundHandlerAborts.add(cancel)
    const timer = setTimeout(cancel, limits.defaultHandlerTimeoutMs)
    try {
      if (token.isCancellationRequested) cancel()
      let authorized = false
      try {
        authorized = await options.authorize(method, params, 'request')
      } catch {
        authorized = false
      }
      if (!authorized) throw new ResponseError(RPC_JSON_ERROR_CODES.UNAUTHORIZED, 'Access denied')
      if (disposed || shuttingDown || abort.signal.aborted) {
        throw new ResponseError(RPC_JSON_ERROR_CODES.CANCELLED, 'Request cancelled')
      }
      return await handler(params, abort.signal)
    } catch (error) {
      if (error instanceof ResponseError) throw error
      if (abort.signal.aborted) throw new ResponseError(RPC_JSON_ERROR_CODES.CANCELLED, 'Request cancelled')
      const message = error instanceof Error ? error.message : 'Handler failed'
      throw new ResponseError(RPC_JSON_ERROR_CODES.HANDLER_FAILED, message)
    } finally {
      activeHandlers--
      clearTimeout(timer)
      cancelled.dispose()
      inboundHandlerAborts.delete(cancel)
    }
  })

  connection.onNotification((method, params) => {
    if (method === 'sandbox.ready') {
      if (role !== 'host' || handshakeState !== 'hello-received') {
        failProtocol('Unexpected sandbox.ready notification')
        return
      }
      if (!isJsonObject(params) || (params.version !== undefined && params.version !== RPC_PROTOCOL_VERSION)) {
        failProtocol('Invalid sandbox.ready payload')
        return
      }
      handshakeState = 'ready'
      readySignal.resolve()
      options.onReady?.()
      return
    }
    if (method === 'sandbox.shutdown') {
      if (role !== 'guest') {
        failProtocol('Guest is not allowed to send sandbox.shutdown')
        return
      }
      if (shuttingDown) return
      shuttingDown = true
      for (const abort of inboundHandlerAborts) abort()
      options.onShutdown?.()
      return
    }
    if (method === '$/stream.chunk') {
      if (!isJsonObject(params) || typeof params.streamId !== 'string' || typeof params.seq !== 'number') {
        failProtocol('Malformed stream chunk notification')
        return
      }
      const stream = activeConsumerStreams.get(params.streamId)
      if (!stream || stream.ended) return
      if (params.seq !== stream.expectedSeq) {
        failProtocol('Out-of-order stream chunk sequence')
        return
      }
      if (stream.remainingCredits <= 0) {
        failProtocol('Stream producer exceeded granted credit window')
        return
      }
      stream.expectedSeq++
      stream.remainingCredits--
      stream.queue.push(params.data ?? null)
      stream.wake?.()
      return
    }
    if (method === '$/stream.credit') {
      if (
        !isJsonObject(params) ||
        typeof params.streamId !== 'string' ||
        typeof params.credits !== 'number' ||
        !Number.isSafeInteger(params.credits) ||
        params.credits <= 0
      ) {
        failProtocol('Malformed stream credit notification')
        return
      }
      const producer = activeProducerStreams.get(params.streamId)
      if (!producer) return
      producer.credits = Math.min(MAX_STREAM_CREDITS, producer.credits + params.credits)
      producer.wakeCredit?.()
      return
    }
    if (method === '$/stream.cancel') {
      if (!isJsonObject(params) || typeof params.streamId !== 'string') {
        failProtocol('Malformed stream cancel notification')
        return
      }
      const producer = activeProducerStreams.get(params.streamId)
      if (producer) {
        producer.abort.abort()
        producer.wakeCredit?.()
      }
      return
    }
    if (isReservedMethod(method)) {
      failProtocol(`Unsupported control notification: ${method}`)
      return
    }
    if (handshakeState !== 'ready') {
      failProtocol(`RPC notification ${method} received before handshake completed`)
      return
    }
    if (!checkNotificationRate()) {
      failProtocol('RPC notification rate limit exceeded')
      return
    }
    if (!isJsonObject(params) || activeHandlers >= limits.maxActiveHandlers) return
    const methodListeners = listeners.get(method)
    if (!methodListeners || methodListeners.size === 0) return

    activeHandlers++
    void (async () => {
      try {
        let authorized = false
        try {
          authorized = await options.authorize(method, params, 'notification')
        } catch {
          authorized = false
        }
        if (!authorized || disposed || shuttingDown) return
        const current = listeners.get(method)
        if (!current) return
        for (const listener of [...current]) {
          try {
            const ret: unknown = listener(params)
            if (ret !== undefined && ret !== null && typeof (ret as PromiseLike<unknown>).then === 'function') {
              void Promise.resolve(ret).catch((err) => options.onListenerError?.(method, err))
            }
          } catch (error) {
            options.onListenerError?.(method, error)
          }
        }
      } finally {
        activeHandlers--
      }
    })()
  })

  connection.listen()

  const sendInternalRequest = async (
    method: string,
    params: JsonObject,
    requestOptions: { timeoutMs?: number; signal?: AbortSignal } = {},
    control: { allowReserved?: boolean; bypassReady?: boolean; countPending?: boolean } = {}
  ): Promise<JsonValue> => {
    const allowReserved = control.allowReserved ?? false
    const bypassReady = control.bypassReady ?? false
    const countPending = control.countPending ?? true
    if (disposed) {
      throw new RpcError('RPC disconnected', {
        source: 'local',
        code: 'DISCONNECTED',
        outcome: 'not-dispatched'
      })
    }
    if (!allowReserved && isReservedMethod(method)) {
      throw new RpcError(`Reserved RPC method: ${method}`, {
        source: 'local',
        code: 'INVALID_INPUT',
        outcome: 'not-dispatched'
      })
    }
    if (!bypassReady) {
      if (handshakeState !== 'ready') {
        throw new RpcError('Sandbox RPC is not ready', {
          source: 'local',
          code: 'NOT_READY',
          outcome: 'not-dispatched'
        })
      }
      if (shuttingDown) {
        throw new RpcError('RPC peer is shutting down', {
          source: 'local',
          code: 'CANCELLED',
          outcome: 'not-dispatched'
        })
      }
    }
    if (!isJsonObject(params)) {
      throw new RpcError('Expected object params', {
        source: 'local',
        code: 'INVALID_INPUT',
        outcome: 'not-dispatched'
      })
    }
    const timeout = requestOptions.timeoutMs ?? limits.defaultRequestTimeoutMs
    validateTimeout(timeout)
    if (requestOptions.signal?.aborted) {
      throw new RpcError('RPC request cancelled', {
        source: 'local',
        code: 'CANCELLED',
        outcome: 'not-dispatched'
      })
    }
    if (countPending && pendingRequests >= limits.maxActiveRequests) {
      throw new RpcError('Too many pending RPC requests', {
        source: 'local',
        code: 'BUSY',
        outcome: 'not-dispatched'
      })
    }

    let serializedLength: number
    try {
      const json = JSON.stringify({ jsonrpc: '2.0', id: 0, method, params })
      if (typeof json !== 'string') throw new Error('Params are not JSON serializable')
      serializedLength = Buffer.byteLength(json, 'utf8')
    } catch {
      throw new RpcError('Failed to serialize RPC params', {
        source: 'local',
        code: 'SERIALIZATION_FAILED',
        outcome: 'not-dispatched'
      })
    }
    if (serializedLength > limits.maxFrameBytes) {
      throw new RpcError(`RPC frame exceeds maxFrameBytes (${limits.maxFrameBytes})`, {
        source: 'local',
        code: 'INVALID_INPUT',
        outcome: 'not-dispatched'
      })
    }

    const cancellation = new CancellationTokenSource()
    const dispatchState: RequestDispatchState = { dispatched: false, cancelledBeforeDispatch: false }
    let requestId: string | number | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    let rejectInterrupted: ((err: RpcError) => void) | undefined

    const outcomeNow = () => (dispatchState.dispatched ? 'unknown' : 'not-dispatched')

    const cancelFromAbort = () => {
      if (settled) return
      settled = true
      if (!dispatchState.dispatched) dispatchState.cancelledBeforeDispatch = true
      else if (!disposed) cancellation.cancel()
      rejectInterrupted?.(
        new RpcError('RPC cancelled', {
          source: 'local',
          code: 'CANCELLED',
          outcome: outcomeNow()
        })
      )
    }

    const cancelFromDispose = () => {
      if (settled) return
      settled = true
      if (!dispatchState.dispatched) dispatchState.cancelledBeforeDispatch = true
      rejectInterrupted?.(
        new RpcError('RPC disconnected', {
          source: 'local',
          code: 'DISCONNECTED',
          outcome: outcomeNow()
        })
      )
    }

    const interrupted = new Promise<never>((_, reject) => {
      rejectInterrupted = reject
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        if (!dispatchState.dispatched) dispatchState.cancelledBeforeDispatch = true
        else if (!disposed) cancellation.cancel()
        reject(
          new RpcError('RPC request timed out', {
            source: 'local',
            code: 'TIMEOUT',
            outcome: outcomeNow()
          })
        )
      }, timeout)
    })

    disposals.add(cancelFromDispose)
    requestOptions.signal?.addEventListener('abort', cancelFromAbort, { once: true })

    try {
      captureNextRequestId = (id) => {
        requestId = id
        requestDispatchState.set(id, dispatchState)
      }
      const rawResponse = connection.sendRequest<JsonValue>(method, params, cancellation.token)
      captureNextRequestId = undefined
      if (countPending) pendingRequests++

      const response = rawResponse
        .then((value) => {
          settled = true
          return value
        })
        .catch((error: unknown) => {
          settled = true
          if (dispatchState.writeError) throw dispatchState.writeError
          if (isRpcError(error)) throw error
          if (requestId !== undefined && reader.consumeRemoteErrorId(requestId) && error instanceof ResponseError) {
            throw new RpcError(error.message, {
              source: 'remote',
              code: error.code,
              outcome: 'response-received',
              ...(error.data !== undefined ? { data: error.data as JsonValue } : {})
            })
          }
          throw new RpcError(error instanceof Error ? error.message : 'RPC disconnected', {
            source: 'local',
            code: 'DISCONNECTED',
            outcome: outcomeNow()
          })
        })
        .finally(() => {
          if (countPending) pendingRequests--
          if (requestId !== undefined) {
            requestDispatchState.delete(requestId)
            reader.deleteRemoteErrorId(requestId)
          }
        })

      // Suppress unhandled rejection if interrupted wins the race.
      void response.catch(() => undefined)
      return await Promise.race([response, interrupted])
    } finally {
      captureNextRequestId = undefined
      clearTimeout(timer)
      disposals.delete(cancelFromDispose)
      requestOptions.signal?.removeEventListener('abort', cancelFromAbort)
      cancellation.dispose()
    }
  }

  return {
    ready: readySignal.promise,
    closed: closedSignal.promise,
    get limits() {
      return limits
    },
    handle(method, handler) {
      if (disposed) {
        throw new RpcError('RPC disconnected', {
          source: 'local',
          code: 'DISCONNECTED',
          outcome: 'not-dispatched'
        })
      }
      if (isReservedMethod(method)) {
        throw new RpcError(`Reserved RPC method: ${method}`, {
          source: 'local',
          code: 'INVALID_INPUT',
          outcome: 'not-dispatched'
        })
      }
      if (handlers.has(method) || streamHandlers.has(method)) {
        throw new RpcError(`RPC method already registered: ${method}`, {
          source: 'local',
          code: 'INVALID_INPUT',
          outcome: 'not-dispatched'
        })
      }
      handlers.set(method, handler)
      return {
        dispose: () => {
          if (handlers.get(method) === handler) handlers.delete(method)
        }
      }
    },
    handleStream(method, handler) {
      if (disposed) {
        throw new RpcError('RPC disconnected', {
          source: 'local',
          code: 'DISCONNECTED',
          outcome: 'not-dispatched'
        })
      }
      if (isReservedMethod(method)) {
        throw new RpcError(`Reserved RPC method: ${method}`, {
          source: 'local',
          code: 'INVALID_INPUT',
          outcome: 'not-dispatched'
        })
      }
      if (handlers.has(method) || streamHandlers.has(method)) {
        throw new RpcError(`RPC method already registered: ${method}`, {
          source: 'local',
          code: 'INVALID_INPUT',
          outcome: 'not-dispatched'
        })
      }
      streamHandlers.set(method, handler)
      return {
        dispose: () => {
          if (streamHandlers.get(method) === handler) streamHandlers.delete(method)
        }
      }
    },
    request(method, params, requestOptions) {
      return sendInternalRequest(method, params, requestOptions)
    },
    async notify(method, params) {
      if (disposed) {
        throw new RpcError('RPC disconnected', {
          source: 'local',
          code: 'DISCONNECTED',
          outcome: 'not-dispatched'
        })
      }
      if (isReservedMethod(method)) {
        throw new RpcError(`Reserved RPC method: ${method}`, {
          source: 'local',
          code: 'INVALID_INPUT',
          outcome: 'not-dispatched'
        })
      }
      if (handshakeState !== 'ready') {
        throw new RpcError('Sandbox RPC is not ready', {
          source: 'local',
          code: 'NOT_READY',
          outcome: 'not-dispatched'
        })
      }
      if (shuttingDown) {
        throw new RpcError('RPC peer is shutting down', {
          source: 'local',
          code: 'CANCELLED',
          outcome: 'not-dispatched'
        })
      }
      if (!isJsonObject(params)) {
        throw new RpcError('Expected object params', {
          source: 'local',
          code: 'INVALID_INPUT',
          outcome: 'not-dispatched'
        })
      }
      try {
        await connection.sendNotification(method, params)
      } catch (error) {
        if (isRpcError(error)) throw error
        throw new RpcError(error instanceof Error ? error.message : 'RPC notification failed', {
          source: 'local',
          code: 'DISCONNECTED',
          outcome: 'unknown'
        })
      }
    },
    on(method, listener) {
      if (disposed) {
        throw new RpcError('RPC disconnected', {
          source: 'local',
          code: 'DISCONNECTED',
          outcome: 'not-dispatched'
        })
      }
      if (isReservedMethod(method)) {
        throw new RpcError(`Reserved RPC method: ${method}`, {
          source: 'local',
          code: 'INVALID_INPUT',
          outcome: 'not-dispatched'
        })
      }
      let set = listeners.get(method)
      if (!set) {
        set = new Set()
        listeners.set(method, set)
      }
      set.add(listener)
      return {
        dispose: () => {
          set?.delete(listener)
          if (set && set.size === 0) listeners.delete(method)
        }
      }
    },
    requestStream(method, params, streamOptions: RpcStreamOptions = {}): RpcStream {
      const id = `${role === 'host' ? 's:h:' : 's:c:'}${++streamSeq}`
      const done = deferred<JsonValue>()
      const abort = new AbortController()
      const creditWindow = streamOptions.creditWindow ?? DEFAULT_STREAM_CREDITS
      const failImmediate = (err: RpcError): RpcStream => {
        done.reject(err)
        return {
          id,
          done: done.promise,
          cancel() {},
          [Symbol.asyncIterator]() {
            return {
              next: () => Promise.reject(err)
            }
          }
        }
      }
      if (isReservedMethod(method)) {
        return failImmediate(
          new RpcError(`Reserved RPC method: ${method}`, {
            source: 'local',
            code: 'INVALID_INPUT',
            outcome: 'not-dispatched'
          })
        )
      }
      if (!isJsonObject(params)) {
        return failImmediate(
          new RpcError('Expected object params', {
            source: 'local',
            code: 'INVALID_INPUT',
            outcome: 'not-dispatched'
          })
        )
      }
      if (!Number.isSafeInteger(creditWindow) || creditWindow <= 0 || creditWindow > MAX_STREAM_CREDITS) {
        return failImmediate(
          new RpcError('Invalid stream creditWindow', {
            source: 'local',
            code: 'INVALID_INPUT',
            outcome: 'not-dispatched'
          })
        )
      }
      if (disposed) {
        return failImmediate(
          new RpcError('RPC disconnected', {
            source: 'local',
            code: 'DISCONNECTED',
            outcome: 'not-dispatched'
          })
        )
      }
      if (handshakeState !== 'ready') {
        return failImmediate(
          new RpcError('Sandbox RPC is not ready', {
            source: 'local',
            code: 'NOT_READY',
            outcome: 'not-dispatched'
          })
        )
      }
      if (shuttingDown) {
        return failImmediate(
          new RpcError('RPC peer is shutting down', {
            source: 'local',
            code: 'CANCELLED',
            outcome: 'not-dispatched'
          })
        )
      }

      const state: ConsumerStreamState = {
        id,
        queue: [],
        done,
        abort,
        creditWindow,
        remainingCredits: creditWindow,
        consumedSinceRefill: 0,
        expectedSeq: 0,
        ended: false,
        error: undefined
      }
      activeConsumerStreams.set(id, state)

      const combinedSignal = streamOptions.signal ? AbortSignal.any([streamOptions.signal, abort.signal]) : abort.signal
      const failStream = (err: RpcError) => {
        if (state.ended) return
        state.ended = true
        state.error = err
        abort.abort(err)
        sendStreamControl('$/stream.cancel', { streamId: id })
        activeConsumerStreams.delete(id)
        done.reject(err)
        state.wake?.()
      }
      const cancel = () => {
        failStream(
          new RpcError('RPC stream cancelled', {
            source: 'local',
            code: 'CANCELLED',
            outcome: 'unknown'
          })
        )
      }

      if (streamOptions.signal) {
        if (streamOptions.signal.aborted) cancel()
        else streamOptions.signal.addEventListener('abort', cancel, { once: true })
      }

      if (!state.ended) {
        void sendInternalRequest(
          '$/stream.open',
          { streamId: id, method, params, credits: creditWindow },
          {
            signal: combinedSignal,
            ...(streamOptions.timeoutMs !== undefined ? { timeoutMs: streamOptions.timeoutMs } : {})
          },
          { allowReserved: true, bypassReady: false, countPending: true }
        ).then(
          (res) => {
            if (state.ended) return
            state.ended = true
            activeConsumerStreams.delete(id)
            const finalResult = isJsonObject(res) && 'result' in res ? res.result : null
            done.resolve(finalResult)
            state.wake?.()
          },
          (err) => {
            if (state.ended) return
            state.ended = true
            state.error = err
            activeConsumerStreams.delete(id)
            done.reject(err)
            state.wake?.()
          }
        )
      }

      const refillThreshold = Math.max(1, Math.floor(creditWindow / 2))
      let subscribed = false

      return {
        id,
        done: done.promise,
        cancel,
        async *[Symbol.asyncIterator]() {
          if (subscribed) {
            throw new RpcError('RPC stream has a single consumer', {
              source: 'local',
              code: 'INVALID_INPUT',
              outcome: 'not-dispatched'
            })
          }
          subscribed = true
          try {
            for (;;) {
              if (state.queue.length > 0) {
                const next = state.queue.shift()!
                if (!state.ended) {
                  state.consumedSinceRefill++
                  if (state.consumedSinceRefill >= refillThreshold) {
                    const grant = state.consumedSinceRefill
                    state.consumedSinceRefill = 0
                    state.remainingCredits += grant
                    try {
                      await connection.sendNotification('$/stream.credit', { streamId: id, credits: grant })
                    } catch (error) {
                      state.remainingCredits = Math.max(0, state.remainingCredits - grant)
                      if (!state.ended) {
                        const err = isRpcError(error)
                          ? error
                          : new RpcError(
                              error instanceof Error ? error.message : 'Failed to replenish stream credits',
                              {
                                source: 'local',
                                code: 'DISCONNECTED',
                                outcome: 'unknown'
                              }
                            )
                        failStream(err)
                        throw err
                      }
                    }
                  }
                }
                yield next
                continue
              }
              if (state.ended) {
                if (state.error !== undefined) throw state.error
                return
              }
              await new Promise<void>((resolve) => {
                state.wake = resolve
              })
              state.wake = undefined
            }
          } finally {
            if (!state.ended) cancel()
          }
        }
      }
    },
    async handshake(handshakeOptions = {}) {
      if (role !== 'guest') {
        throw new RpcError('Only guest peers initiate sandbox.hello', {
          source: 'local',
          code: 'INVALID_INPUT',
          outcome: 'not-dispatched'
        })
      }
      const response = await sendInternalRequest('sandbox.hello', { version: RPC_PROTOCOL_VERSION }, handshakeOptions, {
        allowReserved: true,
        bypassReady: true,
        countPending: false
      })
      if (!isJsonObject(response) || response.version !== RPC_PROTOCOL_VERSION || !isJsonObject(response.limits)) {
        throw failProtocol('Invalid sandbox.hello response from host')
      }
      const negotiated = resolveRpcLimits(response.limits)
      limits = negotiated
      reader.updateLimits(negotiated)
      writer.updateLimits(negotiated)
      await connection.sendNotification('sandbox.ready', { version: RPC_PROTOCOL_VERSION })
      handshakeState = 'ready'
      readySignal.resolve()
      options.onReady?.()
      return negotiated
    },
    async sendShutdown() {
      if (shuttingDown) return false
      shuttingDown = true
      if (disposed) return false
      try {
        await connection.sendNotification('sandbox.shutdown', {})
        return true
      } catch {
        return false
      }
    },
    dispose
  }
}

/** Guest helper: register handlers synchronously, perform sandbox.hello/sandbox.ready handshake, and handle sandbox.shutdown. */
export async function connectSandboxRpc(
  configure: (peer: RpcPeer) => undefined | void,
  options: {
    input?: Readable
    output?: Writable
    authorize?: RpcPeerOptions['authorize']
    limits?: Partial<RpcLimits>
    onShutdown?: () => void
    onError?: (error: Error) => void
  } = {}
): Promise<RpcPeerController> {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const peer = createRpcPeer(input, output, {
    role: 'guest',
    handshake: 'required',
    limits: options.limits,
    authorize: options.authorize ?? (async () => true),
    onError: options.onError,
    onShutdown: () => {
      options.onShutdown?.()
      peer.dispose()
      if (input === process.stdin) process.stdin.pause()
    }
  })
  const configured = configure(peer)
  if (configured !== undefined) {
    peer.dispose()
    throw new RpcError('configure must return undefined synchronously', {
      source: 'local',
      code: 'INVALID_INPUT',
      outcome: 'not-dispatched'
    })
  }
  await peer.handshake()
  return peer
}

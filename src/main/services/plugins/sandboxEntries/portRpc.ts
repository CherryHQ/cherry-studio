import type { MessagePort, Transferable } from 'node:worker_threads'

import { PluginError, PluginErrorCode, type RpcOutcome } from '@cherrystudio/plugin-sdk'

import type { PortFrame, SerializedPortError } from './protocol'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_CREDIT_WINDOW = 16
const MAX_CREDIT_WINDOW = 256

export class PortRpcError extends Error {
  readonly code: PluginErrorCode | number
  readonly outcome?: RpcOutcome
  readonly data?: unknown

  constructor(
    code: PluginErrorCode | number,
    message: string,
    options?: { readonly outcome?: RpcOutcome; readonly data?: unknown }
  ) {
    super(message)
    this.name = 'PortRpcError'
    this.code = code
    if (options?.outcome !== undefined) this.outcome = options.outcome
    if (options?.data !== undefined) this.data = options.data
  }

  toJSON(): SerializedPortError {
    return {
      code: this.code,
      message: this.message,
      ...(this.outcome !== undefined ? { outcome: this.outcome } : {}),
      ...(this.data !== undefined ? { data: this.data } : {})
    }
  }

  static fromJSON(json: SerializedPortError): PortRpcError {
    return new PortRpcError(json.code, json.message, {
      outcome: json.outcome,
      data: json.data
    })
  }
}

export function serializePortError(error: unknown, fallbackOutcome?: RpcOutcome): SerializedPortError {
  if (error instanceof PortRpcError) {
    return error.toJSON()
  }
  if (error instanceof PluginError) {
    return {
      code: error.code,
      message: error.message,
      outcome: error.outcome ?? fallbackOutcome,
      ...(error.data !== undefined ? { data: error.data } : {})
    }
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    const code =
      typeof record.code === 'string' || typeof record.code === 'number' ? record.code : PluginErrorCode.INTERNAL
    const message = typeof record.message === 'string' ? record.message : String(error)
    const outcome =
      record.outcome === 'not-dispatched' || record.outcome === 'unknown' || record.outcome === 'response-received'
        ? record.outcome
        : fallbackOutcome
    return {
      code,
      message,
      ...(outcome !== undefined ? { outcome } : {}),
      ...(record.data !== undefined ? { data: record.data } : {})
    }
  }
  return {
    code: PluginErrorCode.INTERNAL,
    message: String(error),
    ...(fallbackOutcome !== undefined ? { outcome: fallbackOutcome } : {})
  }
}

export interface PortStreamSink {
  push(chunk: unknown): Promise<void>
}

export interface PortRpcStream extends AsyncIterable<unknown> {
  readonly id: string
  readonly done: Promise<unknown>
  cancel(): void
}

export interface PortRpcRequestOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface PortRpcStreamOptions extends PortRpcRequestOptions {
  readonly creditWindow?: number
}

export interface PortRpcOptions {
  readonly defaultTimeoutMs?: number
  readonly defaultCreditWindow?: number
  readonly maxCreditWindow?: number
  readonly onError?: (error: Error) => void
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly cleanup: () => void
  settled: boolean
}

interface ConsumerStreamState {
  readonly id: string
  readonly queue: unknown[]
  readonly creditWindow: number
  readonly abort: AbortController
  readonly resolveDone: (value: unknown) => void
  readonly rejectDone: (reason: unknown) => void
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
  ended: boolean
  wakeCredit?: () => void
}

function collectTransferables(value: unknown, out: Set<ArrayBuffer>, seen: WeakSet<object>): void {
  if (value === null || typeof value !== 'object') return
  if (seen.has(value)) return
  seen.add(value)

  if (value instanceof ArrayBuffer) {
    if (!value.detached) out.add(value)
    return
  }
  if (value instanceof Uint8Array) {
    const buf = value.buffer
    if (
      buf instanceof ArrayBuffer &&
      !buf.detached &&
      value.byteOffset === 0 &&
      value.byteLength === buf.byteLength &&
      buf.byteLength > 0
    ) {
      out.add(buf)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectTransferables(item, out, seen)
    }
    return
  }
  // Only walk plain objects to avoid enumerating exotic prototypes.
  const proto = Object.getPrototypeOf(value)
  if (proto === Object.prototype || proto === null) {
    for (const key of Object.keys(value)) {
      collectTransferables((value as Record<string, unknown>)[key], out, seen)
    }
  }
}

function extractTransferList(frame: PortFrame): Transferable[] {
  const buffers = new Set<ArrayBuffer>()
  collectTransferables(frame, buffers, new WeakSet())
  return [...buffers]
}

export class PortRpcClient {
  private readonly port: MessagePort
  private readonly defaultTimeoutMs: number
  private readonly defaultCreditWindow: number
  private readonly maxCreditWindow: number
  private readonly onError?: (error: Error) => void

  private readonly handlers = new Map<
    string,
    (params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
  >()
  private readonly prefixHandlers: Array<{
    readonly prefix: string
    readonly handler: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
  }> = []
  private readonly streamHandlers = new Map<
    string,
    (params: Record<string, unknown>, sink: PortStreamSink, signal: AbortSignal) => Promise<unknown>
  >()
  private readonly prefixStreamHandlers: Array<{
    readonly prefix: string
    readonly handler: (
      method: string,
      params: Record<string, unknown>,
      sink: PortStreamSink,
      signal: AbortSignal
    ) => Promise<unknown>
  }> = []
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>()
  private readonly pendingRequests = new Map<number, PendingRequest>()
  private readonly inboundRequests = new Map<number, AbortController>()
  private readonly consumerStreams = new Map<string, ConsumerStreamState>()
  private readonly producerStreams = new Map<string, ProducerStreamState>()

  private nextRequestId = 0
  private nextStreamId = 0
  private disposed = false

  private readonly messageListener = (raw: unknown) => {
    this.handleMessage(raw)
  }

  private readonly closeListener = () => {
    this.dispose(new PortRpcError(PluginErrorCode.UNAVAILABLE, 'MessagePort closed', { outcome: 'unknown' }))
  }

  constructor(port: MessagePort, options: PortRpcOptions = {}) {
    this.port = port
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    this.defaultCreditWindow = options.defaultCreditWindow ?? DEFAULT_CREDIT_WINDOW
    this.maxCreditWindow = options.maxCreditWindow ?? MAX_CREDIT_WINDOW
    this.onError = options.onError

    this.port.on('message', this.messageListener)
    this.port.on('close', this.closeListener)
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  handle(
    method: string,
    handler: (params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
  ): { dispose(): void } {
    if (this.disposed) {
      throw new PortRpcError(PluginErrorCode.UNAVAILABLE, 'PortRpcClient is disposed', { outcome: 'not-dispatched' })
    }
    if (this.handlers.has(method) || this.streamHandlers.has(method)) {
      throw new PortRpcError(PluginErrorCode.INVALID_ARGUMENT, `Duplicate handler for "${method}"`, {
        outcome: 'not-dispatched'
      })
    }
    this.handlers.set(method, handler)
    return {
      dispose: () => {
        if (this.handlers.get(method) === handler) this.handlers.delete(method)
      }
    }
  }

  handleStream(
    method: string,
    handler: (params: Record<string, unknown>, sink: PortStreamSink, signal: AbortSignal) => Promise<unknown>
  ): { dispose(): void } {
    if (this.disposed) {
      throw new PortRpcError(PluginErrorCode.UNAVAILABLE, 'PortRpcClient is disposed', { outcome: 'not-dispatched' })
    }
    if (this.handlers.has(method) || this.streamHandlers.has(method)) {
      throw new PortRpcError(PluginErrorCode.INVALID_ARGUMENT, `Duplicate stream handler for "${method}"`, {
        outcome: 'not-dispatched'
      })
    }
    this.streamHandlers.set(method, handler)
    return {
      dispose: () => {
        if (this.streamHandlers.get(method) === handler) this.streamHandlers.delete(method)
      }
    }
  }

  handlePrefix(
    prefix: string,
    handler: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
  ): { dispose(): void } {
    if (this.disposed) {
      throw new PortRpcError(PluginErrorCode.UNAVAILABLE, 'PortRpcClient is disposed', { outcome: 'not-dispatched' })
    }
    const entry = { prefix, handler }
    this.prefixHandlers.push(entry)
    return {
      dispose: () => {
        const index = this.prefixHandlers.indexOf(entry)
        if (index >= 0) this.prefixHandlers.splice(index, 1)
      }
    }
  }

  handleStreamPrefix(
    prefix: string,
    handler: (
      method: string,
      params: Record<string, unknown>,
      sink: PortStreamSink,
      signal: AbortSignal
    ) => Promise<unknown>
  ): { dispose(): void } {
    if (this.disposed) {
      throw new PortRpcError(PluginErrorCode.UNAVAILABLE, 'PortRpcClient is disposed', { outcome: 'not-dispatched' })
    }
    const entry = { prefix, handler }
    this.prefixStreamHandlers.push(entry)
    return {
      dispose: () => {
        const index = this.prefixStreamHandlers.indexOf(entry)
        if (index >= 0) this.prefixStreamHandlers.splice(index, 1)
      }
    }
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): { dispose(): void } {
    let set = this.listeners.get(method)
    if (!set) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(listener)
    return {
      dispose: () => {
        set?.delete(listener)
        if (set && set.size === 0) this.listeners.delete(method)
      }
    }
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.disposed) return
    this.postFrame({ type: 'notify', method, params })
  }

  request(method: string, params: Record<string, unknown>, options: PortRpcRequestOptions = {}): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(
        new PortRpcError(PluginErrorCode.UNAVAILABLE, 'PortRpcClient is disposed', { outcome: 'not-dispatched' })
      )
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        new PortRpcError(PluginErrorCode.CANCELLED, 'Request cancelled before dispatch', { outcome: 'not-dispatched' })
      )
    }

    const id = ++this.nextRequestId
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs

    return new Promise<unknown>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        const entry = this.pendingRequests.get(id)
        if (!entry || entry.settled) return
        entry.settled = true
        this.pendingRequests.delete(id)
        entry.cleanup()
        if (!this.disposed) {
          this.postFrame({ type: 'cancel', id })
        }
        reject(new PortRpcError(PluginErrorCode.CANCELLED, 'Request cancelled', { outcome: 'unknown' }))
      }

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }

      const entry: PendingRequest = {
        resolve,
        reject,
        cleanup,
        settled: false
      }
      this.pendingRequests.set(id, entry)

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          if (entry.settled) return
          entry.settled = true
          this.pendingRequests.delete(id)
          cleanup()
          if (!this.disposed) {
            this.postFrame({ type: 'cancel', id })
          }
          reject(new PortRpcError(PluginErrorCode.TIMEOUT, `Request "${method}" timed out`, { outcome: 'unknown' }))
        }, timeoutMs)
      }

      options.signal?.addEventListener('abort', onAbort, { once: true })

      try {
        this.postFrame({ type: 'req', id, method, params })
      } catch (err) {
        if (!entry.settled) {
          entry.settled = true
          this.pendingRequests.delete(id)
          cleanup()
          reject(
            new PortRpcError(PluginErrorCode.INTERNAL, err instanceof Error ? err.message : String(err), {
              outcome: 'not-dispatched'
            })
          )
        }
      }
    })
  }

  requestStream(method: string, params: Record<string, unknown>, options: PortRpcStreamOptions = {}): PortRpcStream {
    const streamId = `ps:${++this.nextStreamId}`
    const creditWindow = options.creditWindow ?? this.defaultCreditWindow

    let resolveDone!: (value: unknown) => void
    let rejectDone!: (reason: unknown) => void
    const done = new Promise<unknown>((resolve, reject) => {
      resolveDone = resolve
      rejectDone = reject
    })
    // Prevent unhandled rejection if caller iterates without awaiting .done separately.
    void done.catch(() => undefined)

    const failImmediate = (err: PortRpcError): PortRpcStream => {
      rejectDone(err)
      return {
        id: streamId,
        done,
        cancel() {},
        [Symbol.asyncIterator]() {
          return { next: () => Promise.reject(err) }
        }
      }
    }

    if (this.disposed) {
      return failImmediate(
        new PortRpcError(PluginErrorCode.UNAVAILABLE, 'PortRpcClient is disposed', { outcome: 'not-dispatched' })
      )
    }
    if (!Number.isSafeInteger(creditWindow) || creditWindow <= 0 || creditWindow > this.maxCreditWindow) {
      return failImmediate(
        new PortRpcError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid stream creditWindow', { outcome: 'not-dispatched' })
      )
    }
    if (options.signal?.aborted) {
      return failImmediate(
        new PortRpcError(PluginErrorCode.CANCELLED, 'Stream cancelled before dispatch', { outcome: 'not-dispatched' })
      )
    }

    const abort = new AbortController()
    const state: ConsumerStreamState = {
      id: streamId,
      queue: [],
      creditWindow,
      abort,
      resolveDone,
      rejectDone,
      remainingCredits: creditWindow,
      consumedSinceRefill: 0,
      expectedSeq: 0,
      ended: false,
      error: undefined
    }
    this.consumerStreams.set(streamId, state)

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const cleanupListeners = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    const failStream = (err: PortRpcError, notifyRemote: boolean) => {
      if (state.ended) return
      state.ended = true
      state.error = err
      cleanupListeners()
      this.consumerStreams.delete(streamId)
      abort.abort(err)
      if (notifyRemote && !this.disposed) {
        this.postFrame({ type: 'stream.cancel', streamId })
      }
      rejectDone(err)
      state.wake?.()
    }

    const onAbort = () => {
      failStream(new PortRpcError(PluginErrorCode.CANCELLED, 'Stream cancelled', { outcome: 'unknown' }), true)
    }

    if (options.timeoutMs !== undefined && options.timeoutMs > 0 && Number.isFinite(options.timeoutMs)) {
      timeoutTimer = setTimeout(() => {
        failStream(
          new PortRpcError(PluginErrorCode.TIMEOUT, `Stream "${method}" timed out`, { outcome: 'unknown' }),
          true
        )
      }, options.timeoutMs)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      this.postFrame({ type: 'stream.open', streamId, method, params, credits: creditWindow })
    } catch (err) {
      failStream(
        new PortRpcError(PluginErrorCode.INTERNAL, err instanceof Error ? err.message : String(err), {
          outcome: 'not-dispatched'
        }),
        false
      )
    }

    const refillThreshold = Math.max(1, Math.floor(creditWindow / 2))
    let subscribed = false

    const onDone = () => cleanupListeners()
    void done.then(onDone, onDone)

    return {
      id: streamId,
      done,
      cancel: () => {
        failStream(new PortRpcError(PluginErrorCode.CANCELLED, 'Stream cancelled', { outcome: 'unknown' }), true)
      },
      [Symbol.asyncIterator]: () => {
        if (subscribed) {
          throw new PortRpcError(PluginErrorCode.INVALID_ARGUMENT, 'PortRpcStream has a single consumer', {
            outcome: 'not-dispatched'
          })
        }
        subscribed = true
        return this.iterateConsumerStream(state, refillThreshold, () => {
          if (!state.ended) {
            failStream(
              new PortRpcError(PluginErrorCode.CANCELLED, 'Stream consumer closed', { outcome: 'unknown' }),
              true
            )
          }
        })
      }
    }
  }

  dispose(reason?: Error): void {
    if (this.disposed) return
    this.disposed = true

    const disconnectError =
      reason instanceof PortRpcError
        ? reason
        : new PortRpcError(PluginErrorCode.UNAVAILABLE, reason?.message ?? 'PortRpcClient disposed', {
            outcome: 'unknown'
          })

    for (const [id, entry] of this.pendingRequests.entries()) {
      if (!entry.settled) {
        entry.settled = true
        entry.cleanup()
        entry.reject(disconnectError)
      }
      this.pendingRequests.delete(id)
    }

    for (const abort of this.inboundRequests.values()) {
      abort.abort(disconnectError)
    }
    this.inboundRequests.clear()

    for (const producer of this.producerStreams.values()) {
      producer.ended = true
      producer.abort.abort(disconnectError)
      producer.wakeCredit?.()
    }
    this.producerStreams.clear()

    for (const consumer of this.consumerStreams.values()) {
      if (!consumer.ended) {
        consumer.ended = true
        consumer.error = disconnectError
        consumer.rejectDone(disconnectError)
        consumer.wake?.()
      }
    }
    this.consumerStreams.clear()

    this.handlers.clear()
    this.prefixHandlers.length = 0
    this.streamHandlers.clear()
    this.prefixStreamHandlers.length = 0
    this.listeners.clear()

    this.port.off('message', this.messageListener)
    this.port.off('close', this.closeListener)
    try {
      this.port.close()
    } catch {
      // Ignore close errors on already-closed ports.
    }
  }

  private async *iterateConsumerStream(
    state: ConsumerStreamState,
    refillThreshold: number,
    onEarlyExit: () => void
  ): AsyncGenerator<unknown> {
    try {
      for (;;) {
        if (state.queue.length > 0) {
          const item = state.queue.shift()
          if (!state.ended) {
            state.consumedSinceRefill++
            if (state.consumedSinceRefill >= refillThreshold) {
              const grant = state.consumedSinceRefill
              state.consumedSinceRefill = 0
              state.remainingCredits += grant
              if (!this.disposed) {
                this.postFrame({ type: 'stream.credit', streamId: state.id, credits: grant })
              }
            }
          }
          yield item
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
      onEarlyExit()
    }
  }

  private postFrame(frame: PortFrame): void {
    const transferList = extractTransferList(frame)
    if (transferList.length > 0) {
      this.port.postMessage(frame, transferList)
    } else {
      this.port.postMessage(frame)
    }
  }

  private handleMessage(raw: unknown): void {
    if (this.disposed) return
    if (typeof raw !== 'object' || raw === null || !('type' in raw)) return
    const frame = raw as PortFrame

    switch (frame.type) {
      case 'req':
        void this.handleInboundRequest(frame)
        break
      case 'res':
        this.handleInboundResponse(frame)
        break
      case 'err':
        this.handleInboundError(frame)
        break
      case 'cancel':
        this.inboundRequests.get(frame.id)?.abort()
        break
      case 'notify':
        this.handleInboundNotification(frame)
        break
      case 'stream.open':
        void this.handleInboundStreamOpen(frame)
        break
      case 'stream.chunk':
        this.handleInboundStreamChunk(frame)
        break
      case 'stream.credit':
        this.handleInboundStreamCredit(frame)
        break
      case 'stream.end':
        this.handleInboundStreamEnd(frame)
        break
      case 'stream.err':
        this.handleInboundStreamError(frame)
        break
      case 'stream.cancel':
        this.handleInboundStreamCancel(frame)
        break
    }
  }

  private async handleInboundRequest(frame: Extract<PortFrame, { type: 'req' }>): Promise<void> {
    const exactHandler = this.handlers.get(frame.method)
    const prefixEntry = exactHandler
      ? undefined
      : this.prefixHandlers.find((item) => frame.method.startsWith(item.prefix))
    if (!exactHandler && !prefixEntry) {
      this.postFrame({
        type: 'err',
        id: frame.id,
        error: {
          code: PluginErrorCode.NOT_FOUND,
          message: `Method "${frame.method}" not found`,
          outcome: 'not-dispatched'
        }
      })
      return
    }

    const abort = new AbortController()
    this.inboundRequests.set(frame.id, abort)
    try {
      const result = exactHandler
        ? await exactHandler(frame.params, abort.signal)
        : await prefixEntry!.handler(frame.method, frame.params, abort.signal)
      if (!this.disposed) {
        this.postFrame({ type: 'res', id: frame.id, result })
      }
    } catch (err) {
      if (!this.disposed) {
        const error = abort.signal.aborted
          ? { code: PluginErrorCode.CANCELLED, message: 'Request cancelled', outcome: 'unknown' as const }
          : serializePortError(err, 'response-received')
        this.postFrame({ type: 'err', id: frame.id, error })
      }
    } finally {
      this.inboundRequests.delete(frame.id)
    }
  }

  private handleInboundResponse(frame: Extract<PortFrame, { type: 'res' }>): void {
    const entry = this.pendingRequests.get(frame.id)
    if (!entry || entry.settled) return
    entry.settled = true
    this.pendingRequests.delete(frame.id)
    entry.cleanup()
    entry.resolve(frame.result)
  }

  private handleInboundError(frame: Extract<PortFrame, { type: 'err' }>): void {
    const entry = this.pendingRequests.get(frame.id)
    if (!entry || entry.settled) return
    entry.settled = true
    this.pendingRequests.delete(frame.id)
    entry.cleanup()
    entry.reject(PortRpcError.fromJSON(frame.error))
  }

  private handleInboundNotification(frame: Extract<PortFrame, { type: 'notify' }>): void {
    const set = this.listeners.get(frame.method)
    if (!set || set.size === 0) return
    for (const listener of [...set]) {
      try {
        listener(frame.params)
      } catch (err) {
        this.onError?.(err instanceof Error ? err : new Error(String(err)))
      }
    }
  }

  private async handleInboundStreamOpen(frame: Extract<PortFrame, { type: 'stream.open' }>): Promise<void> {
    const exactHandler = this.streamHandlers.get(frame.method)
    const prefixEntry = exactHandler
      ? undefined
      : this.prefixStreamHandlers.find((item) => frame.method.startsWith(item.prefix))
    if (!exactHandler && !prefixEntry) {
      this.postFrame({
        type: 'stream.err',
        streamId: frame.streamId,
        error: {
          code: PluginErrorCode.NOT_FOUND,
          message: `Stream method "${frame.method}" not found`,
          outcome: 'not-dispatched'
        }
      })
      return
    }

    if (
      this.producerStreams.has(frame.streamId) ||
      !Number.isSafeInteger(frame.credits) ||
      frame.credits <= 0 ||
      frame.credits > this.maxCreditWindow
    ) {
      this.postFrame({
        type: 'stream.err',
        streamId: frame.streamId,
        error: {
          code: PluginErrorCode.INVALID_ARGUMENT,
          message: 'Invalid stream open parameters',
          outcome: 'not-dispatched'
        }
      })
      return
    }

    const abort = new AbortController()
    const producer: ProducerStreamState = {
      id: frame.streamId,
      abort,
      credits: frame.credits,
      seq: 0,
      ended: false
    }
    this.producerStreams.set(frame.streamId, producer)

    const sink: PortStreamSink = {
      push: async (chunk: unknown) => {
        if (this.disposed || producer.ended || abort.signal.aborted) {
          throw new PortRpcError(PluginErrorCode.CANCELLED, 'Stream cancelled', { outcome: 'unknown' })
        }
        while (producer.credits <= 0) {
          await new Promise<void>((resolve) => {
            producer.wakeCredit = resolve
          })
          producer.wakeCredit = undefined
          if (this.disposed || producer.ended || abort.signal.aborted) {
            throw new PortRpcError(PluginErrorCode.CANCELLED, 'Stream cancelled', { outcome: 'unknown' })
          }
        }
        producer.credits--
        const seq = producer.seq++
        this.postFrame({ type: 'stream.chunk', streamId: frame.streamId, seq, data: chunk })
      }
    }

    try {
      const result = exactHandler
        ? await exactHandler(frame.params, sink, abort.signal)
        : await prefixEntry!.handler(frame.method, frame.params, sink, abort.signal)
      if (!this.disposed && !producer.ended) {
        this.postFrame({ type: 'stream.end', streamId: frame.streamId, result })
      }
    } catch (err) {
      if (!this.disposed && !producer.ended) {
        const error = abort.signal.aborted
          ? { code: PluginErrorCode.CANCELLED, message: 'Stream cancelled', outcome: 'unknown' as const }
          : serializePortError(err, 'response-received')
        this.postFrame({ type: 'stream.err', streamId: frame.streamId, error })
      }
    } finally {
      producer.ended = true
      producer.wakeCredit?.()
      this.producerStreams.delete(frame.streamId)
    }
  }

  private handleInboundStreamChunk(frame: Extract<PortFrame, { type: 'stream.chunk' }>): void {
    const stream = this.consumerStreams.get(frame.streamId)
    if (!stream || stream.ended) return
    if (frame.seq !== stream.expectedSeq || stream.remainingCredits <= 0) {
      stream.ended = true
      const err = new PortRpcError(PluginErrorCode.INTERNAL, 'Stream sequence or credit violation', {
        outcome: 'response-received'
      })
      stream.error = err
      this.consumerStreams.delete(frame.streamId)
      stream.rejectDone(err)
      stream.wake?.()
      return
    }
    stream.expectedSeq++
    stream.remainingCredits--
    stream.queue.push(frame.data)
    stream.wake?.()
  }

  private handleInboundStreamCredit(frame: Extract<PortFrame, { type: 'stream.credit' }>): void {
    const producer = this.producerStreams.get(frame.streamId)
    if (!producer || producer.ended) return
    if (!Number.isSafeInteger(frame.credits) || frame.credits <= 0) return
    producer.credits = Math.min(this.maxCreditWindow, producer.credits + frame.credits)
    producer.wakeCredit?.()
  }

  private handleInboundStreamEnd(frame: Extract<PortFrame, { type: 'stream.end' }>): void {
    const stream = this.consumerStreams.get(frame.streamId)
    if (!stream || stream.ended) return
    stream.ended = true
    this.consumerStreams.delete(frame.streamId)
    stream.resolveDone(frame.result)
    stream.wake?.()
  }

  private handleInboundStreamError(frame: Extract<PortFrame, { type: 'stream.err' }>): void {
    const stream = this.consumerStreams.get(frame.streamId)
    if (!stream || stream.ended) return
    stream.ended = true
    const err = PortRpcError.fromJSON(frame.error)
    stream.error = err
    this.consumerStreams.delete(frame.streamId)
    stream.rejectDone(err)
    stream.wake?.()
  }

  private handleInboundStreamCancel(frame: Extract<PortFrame, { type: 'stream.cancel' }>): void {
    const producer = this.producerStreams.get(frame.streamId)
    if (!producer || producer.ended) return
    producer.ended = true
    producer.abort.abort(
      new PortRpcError(PluginErrorCode.CANCELLED, 'Stream cancelled by consumer', { outcome: 'unknown' })
    )
    producer.wakeCredit?.()
  }
}

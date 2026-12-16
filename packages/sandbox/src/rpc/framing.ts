import type { Readable, Writable } from 'node:stream'

import { AbstractMessageReader, AbstractMessageWriter, type DataCallback, type Message } from 'vscode-jsonrpc/node'

import type { RpcLimits } from '../types.js'
import { RpcError } from './RpcError.js'

const HEADER_DELIMITER = Buffer.from('\r\n\r\n', 'ascii')
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function isAllowedContentType(raw: string): boolean {
  const parts = raw
    .split(';')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
  if (parts.length === 0) return false
  if (parts[0] !== 'application/vscode-jsonrpc' && parts[0] !== 'application/json') return false
  for (const param of parts.slice(1)) {
    if (param === 'charset=utf-8' || param === 'charset=utf8') continue
    return false
  }
  return true
}

function isControlMessage(msg: Message): boolean {
  if ('result' in msg || 'error' in msg) return true
  if ('method' in msg && typeof msg.method === 'string') {
    return (
      msg.method === '$/cancelRequest' ||
      msg.method === 'sandbox.shutdown' ||
      msg.method === '$/stream.cancel' ||
      msg.method === '$/stream.credit'
    )
  }
  return false
}

export interface BoundedReaderOptions {
  isLiveRequestId?: (id: string | number) => boolean
}

export class BoundedMessageReader extends AbstractMessageReader {
  private limits: RpcLimits
  private callback: DataCallback | undefined
  private chunks: Buffer[] = []
  private headOffset = 0
  private bufferedBytes = 0
  private expectedBodyBytes = -1
  private currentHeaderBytes = 0
  private queuedDispatchBytes = 0
  private pausedForDispatch = false
  private pendingTails: Buffer[] = []
  private pendingTailBytes = 0
  private draining = false
  private streamEnded = false
  private currentCallbackMessage: Message | undefined
  private frameTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private failed = false
  private disposed = false
  private readonly remoteErrorIds = new Set<string | number>()
  private readonly queuedMessageBytes = new WeakMap<Message, number>()
  private readonly isLiveRequestId?: (id: string | number) => boolean

  private readonly onDataBound = (chunk: Buffer | string) => {
    this.handleData(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }

  private readonly onErrorBound = (error: Error) => {
    // Keep error listener installed until close so stream errors never escape uncaught after dispose.
    if (this.disposed) return
    this.failProtocol(
      error instanceof RpcError
        ? error
        : new RpcError(error.message, {
            source: 'local',
            code: 'DISCONNECTED',
            outcome: 'unknown'
          })
    )
  }

  private readonly onCloseBound = () => {
    this.input.off('error', this.onErrorBound)
    this.input.off('end', this.onCloseBound)
    this.input.off('close', this.onCloseBound)
    if (this.closed || this.disposed) return
    if (this.pendingTailBytes > 0) {
      this.streamEnded = true
      return
    }
    this.finishClose()
  }

  private finishClose(): void {
    if (this.closed || this.disposed) return
    this.closed = true
    this.clearFrameTimer()
    this.fireClose()
  }

  constructor(
    private readonly input: Readable,
    limits: RpcLimits,
    options?: BoundedReaderOptions
  ) {
    super()
    this.limits = limits
    this.isLiveRequestId = options?.isLiveRequestId
  }

  updateLimits(limits: RpcLimits): void {
    this.limits = limits
  }

  consumeRemoteErrorId(id: string | number): boolean {
    return this.remoteErrorIds.delete(id)
  }

  deleteRemoteErrorId(id: string | number): void {
    this.remoteErrorIds.delete(id)
  }

  /** Releases the message currently being synchronously handled inside callback (e.g. $/cancelRequest). */
  releaseCurrentMessage(): void {
    if (this.currentCallbackMessage) {
      const current = this.currentCallbackMessage
      this.currentCallbackMessage = undefined
      this.releaseDispatched(current)
    }
  }

  /** Called by vscode-jsonrpc messageStrategy when a queued message is shifted for dispatch. */
  releaseDispatched(msg: Message): void {
    const bytes = this.queuedMessageBytes.get(msg)
    if (bytes !== undefined) {
      this.queuedMessageBytes.delete(msg)
      this.queuedDispatchBytes = Math.max(0, this.queuedDispatchBytes - bytes)
    }
    if (this.disposed || this.failed || this.draining) return
    this.drainPendingTails()
    this.drainBuffer()
    if (this.disposed || this.failed) return
    if (
      this.pausedForDispatch &&
      this.pendingTailBytes === 0 &&
      this.queuedDispatchBytes + this.bufferedBytes <= Math.floor(this.limits.maxBufferedBytes / 2)
    ) {
      this.pausedForDispatch = false
      if (this.streamEnded) this.finishClose()
      else this.input.resume()
    }
  }

  /** Exposed for bounded-retention contract verification. */
  get retainedStats() {
    return {
      bufferedBytes: this.bufferedBytes,
      queuedDispatchBytes: this.queuedDispatchBytes,
      pendingTailBytes: this.pendingTailBytes,
      remoteErrorIdCount: this.remoteErrorIds.size
    }
  }

  listen(callback: DataCallback) {
    this.callback = callback
    this.input.on('data', this.onDataBound)
    this.input.on('error', this.onErrorBound)
    this.input.on('end', this.onCloseBound)
    this.input.on('close', this.onCloseBound)
    return {
      dispose: () => this.dispose()
    }
  }

  override dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearFrameTimer()
    this.input.off('data', this.onDataBound)
    if (this.closed || this.input.closed) {
      this.input.off('error', this.onErrorBound)
      this.input.off('end', this.onCloseBound)
      this.input.off('close', this.onCloseBound)
    }
    this.chunks = []
    this.headOffset = 0
    this.bufferedBytes = 0
    this.queuedDispatchBytes = 0
    this.pendingTails = []
    this.pendingTailBytes = 0
    this.remoteErrorIds.clear()
    super.dispose()
  }

  private failProtocol(error: RpcError | string): void {
    if (this.disposed || this.failed) return
    this.failed = true
    const rpcError =
      typeof error === 'string'
        ? new RpcError(error, { source: 'local', code: 'PROTOCOL_ERROR', outcome: 'unknown' })
        : error
    this.clearFrameTimer()
    this.chunks = []
    this.headOffset = 0
    this.bufferedBytes = 0
    this.pendingTails = []
    this.pendingTailBytes = 0
    this.input.pause()
    this.fireError(rpcError)
  }

  private startFrameTimer(): void {
    if (this.frameTimer || this.disposed) return
    this.frameTimer = setTimeout(() => {
      this.frameTimer = undefined
      this.failProtocol('RPC frame timed out before completion')
    }, this.limits.frameTimeoutMs)
  }

  private clearFrameTimer(): void {
    if (this.frameTimer) {
      clearTimeout(this.frameTimer)
      this.frameTimer = undefined
    }
  }

  private peekBytes(limit: number): Buffer {
    const target = Math.min(limit, this.bufferedBytes)
    if (target === 0) return Buffer.alloc(0)
    const first = this.chunks[0]
    const firstAvail = first.byteLength - this.headOffset
    if (firstAvail >= target) return first.subarray(this.headOffset, this.headOffset + target)
    const out = Buffer.allocUnsafe(target)
    let written = 0
    for (let i = 0; i < this.chunks.length && written < target; i++) {
      const start = i === 0 ? this.headOffset : 0
      const slice = this.chunks[i].subarray(
        start,
        start + Math.min(this.chunks[i].byteLength - start, target - written)
      )
      slice.copy(out, written)
      written += slice.byteLength
    }
    return out
  }

  private consumeBytes(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0)
    const first = this.chunks[0]
    const firstAvail = first.byteLength - this.headOffset
    if (firstAvail >= count) {
      const out = first.subarray(this.headOffset, this.headOffset + count)
      this.headOffset += count
      this.bufferedBytes -= count
      if (this.headOffset === first.byteLength) {
        this.chunks.shift()
        this.headOffset = 0
      }
      return out
    }
    const out = Buffer.allocUnsafe(count)
    let written = 0
    while (written < count) {
      const chunk = this.chunks[0]
      const avail = chunk.byteLength - this.headOffset
      const take = Math.min(avail, count - written)
      chunk.copy(out, written, this.headOffset, this.headOffset + take)
      written += take
      this.headOffset += take
      this.bufferedBytes -= take
      if (this.headOffset === chunk.byteLength) {
        this.chunks.shift()
        this.headOffset = 0
      }
    }
    return out
  }

  private handleData(chunk: Buffer): void {
    if (this.disposed || this.failed || chunk.byteLength === 0) return
    if (this.pausedForDispatch) {
      const total = this.bufferedBytes + this.queuedDispatchBytes + this.pendingTailBytes + chunk.byteLength
      if (total > this.limits.maxBufferedBytes) {
        this.failProtocol('RPC inbound buffer limit exceeded')
        return
      }
      this.pendingTails.push(chunk)
      this.pendingTailBytes += chunk.byteLength
      return
    }
    this.ingestChunk(chunk)
  }

  private drainPendingTails(): void {
    while (this.pendingTails.length > 0 && !this.disposed && !this.failed) {
      if (this.queuedDispatchBytes >= this.limits.maxBufferedBytes) {
        this.pausedForDispatch = true
        this.input.pause()
        return
      }
      const next = this.pendingTails.shift()!
      this.pendingTailBytes = Math.max(0, this.pendingTailBytes - next.byteLength)
      this.ingestChunk(next, true)
    }
  }

  private ingestChunk(chunk: Buffer, fromPendingTail = false): void {
    let offset = 0
    while (offset < chunk.byteLength && !this.disposed && !this.failed) {
      if (this.queuedDispatchBytes >= this.limits.maxBufferedBytes) {
        this.pausedForDispatch = true
        this.input.pause()
        const rest = chunk.subarray(offset)
        if (fromPendingTail) this.pendingTails.unshift(rest)
        else this.pendingTails.push(rest)
        this.pendingTailBytes += rest.byteLength
        return
      }
      const space = this.limits.maxBufferedBytes - this.bufferedBytes
      if (space <= 0) {
        this.failProtocol('RPC inbound buffer limit exceeded')
        return
      }
      const take = Math.min(chunk.byteLength - offset, space)
      const slice = chunk.subarray(offset, offset + take)
      offset += take
      const wasEmpty = this.bufferedBytes === 0
      this.chunks.push(slice)
      this.bufferedBytes += slice.byteLength
      if (wasEmpty) this.startFrameTimer()
      this.drainBuffer()
    }
  }

  private drainBuffer(): void {
    if (this.draining) return
    this.draining = true
    try {
      while (this.bufferedBytes > 0 && !this.disposed && !this.failed) {
        if (this.queuedDispatchBytes >= this.limits.maxBufferedBytes) {
          this.pausedForDispatch = true
          this.input.pause()
          return
        }
        if (this.expectedBodyBytes === -1) {
          const searchLimit = this.limits.maxHeaderBytes + HEADER_DELIMITER.byteLength
          const window = this.peekBytes(searchLimit)
          const delimIndex = window.indexOf(HEADER_DELIMITER)
          if (delimIndex === -1) {
            if (this.bufferedBytes >= searchLimit) {
              this.failProtocol('RPC header exceeds maxHeaderBytes')
            }
            return
          }
          if (delimIndex > this.limits.maxHeaderBytes) {
            this.failProtocol('RPC header exceeds maxHeaderBytes')
            return
          }
          const headerTotalBytes = delimIndex + HEADER_DELIMITER.byteLength
          const rawHeader = this.consumeBytes(headerTotalBytes).subarray(0, delimIndex)
          const contentLength = this.parseHeader(rawHeader)
          if (contentLength === null) return
          this.currentHeaderBytes = headerTotalBytes
          this.expectedBodyBytes = contentLength
        }

        if (this.bufferedBytes < this.expectedBodyBytes) return
        const bodyBytes = this.expectedBodyBytes
        const frameBytes = this.currentHeaderBytes + bodyBytes
        const body = this.consumeBytes(bodyBytes)
        this.expectedBodyBytes = -1
        this.currentHeaderBytes = 0
        this.clearFrameTimer()
        if (this.bufferedBytes > 0) this.startFrameTimer()

        let parsed: unknown
        try {
          const text = UTF8_DECODER.decode(body)
          parsed = JSON.parse(text)
        } catch {
          this.failProtocol('Invalid UTF-8 JSON-RPC frame body')
          return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed as Message).jsonrpc !== '2.0') {
          this.failProtocol('Expected a JSON-RPC 2.0 object message')
          return
        }
        const record = parsed as Record<string, unknown>
        if (
          'error' in record &&
          !('method' in record) &&
          (typeof record.id === 'string' || typeof record.id === 'number') &&
          (!this.isLiveRequestId || this.isLiveRequestId(record.id))
        ) {
          this.remoteErrorIds.add(record.id)
        }
        const message = parsed as Message
        this.queuedMessageBytes.set(message, frameBytes)
        this.queuedDispatchBytes += frameBytes
        this.currentCallbackMessage = message
        try {
          this.callback?.(message)
        } finally {
          this.currentCallbackMessage = undefined
        }
      }
    } finally {
      this.draining = false
    }
  }

  private parseHeader(raw: Buffer): number | null {
    for (let i = 0; i < raw.byteLength; i++) {
      const byte = raw[i]
      if (byte === 0x0d || byte === 0x0a || byte === 0x09 || (byte >= 0x20 && byte <= 0x7e)) continue
      this.failProtocol('Invalid non-ASCII byte in RPC header')
      return null
    }
    const text = raw.toString('ascii')
    const lines = text.split('\r\n')
    let contentLength: number | null = null
    let contentTypeSeen = false
    for (const line of lines) {
      const colon = line.indexOf(':')
      if (colon <= 0) {
        this.failProtocol('Malformed RPC header line')
        return null
      }
      const name = line.slice(0, colon).trim().toLowerCase()
      const value = line.slice(colon + 1).trim()
      if (name === 'content-length') {
        if (contentLength !== null) {
          this.failProtocol('Duplicate Content-Length header')
          return null
        }
        if (!/^\d+$/.test(value)) {
          this.failProtocol('Invalid Content-Length header value')
          return null
        }
        const parsed = Number(value)
        if (!Number.isSafeInteger(parsed) || parsed > this.limits.maxFrameBytes) {
          this.failProtocol('RPC frame exceeds maxFrameBytes')
          return null
        }
        contentLength = parsed
      } else if (name === 'content-type') {
        if (contentTypeSeen || !isAllowedContentType(value)) {
          this.failProtocol('Unsupported Content-Type header')
          return null
        }
        contentTypeSeen = true
      } else {
        this.failProtocol(`Unsupported RPC header: ${name}`)
        return null
      }
    }
    if (contentLength === null) {
      this.failProtocol('Missing Content-Length header')
      return null
    }
    return contentLength
  }
}

export interface BoundedWriterOptions {
  onDispatch?: (msg: Message) => void
  isCancelled?: (msg: Message) => boolean
  onWriteRejected?: (msg: Message, error: RpcError) => void
}

export class BoundedMessageWriter extends AbstractMessageWriter {
  private limits: RpcLimits
  private pendingBytes = 0
  private writeChain: Promise<void> = Promise.resolve()
  private disposed = false
  private closed = false
  private onDispatch?: (msg: Message) => void
  private isCancelled?: (msg: Message) => boolean
  private onWriteRejected?: (msg: Message, error: RpcError) => void

  private readonly onErrorBound = (error: Error) => {
    // Keep error listener installed until close so callback-before-error ordering never throws uncaught.
    if (this.disposed) return
    this.fireError(error)
  }

  private readonly onCloseBound = () => {
    this.output.off('error', this.onErrorBound)
    this.output.off('close', this.onCloseBound)
    if (this.closed || this.disposed) return
    this.closed = true
    this.fireClose()
  }

  constructor(
    private readonly output: Writable,
    limits: RpcLimits,
    options?: BoundedWriterOptions
  ) {
    super()
    this.limits = limits
    this.onDispatch = options?.onDispatch
    this.isCancelled = options?.isCancelled
    this.onWriteRejected = options?.onWriteRejected
    this.output.on('error', this.onErrorBound)
    this.output.on('close', this.onCloseBound)
  }

  updateLimits(limits: RpcLimits): void {
    this.limits = limits
  }

  override dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.closed || this.output.closed) {
      this.output.off('error', this.onErrorBound)
      this.output.off('close', this.onCloseBound)
    }
    super.dispose()
  }

  end(): void {
    if (!this.disposed && !this.closed) this.output.end()
  }

  private rejectWith(msg: Message, error: RpcError): Promise<never> {
    this.onWriteRejected?.(msg, error)
    return Promise.reject(error)
  }

  write(msg: Message): Promise<void> {
    if (this.disposed || this.closed || this.output.destroyed || this.output.writableEnded) {
      return this.rejectWith(
        msg,
        new RpcError('RPC disconnected', { source: 'local', code: 'DISCONNECTED', outcome: 'not-dispatched' })
      )
    }
    let body: Buffer
    try {
      const json = JSON.stringify(msg)
      if (typeof json !== 'string') throw new Error('Message is not JSON serializable')
      body = Buffer.from(json, 'utf8')
    } catch {
      return this.rejectWith(
        msg,
        new RpcError('Failed to serialize RPC message', {
          source: 'local',
          code: 'SERIALIZATION_FAILED',
          outcome: 'not-dispatched'
        })
      )
    }
    if (body.byteLength > this.limits.maxFrameBytes) {
      return this.rejectWith(
        msg,
        new RpcError(`RPC frame exceeds maxFrameBytes (${this.limits.maxFrameBytes})`, {
          source: 'local',
          code: 'INVALID_INPUT',
          outcome: 'not-dispatched'
        })
      )
    }
    const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii')
    const frame = Buffer.concat([header, body])
    const control = isControlMessage(msg)
    const headroom = Math.min(8192, Math.floor(this.limits.maxBufferedBytes / 8))
    const budget = control
      ? this.limits.maxBufferedBytes
      : Math.max(frame.byteLength, this.limits.maxBufferedBytes - headroom)
    if (this.pendingBytes + frame.byteLength > budget) {
      return this.rejectWith(
        msg,
        new RpcError('RPC outbound buffer full', { source: 'local', code: 'BUSY', outcome: 'not-dispatched' })
      )
    }
    this.pendingBytes += frame.byteLength
    const next = this.writeChain.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (this.disposed || this.closed || this.output.destroyed || this.output.writableEnded) {
            this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength)
            const err = new RpcError('RPC disconnected', {
              source: 'local',
              code: 'DISCONNECTED',
              outcome: 'not-dispatched'
            })
            this.onWriteRejected?.(msg, err)
            reject(err)
            return
          }
          if (this.isCancelled?.(msg)) {
            this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength)
            const err = new RpcError('RPC cancelled', {
              source: 'local',
              code: 'CANCELLED',
              outcome: 'not-dispatched'
            })
            this.onWriteRejected?.(msg, err)
            reject(err)
            return
          }
          this.onDispatch?.(msg)
          this.output.write(frame, (error) => {
            this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength)
            if (error) {
              const rpcErr = new RpcError(error.message || 'RPC write failed', {
                source: 'local',
                code: 'DISCONNECTED',
                outcome: 'unknown'
              })
              this.onWriteRejected?.(msg, rpcErr)
              this.fireError(error, msg, 1)
              reject(rpcErr)
            } else {
              resolve()
            }
          })
        })
    )
    this.writeChain = next.catch(() => undefined)
    return next
  }
}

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
    return msg.method === '$/cancelRequest' || msg.method === 'sandbox.shutdown' || msg.method === '$/stream.cancel'
  }
  return false
}

export class BoundedMessageReader extends AbstractMessageReader {
  private limits: RpcLimits
  private callback: DataCallback | undefined
  private chunks: Buffer[] = []
  private headOffset = 0
  private bufferedBytes = 0
  private expectedBodyBytes = -1
  private frameTimer: ReturnType<typeof setTimeout> | undefined
  private closed = false
  private disposed = false
  private readonly remoteErrorIds = new Set<string | number>()

  private readonly onDataBound = (chunk: Buffer | string) => {
    this.handleData(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }

  private readonly onErrorBound = (error: Error) => {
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
    if (this.closed || this.disposed) return
    this.closed = true
    this.clearFrameTimer()
    this.fireClose()
  }

  constructor(
    private readonly input: Readable,
    limits: RpcLimits
  ) {
    super()
    this.limits = limits
  }

  updateLimits(limits: RpcLimits): void {
    this.limits = limits
  }

  consumeRemoteErrorId(id: string | number): boolean {
    return this.remoteErrorIds.delete(id)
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
    this.input.off('error', this.onErrorBound)
    this.input.off('end', this.onCloseBound)
    this.input.off('close', this.onCloseBound)
    this.chunks = []
    this.headOffset = 0
    this.bufferedBytes = 0
    super.dispose()
  }

  private failProtocol(error: RpcError | string): void {
    if (this.disposed) return
    const rpcError =
      typeof error === 'string'
        ? new RpcError(error, { source: 'local', code: 'PROTOCOL_ERROR', outcome: 'unknown' })
        : error
    this.clearFrameTimer()
    this.chunks = []
    this.headOffset = 0
    this.bufferedBytes = 0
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
    if (this.disposed || chunk.byteLength === 0) return
    if (this.bufferedBytes + chunk.byteLength > this.limits.maxBufferedBytes) {
      this.failProtocol('RPC inbound buffer limit exceeded')
      return
    }
    const wasEmpty = this.bufferedBytes === 0
    this.chunks.push(chunk)
    this.bufferedBytes += chunk.byteLength
    if (wasEmpty) this.startFrameTimer()

    while (this.bufferedBytes > 0 && !this.disposed) {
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
        const rawHeader = this.consumeBytes(delimIndex + HEADER_DELIMITER.byteLength).subarray(0, delimIndex)
        const contentLength = this.parseHeader(rawHeader)
        if (contentLength === null) return
        this.expectedBodyBytes = contentLength
      }

      if (this.bufferedBytes < this.expectedBodyBytes) return
      const body = this.consumeBytes(this.expectedBodyBytes)
      this.expectedBodyBytes = -1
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
      if ('error' in record && (typeof record.id === 'string' || typeof record.id === 'number')) {
        this.remoteErrorIds.add(record.id)
      }
      this.callback?.(parsed as Message)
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

export class BoundedMessageWriter extends AbstractMessageWriter {
  private limits: RpcLimits
  private pendingBytes = 0
  private writeChain: Promise<void> = Promise.resolve()
  private disposed = false
  private closed = false
  private onDispatch?: (msg: Message) => void
  private isCancelled?: (msg: Message) => boolean

  private readonly onErrorBound = (error: Error) => {
    this.fireError(error)
  }

  private readonly onCloseBound = () => {
    if (this.closed || this.disposed) return
    this.closed = true
    this.fireClose()
  }

  constructor(
    private readonly output: Writable,
    limits: RpcLimits,
    options?: { onDispatch?: (msg: Message) => void; isCancelled?: (msg: Message) => boolean }
  ) {
    super()
    this.limits = limits
    this.onDispatch = options?.onDispatch
    this.isCancelled = options?.isCancelled
    this.output.on('error', this.onErrorBound)
    this.output.on('close', this.onCloseBound)
  }

  updateLimits(limits: RpcLimits): void {
    this.limits = limits
  }

  override dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.output.off('error', this.onErrorBound)
    this.output.off('close', this.onCloseBound)
    super.dispose()
  }

  end(): void {
    if (!this.disposed && !this.closed) this.output.end()
  }

  write(msg: Message): Promise<void> {
    if (this.disposed || this.closed || this.output.destroyed || this.output.writableEnded) {
      return Promise.reject(
        new RpcError('RPC disconnected', { source: 'local', code: 'DISCONNECTED', outcome: 'not-dispatched' })
      )
    }
    let body: Buffer
    try {
      const json = JSON.stringify(msg)
      if (typeof json !== 'string') throw new Error('Message is not JSON serializable')
      body = Buffer.from(json, 'utf8')
    } catch {
      return Promise.reject(
        new RpcError('Failed to serialize RPC message', {
          source: 'local',
          code: 'SERIALIZATION_FAILED',
          outcome: 'not-dispatched'
        })
      )
    }
    if (body.byteLength > this.limits.maxFrameBytes) {
      return Promise.reject(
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
      return Promise.reject(
        new RpcError('RPC outbound buffer full', { source: 'local', code: 'BUSY', outcome: 'not-dispatched' })
      )
    }
    this.pendingBytes += frame.byteLength
    const next = this.writeChain.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (this.disposed || this.closed || this.output.destroyed || this.output.writableEnded) {
            this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength)
            reject(
              new RpcError('RPC disconnected', { source: 'local', code: 'DISCONNECTED', outcome: 'not-dispatched' })
            )
            return
          }
          if (this.isCancelled?.(msg)) {
            this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength)
            reject(new RpcError('RPC cancelled', { source: 'local', code: 'CANCELLED', outcome: 'not-dispatched' }))
            return
          }
          this.onDispatch?.(msg)
          this.output.write(frame, (error) => {
            this.pendingBytes = Math.max(0, this.pendingBytes - frame.byteLength)
            if (error) {
              this.fireError(error, msg, 1)
              reject(
                new RpcError(error.message || 'RPC write failed', {
                  source: 'local',
                  code: 'DISCONNECTED',
                  outcome: 'unknown'
                })
              )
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

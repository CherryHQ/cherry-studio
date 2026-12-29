import type { TerminalCaptureRead } from './contracts'

export type TerminalOutputSource = 'stdout' | 'stderr' | 'terminal'

export interface TerminalCaptureSourceRead extends TerminalCaptureRead {
  source: TerminalOutputSource
}

const SOURCE_TO_CODE: Record<TerminalOutputSource, number> = {
  terminal: 0,
  stdout: 1,
  stderr: 2
}

const CODE_TO_SOURCE: readonly TerminalOutputSource[] = ['terminal', 'stdout', 'stderr']
const FILL_BYTE = [0x00, 0x55, 0xaa] as const

export class TerminalCapture {
  private bytes: Uint8Array
  private length = 0
  private end = 0
  private released = false
  private singleSource: TerminalOutputSource | undefined
  // Pack 4 x 2-bit source tags per byte (0=terminal, 1=stdout, 2=stderr) aligned 1:1 with the ring.
  private sourceBits: Uint8Array | undefined

  constructor(private readonly capacity = 2 * 1024 * 1024) {
    this.bytes = new Uint8Array(capacity)
  }

  /** Release the backing ring while preserving the terminal cursor for bounded history reads. */
  release(): void {
    if (this.released) return
    this.released = true
    this.bytes = new Uint8Array(0)
    this.length = 0
    this.sourceBits = undefined
  }

  get isReleased(): boolean {
    return this.released
  }

  reset(cursor: number): void {
    this.length = 0
    this.end = cursor
    this.singleSource = undefined
    this.sourceBits = undefined
  }

  private writeSourceByte(pos: number, code: number): void {
    if (!this.sourceBits) return
    const byteIdx = pos >> 2
    const shift = (pos & 3) << 1
    this.sourceBits[byteIdx] = (this.sourceBits[byteIdx] & ~(0b11 << shift)) | (code << shift)
  }

  private writeSourceRange(startOffset: number, count: number, code: number): void {
    if (!this.sourceBits || count <= 0) return
    let pos = startOffset
    let remaining = count
    while (remaining > 0 && (pos & 3) !== 0) {
      this.writeSourceByte(pos++, code)
      remaining--
    }
    const fullBytes = remaining >> 2
    if (fullBytes > 0) {
      this.sourceBits.fill(FILL_BYTE[code], pos >> 2, (pos >> 2) + fullBytes)
      pos += fullBytes << 2
      remaining -= fullBytes << 2
    }
    while (remaining > 0) {
      this.writeSourceByte(pos++, code)
      remaining--
    }
  }

  private readSourceCode(pos: number): number {
    if (!this.sourceBits) return SOURCE_TO_CODE[this.singleSource ?? 'terminal']
    return (this.sourceBits[pos >> 2] >> ((pos & 3) << 1)) & 0b11
  }

  append(data: Uint8Array, source: TerminalOutputSource = 'terminal'): void {
    if (this.released || !data.byteLength) return
    const retained = data.subarray(Math.max(0, data.byteLength - this.capacity))
    this.end += data.byteLength
    const offset = (this.end - retained.byteLength) % this.capacity
    const first = Math.min(retained.byteLength, this.capacity - offset)
    this.bytes.set(retained.subarray(0, first), offset)
    this.bytes.set(retained.subarray(first), 0)
    this.length = Math.min(this.capacity, this.length + data.byteLength)

    if (retained.byteLength >= this.capacity) {
      this.sourceBits = undefined
      this.singleSource = source
      return
    }
    if (!this.sourceBits) {
      if (this.singleSource === undefined || this.singleSource === source) {
        this.singleSource = source
        return
      }
      this.sourceBits = new Uint8Array(Math.ceil(this.capacity / 4))
      this.sourceBits.fill(FILL_BYTE[SOURCE_TO_CODE[this.singleSource]])
    }
    const code = SOURCE_TO_CODE[source]
    this.writeSourceRange(offset, first, code)
    this.writeSourceRange(0, retained.byteLength - first, code)
  }

  read(cursor: number, limit: number, commandEnd?: number): TerminalCaptureRead {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || (commandEnd === undefined && cursor > this.end))
      throw new Error('Invalid terminal output cursor')
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Invalid terminal output limit')
    if (this.released) {
      return {
        start: this.end,
        next: this.end,
        end: this.end,
        truncated: cursor < this.end,
        data: new Uint8Array(0)
      }
    }
    const start = Math.min(commandEnd ?? this.end, Math.max(cursor, this.end - this.length))
    const size = Math.max(0, Math.min(this.end - start, (commandEnd ?? this.end) - start, 60 * 1024, limit))
    const data = new Uint8Array(size)
    const offset = start % this.capacity
    const first = Math.min(size, this.capacity - offset)
    data.set(this.bytes.subarray(offset, offset + first))
    data.set(this.bytes.subarray(0, size - first), first)
    return { start, next: start + size, end: this.end, truncated: cursor < start, data }
  }

  readSourceRun(cursor: number, limit: number): TerminalCaptureSourceRead {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.end)
      throw new Error('Invalid terminal output cursor')
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Invalid terminal output limit')
    if (this.released) {
      return {
        start: this.end,
        next: this.end,
        end: this.end,
        truncated: cursor < this.end,
        data: new Uint8Array(0),
        source: 'terminal'
      }
    }

    const start = Math.max(cursor, this.end - this.length)
    const maxSize = Math.max(0, Math.min(this.end - start, 60 * 1024, limit))
    const truncated = cursor < start
    if (maxSize === 0) {
      return {
        start,
        next: start,
        end: this.end,
        truncated,
        data: new Uint8Array(0),
        source: this.singleSource ?? 'terminal'
      }
    }
    if (!this.sourceBits) {
      return { ...this.read(cursor, limit), source: this.singleSource ?? 'terminal' }
    }

    const firstCode = this.readSourceCode(start % this.capacity)
    const fill = FILL_BYTE[firstCode]
    let runLen = 0
    while (runLen < maxSize) {
      const pos = (start + runLen) % this.capacity
      if ((pos & 3) === 0 && runLen + 4 <= maxSize && pos + 4 <= this.capacity && this.sourceBits[pos >> 2] === fill) {
        runLen += 4
      } else if (this.readSourceCode(pos) === firstCode) {
        runLen++
      } else {
        break
      }
    }

    const chunk = this.read(start, runLen)
    return { ...chunk, truncated, source: CODE_TO_SOURCE[firstCode] }
  }

  get cursor(): number {
    return this.end
  }
}

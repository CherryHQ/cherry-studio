import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, statSync } from 'node:fs'
import { dirname, join, normalize, sep } from 'node:path'
import type { Writable } from 'node:stream'
import { createGunzip, createGzip } from 'node:zlib'

const BLOCK = 512

export interface ArchiveSource {
  name: string
  data?: Buffer
  filePath?: string
  mode?: number
  mtime?: number
}

export interface ArchiveDigests {
  sha256: string
  entries: Record<string, { size: number; sha256: string }>
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0') + '\0'
}

function headerFor(name: string, size: number, mode: number, mtime: number): Buffer {
  let prefix = ''
  let shortName = name
  if (Buffer.byteLength(name, 'utf8') > 99) {
    const slash = name.lastIndexOf('/', 154)
    if (slash <= 0) throw new Error(`Archive entry name too long: ${name}`)
    prefix = name.slice(0, slash)
    shortName = name.slice(slash + 1)
  }
  const buffer = Buffer.alloc(BLOCK, 0)
  buffer.write(shortName, 0, 'utf8')
  buffer.write(octal(mode, 8), 100, 'latin1')
  buffer.write(octal(0, 8), 108, 'latin1')
  buffer.write(octal(0, 8), 116, 'latin1')
  buffer.write(octal(size, 12), 124, 'latin1')
  buffer.write(octal(Math.floor(mtime / 1000), 12), 136, 'latin1')
  buffer.write('        ', 148, 'latin1')
  buffer.write('0', 156, 'latin1')
  buffer.write('ustar\0', 257, 'latin1')
  buffer.write('00', 263, 'latin1')
  buffer.write(prefix, 345, 'utf8')
  let checksum = 0
  for (const byte of buffer) checksum += byte
  buffer.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1')
  return buffer
}

function write(stream: Writable, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error) => (error ? reject(error) : resolve()))
  })
}

export async function writeArchive(sources: ArchiveSource[], outPath: string): Promise<ArchiveDigests> {
  mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 })
  const gzip = createGzip({ level: 6 })
  const out = createWriteStream(outPath, { mode: 0o600 })
  gzip.pipe(out)
  const finished = new Promise<void>((resolve, reject) => {
    out.once('finish', resolve)
    out.once('error', reject)
    gzip.once('error', reject)
  })

  const entries: ArchiveDigests['entries'] = {}
  for (const source of sources) {
    const stat = source.filePath ? statSync(source.filePath) : null
    const size = source.data ? source.data.length : (stat?.size ?? 0)
    const mtime = source.mtime ?? stat?.mtimeMs ?? Date.now()
    await write(gzip, headerFor(source.name, size, source.mode ?? 0o644, mtime))

    const hash = createHash('sha256')
    let written = 0
    if (source.data) {
      hash.update(source.data)
      await write(gzip, source.data)
      written = source.data.length
    } else if (source.filePath) {
      for await (const chunk of createReadStream(source.filePath)) {
        const buffer = chunk as Buffer
        hash.update(buffer)
        written += buffer.length
        await write(gzip, buffer)
      }
    }
    if (written !== size) throw new Error(`Archive entry size changed while reading: ${source.name}`)
    const remainder = size % BLOCK
    if (remainder !== 0) await write(gzip, Buffer.alloc(BLOCK - remainder, 0))
    entries[source.name] = { size, sha256: hash.digest('hex') }
  }

  await write(gzip, Buffer.alloc(BLOCK * 2, 0))
  gzip.end()
  await finished

  const whole = createHash('sha256')
  for await (const chunk of createReadStream(outPath)) whole.update(chunk as Buffer)
  return { sha256: whole.digest('hex'), entries }
}

class ChunkReader {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  private readonly iterator: AsyncIterator<Buffer>

  constructor(stream: AsyncIterable<Buffer>) {
    this.iterator = stream[Symbol.asyncIterator]()
  }

  async take(length: number, sink?: (chunk: Buffer) => void): Promise<Buffer> {
    const parts: Buffer<ArrayBufferLike>[] = []
    let remaining = length
    while (remaining > 0) {
      if (this.buffer.length === 0) {
        const next = await this.iterator.next()
        if (next.done) throw new Error('Truncated archive')
        this.buffer = next.value
      }
      const slice = this.buffer.subarray(0, Math.min(remaining, this.buffer.length))
      this.buffer = this.buffer.subarray(slice.length)
      parts.push(slice)
      sink?.(slice)
      remaining -= slice.length
    }
    return Buffer.concat(parts)
  }

  async readHeader(): Promise<{ name: string; size: number } | null> {
    const block = await this.take(BLOCK)
    if (block.every((byte) => byte === 0)) return null
    const name = block.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '')
    const prefix = block.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '')
    const size = parseInt(block.subarray(124, 136).toString('utf8').replace(/\0.*$/s, '').trim() || '0', 8)
    return { name: prefix ? `${prefix}/${name}` : name, size }
  }
}

export interface ExtractResult {
  entries: Record<string, { size: number; sha256: string }>
  skipped: string[]
}

export async function extractArchive(
  archivePath: string,
  destination: string,
  filter?: (name: string) => boolean
): Promise<ExtractResult> {
  const gunzip = createReadStream(archivePath).pipe(createGunzip())
  const reader = new ChunkReader(gunzip)
  const entries: ExtractResult['entries'] = {}
  const skipped: string[] = []
  for (;;) {
    const header = await reader.readHeader()
    if (!header) break
    const target = safeJoin(destination, header.name)
    if (filter && !filter(header.name)) {
      await reader.take(header.size)
      const pad = header.size % BLOCK
      if (pad !== 0) await reader.take(BLOCK - pad)
      skipped.push(header.name)
      continue
    }
    mkdirSync(dirname(target), { recursive: true })
    const hash = createHash('sha256')
    const sink = createWriteStream(target, { mode: 0o600 })
    const done = new Promise<void>((resolve, reject) => {
      sink.once('finish', resolve)
      sink.once('error', reject)
    })
    let remaining = header.size
    while (remaining > 0) {
      const chunk = await reader.take(Math.min(remaining, 64 * 1024), (part) => hash.update(part))
      remaining -= chunk.length
      if (!sink.write(chunk)) await new Promise<void>((resolve) => sink.once('drain', () => resolve()))
    }
    sink.end()
    await done
    const pad = header.size % BLOCK
    if (pad !== 0) await reader.take(BLOCK - pad)
    entries[header.name] = { size: header.size, sha256: hash.digest('hex') }
  }
  return { entries, skipped }
}

export function safeJoin(destination: string, name: string): string {
  const target = normalize(join(destination, name))
  const root = normalize(destination.endsWith(sep) ? destination : destination + sep)
  if (!normalize(target + sep).startsWith(root)) throw new Error(`Archive entry escapes destination: ${name}`)
  return target
}

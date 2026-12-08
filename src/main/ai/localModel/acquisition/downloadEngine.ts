import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'

import { net } from 'electron'

import { loggerService } from '@logger'
import { atomicWriteFile, createPreparedAtomicWriteStream, ensureDir } from '@main/utils/file'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'

const logger = loggerService.withContext('localModelDownloadEngine')

export const PARALLEL_RANGE_MIN_BYTES = 16 * 1024 * 1024
const RANGE_CHUNK_BYTES = 8 * 1024 * 1024
const RANGE_CONCURRENCY = 6
const RANGE_CHUNK_MAX_RETRIES = 2
const RANGE_STALL_TIMEOUT_MS = 30_000
const MIRROR_PROBE_BYTES = 1024 * 1024
const MIRROR_PROBE_TIMEOUT_MS = 3_000
const MIRROR_PROBE_GRACE_MS = 1_200

export interface RangeDownloadOptions {
  minBytes?: number
  chunkBytes?: number
  concurrency?: number
  maxChunkRetries?: number
  stallTimeoutMs?: number
}

export interface StreamDownloadOptions {
  sha256: string
  signal: AbortSignal
  sizeBytes?: number
  onProgress?: (fraction: number) => void
  rangeOptions?: RangeDownloadOptions
}

export interface MirrorRaceOptions {
  probeBytes?: number
  timeoutMs?: number
  graceMs?: number
}

/**
 * The one way bytes enter the local-model directories: try each mirror in turn,
 * verify digests before landing, and only rename into place once complete.
 */
export async function withMirrorFallback<T>(
  urls: readonly string[],
  signal: AbortSignal,
  label: string,
  attempt: (url: string) => Promise<T>
): Promise<T> {
  let lastError: unknown
  for (const url of urls) {
    try {
      return await attempt(url)
    } catch (error) {
      if (signal.aborted || (error as NodeJS.ErrnoException)?.code === 'ENOSPC') throw error
      lastError = error
      logger.warn(`mirror failed for ${label}, trying next`, { url, error: String(error) })
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`failed to download ${label} from every mirror`)
}

/**
 * Probe candidate mirror URLs concurrently with a bounded initial byte range and sort
 * mirrors by measured throughput. Unreachable or slower timed-out mirrors stay at the end
 * in original order so fallback behavior is never lost.
 */
export async function rankMirrorsBySpeed(
  urls: readonly string[],
  signal: AbortSignal,
  options: MirrorRaceOptions = {}
): Promise<string[]> {
  if (signal.aborted) throw signal.reason
  if (urls.length <= 1) return [...urls]

  const probeBytes = options.probeBytes ?? MIRROR_PROBE_BYTES
  const timeoutMs = options.timeoutMs ?? MIRROR_PROBE_TIMEOUT_MS
  const graceMs = options.graceMs ?? MIRROR_PROBE_GRACE_MS

  const raceController = new AbortController()
  const onCallerAbort = () => raceController.abort(signal.reason)
  signal.addEventListener('abort', onCallerAbort, { once: true })

  const maxTimer = setTimeout(() => raceController.abort(new Error('mirror probe timeout')), timeoutMs)
  let graceTimer: ReturnType<typeof setTimeout> | undefined

  const armGrace = () => {
    if (graceTimer || graceMs <= 0) return
    graceTimer = setTimeout(() => raceController.abort(new Error('mirror probe grace elapsed')), graceMs)
  }

  const probeOne = async (url: string) => {
    const start = performance.now()
    let received = 0
    try {
      const response = await net.fetch(url, {
        headers: { Range: `bytes=0-${probeBytes - 1}` },
        signal: raceController.signal
      })
      if (!response.ok || !response.body) return { url, ok: false, bytes: 0, bytesPerSec: 0 }
      const reader = response.body.getReader()
      try {
        while (received < probeBytes) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) received += value.byteLength
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
      if (received === 0) return { url, ok: false, bytes: 0, bytesPerSec: 0 }
      const elapsedSec = Math.max((performance.now() - start) / 1000, 0.001)
      armGrace()
      return { url, ok: true, bytes: received, bytesPerSec: received / elapsedSec }
    } catch {
      if (signal.aborted) return { url, ok: false, bytes: 0, bytesPerSec: 0 }
      const elapsedSec = Math.max((performance.now() - start) / 1000, 0.001)
      const minPartial = Math.min(64 * 1024, probeBytes)
      return received >= minPartial
        ? { url, ok: true, bytes: received, bytesPerSec: received / elapsedSec }
        : { url, ok: false, bytes: received, bytesPerSec: 0 }
    }
  }

  try {
    const results = await Promise.all(urls.map(probeOne))
    signal.throwIfAborted()

    const succeeded = results.filter((r) => r.ok).sort((a, b) => b.bytesPerSec - a.bytesPerSec)
    const failed = results.filter((r) => !r.ok)
    if (succeeded.length > 0) {
      logger.info('mirror speed probe completed', {
        winner: new URL(succeeded[0].url).host,
        speedsMBps: Object.fromEntries(
          results.map((r) => [new URL(r.url).host, r.ok ? Number((r.bytesPerSec / (1024 * 1024)).toFixed(2)) : 0])
        )
      })
    }
    return [...succeeded.map((r) => r.url), ...failed.map((r) => r.url)]
  } finally {
    clearTimeout(maxTimer)
    if (graceTimer) clearTimeout(graceTimer)
    signal.removeEventListener('abort', onCallerAbort)
  }
}

/**
 * Download `url` into `dest`, verifying sha256 before renaming into place.
 * Large files attempt concurrent HTTP Range chunks and fall back seamlessly to a
 * single stream when the server responds with `200 OK` instead of `206 Partial Content`.
 */
export async function streamToFileVerified(url: string, dest: string, options: StreamDownloadOptions): Promise<void> {
  const { sha256, signal, sizeBytes, onProgress, rangeOptions } = options
  const target = AbsoluteFilePathSchema.parse(dest)
  const minBytes = rangeOptions?.minBytes ?? PARALLEL_RANGE_MIN_BYTES

  if (sizeBytes === undefined || sizeBytes < minBytes) {
    const response = await net.fetch(url, { signal })
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status} for ${url}`)
    await streamResponseToFileVerified(response, url, target, sha256, signal, onProgress)
    return
  }

  const chunkBytes = rangeOptions?.chunkBytes ?? RANGE_CHUNK_BYTES
  const concurrency = Math.max(1, rangeOptions?.concurrency ?? RANGE_CONCURRENCY)
  const maxChunkRetries = rangeOptions?.maxChunkRetries ?? RANGE_CHUNK_MAX_RETRIES
  const stallTimeoutMs = rangeOptions?.stallTimeoutMs ?? RANGE_STALL_TIMEOUT_MS

  const firstEndReq = Math.min(sizeBytes, chunkBytes) - 1
  const initialResponse = await net.fetch(url, {
    headers: { Range: `bytes=0-${firstEndReq}` },
    signal
  })
  if (!initialResponse.ok || !initialResponse.body) {
    throw new Error(`HTTP ${initialResponse.status} for ${url}`)
  }

  const parsedRange =
    initialResponse.status === 206 ? parseContentRange(initialResponse.headers.get('content-range')) : null
  if (
    initialResponse.status !== 206 ||
    !parsedRange ||
    parsedRange.start !== 0 ||
    parsedRange.total <= parsedRange.end + 1
  ) {
    await streamResponseToFileVerified(initialResponse, url, target, sha256, signal, onProgress)
    return
  }

  await parallelRangeDownload(url, target, initialResponse.body, parsedRange.end, parsedRange.total, {
    sha256,
    signal,
    chunkBytes,
    concurrency,
    maxChunkRetries,
    stallTimeoutMs,
    onProgress
  })
}

async function streamResponseToFileVerified(
  response: Response,
  url: string,
  target: AbsoluteFilePath,
  sha256: string,
  signal: AbortSignal,
  onProgress?: (fraction: number) => void
): Promise<void> {
  const total = Number(response.headers.get('content-length')) || 0
  const hash = crypto.createHash('sha256')
  let received = 0
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length
      hash.update(chunk)
      if (total > 0) onProgress?.(received / total)
      callback(null, chunk)
    }
  })

  await ensureDir(AbsoluteFilePathSchema.parse(path.dirname(target)))
  const writer = createPreparedAtomicWriteStream(target, async (prepared) => {
    const digest = hash.digest('hex')
    if (digest !== sha256) {
      await prepared.abort()
      throw new Error(`sha256 mismatch for ${url}: expected ${sha256}, got ${digest}`)
    }
    await prepared.commit()
  })

  const webStream = response.body as unknown as NodeWebReadableStream<Uint8Array>
  await pipeline(Readable.fromWeb(webStream), meter, writer, { signal })
  onProgress?.(1)
}

interface ContentRangeInfo {
  start: number
  end: number
  total: number
}

function parseContentRange(header: string | null): ContentRangeInfo | null {
  if (!header) return null
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(header.trim())
  if (!match) return null
  const start = Number(match[1])
  const end = Number(match[2])
  const total = Number(match[3])
  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(total)) return null
  if (start < 0 || end < start || total <= end) return null
  return { start, end, total }
}

async function parallelRangeDownload(
  url: string,
  target: AbsoluteFilePath,
  initialBody: ReadableStream<Uint8Array>,
  chunk0End: number,
  total: number,
  options: {
    sha256: string
    signal: AbortSignal
    chunkBytes: number
    concurrency: number
    maxChunkRetries: number
    stallTimeoutMs: number
    onProgress?: (fraction: number) => void
  }
): Promise<void> {
  const { sha256, signal, chunkBytes, concurrency, maxChunkRetries, stallTimeoutMs, onProgress } = options
  const tmpPath = `${target}.tmp-${crypto.randomUUID()}`

  await ensureDir(AbsoluteFilePathSchema.parse(path.dirname(target)))

  const chunks: Array<{ index: number; start: number; end: number }> = [{ index: 0, start: 0, end: chunk0End }]
  for (let start = chunk0End + 1, index = 1; start < total; start += chunkBytes, index += 1) {
    chunks.push({ index, start, end: Math.min(start + chunkBytes - 1, total - 1) })
  }

  let fh: fs.promises.FileHandle | null = null
  let renamed = false
  const attemptController = new AbortController()
  const onCallerAbort = () => attemptController.abort(signal.reason)
  if (signal.aborted) {
    await initialBody.cancel().catch(() => {})
    throw signal.reason
  }
  signal.addEventListener('abort', onCallerAbort, { once: true })

  const chunkReceived = new Array<number>(chunks.length).fill(0)
  let totalReceived = 0

  const addBytes = (chunkIndex: number, delta: number) => {
    if (delta <= 0) return
    chunkReceived[chunkIndex] += delta
    totalReceived += delta
    onProgress?.(Math.min(0.99, totalReceived / total))
  }

  const resetChunkProgress = (chunkIndex: number) => {
    totalReceived -= chunkReceived[chunkIndex]
    chunkReceived[chunkIndex] = 0
  }

  const writeBodyToFile = async (
    handle: fs.promises.FileHandle,
    body: ReadableStream<Uint8Array>,
    chunk: { index: number; start: number; end: number },
    chunkSignal: AbortSignal
  ) => {
    const expectedLen = chunk.end - chunk.start + 1
    let pos = chunk.start
    let writtenForChunk = 0
    const reader = body.getReader()
    let stallTimer: ReturnType<typeof setTimeout> | undefined
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        void reader.cancel(new Error(`chunk ${chunk.index} stalled for ${stallTimeoutMs}ms`)).catch(() => {})
      }, stallTimeoutMs)
    }
    const onChunkAbort = () => {
      void reader.cancel(chunkSignal.reason).catch(() => {})
    }
    chunkSignal.addEventListener('abort', onChunkAbort, { once: true })

    try {
      armStall()
      for (;;) {
        chunkSignal.throwIfAborted()
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        armStall()
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength)
        let bufOffset = 0
        while (bufOffset < buf.length) {
          const { bytesWritten } = await handle.write(buf, bufOffset, buf.length - bufOffset, pos + bufOffset)
          bufOffset += bytesWritten
        }
        pos += buf.length
        writtenForChunk += buf.length
        addBytes(chunk.index, buf.length)
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer)
      chunkSignal.removeEventListener('abort', onChunkAbort)
      await reader.cancel().catch(() => {})
    }

    if (writtenForChunk !== expectedLen) {
      throw new Error(`chunk ${chunk.index} truncated: expected ${expectedLen} bytes, got ${writtenForChunk}`)
    }
  }

  try {
    fh = await fs.promises.open(tmpPath, 'w+')
    await fh.truncate(total)
    const activeHandle = fh

    let unusedInitialBody: ReadableStream<Uint8Array> | null = initialBody
    let nextQueueIdx = 1

    const runChunkWithRetries = async (chunk: { index: number; start: number; end: number }) => {
      let lastError: unknown
      for (let retry = 0; retry <= maxChunkRetries; retry += 1) {
        try {
          if (chunk.index === 0 && retry === 0 && unusedInitialBody) {
            const body = unusedInitialBody
            unusedInitialBody = null
            await writeBodyToFile(activeHandle, body, chunk, attemptController.signal)
            return
          }
          const res = await net.fetch(url, {
            headers: { Range: `bytes=${chunk.start}-${chunk.end}` },
            signal: attemptController.signal
          })
          if (res.status !== 206 || !res.body) {
            throw new Error(`HTTP ${res.status} for chunk ${chunk.index} of ${url}`)
          }
          const rangeInfo = parseContentRange(res.headers.get('content-range'))
          if (
            !rangeInfo ||
            rangeInfo.start !== chunk.start ||
            rangeInfo.end !== chunk.end ||
            rangeInfo.total !== total
          ) {
            await res.body.cancel().catch(() => {})
            throw new Error(`unexpected Content-Range "${res.headers.get('content-range')}" for chunk ${chunk.index}`)
          }
          await writeBodyToFile(activeHandle, res.body, chunk, attemptController.signal)
          return
        } catch (error) {
          lastError = error
          resetChunkProgress(chunk.index)
          if (attemptController.signal.aborted || (error as NodeJS.ErrnoException)?.code === 'ENOSPC') throw error
          if (retry >= maxChunkRetries) throw error
        }
      }
      throw lastError
    }

    const workerLoop = async (runChunk0First: boolean) => {
      if (runChunk0First) await runChunkWithRetries(chunks[0])
      for (;;) {
        attemptController.signal.throwIfAborted()
        const idx = nextQueueIdx
        if (idx >= chunks.length) return
        nextQueueIdx += 1
        await runChunkWithRetries(chunks[idx])
      }
    }

    const workerCount = Math.min(concurrency, chunks.length)
    const workerResults = await Promise.allSettled(
      Array.from({ length: workerCount }, (_, workerId) => workerLoop(workerId === 0))
    )
    if (unusedInitialBody) {
      await unusedInitialBody.cancel().catch(() => {})
      unusedInitialBody = null
    }
    const failedWorker = workerResults.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failedWorker) {
      attemptController.abort(failedWorker.reason)
      throw failedWorker.reason
    }

    signal.throwIfAborted()
    await activeHandle.sync()
    await activeHandle.close()
    fh = null

    const digest = await hashFileSha256(tmpPath, signal)
    if (digest !== sha256) {
      throw new Error(`sha256 mismatch for ${url}: expected ${sha256}, got ${digest}`)
    }
    await fs.promises.rename(tmpPath, target)
    renamed = true
    onProgress?.(1)
  } finally {
    signal.removeEventListener('abort', onCallerAbort)
    if (fh) {
      await fh.close().catch(() => {})
      fh = null
    }
    if (!renamed) {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => {})
    }
  }
}

async function hashFileSha256(filePath: string, signal: AbortSignal): Promise<string> {
  const hash = crypto.createHash('sha256')
  const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })
  const onAbort = () => stream.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
  if (signal.aborted) {
    stream.destroy()
    throw signal.reason
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    for await (const chunk of stream) {
      hash.update(chunk as Buffer)
    }
    return hash.digest('hex')
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * Fetch `url` as text and verify its sha256. For the small config files whose bytes are
 * transformed before landing on disk, where streaming to a file would only mean writing
 * something that is not the artifact anyway.
 */
export async function fetchTextVerified(
  url: string,
  options: { sha256: string; signal: AbortSignal }
): Promise<string> {
  const response = await net.fetch(url, { signal: options.signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
  const body = Buffer.from(await response.arrayBuffer())
  const digest = crypto.createHash('sha256').update(body).digest('hex')
  if (digest !== options.sha256) {
    throw new Error(`sha256 mismatch for ${url}: expected ${options.sha256}, got ${digest}`)
  }
  return body.toString('utf8')
}

/** Write `text` to `dest` through a temp file, so a crash mid-write cannot leave a
 * half-written file that looks installed. */
export async function writeFileAtomic(dest: string, text: string): Promise<void> {
  await ensureDir(AbsoluteFilePathSchema.parse(path.dirname(dest)))
  await atomicWriteFile(AbsoluteFilePathSchema.parse(dest), text)
}

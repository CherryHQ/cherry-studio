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

import { downloadViaXet, isHuggingFaceResolveUrl } from './xetDownload'

/** Maximum silence (headers or body chunks) before one mirror attempt times out. */
export const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000

const logger = loggerService.withContext('localModelDownloadEngine')

const MIRROR_PROBE_MIN_BYTES = 4 * 1024 * 1024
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

interface StreamDownloadOptions {
  sha256: string
  signal: AbortSignal
  sizeBytes?: number
  stallTimeoutMs?: number
  onProgress?: (fraction: number) => void
  onBytes?: (deltaBytes: number, reusableDeltaBytes?: number) => void
  onVerifying?: () => void
  onDiscardPartial?: () => Promise<void>
  rangeOptions?: RangeDownloadOptions
}

export interface MirrorRaceOptions {
  probeBytes?: number
  timeoutMs?: number
  graceMs?: number
}

interface DownloadAttemptFailure {
  url: string
  status?: number
  reason: string
}

export class DownloadError extends Error {
  constructor(
    readonly target: string,
    readonly attempts: DownloadAttemptFailure[]
  ) {
    super(`Failed to download ${target}: ${attempts.map(({ reason, url }) => `${reason} for ${url}`).join(', ')}`)
  }
}

export interface DownloadRequest extends StreamDownloadOptions {
  urls: readonly string[]
  destination: string
  target: string
  githubReleaseUrl?: string
  preferredHost?: string
  onSource?: (host: string) => void
  /** Only small text inputs may be transformed, after verifying the original bytes. */
  transformText?: (text: string) => string
}

/** Returns the successful URL so callers can reuse its source for related files. */
export async function downloadFile(request: DownloadRequest): Promise<string> {
  const { urls, githubReleaseUrl, destination, target, preferredHost, onSource, transformText, ...options } = request
  const { signal, sizeBytes, onProgress } = options
  signal.throwIfAborted()
  let ordered = urls
  if (preferredHost) {
    ordered = [...urls].sort(
      (a, b) => Number(new URL(b).host === preferredHost) - Number(new URL(a).host === preferredHost)
    )
  } else if (urls.length > 1 && (sizeBytes ?? 0) >= MIRROR_PROBE_MIN_BYTES) {
    ordered = await rankMirrorsBySpeed(urls, signal)
  }

  const release = sizeBytes && githubReleaseUrl ? githubReleaseFallback(githubReleaseUrl) : undefined
  if (release) ordered = [...ordered, release.metadata]

  let reported = 0
  const url = await withMirrorFallback(ordered, signal, target, async (candidate) => {
    onSource?.(new URL(candidate).host)
    const fallback = release?.metadata === candidate ? release : undefined
    const source = fallback ? await resolveReleaseAsset(fallback, options) : candidate
    if (transformText) {
      const text = await fetchTextVerified(source, options)
      signal.throwIfAborted()
      await writeFileAtomic(destination, transformText(text))
      signal.throwIfAborted()
    } else {
      await streamToFileVerified(source, destination, {
        ...options,
        onProgress(fraction) {
          if (fraction <= reported || fraction >= 1) return
          reported = fraction
          onProgress?.(fraction)
        }
      })
    }
    return fallback?.original ?? candidate
  })
  onProgress?.(1)
  return url
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

function githubReleaseFallback(original: string) {
  const match = original.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/download\/([\w.-]+)\/([\w.-]+)$/)
  if (!match) return
  const [, repo, tag, name] = match
  const api = 'https://api.github.com/repos/' + repo + '/releases'
  return { original, api, metadata: api + '/tags/' + tag, name }
}

// Reuse one short-lived CDN URL across all ranges to avoid consuming GitHub API quota per chunk.
async function resolveReleaseAsset(
  { api, metadata, name }: { api: string; metadata: string; name: string },
  options: StreamDownloadOptions
) {
  const signal = AbortSignal.any([
    options.signal,
    AbortSignal.timeout(options.stallTimeoutMs ?? DOWNLOAD_IDLE_TIMEOUT_MS)
  ])
  const response = await net.fetch(metadata, { signal, credentials: 'omit', redirect: 'error' })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw new HttpError(response.status)
  }
  const { assets } = (await response.json()) as { assets: { id: number; name: string; size: number; digest: string }[] }
  const asset = assets.find(
    (item) => item.name === name && item.size === options.sizeBytes && item.digest === 'sha256:' + options.sha256
  )
  if (!asset || !Number.isSafeInteger(asset.id)) throw new Error('Invalid release asset')
  signal.throwIfAborted()
  // Electron net.fetch rejects manual redirects. ClientRequest exposes the Location before following it.
  const request = net.request({
    url: api + '/assets/' + asset.id,
    headers: { Accept: 'application/octet-stream' },
    credentials: 'omit',
    redirect: 'manual'
  })
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  const abort = () => reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    request.on('error', reject)
    request.once('response', (res) => reject(new HttpError(res.statusCode)))
    request.once('redirect', (_status, _method, location) => {
      const url = URL.parse(location)
      if (url?.origin === 'https://release-assets.githubusercontent.com' && !url.username && !url.password)
        resolve(url.href)
      else reject(new Error('Invalid GitHub asset redirect'))
      request.abort()
    })
    request.end()
    return await promise
  } finally {
    signal.removeEventListener('abort', abort)
    request.abort()
  }
}

function describeFailure(url: string, error: unknown): DownloadAttemptFailure {
  const parsed = URL.parse(url)
  const source =
    parsed && ['https:', 'http:'].includes(parsed.protocol) ? (parsed.origin + parsed.pathname).slice(0, 1024) : ''
  if (error instanceof HttpError) return { url: source, status: error.status, reason: error.message }

  // Native errors can include signed redirects and local paths. Only forward diagnostic codes.
  const message = error instanceof Error ? error.message : ''
  const httpMatch = message.match(/^HTTP (\d{3})\b/)
  if (httpMatch) return { url: source, status: Number(httpMatch[1]), reason: `HTTP ${httpMatch[1]}` }
  const reason = message.match(/^(?:net::ERR_[A-Z0-9_]+|sha256 mismatch|E[A-Z0-9_]+)\b/)?.[0] ?? 'ERR_FAILED'
  return { url: source, reason: reason.slice(0, 96) }
}

/**
 * Per-attempt idle watchdog layered on the caller's signal so a stalled mirror
 * times out only the current attempt and lets {@link withMirrorFallback} try the next.
 */
function createAttemptWatchdog(signal: AbortSignal, timeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS) {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  const onCallerAbort = () => {
    clearTimer()
    controller.abort(signal.reason)
  }
  const disarm = () => {
    clearTimer()
  }
  const touch = () => {
    clearTimer()
    if (timeoutMs <= 0 || controller.signal.aborted) return
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('net::ERR_TIMED_OUT'))
    }, timeoutMs)
  }

  if (signal.aborted) {
    controller.abort(signal.reason)
  } else {
    signal.addEventListener('abort', onCallerAbort, { once: true })
    touch()
  }

  return {
    signal: controller.signal,
    touch,
    disarm,
    toError(error: unknown): unknown {
      return timedOut && !signal.aborted ? new Error('net::ERR_TIMED_OUT') : error
    },
    dispose(abortIfActive = false) {
      clearTimer()
      signal.removeEventListener('abort', onCallerAbort)
      if (abortIfActive && !controller.signal.aborted) {
        controller.abort()
      }
    }
  }
}

// Local storage failures cannot be repaired by trying another mirror.
function isStorageError(error: unknown): boolean {
  const { code, path } = (error ?? {}) as NodeJS.ErrnoException
  return (
    !!path || ['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EIO', 'EDQUOT', 'EBUSY', 'EMFILE', 'ENFILE'].includes(code ?? '')
  )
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
  const attempts: DownloadAttemptFailure[] = []
  for (const url of urls) {
    signal.throwIfAborted()
    try {
      return await attempt(url)
    } catch (error) {
      if (signal.aborted || isStorageError(error)) throw error
      const failure = describeFailure(url, error)
      attempts.push(failure)
      logger.warn(`mirror failed for ${label}`, failure)
    }
  }
  throw new DownloadError(label, attempts)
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
    const fetchStart = performance.now()
    let bodyStart: number | undefined
    let received = 0
    try {
      const response = await net.fetch(url, {
        headers: { Range: `bytes=0-${probeBytes - 1}` },
        cache: 'no-store',
        signal: raceController.signal
      })
      bodyStart = performance.now()
      const ttfbMs = Math.round(bodyStart - fetchStart)
      if (!response.ok || !response.body) return { url, ok: false, bytes: 0, bytesPerSec: 0, ttfbMs }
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
      if (received === 0) return { url, ok: false, bytes: 0, bytesPerSec: 0, ttfbMs }
      const elapsedSec = Math.max((performance.now() - bodyStart) / 1000, 0.001)
      armGrace()
      return { url, ok: true, bytes: received, bytesPerSec: received / elapsedSec, ttfbMs }
    } catch {
      const ttfbMs = Math.round((bodyStart ?? performance.now()) - fetchStart)
      if (signal.aborted) return { url, ok: false, bytes: 0, bytesPerSec: 0, ttfbMs }
      const elapsedSec = Math.max((performance.now() - (bodyStart ?? fetchStart)) / 1000, 0.001)
      const minPartial = Math.min(64 * 1024, probeBytes)
      return received >= minPartial
        ? { url, ok: true, bytes: received, bytesPerSec: received / elapsedSec, ttfbMs }
        : { url, ok: false, bytes: received, bytesPerSec: 0, ttfbMs }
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
        ),
        ttfbMs: Object.fromEntries(results.map((r) => [new URL(r.url).host, r.ttfbMs]))
      })
    }
    return [...succeeded.map((r) => r.url), ...failed.map((r) => r.url)]
  } finally {
    clearTimeout(maxTimer)
    if (graceTimer) clearTimeout(graceTimer)
    signal.removeEventListener('abort', onCallerAbort)
  }
}

class CompositeDigestMismatchError extends Error {}

async function fetchWithHeaderTimeout(
  url: string,
  init: RequestInit,
  parentSignal: AbortSignal,
  timeoutMs: number,
  requestController = new AbortController()
): Promise<Response> {
  // Chromium would keep a second copy that is rarely read again: Hugging Face signs a new address for each request.
  init = { ...init, cache: 'no-store' }
  if (url.startsWith('https://release-assets.githubusercontent.com/'))
    init = { ...init, credentials: 'omit', redirect: 'error' }
  const signal = AbortSignal.any([parentSignal, requestController.signal])
  if (timeoutMs <= 0) return net.fetch(url, { ...init, signal })
  const headerController = new AbortController()
  const onParentOrRequestAbort = () => headerController.abort(signal.reason)
  signal.addEventListener('abort', onParentOrRequestAbort, { once: true })
  const timer = setTimeout(() => {
    const err = new Error('net::ERR_TIMED_OUT')
    headerController.abort(err)
    requestController.abort(err)
  }, timeoutMs)
  try {
    return await net.fetch(url, { ...init, signal: AbortSignal.any([signal, headerController.signal]) })
  } catch (error) {
    if (requestController.signal.aborted && !parentSignal.aborted) {
      throw requestController.signal.reason
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onParentOrRequestAbort)
  }
}

/**
 * Download `url` into `dest`, verifying sha256 before renaming into place.
 * Large files attempt concurrent HTTP Range chunks and fall back seamlessly to a
 * single stream when the server responds with `200 OK` instead of `206 Partial Content`.
 */
export async function streamToFileVerified(url: string, dest: string, options: StreamDownloadOptions): Promise<void> {
  const { sha256, signal, sizeBytes, onProgress, onBytes, onVerifying, onDiscardPartial, rangeOptions } = options
  const target = AbsoluteFilePathSchema.parse(dest)
  const minBytes = rangeOptions?.minBytes ?? PARALLEL_RANGE_MIN_BYTES
  const stallTimeoutMs = options.stallTimeoutMs ?? rangeOptions?.stallTimeoutMs ?? RANGE_STALL_TIMEOUT_MS

  if (sizeBytes === undefined || sizeBytes < minBytes) {
    const requestController = new AbortController()
    const response = await fetchWithHeaderTimeout(url, {}, signal, stallTimeoutMs, requestController)
    if (!response.ok || !response.body) {
      requestController.abort()
      void response.body?.cancel().catch(() => {})
      throw new HttpError(response.status)
    }
    await streamResponseToFileVerified(
      response,
      url,
      target,
      sha256,
      signal,
      onProgress,
      stallTimeoutMs,
      onBytes,
      requestController
    )
    return
  }

  const chunkBytes = rangeOptions?.chunkBytes ?? RANGE_CHUNK_BYTES
  const concurrency = Math.max(1, rangeOptions?.concurrency ?? RANGE_CONCURRENCY)
  const maxChunkRetries = rangeOptions?.maxChunkRetries ?? RANGE_CHUNK_MAX_RETRIES
  const partPath = `${target}.part`
  const metaPath = `${target}.part.json`

  if (isHuggingFaceResolveUrl(url)) {
    const xetDone = await downloadViaXet(url, target, {
      sha256,
      sizeBytes,
      signal,
      chunkBytes,
      stallTimeoutMs,
      concurrency,
      onProgress,
      onBytes,
      onVerifying,
      onDiscardPartial
    })
    if (xetDone) return
  }

  const attemptDownload = async (allowFreshRetry: boolean): Promise<void> => {
    let resumeState = await loadResumeState(partPath, metaPath, sha256, chunkBytes)
    let probeChunkIndex = 0
    let totalForProbe = sizeBytes

    if (resumeState) {
      const firstMissing = firstMissingChunkIndex(resumeState.chunkCount, resumeState.completed)
      if (firstMissing === -1) {
        onVerifying?.()
        const digest = await hashFileSha256(partPath, signal)
        if (digest === sha256) {
          await fs.promises.rename(partPath, target)
          await fs.promises.rm(metaPath, { force: true }).catch(() => {})
          onProgress?.(1)
          return
        }
        const hadResumeBytes = resumeState.completed.size > 0
        await cleanupResumeFiles(partPath, metaPath)
        resumeState = null
        if (hadResumeBytes) await onDiscardPartial?.()
      } else {
        probeChunkIndex = firstMissing
        totalForProbe = resumeState.total
      }
    }

    const probeStart = probeChunkIndex * chunkBytes
    const probeEnd = Math.min(probeStart + chunkBytes, totalForProbe) - 1
    const initialRequestController = new AbortController()
    const initialResponse = await fetchWithHeaderTimeout(
      url,
      { headers: { Range: `bytes=${probeStart}-${probeEnd}` } },
      signal,
      stallTimeoutMs,
      initialRequestController
    )
    if (!initialResponse.ok || !initialResponse.body) {
      initialRequestController.abort()
      throw new Error(`HTTP ${initialResponse.status} for ${url}`)
    }

    const parsedRange =
      initialResponse.status === 206 ? parseContentRange(initialResponse.headers.get('content-range')) : null
    if (initialResponse.status !== 206 || !parsedRange) {
      const hadResumeBytes = Boolean(resumeState && resumeState.completed.size > 0)
      await cleanupResumeFiles(partPath, metaPath)
      if (probeChunkIndex === 0 || initialResponse.status === 200) {
        if (hadResumeBytes && onDiscardPartial) {
          try {
            await onDiscardPartial()
          } catch (error) {
            initialRequestController.abort(error)
            await initialResponse.body.cancel().catch(() => {})
            throw error
          }
        }
        await streamResponseToFileVerified(
          initialResponse,
          url,
          target,
          sha256,
          signal,
          onProgress,
          stallTimeoutMs,
          onBytes,
          initialRequestController
        )
        return
      }
      initialRequestController.abort()
      await initialResponse.body.cancel().catch(() => {})
      if (hadResumeBytes) await onDiscardPartial?.()
      throw new Error(`HTTP ${initialResponse.status} for resumed chunk ${probeChunkIndex} of ${url}`)
    }

    if (parsedRange.start !== probeStart) {
      initialRequestController.abort()
      await initialResponse.body.cancel().catch(() => {})
      const hadResumeBytes = Boolean(resumeState && resumeState.completed.size > 0)
      await cleanupResumeFiles(partPath, metaPath)
      if (hadResumeBytes) await onDiscardPartial?.()
      throw new Error(`unexpected Content-Range "${initialResponse.headers.get('content-range')}" for ${url}`)
    }

    if (!resumeState && parsedRange.total <= parsedRange.end + 1) {
      await streamResponseToFileVerified(
        initialResponse,
        url,
        target,
        sha256,
        signal,
        onProgress,
        stallTimeoutMs,
        onBytes,
        initialRequestController
      )
      return
    }

    let initialChunk: { index: number; body: ReadableStream<Uint8Array>; requestController: AbortController } | null = {
      index: probeChunkIndex,
      body: initialResponse.body,
      requestController: initialRequestController
    }
    if (resumeState && parsedRange.total !== resumeState.total) {
      initialRequestController.abort()
      await initialResponse.body.cancel().catch(() => {})
      const hadResumeBytes = resumeState.completed.size > 0
      await cleanupResumeFiles(partPath, metaPath)
      resumeState = null
      initialChunk = null
      if (hadResumeBytes) await onDiscardPartial?.()
    }

    try {
      await parallelRangeDownload(url, target, partPath, metaPath, parsedRange.total, {
        sha256,
        signal,
        chunkBytes,
        concurrency,
        maxChunkRetries,
        stallTimeoutMs,
        initialChunk,
        completedChunks: resumeState?.completed,
        onProgress,
        onBytes,
        onVerifying
      })
    } catch (error) {
      if (allowFreshRetry && resumeState && error instanceof CompositeDigestMismatchError) {
        // An earlier mirror may have written a corrupted chunk; discard and retry fresh once.
        if (resumeState.completed.size > 0) await onDiscardPartial?.()
        await attemptDownload(false)
        return
      }
      throw error
    }
  }

  await attemptDownload(true)
}

async function streamResponseToFileVerified(
  response: Response,
  url: string,
  target: AbsoluteFilePath,
  sha256: string,
  signal: AbortSignal,
  onProgress?: (fraction: number) => void,
  stallTimeoutMs = RANGE_STALL_TIMEOUT_MS,
  onBytes?: (deltaBytes: number, reusableDeltaBytes?: number) => void,
  requestController?: AbortController
): Promise<void> {
  const total = Number(response.headers.get('content-length')) || 0
  const hash = crypto.createHash('sha256')
  let received = 0
  let completed = false

  const watchdog = createAttemptWatchdog(signal, stallTimeoutMs)
  const onWatchdogAbort = () => requestController?.abort(watchdog.signal.reason)
  if (watchdog.signal.aborted) {
    requestController?.abort(watchdog.signal.reason)
    await response.body?.cancel().catch(() => {})
    throw watchdog.toError(watchdog.signal.reason)
  }
  watchdog.signal.addEventListener('abort', onWatchdogAbort, { once: true })

  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      watchdog.touch()
      received += chunk.length
      hash.update(chunk)
      onBytes?.(chunk.length, chunk.length)
      if (total > 0) onProgress?.(received / total)
      callback(null, chunk)
    },
    flush(callback) {
      // Stop the network idle timer before local fsync/rename so slow disk commits cannot trip ERR_TIMED_OUT.
      watchdog.disarm()
      callback()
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

  try {
    watchdog.touch()
    const webStream = response.body as unknown as NodeWebReadableStream<Uint8Array>
    await pipeline(Readable.fromWeb(webStream), meter, writer, { signal: watchdog.signal })
    onProgress?.(1)
    completed = true
  } catch (error) {
    if (received > 0) onBytes?.(0, -received)
    throw watchdog.toError(error)
  } finally {
    watchdog.signal.removeEventListener('abort', onWatchdogAbort)
    watchdog.dispose(!completed)
  }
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

interface ResumeMeta {
  sha256: string
  total: number
  chunkBytes: number
  completed: number[]
}

async function cleanupResumeFiles(partPath: string, metaPath: string): Promise<void> {
  await Promise.all([
    fs.promises.rm(partPath, { force: true }).catch(() => {}),
    fs.promises.rm(metaPath, { force: true }).catch(() => {})
  ])
}

function parseResumeMeta(
  rawMeta: string,
  stat: fs.Stats,
  sha256: string,
  chunkBytes: number
): { total: number; chunkCount: number; completed: Set<number> } | null {
  const meta = JSON.parse(rawMeta) as Partial<ResumeMeta>
  if (
    meta.sha256 !== sha256 ||
    meta.chunkBytes !== chunkBytes ||
    typeof meta.total !== 'number' ||
    !Number.isSafeInteger(meta.total) ||
    meta.total <= 0 ||
    !stat.isFile() ||
    stat.size !== meta.total ||
    !Array.isArray(meta.completed)
  ) {
    return null
  }
  const chunkCount = Math.ceil(meta.total / chunkBytes)
  const completed = new Set<number>()
  for (const idx of meta.completed) {
    if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < chunkCount) {
      completed.add(idx)
    }
  }
  return { total: meta.total, chunkCount, completed }
}

/**
 * Validated on-disk partial bytes reusable across retries for `target`.
 * Used by disk-space preflight so resuming a large download does not re-charge blocks
 * already held in `${target}.part`.
 */
export function resumablePartialBytesSync(
  target: string,
  sha256: string,
  chunkBytes = RANGE_CHUNK_BYTES,
  expectedTotal?: number
): number {
  const partPath = `${target}.part`
  const metaPath = `${target}.part.json`
  try {
    const rawMeta = fs.readFileSync(metaPath, 'utf8')
    const stat = fs.statSync(partPath)
    const parsed = parseResumeMeta(rawMeta, stat, sha256, chunkBytes)
    if (!parsed || (expectedTotal !== undefined && parsed.total !== expectedTotal)) return 0
    let bytes = 0
    for (const idx of parsed.completed) {
      bytes += Math.min(chunkBytes, parsed.total - idx * chunkBytes)
    }
    return bytes
  } catch {
    return 0
  }
}

async function loadResumeState(
  partPath: string,
  metaPath: string,
  sha256: string,
  chunkBytes: number
): Promise<{ total: number; chunkCount: number; completed: Set<number> } | null> {
  try {
    const [rawMeta, stat] = await Promise.all([fs.promises.readFile(metaPath, 'utf8'), fs.promises.stat(partPath)])
    return parseResumeMeta(rawMeta, stat, sha256, chunkBytes)
  } catch {
    return null
  }
}

function firstMissingChunkIndex(chunkCount: number, completed: ReadonlySet<number>): number {
  for (let i = 0; i < chunkCount; i += 1) {
    if (!completed.has(i)) return i
  }
  return -1
}

async function writeResumeMeta(metaPath: string, meta: ResumeMeta): Promise<void> {
  await atomicWriteFile(AbsoluteFilePathSchema.parse(metaPath), JSON.stringify(meta))
}

async function parallelRangeDownload(
  url: string,
  target: AbsoluteFilePath,
  partPath: string,
  metaPath: string,
  total: number,
  options: {
    sha256: string
    signal: AbortSignal
    chunkBytes: number
    concurrency: number
    maxChunkRetries: number
    stallTimeoutMs: number
    initialChunk: { index: number; body: ReadableStream<Uint8Array>; requestController: AbortController } | null
    completedChunks?: ReadonlySet<number>
    onProgress?: (fraction: number) => void
    onBytes?: (deltaBytes: number, reusableDeltaBytes?: number) => void
    onVerifying?: () => void
  }
): Promise<void> {
  const {
    sha256,
    signal,
    chunkBytes,
    concurrency,
    maxChunkRetries,
    stallTimeoutMs,
    initialChunk,
    completedChunks,
    onProgress,
    onBytes,
    onVerifying
  } = options

  await ensureDir(AbsoluteFilePathSchema.parse(path.dirname(target)))

  const chunks: Array<{ index: number; start: number; end: number }> = []
  for (let start = 0, index = 0; start < total; start += chunkBytes, index += 1) {
    chunks.push({ index, start, end: Math.min(start + chunkBytes - 1, total - 1) })
  }

  const completed = new Set<number>(completedChunks ?? [])
  let fh: fs.promises.FileHandle | null = null
  let renamed = false
  let shouldCleanupPart = false
  let unusedInitialChunk = initialChunk
  const attemptController = new AbortController()
  const onCallerAbort = () => attemptController.abort(signal.reason)
  if (signal.aborted) {
    unusedInitialChunk?.requestController.abort(signal.reason)
    await unusedInitialChunk?.body.cancel().catch(() => {})
    throw signal.reason
  }
  signal.addEventListener('abort', onCallerAbort, { once: true })

  const chunkReceived = new Array<number>(chunks.length).fill(0)
  let totalReceived = 0
  let maxReportedFraction = -1

  const reportFraction = (fraction: number) => {
    if (fraction > maxReportedFraction) {
      maxReportedFraction = fraction
      onProgress?.(fraction)
    }
  }

  for (const idx of completed) {
    const chunk = chunks[idx]
    if (chunk) {
      const len = chunk.end - chunk.start + 1
      chunkReceived[idx] = len
      totalReceived += len
    }
  }
  if (totalReceived > 0) {
    reportFraction(Math.min(0.99, totalReceived / total))
  }

  const addBytes = (chunkIndex: number, delta: number) => {
    if (delta <= 0) return
    chunkReceived[chunkIndex] += delta
    totalReceived += delta
    onBytes?.(delta, delta)
    reportFraction(Math.min(0.99, totalReceived / total))
  }

  const resetChunkProgress = (chunkIndex: number) => {
    const rolledBack = chunkReceived[chunkIndex]
    totalReceived -= rolledBack
    chunkReceived[chunkIndex] = 0
    if (rolledBack > 0) onBytes?.(0, -rolledBack)
  }

  let metaWriteChain: Promise<void> = Promise.resolve()
  const persistMeta = () => {
    const snapshot: ResumeMeta = {
      sha256,
      total,
      chunkBytes,
      completed: [...completed].sort((a, b) => a - b)
    }
    metaWriteChain = metaWriteChain.then(() => writeResumeMeta(metaPath, snapshot)).catch(() => {})
    return metaWriteChain
  }

  const writeBodyToFile = async (
    handle: fs.promises.FileHandle,
    body: ReadableStream<Uint8Array>,
    chunk: { index: number; start: number; end: number },
    attemptSignal: AbortSignal,
    chunkController: AbortController
  ) => {
    const expectedLen = chunk.end - chunk.start + 1
    let pos = chunk.start
    let writtenForChunk = 0
    const reader = body.getReader()
    const combinedSignal = AbortSignal.any([attemptSignal, chunkController.signal])
    let stallTimer: ReturnType<typeof setTimeout> | undefined

    let onAbortReject: (() => void) | undefined
    const abortPromise = combinedSignal.aborted
      ? Promise.reject(combinedSignal.reason)
      : new Promise<never>((_resolve, reject) => {
          onAbortReject = () => reject(combinedSignal.reason)
          combinedSignal.addEventListener('abort', onAbortReject, { once: true })
        })
    abortPromise.catch(() => {})

    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer)
      if (stallTimeoutMs <= 0) return
      stallTimer = setTimeout(() => {
        const stallError = new Error(`chunk ${chunk.index} stalled for ${stallTimeoutMs}ms`)
        chunkController.abort(stallError)
        void reader.cancel(stallError).catch(() => {})
      }, stallTimeoutMs)
    }
    const onCombinedAbort = () => {
      void reader.cancel(combinedSignal.reason).catch(() => {})
    }
    combinedSignal.addEventListener('abort', onCombinedAbort, { once: true })

    try {
      armStall()
      for (;;) {
        combinedSignal.throwIfAborted()
        const readPromise = reader.read()
        readPromise.catch(() => {})
        const { done, value } = await Promise.race([readPromise, abortPromise])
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
      combinedSignal.removeEventListener('abort', onCombinedAbort)
      if (onAbortReject) combinedSignal.removeEventListener('abort', onAbortReject)
      if (combinedSignal.aborted) {
        void reader.cancel().catch(() => {})
      } else {
        await reader.cancel().catch(() => {})
      }
    }

    combinedSignal.throwIfAborted()
    if (writtenForChunk !== expectedLen) {
      throw new Error(`chunk ${chunk.index} truncated: expected ${expectedLen} bytes, got ${writtenForChunk}`)
    }
  }

  try {
    if (completedChunks) {
      fh = await fs.promises.open(partPath, 'r+')
    } else {
      await cleanupResumeFiles(partPath, metaPath)
      fh = await fs.promises.open(partPath, 'w+')
      await fh.truncate(total)
      await writeResumeMeta(metaPath, { sha256, total, chunkBytes, completed: [] })
    }
    const activeHandle = fh

    const pendingChunks = chunks.filter((chunk) => !completed.has(chunk.index))
    let nextQueueIdx = 0

    const runChunkWithRetries = async (chunk: { index: number; start: number; end: number }) => {
      let lastError: unknown
      for (let retry = 0; retry <= maxChunkRetries; retry += 1) {
        const chunkController = new AbortController()
        try {
          if (unusedInitialChunk && unusedInitialChunk.index === chunk.index && retry === 0) {
            const { body, requestController } = unusedInitialChunk
            unusedInitialChunk = null
            await writeBodyToFile(activeHandle, body, chunk, attemptController.signal, requestController)
            completed.add(chunk.index)
            void persistMeta()
            return
          }
          const res = await fetchWithHeaderTimeout(
            url,
            { headers: { Range: `bytes=${chunk.start}-${chunk.end}` } },
            attemptController.signal,
            stallTimeoutMs,
            chunkController
          )
          if (res.status !== 206 || !res.body) {
            chunkController.abort()
            void res.body?.cancel().catch(() => {})
            throw new Error(`HTTP ${res.status} for chunk ${chunk.index} of ${url}`)
          }
          const rangeInfo = parseContentRange(res.headers.get('content-range'))
          if (
            !rangeInfo ||
            rangeInfo.start !== chunk.start ||
            rangeInfo.end !== chunk.end ||
            rangeInfo.total !== total
          ) {
            chunkController.abort()
            void res.body.cancel().catch(() => {})
            throw new Error(`unexpected Content-Range "${res.headers.get('content-range')}" for chunk ${chunk.index}`)
          }
          await writeBodyToFile(activeHandle, res.body, chunk, attemptController.signal, chunkController)
          completed.add(chunk.index)
          void persistMeta()
          return
        } catch (error) {
          chunkController.abort(error)
          lastError = error
          resetChunkProgress(chunk.index)
          if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') {
            shouldCleanupPart = true
            throw error
          }
          if (attemptController.signal.aborted || isStorageError(error)) throw error
          if (retry >= maxChunkRetries) throw error
        }
      }
      throw lastError
    }

    let firstError: { error: unknown } | null = null
    const recordFirstError = (error: unknown) => {
      if (!firstError) {
        firstError = { error }
        attemptController.abort(error)
      }
    }
    const workerLoop = async () => {
      for (;;) {
        attemptController.signal.throwIfAborted()
        const idx = nextQueueIdx
        if (idx >= pendingChunks.length) return
        nextQueueIdx += 1
        try {
          await runChunkWithRetries(pendingChunks[idx])
        } catch (error) {
          recordFirstError(error)
          throw error
        }
      }
    }

    const workerCount = Math.min(concurrency, pendingChunks.length)
    const workerResults = await Promise.allSettled(Array.from({ length: workerCount }, () => workerLoop()))
    if (unusedInitialChunk) {
      unusedInitialChunk.requestController.abort()
      await unusedInitialChunk.body.cancel().catch(() => {})
      unusedInitialChunk = null
    }
    const capturedError = firstError as { error: unknown } | null
    if (capturedError) throw capturedError.error
    const failedWorker = workerResults.find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failedWorker) {
      attemptController.abort(failedWorker.reason)
      throw failedWorker.reason
    }

    await metaWriteChain
    signal.throwIfAborted()
    await activeHandle.sync()
    await activeHandle.close()
    fh = null

    onVerifying?.()
    const digest = await hashFileSha256(partPath, signal)
    if (digest !== sha256) {
      shouldCleanupPart = true
      throw new CompositeDigestMismatchError(`sha256 mismatch for ${url}: expected ${sha256}, got ${digest}`)
    }
    await fs.promises.rename(partPath, target)
    renamed = true
    await fs.promises.rm(metaPath, { force: true }).catch(() => {})
    reportFraction(1)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') shouldCleanupPart = true
    throw error
  } finally {
    signal.removeEventListener('abort', onCallerAbort)
    await metaWriteChain.catch(() => {})
    if (fh) {
      if (!renamed && !shouldCleanupPart && completed.size > 0) {
        await fh.sync().catch(() => {})
      }
      await fh.close().catch(() => {})
      fh = null
    }
    if (!renamed && shouldCleanupPart) {
      await cleanupResumeFiles(partPath, metaPath)
    } else if (!renamed && completed.size > 0) {
      await persistMeta()
    }
  }
}

export async function hashFileSha256(filePath: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const hash = crypto.createHash('sha256')
  const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024, signal })
  try {
    for await (const chunk of stream) hash.update(chunk as Buffer)
    return hash.digest('hex')
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  }
}

/**
 * Fetch `url` as text and verify its sha256. For the small config files whose bytes are
 * transformed before landing on disk, where streaming to a file would only mean writing
 * something that is not the artifact anyway.
 */
export async function fetchTextVerified(
  url: string,
  options: { sha256: string; signal: AbortSignal; stallTimeoutMs?: number }
): Promise<string> {
  const timeoutMs = options.stallTimeoutMs ?? RANGE_STALL_TIMEOUT_MS
  const watchdog = createAttemptWatchdog(options.signal, timeoutMs)
  let completed = false
  try {
    const response = await net.fetch(url, { signal: watchdog.signal })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new HttpError(response.status)
    }
    watchdog.touch()
    let body: Buffer
    if (response.body) {
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          watchdog.touch()
          chunks.push(value)
        }
        watchdog.disarm()
      } finally {
        reader.releaseLock()
      }
      body = Buffer.concat(chunks)
    } else {
      body = Buffer.from(await response.arrayBuffer())
      watchdog.disarm()
    }
    const digest = crypto.createHash('sha256').update(body).digest('hex')
    if (digest !== options.sha256) {
      throw new Error(`sha256 mismatch for ${url}: expected ${options.sha256}, got ${digest}`)
    }
    completed = true
    return body.toString('utf8')
  } catch (error) {
    throw watchdog.toError(error)
  } finally {
    watchdog.dispose(!completed)
  }
}

/** Write `text` to `dest` through a temp file, so a crash mid-write cannot leave a
 * half-written file that looks installed. */
export async function writeFileAtomic(dest: string, text: string): Promise<void> {
  await ensureDir(AbsoluteFilePathSchema.parse(path.dirname(dest)))
  await atomicWriteFile(AbsoluteFilePathSchema.parse(dest), text)
}

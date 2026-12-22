import crypto from 'node:crypto'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web'

import { net } from 'electron'

import { loggerService } from '@logger'
import { atomicWriteFile, createPreparedAtomicWriteStream, ensureDir } from '@main/utils/file'
import type { LocalModelDownloadFailureDetail } from '@shared/data/presets/localModel'
import { AbsoluteFilePathSchema } from '@shared/types/file'

/** Maximum silence (headers or body chunks) before one mirror attempt times out. */
export const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000

const logger = loggerService.withContext('localModelDownloadEngine')

/**
 * The one way bytes enter the local-model directories: try each mirror in turn,
 * stream to a temp file while hashing, and only rename into place once the digest
 * matches. Everything downloadable — model files and the shared runtime tarball —
 * goes through {@link withMirrorFallback} and {@link streamToFileVerified}.
 */

type DownloadAttemptFailure = LocalModelDownloadFailureDetail['attempts'][number]

export class LocalModelDownloadError extends Error {
  constructor(
    readonly target: string,
    readonly attempts: DownloadAttemptFailure[]
  ) {
    super(`Failed to download ${target}: ${attempts.map(({ reason, url }) => `${reason} for ${url}`).join(', ')}`)
  }

  toDetail(): LocalModelDownloadFailureDetail {
    return { target: this.target.slice(0, 256), attempts: this.attempts.slice(0, 4) }
  }
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

function describeFailure(url: string, error: unknown): DownloadAttemptFailure {
  const parsed = URL.parse(url)
  const source =
    parsed && ['https:', 'http:'].includes(parsed.protocol) ? (parsed.origin + parsed.pathname).slice(0, 1024) : ''
  if (error instanceof HttpError) return { url: source, status: error.status, reason: error.message }

  // Native errors can include signed redirects and local paths. Only forward diagnostic codes.
  const message = error instanceof Error ? error.message : ''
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
    if (controller.signal.aborted) return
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

/**
 * Run `attempt` against each URL until one succeeds. A mirror that is unreachable and
 * one that serves corrupt bytes fail identically here, so a bad-but-live mirror can
 * never make the whole download terminal while another mirror still has good bytes —
 * which is why verification belongs inside the attempt rather than after this loop.
 *
 * Abort is not a mirror failure: a cancelled download must stop, not walk the rest of
 * the list re-issuing requests that will be aborted too.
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
      if (signal.aborted) throw error
      const failure = describeFailure(url, error)
      attempts.push(failure)
      logger.warn(`mirror failed for ${label}`, failure)
    }
  }
  throw new LocalModelDownloadError(label, attempts)
}

/**
 * Stream `url` into `dest`, verifying sha256 as the bytes go by. Writes through
 * `${dest}.tmp` and renames only after the digest matches, so a failed or cancelled
 * attempt leaves nothing for a later readiness probe to mistake for a real file.
 *
 * The digest replaces the size floor the download path used to rely on: a truncated
 * response, an LFS pointer and a captive-portal page all fail it, and unlike a floor
 * it also catches a corrupted body of exactly the right length.
 */
export async function streamToFileVerified(
  url: string,
  dest: string,
  options: { sha256: string; signal: AbortSignal; onProgress?: (fraction: number) => void }
): Promise<void> {
  const { sha256, signal, onProgress } = options
  const watchdog = createAttemptWatchdog(signal)
  let completed = false
  try {
    const response = await net.fetch(url, { signal: watchdog.signal })
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => {})
      throw new HttpError(response.status)
    }
    watchdog.touch()

    const total = Number(response.headers.get('content-length')) || 0
    const hash = crypto.createHash('sha256')
    const target = AbsoluteFilePathSchema.parse(dest)
    let received = 0
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        watchdog.touch()
        received += chunk.length
        hash.update(chunk)
        if (total > 0) onProgress?.(received / total)
        callback(null, chunk)
      },
      flush(callback) {
        // Stop the network idle timer before local fsync/rename so slow disk commits cannot trip ERR_TIMED_OUT.
        watchdog.disarm()
        callback()
      }
    })

    await ensureDir(AbsoluteFilePathSchema.parse(path.dirname(dest)))
    const writer = createPreparedAtomicWriteStream(target, async (prepared) => {
      const digest = hash.digest('hex')
      if (digest !== sha256) {
        await prepared.abort()
        throw new Error(`sha256 mismatch: expected ${sha256}, got ${digest}`)
      }
      await prepared.commit()
    })

    // net.fetch's body is the DOM ReadableStream; Readable.fromWeb wants the
    // node:stream/web flavour — same runtime object, divergent lib types.
    const webStream = response.body as unknown as NodeWebReadableStream<Uint8Array>
    await pipeline(Readable.fromWeb(webStream), meter, writer, { signal: watchdog.signal })
    onProgress?.(1)
    completed = true
  } catch (error) {
    throw watchdog.toError(error)
  } finally {
    watchdog.dispose(!completed)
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
  const watchdog = createAttemptWatchdog(options.signal)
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
      throw new Error(`sha256 mismatch: expected ${options.sha256}, got ${digest}`)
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

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { net } from 'electron'

import { loggerService } from '@logger'
import { atomicWriteFile, ensureDir } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const logger = loggerService.withContext('localModelXetDownload')

const XET_WINDOW_BYTES = 64 * 1024 * 1024
const XET_DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024
const XET_DEFAULT_CONCURRENCY = 6
const XET_MAX_RANGE_RETRIES = 2
const XET_TOKEN_REFRESH_MARGIN_SEC = 60
const XET_DEFAULT_TIMEOUT_MS = 30_000

const ALLOWED_XET_AUTH_HOSTS = new Set(['huggingface.co'])

export interface XetTarget {
  hash: string
  authUrl: string
  reconstructionUrl: string
}

interface XetTokenResponse {
  accessToken: string
  exp: number
  casUrl?: string
}

interface XetTerm {
  hash: string
  unpacked_length: number
  range: { start: number; end: number }
}

interface XetFetchRange {
  range: { start: number; end: number }
  url: string
  url_range: { start: number; end: number }
}

interface XetReconstructionResponse {
  offset_into_first_range: number
  terms: XetTerm[]
  fetch_info: Record<string, XetFetchRange[]>
}

interface ResumeMeta {
  sha256: string
  total: number
  chunkBytes: number
  completed: number[]
}

type XetFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface XetDownloadOptions {
  sha256: string
  sizeBytes: number
  signal: AbortSignal
  chunkBytes?: number
  stallTimeoutMs?: number
  concurrency?: number
  windowBytes?: number
  onProgress?: (fraction: number) => void
  onBytes?: (deltaBytes: number, reusableDeltaBytes?: number) => void
  onVerifying?: () => void
  onDiscardPartial?: () => Promise<void>
  /** Injectable hooks for unit testing. */
  probe?: (url: string, signal: AbortSignal, timeoutMs: number) => Promise<XetTarget | null>
  fetchImpl?: XetFetch
}

/** True for Hugging Face Hub direct file resolve URLs that may advertise Xet CAS headers. */
export function isHuggingFaceResolveUrl(url: string): boolean {
  const parsed = URL.parse(url)
  return parsed?.protocol === 'https:' && parsed.hostname === 'huggingface.co' && parsed.pathname.includes('/resolve/')
}

/** Extract `rel="xet-auth"` and `rel="xet-reconstruction-info"` URLs from an HTTP `Link` header. */
export function parseXetLinkHeaders(linkHeader: string): { authUrl?: string; reconstructionUrl?: string } {
  const authMatch = linkHeader.match(/<([^>]+)>;\s*rel="xet-auth"/)
  const reconMatch = linkHeader.match(/<([^>]+)>;\s*rel="xet-reconstruction-info"/)
  return {
    authUrl: authMatch?.[1],
    reconstructionUrl: reconMatch?.[1]
  }
}

function isAllowedXetUrl(rawUrl: string, allowAuthHostOnly: boolean): boolean {
  const parsed = URL.parse(rawUrl)
  if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) return false
  if (allowAuthHostOnly) return ALLOWED_XET_AUTH_HOSTS.has(parsed.hostname)
  return parsed.hostname.endsWith('.hf.co') || parsed.hostname === 'huggingface.co'
}

/** Decompress a single raw LZ4 block into `out` starting at `offset`, returning the new write offset. */
export function decompressLz4Block(src: Uint8Array, out: Buffer, offset: number): number {
  let si = 0
  let di = offset
  while (si < src.length) {
    const token = src[si++]
    let litLen = token >> 4
    if (litLen === 15) {
      let extra: number
      do {
        if (si >= src.length) throw new Error('Truncated LZ4 literal length')
        extra = src[si++]
        litLen += extra
      } while (extra === 255)
    }
    if (litLen > 0) {
      if (si + litLen > src.length || di + litLen > out.length) {
        throw new Error('LZ4 literal out of bounds')
      }
      out.set(src.subarray(si, si + litLen), di)
      si += litLen
      di += litLen
    }
    if (si >= src.length) break
    if (si + 2 > src.length) throw new Error('Truncated LZ4 match offset')
    const matchOffset = src[si] | (src[si + 1] << 8)
    si += 2
    if (matchOffset === 0 || matchOffset > di) throw new Error('Invalid LZ4 match offset')
    let matchLen = (token & 0x0f) + 4
    if ((token & 0x0f) === 15) {
      let extra: number
      do {
        if (si >= src.length) throw new Error('Truncated LZ4 match length')
        extra = src[si++]
        matchLen += extra
      } while (extra === 255)
    }
    if (di + matchLen > out.length) throw new Error('LZ4 match out of bounds')
    let matchPos = di - matchOffset
    for (let i = 0; i < matchLen; i++) {
      out[di++] = out[matchPos++]
    }
  }
  return di
}

/** Decompress an LZ4 Frame (magic `0x184D2204`) or raw LZ4 block into a Buffer of `uncompressedLength`. */
export function decompressLz4Frame(src: Uint8Array, uncompressedLength: number): Buffer {
  const out = Buffer.allocUnsafe(uncompressedLength)
  if (src.length < 7 || src[0] !== 0x04 || src[1] !== 0x22 || src[2] !== 0x4d || src[3] !== 0x18) {
    const written = decompressLz4Block(src, out, 0)
    if (written !== uncompressedLength) {
      throw new Error(`LZ4 block length mismatch: ${written} !== ${uncompressedLength}`)
    }
    return out
  }
  const flg = src[4]
  const hasBlockChecksum = (flg & 0x10) !== 0
  const hasContentSize = (flg & 0x08) !== 0
  const hasDictId = (flg & 0x01) !== 0
  let pos = 6 + (hasContentSize ? 8 : 0) + (hasDictId ? 4 : 0) + 1
  if (pos > src.length) throw new Error('Truncated LZ4 frame header')
  let di = 0
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength)
  while (pos + 4 <= src.length) {
    const blockSize = view.getUint32(pos, true)
    pos += 4
    if (blockSize === 0) break
    const isUncompressed = (blockSize & 0x80000000) !== 0
    const size = blockSize & 0x7fffffff
    if (pos + size > src.length) throw new Error('Truncated LZ4 frame block')
    const block = src.subarray(pos, pos + size)
    pos += size + (hasBlockChecksum ? 4 : 0)
    if (isUncompressed) {
      if (di + size > out.length) throw new Error('Uncompressed LZ4 block exceeds output length')
      out.set(block, di)
      di += size
    } else {
      di = decompressLz4Block(block, out, di)
    }
  }
  if (di !== uncompressedLength) {
    throw new Error(`LZ4 frame length mismatch: ${di} !== ${uncompressedLength}`)
  }
  return out
}

/** Reverse Xet ByteGrouping4 transposition (`bg4`) back into sequential byte order. */
export function unshuffleBg4(src: Uint8Array): Buffer {
  const len = src.length
  const out = Buffer.allocUnsafe(len)
  const split = Math.floor(len / 4)
  const rem = len % 4
  let offset = 0
  for (let g = 0; g < 4; g++) {
    const count = split + (g < rem ? 1 : 0)
    for (let i = 0; i < count; i++) {
      out[i * 4 + g] = src[offset++]
    }
  }
  return out
}

/**
 * Decode a contiguous slice of Xorb chunks (each prefixed by an 8-byte header:
 * version[1], compressedLen[3 LE], compressionType[1], uncompressedLen[3 LE]).
 */
export function decodeXorbChunks(buf: Uint8Array): Buffer[] {
  const chunks: Buffer[] = []
  let pos = 0
  while (pos < buf.length) {
    if (pos + 8 > buf.length) throw new Error('Truncated Xorb chunk header')
    const version = buf[pos]
    if (version !== 0) throw new Error(`Unsupported Xorb chunk version: ${version}`)
    const compLen = buf[pos + 1] | (buf[pos + 2] << 8) | (buf[pos + 3] << 16)
    const compType = buf[pos + 4]
    const uncompLen = buf[pos + 5] | (buf[pos + 6] << 8) | (buf[pos + 7] << 16)
    pos += 8
    if (pos + compLen > buf.length) throw new Error('Truncated Xorb chunk payload')
    const payload = buf.subarray(pos, pos + compLen)
    pos += compLen
    if (compType === 0) {
      if (payload.length !== uncompLen) throw new Error('Uncompressed Xorb chunk length mismatch')
      chunks.push(Buffer.from(payload))
    } else if (compType === 1) {
      chunks.push(decompressLz4Frame(payload, uncompLen))
    } else if (compType === 2) {
      chunks.push(unshuffleBg4(decompressLz4Frame(payload, uncompLen)))
    } else {
      throw new Error(`Unsupported Xorb compression type: ${compType}`)
    }
  }
  return chunks
}

function headerToString(headers: Record<string, string | string[] | undefined>, key: string): string | undefined {
  const value = headers[key] ?? headers[key.toLowerCase()]
  if (Array.isArray(value)) return value.join(', ')
  return value
}

/**
 * Send a `HEAD` request with `redirect: 'manual'` via Electron `net.request` to read
 * Hugging Face's `X-Xet-Hash` and `Link` headers before any CDN redirect.
 */
export async function probeXetTarget(
  url: string,
  signal: AbortSignal,
  timeoutMs = XET_DEFAULT_TIMEOUT_MS
): Promise<XetTarget | null> {
  if (!isHuggingFaceResolveUrl(url) || typeof net?.request !== 'function') return null
  const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
  const request = net.request({
    url,
    method: 'HEAD',
    credentials: 'omit',
    redirect: 'manual'
  })
  const { promise, resolve, reject } = Promise.withResolvers<XetTarget | null>()
  const onAbort = () => reject(combined.reason)
  combined.addEventListener('abort', onAbort, { once: true })

  const extractTarget = (headers: Record<string, string | string[] | undefined>): XetTarget | null => {
    const hash = headerToString(headers, 'x-xet-hash')?.trim()
    const link = headerToString(headers, 'link')
    if (!hash || !link) return null
    const { authUrl, reconstructionUrl } = parseXetLinkHeaders(link)
    if (!authUrl || !reconstructionUrl) return null
    if (!isAllowedXetUrl(authUrl, true) || !isAllowedXetUrl(reconstructionUrl, false)) return null
    return { hash, authUrl, reconstructionUrl }
  }

  try {
    request.on('error', reject)
    request.once('redirect', (_status, _method, _location, responseHeaders) => {
      resolve(extractTarget(responseHeaders))
      request.abort()
    })
    request.once('response', (res) => {
      resolve(extractTarget(res.headers))
      request.abort()
    })
    request.end()
    return await promise
  } finally {
    combined.removeEventListener('abort', onAbort)
    request.abort()
  }
}

async function fetchWithTimeout(
  fetchImpl: XetFetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs: number
): Promise<Response> {
  const combined = timeoutMs > 0 ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : signal
  return fetchImpl(url, { ...init, signal: combined })
}

async function fetchXorbRangeWithRetry(
  fetchImpl: XetFetch,
  info: XetFetchRange,
  signal: AbortSignal,
  timeoutMs: number
): Promise<Buffer[]> {
  let lastError: unknown
  for (let attempt = 0; attempt <= XET_MAX_RANGE_RETRIES; attempt++) {
    signal.throwIfAborted()
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        info.url,
        {
          headers: { Range: `bytes=${info.url_range.start}-${info.url_range.end}` },
          credentials: 'omit'
        },
        signal,
        timeoutMs
      )
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        throw new Error(`HTTP ${response.status} fetching xorb range`)
      }
      const bytes = Buffer.from(await response.arrayBuffer())
      return decodeXorbChunks(bytes)
    } catch (error) {
      if (signal.aborted) throw error
      lastError = error
    }
  }
  throw lastError
}

function isStorageError(error: unknown): boolean {
  const { code, path: errPath } = (error ?? {}) as NodeJS.ErrnoException
  return (
    !!errPath ||
    ['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EIO', 'EDQUOT', 'EBUSY', 'EMFILE', 'ENFILE'].includes(code ?? '')
  )
}

async function loadExistingResume(
  partPath: string,
  metaPath: string,
  sha256: string,
  sizeBytes: number,
  chunkBytes: number
): Promise<Set<number> | null> {
  try {
    const [rawMeta, stat] = await Promise.all([fs.promises.readFile(metaPath, 'utf8'), fs.promises.stat(partPath)])
    const meta = JSON.parse(rawMeta) as Partial<ResumeMeta>
    if (
      meta.sha256 !== sha256 ||
      meta.total !== sizeBytes ||
      meta.chunkBytes !== chunkBytes ||
      !stat.isFile() ||
      stat.size !== sizeBytes ||
      !Array.isArray(meta.completed)
    ) {
      return null
    }
    const chunkCount = Math.ceil(sizeBytes / chunkBytes)
    const completed = new Set<number>()
    for (const idx of meta.completed) {
      if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < chunkCount) {
        completed.add(idx)
      }
    }
    return completed
  } catch {
    return null
  }
}

async function hashFileSha256(filePath: string, signal: AbortSignal): Promise<string> {
  const hash = crypto.createHash('sha256')
  const stream = fs.createReadStream(filePath)
  const onAbort = () => stream.destroy(signal.reason as Error)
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
 * Attempt to download a Hugging Face Hub file via Xet CAS reconstruction, persisting completed
 * `chunkBytes`-aligned chunks into `${dest}.part` + `${dest}.part.json` so cancellation and
 * fallback share the same resumable partial format as HTTP Range downloads.
 *
 * Returns `true` when the file is fully downloaded, SHA-256 verified, and atomically landed at `dest`.
 * Returns `false` when the file is not backed by Xet or when a recoverable network/protocol failure occurs
 * so the caller can fall back transparently to standard HTTP range downloading.
 */
export async function downloadViaXet(url: string, dest: string, options: XetDownloadOptions): Promise<boolean> {
  const {
    sha256,
    sizeBytes,
    signal,
    chunkBytes = XET_DEFAULT_CHUNK_BYTES,
    stallTimeoutMs = XET_DEFAULT_TIMEOUT_MS,
    concurrency = XET_DEFAULT_CONCURRENCY,
    windowBytes = XET_WINDOW_BYTES,
    onProgress,
    onBytes,
    onVerifying,
    onDiscardPartial,
    probe = probeXetTarget,
    fetchImpl = net.fetch
  } = options

  signal.throwIfAborted()
  let target: XetTarget | null
  try {
    target = await probe(url, signal, stallTimeoutMs)
  } catch (error) {
    if (signal.aborted) throw error
    logger.warn('Xet probe failed, falling back to HTTP', { url, error: String(error) })
    return false
  }
  if (!target) return false

  const destPath = AbsoluteFilePathSchema.parse(dest)
  const partPath = `${destPath}.part`
  const metaPath = `${destPath}.part.json`
  await ensureDir(AbsoluteFilePathSchema.parse(path.dirname(destPath)))

  const chunkCount = Math.ceil(sizeBytes / chunkBytes)
  const chunksPerWindow = Math.max(1, Math.floor(windowBytes / chunkBytes))
  const existing = await loadExistingResume(partPath, metaPath, sha256, sizeBytes, chunkBytes)
  const completed = new Set<number>(existing ?? [])

  const persistMeta = async () => {
    const snapshot: ResumeMeta = {
      sha256,
      total: sizeBytes,
      chunkBytes,
      completed: [...completed].sort((a, b) => a - b)
    }
    await atomicWriteFile(AbsoluteFilePathSchema.parse(metaPath), JSON.stringify(snapshot))
  }

  let totalCompletedBytes = 0
  for (const idx of completed) {
    totalCompletedBytes += Math.min(chunkBytes, sizeBytes - idx * chunkBytes)
  }
  if (totalCompletedBytes > 0) {
    onProgress?.(Math.min(0.99, totalCompletedBytes / sizeBytes))
  }

  let fh: fs.promises.FileHandle | null = null
  let token: XetTokenResponse | null = null

  const ensureToken = async (): Promise<string> => {
    const nowSec = Math.floor(Date.now() / 1000)
    if (token && token.exp - XET_TOKEN_REFRESH_MARGIN_SEC > nowSec) return token.accessToken
    const res = await fetchWithTimeout(fetchImpl, target.authUrl, { credentials: 'omit' }, signal, stallTimeoutMs)
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      throw new Error(`HTTP ${res.status} fetching Xet read token`)
    }
    const parsed = (await res.json()) as XetTokenResponse
    if (!parsed.accessToken || typeof parsed.exp !== 'number') {
      throw new Error('Invalid Xet read token response')
    }
    token = parsed
    return parsed.accessToken
  }

  try {
    if (completed.size < chunkCount) {
      fh = await fs.promises.open(partPath, existing ? 'r+' : 'w+')
      if (!existing) {
        await fh.truncate(sizeBytes)
        await persistMeta()
      }

      for (let firstChunk = 0; firstChunk < chunkCount; firstChunk += chunksPerWindow) {
        signal.throwIfAborted()
        const lastChunk = Math.min(firstChunk + chunksPerWindow - 1, chunkCount - 1)
        let hasMissing = false
        for (let ci = firstChunk; ci <= lastChunk; ci++) {
          if (!completed.has(ci)) {
            hasMissing = true
            break
          }
        }
        if (!hasMissing) continue

        const windowStart = firstChunk * chunkBytes
        const windowEnd = Math.min((lastChunk + 1) * chunkBytes, sizeBytes) - 1
        const expectedWindowLen = windowEnd - windowStart + 1
        const accessToken = await ensureToken()
        const reconRes = await fetchWithTimeout(
          fetchImpl,
          target.reconstructionUrl,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Range: `bytes=${windowStart}-${windowEnd}`
            },
            credentials: 'omit'
          },
          signal,
          stallTimeoutMs
        )
        if (!reconRes.ok) {
          void reconRes.body?.cancel().catch(() => {})
          throw new Error(`HTTP ${reconRes.status} fetching Xet reconstruction`)
        }
        const recon = (await reconRes.json()) as XetReconstructionResponse
        if (!Array.isArray(recon.terms) || recon.terms.length === 0 || !recon.fetch_info) {
          throw new Error('Empty Xet reconstruction response')
        }

        const rangeKey = (hash: string, r: XetFetchRange) => `${hash}:${r.range.start}-${r.range.end}`
        const needed = new Map<string, XetFetchRange>()
        const termPlans: { term: XetTerm; info: XetFetchRange; key: string }[] = []
        for (const term of recon.terms) {
          const candidates = recon.fetch_info[term.hash]
          const info = candidates?.find((f) => f.range.start <= term.range.start && f.range.end >= term.range.end)
          if (!info) throw new Error(`Missing Xet fetch_info for ${term.hash}`)
          const key = rangeKey(term.hash, info)
          if (!needed.has(key)) needed.set(key, info)
          termPlans.push({ term, info, key })
        }

        const decodedRanges = new Map<string, Buffer[]>()
        const entries = [...needed.entries()]
        let nextIdx = 0
        const workerCount = Math.min(Math.max(1, concurrency), entries.length)
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (nextIdx < entries.length) {
              signal.throwIfAborted()
              const current = nextIdx++
              const [key, info] = entries[current]
              const chunks = await fetchXorbRangeWithRetry(fetchImpl, info, signal, stallTimeoutMs)
              decodedRanges.set(key, chunks)
            }
          })
        )

        let skip = recon.offset_into_first_range ?? 0
        let fileOffset = windowStart
        let windowRemaining = expectedWindowLen
        let newlyCompleted = false
        for (const { term, info, key } of termPlans) {
          if (windowRemaining <= 0) break
          const chunks = decodedRanges.get(key)
          if (!chunks) throw new Error(`Missing decoded xorb range ${key}`)
          const startIdx = term.range.start - info.range.start
          const endIdx = term.range.end - info.range.start
          for (let ci = startIdx; ci < endIdx && windowRemaining > 0; ci++) {
            signal.throwIfAborted()
            let slice = chunks[ci]
            if (!slice) throw new Error(`Missing decoded chunk index ${ci}`)
            if (skip > 0) {
              if (skip >= slice.length) {
                skip -= slice.length
                continue
              }
              slice = slice.subarray(skip)
              skip = 0
            }
            if (slice.length > windowRemaining) {
              slice = slice.subarray(0, windowRemaining)
            }

            // Write slice across chunk boundaries, skipping chunks already persisted on disk.
            let slicePos = 0
            while (slicePos < slice.length) {
              const chunkIdx = Math.floor(fileOffset / chunkBytes)
              const chunkEnd = Math.min((chunkIdx + 1) * chunkBytes, sizeBytes)
              const take = Math.min(slice.length - slicePos, chunkEnd - fileOffset)
              if (!completed.has(chunkIdx)) {
                await fh.write(slice, slicePos, take, fileOffset)
                totalCompletedBytes += take
                onBytes?.(take, take)
                onProgress?.(Math.min(0.99, totalCompletedBytes / sizeBytes))
              }
              fileOffset += take
              slicePos += take
              windowRemaining -= take
              if (fileOffset === chunkEnd && !completed.has(chunkIdx)) {
                completed.add(chunkIdx)
                newlyCompleted = true
              }
            }
          }
        }
        if (windowRemaining !== 0) {
          throw new Error(`Short Xet window reconstruction: ${windowRemaining} bytes remaining`)
        }
        if (newlyCompleted) {
          await persistMeta()
        }
      }

      await fh.close()
      fh = null
    }

    onVerifying?.()
    const digest = await hashFileSha256(partPath, signal)
    if (digest !== sha256) {
      await fs.promises.rm(partPath, { force: true }).catch(() => {})
      await fs.promises.rm(metaPath, { force: true }).catch(() => {})
      if (completed.size > 0) await onDiscardPartial?.()
      logger.warn('Xet SHA-256 mismatch, falling back to HTTP', { url })
      return false
    }

    await fs.promises.rename(partPath, destPath)
    await fs.promises.rm(metaPath, { force: true }).catch(() => {})
    onProgress?.(1)
    logger.info('Downloaded local model file via Hugging Face Xet CAS', {
      hash: target.hash,
      bytes: sizeBytes
    })
    return true
  } catch (error) {
    if (fh) {
      await fh.close().catch(() => {})
      fh = null
    }
    if (signal.aborted || isStorageError(error)) throw error
    logger.warn('Xet CAS download failed, falling back to HTTP', {
      url,
      error: error instanceof Error ? error.message : String(error)
    })
    return false
  }
}

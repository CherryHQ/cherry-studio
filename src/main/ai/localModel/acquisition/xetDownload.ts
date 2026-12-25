import crypto from 'node:crypto'
import type { Writable } from 'node:stream'
import { finished } from 'node:stream/promises'

import { net } from 'electron'

import { loggerService } from '@logger'
import { createPreparedAtomicWriteStream } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const logger = loggerService.withContext('localModelXetDownload')

const XET_WINDOW_BYTES = 64 * 1024 * 1024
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

type XetFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface XetDownloadOptions {
  sha256: string
  sizeBytes: number
  signal: AbortSignal
  stallTimeoutMs?: number
  concurrency?: number
  windowBytes?: number
  onProgress?: (fraction: number) => void
  onBytes?: (deltaBytes: number) => void
  onVerifying?: () => void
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
  const { code, path } = (error ?? {}) as NodeJS.ErrnoException
  return (
    !!path || ['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EIO', 'EDQUOT', 'EBUSY', 'EMFILE', 'ENFILE'].includes(code ?? '')
  )
}

async function writeChunk(stream: Writable, chunk: Buffer): Promise<void> {
  if (!stream.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        stream.off('error', onError)
        resolve()
      }
      const onError = (err: Error) => {
        stream.off('drain', onDrain)
        reject(err)
      }
      stream.once('drain', onDrain)
      stream.once('error', onError)
    })
  }
}

/**
 * Attempt to download a Hugging Face Hub file via Xet CAS reconstruction.
 * Returns `true` when the file is fully downloaded, SHA-256 verified, and atomically landed at `dest`.
 * Returns `false` when the file is not backed by Xet or when a recoverable network/protocol failure occurs
 * so the caller can fall back transparently to standard HTTP range downloading.
 */
export async function downloadViaXet(url: string, dest: string, options: XetDownloadOptions): Promise<boolean> {
  const {
    sha256,
    sizeBytes,
    signal,
    stallTimeoutMs = XET_DEFAULT_TIMEOUT_MS,
    concurrency = XET_DEFAULT_CONCURRENCY,
    windowBytes = XET_WINDOW_BYTES,
    onProgress,
    onBytes,
    onVerifying,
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
  const hasher = crypto.createHash('sha256')
  const writer = createPreparedAtomicWriteStream(destPath, async (prepared) => {
    onVerifying?.()
    const digest = hasher.digest('hex')
    if (digest !== sha256) {
      throw new Error(`sha256 mismatch (xet): expected ${sha256}, got ${digest}`)
    }
    await prepared.commit()
  })
  const writerDone = finished(writer)
  void writerDone.catch(() => {})
  let token: XetTokenResponse | null = null
  let totalWritten = 0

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
    for (let windowStart = 0; windowStart < sizeBytes; windowStart += windowBytes) {
      signal.throwIfAborted()
      const windowEnd = Math.min(windowStart + windowBytes, sizeBytes) - 1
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

      // Collect unique xorb fetch ranges required by this window's terms.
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

      // Fetch and decode unique xorb ranges concurrently with bounded concurrency.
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

      // Stream reassembled terms sequentially to disk and update SHA-256 + progress.
      let skip = recon.offset_into_first_range ?? 0
      let windowRemaining = expectedWindowLen
      for (const { term, info, key } of termPlans) {
        if (windowRemaining <= 0) break
        const chunks = decodedRanges.get(key)
        if (!chunks) throw new Error(`Missing decoded xorb range ${key}`)
        const startIdx = term.range.start - info.range.start
        const endIdx = term.range.end - info.range.start
        for (let ci = startIdx; ci < endIdx && windowRemaining > 0; ci++) {
          let chunk = chunks[ci]
          if (!chunk) throw new Error(`Missing decoded chunk index ${ci}`)
          if (skip > 0) {
            if (skip >= chunk.length) {
              skip -= chunk.length
              continue
            }
            chunk = chunk.subarray(skip)
            skip = 0
          }
          if (chunk.length > windowRemaining) {
            chunk = chunk.subarray(0, windowRemaining)
          }
          hasher.update(chunk)
          await writeChunk(writer, chunk)
          totalWritten += chunk.length
          windowRemaining -= chunk.length
          onBytes?.(chunk.length)
          onProgress?.(Math.min(0.999, totalWritten / sizeBytes))
        }
      }
      if (windowRemaining !== 0) {
        throw new Error(`Short Xet window reconstruction: ${windowRemaining} bytes remaining`)
      }
    }

    writer.end()
    await writerDone
    onProgress?.(1)
    logger.info('Downloaded local model file via Hugging Face Xet CAS', {
      hash: target.hash,
      bytes: totalWritten
    })
    return true
  } catch (error) {
    await writer.abort().catch(() => {})
    if (signal.aborted || isStorageError(error)) throw error
    logger.warn('Xet CAS download failed, falling back to HTTP', {
      url,
      error: error instanceof Error ? error.message : String(error)
    })
    return false
  }
}

import { promisify } from 'node:util'
import { gzip } from 'node:zlib'

import type { FetchFunction } from '@ai-sdk/provider-utils'

import { loggerService } from '@logger'

import { HTTP_TRACE_FINAL_BODY_SLOT, type HttpTraceFinalBodySlot } from './customFetch'

const logger = loggerService.withContext('aiCore.utils.gzipRequestBody')
const gzipAsync = promisify(gzip)

/** Skip gzip below 1 KiB where framing overhead usually outweighs wire savings. */
export const DEFAULT_GZIP_MIN_BYTES = 1024

const JSON_CONTENT_TYPE_RE = /^application\/(?:[\w.+-]+\+)?json\b/i

export interface GzipRequestBodyOptions {
  /** Minimum UTF-8 byte length required before attempting gzip compression. */
  minBytes?: number
  /** Skip compression when raw UTF-8 byte length exceeds this limit. */
  maxUncompressedBytes?: number
  /** Optional predicate to limit compression to destinations with known gzip support. */
  shouldCompress?: (input: RequestInfo | URL) => boolean
  /** Optional compression hook for unit tests. */
  compress?: (input: Buffer) => Promise<Buffer>
}

export interface TryGzipJsonBodyOptions extends Omit<GzipRequestBodyOptions, 'shouldCompress'> {
  /** Optional abort signal checked before and after async compression. */
  signal?: AbortSignal | null
}

/**
 * Compresses a JSON string or pre-encoded UTF-8 buffer with gzip when it falls
 * within the byte bounds and shrinks on the wire, returning `null` otherwise.
 */
export async function tryGzipJsonBody(
  body: string | Buffer<ArrayBuffer>,
  options: TryGzipJsonBodyOptions = {}
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (options.signal?.aborted) return null

  const rawLength = typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength
  const minBytes = options.minBytes ?? DEFAULT_GZIP_MIN_BYTES
  if (rawLength < minBytes) return null
  if (options.maxUncompressedBytes !== undefined && rawLength > options.maxUncompressedBytes) {
    return null
  }

  const rawBytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
  const compress = options.compress ?? ((buf: Buffer) => gzipAsync(buf))
  let compressed: Buffer
  try {
    compressed = await compress(rawBytes)
  } catch (error) {
    logger.warn('Failed to gzip request body; sending uncompressed', { error })
    return null
  }

  if (options.signal?.aborted || compressed.byteLength >= rawLength) {
    return null
  }

  const bytes = new Uint8Array(compressed.byteLength)
  bytes.set(compressed)
  return bytes
}

function resolveMethod(input: RequestInfo | URL, init?: RequestInit): string {
  return (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
}

/**
 * Compresses eligible JSON string request bodies with gzip before delegating
 * to `baseFetch`, failing open to the original uncompressed body if compression
 * fails or does not shrink the payload.
 */
export function withGzipRequestBody(baseFetch: FetchFunction, options: GzipRequestBodyOptions = {}): FetchFunction {
  return async (input, init) => {
    if (!init || typeof init.body !== 'string' || init.signal?.aborted) {
      return baseFetch(input, init)
    }

    const method = resolveMethod(input, init)
    if (method === 'GET' || method === 'HEAD') {
      return baseFetch(input, init)
    }

    const headers = new Headers(init.headers)
    if (headers.has('content-encoding')) {
      return baseFetch(input, init)
    }

    const contentType = headers.get('content-type')
    if (contentType !== null && !JSON_CONTENT_TYPE_RE.test(contentType)) {
      return baseFetch(input, init)
    }

    if (options.shouldCompress && !options.shouldCompress(input)) {
      return baseFetch(input, init)
    }

    const body = await tryGzipJsonBody(init.body, {
      minBytes: options.minBytes,
      maxUncompressedBytes: options.maxUncompressedBytes,
      compress: options.compress,
      signal: init.signal
    })
    if (body === null) {
      return baseFetch(input, init)
    }

    headers.set('Content-Encoding', 'gzip')
    headers.delete('Content-Length')

    // Keep HTTP traces reading the uncompressed JSON string, while forwarding null/string updates (e.g. POST->GET redirects).
    const outerTraceSlot = (init as { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot })[
      HTTP_TRACE_FINAL_BODY_SLOT
    ]
    const innerTraceSlot: HttpTraceFinalBodySlot | undefined = outerTraceSlot ? {} : undefined
    if (outerTraceSlot) outerTraceSlot.body = init.body

    const nextInit: RequestInit & { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot } = {
      ...init,
      headers,
      body
    }
    if (innerTraceSlot) nextInit[HTTP_TRACE_FINAL_BODY_SLOT] = innerTraceSlot

    try {
      return await baseFetch(input, nextInit)
    } finally {
      if (outerTraceSlot && innerTraceSlot) {
        if (innerTraceSlot.body === null || typeof innerTraceSlot.body === 'string') {
          outerTraceSlot.body = innerTraceSlot.body
        }
      }
    }
  }
}

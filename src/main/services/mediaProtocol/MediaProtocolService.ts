import { randomUUID } from 'node:crypto'

import { protocol, session } from 'electron'
import parseRange from 'range-parser'

import { loggerService } from '@logger'
import type { ToolResultBlobSource } from '@main/ai/messages/toolResultImageResources'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { isAppRendererUrl } from '@main/core/security/validateSender'

import { CHERRY_MEDIA_SCHEME, MEDIA_KINDS, type MediaEntry, type MediaKind } from './types'

const logger = loggerService.withContext('MediaProtocolService')

const UNSAFE_INLINE_TOOL_MIME_TYPES = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/javascript',
  'application/javascript'
])

function buildBinaryResponse(
  request: Request,
  rawData: Buffer,
  rawMimeType: string,
  options: { readonly enableRange: boolean; readonly sanitizeScriptMime?: boolean }
): Response {
  const normalizedMime = rawMimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  const isUnsafe = options.sanitizeScriptMime && UNSAFE_INLINE_TOOL_MIME_TYPES.has(normalizedMime)
  const headers = new Headers({
    'Content-Type': isUnsafe ? 'application/octet-stream' : rawMimeType,
    'Content-Length': String(rawData.length),
    'Cache-Control': 'no-store'
  })
  if (isUnsafe) {
    headers.set('X-Content-Type-Options', 'nosniff')
  }
  let data = rawData
  let status = 200
  if (options.enableRange) {
    headers.set('Accept-Ranges', 'bytes')
    const range = request.headers.get('Range')
    if (range && request.method === 'GET') {
      const ranges = parseRange(data.length, range, { combine: true })
      if (ranges === -1) {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Range': `bytes */${data.length}`,
            'Cache-Control': 'no-store'
          }
        })
      }
      if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
        const { start, end } = ranges[0]
        headers.set('Content-Range', `bytes ${start}-${end}/${data.length}`)
        data = data.subarray(start, end + 1)
        headers.set('Content-Length', String(data.length))
        status = 206
      }
    }
  }
  return new Response(request.method === 'HEAD' ? null : new Uint8Array(data), { status, headers })
}

async function buildBlobSourceResponse(
  request: Request,
  source: ToolResultBlobSource,
  options: { readonly enableRange: boolean; readonly sanitizeScriptMime?: boolean }
): Promise<Response> {
  if (source.kind === 'buffer') {
    return buildBinaryResponse(request, source.data, source.mimeType, options)
  }
  const normalizedMime = source.mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  const isUnsafe = options.sanitizeScriptMime && UNSAFE_INLINE_TOOL_MIME_TYPES.has(normalizedMime)
  const headers = new Headers({
    'Content-Type': isUnsafe ? 'application/octet-stream' : source.mimeType,
    'Content-Length': String(source.size),
    'Cache-Control': 'no-store'
  })
  if (isUnsafe) {
    headers.set('X-Content-Type-Options', 'nosniff')
  }
  if (options.enableRange) {
    headers.set('Accept-Ranges', 'bytes')
  }
  if (request.method === 'HEAD') {
    return new Response(null, { status: 200, headers })
  }
  if (options.enableRange) {
    const range = request.headers.get('Range')
    if (range) {
      const ranges = parseRange(source.size, range, { combine: true })
      if (ranges === -1) {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Range': `bytes */${source.size}`,
            'Cache-Control': 'no-store'
          }
        })
      }
      if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
        const { start, end } = ranges[0]
        try {
          const chunk = await source.readChunk(start, end - start + 1)
          if (chunk.length === 0) {
            return new Response(null, {
              status: 416,
              headers: {
                'Content-Range': `bytes */${source.size}`,
                'Cache-Control': 'no-store'
              }
            })
          }
          headers.set('Content-Range', `bytes ${start}-${start + chunk.length - 1}/${source.size}`)
          headers.set('Content-Length', String(chunk.length))
          return new Response(new Uint8Array(chunk), { status: 206, headers })
        } catch {
          return new Response('Not found', { status: 404 })
        }
      }
    }
  }
  try {
    const data = await source.readAll()
    headers.set('Content-Length', String(data.length))
    return new Response(new Uint8Array(data), { status: 200, headers })
  } catch {
    return new Response('Not found', { status: 404 })
  }
}

/**
 * Serves in-memory binary media to renderer processes over `cherry-media://`.
 *
 * Callers pair every `store()` with a `remove()` — nothing reclaims entries
 * automatically, by design. A single full-screen capture is tens of MB, so one
 * missed `remove()` pins real memory; the guard against that is a test asserting
 * the store is empty once a session ends, not a timer guessing how long a
 * session should have lasted.
 *
 * NOT to be merged into `services/protocol/ProtocolService` — that one registers
 * the app as an OS handler for `cherrystudio://` deep links (external → app),
 * whereas this one answers in-process renderer requests for our own bytes. The
 * scheme registration also has to happen before `app.whenReady()`, which that
 * service's phase cannot express.
 */
@Injectable('MediaProtocolService')
@ServicePhase(Phase.WhenReady)
export class MediaProtocolService extends BaseService {
  private stores = new Map<MediaKind, Map<string, MediaEntry>>()

  protected async onInit(): Promise<void> {
    // `protocol.handle` requires an app-ready process, hence Phase.WhenReady.
    protocol.handle(CHERRY_MEDIA_SCHEME, (request) => this.handleRequest(request))
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: [`${CHERRY_MEDIA_SCHEME}://*/*`] },
      (details, callback) => {
        const url = new URL(details.url)
        const entry = this.stores.get(url.hostname as MediaKind)?.get(url.pathname.slice(1))
        const access = entry?.access
        const isToolResult = url.hostname === 'tool-result'
        callback({
          cancel: Boolean(
            (access || isToolResult) &&
            ((access && details.webContentsId !== access.webContentsId) ||
              (isToolResult && details.webContentsId === undefined) ||
              !details.frame ||
              details.frame !== details.frame.top ||
              !isAppRendererUrl(details.frame.url))
          )
        })
      }
    )
    this.registerDisposable(() => session.defaultSession.webRequest.onBeforeRequest(null))
    this.registerDisposable(() => protocol.unhandle(CHERRY_MEDIA_SCHEME))
    this.registerDisposable(() => this.stores.clear())
    logger.info('Media protocol handler registered', { scheme: CHERRY_MEDIA_SCHEME })
  }

  /**
   * Store a buffer and return its id. The caller owns the entry's lifetime and
   * must pair this with `remove()` — nothing reclaims it automatically.
   */
  store(kind: MediaKind, data: Buffer, mimeType: string, access?: MediaEntry['access']): string {
    const id = randomUUID()
    let kindStore = this.stores.get(kind)
    if (!kindStore) {
      kindStore = new Map()
      this.stores.set(kind, kindStore)
    }
    kindStore.set(id, { data, mimeType, access })
    return id
  }

  /** Remove an entry. Returns whether it existed. */
  remove(kind: MediaKind, id: string): boolean {
    return this.stores.get(kind)?.delete(id) ?? false
  }

  /** Build the URL a renderer loads to read a stored entry. */
  getUrl(kind: MediaKind, id: string): string {
    return `${CHERRY_MEDIA_SCHEME}://${kind}/${id}`
  }

  private async handleRequest(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    }
    const url = new URL(request.url)
    const kind = url.hostname
    if (kind === 'tool-result') {
      const { parseToolResultBlobUrl, parseToolResultImageUrl, readToolResultBlobSource, readToolResultImage } =
        await import('@main/ai/messages/toolResultImageResources')
      const imageIdentity = parseToolResultImageUrl(url)
      if (imageIdentity) {
        const image = await readToolResultImage(imageIdentity, imageIdentity.imageIndex)
        if (!image) return new Response('Not found', { status: 404 })
        return buildBinaryResponse(request, image.data, image.mimeType, {
          enableRange: false,
          sanitizeScriptMime: true
        })
      }
      const blobIdentity = parseToolResultBlobUrl(url)
      if (!blobIdentity) return new Response('Invalid tool result media', { status: 400 })
      const source = await readToolResultBlobSource(blobIdentity, blobIdentity.blobIndex)
      if (!source) return new Response('Not found', { status: 404 })
      const enableRange = source.mimeType.startsWith('audio/') || source.mimeType.startsWith('video/')
      return buildBlobSourceResponse(request, source, {
        enableRange,
        sanitizeScriptMime: true
      })
    }

    if (!MEDIA_KINDS.has(kind)) {
      return new Response('Unknown media kind', { status: 400 })
    }

    // pathname is "/{id}" — strip the leading slash
    const id = url.pathname.slice(1)
    if (!id) {
      return new Response('Missing media id', { status: 400 })
    }

    const entry = this.stores.get(kind as MediaKind)?.get(id)
    if (!entry) {
      return new Response('Not found', { status: 404 })
    }

    return buildBinaryResponse(request, entry.data, entry.mimeType, { enableRange: kind === 'audio' })
  }
}

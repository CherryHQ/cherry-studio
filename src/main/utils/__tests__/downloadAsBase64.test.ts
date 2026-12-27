import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchRemoteBytesWithUrl } from '../remoteFetch'

vi.mock('../remoteFetch', () => ({ fetchRemoteBytesWithUrl: vi.fn() }))

const mockNetFetch = vi.mocked(net.fetch)
const mockNetRequest = vi.mocked(net.request)

const { downloadImageAsBase64, downloadPublicImageAsBase64, MAX_FILE_SIZE_BYTES, readResponseBytes } =
  await import('../downloadAsBase64')

function mockProviderImageResponses(
  responses: Array<{ status: number; bytes?: Uint8Array; headers?: Record<string, string> }>
) {
  let index = 0
  mockNetRequest.mockImplementation(() => {
    const request = new EventEmitter()
    return Object.assign(request, {
      abort: () => {
        queueMicrotask(() => {
          request.emit('error', new Error('Request aborted'))
          request.emit('close')
        })
      },
      end: () => {
        const next = responses[Math.min(index++, responses.length - 1)]
        const stream = Readable.from(next.bytes ? [Buffer.from(next.bytes)] : [])
        const response = Object.assign(stream, {
          statusCode: next.status,
          headers: next.headers ?? (next.bytes ? { 'content-type': 'image/webp' } : {})
        })
        request.emit('response', response)
      }
    }) as unknown as Electron.ClientRequest
  })
}

function binaryResponse(bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}): Response {
  return new Response(bytes, { status: 200, headers })
}

function endlessChunkStream(chunk: Uint8Array) {
  const stats = { pulls: 0, cancelled: false }
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      stats.pulls++
      controller.enqueue(chunk)
    },
    cancel() {
      stats.cancelled = true
    }
  })
  return { stream, stats }
}

const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
const JPEG_XL_BYTES = new Uint8Array([0xff, 0x0a])
const PDF_BYTES = new Uint8Array(Buffer.from('%PDF-', 'ascii'))
const UNKNOWN_BYTES = new Uint8Array([0x01, 0x02, 0x03, 0x04])

describe('readResponseBytes', () => {
  it('returns every chunk of a body within the limit, including one exactly at the limit', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]))
        controller.enqueue(new Uint8Array([3, 4]))
        controller.close()
      }
    })

    const bytes = await readResponseBytes(new Response(stream), 4)

    expect(bytes && [...bytes]).toEqual([1, 2, 3, 4])
  })

  it('stops reading and cancels an undeclared-length body once it exceeds the limit', async () => {
    const { stream, stats } = endlessChunkStream(new Uint8Array(1024))

    await expect(readResponseBytes(new Response(stream), 4096)).resolves.toBeNull()

    expect(stats.cancelled).toBe(true)
    expect(stats.pulls).toBeLessThanOrEqual(6)
  })

  it('cancels without reading when the declared length exceeds the limit', async () => {
    const { stream, stats } = endlessChunkStream(new Uint8Array(1024))

    await expect(
      readResponseBytes(new Response(stream, { headers: { 'content-length': '5000' } }), 4096)
    ).resolves.toBeNull()

    expect(stats.cancelled).toBe(true)
  })
})

describe('downloadImageAsBase64', () => {
  beforeEach(() => {
    mockNetFetch.mockReset()
    mockNetRequest.mockReset()
  })

  it('uses file-type detection ahead of a generic response header', async () => {
    mockNetFetch.mockResolvedValue(binaryResponse(JPEG_XL_BYTES, { 'content-type': 'application/octet-stream' }))

    const result = await downloadImageAsBase64('https://example.com/generated')

    expect(result?.media_type).toBe('image/jxl')
    expect(result?.data).toBe(Buffer.from(JPEG_XL_BYTES).toString('base64'))
  })

  it('uses image bytes ahead of an incorrect image response header', async () => {
    mockNetFetch.mockResolvedValue(binaryResponse(WEBP_BYTES, { 'content-type': 'image/png' }))

    const result = await downloadImageAsBase64('https://example.com/generated.png')

    expect(result?.media_type).toBe('image/webp')
  })

  it('falls back from image/octet-stream without rejecting other image content types', async () => {
    mockNetFetch
      .mockResolvedValueOnce(binaryResponse(UNKNOWN_BYTES, { 'content-type': 'image/octet-stream' }))
      .mockResolvedValueOnce(binaryResponse(UNKNOWN_BYTES, { 'content-type': 'image/jxl' }))

    await expect(downloadImageAsBase64('https://example.com/result.png')).resolves.toMatchObject({
      media_type: 'image/png'
    })
    await expect(downloadImageAsBase64('https://example.com/generated')).resolves.toMatchObject({
      media_type: 'image/jxl'
    })
  })

  it('normalizes the legacy image/jpg content type', async () => {
    mockNetFetch.mockResolvedValue(binaryResponse(UNKNOWN_BYTES, { 'content-type': 'image/jpg; charset=binary' }))

    await expect(downloadImageAsBase64('https://example.com/generated')).resolves.toMatchObject({
      media_type: 'image/jpeg'
    })
  })

  it('falls back to trusted URL and Content-Disposition image extensions', async () => {
    mockNetFetch
      .mockResolvedValueOnce(binaryResponse(UNKNOWN_BYTES, { 'content-type': 'application/octet-stream' }))
      .mockResolvedValueOnce(
        binaryResponse(UNKNOWN_BYTES, {
          'content-disposition': 'attachment; filename="generated.svg"',
          'content-type': 'application/octet-stream'
        })
      )
      .mockResolvedValueOnce(
        binaryResponse(UNKNOWN_BYTES, {
          'content-disposition': "attachment; filename*=UTF-8''generated.heic",
          'content-type': 'application/octet-stream'
        })
      )

    await expect(downloadImageAsBase64('https://example.com/result.avif?token=1')).resolves.toMatchObject({
      media_type: 'image/avif'
    })
    await expect(downloadImageAsBase64('https://example.com/download')).resolves.toMatchObject({
      media_type: 'image/svg+xml'
    })
    await expect(downloadImageAsBase64('https://example.com/download')).resolves.toMatchObject({
      media_type: 'image/heic'
    })
  })

  it('returns null when no image evidence is available', async () => {
    mockNetFetch.mockResolvedValue(binaryResponse(UNKNOWN_BYTES, { 'content-type': 'application/octet-stream' }))

    await expect(downloadImageAsBase64('https://example.com/download')).resolves.toBeNull()
  })

  it('ignores inherited object property names as image extensions', async () => {
    mockNetFetch
      .mockResolvedValueOnce(binaryResponse(UNKNOWN_BYTES, { 'content-type': 'application/octet-stream' }))
      .mockResolvedValueOnce(
        binaryResponse(UNKNOWN_BYTES, {
          'content-disposition': 'attachment; filename="generated.constructor"',
          'content-type': 'application/octet-stream'
        })
      )

    await expect(downloadImageAsBase64('https://example.com/result.constructor')).resolves.toBeNull()
    await expect(downloadImageAsBase64('https://example.com/download')).resolves.toBeNull()
  })

  it('rejects non-image file types detected from bytes', async () => {
    mockNetFetch.mockResolvedValue(binaryResponse(PDF_BYTES, { 'content-type': 'image/png' }))

    await expect(downloadImageAsBase64('https://example.com/download')).resolves.toBeNull()
  })

  it('does not retry HTTP 404 by default when retryOnNotFoundDelaysMs is omitted', async () => {
    mockProviderImageResponses([{ status: 404 }, { status: 200, bytes: WEBP_BYTES }])
    const onHttpError = vi.fn()

    await expect(downloadImageAsBase64('https://mfile.z.ai/result.webp', { onHttpError })).resolves.toBeNull()

    expect(mockNetRequest).toHaveBeenCalledTimes(1)
    expect(onHttpError).toHaveBeenCalledTimes(1)
    expect(onHttpError).toHaveBeenCalledWith('mfile.z.ai', 404)
  })

  it('retries HTTP 404 responses with bounded delays and succeeds once the image is ready', async () => {
    vi.useFakeTimers()
    try {
      mockProviderImageResponses([{ status: 404 }, { status: 404 }, { status: 200, bytes: WEBP_BYTES }])
      const onHttpError = vi.fn()

      const pending = downloadImageAsBase64('https://mfile.z.ai/result.webp', {
        retryOnNotFoundDelaysMs: [1000, 2000, 3000],
        onHttpError
      })

      await vi.advanceTimersByTimeAsync(1000)
      expect(mockNetRequest).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(2000)

      await expect(pending).resolves.toEqual({
        data: Buffer.from(WEBP_BYTES).toString('base64'),
        media_type: 'image/webp'
      })
      expect(mockNetRequest).toHaveBeenCalledTimes(3)
      expect(onHttpError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not retry non-404 HTTP errors even when 404 retry delays are configured', async () => {
    mockProviderImageResponses([{ status: 403 }, { status: 200, bytes: WEBP_BYTES }])
    const onHttpError = vi.fn()

    await expect(
      downloadImageAsBase64('https://mfile.z.ai/result.webp', {
        retryOnNotFoundDelaysMs: [1000, 2000],
        onHttpError
      })
    ).resolves.toBeNull()

    expect(mockNetRequest).toHaveBeenCalledTimes(1)
    expect(onHttpError).toHaveBeenCalledTimes(1)
    expect(onHttpError).toHaveBeenCalledWith('mfile.z.ai', 403)
  })

  it('reports HTTP 404 via onHttpError once all 404 retries are exhausted', async () => {
    vi.useFakeTimers()
    try {
      mockProviderImageResponses([{ status: 404 }])
      const onHttpError = vi.fn()

      const pending = downloadImageAsBase64('https://mfile.z.ai/result.webp', {
        retryOnNotFoundDelaysMs: [500, 1000],
        onHttpError
      })

      await vi.advanceTimersByTimeAsync(1500)

      await expect(pending).resolves.toBeNull()
      expect(mockNetRequest).toHaveBeenCalledTimes(3)
      expect(onHttpError).toHaveBeenCalledTimes(1)
      expect(onHttpError).toHaveBeenCalledWith('mfile.z.ai', 404)
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts promptly while waiting between HTTP 404 retries without issuing another request', async () => {
    vi.useFakeTimers()
    try {
      mockProviderImageResponses([{ status: 404 }, { status: 200, bytes: WEBP_BYTES }])
      const controller = new AbortController()
      const onHttpError = vi.fn()

      const pending = downloadImageAsBase64('https://mfile.z.ai/result.webp', {
        signal: controller.signal,
        retryOnNotFoundDelaysMs: [5000, 5000],
        onHttpError
      })

      await vi.advanceTimersByTimeAsync(0)
      expect(mockNetRequest).toHaveBeenCalledTimes(1)

      controller.abort()
      await expect(pending).resolves.toBeNull()
      expect(mockNetRequest).toHaveBeenCalledTimes(1)
      expect(onHttpError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('downloadPublicImageAsBase64', () => {
  it('uses bounded public fetching and returns validated image bytes', async () => {
    const url = 'https://example.com/generated'
    const signal = new AbortController().signal
    vi.mocked(fetchRemoteBytesWithUrl).mockResolvedValueOnce({
      body: Buffer.from(WEBP_BYTES),
      headers: { 'content-type': 'application/octet-stream' },
      url: 'https://example.com/generated.webp'
    })

    await expect(downloadPublicImageAsBase64(url, signal)).resolves.toEqual({
      data: Buffer.from(WEBP_BYTES).toString('base64'),
      media_type: 'image/webp'
    })
    expect(fetchRemoteBytesWithUrl).toHaveBeenCalledWith(url, {
      allowPrivateNetwork: false,
      maxRedirects: 3,
      maxBytes: MAX_FILE_SIZE_BYTES,
      signal
    })
  })

  it('returns no image when the public download fails', async () => {
    vi.mocked(fetchRemoteBytesWithUrl).mockRejectedValueOnce(new Error('HTTP error: 403'))

    await expect(downloadPublicImageAsBase64('https://example.com/generated')).resolves.toBeNull()
  })
})

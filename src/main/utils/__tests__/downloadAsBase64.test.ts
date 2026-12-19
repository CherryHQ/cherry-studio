import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { downloadImageWithRetry } from '../downloadImageWithRetry'
import { fetchRemoteBytesWithUrl } from '../remoteFetch'

vi.mock('../remoteFetch', () => ({ fetchRemoteBytesWithUrl: vi.fn(), DEFAULT_REMOTE_FETCH_TIMEOUT_MS: 30000 }))

const mockNetFetch = vi.mocked(net.fetch)

const { downloadImageAsBase64, downloadPublicImageAsBase64, MAX_FILE_SIZE_BYTES, readResponseBytes } =
  await import('../downloadAsBase64')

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

  it('rejects non-image file types detected from bytes', async () => {
    mockNetFetch.mockResolvedValue(binaryResponse(PDF_BYTES, { 'content-type': 'image/png' }))

    await expect(downloadImageAsBase64('https://example.com/download')).resolves.toBeNull()
  })
})

describe('painting download backoff', () => {
  const url = 'https://example.com/generated'
  it.each(['headers', 'body', 'cancel'])('bounds stalled transfers (%s)', async (stage) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const streams: Readable[] = []
    const abort = vi.fn()
    const requests = vi
      .mocked(net.request)
      .mockReset()
      .mockImplementation(() => {
        const request = new EventEmitter()
        return Object.assign(request, {
          abort,
          end: () => {
            if (stage === 'headers') return
            const stream = Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: {} })
            streams.push(stream)
            request.emit('response', stream)
          }
        }) as unknown as Electron.ClientRequest
      })
    try {
      const pending = downloadImageWithRetry(
        url,
        { signal: controller.signal },
        {
          maxRetries: 1,
          baseDelayMs: 5,
          maxDelayMs: 5,
          attemptTimeoutMs: 20
        }
      )
      await vi.advanceTimersByTimeAsync(19)
      expect(abort).not.toHaveBeenCalled()
      if (stage === 'cancel') {
        controller.abort()
        await expect(pending).resolves.toEqual({ image: null })
        expect(requests).toHaveBeenCalledTimes(1)
      } else {
        await vi.advanceTimersByTimeAsync(26)
        expect(requests).toHaveBeenCalledTimes(2)
        await expect(pending).resolves.toEqual({
          image: null,
          failure: { url, host: 'example.com', reason: 'network' }
        })
      }
      expect(abort).toHaveBeenCalled()
      for (const stream of streams) expect(stream.destroyed).toBe(true)
    } finally {
      controller.abort()
      requests.mockReset()
      vi.useRealTimers()
    }
  })

  it('honors the retry budget and caps exponential delays', async () => {
    vi.useFakeTimers()
    try {
      const fetch = vi
        .mocked(fetchRemoteBytesWithUrl)
        .mockReset()
        .mockRejectedValue(new Error('net::ERR_CONNECTION_TIMED_OUT'))
      const pending = downloadImageWithRetry(
        url,
        { publicOnly: true },
        { maxRetries: 3, baseDelayMs: 10, maxDelayMs: 25, backoffMultiplier: 3 }
      )
      await vi.advanceTimersByTimeAsync(9)
      expect(fetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(25)
      expect(fetch).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(25)
      expect(fetch).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toMatchObject({ image: null, failure: { url, reason: 'network' } })
      expect(fetch).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels a pending retry without reporting a failed download', async () => {
    const fetch = vi.mocked(fetchRemoteBytesWithUrl).mockReset().mockRejectedValue(new Error('HTTP error: 429'))
    const controller = new AbortController()
    const pending = downloadImageWithRetry(
      url,
      { publicOnly: true, signal: controller.signal },
      { maxRetries: 2, baseDelayMs: 10000, maxDelayMs: 10000 }
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    await expect(pending).resolves.toEqual({ image: null })
    expect(fetch).toHaveBeenCalledTimes(1)
  }, 1000)

  it.each(['Unsafe remote url: private', 'HTTP error: 403', 'Remote response too large: 123'])(
    'stops on %s',
    async (message) => {
      const fetch = vi.mocked(fetchRemoteBytesWithUrl).mockReset().mockRejectedValue(new Error(message))
      const result = await downloadImageWithRetry(url, { publicOnly: true })
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(result.failure?.url).toBe(message.startsWith('Unsafe') ? undefined : url)
    }
  )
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

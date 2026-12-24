import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchRemoteBytesWithUrl } from '../remoteFetch'

vi.mock('../remoteFetch', () => ({ fetchRemoteBytesWithUrl: vi.fn() }))

const mockNetFetch = vi.mocked(net.fetch)
const mockNetRequest = vi.mocked(net.request)

const {
  downloadFileAsBase64,
  downloadImageAsBase64,
  downloadPublicImageAsBase64,
  MAX_FILE_SIZE_BYTES,
  readResponseBytes
} = await import('../downloadAsBase64')

const queuedResponses: Response[] = []
const requestedUrls: string[] = []
const REDIRECT_STATUSES = [301, 302, 303, 307, 308]

function binaryResponse(bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}): Response {
  return new Response(bytes, { status: 200, headers })
}

function queueResponses(...responses: Response[]): void {
  queuedResponses.push(...responses)
}

function requestUrl(input: string | URL | { url: string }): string {
  if (typeof input === 'string') return input
  return input instanceof URL ? input.href : input.url
}

function installNetworkMock(): void {
  mockNetFetch.mockImplementation(async (input) => {
    let url = requestUrl(input)
    for (;;) {
      requestedUrls.push(url)
      const response = queuedResponses.shift()
      if (!response) throw new Error(`Unexpected fetch: ${url}`)
      const location = response.headers.get('location')
      if (REDIRECT_STATUSES.includes(response.status) && location) {
        url = new URL(location, url).href
        continue
      }
      return response
    }
  })

  mockNetRequest.mockImplementation((options) => {
    const url = typeof options === 'string' ? options : (options.url ?? '')
    const request = Object.assign(new EventEmitter(), {
      abort: vi.fn(),
      end: vi.fn(() => {
        queueMicrotask(async () => {
          requestedUrls.push(url)
          const response = queuedResponses.shift()
          if (!response) {
            request.emit('error', new Error(`Unexpected request: ${url}`))
            return
          }
          const location = response.headers.get('location')
          if (REDIRECT_STATUSES.includes(response.status) && location) {
            request.emit('redirect', response.status, 'GET', location)
            return
          }
          const body = Buffer.from(await response.arrayBuffer())
          const stream = Object.assign(Readable.from(body.length > 0 ? [body] : []), {
            statusCode: response.status,
            headers: Object.fromEntries(response.headers.entries())
          })
          request.emit('response', stream)
        })
      })
    })
    return request as unknown as Electron.ClientRequest
  })
}

beforeEach(() => {
  queuedResponses.length = 0
  requestedUrls.length = 0
  mockNetFetch.mockReset()
  mockNetRequest.mockReset()
  installNetworkMock()
})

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
  it('uses file-type detection ahead of a generic response header', async () => {
    queueResponses(binaryResponse(JPEG_XL_BYTES, { 'content-type': 'application/octet-stream' }))

    const result = await downloadImageAsBase64('https://example.com/generated')

    expect(result?.media_type).toBe('image/jxl')
    expect(result?.data).toBe(Buffer.from(JPEG_XL_BYTES).toString('base64'))
  })

  it('uses image bytes ahead of an incorrect image response header', async () => {
    queueResponses(binaryResponse(WEBP_BYTES, { 'content-type': 'image/png' }))

    const result = await downloadImageAsBase64('https://example.com/generated.png')

    expect(result?.media_type).toBe('image/webp')
  })

  it('falls back from image/octet-stream without rejecting other image content types', async () => {
    queueResponses(
      binaryResponse(UNKNOWN_BYTES, { 'content-type': 'image/octet-stream' }),
      binaryResponse(UNKNOWN_BYTES, { 'content-type': 'image/jxl' })
    )

    await expect(downloadImageAsBase64('https://example.com/result.png')).resolves.toMatchObject({
      media_type: 'image/png'
    })
    await expect(downloadImageAsBase64('https://example.com/generated')).resolves.toMatchObject({
      media_type: 'image/jxl'
    })
  })

  it('normalizes the legacy image/jpg content type', async () => {
    queueResponses(binaryResponse(UNKNOWN_BYTES, { 'content-type': 'image/jpg; charset=binary' }))

    await expect(downloadImageAsBase64('https://example.com/generated')).resolves.toMatchObject({
      media_type: 'image/jpeg'
    })
  })

  it('falls back to trusted URL and Content-Disposition image extensions', async () => {
    queueResponses(
      binaryResponse(UNKNOWN_BYTES, { 'content-type': 'application/octet-stream' }),
      binaryResponse(UNKNOWN_BYTES, {
        'content-disposition': 'attachment; filename="generated.svg"',
        'content-type': 'application/octet-stream'
      }),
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

  it('handles raw UTF-8 response headers without escaping the event callback', async () => {
    let respond!: () => void
    mockNetRequest.mockImplementation(() => {
      const request = Object.assign(new EventEmitter(), { abort: vi.fn(), end: vi.fn() })
      respond = () =>
        request.emit(
          'response',
          Object.assign(Readable.from([Buffer.from(WEBP_BYTES)]), {
            statusCode: 200,
            headers: { 'content-type': 'image/webp', 'content-disposition': 'attachment; filename="报告.webp"' }
          })
        )
      return request as unknown as Electron.ClientRequest
    })
    const result = downloadImageAsBase64('https://example.com/generated')
    expect(respond).not.toThrow()
    await expect(result).resolves.toMatchObject({ media_type: 'image/webp' })
  })

  it('settles a response with invalid headers instead of throwing from an event callback', async () => {
    let respond!: () => void
    const abort = vi.fn()
    mockNetRequest.mockImplementation(() => {
      const request = Object.assign(new EventEmitter(), { abort, end: vi.fn() })
      respond = () =>
        request.emit(
          'response',
          Object.assign(Readable.from([Buffer.from(WEBP_BYTES)]), {
            statusCode: 200,
            headers: { 'content-type': 'image/webp\ninvalid' }
          })
        )
      return request as unknown as Electron.ClientRequest
    })
    const result = downloadImageAsBase64('https://example.com/generated')
    expect(respond).not.toThrow()
    await expect(result).resolves.toBeNull()
    expect(abort).toHaveBeenCalled()
  })

  it.each([UNKNOWN_BYTES, PDF_BYTES])(
    'retains the original extension fallback without accepting non-image bytes',
    async (bytes) => {
      queueResponses(
        new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/opaque' } }),
        binaryResponse(bytes, { 'content-type': 'application/octet-stream' })
      )
      const result = await downloadImageAsBase64('https://example.com/generated.svg')
      if (bytes === PDF_BYTES) expect(result).toBeNull()
      else expect(result).toMatchObject({ media_type: 'image/svg+xml' })
    }
  )

  it('keeps provider downloads from trusting only the original URL extension after a redirect', async () => {
    queueResponses(
      new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/opaque' } }),
      binaryResponse(UNKNOWN_BYTES, { 'content-type': 'application/octet-stream' })
    )

    await expect(
      downloadImageAsBase64('https://example.com/generated.svg', {
        baseURL: 'https://example.com',
        apiKey: 'test-key'
      })
    ).resolves.toBeNull()
  })

  it('returns null when no image evidence is available', async () => {
    queueResponses(binaryResponse(UNKNOWN_BYTES, { 'content-type': 'application/octet-stream' }))

    await expect(downloadImageAsBase64('https://example.com/download')).resolves.toBeNull()
  })

  it('rejects non-image file types detected from bytes', async () => {
    queueResponses(binaryResponse(PDF_BYTES, { 'content-type': 'image/png' }))

    await expect(downloadImageAsBase64('https://example.com/download')).resolves.toBeNull()
  })

  it('does not follow redirects to local or private hosts', async () => {
    queueResponses(
      new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret.png' } }),
      binaryResponse(WEBP_BYTES, { 'content-type': 'image/png' })
    )

    await expect(downloadImageAsBase64('https://example.com/redirect')).resolves.toBeNull()
    expect(requestedUrls).toEqual(['https://example.com/redirect'])
  })

  it('drops provider credentials after a cross-origin redirect, even if it redirects back', async () => {
    queueResponses(
      new Response(null, { status: 302, headers: { location: '/same-origin' } }),
      new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/image' } }),
      new Response(null, { status: 302, headers: { location: 'https://example.com/final' } }),
      binaryResponse(WEBP_BYTES)
    )
    await expect(
      downloadImageAsBase64('https://example.com/image', {
        baseURL: 'https://example.com',
        apiKey: 'test-key'
      })
    ).resolves.toMatchObject({ media_type: 'image/webp' })
    const headers = mockNetRequest.mock.calls.map(([options]) =>
      typeof options === 'string' ? undefined : options.headers
    )
    expect(headers).toEqual([
      { Authorization: 'Bearer test-key' },
      { Authorization: 'Bearer test-key' },
      undefined,
      undefined
    ])
  })

  it('follows redirects after validating each public target', async () => {
    queueResponses(
      new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/generated.webp' } }),
      binaryResponse(WEBP_BYTES, { 'content-type': 'image/webp' })
    )

    await expect(downloadImageAsBase64('https://example.com/redirect')).resolves.toEqual({
      data: Buffer.from(WEBP_BYTES).toString('base64'),
      media_type: 'image/webp'
    })
    expect(requestedUrls).toEqual(['https://example.com/redirect', 'https://cdn.example.com/generated.webp'])
  })
})

describe('downloadFileAsBase64', () => {
  it('downloads a public file', async () => {
    queueResponses(binaryResponse(PDF_BYTES, { 'content-type': 'application/pdf' }))

    await expect(downloadFileAsBase64('https://example.com/report.pdf', 'report.pdf')).resolves.toEqual({
      filename: 'report.pdf',
      data: Buffer.from(PDF_BYTES).toString('base64'),
      media_type: 'application/pdf',
      size: PDF_BYTES.length
    })
  })

  it('downloads a file whose response carries a raw UTF-8 Content-Disposition filename', async () => {
    let respond!: () => void
    mockNetRequest.mockImplementation(() => {
      const request = Object.assign(new EventEmitter(), { abort: vi.fn(), end: vi.fn() })
      respond = () =>
        request.emit(
          'response',
          Object.assign(Readable.from([Buffer.from(PDF_BYTES)]), {
            statusCode: 200,
            headers: {
              'content-type': 'application/pdf',
              'content-disposition': 'attachment; filename="报告.pdf"'
            }
          })
        )
      return request as unknown as Electron.ClientRequest
    })
    const result = downloadFileAsBase64('https://example.com/report.pdf', 'report.pdf')
    expect(respond).not.toThrow()
    await expect(result).resolves.toEqual({
      filename: 'report.pdf',
      data: Buffer.from(PDF_BYTES).toString('base64'),
      media_type: 'application/pdf',
      size: PDF_BYTES.length
    })
  })

  it('settles a redirect with an invalid location header instead of throwing from an event callback', async () => {
    let redirect!: () => void
    const abort = vi.fn()
    mockNetRequest.mockImplementation(() => {
      const request = Object.assign(new EventEmitter(), { abort, end: vi.fn() })
      redirect = () => request.emit('redirect', 302, 'GET', 'https://example.com/报告')
      return request as unknown as Electron.ClientRequest
    })
    const result = downloadFileAsBase64('https://example.com/report.pdf', 'report.pdf')
    expect(redirect).not.toThrow()
    await expect(result).resolves.toBeNull()
    expect(abort).toHaveBeenCalled()
  })

  it('does not follow redirects to local or private hosts', async () => {
    queueResponses(
      new Response(null, { status: 307, headers: { location: 'http://localhost/secret.txt' } }),
      binaryResponse(PDF_BYTES, { 'content-type': 'application/pdf' })
    )

    await expect(downloadFileAsBase64('https://example.com/report.pdf', 'report.pdf')).resolves.toBeNull()
    expect(requestedUrls).toEqual(['https://example.com/report.pdf'])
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

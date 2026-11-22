import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchRemoteBytesWithUrl } from '../remoteFetch'

vi.mock('../remoteFetch', () => ({ fetchRemoteBytesWithUrl: vi.fn() }))

const mockNetFetch = vi.mocked(net.fetch)

const { downloadImageAsBase64, downloadPublicImageAsBase64, MAX_FILE_SIZE_BYTES } = await import('../downloadAsBase64')

function binaryResponse(bytes: Uint8Array, headers: Record<string, string> = {}): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  } as unknown as Response
}

const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
const JPEG_XL_BYTES = new Uint8Array([0xff, 0x0a])
const PDF_BYTES = new Uint8Array(Buffer.from('%PDF-', 'ascii'))
const UNKNOWN_BYTES = new Uint8Array([0x01, 0x02, 0x03, 0x04])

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

  it.each(['__proto__', 'constructor'])(
    'rejects unregistered image extension %s from URLs and filenames',
    async (extension) => {
      mockNetFetch
        .mockResolvedValueOnce(new Response(UNKNOWN_BYTES, { headers: { 'content-type': 'application/octet-stream' } }))
        .mockResolvedValueOnce(
          new Response(UNKNOWN_BYTES, {
            headers: {
              'content-type': 'application/octet-stream',
              'content-disposition': `attachment; filename="generated.${extension}"`
            }
          })
        )

      await expect(downloadImageAsBase64(`https://example.com/result.${extension}`)).resolves.toBeNull()
      await expect(downloadImageAsBase64('https://example.com/download')).resolves.toBeNull()
    }
  )

  it('rejects non-image file types detected from bytes', async () => {
    mockNetFetch.mockResolvedValue(binaryResponse(PDF_BYTES, { 'content-type': 'image/png' }))

    await expect(downloadImageAsBase64('https://example.com/download')).resolves.toBeNull()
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

import { randomBytes } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  applyHttpTrace,
  beginProviderExchangeAttempt,
  finishProviderExchangeAttempt,
  readFailedHttpTrace
} from '../../observability'
import { clearHttpTracePayloads } from '../../observability/httpTracePayloads'
import { customFetch, HTTP_TRACE_FINAL_BODY_SLOT, type HttpTraceFinalBodySlot } from '../customFetch'
import { DEFAULT_GZIP_MIN_BYTES, tryGzipJsonBody, withGzipRequestBody } from '../gzipRequestBody'

const URL_TARGET = 'https://open.cherryin.net/v1/chat/completions'

describe('withGzipRequestBody', () => {
  beforeEach(() => {
    vi.mocked(net.fetch).mockReset()
  })

  afterEach(clearHttpTracePayloads)

  it('compresses eligible UTF-8 JSON bodies at or above the threshold', async () => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch)
    const payload = JSON.stringify({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: '你好世界 '.repeat(200) }]
    })
    const expectedBytes = Buffer.from(payload, 'utf8')
    expect(expectedBytes.byteLength).toBeGreaterThanOrEqual(DEFAULT_GZIP_MIN_BYTES)

    await wrapped(URL_TARGET, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(expectedBytes.byteLength),
        Authorization: 'Bearer test-key'
      },
      body: payload
    })

    expect(innerFetch).toHaveBeenCalledOnce()
    const [target, init] = innerFetch.mock.calls[0]
    expect(target).toBe(URL_TARGET)
    const headers = new Headers(init?.headers)
    expect(headers.get('content-encoding')).toBe('gzip')
    expect(headers.get('content-length')).toBeNull()
    expect(headers.get('authorization')).toBe('Bearer test-key')
    expect(headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(init?.body).toBeInstanceOf(Uint8Array)
    const bodyBytes = init?.body as Uint8Array
    expect(bodyBytes.byteLength).toBeLessThan(expectedBytes.byteLength)
    expect(Buffer.from(gunzipSync(bodyBytes)).equals(expectedBytes)).toBe(true)
  })

  it('checks UTF-8 byte length rather than JS string length for multi-byte content', async () => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch, { minBytes: DEFAULT_GZIP_MIN_BYTES })
    // 500 CJK characters: length is 500 (< 1024), but UTF-8 byteLength is 1500 (>= 1024).
    const payload = JSON.stringify({ text: '中'.repeat(500) })
    expect(payload.length).toBeLessThan(DEFAULT_GZIP_MIN_BYTES)
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThanOrEqual(DEFAULT_GZIP_MIN_BYTES)

    await wrapped(URL_TARGET, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    })

    const [, init] = innerFetch.mock.calls[0]
    expect(new Headers(init?.headers).get('content-encoding')).toBe('gzip')
    expect(Buffer.from(gunzipSync(init?.body as Uint8Array)).toString('utf8')).toBe(payload)
  })

  it('passes through when body byte length is below the threshold', async () => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch)
    const payload = JSON.stringify({ model: 'gpt-4o', prompt: 'hi' })

    await wrapped(URL_TARGET, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    })

    const [, init] = innerFetch.mock.calls[0]
    expect(new Headers(init?.headers).get('content-encoding')).toBeNull()
    expect(init?.body).toBe(payload)
  })

  it('passes through when compressed output is not smaller than raw bytes', async () => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch, { minBytes: 1 })
    const payload = JSON.stringify({ nonce: randomBytes(96).toString('base64') })

    await wrapped(URL_TARGET, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    })

    const [, init] = innerFetch.mock.calls[0]
    expect(new Headers(init?.headers).get('content-encoding')).toBeNull()
    expect(init?.body).toBe(payload)
  })

  it.each(['GET', 'HEAD'] as const)('skips compression for %s requests', async (method) => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch)
    const payload = JSON.stringify({ pad: 'a'.repeat(2048) })

    await wrapped(URL_TARGET, { method, body: payload })

    const [, init] = innerFetch.mock.calls[0]
    expect(new Headers(init?.headers).get('content-encoding')).toBeNull()
    expect(init?.body).toBe(payload)
  })

  it('skips compression when Content-Encoding is already set', async () => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch)
    const payload = JSON.stringify({ pad: 'a'.repeat(2048) })

    await wrapped(URL_TARGET, {
      method: 'POST',
      headers: { 'content-encoding': 'br', 'Content-Type': 'application/json' },
      body: payload
    })

    const [, init] = innerFetch.mock.calls[0]
    expect(new Headers(init?.headers).get('content-encoding')).toBe('br')
    expect(init?.body).toBe(payload)
  })

  it.each(['text/plain', 'multipart/form-data; boundary=---abc'])(
    'skips compression for non-JSON Content-Type %s',
    async (contentType) => {
      const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
      const wrapped = withGzipRequestBody(innerFetch)
      const payload = 'a'.repeat(2048)

      await wrapped(URL_TARGET, {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body: payload
      })

      const [, init] = innerFetch.mock.calls[0]
      expect(new Headers(init?.headers).get('content-encoding')).toBeNull()
      expect(init?.body).toBe(payload)
    }
  )

  it.each([undefined, 'application/problem+json'])('compresses when Content-Type is %s', async (contentType) => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch)
    const payload = JSON.stringify({ pad: 'a'.repeat(2048) })
    const headers = contentType ? { 'Content-Type': contentType } : undefined

    await wrapped(URL_TARGET, { method: 'POST', headers, body: payload })

    const [, init] = innerFetch.mock.calls[0]
    expect(new Headers(init?.headers).get('content-encoding')).toBe('gzip')
    expect(Buffer.from(gunzipSync(init?.body as Uint8Array)).toString('utf8')).toBe(payload)
  })

  it('skips compression for non-string bodies', async () => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch)
    const formData = new FormData()
    formData.set('file', new Blob(['a'.repeat(2048)]), 'audio.mp3')
    const bytes = new Uint8Array(2048)

    await wrapped(URL_TARGET, { method: 'POST', body: formData })
    await wrapped(URL_TARGET, { method: 'POST', body: bytes })
    await wrapped(URL_TARGET, { method: 'POST' })

    expect(innerFetch.mock.calls[0][1]?.body).toBe(formData)
    expect(innerFetch.mock.calls[1][1]?.body).toBe(bytes)
    expect(innerFetch.mock.calls[2][1]?.body).toBeUndefined()
  })

  it('fails open and sends the uncompressed body when compression throws', async () => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch, {
      compress: async () => {
        throw new Error('zlib failure')
      }
    })
    const payload = JSON.stringify({ pad: 'a'.repeat(2048) })

    await wrapped(URL_TARGET, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    })

    const [, init] = innerFetch.mock.calls[0]
    expect(new Headers(init?.headers).get('content-encoding')).toBeNull()
    expect(init?.body).toBe(payload)
  })

  it('keeps HTTP traces readable when composed with applyHttpTrace and customFetch', async () => {
    const payload = JSON.stringify({ model: 'gpt-4o', content: 'trace-me '.repeat(250) })
    vi.mocked(net.fetch).mockResolvedValue(new Response('{"error":"boom"}', { status: 500 }))

    const topicId = 'gzip-trace-topic'
    const attempt = beginProviderExchangeAttempt(topicId, 'msg-1', 1)
    const settings = { fetch: withGzipRequestBody(customFetch) }
    applyHttpTrace(settings, { topicId, attempt })

    await settings.fetch(URL_TARGET, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    })
    finishProviderExchangeAttempt(attempt, true)

    const [, wireInit] = vi.mocked(net.fetch).mock.calls[0]
    expect(new Headers(wireInit?.headers).get('content-encoding')).toBe('gzip')
    expect(Buffer.from(gunzipSync(wireInit?.body as Uint8Array)).toString('utf8')).toBe(payload)

    const trace = readFailedHttpTrace(topicId, 'msg-1', attempt.reference)
    expect(trace?.spans[0]?.request).toEqual({ status: 'complete', body: payload })
  })

  it('propagates null finalBodySlot and strips Content-Encoding on a 303 redirect to GET', async () => {
    const payload = JSON.stringify({ model: 'gpt-4o', content: 'redirect-me '.repeat(250) })
    vi.mocked(net.fetch)
      .mockResolvedValueOnce(
        new Response(null, { status: 303, headers: { location: 'https://open.cherryin.net/next' } })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))

    const outerSlot: HttpTraceFinalBodySlot = {}
    const init: RequestInit & { [HTTP_TRACE_FINAL_BODY_SLOT]?: HttpTraceFinalBodySlot } = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      [HTTP_TRACE_FINAL_BODY_SLOT]: outerSlot
    }

    const response = await withGzipRequestBody(customFetch)(URL_TARGET, init)
    expect(response.status).toBe(200)
    expect(outerSlot.body).toBeNull()

    const [redirectTarget, redirectInit] = vi.mocked(net.fetch).mock.calls[1]
    expect(redirectTarget).toBe('https://open.cherryin.net/next')
    expect(redirectInit?.method).toBe('GET')
    expect(redirectInit?.body).toBeUndefined()
    expect(new Headers(redirectInit?.headers).get('content-encoding')).toBeNull()
  })

  it('respects maxUncompressedBytes in tryGzipJsonBody', async () => {
    const withinLimit = JSON.stringify({ pad: 'a'.repeat(1500) })
    const overLimit = JSON.stringify({ pad: 'a'.repeat(2500) })
    const limit = 2048

    const compressed = await tryGzipJsonBody(withinLimit, { maxUncompressedBytes: limit })
    expect(compressed).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(gunzipSync(compressed!)).toString('utf8')).toBe(withinLimit)

    await expect(tryGzipJsonBody(overLimit, { maxUncompressedBytes: limit })).resolves.toBeNull()
  })

  it('accepts a pre-encoded Buffer and skips encoding strings outside bounds', async () => {
    const payload = JSON.stringify({ pad: 'a'.repeat(1500) })
    const rawBuffer = Buffer.from(payload, 'utf8')
    const compressed = await tryGzipJsonBody(rawBuffer)
    expect(compressed).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(gunzipSync(compressed!)).toString('utf8')).toBe(payload)

    const fromSpy = vi.spyOn(Buffer, 'from')
    try {
      await expect(tryGzipJsonBody(JSON.stringify({ small: true }))).resolves.toBeNull()
      await expect(tryGzipJsonBody(payload, { maxUncompressedBytes: 512 })).resolves.toBeNull()
      expect(fromSpy).not.toHaveBeenCalled()
    } finally {
      fromSpy.mockRestore()
    }
  })

  it('skips compression when shouldCompress returns false', async () => {
    const innerFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'))
    const wrapped = withGzipRequestBody(innerFetch, {
      shouldCompress: () => false
    })
    const payload = JSON.stringify({ pad: 'a'.repeat(2048) })

    await wrapped(URL_TARGET, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload
    })

    const [, init] = innerFetch.mock.calls[0]
    expect(new Headers(init?.headers).get('content-encoding')).toBeNull()
    expect(init?.body).toBe(payload)
  })
})

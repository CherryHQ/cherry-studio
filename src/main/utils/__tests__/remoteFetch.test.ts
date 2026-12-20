import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import type { RequestOptions } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const httpRequestMock = vi.hoisted(() => vi.fn())
const httpsRequestMock = vi.hoisted(() => vi.fn())
const lookupMock = vi.hoisted(() => vi.fn())

vi.mock('node:http', () => ({
  request: httpRequestMock
}))

vi.mock('node:https', () => ({
  request: httpsRequestMock
}))

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock
}))

import { fetchRemoteBytes, fetchRemoteBytesWithUrl, fetchRemoteFile, fetchRemoteText } from '../remoteFetch'

async function downloadPath() {
  const directory = await mkdtemp(join(tmpdir(), 'remote-fetch-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  return join(directory, 'package.zip')
}

type MockResponseOptions = {
  readonly body?: Buffer | string
  readonly headers?: IncomingMessage['headers']
  readonly statusCode?: number
}

function mockHttpsResponse({ body = 'ok', headers = {}, statusCode = 200 }: MockResponseOptions = {}) {
  const response = Object.assign(new EventEmitter(), {
    statusCode,
    headers,
    resume: vi.fn(),
    destroy: vi.fn()
  }) as IncomingMessage & {
    resume: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    destroy: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  }
  const request = Object.assign(new EventEmitter(), {
    end: vi.fn(),
    destroy: vi.fn()
  })

  httpsRequestMock.mockImplementation((_options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    queueMicrotask(() => {
      callback(response)
      response.emit('data', typeof body === 'string' ? Buffer.from(body) : body)
      response.emit('end')
    })

    return request
  })

  return { request, response }
}

describe('fetchRemoteText', () => {
  beforeEach(() => {
    httpRequestMock.mockReset()
    httpsRequestMock.mockReset()
    lookupMock.mockReset()
    lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('app.fetch.allow_private_network', false)
  })

  it('preserves arbitrary binary bytes and response metadata', async () => {
    const body = Buffer.from([0, 255, 128, 195, 40])
    mockHttpsResponse({ body, headers: { 'content-disposition': 'attachment; filename="test.bin"' } })
    const result = await fetchRemoteBytes('https://example.com/file', { maxBytes: 5 })
    expect(result).toEqual({ body, headers: { 'content-disposition': 'attachment; filename="test.bin"' } })
  })

  it.each([
    ['text/html; Charset="GBK"', Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), '中文'],
    ['text/html', Buffer.from('<meta charset="windows-1252">caf\xe9', 'latin1'), '<meta charset="windows-1252">café'],
    ['text/html; charset=utf-8', Buffer.from('<meta charset="gbk">中文'), '<meta charset="gbk">中文'],
    ['text/plain; charset=iso-8859-1', Buffer.from('caf\xe9', 'latin1'), 'café'],
    ['text/plain; charset=gbk', Buffer.from('\ufeff中文'), '中文'],
    ['text/plain; charset=unknown', Buffer.from('中文'), '中文'],
    ['text/plain', Buffer.from('<meta charset="gbk">中文'), '<meta charset="gbk">中文'],
    ['application/json; charset=gbk', Buffer.from('{"title":"中文"}'), '{"title":"中文"}']
  ] as const)('decodes remote text for %s', async (contentType, body, expected) => {
    mockHttpsResponse({ body, headers: { 'content-type': contentType } })
    expect(await fetchRemoteText('https://example.com/article')).toBe(expected)
  })

  const hebrew = Buffer.from([0xf9, 0xec, 0xe5, 0xed])
  const hebrewMeta = '<meta charset="iso-8859-8">'

  it.each([
    ['with a compatible meta', Buffer.concat([Buffer.from(hebrewMeta), hebrew]), hebrewMeta + 'שלום'],
    ['without a meta', hebrew, 'שלום']
  ] as const)('decodes HTML using the HTTP iso-8859-8-i charset %s', async (_, body, expected) => {
    mockHttpsResponse({ body, headers: { 'content-type': 'text/html; charset=iso-8859-8-i' } })
    expect(await fetchRemoteText('https://example.com/article')).toBe(expected)
  })

  it('falls back to the leading XML encoding for HTML without a meta', async () => {
    const html = '<?xml version="1.0" encoding="windows-1252"?>café'
    mockHttpsResponse({ body: Buffer.from(html, 'latin1'), headers: { 'content-type': 'text/html' } })
    expect(await fetchRemoteText('https://example.com/article')).toBe(html)
  })

  it('ignores a charset example in a script when decoding UTF-8 HTML', async () => {
    const html = `<script>const sample = '<meta charset="windows-1252">';</script><meta charset="utf-8">中文`
    mockHttpsResponse({ body: Buffer.from(html), headers: { 'content-type': 'text/html' } })
    expect(await fetchRemoteText('https://example.com/article')).toBe(html)
  })

  it('falls back from an unknown HTTP charset to the first valid HTML pragma', async () => {
    const html = `<script>const sample = '<meta charset="utf-8">';</script><meta charset="invalid"><meta http-equiv="Content-Type" content="text/html; charset = 'windows-1252'">café`
    mockHttpsResponse({ body: Buffer.from(html, 'latin1'), headers: { 'content-type': 'text/html; charset=unknown' } })
    expect(await fetchRemoteText('https://example.com/article')).toBe(html)
  })

  it('prioritizes the HTML BOM over HTTP and meta charsets', async () => {
    const html = '<meta charset="windows-1252">中文'
    mockHttpsResponse({ body: Buffer.from('\ufeff' + html), headers: { 'content-type': 'text/html; charset=gbk' } })
    expect(await fetchRemoteText('https://example.com/article')).toBe(html)
  })

  it('enforces the binary size limit without trusting Content-Length', async () => {
    mockHttpsResponse({ body: Buffer.alloc(6) })
    await expect(fetchRemoteBytes('https://example.com/file', { maxBytes: 5 })).rejects.toThrow(/too large/)
  })

  it.each([5, 4])('streams binary downloads to disk within a %i-byte limit', async (maxBytes) => {
    const destination = await downloadPath()
    const body = Buffer.from([0, 255, 128, 195, 40])
    httpsRequestMock.mockImplementation((_options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      const response = Object.assign(Readable.from([body.subarray(0, 2), body.subarray(2)]), {
        statusCode: 200,
        headers: {}
      }) as IncomingMessage
      queueMicrotask(() => callback(response))
      return Object.assign(new EventEmitter(), { end: vi.fn() })
    })

    const result = fetchRemoteFile('https://example.com/file', destination, { maxBytes })
    if (maxBytes < body.length) {
      await expect(result).rejects.toThrow('Remote response too large: received 5 bytes, exceeding the 4-byte limit')
      expect((await readFile(destination)).length).toBeLessThanOrEqual(maxBytes)
    } else {
      await result
      expect(await readFile(destination)).toEqual(body)
    }
  })

  it('shares a byte budget across concurrent responses before buffering their bodies', async () => {
    mockHttpsResponse({ body: Buffer.alloc(4) })
    const byteBudget = { remaining: 6 }
    const results = await Promise.allSettled([
      fetchRemoteBytes('https://example.com/first', { maxBytes: 5, byteBudget }),
      fetchRemoteBytes('https://example.com/second', { maxBytes: 5, byteBudget })
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    expect(byteBudget.remaining).toBe(2)
  })

  it('fetches through a prevalidated DNS address without re-resolving at connection time', async () => {
    mockHttpsResponse({ body: 'hello' })

    await expect(fetchRemoteText('https://example.com/article')).resolves.toBe('hello')

    expect(httpRequestMock).not.toHaveBeenCalled()
    expect(httpsRequestMock).toHaveBeenCalledOnce()

    const requestOptions = httpsRequestMock.mock.calls[0]?.[0] as RequestOptions
    expect(requestOptions.hostname).toBe('example.com')
    expect(requestOptions.servername).toBe('example.com')
    expect(requestOptions.headers).toMatchObject({ host: 'example.com' })

    const callback = vi.fn()
    requestOptions.lookup?.('example.com', {}, callback)

    expect(callback).toHaveBeenCalledWith(null, '93.184.216.34', 4)

    const allCallback = vi.fn()
    requestOptions.lookup?.('example.com', { all: true }, allCallback)

    expect(allCallback).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }])
    expect(lookupMock).toHaveBeenCalledTimes(1)
  })

  it('overrides caller-provided host headers with the validated URL host', async () => {
    mockHttpsResponse({ body: 'hello' })

    await expect(
      fetchRemoteText('https://example.com/article', {
        headers: {
          Host: 'internal.example',
          'User-Agent': 'Custom Agent'
        }
      })
    ).resolves.toBe('hello')

    const requestOptions = httpsRequestMock.mock.calls[0]?.[0] as RequestOptions
    expect(requestOptions.headers).toMatchObject({
      host: 'example.com',
      'user-agent': 'Custom Agent'
    })
  })

  it('rejects hostnames that resolve to private addresses before opening a request', async () => {
    lookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }])

    await expect(fetchRemoteText('https://example.com/article')).rejects.toThrow(/DNS resolved/)
    await expect(fetchRemoteFile('https://example.com/package.zip', await downloadPath())).rejects.toThrow(
      /DNS resolved/
    )
    await expect(fetchRemoteFile('http://127.0.0.1:3000/export.zip', await downloadPath())).rejects.toThrow()

    expect(httpRequestMock).not.toHaveBeenCalled()
    expect(httpsRequestMock).not.toHaveBeenCalled()
  })

  it('reaches a private DNS answer when app.fetch.allow_private_network is on', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.fetch.allow_private_network', true)
    lookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }])
    mockHttpsResponse({ body: 'intranet' })

    await expect(fetchRemoteText('https://wiki.internal/page')).resolves.toBe('intranet')

    const requestOptions = httpsRequestMock.mock.calls[0]?.[0] as RequestOptions
    const callback = vi.fn()
    requestOptions.lookup?.('wiki.internal', {}, callback)
    expect(callback).toHaveBeenCalledWith(null, '10.0.0.5', 4)
  })

  it('reaches a literal LAN address when app.fetch.allow_private_network is on', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.fetch.allow_private_network', true)
    mockHttpsResponse({ body: 'nas' })

    await expect(fetchRemoteText('https://192.168.1.10:8080/docs')).resolves.toBe('nas')

    expect(lookupMock).not.toHaveBeenCalled()
  })

  it('still rejects non-http schemes and credentials when app.fetch.allow_private_network is on', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('app.fetch.allow_private_network', true)

    await expect(fetchRemoteText('file:///etc/passwd')).rejects.toThrow(/Invalid remote url/)
    await expect(fetchRemoteText('https://user:pass@192.168.1.10/x')).rejects.toThrow(/credentials are not allowed/)

    expect(httpsRequestMock).not.toHaveBeenCalled()
  })

  it('rejects promptly when the caller aborts while DNS resolution is pending', async () => {
    lookupMock.mockReturnValue(new Promise(() => undefined))
    const controller = new AbortController()

    const result = Promise.race([
      fetchRemoteText('https://example.com/article', { signal: controller.signal }),
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('fetchRemoteText remained pending during DNS abort')), 20)
      })
    ])

    controller.abort(new Error('dns aborted'))

    await expect(result).rejects.toThrow('dns aborted')
    expect(httpRequestMock).not.toHaveBeenCalled()
    expect(httpsRequestMock).not.toHaveBeenCalled()
  })

  it('preserves the abort signal reason when the HTTP request reports a generic abort error', async () => {
    httpsRequestMock.mockImplementation((options: RequestOptions) => {
      const request = Object.assign(new EventEmitter(), {
        end: vi.fn(),
        destroy: vi.fn()
      })

      options.signal?.addEventListener('abort', () => {
        const abortError = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
        request.emit('error', abortError)
      })

      return request
    })

    await expect(fetchRemoteText('https://example.com/article', { timeoutMs: 1 })).rejects.toMatchObject({
      name: 'TimeoutError'
    })
  })

  it('rejects promptly when DNS resolution exceeds the fetch timeout', async () => {
    lookupMock.mockReturnValue(new Promise(() => undefined))

    const result = Promise.race([
      fetchRemoteText('https://example.com/article', { timeoutMs: 1 }),
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('fetchRemoteText remained pending while resolving DNS')), 20)
      })
    ])

    await expect(result).rejects.toThrow(/timeout|aborted/i)
    expect(httpRequestMock).not.toHaveBeenCalled()
    expect(httpsRequestMock).not.toHaveBeenCalled()
  })

  it('pins public IPv6 literals without sending an IP literal as TLS SNI', async () => {
    mockHttpsResponse({ body: 'hello' })

    await expect(fetchRemoteText('https://[2001:4860:4860::8888]/file')).resolves.toBe('hello')

    const requestOptions = httpsRequestMock.mock.calls[0]?.[0] as RequestOptions
    expect(requestOptions.hostname).toBe('2001:4860:4860::8888')
    expect(requestOptions.servername).toBeUndefined()
    expect(requestOptions.headers).toMatchObject({ host: '[2001:4860:4860::8888]' })
    expect(lookupMock).not.toHaveBeenCalled()
  })

  it('rejects redirects without following them or buffering the response body', async () => {
    const { response } = mockHttpsResponse({
      body: Buffer.alloc(1024 * 1024 * 2),
      statusCode: 302
    })

    await expect(fetchRemoteText('https://example.com/redirect')).rejects.toThrow('HTTP error: 302')

    expect(response.listenerCount('data')).toBe(0)
    expect(response.resume).toHaveBeenCalledOnce()
    expect(response.destroy).toHaveBeenCalledOnce()
  })

  it('follows an opted-in redirect through a newly validated and pinned connection', async () => {
    const redirectResponse = Object.assign(new EventEmitter(), {
      statusCode: 302,
      headers: { location: 'https://cdn.example.com/article' },
      resume: vi.fn(),
      destroy: vi.fn()
    }) as IncomingMessage & {
      resume: ReturnType<typeof vi.fn<(...args: any[]) => any>>
      destroy: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    }
    const finalResponse = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: {},
      resume: vi.fn(),
      destroy: vi.fn()
    }) as IncomingMessage & {
      resume: ReturnType<typeof vi.fn<(...args: any[]) => any>>
      destroy: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    }
    const requests = [redirectResponse, finalResponse]
    httpsRequestMock.mockImplementation((options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      const response = requests.shift()
      if (!response) throw new Error('Unexpected HTTPS request')

      queueMicrotask(() => {
        callback(response)
        if (response === finalResponse) {
          response.emit('data', Buffer.from('redirected content'))
          response.emit('end')
        }
      })

      return Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn(), options })
    })
    lookupMock
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '1.1.1.1', family: 4 }])

    await expect(
      fetchRemoteBytesWithUrl('https://example.com/start', {
        headers: {
          Authorization: 'Bearer secret',
          Cookie: 'session=secret',
          'User-Agent': 'Custom Agent'
        },
        maxRedirects: 1
      })
    ).resolves.toEqual({ body: Buffer.from('redirected content'), headers: {}, url: 'https://cdn.example.com/article' })

    expect(lookupMock).toHaveBeenNthCalledWith(1, 'example.com', { all: true })
    expect(lookupMock).toHaveBeenNthCalledWith(2, 'cdn.example.com', { all: true })
    expect(httpsRequestMock).toHaveBeenCalledTimes(2)

    const initialOptions = httpsRequestMock.mock.calls[0]?.[0] as RequestOptions
    const redirectedOptions = httpsRequestMock.mock.calls[1]?.[0] as RequestOptions
    expect(initialOptions.headers).toMatchObject({
      authorization: 'Bearer secret',
      cookie: 'session=secret',
      'user-agent': 'Custom Agent'
    })
    expect(redirectedOptions.headers).toMatchObject({ host: 'cdn.example.com', 'user-agent': 'Custom Agent' })
    expect(redirectedOptions.headers).not.toHaveProperty('authorization')
    expect(redirectedOptions.headers).not.toHaveProperty('cookie')
    expect(redirectedOptions.signal).toBe(initialOptions.signal)

    const callback = vi.fn()
    redirectedOptions.lookup?.('cdn.example.com', {}, callback)
    expect(callback).toHaveBeenCalledWith(null, '1.1.1.1', 4)
  })

  it('rejects a redirect whose destination resolves to a private address before opening the next request', async () => {
    const redirectResponse = Object.assign(new EventEmitter(), {
      statusCode: 302,
      headers: { location: 'https://private.example/article' },
      resume: vi.fn(),
      destroy: vi.fn()
    }) as IncomingMessage & {
      resume: ReturnType<typeof vi.fn<(...args: any[]) => any>>
      destroy: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    }
    httpsRequestMock.mockImplementation((_options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      queueMicrotask(() => callback(redirectResponse))
      return Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
    })
    lookupMock
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }])

    await expect(fetchRemoteText('https://example.com/start', { maxRedirects: 1 })).rejects.toThrow(/DNS resolved/)

    expect(httpsRequestMock).toHaveBeenCalledOnce()
    expect(redirectResponse.listenerCount('data')).toBe(0)

    lookupMock
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }])
      .mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }])
    await expect(
      fetchRemoteFile('https://example.com/start', await downloadPath(), { maxRedirects: 1 })
    ).rejects.toThrow(/DNS resolved/)
    expect(httpsRequestMock).toHaveBeenCalledTimes(2)
  })

  it('stops after the configured number of redirects without buffering the excess response', async () => {
    const responses = Array.from({ length: 2 }, () =>
      Object.assign(new EventEmitter(), {
        statusCode: 302,
        headers: { location: '/next' },
        resume: vi.fn(),
        destroy: vi.fn()
      })
    ) as Array<
      IncomingMessage & {
        resume: ReturnType<typeof vi.fn<(...args: any[]) => any>>
        destroy: ReturnType<typeof vi.fn<(...args: any[]) => any>>
      }
    >
    httpsRequestMock.mockImplementation((_options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      const response = responses[httpsRequestMock.mock.calls.length - 1]
      if (!response) throw new Error('Unexpected HTTPS request')
      queueMicrotask(() => callback(response))
      return Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() })
    })

    await expect(fetchRemoteText('https://example.com/start', { maxRedirects: 1 })).rejects.toThrow('HTTP error: 302')

    expect(httpsRequestMock).toHaveBeenCalledTimes(2)
    expect(responses[1]?.listenerCount('data')).toBe(0)
    expect(responses[1]?.resume).toHaveBeenCalledOnce()
    expect(responses[1]?.destroy).toHaveBeenCalledOnce()
  })

  it('rejects non-2xx responses before registering body accumulation', async () => {
    const { response } = mockHttpsResponse({
      body: Buffer.alloc(1024 * 1024 * 2),
      statusCode: 500
    })

    await expect(fetchRemoteText('https://example.com/error')).rejects.toThrow('HTTP error: 500')

    expect(response.listenerCount('data')).toBe(0)
    expect(response.resume).toHaveBeenCalledOnce()
    expect(response.destroy).toHaveBeenCalledOnce()
  })

  it('rejects oversized responses from content-length before buffering', async () => {
    const { response } = mockHttpsResponse({
      body: Buffer.alloc(1024 * 1024 * 2),
      headers: { 'content-length': String(1024 * 1024 * 2) }
    })

    await expect(fetchRemoteText('https://example.com/large', { maxBytes: 1024 })).rejects.toThrow(
      /Remote response too large/
    )

    expect(response.listenerCount('data')).toBe(0)
    expect(response.resume).toHaveBeenCalledOnce()
    expect(response.destroy).toHaveBeenCalledOnce()
  })

  it('rejects streaming responses that exceed the byte limit', async () => {
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: {},
      resume: vi.fn(),
      destroy: vi.fn()
    }) as IncomingMessage & {
      resume: ReturnType<typeof vi.fn<(...args: any[]) => any>>
      destroy: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    }
    const request = Object.assign(new EventEmitter(), {
      end: vi.fn(),
      destroy: vi.fn()
    })
    httpsRequestMock.mockImplementation((_options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      queueMicrotask(() => {
        callback(response)
        response.emit('data', Buffer.from('hello'))
        response.emit('data', Buffer.from('world'))
        response.emit('end')
      })

      return request
    })

    await expect(fetchRemoteText('https://example.com/stream', { maxBytes: 8 })).rejects.toThrow(
      'Remote response too large: received 10 bytes, exceeding the 8-byte limit'
    )

    expect(response.destroy).toHaveBeenCalledOnce()
  })

  it.each([
    ['aborted', 'Remote response aborted before completion'],
    ['close', 'Remote response closed before completion']
  ] as const)('rejects responses that emit %s before ending', async (eventName, expectedError) => {
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: {},
      resume: vi.fn(),
      destroy: vi.fn()
    }) as IncomingMessage & {
      resume: ReturnType<typeof vi.fn<(...args: any[]) => any>>
      destroy: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    }
    const request = Object.assign(new EventEmitter(), {
      end: vi.fn(),
      destroy: vi.fn()
    })
    httpsRequestMock.mockImplementation((_options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      queueMicrotask(() => {
        callback(response)
        response.emit('data', Buffer.from('partial'))
        response.emit(eventName)
      })

      return request
    })

    const result = Promise.race([
      fetchRemoteText('https://example.com/aborted'),
      new Promise((_resolve, reject) => {
        setTimeout(() => reject(new Error('fetchRemoteText remained pending')), 20)
      })
    ])

    await expect(result).rejects.toThrow(expectedError)
  })
})

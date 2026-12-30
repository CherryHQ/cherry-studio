import { createServer } from 'node:net'

import { describe, expect, it, vi } from 'vitest'

import { classifyNetworkError, httpReach, resolveHost, tlsHandshake } from '../probes'

describe('classifyNetworkError', () => {
  it('reads Chromium codes out of net.fetch messages', () => {
    expect(classifyNetworkError(new Error('net::ERR_NAME_NOT_RESOLVED'))).toEqual({
      kind: 'dns',
      code: 'ERR_NAME_NOT_RESOLVED'
    })
    expect(classifyNetworkError(new Error('net::ERR_PROXY_CONNECTION_FAILED'))).toMatchObject({
      kind: 'proxy_unreachable'
    })
  })

  it('reads digit-bearing Chromium codes without truncating them at the first digit', () => {
    expect(classifyNetworkError(new Error('net::ERR_HTTP2_PING_FAILED')).code).toBe('ERR_HTTP2_PING_FAILED')
    expect(classifyNetworkError(new Error('net::ERR_HTTP2_PROTOCOL_ERROR')).code).toBe('ERR_HTTP2_PROTOCOL_ERROR')
  })

  it('reads Node error codes', () => {
    expect(classifyNetworkError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toEqual({
      kind: 'refused',
      code: 'ECONNREFUSED'
    })
    expect(
      classifyNetworkError(Object.assign(new Error('self signed'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }))
    ).toMatchObject({
      kind: 'tls_cert'
    })
  })

  it('treats any ERR_CERT_* / ERR_SSL_* code as a certificate failure even when not in the table', () => {
    expect(classifyNetworkError(new Error('net::ERR_CERT_REVOKED'))).toEqual({
      kind: 'tls_cert',
      code: 'ERR_CERT_REVOKED'
    })
    expect(classifyNetworkError(new Error('net::ERR_SSL_PROTOCOL_ERROR'))).toMatchObject({ kind: 'tls_cert' })
  })

  it('maps ERR_CERT_DATABASE_CHANGED to tls_cert without falling through to network (#19314)', () => {
    expect(classifyNetworkError(new Error('net::ERR_CERT_DATABASE_CHANGED'))).toEqual({
      kind: 'tls_cert',
      code: 'ERR_CERT_DATABASE_CHANGED'
    })
  })

  it('classifies HTTP statuses: 407 is proxy auth, 5xx is the server, other 4xx reached the server', () => {
    expect(classifyNetworkError(undefined, 407)).toEqual({ kind: 'proxy_auth', code: 'HTTP 407' })
    expect(classifyNetworkError(undefined, 503)).toEqual({ kind: 'http_server', code: 'HTTP 503' })
    expect(classifyNetworkError(undefined, 404)).toEqual({ kind: 'http_client', code: 'HTTP 404' })
  })

  it('maps the caller-side abort (signal reason) to timeout', () => {
    expect(classifyNetworkError(new DOMException('The operation timed out', 'TimeoutError'))).toEqual({
      kind: 'timeout',
      code: 'TimeoutError'
    })
    expect(
      classifyNetworkError(
        Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
      )
    ).toEqual({ kind: 'timeout', code: 'ABORT_ERR' })
  })

  it('keeps a peer-side abort as a reset with its own code, not a caller timeout', () => {
    expect(classifyNetworkError(new Error('net::ERR_CONNECTION_ABORTED'))).toEqual({
      kind: 'reset',
      code: 'ERR_CONNECTION_ABORTED'
    })
    expect(classifyNetworkError(new Error('request aborted by something odd'))).toEqual({ kind: 'unknown' })
  })
})

describe('probe lifecycle and IPv6 handling', () => {
  it('resolveHost strips brackets from IPv6 literals returned by URL.hostname', async () => {
    const result = await resolveHost('[::1]', new AbortController().signal)

    expect(result).toMatchObject({
      status: 'ok',
      data: { addresses: expect.arrayContaining(['::1']) }
    })
  })

  it('resolveHost cleans up its abort listener after completion and short-circuits pre-aborted signals', async () => {
    const active = new AbortController()
    const addSpy = vi.spyOn(active.signal, 'addEventListener')
    const removeSpy = vi.spyOn(active.signal, 'removeEventListener')

    const okResult = await resolveHost('127.0.0.1', active.signal)
    expect(okResult.status).toBe('ok')
    expect(addSpy).toHaveBeenCalledTimes(1)
    expect(removeSpy).toHaveBeenCalledWith('abort', addSpy.mock.calls[0][1])

    const aborted = new AbortController()
    aborted.abort(new DOMException('The operation timed out', 'TimeoutError'))
    const abortedAddSpy = vi.spyOn(aborted.signal, 'addEventListener')

    const abortedResult = await resolveHost('127.0.0.1', aborted.signal)
    expect(abortedResult).toMatchObject({ status: 'failed', kind: 'timeout' })
    expect(abortedAddSpy).not.toHaveBeenCalled()
  })

  it('tlsHandshake short-circuits pre-aborted signals without opening a socket or adding abort listeners', async () => {
    let connections = 0
    const server = createServer((socket) => {
      connections += 1
      socket.destroy()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP port')

    try {
      const aborted = new AbortController()
      aborted.abort(new DOMException('The operation timed out', 'TimeoutError'))
      const addSpy = vi.spyOn(aborted.signal, 'addEventListener')

      const result = await tlsHandshake('127.0.0.1', address.port, aborted.signal)
      await new Promise((resolve) => setTimeout(resolve, 25))

      expect(result).toMatchObject({ status: 'failed', kind: 'timeout' })
      expect(addSpy).not.toHaveBeenCalled()
      expect(connections).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('httpReach cancels unread response bodies and short-circuits pre-aborted signals', async () => {
    const createTrackedResponse = (status: number) => {
      let cancelled = false
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
        },
        cancel() {
          cancelled = true
        }
      })
      return {
        response: new Response(stream, { status }),
        isCancelled: () => cancelled
      }
    }

    const okTracked = createTrackedResponse(200)
    const okResult = await httpReach('https://example.com', {
      method: 'GET',
      signal: new AbortController().signal,
      fetchImpl: vi.fn<typeof fetch>(async () => okTracked.response)
    })
    expect(okResult).toMatchObject({ status: 'ok', data: { status: 200 } })
    expect(okTracked.isCancelled()).toBe(true)

    const errorTracked = createTrackedResponse(503)
    const errorResult = await httpReach('https://example.com', {
      method: 'GET',
      signal: new AbortController().signal,
      fetchImpl: vi.fn<typeof fetch>(async () => errorTracked.response)
    })
    expect(errorResult).toMatchObject({ status: 'failed', kind: 'http_server', code: 'HTTP 503' })
    expect(errorTracked.isCancelled()).toBe(true)

    const aborted = new AbortController()
    aborted.abort(new DOMException('The operation timed out', 'TimeoutError'))
    const fetchMock = vi.fn<typeof fetch>()
    const abortedResult = await httpReach('https://example.com', {
      signal: aborted.signal,
      fetchImpl: fetchMock
    })
    expect(abortedResult).toMatchObject({ status: 'failed', kind: 'timeout' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

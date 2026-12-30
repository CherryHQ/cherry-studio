import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'

import { BaseService } from '@main/core/lifecycle'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn()
    })
  }
}))

vi.mock('electron', () => ({
  app: {
    isReady: vi.fn(() => false),
    on: vi.fn(),
    removeListener: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve())
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [])
  },
  net: {
    fetch: vi.fn()
  }
}))

vi.mock('@main/core/devtools', () => ({
  installBundledDevtools: vi.fn()
}))

import { installBundledDevtools } from '@main/core/devtools'

import {
  captureRequestBody,
  describeHttpRequest,
  type MainNetworkDevtoolsEvent,
  MainNetworkDevtoolsService,
  redactHeaders,
  redactUrl
} from '../MainNetworkDevtoolsService'

setFlagsFromString('--expose_gc')
const collectGarbage = runInNewContext('gc') as () => void

async function retainedHeap(): Promise<number> {
  await setImmediate()
  collectGarbage()
  await setImmediate()
  collectGarbage()
  return process.memoryUsage().heapUsed
}

describe('MainNetworkDevtoolsService helpers', () => {
  beforeEach(() => {
    BaseService.resetInstances()
    vi.mocked(net.fetch).mockReset()
  })

  afterEach(() => {
    BaseService.resetInstances()
  })

  it('releases large request strings while retaining their bounded diagnostic previews', async () => {
    const previews: ReturnType<typeof captureRequestBody>[] = []
    const before = await retainedHeap()
    for (let index = 0; index < 20; index++) {
      previews.push(
        captureRequestBody(JSON.stringify({ index, content: '漢'.repeat(2 * 1024 * 1024) }), 'application/json')
      )
    }

    const retained = (await retainedHeap()) - before
    expect(previews).toHaveLength(20)
    expect(previews.every((preview) => preview?.truncated && preview.text?.length === 128 * 1024)).toBe(true)
    expect(retained).toBeLessThan(16 * 1024 * 1024)
  })

  it('preserves UTF-16 code units when the capture limit splits a surrogate pair', () => {
    const preview = captureRequestBody(`${'x'.repeat(128 * 1024 - 1)}😀tail`, 'text/plain')

    expect(preview?.truncated).toBe(true)
    expect(preview?.text).toHaveLength(128 * 1024)
    expect(preview?.text?.endsWith('\ud83d')).toBe(true)
  })

  it('redacts sensitive URL credentials and query params', () => {
    expect(redactUrl('https://user:pass@example.com/v1/chat?api_key=secret&model=test&token=abc')).toBe(
      'https://%3Credacted%3E:%3Credacted%3E@example.com/v1/chat?api_key=%3Credacted%3E&model=test&token=%3Credacted%3E'
    )
  })

  it('redacts sensitive headers', () => {
    expect(
      redactHeaders({
        Authorization: 'Bearer secret',
        Cookie: 'session=secret',
        'X-Trace-Id': 'trace-id',
        'X-Api-Token': 'token'
      })
    ).toEqual({
      Authorization: '<redacted>',
      Cookie: '<redacted>',
      'X-Trace-Id': 'trace-id',
      'X-Api-Token': '<redacted>'
    })
  })

  it('describes raw Node header arrays without blocking requests or exposing credentials', () => {
    const description = describeHttpRequest('http', [
      'http://127.0.0.1:8080/',
      {
        headers: ['Host', '127.0.0.1:8080', 'Authorization', 'Bearer secret', 'Content-Type', 'application/json']
      }
    ])
    expect(description.requestHeaders).toEqual({
      Host: '127.0.0.1:8080',
      Authorization: '<redacted>',
      'Content-Type': 'application/json'
    })
    expect(description.requestContentType).toBe('application/json')
  })

  it('describes Node http request arguments without leaking secrets', () => {
    const description = describeHttpRequest('https', [
      'https://example.com/v1/chat?token=abc',
      {
        method: 'post',
        headers: {
          Authorization: 'Bearer secret',
          Accept: 'application/json'
        }
      }
    ])

    expect(description).toEqual({
      method: 'POST',
      url: 'https://example.com/v1/chat?token=%3Credacted%3E',
      requestHeaders: {
        Authorization: '<redacted>',
        Accept: 'application/json'
      }
    })
  })

  it('captures JSON request and response bodies without consuming Electron net.fetch responses', async () => {
    const originalNetFetch = vi.mocked(net.fetch)
    const response = new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
    originalNetFetch.mockResolvedValue(response)

    const service = new MainNetworkDevtoolsService()
    const serviceState = service as unknown as {
      events: MainNetworkDevtoolsEvent[]
      patchNetFetch: () => void
    }
    serviceState.patchNetFetch()

    try {
      expect(net.fetch).not.toBe(originalNetFetch)
      const result = await net.fetch('https://api.test/v1/chat?token=secret', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"token":"secret","message":"hello"}'
      })

      await expect(result.text()).resolves.toBe('{"ok":true}')
      await waitFor(() => serviceState.events[0]?.responseBody !== undefined)

      expect(serviceState.events[0]?.requestBody?.text).toBe('{"token":"<redacted>","message":"hello"}')
      expect(serviceState.events[0]?.responseBody?.text).toBe('{"ok":true}')
    } finally {
      await service._doStop()
    }

    expect(net.fetch).toBe(originalNetFetch)
  })

  it('does not clone non-text response bodies so the tee cannot buffer binary payloads', async () => {
    const originalNetFetch = vi.mocked(net.fetch)
    const response = new Response(new Uint8Array([1, 2, 3, 4]), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' }
    })
    const cloneSpy = vi.spyOn(response, 'clone')
    originalNetFetch.mockResolvedValue(response)

    const service = new MainNetworkDevtoolsService()
    const serviceState = service as unknown as {
      events: MainNetworkDevtoolsEvent[]
      patchNetFetch: () => void
    }
    serviceState.patchNetFetch()

    try {
      const result = await net.fetch('https://api.test/download')
      await waitFor(() => serviceState.events[0]?.responseBody !== undefined)

      // Skipping the clone means the body is never teed, so no unread branch can buffer.
      expect(cloneSpy).not.toHaveBeenCalled()
      expect(serviceState.events[0]?.responseBody).toMatchObject({
        contentType: 'application/octet-stream',
        note: expect.any(String)
      })
      // The original response is untouched and still fully readable by the real caller.
      await expect(result.arrayBuffer()).resolves.toHaveProperty('byteLength', 4)
    } finally {
      await service._doStop()
    }

    expect(net.fetch).toBe(originalNetFetch)
  })

  it('marks non-2xx Electron net.fetch responses as error', async () => {
    const originalNetFetch = vi.mocked(net.fetch)
    const response = new Response('bad request', {
      status: 400,
      statusText: 'Bad Request',
      headers: { 'content-type': 'text/plain' }
    })
    originalNetFetch.mockResolvedValue(response)

    const service = new MainNetworkDevtoolsService()
    const serviceState = service as unknown as {
      events: MainNetworkDevtoolsEvent[]
      patchNetFetch: () => void
    }
    serviceState.patchNetFetch()

    try {
      await expect(net.fetch('https://api.test/v1/chat')).resolves.toBe(response)
      expect(serviceState.events[0]).toMatchObject({
        state: 'error',
        status: 400,
        statusText: 'Bad Request',
        error: 'HTTP 400 Bad Request'
      })
    } finally {
      await service._doStop()
    }

    expect(net.fetch).toBe(originalNetFetch)
  })

  it('captures and redacts common request body shapes', () => {
    expect(captureRequestBody('{"api_key":"secret","prompt":"hi"}', 'application/json')?.text).toBe(
      '{"api_key":"<redacted>","prompt":"hi"}'
    )
    expect(captureRequestBody(new URLSearchParams({ token: 'secret', query: 'hello' }))?.text).toBe(
      'token=%3Credacted%3E&query=hello'
    )
  })

  it('allows only registered DevTools extension origins', () => {
    const service = new MainNetworkDevtoolsService()
    const serviceState = service as unknown as {
      registerOrigin: (origin: string) => void
      isOriginAllowed: (origin: string | undefined) => boolean
    }

    expect(serviceState.isOriginAllowed(undefined)).toBe(false)
    expect(serviceState.isOriginAllowed('http://localhost:3000')).toBe(false)

    serviceState.registerOrigin('chrome-extension://main-network-id')

    expect(serviceState.isOriginAllowed('chrome-extension://main-network-id')).toBe(true)
    expect(serviceState.isOriginAllowed('chrome-extension://other-id')).toBe(false)
  })

  it('installs its own bundled panel once the app is ready and allowlists the resolved extension origin', async () => {
    vi.mocked(installBundledDevtools).mockImplementation(async (_directoryName, _displayName, onInstalled) => {
      onInstalled?.({ id: 'main-network-id', name: 'Main Network' })
    })

    const service = new MainNetworkDevtoolsService()
    // Panel install must hang off onAllReady, not onInit: this service runs in the
    // Background phase, which starts before app.whenReady() resolves.
    await service._doAllReady()
    const serviceState = service as unknown as { isOriginAllowed: (origin: string | undefined) => boolean }
    expect(serviceState.isOriginAllowed('chrome-extension://main-network-id')).toBe(true)
  })

  it('enforces the registered DevTools extension origin on live websocket connections', async () => {
    const service = new MainNetworkDevtoolsService()
    const serviceState = service as unknown as {
      registerOrigin: (origin: string) => void
      startWebSocketServer: (port?: number) => Promise<number>
    }
    serviceState.registerOrigin('chrome-extension://main-network-id')
    const port = await serviceState.startWebSocketServer(0)

    try {
      await expect(waitForRejectedSocket(port, 'https://evil.example')).resolves.toBe(1008)

      const { socket, message } = await openSocketWithMessage(port, 'chrome-extension://main-network-id')
      try {
        expect(message).toEqual({ type: 'snapshot', events: [] })
      } finally {
        socket.close()
      }
    } finally {
      await service._doStop()
    }
  })

  it('does not attach a data listener when observing Node http responses', () => {
    const service = new MainNetworkDevtoolsService()
    const serviceState = service as unknown as {
      events: MainNetworkDevtoolsEvent[]
      wrapHttpMethod: (
        originalMethod: (...args: unknown[]) => unknown,
        source: 'http' | 'https'
      ) => (...args: unknown[]) => unknown
    }
    const request = createMockClientRequest()
    const wrappedRequest = serviceState.wrapHttpMethod(() => request, 'http')

    expect(wrappedRequest('http://example.test')).toBe(request)

    const response = Object.assign(new EventEmitter(), {
      headers: { 'content-type': 'text/plain' },
      statusCode: 200,
      statusMessage: 'OK'
    })
    request.emit('response', response)

    expect(response.listenerCount('data')).toBe(0)
    expect(serviceState.events[0]).toMatchObject({
      state: 'success',
      status: 200,
      statusText: 'OK',
      responseBody: {
        contentType: 'text/plain',
        note: expect.any(String)
      }
    })
  })

  it('marks Node http events as error when request creation throws synchronously', () => {
    const service = new MainNetworkDevtoolsService()
    const serviceState = service as unknown as {
      events: MainNetworkDevtoolsEvent[]
      wrapHttpMethod: (
        originalMethod: (...args: unknown[]) => unknown,
        source: 'http' | 'https'
      ) => (...args: unknown[]) => unknown
    }
    const wrappedRequest = serviceState.wrapHttpMethod(() => {
      throw new Error('invalid request')
    }, 'https')

    expect(() => wrappedRequest('https://example.test')).toThrow('invalid request')
    expect(serviceState.events[0]).toMatchObject({
      source: 'https',
      state: 'error',
      error: 'invalid request',
      completedAt: expect.any(Number),
      duration: expect.any(Number)
    })
  })

  it('preserves multi-byte UTF-8 characters split across Node http request body chunks', async () => {
    const payload = '{"text":"你好世界🚀"}'
    const encoded = Buffer.from(payload, 'utf8')
    // Split inside multi-byte UTF-8 sequences (CJK 3-byte char and 4-byte emoji)
    const split1 = encoded.indexOf(0xe4) + 1
    const split2 = encoded.indexOf(0xf0) + 2

    const cases: Array<{
      name: string
      chunks: [Buffer | Uint8Array | ArrayBuffer, Buffer | Uint8Array | ArrayBuffer, Buffer | Uint8Array | ArrayBuffer]
    }> = [
      {
        name: 'Buffer',
        chunks: [encoded.subarray(0, split1), encoded.subarray(split1, split2), encoded.subarray(split2)]
      },
      {
        name: 'Uint8Array',
        chunks: [
          new Uint8Array(encoded.subarray(0, split1)),
          new Uint8Array(encoded.subarray(split1, split2)),
          new Uint8Array(encoded.subarray(split2))
        ]
      },
      {
        name: 'ArrayBuffer',
        chunks: [
          encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + split1),
          encoded.buffer.slice(encoded.byteOffset + split1, encoded.byteOffset + split2),
          encoded.buffer.slice(encoded.byteOffset + split2, encoded.byteOffset + encoded.byteLength)
        ]
      }
    ]

    for (const testCase of cases) {
      BaseService.resetInstances()
      const service = new MainNetworkDevtoolsService()
      const serviceState = service as unknown as {
        events: MainNetworkDevtoolsEvent[]
        wrapHttpMethod: (
          originalMethod: (...args: unknown[]) => unknown,
          source: 'http' | 'https'
        ) => (...args: unknown[]) => unknown
      }
      const request = createMockClientRequest()
      const wrappedRequest = serviceState.wrapHttpMethod(() => request, 'https')

      wrappedRequest('https://example.test/v1/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' }
      })

      request.write(testCase.chunks[0])
      request.write(testCase.chunks[1])
      request.end(testCase.chunks[2])

      await waitFor(() => Boolean(serviceState.events[0]?.requestBody))
      expect(serviceState.events[0]?.requestBody?.text, testCase.name).toBe(payload)
    }
  })
})

function openSocketWithMessage(port: number, origin: string): Promise<{ socket: WebSocket; message: unknown }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Origin: origin } })
    const timeout = setTimeout(() => {
      cleanup()
      socket.terminate()
      reject(new Error('Timed out waiting for websocket message'))
    }, 1000)
    const cleanup = () => {
      clearTimeout(timeout)
      socket.off('message', handleMessage)
      socket.off('close', handleClose)
      socket.off('error', handleError)
    }
    const handleMessage = (raw: WebSocket.RawData) => {
      cleanup()
      try {
        resolve({ socket, message: JSON.parse(raw.toString()) })
      } catch (error) {
        reject(error)
      }
    }
    const handleClose = (code: number) => {
      cleanup()
      reject(new Error(`Websocket closed before first message: ${code}`))
    }
    const handleError = (error: Error) => {
      cleanup()
      reject(error)
    }

    socket.once('message', handleMessage)
    socket.once('close', handleClose)
    socket.once('error', handleError)
  })
}

function waitForRejectedSocket(port: number, origin: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { Origin: origin } })
    const timeout = setTimeout(() => {
      socket.terminate()
      reject(new Error('Timed out waiting for websocket rejection'))
    }, 1000)
    socket.once('close', (code) => {
      clearTimeout(timeout)
      resolve(code)
    })
    socket.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
  })
}

function createMockClientRequest() {
  const request = new EventEmitter() as EventEmitter & {
    write: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    end: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  }
  request.write = vi.fn(() => true)
  request.end = vi.fn(() => request)
  return request
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('Timed out waiting for condition')
}

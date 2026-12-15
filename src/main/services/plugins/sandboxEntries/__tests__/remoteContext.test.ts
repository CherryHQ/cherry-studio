import { describe, expect, it, vi } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'

import type { PortRpcClient } from '../portRpc'
import { STDIO_RPC_METHODS } from '../protocol'
import { createRemotePluginContext, MAX_FETCH_REQUEST_BODY_BYTES } from '../remoteContext'

function createFakePortRpc(requestImpl: (method: string, params: Record<string, unknown>) => Promise<unknown>) {
  return {
    isDisposed: false,
    request: vi.fn(requestImpl),
    notify: vi.fn(),
    requestStream: vi.fn()
  } as unknown as PortRpcClient & { request: ReturnType<typeof vi.fn> }
}

describe('createRemotePluginContext', () => {
  it('distinguishes stored null cache values from missing keys', async () => {
    const portRpc = createFakePortRpc(async (method, params) => {
      if (method === STDIO_RPC_METHODS.CAP_CACHE_GET) {
        if (params.key === 'stored-null') {
          return { __capEnvelope: true, ok: true, data: { hit: true, value: null } }
        }
        return { __capEnvelope: true, ok: true, data: { hit: false } }
      }
      return { __capEnvelope: true, ok: true, data: null }
    })

    const runtime = createRemotePluginContext({
      pluginId: 'plugin.test',
      generation: 1,
      version: '1.0.0',
      portRpc
    })

    expect(await runtime.context.memoryCache.get('stored-null')).toBeNull()
    expect(await runtime.context.memoryCache.get('missing')).toBeUndefined()
    expect(await runtime.context.persistCache.get('stored-null')).toBeNull()
    expect(await runtime.context.persistCache.get('missing')).toBeUndefined()
  })

  it('streams FormData through bounded quota and AbortSignal enforcement before dispatching cap.network.fetch', async () => {
    const portRpc = createFakePortRpc(async () => ({ __capEnvelope: true, ok: true, data: null }))
    const runtime = createRemotePluginContext({
      pluginId: 'plugin.test',
      generation: 1,
      version: '1.0.0',
      portRpc
    })

    const oversizedForm = new FormData()
    oversizedForm.append('file', new Blob([new Uint8Array(MAX_FETCH_REQUEST_BODY_BYTES + 1024)]))
    await expect(
      runtime.fetchShim('https://api.example.com/upload', { method: 'POST', body: oversizedForm })
    ).rejects.toMatchObject({
      code: PluginErrorCode.QUOTA_EXCEEDED,
      outcome: 'not-dispatched'
    })

    const cancelController = new AbortController()
    const slowBlob = new Blob([new Uint8Array(64 * 1024)])
    const midStreamForm = new FormData()
    midStreamForm.append('file', slowBlob)
    const fetchPromise = runtime.fetchShim('https://api.example.com/upload', {
      method: 'POST',
      body: midStreamForm,
      signal: cancelController.signal
    })
    cancelController.abort()
    await expect(fetchPromise).rejects.toMatchObject({
      code: PluginErrorCode.CANCELLED
    })
    expect(portRpc.request).not.toHaveBeenCalled()
  })

  it('rejects oversized FormData text fields before encoding and matches native Fetch multipart semantics', async () => {
    const portRpc = createFakePortRpc(async () => ({
      __capEnvelope: true,
      ok: true,
      data: {
        status: 200,
        headers: {},
        bodyEncoding: 'utf8',
        body: 'ok'
      }
    }))
    const runtime = createRemotePluginContext({
      pluginId: 'plugin.test',
      generation: 1,
      version: '1.0.0',
      portRpc
    })

    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode')
    try {
      const hugeAsciiText = 'a'.repeat(MAX_FETCH_REQUEST_BODY_BYTES + 1)
      const hugeAsciiForm = new FormData()
      hugeAsciiForm.append('text', hugeAsciiText)
      await expect(
        runtime.fetchShim('https://api.example.com/upload', { method: 'POST', body: hugeAsciiForm })
      ).rejects.toMatchObject({
        code: PluginErrorCode.QUOTA_EXCEEDED,
        outcome: 'not-dispatched'
      })
      expect(encodeSpy).not.toHaveBeenCalledWith(hugeAsciiText)

      // String length < cap, but CRLF normalization + multi-byte UTF-8 exceeds cap before encoding.
      encodeSpy.mockClear()
      const linefeedHeavyText = '\n'.repeat(Math.floor(MAX_FETCH_REQUEST_BODY_BYTES / 2) + 1)
      const linefeedForm = new FormData()
      linefeedForm.append('text', linefeedHeavyText)
      await expect(
        runtime.fetchShim('https://api.example.com/upload', { method: 'POST', body: linefeedForm })
      ).rejects.toMatchObject({
        code: PluginErrorCode.QUOTA_EXCEEDED,
        outcome: 'not-dispatched'
      })
      expect(encodeSpy).not.toHaveBeenCalledWith(expect.stringContaining('\n\n\n'))
    } finally {
      encodeSpy.mockRestore()
    }

    const parityForm = new FormData()
    parityForm.append('text\n"field"', 'line1\nline2\rline3\r\nline4')
    parityForm.append('untypedBlob', new Blob(['hello\nblob']))
    parityForm.append('typedFile', new File(['typed\r\nfile'], 'doc "1"\n.txt', { type: 'text/plain' }))

    const res = await runtime.fetchShim('https://api.example.com/upload', { method: 'POST', body: parityForm })
    expect(res.status).toBe(200)
    expect(portRpc.request).toHaveBeenCalledTimes(1)

    const sent = portRpc.request.mock.calls[0]?.[1] as {
      headers: Record<string, string>
      body: { bodyEncoding: 'base64'; body: string }
    }
    const contentType = sent.headers['content-type']
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/)
    const actualBoundary = contentType.split('boundary=')[1]
    const actualBody = Buffer.from(sent.body.body, 'base64').toString('utf8')

    const nativeReq = new Request('https://api.example.com/upload', { method: 'POST', body: parityForm })
    const nativeContentType = nativeReq.headers.get('content-type')!
    const nativeBoundary = nativeContentType.split('boundary=')[1]
    const nativeBody = await nativeReq.text()

    expect(actualBody.replaceAll(actualBoundary, 'BOUNDARY')).toBe(nativeBody.replaceAll(nativeBoundary, 'BOUNDARY'))
  })

  it('forwards explicit init.redirect and non-default Request.redirect to cap.network.fetch', async () => {
    const portRpc = createFakePortRpc(async () => ({
      __capEnvelope: true,
      ok: true,
      data: {
        status: 200,
        headers: {},
        bodyEncoding: 'utf8',
        body: 'ok'
      }
    }))
    const runtime = createRemotePluginContext({
      pluginId: 'plugin.test',
      generation: 1,
      version: '1.0.0',
      portRpc
    })

    await runtime.fetchShim('https://api.example.com/a', { redirect: 'follow' })
    await runtime.fetchShim('https://api.example.com/b', { redirect: 'manual' })
    await runtime.fetchShim('https://api.example.com/c', { redirect: 'error' })
    await runtime.fetchShim(new Request('https://api.example.com/d', { redirect: 'manual' }))
    await runtime.fetchShim(new Request('https://api.example.com/e', { redirect: 'error' }))
    await runtime.fetchShim(new Request('https://api.example.com/f'))

    expect(portRpc.request.mock.calls.map(([, p]) => (p as { redirect?: string }).redirect)).toEqual([
      'follow',
      'manual',
      'error',
      'manual',
      'error',
      undefined
    ])
  })
})

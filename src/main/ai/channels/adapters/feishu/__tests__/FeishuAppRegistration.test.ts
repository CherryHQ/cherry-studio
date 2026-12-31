import { getEventListeners } from 'node:events'

import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { registrationBegin, registrationPoll } from '../FeishuAppRegistration'

function jsonResponse(payload: Record<string, unknown>): Response {
  return { text: async () => JSON.stringify(payload) } as Response
}

describe('registrationBegin', () => {
  beforeEach(() => {
    vi.mocked(net.fetch).mockReset()
  })

  it('forwards AbortSignal to net.fetch and aborts before sending action=begin', async () => {
    const controller = new AbortController()
    vi.mocked(net.fetch)
      .mockResolvedValueOnce(jsonResponse({ supported_auth_methods: ['client_secret'] }))
      .mockResolvedValueOnce(
        jsonResponse({
          device_code: 'dev-1',
          verification_uri_complete: 'https://accounts.feishu.cn/device/qr',
          interval: 5,
          expires_in: 600
        })
      )

    const result = await registrationBegin('feishu', controller.signal)
    expect(result.deviceCode).toBe('dev-1')
    expect(vi.mocked(net.fetch)).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({ signal: controller.signal })
    )
    expect(vi.mocked(net.fetch)).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.objectContaining({ signal: controller.signal })
    )

    vi.mocked(net.fetch).mockReset()
    let resolveInit!: (response: Response) => void
    vi.mocked(net.fetch).mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveInit = resolve
      })
    )
    const abortController = new AbortController()
    const pending = registrationBegin('feishu', abortController.signal)
    abortController.abort()
    resolveInit(jsonResponse({ supported_auth_methods: ['client_secret'] }))

    await expect(pending).rejects.toThrow(/aborted/i)
    expect(vi.mocked(net.fetch)).toHaveBeenCalledOnce()
  })

  it('keeps a surrogate pair intact when truncating a long non-JSON body', async () => {
    const body = 'a'.repeat(199) + '😀' + 'tail'
    vi.mocked(net.fetch).mockResolvedValueOnce({ text: async () => body } as Response)

    const error = await registrationBegin('feishu').catch((err: unknown) => err)

    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    expect(message).toBe(`Invalid JSON from Feishu registration API: ${'a'.repeat(199)}`)
    const lastCodeUnit = message.charCodeAt(message.length - 1)
    expect(lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff).toBe(false)
  })
})

describe('registrationPoll', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.mocked(net.fetch).mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('removes the abort listener after a completed polling delay', async () => {
    let resolveFetch!: (response: Response) => void
    vi.mocked(net.fetch).mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })
    )
    const controller = new AbortController()

    const polling = registrationPoll('feishu', 'device-code', {
      interval: 0.001,
      expiresIn: 10,
      signal: controller.signal
    })
    await vi.advanceTimersByTimeAsync(1)
    const listenersAfterDelay = getEventListeners(controller.signal, 'abort')

    resolveFetch(jsonResponse({ client_id: 'app-id', client_secret: 'app-secret' }))
    await polling

    expect(listenersAfterDelay).toHaveLength(0)
  })

  it.each([
    { response: { error: 'access_denied' }, reason: 'ACCESS_DENIED' },
    { response: { error: 'invalid_client' }, reason: 'SERVICE_ERROR' }
  ])('rejects a $response.error poll with the $reason reason code', async ({ response, reason }) => {
    vi.mocked(net.fetch).mockResolvedValue(jsonResponse(response))

    const polling = registrationPoll('feishu', 'device-code', { interval: 0.001, expiresIn: 10 })
    const settled = expect(polling).rejects.toMatchObject({ reason })
    await vi.advanceTimersByTimeAsync(1)
    await settled
  })

  it('forwards AbortSignal to net.fetch and rejects when aborted while poll request is in flight', async () => {
    let resolveFetch!: (response: Response) => void
    vi.mocked(net.fetch).mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve
      })
    )
    const controller = new AbortController()

    const polling = registrationPoll('feishu', 'device-code', {
      interval: 0.001,
      expiresIn: 10,
      signal: controller.signal
    })
    await vi.advanceTimersByTimeAsync(1)

    expect(vi.mocked(net.fetch)).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal: controller.signal })
    )

    controller.abort()
    resolveFetch(jsonResponse({ client_id: 'app-id', client_secret: 'app-secret' }))

    await expect(polling).rejects.toThrow(/aborted/i)
  })
})

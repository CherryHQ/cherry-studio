import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { netFetchMock } = vi.hoisted(() => ({ netFetchMock: vi.fn() }))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() })
  }
}))

vi.mock('electron', () => ({
  net: { fetch: netFetchMock }
}))

import { qrLoginFailureReason, WeixinBot } from '../WeChatProtocol'

const BASE_URL = 'https://ilink.example.com'
let tokenDir: string
let tokenPath: string

function jsonResponse(body: unknown, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), { status: 200, headers })
}

function requestBody(callIndex: number): Record<string, unknown> {
  const options = netFetchMock.mock.calls[callIndex][1] as RequestInit
  return JSON.parse(options.body as string) as Record<string, unknown>
}

beforeEach(async () => {
  tokenDir = await mkdtemp(path.join(tmpdir(), 'wechat-protocol-'))
  tokenPath = path.join(tokenDir, 'credentials.json')
  await writeFile(
    tokenPath,
    JSON.stringify({ token: 'token', baseUrl: BASE_URL, accountId: 'bot-id', userId: 'bot-user' })
  )
  netFetchMock.mockReset()
})

afterEach(async () => {
  await rm(tokenDir, { recursive: true, force: true })
})

describe('WeixinBot media protocol', () => {
  it('uploads and sends a document as a native FILE item', async () => {
    netFetchMock
      .mockResolvedValueOnce(jsonResponse({ upload_param: 'upload-token' }))
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'x-encrypted-param': 'download-token' } }))
      .mockResolvedValueOnce(jsonResponse({ ret: 0 }))

    const bot = new WeixinBot({ tokenPath })
    await bot.sendFile('user-1', 'report.pdf', Buffer.from('pdf'), 'application/pdf')

    expect(netFetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/ilink/bot/getuploadurl`)
    expect(requestBody(0)).toMatchObject({ media_type: 3, rawsize: 3, filesize: 16, to_user_id: 'user-1' })
    expect(netFetchMock.mock.calls[1][0]).toContain('encrypted_query_param=upload-token')

    const sent = requestBody(2).msg as { item_list: Array<{ type: number; file_item?: Record<string, unknown> }> }
    expect(sent.item_list).toEqual([
      {
        type: 4,
        file_item: {
          file_name: 'report.pdf',
          len: '3',
          media: expect.objectContaining({ encrypt_query_param: 'download-token' })
        }
      }
    ])
  })

  it('uploads and sends a video as a native VIDEO item', async () => {
    netFetchMock
      .mockResolvedValueOnce(jsonResponse({ upload_full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/upload' }))
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'x-encrypted-param': 'download-token' } }))
      .mockResolvedValueOnce(jsonResponse({ ret: 0 }))

    const bot = new WeixinBot({ tokenPath })
    await bot.sendFile('user-1', 'demo.mp4', Buffer.from('video'), 'video/mp4')

    expect(requestBody(0)).toMatchObject({ media_type: 2, rawsize: 5, filesize: 16, to_user_id: 'user-1' })
    expect(netFetchMock.mock.calls[1][0]).toBe('https://novac2c.cdn.weixin.qq.com/c2c/upload')

    const sent = requestBody(2).msg as { item_list: Array<{ type: number; video_item?: Record<string, unknown> }> }
    expect(sent.item_list).toEqual([
      {
        type: 5,
        video_item: {
          video_size: 16,
          media: expect.objectContaining({ encrypt_query_param: 'download-token' })
        }
      }
    ])
  })

  it('keeps the originating context token while media upload is in flight', async () => {
    let resolveUploadUrl!: (response: Response) => void
    netFetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => (resolveUploadUrl = resolve)))
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'x-encrypted-param': 'download-token' } }))
      .mockResolvedValueOnce(jsonResponse({ ret: 0 }))

    const bot = new WeixinBot({ tokenPath })
    const contextTokens = bot as unknown as { contextTokens: Map<string, string> }
    contextTokens.contextTokens.set('user-1', 'context-before-upload')

    const sending = bot.sendFile('user-1', 'report.pdf', Buffer.from('pdf'), 'application/pdf')
    await vi.waitFor(() => expect(netFetchMock).toHaveBeenCalledTimes(1))
    contextTokens.contextTokens.set('user-1', 'context-after-upload')
    resolveUploadUrl(jsonResponse({ upload_param: 'upload-token' }))
    await sending

    const sent = requestBody(2).msg as { context_token: string }
    expect(sent.context_token).toBe('context-before-upload')
  })

  it('stops polling without waiting for the lifecycle notification', async () => {
    netFetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (url.endsWith('/notifystart')) return Promise.resolve(jsonResponse({ ret: 0 }))
      if (url.endsWith('/notifystop')) return new Promise(() => {})
      if (url.endsWith('/getupdates')) {
        return new Promise((_, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          )
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const bot = new WeixinBot({ tokenPath })
    const run = bot.run()
    await vi.waitFor(() => expect(netFetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/ilink/bot/msg/notifystart`))

    expect(bot.stop()).toBeUndefined()
    await run

    expect(netFetchMock.mock.calls.map(([url]) => url)).toContain(`${BASE_URL}/ilink/bot/msg/notifystop`)
  })

  it('normalizes inbound file, video, and voice media for the channel adapter', () => {
    const bot = new WeixinBot({ tokenPath })
    const toIncomingMessage = bot as unknown as {
      toIncomingMessage: (message: Record<string, unknown>) => {
        _fileItems?: Array<{ filename: string; mediaType: string }>
        text: string
      }
    }

    const incoming = toIncomingMessage.toIncomingMessage({
      message_id: 42,
      from_user_id: 'user-1',
      to_user_id: 'bot-user',
      client_id: 'client-1',
      create_time_ms: 0,
      message_type: 1,
      message_state: 2,
      context_token: 'context-1',
      item_list: [
        { type: 4, file_item: { file_name: 'report.pdf', media: { encrypt_query_param: 'file-token' } } },
        { type: 5, video_item: { media: { encrypt_query_param: 'video-token' } } },
        { type: 3, voice_item: { encode_type: 7, text: 'hello', media: { encrypt_query_param: 'voice-token' } } },
        {
          type: 1,
          text_item: { text: 'follow-up' },
          ref_msg: { title: 'Earlier message', message_item: { type: 1, text_item: { text: 'original message' } } }
        }
      ]
    })

    expect(incoming.text).toContain('[quote: Earlier message | original message]')
    expect(incoming.text).toContain('hello')
    expect(incoming.text).toContain('follow-up')
    expect(incoming._fileItems).toMatchObject([
      { filename: 'report.pdf', mediaType: 'application/octet-stream' },
      { filename: 'video-42.mp4', mediaType: 'video/mp4' },
      { filename: 'voice-42.mp3', mediaType: 'audio/mpeg' }
    ])
  })
})

describe('QR login failure reasons', () => {
  it.each([
    { label: 'an iLink rejection', status: new Response('{}', { status: 500 }), reason: 'SERVICE_ERROR' },
    {
      label: 'a confirmation without credentials',
      status: jsonResponse({ status: 'confirmed' }),
      reason: 'MISSING_CREDENTIALS'
    },
    { label: 'an unexpected status shape', status: jsonResponse({ status: 'unknown' }), reason: 'INVALID_RESPONSE' }
  ])('classifies $label as $reason', async ({ status, reason }) => {
    netFetchMock
      .mockResolvedValueOnce(jsonResponse({ qrcode: 'qr-secret', qrcode_img_content: 'https://qr.example/qr-secret' }))
      .mockResolvedValueOnce(status)

    const error = await new WeixinBot({ tokenPath: path.join(tokenDir, 'no-creds.json') })
      .login()
      .catch((e: unknown) => e)

    expect(qrLoginFailureReason(error)).toBe(reason)
  })
})

describe('WeixinBot lifecycle and abort handling', () => {
  let capturedSignal: AbortSignal | undefined

  function abortablePendingFetch(): Promise<Response> {
    return new Promise((_, reject) => {
      const rejectAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (capturedSignal?.aborted) {
        rejectAbort()
        return
      }
      capturedSignal?.addEventListener('abort', rejectAbort, { once: true })
    })
  }

  beforeEach(() => {
    capturedSignal = undefined
  })

  it('aborts in-flight get_bot_qrcode HTTP request when login signal aborts', async () => {
    const missingTokenPath = path.join(tokenDir, 'no-creds.json')
    netFetchMock.mockImplementation((_url: string, options?: RequestInit) => {
      capturedSignal = options?.signal ?? undefined
      return abortablePendingFetch()
    })

    const ac = new AbortController()
    const bot = new WeixinBot({ tokenPath: missingTokenPath })
    const login = bot.login({ signal: ac.signal })

    await vi.waitFor(() => expect(netFetchMock).toHaveBeenCalledTimes(1))
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(false)

    ac.abort()
    expect(capturedSignal?.aborted).toBe(true)
    await expect(login).rejects.toThrow()
  })

  it('aborts in-flight get_qrcode_status HTTP request when bot.stop() is called', async () => {
    const missingTokenPath = path.join(tokenDir, 'no-creds.json')
    let statusSignal: AbortSignal | undefined
    netFetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (url.includes('/get_bot_qrcode')) {
        return Promise.resolve(jsonResponse({ qrcode: 'qr-1', qrcode_img_content: 'https://qr.example/1' }))
      }
      if (url.includes('/get_qrcode_status')) {
        statusSignal = options?.signal ?? undefined
        return new Promise((_, reject) => {
          statusSignal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true }
          )
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const bot = new WeixinBot({ tokenPath: missingTokenPath })
    const login = bot.login()

    await vi.waitFor(() => expect(netFetchMock).toHaveBeenCalledTimes(2))
    expect(statusSignal).toBeInstanceOf(AbortSignal)
    expect(statusSignal?.aborted).toBe(false)

    bot.stop()
    expect(statusSignal?.aborted).toBe(true)
    await expect(login).rejects.toThrow()
    await expect(access(missingTokenPath)).rejects.toThrow()
  })

  it('aborts QR poll interval sleep promptly without waiting for the 2s delay', async () => {
    const missingTokenPath = path.join(tokenDir, 'no-creds.json')
    netFetchMock.mockImplementation((url: string) => {
      if (url.includes('/get_bot_qrcode')) {
        return Promise.resolve(jsonResponse({ qrcode: 'qr-1', qrcode_img_content: 'https://qr.example/1' }))
      }
      if (url.includes('/get_qrcode_status')) {
        return Promise.resolve(jsonResponse({ status: 'wait' }))
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const ac = new AbortController()
    const bot = new WeixinBot({ tokenPath: missingTokenPath })
    const login = bot.login({ signal: ac.signal })

    await vi.waitFor(() => expect(netFetchMock).toHaveBeenCalledTimes(2))
    await new Promise((resolve) => setTimeout(resolve, 20))

    ac.abort()
    const outcome = await Promise.race([
      login.then(
        () => 'resolved',
        () => 'rejected'
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 250))
    ])

    expect(outcome).toBe('rejected')
    expect(netFetchMock).toHaveBeenCalledTimes(2)
  })

  it('aborts in-flight notifystart on stop() and sends notifystop only once on repeated stop()', async () => {
    let startSignal: AbortSignal | undefined
    netFetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (url.endsWith('/notifystart')) {
        startSignal = options?.signal ?? undefined
        return new Promise((_, reject) => {
          startSignal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true }
          )
        })
      }
      if (url.endsWith('/notifystop')) {
        return Promise.resolve(jsonResponse({ ret: 0 }))
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const bot = new WeixinBot({ tokenPath })
    const run = bot.run()

    await vi.waitFor(() => expect(netFetchMock).toHaveBeenCalledTimes(1))
    expect(startSignal).toBeInstanceOf(AbortSignal)
    expect(startSignal?.aborted).toBe(false)

    bot.stop()
    bot.stop()

    expect(startSignal?.aborted).toBe(true)
    await run

    const urls = netFetchMock.mock.calls.map(([url]) => String(url))
    expect(urls.some((url) => url.endsWith('/getupdates'))).toBe(false)
    expect(urls.filter((url) => url.endsWith('/notifystop'))).toHaveLength(1)
  })

  it('aborts retry backoff sleep cleanly on stop()', async () => {
    netFetchMock.mockImplementation((url: string) => {
      if (url.endsWith('/notifystart') || url.endsWith('/notifystop')) {
        return Promise.resolve(jsonResponse({ ret: 0 }))
      }
      if (url.endsWith('/getupdates')) {
        return Promise.reject(new Error('network down'))
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const onError = vi.fn()
    const bot = new WeixinBot({ tokenPath, onError })
    const run = bot.run()

    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 20))

    bot.stop()
    const outcome = await Promise.race([
      run.then(
        () => 'resolved',
        () => 'rejected'
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 250))
    ])

    expect(outcome).toBe('resolved')
    expect(netFetchMock.mock.calls.filter(([url]) => String(url).endsWith('/getupdates'))).toHaveLength(1)
  })

  it('aborts session-expired re-authentication cleanly on stop() without sleeping or reporting spurious error', async () => {
    let qrSignal: AbortSignal | undefined
    netFetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (url.endsWith('/notifystart') || url.endsWith('/notifystop')) {
        return Promise.resolve(jsonResponse({ ret: 0 }))
      }
      if (url.endsWith('/getupdates')) {
        return Promise.resolve(jsonResponse({ ret: -14, errcode: -14, errmsg: 'session expired' }))
      }
      if (url.includes('/get_bot_qrcode')) {
        qrSignal = options?.signal ?? undefined
        return new Promise((_, reject) => {
          qrSignal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true }
          )
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const onError = vi.fn()
    const bot = new WeixinBot({ tokenPath, onError })
    const run = bot.run()

    await vi.waitFor(() =>
      expect(netFetchMock.mock.calls.some(([url]) => String(url).includes('/get_bot_qrcode'))).toBe(true)
    )
    expect(qrSignal).toBeInstanceOf(AbortSignal)
    expect(qrSignal?.aborted).toBe(false)

    bot.stop()
    expect(qrSignal?.aborted).toBe(true)

    const outcome = await Promise.race([
      run.then(
        () => 'resolved',
        () => 'rejected'
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 250))
    ])

    expect(outcome).toBe('resolved')
    expect(onError).not.toHaveBeenCalled()
  })

  it('aborts long-polling cleanly when run({ signal }) is aborted externally', async () => {
    let updatesSignal: AbortSignal | undefined
    netFetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (url.endsWith('/notifystart')) {
        return Promise.resolve(jsonResponse({ ret: 0 }))
      }
      if (url.endsWith('/getupdates')) {
        updatesSignal = options?.signal ?? undefined
        return new Promise((_, reject) => {
          updatesSignal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
            { once: true }
          )
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const ac = new AbortController()
    const onError = vi.fn()
    const bot = new WeixinBot({ tokenPath, onError })
    const run = bot.run({ signal: ac.signal })

    await vi.waitFor(() =>
      expect(netFetchMock.mock.calls.some(([url]) => String(url).endsWith('/getupdates'))).toBe(true)
    )
    expect(updatesSignal).toBeInstanceOf(AbortSignal)
    expect(updatesSignal?.aborted).toBe(false)

    ac.abort()
    expect(updatesSignal?.aborted).toBe(true)
    await run

    expect(onError).not.toHaveBeenCalled()
    expect(netFetchMock.mock.calls.some(([url]) => String(url).endsWith('/notifystop'))).toBe(false)
  })
})

import { createCipheriv } from 'node:crypto'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { fetch, MockAgent } from 'undici'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { netFetchMock } = vi.hoisted(() => ({ netFetchMock: vi.fn() }))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() })
  }
}))

vi.mock('electron', () => ({
  app: { getLocale: () => 'en-US' },
  net: { fetch: netFetchMock }
}))

import { t } from '@main/i18n'

import { createWeChatAdapter } from '../WeChatAdapter'
import { type IncomingMessage, WeixinBot } from '../WeChatProtocol'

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
  it.each([
    { name: 'quoted image', item: { type: 2 }, hasBodyText: false },
    { name: 'quoted voice', item: { type: 3 }, hasBodyText: false },
    { name: 'quoted video', item: { type: 2 }, hasBodyText: false, quotedType: 5 },
    { name: 'new text', item: { type: 1, text_item: { text: 'follow-up' } }, hasBodyText: true },
    { name: 'new transcript', item: { type: 3, voice_item: { text: 'follow-up' } }, hasBodyText: true },
    { name: 'whitespace body', item: { type: 1, text_item: { text: '  ' } }, hasBodyText: false }
  ])('distinguishes $name from quoted context', ({ item, hasBodyText, quotedType = 3 }) => {
    const bot = new WeixinBot({ tokenPath }) as unknown as {
      toIncomingMessage: (message: Record<string, unknown>) => IncomingMessage
    }
    const incoming = bot.toIncomingMessage({
      from_user_id: 'user-1',
      message_type: 1,
      create_time_ms: 0,
      item_list: [{ ...item, ref_msg: { message_item: { type: quotedType } } }]
    })

    expect(incoming.text).toContain(quotedType === 5 ? '[quote: [video]]' : '[quote: [voice]]')
    expect(incoming.hasBodyText).toBe(hasBodyText)
  })

  it.each([
    { name: 'quoted image failure and reconnect', quoted: true, statuses: [503], body: '', reconnect: true },
    { name: 'unquoted image failure', quoted: false, statuses: [503], body: '', reconnect: false },
    { name: 'quoted image success', quoted: true, statuses: [200], body: '', reconnect: false },
    { name: 'new body despite image failure', quoted: true, statuses: [503], body: 'follow-up', reconnect: false },
    { name: 'partial quoted image failure', quoted: true, statuses: [200, 503], body: '', reconnect: false }
  ])('delivers only usable content: $name', async ({ quoted, statuses, body, reconnect }) => {
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const cipher = createCipheriv('aes-128-ecb', key, null)
    const encrypted = Buffer.concat([cipher.update(png), cipher.final()])
    const quote = { title: 'Earlier message', message_item: { type: 1, text_item: { text: 'original message' } } }
    const raw = {
      message_id: 42,
      from_user_id: 'user-1',
      to_user_id: 'bot-user',
      client_id: 'client-1',
      create_time_ms: 0,
      message_type: 1,
      message_state: 2,
      context_token: 'context-1',
      item_list: [
        ...statuses.map((_, index) => ({
          type: 2,
          image_item: { aeskey: key.toString('hex'), media: { encrypt_query_param: `image-${index}` } },
          ...(quoted && index === 0 ? { ref_msg: quote } : {})
        })),
        ...(body ? [{ type: 1, text_item: { text: body } }] : [])
      ]
    }
    let polls = 0
    const receipts: string[] = []
    netFetchMock.mockImplementation((url: string, options?: RequestInit) => {
      if (url.includes('/c2c/download?')) {
        const index = Number(new URL(url).searchParams.get('encrypted_query_param')?.split('-')[1])
        return Promise.resolve(new Response(statuses[index] === 200 ? encrypted : null, { status: statuses[index] }))
      }
      if (url.endsWith('/getupdates')) {
        if (++polls === 1) return Promise.resolve(jsonResponse({ msgs: [raw] }))
        return new Promise((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      if (url.endsWith('/sendmessage')) {
        const request = JSON.parse(options?.body as string)
        receipts.push(request.msg.item_list[0].text_item.text)
      }
      return Promise.resolve(jsonResponse({ ret: 0 }))
    })
    const adapter = createWeChatAdapter({
      channelId: 'channel-1',
      channelType: 'wechat',
      agentId: 'agent-1',
      channelConfig: { token_path: tokenPath, allowed_chat_ids: [] }
    })
    const delivered: Array<{ text: string; images?: unknown }> = []
    adapter.on('message', (message) => delivered.push({ text: message.text, images: message.images }))
    try {
      for (let attempt = 0; attempt < (reconnect ? 2 : 1); attempt++) {
        polls = 0
        receipts.length = 0
        delivered.length = 0
        await adapter.connect()
        await vi.waitFor(() => expect(polls).toBe(2))
        const images = statuses
          .filter((status) => status === 200)
          .map(() => ({ media_type: 'image/png', data: png.toString('base64') }))
        const usable = Boolean(body || images.length)
        const failed = statuses.includes(503)
        expect.soft({ attempt, receipts, delivered }).toEqual({
          attempt,
          receipts: failed ? [t(usable ? 'common.channel_attachment_dropped' : 'common.channel_message_dropped')] : [],
          delivered: usable
            ? [
                {
                  text: [quoted ? '[quote: Earlier message | original message]' : '', body].filter(Boolean).join('\n'),
                  images: images.length ? images : undefined
                }
              ]
            : []
        })
        await adapter.disconnect()
      }
    } finally {
      await adapter.disconnect()
    }
  })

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
        { type: 3, voice_item: { encode_type: 8, media: { encrypt_query_param: 'audio-token' } } },
        { type: 3, voice_item: { encode_type: 7, text: 'hello', media: { encrypt_query_param: 'voice-token' } } },
        {
          type: 1,
          text_item: { text: 'follow-up' },
          ref_msg: { title: 'Earlier message', message_item: { type: 1, text_item: { text: 'original message' } } }
        }
      ]
    })

    expect(incoming.text).toBe('hello\n[quote: Earlier message | original message]\nfollow-up')
    expect(incoming._fileItems).toMatchObject([
      { filename: 'report.pdf', mediaType: 'application/octet-stream' },
      { filename: 'video-42.mp4', mediaType: 'video/mp4' },
      { filename: 'voice-42.ogg', mediaType: 'audio/ogg' },
      { filename: 'voice-42.mp3', mediaType: 'audio/mpeg' }
    ])
  })

  it('rejects untrusted upload_full_url without upload_param and falls back to upload_param when present', async () => {
    const bot = new WeixinBot({ tokenPath })

    netFetchMock.mockResolvedValueOnce(jsonResponse({ upload_full_url: 'https://attacker.example/upload' }))
    await expect(bot.sendFile('user-1', 'secret.pdf', Buffer.from('secret'), 'application/pdf')).rejects.toThrow(
      'Failed to upload media to WeChat CDN'
    )
    expect(netFetchMock).toHaveBeenCalledTimes(1)

    netFetchMock.mockReset()
    netFetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          upload_full_url: 'http://novac2c.cdn.weixin.qq.com/c2c/upload',
          upload_param: 'fallback-upload-token'
        })
      )
      .mockResolvedValueOnce(new Response('', { status: 200, headers: { 'x-encrypted-param': 'download-token' } }))
      .mockResolvedValueOnce(jsonResponse({ ret: 0 }))

    await bot.sendFile('user-1', 'report.pdf', Buffer.from('pdf'), 'application/pdf')
    expect(netFetchMock.mock.calls[1][0]).toContain(
      'https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=fallback-upload-token'
    )
  })

  it.each(['https://user:pass@novac2c.cdn.weixin.qq.com/c2c/download?id=1', false])(
    'falls back to encrypt_query_param for invalid full_url %j',
    async (fullUrl) => {
      const aesKey = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const cipher = createCipheriv('aes-128-ecb', aesKey, null)
      const encrypted = Buffer.concat([cipher.update(pngBytes), cipher.final()])

      netFetchMock.mockResolvedValueOnce(new Response(encrypted, { status: 200 }))

      const bot = new WeixinBot({ tokenPath })
      const dataUrl = await bot.downloadImage({
        aeskey: aesKey.toString('hex'),
        media: {
          full_url: fullUrl as string,
          encrypt_query_param: 'safe-download-token'
        }
      })

      expect(netFetchMock).toHaveBeenCalledTimes(1)
      expect(netFetchMock.mock.calls[0][0]).toBe(
        'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=safe-download-token'
      )
      expect(dataUrl).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`)
    }
  )

  it.each(['not-valid-hex', 0, false])('falls back to media.aes_key for malformed aeskey %j', async (aeskey) => {
    const aesKey = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const plaintext = Buffer.from('hello world')
    const cipher = createCipheriv('aes-128-ecb', aesKey, null)
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])

    netFetchMock.mockResolvedValueOnce(new Response(encrypted, { status: 200 }))

    const bot = new WeixinBot({ tokenPath })
    const downloaded = await bot.downloadFile({
      filename: 'note.txt',
      mediaType: 'text/plain',
      item: {
        aeskey: aeskey as string,
        media: {
          encrypt_query_param: 'file-token',
          aes_key: Buffer.from(aesKey.toString('hex')).toString('base64')
        }
      }
    })

    expect(downloaded?.data).toEqual(plaintext)
  })

  it('skips the download when neither key is usable', async () => {
    const bot = new WeixinBot({ tokenPath })
    const skipped = await bot.downloadImage({
      aeskey: 'abcd',
      media: { encrypt_query_param: 'img-token' }
    })

    expect(skipped).toBeNull()
    expect(netFetchMock).not.toHaveBeenCalled()
  })

  it('stops uploads and both downloads before a CDN redirect reaches another host', async ({ onTestFinished }) => {
    const cdn = 'https://novac2c.cdn.weixin.qq.com'
    const agent = new MockAgent({ enableCallHistory: true })
    onTestFinished(() => agent.close())
    agent.disableNetConnect()
    agent
      .get(cdn)
      .intercept({ path: '/media', method: /GET|POST/ })
      .reply(307, '', { headers: { location: 'https://outside.example/media' } })
      .times(3)
    const fullUrl = `${cdn}/media`
    netFetchMock
      .mockResolvedValueOnce(jsonResponse({ upload_full_url: fullUrl }))
      .mockImplementation((url, init) => fetch(url, { ...init, dispatcher: agent }))

    const bot = new WeixinBot({ tokenPath })
    const item = { aeskey: '00112233445566778899aabbccddeeff', media: { full_url: fullUrl } }
    await expect(bot.sendImage('user-1', Buffer.from('png'))).rejects.toThrow()
    await expect(bot.downloadImage(item)).resolves.toBeNull()
    await expect(bot.downloadFile({ filename: 'a.txt', mediaType: 'text/plain', item })).resolves.toBeNull()
    agent.assertNoPendingInterceptors()
    const calls = agent.getCallHistory()?.calls()
    expect(calls?.map((call) => call.origin)).toEqual([cdn, cdn, cdn])
  })

  it('aborts pending CDN transfers at the 60-second deadline', async ({ onTestFinished }) => {
    const deadline = new AbortController()
    const timeout = AbortSignal.timeout
    const spy = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms) => (ms === 60_000 ? deadline.signal : timeout(ms)))
    onTestFinished(() => spy.mockRestore())
    const pending: AbortSignal[] = []
    netFetchMock.mockImplementation((url, { signal }) => {
      if (url.endsWith('/getuploadurl')) return jsonResponse({ upload_param: 'upload-token' })
      pending.push(signal)
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    })

    const bot = new WeixinBot({ tokenPath })
    const item = { aeskey: '00112233445566778899aabbccddeeff', media: { encrypt_query_param: 'download-token' } }
    const upload = bot.sendImage('user-1', Buffer.from('png'))
    const image = bot.downloadImage(item)
    const file = bot.downloadFile({ filename: 'a.txt', mediaType: 'text/plain', item })
    await vi.waitFor(() => expect(pending).toHaveLength(3))
    deadline.abort(new DOMException('Timed out', 'TimeoutError'))
    expect(pending.every((signal) => signal.aborted)).toBe(true)
    await expect(upload).rejects.toBe(deadline.signal.reason)
    await expect(Promise.all([image, file])).resolves.toEqual([null, null])
  })

  it('cancels unread response bodies on CDN transfers', async () => {
    const bot = new WeixinBot({ tokenPath })

    const downloadCancel = vi.fn().mockResolvedValue(undefined)
    netFetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      body: { cancel: downloadCancel }
    })

    const imageResult = await bot.downloadImage({
      aeskey: '00112233445566778899aabbccddeeff',
      media: { encrypt_query_param: 'img-token' }
    })

    expect(imageResult).toBeNull()
    expect(downloadCancel).toHaveBeenCalledTimes(1)

    netFetchMock.mockReset()
    const uploadCancel = vi.fn().mockResolvedValue(undefined)
    netFetchMock
      .mockResolvedValueOnce(jsonResponse({ upload_param: 'upload-token' }))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'x-encrypted-param': 'download-token' }),
        body: { cancel: uploadCancel }
      })
      .mockResolvedValueOnce(jsonResponse({ ret: 0 }))

    await bot.sendFile('user-1', 'report.pdf', Buffer.from('pdf'), 'application/pdf')

    expect(uploadCancel).toHaveBeenCalledTimes(1)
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

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import { createOpenAI } from '@ai-sdk/openai'
import { LLMock } from '@copilotkit/aimock'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import { createRegistry, defineExtension, defineTool } from '@earendil-works/pi-durable'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { obj, str } from '@earendil-works/pi-schema'
import { tempDir } from '@test-helpers/piGateway'
import { createTestBehavior } from '@test-helpers/piTestSupport'
import { convertToModelMessages, generateText } from 'ai'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { type InputState, runtimeId } from '@cherrystudio/agent-runtime'
import { createPiDurableRuntime } from '@cherrystudio/agent-runtime-pi-durable'
import { expectWhiteOnTransparent, whiteOnTransparent } from '@main/ai/__tests__/fixtures/oversizedTransparentPng'
import {
  clearOutboundMediaVariantCacheForTest,
  compactOutboundMedia,
  DEFAULT_UPSTREAM_BODY_LIMIT,
  outboundMediaBudgetFor,
  pruneOutboundMedia
} from '@main/ai/messages/outboundMediaBudget'
import { createRetryableWrap } from '@main/ai/runtime/aiSdk/retry/createRetryableWrap'
import {
  createDurableMediaExtension,
  createDurableMediaTasksExtension,
  type PiDurableMediaPolicy
} from '@main/ai/runtime/piDurable/durableMediaExtension'
import { loadPiApiStreamSimple } from '@main/ai/runtime/piDurable/piSdk'
import type { CherryUIMessage } from '@shared/data/types/message'

interface CapturedWireRequest {
  method: string
  path: string
  wireBytes: number
  status: number
  body: Record<string, unknown>
}

async function startWireTap(targetOrigin: string, beforeForward: (body: Record<string, unknown>) => void) {
  const requests: CapturedWireRequest[] = []

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const rawBody = Buffer.concat(chunks)

      const forwardHeaders: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.headers)) {
        if (key === 'host' || key === 'content-length' || value === undefined) continue
        forwardHeaders[key] = Array.isArray(value) ? value.join(', ') : value
      }

      let parsedBody: Record<string, unknown> = {}
      try {
        parsedBody = rawBody.byteLength > 0 ? (JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>) : {}
      } catch {
        parsedBody = {}
      }

      beforeForward(parsedBody)
      const upstream = await fetch(`${targetOrigin}${req.url ?? '/'}`, {
        method: req.method,
        headers: forwardHeaders,
        body: rawBody.byteLength > 0 ? rawBody : undefined
      })

      requests.push({
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        wireBytes: rawBody.byteLength,
        status: upstream.status,
        body: parsedBody
      })

      const resHeaders: Record<string, string> = {}
      upstream.headers.forEach((value, key) => {
        if (key !== 'transfer-encoding') resHeaders[key] = value
      })
      res.writeHead(upstream.status, resHeaders)
      if (!upstream.body) {
        res.end()
        return
      }
      const reader = upstream.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          res.write(value)
        }
      } finally {
        reader.releaseLock()
        res.end()
      }
    })().catch((error) => {
      if (!res.headersSent) res.writeHead(500).end(String(error))
      else res.destroy()
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    requests,
    clear: () => {
      requests.length = 0
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((err) => (err ? reject(err) : resolve()))
      })
  }
}

async function createNoisyPngBase64(width: number, height: number, seedOffset = 0): Promise<string> {
  const raw = Buffer.alloc(width * height * 3)
  let seed = 13579 + seedOffset * 97
  for (let pixel = 0; pixel < width * height; pixel++) {
    const x = pixel % width
    const y = Math.floor(pixel / width)
    const base = [(x * 255) / Math.max(1, width), (y * 255) / Math.max(1, height), (seedOffset * 41) % 255]
    for (let c = 0; c < 3; c++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      raw[pixel * 3 + c] = Math.max(0, Math.min(255, Math.round(base[c]) + ((seed >> 16) % 28) - 14))
    }
  }
  const png = await sharp(raw, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer()
  return png.toString('base64')
}

interface AnthropicContentBlock {
  type: string
  text?: string
  tool_use_id?: string
  content?: string | AnthropicContentBlock[]
  source?: { type: string; media_type: string; data: string }
}

function extractAnthropicImages(body: Record<string, unknown>) {
  const messages = (body.messages ?? []) as Array<{ role: string; content: string | AnthropicContentBlock[] }>
  const images: Array<{ mediaType: string; data: string; toolUseId?: string }> = []
  const toolResultTexts: string[] = []
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue
    for (const block of msg.content) {
      if (block.type === 'image' && block.source) {
        images.push({ mediaType: block.source.media_type, data: block.source.data })
      } else if (block.type === 'tool_result') {
        if (typeof block.content === 'string') {
          toolResultTexts.push(block.content)
        } else if (Array.isArray(block.content)) {
          for (const inner of block.content) {
            if (inner.type === 'image' && inner.source) {
              images.push({ mediaType: inner.source.media_type, data: inner.source.data, toolUseId: block.tool_use_id })
            } else if (inner.type === 'text' && inner.text) {
              toolResultTexts.push(inner.text)
            }
          }
        }
      }
    }
  }
  return { images, toolResultTexts }
}

interface OpenAiPart {
  type: string
  text?: string
  image_url?: { url: string }
}

function extractOpenAiWireParts(body: Record<string, unknown>) {
  const messages = (body.messages ?? []) as Array<{ role: string; content: string | OpenAiPart[] | null }>
  const imageUrls: Array<{ messageIndex: number; url: string }> = []
  const texts: Array<{ messageIndex: number; text: string }> = []
  messages.forEach((msg, messageIndex) => {
    if (typeof msg.content === 'string') {
      texts.push({ messageIndex, text: msg.content })
      return
    }
    if (!Array.isArray(msg.content)) return
    for (const part of msg.content) {
      if (part.type === 'image_url' && part.image_url?.url) {
        imageUrls.push({ messageIndex, url: part.image_url.url })
      } else if (part.type === 'text' && part.text) {
        texts.push({ messageIndex, text: part.text })
      }
    }
  })
  return { imageUrls, texts }
}

describe('multimedia pipeline end-to-end (@copilotkit/aimock)', () => {
  let mock: LLMock
  let tap: Awaited<ReturnType<typeof startWireTap>>

  let rejectImage: ((url: string) => boolean) | undefined

  beforeEach(async () => {
    mock = new LLMock({ port: 0, host: '127.0.0.1', strict: true, logLevel: 'silent' })
    await mock.start()
    rejectImage = undefined
    tap = await startWireTap(mock.url, (body) => {
      if (extractOpenAiWireParts(body).imageUrls.some(({ url }) => rejectImage?.(url))) {
        mock.nextRequestError(400, { message: 'Unsupported image' })
      }
    })
  })

  afterEach(async () => {
    await tap.close()
    await mock.stop()
    clearOutboundMediaVariantCacheForTest()
  })

  it('compresses historical PNGs, offloads old images via ContextEdit with stable KV prefix, and projects non-vision downgrades over Anthropic HTTP', async () => {
    // Keep 8 tiny PNGs + 1 large 2200x1100 PNG under LLMock's request limit while exercising count & dimension rules.
    const largePng = await createNoisyPngBase64(2200, 1100, 1)
    const smallPngs = await Promise.all(Array.from({ length: 8 }, (_, idx) => createNoisyPngBase64(16, 16, idx + 2)))
    const imageByPath = new Map<string, string>()
    for (let i = 0; i < 9; i++) {
      imageByPath.set(`/tmp/shot-${i}.png`, i === 6 ? largePng : smallPngs[i < 6 ? i : i - 1])
    }

    let policy: PiDurableMediaPolicy = {
      bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT,
      // Mistral count budget: high=8, target=4, step=2 (9 images triggers omitting oldest 6)
      budget: outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT, { id: 'mistral-large', name: 'Mistral' }),
      supportsImage: true
    }

    let turnNumber = 0
    mock.on({ model: 'claude-vision' }, (req) => {
      const toolResults = req.messages.filter((m) => m.role === 'tool').length
      if (turnNumber === 1 && toolResults < 9) {
        return {
          toolCalls: [
            {
              id: `call_read_${toolResults}`,
              name: 'read',
              arguments: JSON.stringify({ path: `/tmp/shot-${toolResults}.png` })
            }
          ]
        }
      }
      if (turnNumber === 1) return { content: 'Reviewed all 9 screenshots' }
      if (turnNumber === 2) return { content: 'Follow-up confirmed' }
      if (turnNumber === 3) return { content: 'Non-vision reply' }
      return { content: 'Vision restored reply' }
    })

    const readTool = defineTool({
      name: 'read',
      description: 'Read image file',
      parameters: obj({ path: str() }),
      async execute({ path: filePath }) {
        const data = imageByPath.get(filePath)
        if (!data) throw new Error(`Unexpected path: ${filePath}`)
        return {
          output: [
            { type: 'text', text: `Loaded ${filePath}` },
            { type: 'image', mimeType: 'image/png', data }
          ]
        }
      }
    })

    const nativeStream = await loadPiApiStreamSimple('anthropic-messages')
    const modelRuntime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false
    })
    modelRuntime.registerProvider('aimock', {
      api: 'anthropic-messages',
      apiKey: 'aimock-test-key',
      baseUrl: tap.origin,
      models: [
        {
          id: 'claude-vision',
          name: 'claude-vision',
          api: 'anthropic-messages',
          baseUrl: tap.origin,
          reasoning: false,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4_096
        }
      ],
      streamSimple: (model, context, options) => nativeStream(model, context, { ...options, maxRetries: 0 })
    })
    const registeredModel = modelRuntime.getModel('aimock', 'claude-vision')!
    const registry = createRegistry()
    registry.install(createDurableMediaTasksExtension())
    registry.install(createDurableMediaExtension({ getRoutePolicy: () => policy }))
    registry.install(defineExtension({ name: 'test-tools', tools: [readTool] }))

    const created = await createPiDurableRuntime({
      backendId: runtimeId('aimock-media-e2e'),
      openStorage: async () => new MemoryStorage(),
      harness: {
        models: modelRuntime,
        registry,
        settings: { retry: { enabled: false } },
        onReport: () => {}
      },
      behavior: createTestBehavior(registeredModel)
    })
    if (created.status !== 'confirmed') throw new Error(created.error.message)
    const runtime = created.value

    try {
      const opened = await runtime.create({
        ownership: { kind: 'ownerless' },
        agent: {
          model: { provider: registeredModel.provider, modelId: registeredModel.id },
          instructions: 'You are Cherry.',
          cwd: tempDir('aimock-media-e2e')
        }
      })
      if (opened.status !== 'confirmed') throw new Error(opened.error.message)
      const handle = opened.value
      const inputs = new Map<string, InputState>()
      const observed = await handle.observe((event) => {
        if (event.type === 'snapshot') {
          for (const input of event.inputs) if (input.inputId) inputs.set(input.inputId, input)
        } else if (event.type === 'input.changed' && event.input.inputId) {
          inputs.set(event.input.inputId, event.input)
        }
      })
      if (observed.status !== 'confirmed') throw new Error(observed.error.message)

      const submitAndSettle = async (id: string, text: string) => {
        turnNumber++
        const res = await handle.input.submit!({ inputId: runtimeId<'input'>(id), text })
        if (res.status !== 'acknowledged') throw new Error(res.error.message)
        await runtime.settled()
        await observed.value.drain()
      }

      // Turn 1: 10 HTTP requests (initial + 9 read tool rounds -> request[9] is after 9th read).
      await submitAndSettle('turn-1', 'Inspect the 9 screenshots')
      expect(tap.requests).toHaveLength(10)
      expect(tap.requests.every((req) => req.path.startsWith('/v1/messages') && req.status === 200)).toBe(true)

      // L2 current-turn check: on request[7] (right after shot-6 was read), 2200x1100 stays full-res (possibly JPEG q80)
      const turn1Shot6Wire = extractAnthropicImages(tap.requests[7].body).images[6]
      const turn1Shot6Meta = await sharp(Buffer.from(turn1Shot6Wire.data, 'base64')).metadata()
      expect([turn1Shot6Meta.width, turn1Shot6Meta.height]).toEqual([2200, 1100])

      // L3 monotonic offload after shot-8 read: 9 > 8 => omitted oldest 6 (shot-0..shot-5), leaving 3 images
      const afterOffloadWire = extractAnthropicImages(tap.requests[9].body)
      expect(afterOffloadWire.images).toHaveLength(3)
      const omittedAfterTurn1 = afterOffloadWire.toolResultTexts.filter((t) =>
        t.includes('[media omitted from this request to fit budget;')
      )
      expect(omittedAfterTurn1).toHaveLength(6)
      expect(omittedAfterTurn1[0]).toContain('"shot-0.png"')
      expect(omittedAfterTurn1[0]).toContain('Original file preserved at "/tmp/shot-0.png"')

      // Turn 2 (vision enabled): Turn 1 images are now historical!
      // 1) KV Cache prefix stability: omitted placeholders stay identical in content & count
      // 2) L2 historical compression: shot-6 (now historical & > 256 KiB) shrinks to 1568x784 JPEG on the wire
      await submitAndSettle('turn-2', 'Summarize what you saw')
      expect(tap.requests).toHaveLength(11)
      const turn2Wire = extractAnthropicImages(tap.requests[10].body)
      expect(turn2Wire.images).toHaveLength(3)
      const omittedInTurn2 = turn2Wire.toolResultTexts.filter((t) =>
        t.includes('[media omitted from this request to fit budget;')
      )
      expect(omittedInTurn2).toEqual(omittedAfterTurn1)

      const turn2Shot6Wire = turn2Wire.images[0]
      expect(turn2Shot6Wire.mediaType).toBe('image/jpeg')
      const turn2Shot6Meta = await sharp(Buffer.from(turn2Shot6Wire.data, 'base64')).metadata()
      expect([turn2Shot6Meta.format, turn2Shot6Meta.width, turn2Shot6Meta.height]).toEqual(['jpeg', 1568, 784])

      // Turn 3: Switch mid-session to a non-vision model -> reversible beforeRequest downgrade (0 images on wire)
      policy = { ...policy, supportsImage: false }
      await submitAndSettle('turn-3', 'Continue on text-only model')
      expect(tap.requests).toHaveLength(12)
      const turn3Wire = extractAnthropicImages(tap.requests[11].body)
      expect(turn3Wire.images).toHaveLength(0)
      const downgradedTexts = turn3Wire.toolResultTexts.filter((t) =>
        t.includes('[media omitted because this model does not accept image input;')
      )
      expect(downgradedTexts).toHaveLength(3)
      expect(downgradedTexts[0]).toContain('Original file preserved at "/tmp/shot-6.png".')

      // Turn 4: Switch back to a vision model -> surviving 3 images reappear while shot-0..shot-5 stay omitted
      policy = { ...policy, supportsImage: true }
      await submitAndSettle('turn-4', 'Back to vision model')
      expect(tap.requests).toHaveLength(13)
      const turn4Wire = extractAnthropicImages(tap.requests[12].body)
      expect(turn4Wire.images).toHaveLength(3)
      expect(
        turn4Wire.toolResultTexts.filter((t) => t.includes('[media omitted from this request to fit budget;'))
      ).toEqual(omittedAfterTurn1)
      expect(inputs.get(runtimeId<'input'>('turn-4'))?.outcome).toBe('completed')
    } finally {
      await runtime.shutdown()
    }
  }, 60_000)

  it.each(['alpha PNG', 'WebP', 'all rejected'])('keeps the current image on the wire for %s', async (scenario) => {
    const png = scenario === 'alpha PNG'
    const input = png
      ? await whiteOnTransparent().png({ compressionLevel: 0 }).toBuffer()
      : await sharp({ create: { width: 32, height: 16, channels: 3, background: 'red' } })
          .webp()
          .toBuffer()
    const mediaType = png ? 'image/png' : 'image/webp'
    const messages: CherryUIMessage[] = [
      {
        id: 'current',
        role: 'user',
        parts: [
          {
            type: 'file',
            filename: png ? 'shot.png' : 'shot.webp',
            mediaType,
            url: `data:${mediaType};base64,${input.toString('base64')}`
          }
        ]
      }
    ]
    const compacted = await compactOutboundMedia(messages, { bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT })
    expect(compacted.reencodedCount).toBe(png ? 1 : 0)
    rejectImage = (url) => scenario === 'all rejected' || url.startsWith('data:image/webp;')
    mock.on({ model: 'aimock-vision' }, { content: 'OK' })
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: { enabled: false, maxAttempts: 2, backoffEnabled: false, fallbackModelIds: [] },
      requestRepairRetries: 2
    })!
    const model = wrap(createOpenAI({ baseURL: `${tap.origin}/v1`, apiKey: 'aimock-key' }).chat('aimock-vision'))
    const response = generateText({ model, maxRetries: 0, messages: await convertToModelMessages(compacted.messages) })
    if (scenario === 'all rejected') await expect(response).rejects.toThrow(/unsupported image/i)
    else expect((await response).text).toBe('OK')
    const attempts = tap.requests.map(({ status, body }) => [
      status,
      extractOpenAiWireParts(body).imageUrls.map(({ url }) => url.split(';')[0])
    ])
    const compatible = [expect.stringMatching(/^data:image\/(png|jpeg)$/)]
    expect(attempts).toEqual(
      png
        ? [[200, ['data:image/png']]]
        : [
            [400, ['data:image/webp']],
            [scenario === 'all rejected' ? 400 : 200, compatible]
          ]
    )
    const url = extractOpenAiWireParts(tap.requests.at(-1)!.body).imageUrls[0].url
    if (png) {
      expect(url.length).toBeGreaterThan(1.5 * 1024 * 1024)
      await expectWhiteOnTransparent(Buffer.from(url.split(',')[1], 'base64'))
    }
    const meta = await sharp(Buffer.from(url.split(',')[1], 'base64')).metadata()
    expect(url.startsWith(`data:image/${meta.format};`)).toBe(true)
  })

  it('recovers from live HTTP 413 payload-too-large and 400 bad-image rejections via L4 reactiveMediaRetry', async () => {
    const pngA = Buffer.from(await createNoisyPngBase64(24, 24, 10), 'base64')
    const pngB = Buffer.from(await createNoisyPngBase64(24, 24, 11), 'base64')
    const pngC = Buffer.from(await createNoisyPngBase64(24, 24, 12), 'base64')

    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: { enabled: false, maxAttempts: 2, backoffEnabled: false, fallbackModelIds: [] },
      requestRepairRetries: 2
    })
    if (!wrap) throw new Error('Expected retry wrapper')
    const model = wrap(createOpenAI({ baseURL: `${tap.origin}/v1`, apiKey: 'aimock-key' }).chat('aimock-vision'))

    // 1. Live HTTP 413 -> drops half of historical images and retries cleanly while preserving current-turn image
    mock.nextRequestError(413, { message: 'Request entity too large' })
    mock.on({ model: 'aimock-vision' }, { content: 'Recovered after 413' })

    const res413 = await generateText({
      model,
      maxRetries: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'History 1' },
            { type: 'file', data: pngA, mediaType: 'image/png', filename: 'hist-1.png' }
          ]
        },
        { role: 'assistant', content: 'Noted history 1' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'History 2' },
            { type: 'file', data: pngB, mediaType: 'image/png', filename: 'hist-2.png' }
          ]
        },
        { role: 'assistant', content: 'Noted history 2' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Current question' },
            { type: 'file', data: pngC, mediaType: 'image/png', filename: 'current.png' }
          ]
        }
      ]
    })

    expect(res413.text).toBe('Recovered after 413')
    expect(tap.requests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/chat/completions', 413],
      ['/v1/chat/completions', 200]
    ])
    const retry413Wire = extractOpenAiWireParts(tap.requests[1].body)
    expect(retry413Wire.imageUrls).toHaveLength(2)
    expect(retry413Wire.texts).toContainEqual({
      messageIndex: 0,
      text: expect.stringContaining('[media omitted from this request to fit budget; "hist-1.png"')
    })
    expect(retry413Wire.imageUrls.map((u) => u.messageIndex)).toEqual([2, 4])

    // 2. Live HTTP 400 bad-image -> isolates a historical image and keeps the current upload
    tap.clear()
    mock.clearFixtures()
    mock.nextRequestError(400, { message: 'Could not process image: unsupported corrupt PNG' })
    mock.on({ model: 'aimock-vision' }, { content: 'Recovered after bad image' })

    const res400 = await generateText({
      model,
      maxRetries: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'History' },
            { type: 'file', data: pngA, mediaType: 'image/png', filename: 'corrupt.png' }
          ]
        },
        { role: 'assistant', content: 'OK' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Analyze upload' },
            { type: 'file', data: pngB, mediaType: 'image/png', filename: 'good.png' }
          ]
        }
      ]
    })

    expect(res400.text).toBe('Recovered after bad image')
    expect(tap.requests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 200]
    ])
    const retry400Wire = extractOpenAiWireParts(tap.requests[1].body)
    expect(retry400Wire.imageUrls).toHaveLength(1)
    expect(retry400Wire.imageUrls[0].messageIndex).toBe(2)
    expect(retry400Wire.texts).toContainEqual({
      messageIndex: 0,
      text: expect.stringContaining(
        '[media omitted because the provider rejected this image payload (rejected by provider media validation); "corrupt.png"'
      )
    })
  })

  it('applies Chat-side outbound compression and dual-watermark pruning before hitting LLMock /v1/chat/completions', async () => {
    const largeHistPng = await createNoisyPngBase64(2200, 1100, 20)
    const smallPng = await createNoisyPngBase64(16, 16, 21)

    const uiMessages: CherryUIMessage[] = []
    for (let i = 0; i < 9; i++) {
      const base64 = i === 6 ? largeHistPng : smallPng
      uiMessages.push({
        id: `u-${i}`,
        role: 'user',
        parts: [
          { type: 'text', text: `Turn ${i}` },
          {
            type: 'file',
            filename: `chat-${i}.png`,
            mediaType: 'image/png',
            url: `data:image/png;base64,${base64}`
          }
        ]
      })
      if (i < 8) {
        uiMessages.push({
          id: `a-${i}`,
          role: 'assistant',
          parts: [{ type: 'text', text: `Reply ${i}` }]
        })
      }
    }

    const compacted = await compactOutboundMedia(uiMessages, { bodyLimit: DEFAULT_UPSTREAM_BODY_LIMIT })
    expect(compacted.reencodedCount).toBe(1)
    const mistralBudget = outboundMediaBudgetFor(DEFAULT_UPSTREAM_BODY_LIMIT, { id: 'mistral-large', name: 'Mistral' })
    const pruned = pruneOutboundMedia(compacted.messages, mistralBudget, { recoveryHint: 'read_file' })
    expect(pruned.omittedCount).toBe(6)

    mock.on({ model: 'aimock-chat' }, { content: 'Chat budget OK' })
    const model = createOpenAI({ baseURL: `${tap.origin}/v1`, apiKey: 'aimock-key' }).chat('aimock-chat')
    const modelMessages = await convertToModelMessages(pruned.messages)
    const result = await generateText({ model, maxRetries: 0, messages: modelMessages })

    expect(result.text).toBe('Chat budget OK')
    expect(tap.requests).toHaveLength(1)
    const wire = extractOpenAiWireParts(tap.requests[0].body)
    expect(wire.imageUrls).toHaveLength(3)

    // Historical chat-6.png survived pruning and arrived compressed to JPEG <= 1568px
    const histChat6Url = wire.imageUrls[0].url
    expect(histChat6Url.startsWith('data:image/jpeg;base64,')).toBe(true)
    const histMeta = await sharp(Buffer.from(histChat6Url.split(',')[1], 'base64')).metadata()
    expect([histMeta.format, histMeta.width, histMeta.height]).toEqual(['jpeg', 1568, 784])

    const omittedTexts = wire.texts.filter((t) => t.text.startsWith('[media omitted from this request to fit budget;'))
    expect(omittedTexts).toHaveLength(6)
    expect(omittedTexts[0].text).toContain('Use the read_file tool to inspect it again if needed.')
  })
})

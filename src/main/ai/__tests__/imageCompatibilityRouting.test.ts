import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { APICallError } from 'ai'
import sharp from 'sharp'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

const { files, meta, getByProviderId, getByKey, buildAgentParamsMock } = vi.hoisted(() => ({
  files: new Map<string, { content: Buffer; mime: string }>(),
  meta: new Map<string, { ext: string }>(),
  getByProviderId: vi.fn(),
  getByKey: vi.fn(),
  buildAgentParamsMock: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }
}))
vi.mock('@application', () => ({
  application: {
    get: () => ({
      read: async (id: string) => {
        const entry = files.get(id)
        if (!entry) throw new Error(`missing entry ${id}`)
        return { content: entry.content.toString('base64'), mime: entry.mime }
      },
      getById: async (id: string) => meta.get(id) ?? { ext: '' }
    })
  }
}))
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { getByProviderId: (...args: unknown[]) => getByProviderId(...args) }
}))
vi.mock('@main/data/services/ModelService', () => ({
  modelService: { getByKey: (...args: unknown[]) => getByKey(...args) }
}))
vi.mock('../runtime/aiSdk/params/buildAgentParams', () => ({
  buildAgentParams: (...args: unknown[]) => buildAgentParamsMock(...args)
}))
vi.mock('@cherrystudio/ai-core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveLanguageModel: async (_providerId: string, settings: { modelFactory: () => unknown }) =>
    settings.modelFactory()
}))

import { resolveRequiredNativeFileSupport } from '../AiService'
import { prepareChatMessages } from '../messages/attachmentRouting'
import { toModelMessages } from '../messages/messageRules'
import { compactOutboundMedia } from '../messages/outboundMediaBudget'
import { createDashScopeProvider } from '../provider/custom/dashscope/dashscopeProvider'
import { resolveNativeFileSupport } from '../runtime/aiSdk/params/nativeFileSupport'
import { buildFallbackModels } from '../runtime/aiSdk/retry/buildFallbackModels'
import { createRetryableWrap } from '../runtime/aiSdk/retry/createRetryableWrap'
import { makeModel, makeProvider } from './fixtures'

function makeBmpBuffer(width: number, height: number): Buffer {
  const rowStride = Math.ceil((width * 3) / 4) * 4
  const pixelSize = rowStride * height
  const buf = Buffer.alloc(54 + pixelSize)
  buf.write('BM', 0, 'ascii')
  buf.writeUInt32LE(54 + pixelSize, 2)
  buf.writeUInt32LE(54, 10)
  buf.writeUInt32LE(40, 14)
  buf.writeInt32LE(width, 18)
  buf.writeInt32LE(height, 22)
  buf.writeUInt16LE(1, 26)
  buf.writeUInt16LE(24, 28)
  buf.writeUInt32LE(pixelSize, 34)
  return buf
}

function makeFakeHeicBuffer(): Buffer {
  // Valid ISO BMFF ftyp box identifying HEIC brand without sharp decoder support.
  const ftyp = Buffer.from('000000186674797068656963000000006d69663168656963', 'hex')
  return Buffer.concat([ftyp, Buffer.alloc(64, 1)])
}

function makeFakeHeifBuffer(): Buffer {
  // Valid ISO BMFF ftyp box identifying generic HEIF (mif1) brand without sharp decoder support.
  const ftyp = Buffer.from('00000018667479706d696631000000006d6966316d696631', 'hex')
  return Buffer.concat([ftyp, Buffer.alloc(64, 2)])
}

function managedPart(fileEntryId: string, filename: string, mediaType: string) {
  return {
    type: 'file' as const,
    filename,
    mediaType,
    url: `cherry-file://${fileEntryId}`,
    providerMetadata: { cherry: { fileEntryId } }
  }
}

function stripDataUrlPrefix(value: unknown): string {
  const s = String(value)
  const idx = s.indexOf(';base64,')
  return s.startsWith('data:') && idx !== -1 ? s.slice(idx + 8) : s
}

function toLanguageModelPrompt(modelMessages: Awaited<ReturnType<typeof toModelMessages>>) {
  return modelMessages.map((m) => ({
    role: m.role as 'user',
    content: Array.isArray(m.content)
      ? m.content.map((part) =>
          part.type === 'image'
            ? {
                type: 'file' as const,
                data: stripDataUrlPrefix(part.image),
                mediaType: part.mediaType ?? 'image/png'
              }
            : part.type === 'file'
              ? { type: 'file' as const, data: stripDataUrlPrefix(part.data), mediaType: part.mediaType }
              : { type: 'text' as const, text: (part as { text: string }).text }
        )
      : [{ type: 'text' as const, text: String(m.content) }]
  }))
}

describe('managed image provider-boundary compatibility', () => {
  let avifBytes: Buffer
  let bmpBytes: Buffer
  let heicBytes: Buffer
  let heifBytes: Buffer

  beforeAll(async () => {
    avifBytes = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 20, g: 110, b: 220, alpha: 1 } }
    })
      .avif()
      .toBuffer()
    bmpBytes = makeBmpBuffer(512, 512)
    heicBytes = makeFakeHeicBuffer()
    heifBytes = makeFakeHeifBuffer()

    files.set('bmp-entry', { content: bmpBytes, mime: 'image/bmp' })
    meta.set('bmp-entry', { ext: 'bmp' })
    files.set('avif-entry', { content: avifBytes, mime: 'image/avif' })
    meta.set('avif-entry', { ext: 'avif' })
    files.set('heic-entry', { content: heicBytes, mime: 'image/heic' })
    meta.set('heic-entry', { ext: 'heic' })
    files.set('heif-entry', { content: heifBytes, mime: 'image/heif' })
    meta.set('heif-entry', { ext: 'heif' })
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('delivers managed 512x512 BMP unchanged to DashScope Qwen-VL', async () => {
    const provider = makeProvider({ id: 'dashscope' })
    const model = makeModel({
      id: 'dashscope::qwen3-vl-plus',
      providerId: 'dashscope',
      apiModelId: 'qwen3-vl-plus',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    const nativeSupport = resolveNativeFileSupport(provider, model, {
      aiSdkProviderId: 'dashscope',
      runtimeProviderId: 'dashscope',
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })

    const prepared = await prepareChatMessages(
      [
        {
          id: 'u-bmp',
          role: 'user',
          parts: [managedPart('bmp-entry', 'diagram.bmp', 'image/bmp')]
        }
      ] as Parameters<typeof prepareChatMessages>[0],
      {
        attachments: [{ fileEntryId: 'bmp-entry', handle: 'diagram.bmp', displayName: 'diagram.bmp' }],
        nativeSupport,
        isToolCapable: false
      }
    )
    const promptMessages = await toModelMessages(prepared)

    let capturedBody: Record<string, unknown> | undefined
    const dashscopeSdk = createDashScopeProvider({
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(init?.body as string)
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
    })
    const { stream } = await dashscopeSdk.languageModel('qwen3-vl-plus').doStream({
      prompt: toLanguageModelPrompt(promptMessages)
    })
    await stream.cancel()

    expect(capturedBody).toBeDefined()
    const sentContent = (capturedBody!.messages as Array<{ content: unknown[] }>)[0].content
    expect(sentContent).toContainEqual({
      type: 'image_url',
      image_url: { url: `data:image/bmp;base64,${bmpBytes.toString('base64')}` }
    })
  })

  it('transcodes managed AVIF to image/png before Anthropic message serialization', async () => {
    const provider = makeProvider({ id: 'anthropic' })
    const model = makeModel({
      id: 'anthropic::claude-sonnet-4-5',
      providerId: 'anthropic',
      apiModelId: 'claude-sonnet-4-5',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    const nativeSupport = resolveNativeFileSupport(provider, model, {
      aiSdkProviderId: 'anthropic',
      runtimeProviderId: 'anthropic',
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    })

    const prepared = await prepareChatMessages(
      [
        {
          id: 'u-avif',
          role: 'user',
          parts: [managedPart('avif-entry', 'photo.avif', 'image/avif')]
        }
      ] as Parameters<typeof prepareChatMessages>[0],
      {
        attachments: [{ fileEntryId: 'avif-entry', handle: 'photo.avif', displayName: 'photo.avif' }],
        nativeSupport,
        isToolCapable: false
      }
    )
    const compacted = await compactOutboundMedia(prepared, { bodyLimit: 25 * 1024 * 1024 })
    const modelMessages = await toModelMessages(compacted.messages)

    let capturedBody: Record<string, unknown> | undefined
    const anthropicSdk = createAnthropic({
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(init?.body as string)
        return new Response(
          JSON.stringify({
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 }
          }),
          { headers: { 'content-type': 'application/json' } }
        )
      }
    })
    await anthropicSdk.messages('claude-sonnet-4-5').doGenerate({
      prompt: toLanguageModelPrompt(modelMessages)
    })

    expect(capturedBody).toBeDefined()
    const sentParts = (capturedBody!.messages as Array<{ content: unknown[] }>)[0].content
    expect(sentParts).toContainEqual(
      expect.objectContaining({
        type: 'image',
        source: expect.objectContaining({ type: 'base64', media_type: 'image/png' })
      })
    )
  })

  it('skips incompatible Claude fallback when Gemini primary preserves managed HEIC across retry', async () => {
    const googleProvider = makeProvider({ id: 'google' })
    const geminiPrimary = makeModel({
      id: 'google::gemini-2.5-pro',
      providerId: 'google',
      apiModelId: 'gemini-2.5-pro',
      name: 'gemini-2.5-pro',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    const geminiFlash = makeModel({
      id: 'google::gemini-2.5-flash',
      providerId: 'google',
      apiModelId: 'gemini-2.5-flash',
      name: 'gemini-2.5-flash',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    const anthropicProvider = makeProvider({ id: 'anthropic' })
    const claudeFallback = makeModel({
      id: 'anthropic::claude-sonnet-4-5',
      providerId: 'anthropic',
      apiModelId: 'claude-sonnet-4-5',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })

    const primarySupport = resolveNativeFileSupport(googleProvider, geminiPrimary, {
      aiSdkProviderId: 'google',
      runtimeProviderId: 'google',
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })
    const prepared = await prepareChatMessages(
      [
        {
          id: 'u-heic',
          role: 'user',
          parts: [managedPart('heic-entry', 'photo.heic', 'image/heic')]
        }
      ] as Parameters<typeof prepareChatMessages>[0],
      {
        attachments: [{ fileEntryId: 'heic-entry', handle: 'photo.heic', displayName: 'photo.heic' }],
        nativeSupport: primarySupport,
        isToolCapable: false
      }
    )
    const compacted = await compactOutboundMedia(prepared, { bodyLimit: 25 * 1024 * 1024 })
    const requiredSupport = resolveRequiredNativeFileSupport(compacted.messages, primarySupport)
    expect([...(requiredSupport.imageMimeTypes ?? [])]).toEqual(['image/heic'])

    const anthropicCalls: unknown[] = []
    const fallbackGeminiBodies: unknown[] = []

    const primaryModel = createGoogleGenerativeAI({
      apiKey: 'test-key',
      fetch: async () => {
        throw new APICallError({
          message: 'transient upstream 503',
          url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent',
          requestBodyValues: {},
          statusCode: 503,
          isRetryable: true
        })
      }
    }).languageModel('gemini-2.5-pro')

    const claudeModel = createAnthropic({
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        anthropicCalls.push(JSON.parse(init?.body as string))
        return new Response('{}', { status: 400 })
      }
    }).messages('claude-sonnet-4-5')

    const geminiFallbackModel = createGoogleGenerativeAI({
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        fallbackGeminiBodies.push(JSON.parse(init?.body as string))
        return new Response('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n', {
          headers: { 'content-type': 'text/event-stream' }
        })
      }
    }).languageModel('gemini-2.5-flash')

    getByProviderId.mockImplementation((id: string) => (id === 'anthropic' ? anthropicProvider : googleProvider))
    getByKey.mockImplementation((_pid: string, mid: string) =>
      mid === 'claude-sonnet-4-5' ? claudeFallback : geminiFlash
    )
    buildAgentParamsMock.mockImplementation(async ({ provider: p, model: m }) => {
      const routing =
        p.id === 'anthropic'
          ? {
              aiSdkProviderId: 'anthropic' as const,
              runtimeProviderId: 'anthropic' as const,
              endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
            }
          : {
              aiSdkProviderId: 'google' as const,
              runtimeProviderId: 'google' as const,
              endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
            }
      return {
        endpointType: routing.endpointType,
        sdkConfig: {
          providerId: routing.aiSdkProviderId,
          providerOptionsKey: routing.aiSdkProviderId,
          providerSettings: { modelFactory: () => (p.id === 'anthropic' ? claudeModel : geminiFallbackModel) },
          modelId: m.apiModelId
        },
        plugins: [],
        options: {},
        nativeFileSupport: resolveNativeFileSupport(p, m, routing)
      }
    })

    const retryPolicy = {
      enabled: true,
      maxAttempts: 1,
      backoffEnabled: false,
      fallbackModelIds: ['anthropic::claude-sonnet-4-5', 'google::gemini-2.5-flash'] as const
    }
    const fallbacks = buildFallbackModels({
      request: { messages: compacted.messages } as never,
      assistant: undefined,
      signal: undefined,
      primaryUniqueModelId: 'google::gemini-2.5-pro',
      primaryHasTools: false,
      requiredNativeFileSupport: requiredSupport,
      extraFeatures: [],
      retryPolicy: { ...retryPolicy, fallbackModelIds: [...retryPolicy.fallbackModelIds] },
      createUsagePlugin: () => ({ name: 'usage' })
    })
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [],
      retryPolicy: { ...retryPolicy, fallbackModelIds: [...retryPolicy.fallbackModelIds] },
      fallbacks
    })
    expect(wrap).toBeDefined()
    const wrapped = wrap!(primaryModel)

    const modelMessages = await toModelMessages(compacted.messages)
    const { stream } = await wrapped.doStream({
      prompt: toLanguageModelPrompt(modelMessages)
    })
    await stream.cancel()

    expect(anthropicCalls).toHaveLength(0)
    expect(fallbackGeminiBodies).toHaveLength(1)
    expect(fallbackGeminiBodies[0]).toMatchObject({
      contents: [
        {
          role: 'user',
          parts: [{ inlineData: { mimeType: 'image/heic', data: heicBytes.toString('base64') } }]
        }
      ]
    })
  })

  it('delivers unmanaged gateway HEIC unchanged to DashScope Qwen-VL', async () => {
    const provider = makeProvider({ id: 'dashscope' })
    const model = makeModel({
      id: 'dashscope::qwen3-vl-plus',
      providerId: 'dashscope',
      apiModelId: 'qwen3-vl-plus',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    const nativeSupport = resolveNativeFileSupport(provider, model, {
      aiSdkProviderId: 'dashscope',
      runtimeProviderId: 'dashscope',
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })

    const prepared = await prepareChatMessages(
      [
        {
          id: 'u-gateway-heic',
          role: 'user',
          parts: [
            {
              type: 'file',
              filename: 'gateway.heic',
              mediaType: 'image/heic',
              url: `data:image/heic;base64,${heicBytes.toString('base64')}`
            }
          ]
        }
      ] as Parameters<typeof prepareChatMessages>[0],
      { attachments: [], nativeSupport, isToolCapable: false }
    )
    const promptMessages = await toModelMessages(prepared)

    let capturedBody: Record<string, unknown> | undefined
    const dashscopeSdk = createDashScopeProvider({
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        capturedBody = JSON.parse(init?.body as string)
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
    })
    const { stream } = await dashscopeSdk.languageModel('qwen3-vl-plus').doStream({
      prompt: toLanguageModelPrompt(promptMessages)
    })
    await stream.cancel()

    expect(capturedBody).toBeDefined()
    const sentContent = (capturedBody!.messages as Array<{ content: unknown[] }>)[0].content
    expect(sentContent).toContainEqual({
      type: 'image_url',
      image_url: { url: `data:image/heic;base64,${heicBytes.toString('base64')}` }
    })
  })

  it('allows DashScope Qwen-VL fallback when Gemini primary preserves HEIC across retry', async () => {
    const googleProvider = makeProvider({ id: 'google' })
    const geminiPrimary = makeModel({
      id: 'google::gemini-2.5-pro',
      providerId: 'google',
      apiModelId: 'gemini-2.5-pro',
      name: 'gemini-2.5-pro',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    const dashscopeProvider = makeProvider({ id: 'dashscope' })
    const qwenFallback = makeModel({
      id: 'dashscope::qwen3-vl-plus',
      providerId: 'dashscope',
      apiModelId: 'qwen3-vl-plus',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    const anthropicProvider = makeProvider({ id: 'anthropic' })
    const claudeFallback = makeModel({
      id: 'anthropic::claude-sonnet-4-5',
      providerId: 'anthropic',
      apiModelId: 'claude-sonnet-4-5',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })

    const primarySupport = resolveNativeFileSupport(googleProvider, geminiPrimary, {
      aiSdkProviderId: 'google',
      runtimeProviderId: 'google',
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })
    const prepared = await prepareChatMessages(
      [
        {
          id: 'u-heic-retry',
          role: 'user',
          parts: [managedPart('heic-entry', 'photo.heic', 'image/heic')]
        }
      ] as Parameters<typeof prepareChatMessages>[0],
      {
        attachments: [{ fileEntryId: 'heic-entry', handle: 'photo.heic', displayName: 'photo.heic' }],
        nativeSupport: primarySupport,
        isToolCapable: false
      }
    )
    const compacted = await compactOutboundMedia(prepared, { bodyLimit: 25 * 1024 * 1024 })
    const requiredSupport = resolveRequiredNativeFileSupport(compacted.messages, primarySupport)

    const anthropicCalls: unknown[] = []
    const dashscopeBodies: Record<string, unknown>[] = []
    const primaryModel = createGoogleGenerativeAI({
      apiKey: 'test-key',
      fetch: async () => {
        throw new APICallError({
          message: 'transient upstream 503',
          url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent',
          requestBodyValues: {},
          statusCode: 503,
          isRetryable: true
        })
      }
    }).languageModel('gemini-2.5-pro')
    const claudeModel = createAnthropic({
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        anthropicCalls.push(JSON.parse(init?.body as string))
        return new Response('{}', { status: 400 })
      }
    }).messages('claude-sonnet-4-5')
    const dashscopeModel = createDashScopeProvider({
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        dashscopeBodies.push(JSON.parse(init?.body as string))
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
    }).languageModel('qwen3-vl-plus')

    getByProviderId.mockImplementation((id: string) => (id === 'anthropic' ? anthropicProvider : dashscopeProvider))
    getByKey.mockImplementation((_pid: string, mid: string) =>
      mid === 'claude-sonnet-4-5' ? claudeFallback : qwenFallback
    )
    buildAgentParamsMock.mockImplementation(async ({ provider: p, model: m }) => {
      const routing =
        p.id === 'anthropic'
          ? {
              aiSdkProviderId: 'anthropic' as const,
              runtimeProviderId: 'anthropic' as const,
              endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
            }
          : {
              aiSdkProviderId: 'dashscope' as const,
              runtimeProviderId: 'dashscope' as const,
              endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
            }
      return {
        endpointType: routing.endpointType,
        sdkConfig: {
          providerId: routing.aiSdkProviderId,
          providerOptionsKey: routing.aiSdkProviderId,
          providerSettings: { modelFactory: () => (p.id === 'anthropic' ? claudeModel : dashscopeModel) },
          modelId: m.apiModelId
        },
        plugins: [],
        options: {},
        nativeFileSupport: resolveNativeFileSupport(p, m, routing)
      }
    })

    const retryPolicy = {
      enabled: true,
      maxAttempts: 1,
      backoffEnabled: false,
      fallbackModelIds: ['anthropic::claude-sonnet-4-5', 'dashscope::qwen3-vl-plus'] as const
    }
    const fallbacks = buildFallbackModels({
      request: { messages: compacted.messages } as never,
      assistant: undefined,
      signal: undefined,
      primaryUniqueModelId: 'google::gemini-2.5-pro',
      primaryHasTools: false,
      requiredNativeFileSupport: requiredSupport,
      extraFeatures: [],
      retryPolicy: { ...retryPolicy, fallbackModelIds: [...retryPolicy.fallbackModelIds] },
      createUsagePlugin: () => ({ name: 'usage' })
    })
    const wrap = createRetryableWrap({
      apiKeyFallbacks: [],
      retryPolicy: { ...retryPolicy, fallbackModelIds: [...retryPolicy.fallbackModelIds] },
      fallbacks
    })
    const { stream } = await wrap!(primaryModel).doStream({
      prompt: toLanguageModelPrompt(await toModelMessages(compacted.messages))
    })
    await stream.cancel()

    expect(anthropicCalls).toHaveLength(0)
    expect(dashscopeBodies).toHaveLength(1)
    expect((dashscopeBodies[0].messages as Array<{ content: unknown[] }>)[0].content).toContainEqual({
      type: 'image_url',
      image_url: { url: `data:image/heic;base64,${heicBytes.toString('base64')}` }
    })
  })

  it('does not route image/heif natively to DashScope and skips DashScope fallback when Gemini preserves HEIF', async () => {
    const dashscopeProvider = makeProvider({ id: 'dashscope' })
    const qwenModel = makeModel({
      id: 'dashscope::qwen3-vl-plus',
      providerId: 'dashscope',
      apiModelId: 'qwen3-vl-plus',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    const dashscopeSupport = resolveNativeFileSupport(dashscopeProvider, qwenModel, {
      aiSdkProviderId: 'dashscope',
      runtimeProviderId: 'dashscope',
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    })

    const preparedDashscope = await prepareChatMessages(
      [
        {
          id: 'u-heif-dashscope',
          role: 'user',
          parts: [managedPart('heif-entry', 'photo.heif', 'image/heif')]
        }
      ] as Parameters<typeof prepareChatMessages>[0],
      {
        attachments: [{ fileEntryId: 'heif-entry', handle: 'photo.heif', displayName: 'photo.heif' }],
        nativeSupport: dashscopeSupport,
        isToolCapable: false
      }
    )
    const dashscopeParts = preparedDashscope[0]?.parts ?? []
    expect(dashscopeParts.some((part) => part.type === 'file' && part.mediaType === 'image/heif')).toBe(false)

    const googleProvider = makeProvider({ id: 'google' })
    const geminiPrimary = makeModel({
      id: 'google::gemini-2.5-pro',
      providerId: 'google',
      apiModelId: 'gemini-2.5-pro',
      name: 'gemini-2.5-pro',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION]
    })
    const geminiSupport = resolveNativeFileSupport(googleProvider, geminiPrimary, {
      aiSdkProviderId: 'google',
      runtimeProviderId: 'google',
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    })
    const preparedGemini = await prepareChatMessages(
      [
        {
          id: 'u-heif-gemini',
          role: 'user',
          parts: [managedPart('heif-entry', 'photo.heif', 'image/heif')]
        }
      ] as Parameters<typeof prepareChatMessages>[0],
      {
        attachments: [{ fileEntryId: 'heif-entry', handle: 'photo.heif', displayName: 'photo.heif' }],
        nativeSupport: geminiSupport,
        isToolCapable: false
      }
    )
    const requiredSupport = resolveRequiredNativeFileSupport(preparedGemini, geminiSupport)
    expect(requiredSupport.imageMimeTypes?.has('image/heif')).toBe(true)

    getByProviderId.mockResolvedValue(dashscopeProvider)
    getByKey.mockResolvedValue(qwenModel)
    buildAgentParamsMock.mockResolvedValue({
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      sdkConfig: {
        providerId: 'dashscope',
        providerOptionsKey: 'dashscope',
        providerSettings: { modelFactory: () => ({}) },
        modelId: 'qwen3-vl-plus'
      },
      plugins: [],
      options: {},
      nativeFileSupport: dashscopeSupport
    })

    const fallbacks = buildFallbackModels({
      request: { messages: preparedGemini } as never,
      assistant: undefined,
      signal: undefined,
      primaryUniqueModelId: 'google::gemini-2.5-pro',
      primaryHasTools: false,
      requiredNativeFileSupport: requiredSupport,
      extraFeatures: [],
      retryPolicy: {
        enabled: true,
        maxAttempts: 1,
        backoffEnabled: false,
        fallbackModelIds: ['dashscope::qwen3-vl-plus']
      },
      createUsagePlugin: () => ({ name: 'usage' })
    })
    await expect(fallbacks[0]()).resolves.toBeNull()
  })
})

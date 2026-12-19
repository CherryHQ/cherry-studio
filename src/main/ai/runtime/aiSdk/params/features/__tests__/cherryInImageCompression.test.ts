import path from 'node:path'

import { createOpenAI } from '@ai-sdk/openai'
import { generateText, type UIMessage, wrapLanguageModel } from 'ai'
import sharp from 'sharp'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveLanguageModel } from '@cherrystudio/ai-core'
import { expectWhiteOnTransparent, whiteOnTransparent } from '@main/ai/__tests__/fixtures/oversizedTransparentPng'
import { prepareChatMessages } from '@main/ai/messages/attachmentRouting'
import { toModelMessages } from '@main/ai/messages/messageRules'
import { compactOutboundMedia } from '@main/ai/messages/outboundMediaBudget'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel, makeProvider } from '../../../../../__tests__/fixtures'
import { makeWhiteLetterPng } from '../../../../../__tests__/fixtures/transparentPng'
import type { AppProviderSettingsMap } from '../../../../../types'
import { buildFallbackModels } from '../../../retry/buildFallbackModels'
import { createRetryableWrap } from '../../../retry/createRetryableWrap'
import { buildAgentParams } from '../../buildAgentParams'
import { createCherryInImageCompressionMiddleware } from '../cherryInImageCompression'

const { preferenceGetMock, resolveProviderAiSdkConfigMock } = vi.hoisted(() => ({
  preferenceGetMock: vi.fn(),
  resolveProviderAiSdkConfigMock: vi.fn()
}))

vi.mock('../../../../../provider/config', () => ({
  resolveProviderAiSdkConfig: resolveProviderAiSdkConfigMock
}))

vi.mock('@application', () => ({
  application: {
    getPath: (_namespace: string, filename: string) =>
      path.join(process.cwd(), 'packages/provider-registry/data', filename),
    get: (name: string) => {
      if (name === 'KnowledgeService') return { hasAnyBase: () => false }
      if (name === 'PreferenceService') return { get: preferenceGetMock }
      if (name === 'McpRuntimeService')
        return { getConnectedServerCapabilities: () => undefined, getConnectedServerInstructions: () => undefined }
      if (name === 'McpCatalogService') return { listTools: () => [] }
      if (name === 'CacheService') return { getPersist: () => ({ version: null, checkedAt: Date.now() }) }
      throw new Error(`unexpected service: ${name}`)
    }
  }
}))

vi.mock('@main/data/services/McpServerService', () => ({
  mcpServerService: { list: () => ({ items: [] }) }
}))

async function makeTexturedPng(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.allocUnsafe(width * height * 4)
  let seed = 0x2468ace1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0
      const offset = (y * width + x) * 4
      const noise = (seed >>> 24) & 0x3f
      raw[offset] = ((x >> 2) * 5 + noise) & 0xff
      raw[offset + 1] = ((y >> 2) * 3 + noise) & 0xff
      raw[offset + 2] = (((x + y) >> 3) * 7 + noise) & 0xff
      raw[offset + 3] = 255
    }
  }
  return sharp(raw, { raw: { width, height, channels: 4 } })
    .png({ compressionLevel: 1 })
    .toBuffer()
}

function extractImageDataUrlFromWireBody(body: Record<string, unknown>): string {
  const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
  const userMessage = messages.find((m) => m.role === 'user')
  const imagePart = userMessage?.content.find((p) => p.type === 'image_url') as
    | { image_url: { url: string } }
    | undefined
  if (!imagePart?.image_url?.url) {
    throw new Error(`Expected image_url part in wire body: ${JSON.stringify(body)}`)
  }
  return imagePart.image_url.url
}

async function decodeWireDataUrl(dataUrl: string) {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl)
  if (!match) throw new Error(`Expected base64 data URL, got: ${dataUrl.slice(0, 64)}`)
  const [, mediaType, base64] = match
  const bytes = Buffer.from(base64, 'base64')
  const metadata = await sharp(bytes).metadata()
  return { mediaType, base64, bytes, width: metadata.width, height: metadata.height }
}

function okChatCompletionResponse(model: string) {
  return Response.json({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 0,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
  })
}

describe('cherryInImageCompressionFeature — adapter boundary & fallback isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    preferenceGetMock.mockReturnValue(null)
  })

  it.each([
    {
      name: 'CherryIN preserves white lettering on transparent PNG and OpenAI fallback receives the original bytes',
      primaryId: 'cherryin' as const,
      fallbackId: 'openai' as const,
      contextOwner: undefined,
      transparent: true,
      expectCherryInDims: { width: 420, height: 280 }
    },
    {
      name: 'CherryIN primary -> OpenAI fallback sends compressed JPEG to CherryIN and uncompressed PNG to OpenAI',
      primaryId: 'cherryin' as const,
      fallbackId: 'openai' as const,
      contextOwner: undefined,
      expectCherryInDims: { width: 2000, height: 1250 }
    },
    {
      name: 'OpenAI primary -> CherryIN fallback sends uncompressed PNG to OpenAI and compressed JPEG to CherryIN',
      primaryId: 'openai' as const,
      fallbackId: 'cherryin' as const,
      contextOwner: undefined,
      expectCherryInDims: { width: 2000, height: 1250 }
    },
    {
      name: 'caller-owned CherryIN primary -> OpenAI fallback preserves geometry for CherryIN and keeps PNG for OpenAI',
      primaryId: 'cherryin' as const,
      fallbackId: 'openai' as const,
      contextOwner: 'caller' as const,
      expectCherryInDims: { width: 2880, height: 1800 }
    }
  ])('$name', async ({ primaryId, fallbackId, contextOwner, expectCherryInDims, transparent }) => {
    const png = transparent ? await makeWhiteLetterPng() : await makeTexturedPng(2880, 1800)
    const originalBase64 = png.toString('base64')
    const originalDataUrl = `data:image/png;base64,${originalBase64}`

    const cherryInProvider = makeProvider({
      id: 'cherryin',
      presetProviderId: 'cherryin',
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://cherryin.test/v1' } }
    })
    const openAiProvider = makeProvider({
      id: 'openai',
      presetProviderId: 'openai',
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openai.test/v1' } }
    })
    const cherryInModel = makeModel({
      id: 'cherryin::gpt-4o',
      providerId: 'cherryin',
      apiModelId: 'gpt-4o',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const openAiModel = makeModel({
      id: 'openai::gpt-4o',
      providerId: 'openai',
      apiModelId: 'gpt-4o',
      capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })

    const primaryProvider = primaryId === 'cherryin' ? cherryInProvider : openAiProvider
    const primaryModel = primaryId === 'cherryin' ? cherryInModel : openAiModel
    const fallbackProvider = fallbackId === 'cherryin' ? cherryInProvider : openAiProvider
    const fallbackModel = fallbackId === 'cherryin' ? cherryInModel : openAiModel

    const capturedRequests: Array<{ providerId: string; body: Record<string, unknown> }> = []
    const makeFetch =
      (pid: string, fail: boolean): typeof globalThis.fetch =>
      async (_url, init) => {
        capturedRequests.push({ providerId: pid, body: JSON.parse(String(init?.body)) })
        if (fail) {
          return Response.json({ error: { message: `${pid} failed` } }, { status: 400 })
        }
        return okChatCompletionResponse('gpt-4o')
      }

    resolveProviderAiSdkConfigMock.mockImplementation(async (provider: { id: string }) => {
      const fail = provider.id === primaryId
      if (provider.id === 'cherryin') {
        return {
          config: {
            providerId: 'cherryin-chat',
            providerSettings: {
              apiKey: 'ci-key',
              baseURL: 'https://cherryin.test/v1',
              fetch: makeFetch('cherryin', fail)
            }
          },
          credentialReceipt: { attribution: 'auth', method: 'api-key' }
        }
      }
      return {
        config: {
          providerId: 'openai-chat',
          providerSettings: { apiKey: 'oa-key', baseURL: 'https://openai.test/v1', fetch: makeFetch('openai', fail) }
        },
        credentialReceipt: { attribution: 'auth', method: 'api-key' }
      }
    })

    const uiMessages: UIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          { type: 'text', text: 'Inspect this screenshot' },
          { type: 'file', mediaType: 'image/png', filename: 'screen.png', url: originalDataUrl }
        ]
      }
    ]
    const preparedMessages = await prepareChatMessages(uiMessages, {
      attachments: [],
      nativeSupport: { image: true, pdf: false, audio: false, video: false },
      isToolCapable: false
    })
    const modelMessages = await toModelMessages(preparedMessages)

    const request = { conversation: { id: 'c1', topicId: 't1' }, contextOwner }
    const builtPrimary = await buildAgentParams({
      request,
      provider: primaryProvider,
      model: primaryModel,
      signal: undefined
    })
    const primaryResolved = await resolveLanguageModel<AppProviderSettingsMap>(
      builtPrimary.sdkConfig.providerId,
      builtPrimary.sdkConfig.providerSettings,
      builtPrimary.sdkConfig.modelId,
      builtPrimary.plugins
    )

    const retryPolicy = {
      enabled: true,
      maxAttempts: 1,
      backoffEnabled: false,
      fallbackModelIds: [fallbackModel.id]
    }
    const providerSpy = vi.spyOn(providerService, 'getByProviderId').mockImplementation((pid) => {
      if (pid === 'cherryin') return cherryInProvider
      if (pid === 'openai') return openAiProvider
      throw new Error(`unexpected provider: ${pid}`)
    })
    const modelSpy = vi.spyOn(modelService, 'getByKey').mockImplementation((pid) => {
      if (pid === 'cherryin') return cherryInModel
      if (pid === 'openai') return openAiModel
      throw new Error(`unexpected model: ${pid}`)
    })

    try {
      const fallbacks = buildFallbackModels({
        request,
        assistant: undefined,
        signal: undefined,
        primaryUniqueModelId: primaryModel.id,
        primaryHasTools: false,
        requiredNativeFileSupport: { image: true, pdf: false, audio: false, video: false },
        extraFeatures: [],
        retryPolicy,
        createUsagePlugin: () => ({ name: 'test-usage' })
      })
      const wrapModel = createRetryableWrap({ fallbacks, retryPolicy })!

      const result = await generateText({
        model: wrapModel(primaryResolved),
        messages: modelMessages,
        maxRetries: 0
      })

      expect(result.text).toBe('ok')
      expect(capturedRequests.map((r) => r.providerId)).toEqual([primaryId, fallbackId])

      const cherryReq = capturedRequests.find((r) => r.providerId === 'cherryin')!
      const openAiReq = capturedRequests.find((r) => r.providerId === 'openai')!

      const cherryDecoded = await decodeWireDataUrl(extractImageDataUrlFromWireBody(cherryReq.body))
      expect(cherryDecoded.mediaType).toBe(transparent ? 'image/png' : 'image/jpeg')
      if (transparent) {
        const pixels = await sharp(cherryDecoded.bytes).raw().toBuffer()
        expect(pixels.equals(await sharp(png).raw().toBuffer())).toBe(true)
      }
      expect(cherryDecoded.width).toBe(expectCherryInDims.width)
      expect(cherryDecoded.height).toBe(expectCherryInDims.height)
      expect(cherryDecoded.base64.length).toBeLessThan(originalBase64.length)

      const openAiDecoded = await decodeWireDataUrl(extractImageDataUrlFromWireBody(openAiReq.body))
      expect(openAiDecoded.mediaType).toBe('image/png')
      expect(openAiDecoded.base64).toBe(originalBase64)
      expect(fallbackModel.providerId).toBe(fallbackProvider.id)
    } finally {
      providerSpy.mockRestore()
      modelSpy.mockRestore()
    }
  })

  it('preserves white lettering above a small shared budget on CherryIN and OpenAI fallback', async () => {
    const png = await whiteOnTransparent(300).png({ compressionLevel: 0 }).toBuffer()
    const url = `data:image/png;base64,${png.toString('base64')}`
    const bodyLimit = 512 * 1024
    const compacted = await compactOutboundMedia(
      [{ id: 'u1', role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url }] }],
      { bodyLimit }
    )
    expect(compacted.reencodedCount).toBe(1)

    const requests: string[] = []
    const provider = (id: string) =>
      createOpenAI({
        apiKey: 'test',
        name: id,
        fetch: async (_url, init) => {
          requests.push(extractImageDataUrlFromWireBody(JSON.parse(String(init?.body))))
          return id === 'cherryin'
            ? Response.json({ error: { message: 'cherryin failed' } }, { status: 400 })
            : okChatCompletionResponse('gpt-4o')
        }
      }).chat('gpt-4o')
    const primary = wrapLanguageModel({
      model: provider('cherryin'),
      middleware: createCherryInImageCompressionMiddleware('full')
    })
    const wrap = createRetryableWrap({
      fallbacks: [async () => ({ model: provider('openai') })],
      retryPolicy: { enabled: true, maxAttempts: 1, backoffEnabled: false, fallbackModelIds: ['openai::gpt-4o'] }
    })!
    const result = await generateText({
      model: wrap(primary),
      messages: await toModelMessages(compacted.messages),
      maxRetries: 0
    })
    expect(result.text).toBe('ok')
    expect(requests).toHaveLength(2)
    for (const request of requests) {
      const wire = await decodeWireDataUrl(request)
      expect(wire.mediaType).toBe('image/png')
      expect(wire.base64.length).toBeGreaterThan(bodyLimit / 8)
      await expectWhiteOnTransparent(wire.bytes, 300)
    }
  })

  it('leaves remote URLs, non-image files, and non-user messages untouched in transformParams', async () => {
    const middleware = createCherryInImageCompressionMiddleware('full')
    const png = await makeTexturedPng(2200, 1400)
    const remoteUrl = new URL('https://example.com/image.png')
    const assistantBytes = new Uint8Array(png)
    const params = {
      prompt: [
        {
          role: 'user' as const,
          content: [
            { type: 'file' as const, mediaType: 'image/png', data: remoteUrl },
            { type: 'file' as const, mediaType: 'application/pdf', data: 'JVBERi0xLjQK' }
          ]
        },
        {
          role: 'assistant' as const,
          content: [{ type: 'file' as const, mediaType: 'image/png', data: assistantBytes }]
        }
      ]
    }
    const transformed = await middleware.transformParams!({ params, type: 'generate', model: {} as never })
    expect(transformed).toBe(params)
  })
})

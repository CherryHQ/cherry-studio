import { generateText } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createExecutor } from '@cherrystudio/ai-core'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { DROPPED_IMAGE_URL_NOTE, normalizeOpenAICompatibleImageUrls } from '../openaiCompatibleImageUrls'

const { resolveApiKeyMock, getAuthConfigMock, getByProviderIdMock } = vi.hoisted(() => ({
  resolveApiKeyMock: vi.fn(),
  getAuthConfigMock: vi.fn(),
  getByProviderIdMock: vi.fn()
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: resolveApiKeyMock,
    getAuthConfig: getAuthConfigMock,
    getByProviderId: getByProviderIdMock
  }
}))

const { providerToAiSdkConfig } = await import('../config')

beforeEach(() => {
  vi.clearAllMocks()
  resolveApiKeyMock.mockReturnValue({ value: '', apiKeySelection: { attribution: 'unknown' } })
  getAuthConfigMock.mockReturnValue(null)
})

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAAhQGAhKmMIQAAAABJRU5ErkJggg=='

function createVllmProvider(id = 'vllm-local') {
  return makeProvider({
    id,
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'http://127.0.0.1:8000/v1',
        adapterFamily: 'openai-compatible'
      }
    }
  })
}

function fakeSuccessResponse() {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-fake',
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  )
}

describe('normalizeOpenAICompatibleImageUrls', () => {
  const imageMessage = (url: unknown) => ({
    role: 'user',
    content: [{ type: 'image_url', image_url: { url } }]
  })

  it('passes through bodies without image parts unchanged (same reference)', () => {
    const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }] }
    expect(normalizeOpenAICompatibleImageUrls(body)).toBe(body)
  })

  it('keeps provider-accepted URLs untouched', () => {
    const body = {
      model: 'm',
      messages: [
        imageMessage(`data:image/png;base64,${PNG_1X1}`),
        imageMessage('https://example.com/x.png'),
        imageMessage('http://127.0.0.1:8000/x.png'),
        imageMessage('file:///tmp/x.png')
      ]
    }
    expect(normalizeOpenAICompatibleImageUrls(body)).toBe(body)
  })

  it('wraps scheme-less base64 screenshot bytes as a data URL', () => {
    const body = { model: 'm', messages: [imageMessage(PNG_1X1)] }
    expect(normalizeOpenAICompatibleImageUrls(body)).toEqual({
      model: 'm',
      messages: [imageMessage(`data:image/png;base64,${PNG_1X1}`)]
    })
  })

  it.each([[''], ['   '], ['cherry-media://image/abc'], ['C:\\shots\\a.png'], ['/tmp/x.png'], ['aGVsbG8=']])(
    'replaces unusable %j with a text note',
    (url) => {
      const body = { model: 'm', messages: [imageMessage(url)] }
      expect(normalizeOpenAICompatibleImageUrls(body)).toEqual({
        model: 'm',
        messages: [{ role: 'user', content: [{ type: 'text', text: DROPPED_IMAGE_URL_NOTE }] }]
      })
    }
  )

  it('replaces malformed base64 data: payloads (e.g. double-prefixed) with a text note', () => {
    const body = {
      model: 'm',
      messages: [imageMessage(`data:image/png;base64,data:image/png;base64,${PNG_1X1}`)]
    }
    expect(normalizeOpenAICompatibleImageUrls(body)).toEqual({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: DROPPED_IMAGE_URL_NOTE }] }]
    })
  })

  it('replaces a data: URL labeled image/png over non-image bytes with a text note', () => {
    // `aGVsbG8=` is `hello`: an MCP resource can claim `image/png` over arbitrary
    // bytes, and the SDK serializes that to this well-formed data: URL, which
    // strict decoders (vLLM) reject on every replay.
    const body = { model: 'm', messages: [imageMessage('data:image/png;base64,aGVsbG8=')] }
    expect(normalizeOpenAICompatibleImageUrls(body)).toEqual({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: DROPPED_IMAGE_URL_NOTE }] }]
    })
  })

  it('replaces parts with a missing URL with a text note', () => {
    const body = { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url' }] }] }
    expect(normalizeOpenAICompatibleImageUrls(body)).toEqual({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: DROPPED_IMAGE_URL_NOTE }] }]
    })
  })

  it('keeps usable images in a mixed message while flagging only the bad part', () => {
    const good = `data:image/png;base64,${PNG_1X1}`
    const body = {
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: good } },
            { type: 'image_url', image_url: { url: 'cherry-media://image/abc' } },
            { type: 'image_url', image_url: { url: PNG_1X1 } }
          ]
        }
      ]
    }
    expect(normalizeOpenAICompatibleImageUrls(body)).toEqual({
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: good } },
            { type: 'text', text: DROPPED_IMAGE_URL_NOTE },
            { type: 'image_url', image_url: { url: good } }
          ]
        }
      ]
    })
  })

  it('leaves non-chat bodies alone', () => {
    expect(normalizeOpenAICompatibleImageUrls(undefined)).toBeUndefined()
    expect(normalizeOpenAICompatibleImageUrls(null)).toBeNull()
    expect(normalizeOpenAICompatibleImageUrls({ model: 'm' })).toEqual({ model: 'm' })
  })
})

describe('openai-compatible provider wiring (vLLM strict servers)', () => {
  async function wireBody(messages: any[]) {
    const providerId = 'vllm-local'
    const provider = createVllmProvider(providerId)
    const model = makeModel({
      id: `${providerId}::qwen-test`,
      providerId,
      apiModelId: 'qwen-test',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const config = await providerToAiSdkConfig(provider, model)
    const fetchSpy = vi.fn().mockResolvedValue(fakeSuccessResponse())
    const executor = await createExecutor(
      config.providerId as Parameters<typeof createExecutor>[0],
      { ...config.providerSettings, fetch: fetchSpy } as Parameters<typeof createExecutor>[1]
    )
    const languageModel = await executor.languageModel('qwen-test')
    // Full SDK pipeline (prompt preparation included), fed with
    // ModelMessages shaped like `routeToolResultMedia` output.
    await generateText({ model: languageModel, messages, maxRetries: 0 })
    return JSON.parse(fetchSpy.mock.calls[0][1].body)
  }

  it('sends a relocated screenshot image as a data: URL', async () => {
    const body = await wireBody([
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            toolName: 'screenshot',
            output: { type: 'text', value: 'placeholder (image relocated)' }
          }
        ]
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[tool-result attachment call_id="call-1" image=1]' },
          { type: 'image', image: PNG_1X1, mediaType: 'image/png' }
        ]
      }
    ])
    expect(body.messages[1].content).toEqual([
      { type: 'text', text: '[tool-result attachment call_id="call-1" image=1]' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_1X1}` } }
    ])
  })

  it('drops an unusable relocated image before it can 400 the request', async () => {
    const body = await wireBody([
      {
        role: 'user',
        content: [
          { type: 'text', text: '[tool-result attachment call_id="call-1" image=1]' },
          // Empty data: the SDK would emit `data:image/png;base64,` and vLLM
          // would 400 on decode; the transform flags it instead.
          { type: 'image', image: '', mediaType: 'image/png' }
        ]
      }
    ])
    expect(body.messages[0].content).toEqual([
      { type: 'text', text: '[tool-result attachment call_id="call-1" image=1]' },
      { type: 'text', text: DROPPED_IMAGE_URL_NOTE }
    ])
    expect(JSON.stringify(body)).not.toContain('image_url')
  })

  it('does not install the transform on non-openai-compatible providers', async () => {
    const provider = makeProvider({
      id: 'anthropic-test',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://api.anthropic.com',
          adapterFamily: 'anthropic'
        }
      }
    })
    const model = makeModel({ endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] })
    const config = await providerToAiSdkConfig(provider, model)
    expect((config.providerSettings as { transformRequestBody?: unknown }).transformRequestBody).toBeUndefined()
  })
})

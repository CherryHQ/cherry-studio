import type { LanguageModelV3, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { APICallError } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createRetryableWrap } from '@main/ai/runtime/aiSdk/retry/createRetryableWrap'
import type { RetryPolicy } from '@main/ai/runtime/aiSdk/retry/retryPolicy'
import { tokenxTokenizer } from '@main/ai/tokens/textTokenizer'
import type { CherryCloudAutoCandidate, CherryCloudAutoPolicy } from '@shared/ipc/schemas/cherryCloud'

const mocks = vi.hoisted(() => ({
  syncEntitledModelsIfStale: vi.fn(),
  getCurrentScopeId: vi.fn(() => '1:1'),
  getAutoPolicyEpoch: vi.fn(() => 0),
  getByKey: vi.fn()
}))

vi.mock('@application', async () =>
  (await import('@test-mocks/main/application')).mockApplicationFactory({
    CherryCloudService: {
      syncEntitledModelsIfStale: mocks.syncEntitledModelsIfStale,
      getCurrentScopeId: mocks.getCurrentScopeId,
      getAutoPolicyEpoch: mocks.getAutoPolicyEpoch
    }
  } as never)
)
vi.mock('@main/data/services/ModelService', () => ({ modelService: { getByKey: mocks.getByKey } }))

const { measureTurnBody, measureTurnMessages, routeRetryOptions, routeRetryPolicy } = await import('@main/ai/routing')
const { routeCherryCloudAutoTurn } = await import('../autoTurn')
const { ModelUnavailableError } = await import('@main/ai/provider/cherryCloud')
const { CHERRY_CLOUD_AUTO_MODEL_ID } = await import('@shared/data/presets/cherryai')

const id = (modelId: string) => `cherryai-subscription::${modelId}` as const

const candidate = (modelId: string, extra: Partial<CherryCloudAutoCandidate> = {}): CherryCloudAutoCandidate => ({
  modelId,
  displayName: modelId,
  endpointType: 'openai-chat-completions',
  health: 'healthy',
  isFree: false,
  capabilities: ['function-call'],
  contextWindow: 64_000,
  maxOutputTokens: 4_096,
  minContextTokens: null,
  maxContextTokens: null,
  requiredCapabilities: [],
  whenReasoning: null,
  ...extra
})

const policy = (extra: Partial<CherryCloudAutoPolicy> = {}): CherryCloudAutoPolicy => ({
  version: 'plan/p1/4',
  policyHash: 'h1',
  autoModel: {
    displayName: 'Auto',
    description: null,
    isDefault: true,
    isFree: false,
    capabilities: ['function-call', 'image-recognition'],
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    availableFeatures: ['chat']
  },
  defaultProfile: 'chat',
  stickiness: { mode: 'conversation', resetOnRevisionChange: false },
  fallback: { maxAttempts: 4, retryOnErrors: ['upstream_unavailable', 'timeout'] },
  profiles: {
    chat: {
      candidates: [
        candidate('locked'),
        candidate('text-only'),
        candidate('vision', { capabilities: ['function-call', 'image-recognition'] })
      ],
      fallbackModelIds: ['reserve', 'unknown-limits']
    }
  },
  ...extra
})

function sync(
  autoPolicy: CherryCloudAutoPolicy | null,
  entitled = ['text-only', 'vision', 'reserve', 'unknown-limits']
) {
  return { entitledModelIds: entitled.map(id), autoPolicy }
}

const hello = [{ role: 'user', parts: [{ type: 'text', text: 'Hello' }] }]

const turn = (extra: Partial<Parameters<typeof routeCherryCloudAutoTurn>[0]> = {}) => ({
  conversationId: 'topic-1',
  agent: false,
  content: measureTurnMessages(hello, undefined, undefined),
  usesTools: false,
  reasoningEffort: undefined,
  maxOutputTokens: undefined,
  ...extra
})

const userRetry: RetryPolicy = { enabled: true, maxAttempts: 2, backoffEnabled: false, fallbackModelIds: [] }

function upstreamError(code: string, statusCode = 502) {
  return new APICallError({
    message: code,
    url: 'https://cloud.cherryai.com/v1/chat/completions',
    requestBodyValues: {},
    statusCode,
    responseBody: JSON.stringify({ error: { code } })
  })
}

function streamingModel(modelId: string, parts: LanguageModelV3StreamPart[], failure?: unknown) {
  const doStream = vi.fn(async () => {
    const pending = [...parts]
    return {
      stream: new ReadableStream<LanguageModelV3StreamPart>({
        pull(controller) {
          const part = pending.shift()
          if (part) controller.enqueue(part)
          else if (failure) controller.error(failure)
          else controller.close()
        }
      })
    }
  })
  const model = {
    specificationVersion: 'v3',
    provider: 'test',
    modelId,
    supportedUrls: {},
    doGenerate: vi.fn(),
    doStream
  } as unknown as LanguageModelV3
  return { model, doStream }
}

async function streamThrough(wrapped: LanguageModelV3) {
  const { stream } = await wrapped.doStream({ prompt: [] })
  const received: LanguageModelV3StreamPart[] = []
  const reader = stream.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) return received
    received.push(value)
  }
}

const text = (delta: string): LanguageModelV3StreamPart[] => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta }
]
const finish: LanguageModelV3StreamPart[] = [
  { type: 'text-end', id: 't' },
  {
    type: 'finish',
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 }
    }
  }
]

describe('routeCherryCloudAutoTurn', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainCacheServiceUtils.resetMocks()
    mocks.getByKey.mockImplementation((_providerId: string, modelId: string) => {
      if (modelId === 'reserve') {
        return {
          endpointTypes: ['openai-chat-completions'],
          capabilities: ['function-call'],
          contextWindow: 32_000,
          maxOutputTokens: 4_096
        }
      }
      if (modelId === 'unknown-limits') {
        return { endpointTypes: ['openai-chat-completions'], capabilities: ['function-call'], contextWindow: 32_000 }
      }
      throw new Error('not found')
    })
  })

  it('starts on the first model this account can call and keeps the rest as fallbacks', async () => {
    mocks.syncEntitledModelsIfStale.mockResolvedValue(sync(policy()))

    const route = await routeCherryCloudAutoTurn(turn())

    expect(route.uniqueModelId).toBe(id('text-only'))
    // A catalog fallback without a known output limit cannot be confirmed, so it is left out.
    expect(route.fallbackModelIds).toEqual([id('vision'), id('reserve')])
  })

  it('skips models that cannot read an image the turn sends', async () => {
    mocks.syncEntitledModelsIfStale.mockResolvedValue(sync(policy()))

    const route = await routeCherryCloudAutoTurn(
      turn({
        content: measureTurnMessages(
          [{ role: 'user', parts: [{ type: 'file', mediaType: 'image/png', url: 'data:' }] }],
          undefined,
          undefined
        )
      })
    )

    expect(route.uniqueModelId).toBe(id('vision'))
    expect(route.fallbackModelIds).toEqual([])
  })

  it('keeps tool screenshots on vision models across saved, inline and SDK history', async () => {
    mocks.syncEntitledModelsIfStale.mockResolvedValue(sync(policy()))
    const data = 'iVBORw0KGgo'.repeat(256)
    const saved = { type: 'image_ref', fileEntryId: 'shot', mimeType: 'image/png', bytes: 2112 }
    const inline = { type: 'image', mimeType: 'image/png', data }
    const tool = { type: 'tool-screenshot', toolCallId: 'shot', state: 'output-available', input: {} }
    const output = { type: 'content', value: [{ type: 'image-data', mediaType: 'image/png', data }] }

    for (const message of [
      { role: 'assistant', parts: [{ ...tool, output: { content: [saved] } }] },
      { role: 'assistant', parts: [{ ...tool, output: { content: [inline] } }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'shot', toolName: 'screenshot', output }] }
    ]) {
      const content = measureTurnMessages([message], 'What does the screenshot show?', undefined)
      const route = await routeCherryCloudAutoTurn(turn({ content, usesTools: true }))
      expect(route.uniqueModelId).toBe(id('vision'))
      expect(route.fallbackModelIds).toEqual([])
      expect(content.inputTokens).toBeLessThan(200)
    }
  })

  it('keeps image-shaped metadata out of the vision requirement', () => {
    const image = { type: 'image', data: 'AQID', mimeType: 'image/png' }
    const output = { content: [{ type: 'text', text: 'ok' }], structuredContent: { image } }
    const parts = [{ type: 'dynamic-tool', state: 'output-available', input: image, output }]
    expect(measureTurnMessages([{ role: 'assistant', parts }], undefined, undefined).sendsImages).toBe(false)
  })

  it('refuses the turn and forgets every choice when the policy turns Auto off', async () => {
    mocks.syncEntitledModelsIfStale.mockResolvedValue(sync(policy()))
    const route = await routeCherryCloudAutoTurn(turn())
    await streamThrough(route.wrapAttempt(streamingModel('vision', [...text('Hi'), ...finish]).model, id('vision')))

    mocks.syncEntitledModelsIfStale.mockResolvedValue(sync(null))
    await expect(routeCherryCloudAutoTurn(turn())).rejects.toBeInstanceOf(ModelUnavailableError)

    mocks.syncEntitledModelsIfStale.mockResolvedValue(sync(policy()))
    expect((await routeCherryCloudAutoTurn(turn())).uniqueModelId).toBe(id('text-only'))
  })

  it('routes the same inline image to a larger vision model when CSV text exceeds the small window', async () => {
    const capabilities = ['image-recognition']
    const candidates = [
      candidate('small', { contextWindow: 1024, maxOutputTokens: 512, capabilities }),
      candidate('large', { capabilities })
    ]
    mocks.syncEntitledModelsIfStale.mockResolvedValue(
      sync(policy({ profiles: { chat: { candidates, fallbackModelIds: [] } } }), ['small', 'large'])
    )

    const image = { type: 'image_url', image_url: { url: 'DaTa:IMAGE/PNG;BASE64,' + 'a'.repeat(12000) } }
    const route = (text: string) => {
      const content = measureTurnBody({ messages: [{ role: 'user', content: [{ type: 'text', text }, image] }] })
      return routeCherryCloudAutoTurn(turn({ agent: true, content, maxOutputTokens: 512 }))
    }

    expect((await route('Describe this image.')).uniqueModelId).toBe(id('small'))
    expect((await route('Data: name,score\n' + 'Alice,42\n'.repeat(1000))).uniqueModelId).toBe(id('large'))
  })

  it('counts the system prompt toward the context a model must hold', async () => {
    const system = 'Answer in the voice of a careful reviewer. '.repeat(400)
    const systemTokens = tokenxTokenizer.count(system)
    const chat = policy().profiles.chat!
    mocks.syncEntitledModelsIfStale.mockResolvedValue(
      sync(
        policy({
          profiles: {
            chat: { ...chat, candidates: [candidate('small', { contextWindow: systemTokens }), ...chat.candidates] }
          }
        }),
        ['small', 'text-only']
      )
    )

    expect((await routeCherryCloudAutoTurn(turn())).uniqueModelId).toBe(id('small'))
    const content = measureTurnMessages(hello, undefined, system)
    expect((await routeCherryCloudAutoTurn(turn({ content }))).uniqueModelId).toBe(id('text-only'))
  })

  it('reserves the Anthropic default output when the request sets no limit', async () => {
    const prompt = 'Summarise the attached minutes. '.repeat(400)
    const inputTokens = tokenxTokenizer.count(prompt) + tokenxTokenizer.count('Hello')
    const messages = candidate('messages', {
      endpointType: 'anthropic-messages',
      contextWindow: inputTokens + 4_000,
      maxOutputTokens: 8_000
    })
    mocks.syncEntitledModelsIfStale.mockResolvedValue(
      sync(policy({ profiles: { chat: { candidates: [messages, candidate('vision')], fallbackModelIds: [] } } }), [
        'messages',
        'vision'
      ])
    )

    const content = measureTurnMessages(hello, prompt, undefined)
    expect((await routeCherryCloudAutoTurn(turn({ content }))).uniqueModelId).toBe(id('vision'))
    expect((await routeCherryCloudAutoTurn(turn({ content, maxOutputTokens: 2_000 }))).uniqueModelId).toBe(
      id('messages')
    )
  })

  it('forgets a remembered choice once the policy was withdrawn, even if it is back before the next turn', async () => {
    mocks.syncEntitledModelsIfStale.mockResolvedValue(sync(policy()))
    const route = await routeCherryCloudAutoTurn(turn())
    await streamThrough(route.wrapAttempt(streamingModel('vision', [...text('Hi'), ...finish]).model, id('vision')))
    expect((await routeCherryCloudAutoTurn(turn())).uniqueModelId).toBe(id('vision'))

    mocks.getAutoPolicyEpoch.mockReturnValue(1)

    expect((await routeCherryCloudAutoTurn(turn())).uniqueModelId).toBe(id('text-only'))
  })

  it('names the virtual Auto model under the Cherry Cloud provider', () => {
    expect(CHERRY_CLOUD_AUTO_MODEL_ID).toBe('cherryai-subscription::auto')
  })
})

describe('Auto attempts through the retry wrapper', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockMainCacheServiceUtils.resetMocks()
    mocks.getByKey.mockImplementation(() => {
      throw new Error('not found')
    })
    mocks.syncEntitledModelsIfStale.mockResolvedValue(sync(policy()))
  })

  /** The model a turn calls once per tool-loop step. */
  async function turnModel(primary: LanguageModelV3, fallback: LanguageModelV3, retry = userRetry) {
    const route = await routeCherryCloudAutoTurn(turn())
    const wrap = createRetryableWrap({
      retryPolicy: routeRetryPolicy(retry, route),
      fallbacks: [async () => ({ model: fallback, uniqueModelId: id('vision'), options: { temperature: 0.2 } })],
      ...routeRetryOptions(route, route.uniqueModelId)
    })
    return wrap!(primary)
  }

  async function runTurn(primary: LanguageModelV3, fallback: LanguageModelV3, retry = userRetry) {
    return streamThrough(await turnModel(primary, fallback, retry))
  }

  it('moves to the next model when the first fails before any content, and remembers it', async () => {
    const primary = streamingModel(
      'text-only',
      [{ type: 'stream-start', warnings: [] }],
      upstreamError('UPSTREAM_UNAVAILABLE')
    )
    const fallback = streamingModel('vision', [...text('From vision'), ...finish])

    const received = await runTurn(primary.model, fallback.model)

    expect(received).toContainEqual({ type: 'text-delta', id: 't', delta: 'From vision' })
    // The policy moves on at once instead of spending the user's same-model retries first.
    expect(primary.doStream).toHaveBeenCalledTimes(1)
    expect((await routeCherryCloudAutoTurn(turn())).uniqueModelId).toBe(id('vision'))
  })

  it('keeps an answer that failed after its first text on the model that wrote it', async () => {
    const failure = upstreamError('UPSTREAM_UNAVAILABLE')
    const primary = streamingModel('text-only', text('Partial'), failure)
    const fallback = streamingModel('vision', [...text('From vision'), ...finish])

    const received = await runTurn(primary.model, fallback.model)

    expect(fallback.doStream).not.toHaveBeenCalled()
    expect(received).toContainEqual({ type: 'text-delta', id: 't', delta: 'Partial' })
    expect(received.at(-1)).toEqual({ type: 'error', error: failure })
  })

  it('switches models when the user turned same-model retries off', async () => {
    const primary = streamingModel(
      'text-only',
      [{ type: 'stream-start', warnings: [] }],
      upstreamError('UPSTREAM_UNAVAILABLE')
    )
    const fallback = streamingModel('vision', [...text('From vision'), ...finish])

    const received = await runTurn(primary.model, fallback.model, { ...userRetry, enabled: false })

    expect(received).toContainEqual({ type: 'text-delta', id: 't', delta: 'From vision' })
  })

  it('runs every later step of a turn on the fallback that answered, with its own options', async () => {
    const primary = streamingModel(
      'text-only',
      [{ type: 'stream-start', warnings: [] }],
      upstreamError('UPSTREAM_UNAVAILABLE')
    )
    const fallback = streamingModel('vision', [...text('Step'), ...finish])
    const model = await turnModel(primary.model, fallback.model)

    await streamThrough(model)
    await streamThrough(model)

    expect(primary.doStream).toHaveBeenCalledTimes(1)
    expect(fallback.doStream).toHaveBeenCalledTimes(2)
    expect(fallback.doStream.mock.calls[1]).toEqual([expect.objectContaining({ temperature: 0.2 })])
  })

  it('does not switch models once an earlier step of the turn answered', async () => {
    const failure = upstreamError('UPSTREAM_UNAVAILABLE')
    const primary = streamingModel('text-only', [{ type: 'stream-start', warnings: [] }], failure)
    primary.doStream.mockImplementationOnce(streamingModel('text-only', [...text('Step one'), ...finish]).doStream)
    const fallback = streamingModel('vision', [...text('From vision'), ...finish])
    const model = await turnModel(primary.model, fallback.model, { ...userRetry, enabled: false })

    await streamThrough(model)
    const received = await streamThrough(model)

    expect(received.at(-1)).toEqual({ type: 'error', error: failure })
    expect(fallback.doStream).not.toHaveBeenCalled()
  })

  it('stops without switching on an error the policy does not list', async () => {
    const failure = upstreamError('AUTH_REQUIRED', 401)
    const primary = streamingModel('text-only', [{ type: 'stream-start', warnings: [] }], failure)
    const fallback = streamingModel('vision', [...text('From vision'), ...finish])

    const received = await runTurn(primary.model, fallback.model)

    expect(fallback.doStream).not.toHaveBeenCalled()
    expect(received.at(-1)).toEqual({ type: 'error', error: failure })
  })
})

describe('measureTurnBody', () => {
  const imageBytes = 'iVBORw0KGgo'.repeat(50_000)

  it.each([
    [
      'Anthropic',
      {
        system: 'You are a coding agent.',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is in this screenshot?' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageBytes } }
            ]
          }
        ]
      }
    ],
    [
      'Gemini',
      {
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'What is in this screenshot?' },
              { inlineData: { mimeType: 'image/png', data: imageBytes } }
            ]
          }
        ]
      }
    ]
  ])('counts the text of a %s body but not its image bytes, and notices the image', (_dialect, body) => {
    const measured = measureTurnBody(body)

    expect(measured.sendsImages).toBe(true)
    // The question still counts; only the image bytes are left out.
    expect(measured.inputTokens).toBeGreaterThan(5)
    expect(measured.inputTokens).toBeLessThan(200)
  })

  it('counts long ordinary text in full', () => {
    const text = 'word '.repeat(30_000)
    const measured = measureTurnBody({ messages: [{ role: 'user', content: [{ type: 'text', text }] }] })

    expect(measured.inputTokens).toBeGreaterThanOrEqual(measureTurnMessages(undefined, text, undefined).inputTokens)
    expect(measured.sendsImages).toBe(false)
  })
})

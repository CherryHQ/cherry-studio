import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createAnthropic } from '@ai-sdk/anthropic'
import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { generateText, type ModelMessage, type UIMessageChunk, wrapLanguageModel } from 'ai'
import { describe, expect, it } from 'vitest'

import { type AiRequestContext, fromAISDK, toAISDK } from '@cherrystudio/ai-core'
import { DEFAULT_CONTEXT_SETTINGS } from '@shared/data/types/contextSettings'
import type { CherryUIMessage } from '@shared/data/types/message'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeModel, makeProvider } from '../../../../__tests__/fixtures'
import { omitCompactedAnthropicThinking } from '../../../../messages/anthropicThinking'
import { toModelMessages } from '../../../../messages/messageRules'
import { anthropicThinkingBindingFeature } from '../../../../runtime/aiSdk/params/features/anthropicThinkingBinding'
import { buildContextOptions } from '../../../../runtime/aiSdk/params/features/contextBuild'
import { conversationStateReplayFeature } from '../../../../runtime/aiSdk/params/features/conversationStateReplay'
import type { RequestScope } from '../../../../runtime/aiSdk/params/scope'
import { createRetryableWrap } from '../../../../runtime/aiSdk/retry/createRetryableWrap'
import { dropEmptyContentParts } from '../../../../streamManager/persistence/PersistenceBackend'
import { pipeStreamLoop } from '../../../../streamManager/pipeStreamLoop'
import { withReasoningTimingMetadata } from '../../../../streamManager/withReasoningTimingMetadata'
import { createAihubmix } from '../../aihubmix/aihubmixProvider'

const modelId = 'claude-sonnet-5-5'
const directURL = 'https://api.anthropic.com/v1'
const beta = 'thinking-binding-controls-2026-08-01'
const question = { role: 'user', content: [{ type: 'text', text: 'Earlier question.' }] } as const
const prompt: LanguageModelV3CallOptions['prompt'] = [
  { ...question, content: [...question.content] },
  {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: '', providerOptions: { anthropic: { signature: 'signed-by-claude' } } },
      { type: 'text', text: 'Earlier answer.' }
    ]
  },
  { role: 'user', content: [{ type: 'text', text: 'Follow up.' }] }
]

const signatureError = 'Invalid `signature` in `thinking` block. The block is bound to a different conversation.'
function rejectRequest(message = signatureError) {
  return Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status: 400 })
}

async function withThinkingRetry(scope: RequestScope, sdkModel: LanguageModelV3, requestRepairRetries = 3) {
  const context = { middlewares: [] } as unknown as AiRequestContext
  if (anthropicThinkingBindingFeature.applies?.(scope)) {
    for (const plugin of anthropicThinkingBindingFeature.contributeModelAdapters?.(scope) ?? []) {
      await plugin.configureContext?.(context)
    }
  }
  const model = context.middlewares?.length
    ? wrapLanguageModel({ model: sdkModel, middleware: context.middlewares })
    : sdkModel
  const wrap = createRetryableWrap({
    fallbacks: [],
    requestRepairRetries,
    retryPolicy: { enabled: false, maxAttempts: 3, backoffEnabled: false, fallbackModelIds: [] }
  })
  return wrap?.(model) ?? model
}

async function send({
  respond,
  stream = false,
  requestRepairRetries = 3,
  providerId = 'anthropic',
  baseURL = directURL,
  wireModel = modelId,
  contextOwner,
  callOptions
}: {
  respond?: (body: unknown) => Response | undefined
  stream?: boolean
  requestRepairRetries?: number
  providerId?: string
  baseURL?: string
  wireModel?: string
  contextOwner?: 'caller'
  callOptions?: Partial<LanguageModelV3CallOptions>
} = {}) {
  const scope = {
    request: { contextOwner },
    provider: { id: providerId },
    sdkConfig: { providerId: 'anthropic', modelId: wireModel, providerSettings: { baseURL } }
  } as unknown as RequestScope
  let body: unknown
  let headers = new Headers()
  const sdkModel = createAnthropic({
    apiKey: 'test',
    baseURL,
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body))
      headers = new Headers(init?.headers)
      const response = respond?.(body)
      if (response) return response
      return Response.json({
        id: 'message',
        type: 'message',
        role: 'assistant',
        model: wireModel,
        content: [{ type: 'text', text: 'Answer.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 }
      })
    }
  })(wireModel)
  const wrapped = await withThinkingRetry(scope, sdkModel, requestRepairRetries)
  if (stream) await wrapped.doStream({ prompt, ...callOptions })
  else await wrapped.doGenerate({ prompt, ...callOptions })
  return { body, headers }
}

describe('Bedrock Claude thinking replay', () => {
  const wireModel = 'us.anthropic.claude-opus-4-6-v1'
  const missing = 'messages.1.content.0.thinking.signature: Field required'
  const history: LanguageModelV3CallOptions['prompt'] = [
    prompt[0],
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'Other model', providerOptions: { anthropic: { signature: 'foreign' } } },
        { type: 'reasoning', text: 'Legacy' },
        { type: 'reasoning', text: 'Native', providerOptions: { bedrock: { signature: 'aws' } } },
        { type: 'reasoning', text: '', providerOptions: { bedrock: { redactedData: 'opaque' } } },
        { type: 'text', text: 'Answer' }
      ]
    },
    prompt[2]
  ]
  const retained = [
    { reasoningContent: { reasoningText: { text: 'Native', signature: 'aws' } } },
    { reasoningContent: { redactedReasoning: { data: 'opaque' } } },
    { text: 'Answer' }
  ]

  async function bedrockModel(bodies: unknown[], rejection?: string, stream = false) {
    const sdkModel = createAmazonBedrock({
      region: 'us-east-1',
      apiKey: 'fixture',
      fetch: async (_, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        if (rejection && (stream || bodies.length === 1)) {
          return Response.json({ message: rejection, type: 'ValidationException' }, { status: 400 })
        }
        return Response.json({
          output: { message: { role: 'assistant', content: [{ text: 'OK' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 }
        })
      }
    })(wireModel)
    const scope = {
      request: {},
      model: makeModel({ id: `aws-bedrock::${wireModel}`, apiModelId: wireModel, providerId: 'aws-bedrock' }),
      sdkConfig: { providerId: 'bedrock', modelId: wireModel, providerSettings: {} }
    } as unknown as RequestScope
    return withThinkingRetry(scope, sdkModel)
  }

  async function call(bodies: unknown[], rejection: string, stream = false, input = history) {
    const model = await bedrockModel(bodies, rejection, stream)
    return stream ? model.doStream({ prompt: input }) : model.doGenerate({ prompt: input })
  }

  it('replays a Bedrock signature from a metadata-only delta on the first request', async () => {
    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: 'start' })
        controller.enqueue({ type: 'reasoning-start', id: 'r' })
        controller.enqueue({ type: 'reasoning-delta', id: 'r', delta: 'Native' })
        controller.enqueue({
          type: 'reasoning-delta',
          id: 'r',
          delta: '',
          providerMetadata: { bedrock: { signature: 'aws' } }
        })
        controller.enqueue({ type: 'reasoning-end', id: 'r' })
        controller.enqueue({ type: 'text-start', id: 't' })
        controller.enqueue({ type: 'text-delta', id: 't', delta: 'Answer' })
        controller.enqueue({ type: 'text-end', id: 't' })
        controller.enqueue({ type: 'finish' })
        controller.close()
      }
    })
    const { finalMessage } = await pipeStreamLoop(withReasoningTimingMetadata(stream), new AbortController().signal, {
      onChunk: () => {}
    })
    if (!finalMessage) throw new Error('Missing assistant message')
    const messages = await toModelMessages([{ ...finalMessage, parts: dropEmptyContentParts(finalMessage.parts) }])
    const bodies: unknown[] = []
    await generateText({
      model: await bedrockModel(bodies),
      maxRetries: 0,
      messages: [{ role: 'user', content: 'Question' }, ...messages, { role: 'user', content: 'Next' }]
    })
    expect(bodies).toMatchObject([{ messages: [{}, { content: [retained[0], retained[2]] }, {}] }])
  })

  it('keeps accepted Bedrock history and retries only rejected unsigned blocks', async () => {
    const bodies: unknown[] = []
    await call(bodies, missing)
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toMatchObject({
      messages: [
        {},
        {
          content: [
            { reasoningContent: { reasoningText: { text: 'Other model' } } },
            { reasoningContent: { reasoningText: { text: 'Legacy' } } },
            ...retained
          ]
        },
        {}
      ]
    })
    expect(JSON.stringify(bodies[0])).not.toContain('foreign')
    expect(bodies[1]).toMatchObject({ messages: [{}, { content: retained }, {}] })
    const accepted: unknown[] = []
    const model = await bedrockModel(accepted)
    await model.doGenerate({ prompt: history })
    expect(accepted).toEqual([bodies[0]])
  })

  it('repairs a missing signature once on converse-stream', async () => {
    const bodies: unknown[] = []
    await expect(
      call(
        bodies,
        "The model requires the 'signature' field in the thinking section of the response but it is missing.",
        true
      )
    ).rejects.toThrow()
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toMatchObject({ messages: [{}, { content: retained }, {}] })
  })

  it('does not retry a generic validation error or strip thinking in the current turn', async () => {
    const bodies: unknown[] = []
    await expect(call(bodies, 'messages.1.content.0.text: Field required')).rejects.toThrow()
    expect(bodies).toHaveLength(1)
    const active: unknown[] = []
    await expect(call(active, missing, false, history.slice(0, 2))).rejects.toThrow()
    expect(active).toHaveLength(1)
    const signed: unknown[] = []
    await expect(
      call(signed, missing, false, [
        prompt[0],
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Native', providerOptions: { bedrock: { signature: 'aws' } } },
            { type: 'text', text: 'Answer' }
          ]
        },
        prompt[2]
      ])
    ).rejects.toThrow()
    expect(signed).toHaveLength(1)
  })
})

describe('Anthropic Messages thinking binding', () => {
  it('keeps Anthropic state on its AiHubMix route across URL and protocol changes', async () => {
    const originalUrl = 'https://fixture.invalid/anthropic/v1'
    const anotherUrl = 'https://fixture.invalid/other/v1'
    const signed = { type: 'thinking', thinking: '', signature: 'signed-original' }
    const redacted = { type: 'redacted_thinking', data: 'opaque-original' }
    const thought = { type: 'thinking', thinking: 'Private thinking', signature: 'signed-thinking' }
    const state = [signed, redacted, thought]
    const answer = { type: 'text', text: 'Visible reply' }
    const requests: Array<{ url: string; body: unknown }> = []
    const modelAt = async (baseURL: string, isAnthropic = true) => {
      const endpointType = isAnthropic ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      const wireModel = isAnthropic ? modelId : 'gemini-3-flash-preview'
      const providerSettings = {
        apiKey: 'fixture',
        baseURL: 'https://fixture.invalid/v1',
        endpointBaseURLs: { [endpointType]: baseURL },
        fetch: async (url, init) => {
          requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
          if (!isAnthropic) {
            return Response.json({
              candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini answer' }] }, finishReason: 'STOP' }]
            })
          }
          return Response.json({
            id: 'message',
            type: 'message',
            role: 'assistant',
            model: modelId,
            content: [...state, answer],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 }
          })
        }
      } satisfies Parameters<typeof createAihubmix>[0]
      const scope = {
        replayRouteId: `${wireModel}:${baseURL}`,
        request: {},
        provider: { id: 'aihubmix' },
        model: makeModel({ id: `aihubmix::${wireModel}`, apiModelId: wireModel, providerId: 'aihubmix' }),
        endpointType,
        sdkConfig: { modelId: wireModel, providerId: 'aihubmix', providerSettings }
      } as RequestScope
      const context = { middlewares: [] } as unknown as AiRequestContext
      const feature = conversationStateReplayFeature
      if (feature.applies?.(scope)) {
        for (const plugin of feature.contributeModelAdapters?.(scope) ?? []) {
          await plugin.configureContext?.(context)
        }
      }
      return wrapLanguageModel({
        model: createAihubmix(providerSettings)(wireModel),
        middleware: context.middlewares ?? []
      })
    }

    const first = await generateText({ model: await modelAt(originalUrl), prompt: 'Question', maxRetries: 0 })
    const messages: ModelMessage[] = [
      { role: 'user', content: 'Question' },
      ...first.response.messages,
      { role: 'user', content: 'Follow-up' }
    ]
    await generateText({
      model: await modelAt('https://fixture.invalid/gemini/v1beta', false),
      messages,
      maxRetries: 0
    })
    expect(requests.at(-1)?.body).toMatchObject({
      contents: [{}, { role: 'model', parts: [{ text: answer.text }] }, {}]
    })
    for (const baseURL of [anotherUrl, originalUrl]) {
      await generateText({
        model: await modelAt(baseURL),
        messages,
        maxRetries: 0
      })
      expect(requests.at(-1)).toMatchObject({
        url: `${baseURL}/messages`,
        body: {
          messages: [
            { role: 'user' },
            { role: 'assistant', content: baseURL === originalUrl ? [...state, answer] : [answer] },
            { role: 'user' }
          ]
        }
      })
    }
  })

  it('sends the original signed thinking and delegates prefix mismatch handling to Claude', async () => {
    const { body, headers } = await send({
      callOptions: { providerOptions: { anthropic: { thinking: { type: 'adaptive', display: 'summarized' } } } }
    })
    expect(body).toMatchObject({
      thinking: {
        type: 'adaptive',
        display: 'summarized',
        block_binding: { prefix_mismatch_behavior: 'drop_block' }
      },
      messages: expect.arrayContaining([
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: 'signed-by-claude' },
            { type: 'text', text: 'Earlier answer.' }
          ]
        }
      ])
    })
    expect(headers.get('anthropic-beta')).toContain(beta)
  })

  it('negotiates binding for a copied connection to the official endpoint', async () => {
    const { body, headers } = await send({ providerId: 'copy' })
    expect(headers.get('anthropic-beta')).toContain(beta)
    expect(body).toMatchObject({ thinking: { block_binding: { prefix_mismatch_behavior: 'drop_block' } } })
  })

  it.each([
    { providerId: 'custom', wireModel: 'claude-haiku-5-5' },
    { providerId: 'anthropic', wireModel: modelId },
    { providerId: 'custom', wireModel: modelId, thinking: { type: 'between_tools' } }
  ])('retains accepted history signatures on compatible endpoints %#', async ({ providerId, wireModel, thinking }) => {
    const { body, headers } = await send({
      providerId,
      wireModel,
      baseURL: 'https://gateway.example/v1',
      callOptions: { providerOptions: { anthropic: { thinking } } }
    })
    expect(headers.get('anthropic-beta') ?? '').not.toContain(beta)
    expect(JSON.stringify(body)).toContain('signed-by-claude')
  })

  it.each([
    { label: 'a generic 400', message: 'Bad Request' },
    { label: 'a request signature', message: 'Invalid signature in request' },
    { label: 'caller ownership', contextOwner: 'caller' as const },
    { label: 'an official endpoint', baseURL: directURL },
    { label: 'disabled repairs', requestRepairRetries: 0 },
    { label: 'disabled replay', callOptions: { providerOptions: { anthropic: { sendReasoning: false } } } },
    { label: 'no history', callOptions: { prompt: [prompt[0]] } }
  ])('does not repair $label', async ({ message, ...options }) => {
    const calls: unknown[] = []
    await expect(
      send({
        baseURL: 'https://gateway.example/v1',
        ...options,
        respond(body) {
          calls.push(body)
          return rejectRequest(message)
        }
      })
    ).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('does not retry a cancelled request after a signature rejection', async () => {
    const controller = new AbortController()
    let calls = 0
    await expect(
      send({
        baseURL: 'https://gateway.example/v1',
        callOptions: { abortSignal: controller.signal },
        respond() {
          calls++
          controller.abort()
          return rejectRequest()
        }
      })
    ).rejects.toThrow()
    expect(calls).toBe(1)
  })

  it.each([false, true])('stops after one rejected repair (stream %s)', async (stream) => {
    const calls: unknown[] = []
    await expect(
      send({
        baseURL: 'https://gateway.example/v1',
        stream,
        respond(body) {
          calls.push(body)
          return rejectRequest()
        }
      })
    ).rejects.toThrow()
    expect(calls).toHaveLength(2)
    expect(JSON.stringify(calls[0])).toContain('signed-by-claude')
    expect(JSON.stringify(calls[1])).not.toContain('signed-by-claude')
  })

  it('repairs a rejected history without changing the current tool chain', async () => {
    const step = (id: string): LanguageModelV3CallOptions['prompt'] => [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '', providerOptions: { anthropic: { signature: id } } },
          { type: 'tool-call', toolCallId: id, toolName: 'lookup', input: {} }
        ]
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: id, toolName: 'lookup', output: { type: 'text', value: 'Found' } }]
      }
    ]
    const calls: unknown[] = []
    const { body } = await send({
      wireModel: 'claude-haiku-5-5',
      respond(request) {
        calls.push(request)
        return calls.length === 1 ? rejectRequest() : undefined
      },
      providerId: 'custom',
      baseURL: 'https://gateway.example/v1',
      callOptions: {
        prompt: [prompt[0], ...step('old'), prompt[1], prompt[2], ...step('first'), ...step('second')],
        tools: [{ type: 'function', name: 'lookup', inputSchema: { type: 'object' } }]
      }
    })
    expect(calls).toHaveLength(2)
    expect(JSON.stringify(calls[0])).toContain('signed-by-claude')
    expect(body).toMatchObject({
      messages: [
        {},
        { content: [{ type: 'tool_use', id: 'old' }] },
        { content: [{ type: 'tool_result', tool_use_id: 'old' }] },
        { content: [{ type: 'text', text: 'Earlier answer.' }] },
        {},
        {
          content: [
            { type: 'thinking', signature: 'first' },
            { type: 'tool_use', id: 'first' }
          ]
        },
        {},
        {
          content: [
            { type: 'thinking', signature: 'second' },
            { type: 'tool_use', id: 'second' }
          ]
        },
        {}
      ]
    })
  })

  it.each([
    { baseURL: 'https://gateway.example/v1' },
    { baseURL: 'https://api.anthropic.com.gateway.example/v1' },
    { wireModel: 'claude-sonnet-4-6' },
    { contextOwner: 'caller' as const },
    { callOptions: { prompt: [prompt[0]] } },
    { callOptions: { providerOptions: { anthropic: { thinking: { type: 'between_tools' } } } } },
    { callOptions: { providerOptions: { anthropic: { sendReasoning: false } } } }
  ])('keeps the beta off for an ineligible request %#', async (options) => {
    const { body, headers } = await send(options)
    expect(headers.get('anthropic-beta') ?? '').not.toContain(beta)
    expect(JSON.stringify(body)).not.toContain('block_binding')
  })

  it('leaves an explicit prefix-error policy in place', async () => {
    const { body } = await send({
      callOptions: {
        providerOptions: {
          anthropic: { thinking: { type: 'adaptive', blockBinding: { prefixMismatchBehavior: 'error' } } }
        }
      }
    })
    expect(body).toMatchObject({ thinking: { block_binding: { prefix_mismatch_behavior: 'error' } } })
  })

  it('keeps the compacted tail and tool result valid on a compatible endpoint', async () => {
    const compacted: LanguageModelV3CallOptions['prompt'] = [
      { role: 'user', content: [{ type: 'text', text: 'Summary of earlier messages.' }] },
      {
        role: 'assistant',
        content: [{ type: 'reasoning', text: '', providerOptions: { anthropic: { signature: 'thinking-only' } } }]
      },
      { role: 'user', content: [{ type: 'text', text: 'Please look this up.' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: '',
            providerOptions: { anthropic: { redactedData: 'redacted-before-compaction' } }
          },
          { type: 'tool-call', toolName: 'lookup', toolCallId: 'tool-one', input: { query: 'date' } }
        ]
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolName: 'lookup',
            toolCallId: 'tool-one',
            output: { type: 'text', value: 'Found it.' }
          }
        ]
      }
    ]
    const { body, headers } = await send({
      baseURL: 'https://gateway.example/v1',
      callOptions: {
        prompt: omitCompactedAnthropicThinking(compacted),
        tools: [{ type: 'function', name: 'lookup', inputSchema: { type: 'object' } }]
      }
    })
    expect(headers.get('anthropic-beta') ?? '').not.toContain(beta)
    expect(body).toMatchObject({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Summary of earlier messages.' },
            { type: 'text', text: 'Please look this up.' }
          ]
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tool-one', name: 'lookup', input: { query: 'date' } }]
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-one' }] }
      ]
    })
    expect(JSON.stringify(body)).not.toContain('redacted-before-compaction')
    expect(JSON.stringify(compacted)).toContain('redacted-before-compaction')
  })

  it.each([
    ['cherryin', 'anthropic/claude-sonnet-5.5', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, true],
    ['cherryin', 'gpt-4o', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, false],
    ['aihubmix', modelId, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, true],
    ['aihubmix', modelId, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, true],
    ['aihubmix', 'gpt-4o', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, false]
  ] as const)(
    'applies sliding-window thinking rules for %s model %s with %s configured',
    async (providerId, wireModel, endpointType, stripsThinking) => {
      const scope = {
        aiSdkProviderId: providerId,
        provider: makeProvider({ id: providerId, defaultChatEndpoint: endpointType }),
        endpointType,
        sdkConfig: { modelId: wireModel },
        request: { conversation: { id: 'topic' } },
        model: { id: `${providerId}::${wireModel}`, contextWindow: 8_000 },
        contextSettings: DEFAULT_CONTEXT_SETTINGS,
        compressionModel: null,
        registry: { getAll: () => [] }
      } as unknown as RequestScope
      const trim = buildContextOptions(scope)?.onBeforeCompress
      if (!trim) throw new Error('Expected the sliding-window fallback')

      const oldText = 'Large earlier input. '.repeat(2_000)
      const history = fromAISDK([
        { role: 'user', content: [{ type: 'text', text: oldText }] },
        ...prompt,
        { role: 'assistant', content: [{ type: 'text', text: 'Keep this answer.' }] }
      ])
      const unchanged = await trim(history, { currentTokens: 1_000, limit: 8_000 })
      expect(JSON.stringify(toAISDK(unchanged ?? []))).toContain('signed-by-claude')

      const kept = await trim(history, { currentTokens: 12_000, limit: 8_000 })
      const trimmed = JSON.stringify(toAISDK(kept ?? []))
      expect(trimmed).not.toContain(oldText)
      expect(trimmed).toContain('Earlier answer.')
      expect(trimmed).toContain('Keep this answer.')
      expect(trimmed.includes('signed-by-claude')).toBe(!stripsThinking)
    }
  )

  it('persists and replays empty signed and redacted thinking without local fingerprints', async () => {
    const assistant: CherryUIMessage = {
      role: 'assistant',
      id: 'reply',
      parts: [
        { type: 'reasoning', text: '', providerMetadata: { anthropic: { signature: 'signed-by-claude' } } },
        { type: 'reasoning', text: '', providerMetadata: { anthropic: { redactedData: 'opaque' } } },
        { type: 'text', text: 'Answer.' }
      ]
    }
    const messages = await toModelMessages(
      [{ ...assistant, parts: dropEmptyContentParts(assistant.parts) }],
      undefined,
      undefined,
      undefined,
      { preserveEmptyAnthropicThinking: true }
    )
    expect(messages).toMatchObject([
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '', providerOptions: { anthropic: { signature: 'signed-by-claude' } } },
          { type: 'reasoning', text: '', providerOptions: { anthropic: { redactedData: 'opaque' } } },
          { type: 'text', text: 'Answer.' }
        ]
      }
    ])
  })
})

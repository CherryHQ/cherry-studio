import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3Message,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage
} from '@ai-sdk/provider'
import { describe, expect, it, vi } from 'vitest'

import {
  applyQwenEnableThinkingProviderOptions,
  createAnchoredReasoningExtraction,
  createAnthropicCacheMiddleware,
  createAnthropicThinkingBindingMiddleware,
  createBedrockAnthropicCacheMiddleware,
  createDeepseekDsmlParserMiddleware,
  createDeepseekResponsesReasoningReplayMiddleware,
  createDeepseekResponsesToolOrderMiddleware,
  createGatewayAnthropicCacheMiddleware,
  createGrokReasoningReplayMiddleware,
  createNoThinkMiddleware,
  createOmitSignedGeminiWhitespaceMiddleware,
  createOpenrouterReasoningMiddleware,
  createOverflowRecoveryMiddleware,
  createProviderErrorBoundaryMiddleware,
  createQwenAnthropicWebToolsMiddleware,
  createQwenEnableThinkingMiddleware,
  createQwenThinkingMiddleware,
  createReplayMiddleware,
  createStripReasoningReplayMiddleware,
  createToolSchemaCompatibilityMiddleware,
  DSML_TOOL_CALLS_CLOSE,
  DSML_TOOL_CALLS_OPEN,
  gatewayUsageNormalizeMiddleware,
  geminiCompatibleToolSignatures,
  QWEN_ANTHROPIC_CLIENT_IDENTIFIER,
  transformAnthropicCacheParams,
  transformBedrockCacheParams
} from '../middlewares'
import {
  ANTHROPIC_INTERLEAVED_THINKING_BETA,
  ANTHROPIC_WEB_SEARCH_BETA,
  hasAnthropicThinkingCredential,
  mergeAnthropicBetaHeader,
  omitCompactedAnthropicThinking,
  resolveAnthropicBetaHeaders
} from '../wire'

const baseUsage: LanguageModelV3Usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 }
}

const dummyModel = {
  specificationVersion: 'v3',
  provider: 'test',
  modelId: 'test-model',
  supportedUrls: {},
  doGenerate: vi.fn(),
  doStream: vi.fn()
}

function streamFrom(parts: LanguageModelV3StreamPart[]): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    }
  })
}

async function readStream(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3StreamPart[]> {
  const reader = stream.getReader()
  const out: LanguageModelV3StreamPart[] = []
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    out.push(next.value)
  }
  return out
}

function callTransform(
  mw: ReturnType<typeof createAnthropicThinkingBindingMiddleware>,
  params: LanguageModelV3CallOptions
) {
  return mw.transformParams!({ params, type: 'generate', model: dummyModel })
}

describe('@cherrystudio/model-runtime middlewares', () => {
  it('detects and strips compacted Anthropic thinking credentials cleanly', () => {
    expect(hasAnthropicThinkingCredential({ anthropic: { signature: 'sig-1' } })).toBe(true)
    expect(hasAnthropicThinkingCredential({ anthropic: { redactedData: 'enc-1' } })).toBe(true)
    expect(hasAnthropicThinkingCredential({ anthropic: {} })).toBe(false)

    const prompt: LanguageModelV3Message[] = [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'internal', providerOptions: { anthropic: { signature: 'sig-1' } } },
          { type: 'text', text: 'answer' }
        ]
      }
    ]
    expect(omitCompactedAnthropicThinking(prompt)).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }
    ])
  })

  it('extracts DSML tool calls across partial stream boundaries and non-streaming responses', async () => {
    const mw = createDeepseekDsmlParserMiddleware({ generateToolCallId: () => 'call-1' })

    const { stream } = await mw.wrapStream!({
      doStream: async () => ({
        stream: streamFrom([
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'Hello <｜｜DSML' },
          {
            type: 'text-delta',
            id: 't1',
            delta:
              '｜｜tool_calls><｜｜DSML｜｜invoke name="search"><｜｜DSML｜｜parameter name="q" string="true">cats</｜｜DSML｜｜parameter></｜｜DSML｜｜invoke></｜｜DSML｜｜tool_calls>'
          },
          { type: 'text-end', id: 't1' },
          { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: baseUsage }
        ])
      }),
      params: { prompt: [] },
      model: dummyModel
    })

    const parts = await readStream(stream)
    expect(parts.some((part) => part.type === 'tool-call' && part.toolName === 'search')).toBe(true)
    expect(parts.at(-1)).toMatchObject({ type: 'finish', finishReason: { unified: 'tool-calls' } })

    const gen = await mw.wrapGenerate!({
      doGenerate: async () => ({
        content: [
          {
            type: 'text',
            text: `Pre ${DSML_TOOL_CALLS_OPEN}<｜｜DSML｜｜invoke name="calc"><｜｜DSML｜｜parameter name="n" string="false">42</｜｜DSML｜｜parameter></｜｜DSML｜｜invoke>${DSML_TOOL_CALLS_CLOSE}`
          }
        ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: baseUsage,
        warnings: []
      }),
      params: { prompt: [] },
      model: dummyModel
    })
    expect(gen.content).toEqual([
      { type: 'text', text: 'Pre ' },
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'calc', input: '{"n":42}' }
    ])
    expect(gen.finishReason.unified).toBe('tool-calls')
  })

  it('extracts anchored leading reasoning blocks and preserves literal tags inside answers', async () => {
    const mw = createAnchoredReasoningExtraction('think')
    const gen = await mw.wrapGenerate!({
      doGenerate: async () => ({
        content: [{ type: 'text', text: '  <think>step 1</think>Final <think>literal</think>' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: baseUsage,
        warnings: []
      }),
      params: { prompt: [] },
      model: dummyModel
    })
    expect(gen.content).toEqual<LanguageModelV3Content[]>([
      { type: 'reasoning', text: 'step 1' },
      { type: 'text', text: '  Final <think>literal</think>' }
    ])

    const { stream } = await mw.wrapStream!({
      doStream: async () => ({
        stream: streamFrom([
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: '<thi' },
          { type: 'text-delta', id: 't1', delta: 'nk>plan</think>done' },
          { type: 'text-end', id: 't1' }
        ])
      }),
      params: { prompt: [] },
      model: dummyModel
    })
    const streamParts = await readStream(stream)
    expect(
      streamParts
        .filter((part) => part.type === 'reasoning-delta')
        .map((part) => part.delta)
        .join('')
    ).toBe('plan')
    expect(
      streamParts
        .filter((part) => part.type === 'text-delta')
        .map((part) => part.delta)
        .join('')
    ).toBe('done')
  })

  it('normalizes tool schemas for Gemini, Responses, and CherryIn chat', async () => {
    const geminiMw = createToolSchemaCompatibilityMiddleware({
      isGeminiEndpoint: true,
      isChatGeminiModel: false,
      isCherryInChatEndpoint: false,
      isResponsesEndpoint: false
    })
    const geminiTransformed = await callTransform(geminiMw, {
      prompt: [],
      tools: [
        {
          type: 'function',
          name: 'bad_array',
          inputSchema: { type: 'object', properties: { items: { type: 'array' } } }
        },
        {
          type: 'function',
          name: 'good_tool',
          inputSchema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            additionalProperties: false,
            properties: {
              count: { type: 'integer', enum: [1, 2] },
              note: { type: 'string', pattern: '(?<invalid' }
            }
          }
        }
      ]
    })
    expect(geminiTransformed.tools).toHaveLength(1)
    expect(geminiTransformed.tools?.[0]).toMatchObject({
      name: 'good_tool',
      inputSchema: {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          note: { type: 'string' }
        }
      }
    })

    const responsesMw = createToolSchemaCompatibilityMiddleware({
      isGeminiEndpoint: false,
      isChatGeminiModel: false,
      isCherryInChatEndpoint: false,
      isResponsesEndpoint: true
    })
    const responsesTransformed = await callTransform(responsesMw, {
      prompt: [],
      tools: [{ type: 'function', name: 't', inputSchema: { type: 'object', properties: {} } }]
    })
    expect(responsesTransformed.tools?.[0]).toMatchObject({ strict: false })
  })

  it('applies Anthropic cache breakpoints, translates them to Bedrock, and sets Gateway cache/usage', async () => {
    const cached = await transformAnthropicCacheParams(
      {
        prompt: [
          { role: 'system', content: 'sys '.repeat(120) },
          { role: 'user', content: [{ type: 'text', text: 'u '.repeat(120) }] }
        ]
      },
      {
        enabled: true,
        ttl: '1h',
        tokenThreshold: 50,
        cacheSystemMessage: true,
        cacheLastNMessages: 1
      }
    )
    expect(cached.prompt[0].providerOptions?.anthropic).toEqual({
      cacheControl: { type: 'ephemeral', ttl: '1h' }
    })

    const cacheMw = createAnthropicCacheMiddleware({
      enabled: false,
      ttl: '5m',
      tokenThreshold: 50,
      cacheSystemMessage: true,
      cacheLastNMessages: 1
    })
    expect((await callTransform(cacheMw, { prompt: [] })).prompt).toEqual([])

    const bedrock = transformBedrockCacheParams(cached, true)
    expect(bedrock.prompt[0].providerOptions?.bedrock).toEqual({
      cachePoint: { type: 'default', ttl: '1h' }
    })
    const bedrockMw = createBedrockAnthropicCacheMiddleware(false)
    expect((await callTransform(bedrockMw, cached)).prompt[0].providerOptions?.bedrock).toEqual({
      cachePoint: { type: 'default' }
    })

    const gwCache = await callTransform(createGatewayAnthropicCacheMiddleware({ ttl: '1h' }), { prompt: [] })
    expect(gwCache.providerOptions?.gateway).toEqual({ caching: 'auto', cache_ttl: '1h' })

    const gwResult = await gatewayUsageNormalizeMiddleware.wrapGenerate!({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          raw: { cache_read_input_tokens: 40, cache_creation_input_tokens: 10 }
        } as unknown as LanguageModelV3Usage,
        warnings: []
      }),
      params: { prompt: [] },
      model: dummyModel
    })
    expect(gwResult.usage.inputTokens).toEqual({ total: 100, noCache: 50, cacheRead: 40, cacheWrite: 10 })
  })

  it('handles Anthropic thinking binding, DeepSeek Responses replay/order, Grok, OpenRouter, Strip, NoThink, and Qwen', async () => {
    const binding = await callTransform(createAnthropicThinkingBindingMiddleware(), {
      prompt: [
        {
          role: 'assistant',
          content: [{ type: 'reasoning', text: 't', providerOptions: { anthropic: { signature: 's' } } }]
        }
      ]
    })
    expect(binding.providerOptions?.anthropic?.thinking).toEqual({
      type: 'adaptive',
      blockBinding: { prefixMismatchBehavior: 'drop_block' }
    })

    const dsReasoning = await callTransform(createDeepseekResponsesReasoningReplayMiddleware(), {
      prompt: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'r' }] }]
    })
    expect((dsReasoning.prompt[0].content[0] as { providerOptions?: unknown }).providerOptions).toEqual({
      openai: { rawReasoningContent: true }
    })

    const dsOrder = await callTransform(createDeepseekResponsesToolOrderMiddleware(), {
      prompt: [
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', toolCallId: 'c1', toolName: 'fn', input: '{}' },
            { type: 'text', text: 'narrating' }
          ]
        },
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'fn', output: { type: 'text', value: 'ok' } }]
        }
      ]
    })
    expect((dsOrder.prompt[0].content as Array<{ type: string }>).map((part) => part.type)).toEqual([
      'text',
      'tool-call'
    ])

    const grokMw = createGrokReasoningReplayMiddleware({ providerId: 'grok-cli', modelId: 'grok-4', isGrokCli: true })
    const grokGen = await grokMw.wrapGenerate!({
      doGenerate: async () => ({
        content: [{ type: 'reasoning', text: 'x' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: baseUsage,
        warnings: []
      }),
      params: { prompt: [] },
      model: dummyModel
    })
    expect(grokGen.content[0]).toMatchObject({
      providerMetadata: { grokCli: { providerId: 'grok-cli', modelId: 'grok-4' } }
    })

    const orMw = createOpenrouterReasoningMiddleware({ generateId: () => 'or-1' })
    const orGen = await orMw.wrapGenerate!({
      doGenerate: async () => ({
        content: [
          { type: 'reasoning', text: 'a [REDACTED]b' },
          { type: 'text', text: 'hi' }
        ],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: baseUsage,
        warnings: []
      }),
      params: { prompt: [] },
      model: dummyModel
    })
    expect(orGen.content[0]).toEqual({ type: 'reasoning', text: 'a b' })

    const stripped = await callTransform(createStripReasoningReplayMiddleware(), {
      prompt: [
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'hidden' },
            { type: 'text', text: 'visible' }
          ]
        }
      ]
    })
    expect(stripped.prompt[0].content).toEqual([{ type: 'text', text: 'visible' }])

    const noThink = await callTransform(createNoThinkMiddleware(), {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
    })
    expect(noThink.prompt[0].content).toEqual([{ type: 'text', text: 'hello /no_think' }])

    const qwen = await callTransform(createQwenThinkingMiddleware(true), {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]
    })
    expect(qwen.prompt[0].content).toEqual([{ type: 'text', text: 'hello /think' }])
  })

  it('recovers from context overflow with pure structural prefix matching and enforces error boundary', async () => {
    class OverflowErr extends Error {}
    const compact = vi.fn(
      async (): Promise<LanguageModelV3Message[]> => [{ role: 'user', content: [{ type: 'text', text: 'short' }] }]
    )
    const mw = createOverflowRecoveryMiddleware({ compact, isOverflowError: (e) => e instanceof OverflowErr })

    const basePrompt: LanguageModelV3Message[] = [{ role: 'user', content: [{ type: 'text', text: 'long' }] }]
    const doGenerate = vi.fn(async () => {
      throw new OverflowErr('overflow')
    })
    const modelDoGenerate = vi.fn(async ({ prompt }: LanguageModelV3CallOptions) => ({
      content: [{ type: 'text' as const, text: JSON.stringify(prompt.length) }],
      finishReason: { unified: 'stop' as const, raw: 'stop' },
      usage: baseUsage,
      warnings: []
    }))

    const first = await mw.wrapGenerate!({
      doGenerate,
      params: { prompt: basePrompt },
      model: { ...dummyModel, doGenerate: modelDoGenerate }
    })
    expect(first.content).toEqual([{ type: 'text', text: '1' }])
    expect(compact).toHaveBeenCalledTimes(1)

    const second = await mw.wrapGenerate!({
      doGenerate,
      params: {
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'long' }] },
          { role: 'user', content: [{ type: 'text', text: 'next' }] }
        ]
      },
      model: { ...dummyModel, doGenerate: modelDoGenerate }
    })
    expect(second.content).toEqual([{ type: 'text', text: '2' }])
    expect(compact).toHaveBeenCalledTimes(1)

    const boundary = createProviderErrorBoundaryMiddleware((err) => new OverflowErr(`wrapped:${String(err)}`))
    await expect(
      boundary.wrapGenerate!({
        doGenerate: async () => {
          throw 'boom'
        },
        params: { prompt: [] },
        model: dummyModel
      })
    ).rejects.toThrow('wrapped:boom')
  })

  it('handles Qwen web tools, Qwen enable_thinking, Anthropic beta headers, Gemini signatures, and replay middleware', async () => {
    const qwenWeb = await callTransform(createQwenAnthropicWebToolsMiddleware(), {
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'search news' }] }],
      tools: [{ type: 'provider', id: 'anthropic.web_search_20250305', name: 'web_search', args: {} }]
    })
    expect(qwenWeb.prompt[0]).toEqual({ role: 'system', content: QWEN_ANTHROPIC_CLIENT_IDENTIFIER })

    const directEnable = applyQwenEnableThinkingProviderOptions({ custom: { x: 1 } }, 'openaiCompatible', true)
    expect(directEnable).toEqual({ custom: { x: 1 }, openaiCompatible: { enable_thinking: true } })
    const qwenEnable = await callTransform(createQwenEnableThinkingMiddleware('dashscope', false), { prompt: [] })
    expect(qwenEnable.providerOptions).toEqual({ dashscope: { enable_thinking: false } })

    const betas = resolveAnthropicBetaHeaders({
      isClaude45Reasoning: true,
      isClaude4Series: true,
      isVertex: false,
      isBedrock: false
    })
    expect(betas).toEqual([ANTHROPIC_INTERLEAVED_THINKING_BETA])
    expect(
      resolveAnthropicBetaHeaders({
        isClaude45Reasoning: true,
        isClaude4Series: true,
        isVertex: true,
        serverWebSearch: true
      })
    ).toEqual([ANTHROPIC_WEB_SEARCH_BETA])
    expect(mergeAnthropicBetaHeader({ 'x-test': '1' }, betas)).toEqual({
      'x-test': '1',
      'anthropic-beta': ANTHROPIC_INTERLEAVED_THINKING_BETA
    })

    const omitWhitespace = await callTransform(createOmitSignedGeminiWhitespaceMiddleware(), {
      prompt: [
        {
          role: 'assistant',
          content: [{ type: 'text', text: '   ', providerOptions: { google: { thoughtSignature: 'sig-ws' } } }]
        }
      ]
    })
    expect(omitWhitespace.prompt[0].content).toEqual([{ type: 'text', text: '...' }])

    const geminiSigned = await callTransform(geminiCompatibleToolSignatures, {
      prompt: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 't1',
              toolName: 'search',
              input: '{}',
              providerOptions: { google: { thoughtSignature: 'sig-1' } }
            },
            { type: 'tool-call', toolCallId: 't2', toolName: 'calc', input: '{}' }
          ]
        }
      ]
    })
    expect(geminiSigned.prompt[0].content[0].providerOptions?.openaiCompatible).toEqual({
      extra_content: { google: { thought_signature: 'sig-1' } }
    })
    expect(geminiSigned.prompt[0].content[1].providerOptions?.openaiCompatible).toBeUndefined()

    const replayMw = createReplayMiddleware('route-target', {
      endpoint: 'openai-chat',
      hasOpaqueState: (metadata) => Boolean(metadata?.google?.thoughtSignature),
      omitOpaqueState: (part) => ({ ...part, providerOptions: undefined }),
      tracksPlainReasoning: true,
      requiresPlainToolReasoning: false,
      filterCurrentTurn: false
    })
    const replayGen = await replayMw.wrapGenerate!({
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'hi', providerMetadata: { google: { thoughtSignature: 'sig-2' } } }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: baseUsage,
        warnings: []
      }),
      params: { prompt: [] },
      model: dummyModel
    })
    expect(replayGen.content[0].providerMetadata?.cherry).toMatchObject({
      replayRouteId: 'route-target',
      replayBinding: 'opaque-state'
    })
  })
})

import { APICallError, type LanguageModelV3CallOptions, type LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import {
  LLM_CONTEXT_OVERFLOW,
  type LlmGenerateEvent,
  type LlmGenerateInput,
  type LlmGenerateResult
} from '@main/ai/localModel'

const generate = vi.fn<
  (
    modelId: string,
    input: LlmGenerateInput,
    options: {
      signal?: AbortSignal
      onProgress?: (percent: number) => void
      onEvent: (event: LlmGenerateEvent) => void
    }
  ) => Promise<LlmGenerateResult>
>()

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const get = result.application.get.getMockImplementation()!
  const agents = { getInteractionState: vi.fn(() => ({})) }
  result.application.get.mockImplementation((name: string) =>
    name === 'LlmInferenceService' ? { generate } : name === 'AgentSessionRuntimeService' ? agents : get(name)
  )
  return result
})

import { createLocalLlmProvider } from '../localLlm/localLlmProvider'

const RESULT: LlmGenerateResult = { finishReason: 'stop', usage: { inputTokens: 12, outputTokens: 3 } }

function callOptions(overrides: Partial<LanguageModelV3CallOptions> = {}): LanguageModelV3CallOptions {
  return { prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], ...overrides }
}

async function readStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamPart[]> {
  const { stream } = await createLocalLlmProvider().languageModel('qwen3.5-4b-q4_k_m').doStream(options)
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

describe('local-llm language model', () => {
  beforeEach(() => {
    generate.mockReset()
  })

  it('keeps preparation progress outside the transcript and clears it on first content and failure', async () => {
    const cache = application.get('CacheService')
    const key = 'agent.session.local_model.test-agent'
    const options = callOptions({ providerOptions: { 'local-llm': { agentSessionId: 'test-agent' } } })
    let before, during, after
    generate.mockImplementationOnce(async (_id, _input, { onProgress, onEvent }) => {
      before = cache.getShared(key)
      onProgress?.(53)
      during = cache.getShared(key)
      onEvent({ type: 'text', delta: 'answer' })
      after = cache.getShared(key)
      return RESULT
    })
    const parts = await readStream(options)
    expect(before).toMatchObject({ requestId: expect.any(String) })
    expect(during).toMatchObject({ percent: 53 })
    expect(after).toBeUndefined()
    expect(parts.map((part) => part.type)).toEqual(['stream-start', 'text-start', 'text-delta', 'text-end', 'finish'])
    generate.mockImplementationOnce(async (_id, _input, { onProgress }) => {
      onProgress?.(72)
      throw new Error('interrupted')
    })
    expect((await readStream(options)).at(-1)).toMatchObject({ type: 'error' })
    expect(cache.getShared(key)).toBeUndefined()
  })

  it('streams reasoning and text as separate, closed parts before finishing', async () => {
    generate.mockImplementation(async (_modelId, _input, { onEvent }) => {
      onEvent({ type: 'reasoning', delta: 'think' })
      onEvent({ type: 'text', delta: 'Hel' })
      onEvent({ type: 'text', delta: 'lo' })
      return RESULT
    })

    const parts = await readStream(callOptions())

    expect(parts.map((part) => part.type)).toEqual([
      'stream-start',
      'reasoning-start',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-delta',
      'text-end',
      'finish'
    ])
    const textIds = new Set(
      parts.filter((part) => part.type.startsWith('text-')).map((part) => (part as { id: string }).id)
    )
    expect(textIds.size).toBe(1)
    expect(parts.at(-1)).toMatchObject({
      finishReason: { unified: 'stop' },
      usage: { inputTokens: { total: 12 }, outputTokens: { total: 3 } }
    })
  })

  it('reports a failed generation as a stream error instead of hanging the stream', async () => {
    generate.mockRejectedValue(new Error('The selected local chat model is not fully downloaded'))

    const parts = await readStream(callOptions())

    expect(parts.at(-1)).toMatchObject({ type: 'error' })
  })

  it('cancels native inference when the reader disconnects without aborting the original signal', async () => {
    const caller = new AbortController()
    generate.mockImplementation(
      (_modelId, _input, { signal }) =>
        new Promise((_resolve, reject) =>
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
        )
    )
    const { stream } = await createLocalLlmProvider()
      .languageModel('qwen3.5-4b-q4_k_m')
      .doStream(callOptions({ abortSignal: caller.signal }))
    const reader = stream.getReader()
    await reader.read()
    await reader.cancel('stopped')
    expect(generate.mock.calls[0][2].signal?.reason).toBe('stopped')
    expect(caller.signal.aborted).toBe(false)
  })

  it('fails a prompt that cannot fit the context as a non-retryable request error', async () => {
    generate.mockRejectedValue(Object.assign(new Error('Prompt is too long'), { code: LLM_CONTEXT_OVERFLOW }))

    const parts = await readStream(callOptions())

    const error = (parts.at(-1) as { error: unknown }).error
    expect(APICallError.isInstance(error)).toBe(true)
    expect(error).toMatchObject({ statusCode: 400, isRetryable: false, message: 'Prompt is too long' })
  })

  it('flattens the prompt to text turns and leaves past reasoning out', async () => {
    generate.mockResolvedValue(RESULT)

    await readStream(
      callOptions({
        prompt: [
          { role: 'system', content: 'Be brief.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'a' },
              { type: 'text', text: 'b' }
            ]
          },
          {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'hidden' },
              { type: 'text', text: 'answer' }
            ]
          }
        ]
      })
    )

    expect(generate.mock.calls[0][1].messages).toEqual([
      { role: 'system', text: 'Be brief.' },
      { role: 'user', text: 'a\nb' },
      { role: 'assistant', text: 'answer' }
    ])
  })

  it('preserves inline media and text in order for a vision model', async () => {
    generate.mockResolvedValue(RESULT)
    await readStream(
      callOptions({
        prompt: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'first' },
              { type: 'file', data: new Uint8Array([1, 2]), mediaType: 'image/png' },
              { type: 'text', text: 'second' }
            ]
          }
        ]
      })
    )
    expect(generate.mock.calls[0][1].messages).toEqual([
      {
        role: 'user',
        text: '',
        parts: [
          { type: 'text', text: 'first' },
          { type: 'file', mediaType: 'image/png', base64: 'AQI=' },
          { type: 'text', text: 'second' }
        ]
      }
    ])
  })

  it('rejects images on a text-only model and file URLs on a vision model', async () => {
    for (const [modelId, data] of [
      ['gpt-oss-20b-mxfp4', 'AQI='],
      ['qwen3.5-4b-q4_k_m', new URL('file:///private/photo.png')]
    ] as const) {
      const model = createLocalLlmProvider().languageModel(modelId)
      await expect(
        model.doGenerate(
          callOptions({ prompt: [{ role: 'user', content: [{ type: 'file', data, mediaType: 'image/png' }] }] })
        )
      ).rejects.toThrow()
    }
    expect(generate).not.toHaveBeenCalled()
  })

  it('rejects unsupported media rather than silently dropping it', async () => {
    const parts = await readStream(
      callOptions({
        prompt: [{ role: 'user', content: [{ type: 'file', data: 'aGk=', mediaType: 'audio/wav' }] }]
      })
    )

    expect(generate).not.toHaveBeenCalled()
    expect(parts.at(-1)).toMatchObject({ type: 'error' })
  })

  it.each([
    ['nothing selected', undefined, false],
    ['the toggle off', { 'local-llm': { reasoningEffort: 'none' } }, false],
    ['the toggle on', { 'local-llm': { reasoningEffort: 'medium' } }, true]
  ])('thinks only when asked: %s', async (_case, providerOptions, thinking) => {
    generate.mockResolvedValue(RESULT)

    await readStream(callOptions({ providerOptions }))

    expect(generate.mock.calls[0][1].thinking).toBe(thinking)
  })

  it('overrides the recommended sampling only with values the request sets', async () => {
    generate.mockResolvedValue(RESULT)

    await readStream(callOptions({ temperature: 0.2 }))

    expect(generate.mock.calls[0][1].sampling).toEqual({ temperature: 0.2 })
  })

  it('returns requested tool calls so the SDK can run them', async () => {
    generate.mockResolvedValue({
      finishReason: 'tool-calls',
      toolCalls: [{ name: 'get_weather', params: { city: 'Paris' } }],
      usage: { inputTokens: 30, outputTokens: 12 }
    })

    const parts = await readStream(
      callOptions({
        tools: [
          {
            type: 'function',
            name: 'get_weather',
            inputSchema: { type: 'object', properties: { city: { type: 'string' } } }
          }
        ]
      })
    )

    expect(generate.mock.calls[0][1].tools).toEqual([
      { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }
    ])
    const call = parts.find((part) => part.type === 'tool-call')
    expect(call).toMatchObject({ toolName: 'get_weather', input: JSON.stringify({ city: 'Paris' }) })
    expect(parts.at(-1)).toMatchObject({ type: 'finish', finishReason: { unified: 'tool-calls' } })
  })

  it('retains reasoning only for the current tool loop while thinking is enabled', async () => {
    generate.mockResolvedValue(RESULT)
    const step = (id: string): LanguageModelV3CallOptions['prompt'] => [
      { role: 'user', content: [{ type: 'text', text: 'Read the stock and export the total.' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: id },
          { type: 'tool-call', toolCallId: id, toolName: 'read', input: { path: 'stock.txt' } }
        ]
      },
      {
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: id, toolName: 'read', output: { type: 'text', value: '16' } }]
      }
    ]
    const prompt = [...step('previous'), ...step('current')]
    await readStream(callOptions({ prompt, providerOptions: { 'local-llm': { reasoningEffort: 'medium' } } }))
    await readStream(callOptions({ prompt, providerOptions: { 'local-llm': { reasoningEffort: 'none' } } }))

    const [thinking, direct] = generate.mock.calls.map(([, input]) => input.messages)
    expect(thinking[1]).not.toHaveProperty('reasoning')
    expect(thinking.at(-1)).toMatchObject({
      text: '',
      reasoning: 'current',
      toolCalls: [{ name: 'read', result: '16' }]
    })
    expect(direct.at(-1)).not.toHaveProperty('reasoning')
  })

  it('pairs each tool result with the call that requested it', async () => {
    generate.mockResolvedValue(RESULT)

    await readStream(
      callOptions({
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'Weather in Paris and Rome?' }] },
          {
            role: 'assistant',
            content: [
              { type: 'tool-call', toolCallId: 'a', toolName: 'get_weather', input: { city: 'Paris' } },
              { type: 'tool-call', toolCallId: 'b', toolName: 'get_weather', input: { city: 'Rome' } }
            ]
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'b',
                toolName: 'get_weather',
                output: { type: 'text', value: 'rain' }
              },
              {
                type: 'tool-result',
                toolCallId: 'a',
                toolName: 'get_weather',
                output: { type: 'error-text', value: 'timeout' }
              }
            ]
          }
        ]
      })
    )

    expect(generate.mock.calls[0][1].messages.at(-1)).toEqual({
      role: 'assistant',
      text: '',
      toolCalls: [
        { name: 'get_weather', params: { city: 'Paris' }, result: { error: 'timeout' } },
        { name: 'get_weather', params: { city: 'Rome' }, result: 'rain' }
      ]
    })
  })

  it('stops a local decline without feedback before another inference can contradict it', async () => {
    vi.mocked(application.get('AgentSessionRuntimeService').getInteractionState).mockReturnValueOnce({
      currentTurn: 'interactive',
      userResponse: 'stream',
      localToolRefusal: 'stop'
    })
    const parts = await readStream(
      callOptions({
        providerOptions: { 'local-llm': { agentSessionId: 'active' } },
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'Submit the update for approval' }] },
          {
            role: 'assistant',
            content: [{ type: 'tool-call', toolName: 'write', toolCallId: 'refused', input: { path: 'count.tsv' } }]
          },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolName: 'write',
                toolCallId: 'refused',
                output: { type: 'error-text', value: 'Tool call blocked' }
              }
            ]
          }
        ]
      })
    )
    expect(generate).not.toHaveBeenCalled()
    expect(parts.map((part) => part.type)).toEqual(['stream-start', 'finish'])
    expect(parts.at(-1)).toMatchObject({
      finishReason: { unified: 'stop' },
      usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } }
    })
  })

  it('keeps a denial with feedback text-only and restores tools on the next turn', async () => {
    generate.mockResolvedValue(RESULT)
    vi.mocked(application.get('AgentSessionRuntimeService').getInteractionState).mockReturnValueOnce({
      currentTurn: 'interactive',
      userResponse: 'stream',
      localToolRefusal: 'text-only'
    })
    const options = callOptions({
      providerOptions: { 'local-llm': { agentSessionId: 'active' } },
      tools: [{ type: 'function', name: 'bash', inputSchema: { type: 'object' } }]
    })
    await readStream(options)
    expect(generate.mock.calls[0][1].tools).toBeUndefined()
    await readStream(options)
    expect(generate.mock.calls[1][1].tools).toHaveLength(1)
  })

  it('sends no tools when the request forbids tool use', async () => {
    generate.mockResolvedValue(RESULT)

    await readStream(
      callOptions({
        toolChoice: { type: 'none' },
        tools: [{ type: 'function', name: 'get_weather', inputSchema: { type: 'object' } }]
      })
    )

    expect(generate.mock.calls[0][1].tools).toBeUndefined()
  })
})

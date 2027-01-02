import {
  APICallError,
  type LanguageModelV3CallOptions,
  type LanguageModelV3GenerateResult,
  type LanguageModelV3StreamPart
} from '@ai-sdk/provider'
import { wrapLanguageModel } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { isContextOverflowError } from '@cherrystudio/ai-core'
import {
  LLM_CONTEXT_OVERFLOW,
  LLM_INCOMPATIBLE_RUNTIME,
  LLM_OFFLOAD_FAILED,
  type LlmInferenceService
} from '@main/ai/localModel'
import { createOverflowRecoveryMiddleware } from '@main/ai/runtime/aiSdk/params/features/contextOverflowRecovery'
import { providerErrorBoundaryMiddleware } from '@main/ai/runtime/aiSdk/params/features/providerErrorBoundary'
import { ProviderContextOverflowError } from '@shared/ai/providerError'

const generate = vi.fn<LlmInferenceService['generate']>()

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const get = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) =>
    name === 'LlmInferenceService' ? { generate } : get(name)
  )
  return result
})

import * as localModels from '@main/ai/localModel'

import { createLocalLlmProvider } from '../localLlm/localLlmProvider'

const RESULT: LanguageModelV3GenerateResult = {
  content: [],
  warnings: [],
  finishReason: { unified: 'stop', raw: undefined },
  usage: {
    inputTokens: { total: 12, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 3, text: undefined, reasoning: undefined }
  }
}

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
      onEvent?.({ type: 'text-start', id: '0' })
      onEvent?.({ type: 'text-delta', id: '0', delta: 'answer' })
      onEvent?.({ type: 'text-end', id: '0' })
      onEvent?.({ type: 'finish', finishReason: RESULT.finishReason, usage: RESULT.usage })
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
      onEvent?.({ type: 'reasoning-start', id: 'r' })
      onEvent?.({ type: 'reasoning-delta', id: 'r', delta: 'think' })
      onEvent?.({ type: 'reasoning-end', id: 'r' })
      onEvent?.({ type: 'text-start', id: 't' })
      onEvent?.({ type: 'text-delta', id: 't', delta: 'Hel' })
      onEvent?.({ type: 'text-delta', id: 't', delta: 'lo' })
      onEvent?.({ type: 'text-end', id: 't' })
      onEvent?.({ type: 'finish', finishReason: RESULT.finishReason, usage: RESULT.usage })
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

  it('maps LLM_CONTEXT_OVERFLOW to ProviderContextOverflowError while keeping LLM_OFFLOAD_FAILED distinct', async () => {
    generate.mockRejectedValueOnce(
      Object.assign(new Error('Prompt contains 9000 tokens and exceeds the configured input limit of 8192'), {
        code: LLM_CONTEXT_OVERFLOW
      })
    )

    const overflowParts = await readStream(callOptions())

    const overflowError = (overflowParts.at(-1) as { error: unknown }).error
    expect(overflowError).toBeInstanceOf(ProviderContextOverflowError)
    expect(APICallError.isInstance(overflowError)).toBe(true)
    expect(isContextOverflowError(overflowError)).toBe(true)
    expect(overflowError).toMatchObject({
      statusCode: 400,
      isRetryable: false,
      providerErrorCategory: 'context_length',
      message: 'Prompt contains 9000 tokens and exceeds the configured input limit of 8192'
    })

    generate.mockRejectedValueOnce(Object.assign(new Error('gpu offload failed'), { code: LLM_OFFLOAD_FAILED }))
    const offloadParts = await readStream(callOptions())
    const offloadError = (offloadParts.at(-1) as { error: unknown }).error
    expect(APICallError.isInstance(offloadError)).toBe(true)
    expect(offloadError).not.toBeInstanceOf(ProviderContextOverflowError)
    expect(isContextOverflowError(offloadError)).toBe(false)
    expect(offloadError).toMatchObject({ statusCode: 400, isRetryable: false })
  })

  it('maps LLM_INCOMPATIBLE_RUNTIME to non-retryable 422 APICallError with explicit detail and worker-serialized fallback', async () => {
    generate.mockRejectedValueOnce(
      Object.assign(new Error('incompatible runtime'), {
        code: LLM_INCOMPATIBLE_RUNTIME,
        detail: "pre-tokenizer 'qwen4'"
      })
    )
    const directParts = await readStream(callOptions())
    const directError = (directParts.at(-1) as { error: unknown }).error
    expect(APICallError.isInstance(directError)).toBe(true)
    expect(directError).toMatchObject({
      statusCode: 422,
      isRetryable: false
    })
    expect((directError as APICallError).message).toContain("pre-tokenizer 'qwen4'")

    generate.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "Local llama-server exited (1): 0.02.907.066 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'"
        ),
        { code: LLM_INCOMPATIBLE_RUNTIME }
      )
    )
    const ipcParts = await readStream(callOptions())
    const ipcError = (ipcParts.at(-1) as { error: unknown }).error
    expect(APICallError.isInstance(ipcError)).toBe(true)
    expect(ipcError).toMatchObject({
      statusCode: 422,
      isRetryable: false
    })
    expect((ipcError as APICallError).message).toContain("pre-tokenizer 'qwen4'")
  })

  it('allows overflow recovery middleware to recover non-standard local overflow errors', async () => {
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    generate.mockImplementation(async (_modelId, input, { onEvent }) => {
      prompts.push(input.prompt)
      if (prompts.length === 1) {
        throw Object.assign(new Error('context_overflow'), { code: LLM_CONTEXT_OVERFLOW })
      }
      onEvent?.({ type: 'text-start', id: '0' })
      onEvent?.({ type: 'text-delta', id: '0', delta: 'recovered' })
      onEvent?.({ type: 'text-end', id: '0' })
      onEvent?.({ type: 'finish', finishReason: RESULT.finishReason, usage: RESULT.usage })
      return RESULT
    })

    const wrapped = wrapLanguageModel({
      model: createLocalLlmProvider().languageModel('qwen3.5-4b-q4_k_m'),
      middleware: [
        createOverflowRecoveryMiddleware(async (prompt) => prompt.slice(-1)),
        providerErrorBoundaryMiddleware
      ]
    })

    const { stream } = await wrapped.doStream(
      callOptions({
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'old' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] },
          { role: 'user', content: [{ type: 'text', text: 'latest' }] }
        ]
      })
    )
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of stream) parts.push(part)

    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toEqual([{ role: 'user', content: [{ type: 'text', text: 'latest' }] }])
    expect(parts.find((part) => part.type === 'text-delta')).toMatchObject({ delta: 'recovered' })
  })

  it('passes SDK content parts and historical reasoning through to the engine', async () => {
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

    expect(generate.mock.calls[0][1].prompt).toEqual([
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
    expect(generate.mock.calls[0][1].prompt).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first' },
          { type: 'file', mediaType: 'image/png', data: 'AQI=' },
          { type: 'text', text: 'second' }
        ]
      }
    ])
  })

  it('decodes inline data URL attachments regardless of scheme case', async () => {
    generate.mockResolvedValue(RESULT)
    await createLocalLlmProvider()
      .languageModel('qwen3.5-4b-q4_k_m')
      .doGenerate(
        callOptions({
          prompt: [
            {
              role: 'user',
              content: [
                { type: 'file', data: 'data:image/png;base64,AQI=', mediaType: 'image/png' },
                { type: 'file', data: 'DATA:image/png;base64,AQI=', mediaType: 'image/png' }
              ]
            }
          ]
        })
      )
    expect(generate.mock.calls[0][1].prompt).toEqual([
      {
        role: 'user',
        content: [
          { type: 'file', mediaType: 'image/png', data: 'AQI=' },
          { type: 'file', mediaType: 'image/png', data: 'AQI=' }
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

  it('keeps SDK provider options and sends cancellation outside the worker payload', async () => {
    generate.mockResolvedValue(RESULT)
    const providerOptions = { 'local-llm': { reasoningEffort: 'medium' } }
    const abortSignal = new AbortController().signal
    await createLocalLlmProvider()
      .languageModel('qwen3.5-4b-q4_k_m')
      .doGenerate(callOptions({ providerOptions, abortSignal, headers: { example: 'unused' } }))
    const [, input, transport] = generate.mock.calls[0]
    expect(input.providerOptions).toEqual(providerOptions)
    expect(input).not.toHaveProperty('headers')
    expect(input).not.toHaveProperty('abortSignal')
    expect(transport.signal).toBe(abortSignal)
  })

  it('overrides the recommended sampling only with values the request sets', async () => {
    generate.mockResolvedValue(RESULT)

    await readStream(callOptions({ temperature: 0.2 }))

    expect(generate.mock.calls[0][1].temperature).toBe(0.2)
  })

  it('returns requested tool calls so the SDK can run them', async () => {
    generate.mockImplementation(async (_id, _options, { onEvent }) => {
      onEvent?.({ type: 'tool-call', toolCallId: 'native-id', toolName: 'get_weather', input: '{"city":"Paris"}' })
      onEvent?.({ type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage: RESULT.usage })
      return RESULT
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
      {
        type: 'function',
        name: 'get_weather',
        inputSchema: { type: 'object', properties: { city: { type: 'string' } } }
      }
    ])
    const call = parts.find((part) => part.type === 'tool-call')
    expect(call).toMatchObject({
      toolCallId: 'native-id',
      toolName: 'get_weather',
      input: JSON.stringify({ city: 'Paris' })
    })
    expect(parts.at(-1)).toMatchObject({ type: 'finish', finishReason: { unified: 'tool-calls' } })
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

    expect(generate.mock.calls[0][1].prompt.slice(-2)).toMatchObject([
      { role: 'assistant', content: [{ toolCallId: 'a' }, { toolCallId: 'b' }] },
      {
        role: 'tool',
        content: [
          { toolCallId: 'b', output: { type: 'text', value: 'rain' } },
          { toolCallId: 'a', output: { type: 'error-text', value: 'timeout' } }
        ]
      }
    ])
  })

  it('limits Ryzen to the named function and forwards a structured call to the SDK', async ({ onTestFinished }) => {
    const resolve = vi.spyOn(localModels, 'resolveLocalLlmModel').mockReturnValue({
      bundleId: 'ryzen-test',
      name: 'Ryzen',
      group: 'Ryzen',
      contextWindow: 32768,
      inputModalities: ['text'],
      functionCall: true,
      supportsGenerationControls: true,
      supportsToolChoice: true
    })
    onTestFinished(() => {
      resolve.mockRestore()
    })
    generate.mockResolvedValue({
      ...RESULT,
      finishReason: { unified: 'tool-calls', raw: undefined },
      content: [{ type: 'tool-call', toolCallId: 'lookup-1', toolName: 'lookup', input: '{"id":"001"}' }]
    })
    const response = await createLocalLlmProvider()
      .languageModel('ryzen-test')
      .doGenerate(
        callOptions({
          frequencyPenalty: 0.2,
          seed: 42,
          providerOptions: { 'local-llm': { minP: 0.05 } },
          stopSequences: ['END'],
          tools: ['lookup', 'other'].map((name) => ({ type: 'function', name, inputSchema: { type: 'object' } })),
          toolChoice: { type: 'tool', toolName: 'lookup' }
        })
      )
    expect(generate.mock.calls[0][1]).toMatchObject({
      frequencyPenalty: 0.2,
      seed: 42,
      providerOptions: { 'local-llm': { minP: 0.05 } },
      stopSequences: ['END'],
      toolChoice: { type: 'tool', toolName: 'lookup' },
      tools: [{ name: 'lookup' }]
    })
    expect(response.warnings).toEqual([])
    expect(response.content).toMatchObject([{ type: 'tool-call', toolName: 'lookup', input: '{"id":"001"}' }])
  })

  it('allows text turns with optional Agent tools on a model without function calling', async ({ onTestFinished }) => {
    const resolve = vi.spyOn(localModels, 'resolveLocalLlmModel').mockReturnValue({
      bundleId: 'ryzen-test',
      name: 'Ryzen',
      group: 'Ryzen',
      contextWindow: 32768,
      inputModalities: ['text']
    })
    onTestFinished(() => {
      resolve.mockRestore()
    })
    generate.mockImplementation(async (_id, _input, { onEvent }) => {
      onEvent?.({ type: 'finish', finishReason: RESULT.finishReason, usage: RESULT.usage })
      return RESULT
    })
    const model = createLocalLlmProvider().languageModel('ryzen-test')
    const options = callOptions({
      tools: [{ type: 'function', name: 'get_weather', inputSchema: { type: 'object' } }],
      toolChoice: { type: 'auto' }
    })
    const { stream } = await model.doStream(options)
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of stream) parts.push(part)
    expect(parts[0]).toMatchObject({ type: 'stream-start', warnings: [{ type: 'unsupported', feature: 'tools' }] })
    expect(parts.at(-1)?.type).toBe('finish')
    expect(generate.mock.calls[0][1].tools).toBeUndefined()
    await expect(model.doGenerate({ ...options, toolChoice: { type: 'required' } })).rejects.toThrow(/tool/i)
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('stops a refused tool continuation without another model call', async () => {
    generate.mockResolvedValue(RESULT)
    const continuation = (localToolRefusal?: 'stop' | 'text-only') =>
      callOptions({
        providerOptions: {
          'local-llm': { agentSessionId: 'active', ...(localToolRefusal && { localToolRefusal }) }
        },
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
    const parts = await readStream(continuation('stop'))
    expect(generate).not.toHaveBeenCalled()
    await readStream(continuation())
    expect(generate).toHaveBeenCalledTimes(1)
    expect(parts.map((part) => part.type)).toEqual(['stream-start', 'finish'])
    expect(parts.at(-1)).toMatchObject({
      finishReason: { unified: 'stop' },
      usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } }
    })
  })

  it('keeps a denial with feedback text-only and restores tools on the next turn', async () => {
    generate.mockResolvedValue(RESULT)
    const options = (localToolRefusal?: 'stop' | 'text-only') =>
      callOptions({
        providerOptions: {
          'local-llm': { agentSessionId: 'active', ...(localToolRefusal && { localToolRefusal }) }
        },
        tools: [{ type: 'function', name: 'bash', inputSchema: { type: 'object' } }]
      })
    await readStream(options('text-only'))
    expect(generate.mock.calls[0][1].tools).toBeUndefined()
    await readStream(options())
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

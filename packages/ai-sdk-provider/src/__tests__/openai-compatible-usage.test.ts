import type { LanguageModelV3, LanguageModelV3StreamPart, LanguageModelV3Usage } from '@ai-sdk/provider'
import { describe, expect, it } from 'vitest'

import { convertOpenAICompatibleChatUsage } from '../openai-compatible-usage'
import { normalizeOpenAIUsage, wrapOpenAIUsageModel, wrapOpenAIUsageProvider } from '../openai-usage'

describe('convertOpenAICompatibleChatUsage', () => {
  it('returns undefined token counts when usage is missing', () => {
    const expected = {
      inputTokens: {
        total: undefined,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined
      },
      outputTokens: {
        total: undefined,
        text: undefined,
        reasoning: undefined
      },
      raw: undefined
    }

    expect(convertOpenAICompatibleChatUsage(undefined)).toEqual(expected)
    expect(convertOpenAICompatibleChatUsage(null)).toEqual(expected)
  })

  it('leaves cacheRead and noCache undefined when prompt_tokens_details is omitted', () => {
    const raw = { prompt_tokens: 100, completion_tokens: 10 }

    expect(convertOpenAICompatibleChatUsage(raw)).toEqual({
      inputTokens: {
        total: 100,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined
      },
      outputTokens: {
        total: 10,
        text: 10,
        reasoning: 0
      },
      raw
    })
  })

  it('leaves cacheRead and noCache undefined when cached_tokens is missing or null', () => {
    const emptyDetails = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: {} }
    expect(convertOpenAICompatibleChatUsage(emptyDetails).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const nullCached = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: null } }
    expect(convertOpenAICompatibleChatUsage(nullCached).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })
  })

  it('preserves explicit zero cached_tokens as a real zero hit', () => {
    const raw = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } }

    expect(convertOpenAICompatibleChatUsage(raw)).toEqual({
      inputTokens: {
        total: 100,
        noCache: 100,
        cacheRead: 0,
        cacheWrite: undefined
      },
      outputTokens: {
        total: 10,
        text: 10,
        reasoning: 0
      },
      raw
    })
  })

  it('computes non-cached input tokens from explicit cached_tokens', () => {
    const raw = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40 } }

    expect(convertOpenAICompatibleChatUsage(raw).inputTokens).toEqual({
      total: 100,
      noCache: 60,
      cacheRead: 40,
      cacheWrite: undefined
    })
  })

  it('keeps full cache hits when cached_tokens equals prompt_tokens', () => {
    const raw = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 100 } }

    expect(convertOpenAICompatibleChatUsage(raw).inputTokens).toEqual({
      total: 100,
      noCache: 0,
      cacheRead: 100,
      cacheWrite: undefined
    })
  })

  it('drops contradictory cache split when cached_tokens exceeds prompt_tokens', () => {
    const raw = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 120 } }

    expect(convertOpenAICompatibleChatUsage(raw)).toEqual({
      inputTokens: {
        total: 100,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined
      },
      outputTokens: {
        total: 10,
        text: 10,
        reasoning: 0
      },
      raw
    })
  })

  it('drops invalid cache split when cached_tokens is negative or prompt_tokens is omitted', () => {
    const negative = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: -5 } }
    expect(convertOpenAICompatibleChatUsage(negative).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const missingPrompt = { completion_tokens: 10, prompt_tokens_details: { cached_tokens: 5 } }
    expect(convertOpenAICompatibleChatUsage(missingPrompt).inputTokens).toEqual({
      total: 0,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })
  })

  it('splits completion tokens into text and reasoning', () => {
    const raw = {
      prompt_tokens: 50,
      completion_tokens: 10,
      completion_tokens_details: { reasoning_tokens: 4 }
    }

    expect(convertOpenAICompatibleChatUsage(raw).outputTokens).toEqual({
      total: 10,
      text: 6,
      reasoning: 4
    })
  })
})

function makeUsage(
  inputTokens: LanguageModelV3Usage['inputTokens'],
  raw: LanguageModelV3Usage['raw']
): LanguageModelV3Usage {
  return {
    inputTokens,
    outputTokens: { total: 10, text: 10, reasoning: 0 },
    raw
  }
}

describe('normalizeOpenAIUsage', () => {
  it('clears synthesized zero cacheRead and noCache when wire cache details are omitted', () => {
    const chatRaw = { prompt_tokens: 100, completion_tokens: 10 }
    const chatUsage = makeUsage({ total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined }, chatRaw)
    expect(normalizeOpenAIUsage(chatUsage)).toEqual({
      ...chatUsage,
      inputTokens: { total: 100, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }
    })

    const responsesRaw = { input_tokens: 100, output_tokens: 10 }
    const responsesUsage = makeUsage({ total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined }, responsesRaw)
    expect(normalizeOpenAIUsage(responsesUsage)).toEqual({
      ...responsesUsage,
      inputTokens: { total: 100, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }
    })
  })

  it('preserves explicit zero and valid positive cached_tokens', () => {
    const zeroUsage = makeUsage(
      { total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined },
      { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } }
    )
    expect(normalizeOpenAIUsage(zeroUsage)).toBe(zeroUsage)

    const hitUsage = makeUsage(
      { total: 100, noCache: 60, cacheRead: 40, cacheWrite: undefined },
      { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 40 } }
    )
    expect(normalizeOpenAIUsage(hitUsage)).toBe(hitUsage)
  })

  it('keeps write-only noCache deduction when cacheWrite is present without cacheRead', () => {
    const writeOnly = makeUsage(
      { total: 100, noCache: 40, cacheRead: 0, cacheWrite: 60 },
      { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cache_write_tokens: 60 } }
    )
    expect(normalizeOpenAIUsage(writeOnly)).toEqual({
      ...writeOnly,
      inputTokens: { total: 100, noCache: 40, cacheRead: undefined, cacheWrite: 60 }
    })
  })

  it('drops contradictory cacheRead and noCache when cache counts are negative or exceed total', () => {
    const overTotal = makeUsage(
      { total: 100, noCache: -20, cacheRead: 120, cacheWrite: undefined },
      { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 120 } }
    )
    expect(normalizeOpenAIUsage(overTotal).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const negative = makeUsage(
      { total: 100, noCache: 105, cacheRead: -5, cacheWrite: undefined },
      { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: -5 } }
    )
    expect(normalizeOpenAIUsage(negative).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const overTotalWithWrite = makeUsage(
      { total: 100, noCache: -10, cacheRead: 60, cacheWrite: 50 },
      {
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 50 }
      }
    )
    expect(normalizeOpenAIUsage(overTotalWithWrite).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })
  })

  it('clears all three cache buckets on excessive cacheWrite, negative cacheWrite, or negative total', () => {
    const excessiveWriteWithZeroRead = makeUsage(
      { total: 100, noCache: -20, cacheRead: 0, cacheWrite: 120 },
      {
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 120 }
      }
    )
    expect(normalizeOpenAIUsage(excessiveWriteWithZeroRead).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const excessiveWriteMissingRead = makeUsage(
      { total: 100, noCache: -20, cacheRead: 0, cacheWrite: 120 },
      {
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_tokens_details: { cache_write_tokens: 120 }
      }
    )
    expect(normalizeOpenAIUsage(excessiveWriteMissingRead).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const negativeWrite = makeUsage(
      { total: 100, noCache: 105, cacheRead: 0, cacheWrite: -5 },
      {
        prompt_tokens: 100,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: -5 }
      }
    )
    expect(normalizeOpenAIUsage(negativeWrite).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const negativeTotal = makeUsage(
      { total: -10, noCache: -10, cacheRead: 0, cacheWrite: undefined },
      { prompt_tokens: -10, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } }
    )
    expect(normalizeOpenAIUsage(negativeTotal).inputTokens).toEqual({
      total: -10,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })
  })

  it('recognizes DeepSeek prompt_cache_hit_tokens and clears omitted values', () => {
    const deepseekZero = makeUsage(
      { total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined },
      { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0 }
    )
    expect(normalizeOpenAIUsage(deepseekZero)).toBe(deepseekZero)

    const deepseekHit = makeUsage(
      { total: 100, noCache: 60, cacheRead: 40, cacheWrite: undefined },
      { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 40 }
    )
    expect(normalizeOpenAIUsage(deepseekHit)).toBe(deepseekHit)

    const deepseekOmitted = makeUsage(
      { total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined },
      { prompt_tokens: 100, completion_tokens: 10 }
    )
    expect(normalizeOpenAIUsage(deepseekOmitted).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })
  })

  it('clears synthesized zero cacheWrite while preserving explicit cache_creation_input_tokens: 0', () => {
    const perplexityOmitted = makeUsage(
      { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
      { input_tokens: 100, output_tokens: 10 }
    )
    expect(normalizeOpenAIUsage(perplexityOmitted).inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const perplexityReadOnly = makeUsage(
      { total: 100, noCache: 60, cacheRead: 40, cacheWrite: 0 },
      { input_tokens: 100, output_tokens: 10, input_tokens_details: { cache_read_input_tokens: 40 } }
    )
    expect(normalizeOpenAIUsage(perplexityReadOnly).inputTokens).toEqual({
      total: 100,
      noCache: 60,
      cacheRead: 40,
      cacheWrite: undefined
    })

    const explicitZeroWrite = makeUsage(
      { total: 100, noCache: 60, cacheRead: 40, cacheWrite: 0 },
      {
        input_tokens: 100,
        output_tokens: 10,
        input_tokens_details: { cache_read_input_tokens: 40, cache_creation_input_tokens: 0 }
      }
    )
    expect(normalizeOpenAIUsage(explicitZeroWrite)).toBe(explicitZeroWrite)
  })

  it('returns usage unchanged when raw is missing or not a plain object', () => {
    const noRaw = makeUsage({ total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined }, undefined)
    expect(normalizeOpenAIUsage(noRaw)).toBe(noRaw)

    const arrayRaw = makeUsage(
      { total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined },
      [] as unknown as LanguageModelV3Usage['raw']
    )
    expect(normalizeOpenAIUsage(arrayRaw)).toBe(arrayRaw)
  })
})

describe('wrapOpenAIUsageModel', () => {
  it('forwards model metadata and normalizes doGenerate and doStream finish usage idempotently', async () => {
    const rawUsage = makeUsage(
      { total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined },
      { prompt_tokens: 100, completion_tokens: 10 }
    )
    const textChunk: LanguageModelV3StreamPart = { type: 'text-delta', id: 't1', delta: 'ok' }
    const finishChunk: LanguageModelV3StreamPart = {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: rawUsage
    }
    const baseModel: LanguageModelV3 = {
      specificationVersion: 'v3',
      provider: 'openai.chat',
      modelId: 'gpt-4o',
      supportedUrls: { 'image/*': [/^https:/] },
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: rawUsage,
        warnings: []
      }),
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue(textChunk)
            controller.enqueue(finishChunk)
            controller.close()
          }
        })
      })
    }

    const wrapped = wrapOpenAIUsageModel(baseModel)
    expect(wrapOpenAIUsageModel(wrapped)).toBe(wrapped)
    expect(wrapped.specificationVersion).toBe('v3')
    expect(wrapped.provider).toBe('openai.chat')
    expect(wrapped.modelId).toBe('gpt-4o')
    expect(wrapped.supportedUrls).toBe(baseModel.supportedUrls)

    const gen = await wrapped.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    expect(gen.usage.inputTokens).toEqual({
      total: 100,
      noCache: undefined,
      cacheRead: undefined,
      cacheWrite: undefined
    })

    const { stream } = await wrapped.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    const parts: LanguageModelV3StreamPart[] = []
    const reader = stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
    }
    expect(parts[0]).toBe(textChunk)
    expect(parts[1]).toMatchObject({
      type: 'finish',
      usage: {
        inputTokens: { total: 100, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }
      }
    })
  })
})

describe('wrapOpenAIUsageProvider', () => {
  it('wraps callable and language model factories idempotently while passing through non-language members', async () => {
    const rawUsage = makeUsage(
      { total: 100, noCache: 100, cacheRead: 0, cacheWrite: undefined },
      { prompt_tokens: 100, completion_tokens: 10 }
    )
    const finishChunk: LanguageModelV3StreamPart = {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: rawUsage
    }
    const createModel = (modelId: string): LanguageModelV3 => ({
      specificationVersion: 'v3',
      provider: 'test',
      modelId,
      supportedUrls: {},
      doGenerate: async () => ({
        content: [{ type: 'text', text: 'ok' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: rawUsage,
        warnings: []
      }),
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue(finishChunk)
            controller.close()
          }
        })
      })
    })
    const tools = { webSearch: () => ({ id: 'tool' }) }
    const imageSentinel = { kind: 'image' }
    const embeddingSentinel = { kind: 'embedding' }
    const videoSentinel = { kind: 'video' }
    const baseProvider = Object.assign((modelId: string) => createModel(modelId), {
      languageModel: createModel,
      chat: createModel,
      chatModel: createModel,
      responses: createModel,
      completion: createModel,
      completionModel: createModel,
      tools,
      imageModel: () => imageSentinel,
      embeddingModel: () => embeddingSentinel,
      videoModel: () => videoSentinel
    })

    const wrapped = wrapOpenAIUsageProvider(baseProvider)
    expect(wrapOpenAIUsageProvider(wrapped)).toBe(wrapped)
    expect(wrapped.tools).toBe(tools)
    expect(wrapped.imageModel()).toBe(imageSentinel)
    expect(wrapped.embeddingModel()).toBe(embeddingSentinel)
    expect(wrapped.videoModel()).toBe(videoSentinel)

    const models = [
      wrapped('m0'),
      wrapped.languageModel('m1'),
      wrapped.chat('m2'),
      wrapped.chatModel('m3'),
      wrapped.responses('m4'),
      wrapped.completion('m5'),
      wrapped.completionModel('m6')
    ]
    for (const model of models) {
      const gen = await model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
      expect(gen.usage.inputTokens).toEqual({
        total: 100,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined
      })

      const { stream } = await model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
      const reader = stream.getReader()
      const { value } = await reader.read()
      expect(value).toMatchObject({
        type: 'finish',
        usage: {
          inputTokens: { total: 100, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }
        }
      })
    }
  })
})

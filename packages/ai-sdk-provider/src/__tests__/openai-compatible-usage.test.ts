import { describe, expect, it } from 'vitest'

import { convertOpenAICompatibleChatUsage } from '../openai-compatible-usage'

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

  it('clamps noCache to zero when cached_tokens exceeds prompt_tokens', () => {
    const raw = { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 120 } }

    expect(convertOpenAICompatibleChatUsage(raw).inputTokens).toEqual({
      total: 100,
      noCache: 0,
      cacheRead: 120,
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

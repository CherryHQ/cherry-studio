import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { boundAnthropicThinkingBudget } from '../buildAgentParams'

describe('boundAnthropicThinkingBudget (#26372)', () => {
  it('bounds an explicit thinking budget so the serialized total stays within the model ceiling', () => {
    // Requested 393216 clamped to a 300000-token ceiling; thinking 300000 would
    // serialize as max_tokens 300001 without the bound.
    expect(boundAnthropicThinkingBudget(300000, 300000, 300000, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe(299999)
  })

  it('leaves budgets below the requested total untouched', () => {
    expect(boundAnthropicThinkingBudget(4000, 8000, 10000, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe(4000)
  })

  it('omits thinking when the cap cannot fit the Anthropic minimum budget', () => {
    // A 1024-token cap leaves a 1023-token remainder, below the API minimum
    // of 1024 — the adapter would otherwise send an invalid request.
    expect(boundAnthropicThinkingBudget(2000, 1024, 1024, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBeUndefined()
    expect(boundAnthropicThinkingBudget(2000, undefined, 1024, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBeUndefined()
  })

  it('omits thinking budgets below the Anthropic minimum', () => {
    expect(boundAnthropicThinkingBudget(500, 8000, 10000, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBeUndefined()
  })

  it('ignores non-Anthropic endpoints', () => {
    expect(boundAnthropicThinkingBudget(300000, 300000, 300000, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe(300000)
  })
})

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

  it('ignores non-Anthropic endpoints', () => {
    expect(boundAnthropicThinkingBudget(300000, 300000, 300000, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBe(300000)
  })
})

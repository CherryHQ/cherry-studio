import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { resolveMinOutputTokens } from '../outputTokenLimits'

describe('resolveMinOutputTokens', () => {
  const messages = ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  it.each(['openai/gpt-5.6-luna', 'openai/gpt-5.6-terra', 'openai/gpt-6-astra', 'o3-mini', 'openai/future-model'])(
    'requires 16 tokens for %s on Messages and Responses only',
    (apiModelId) => {
      const model = { id: 'gateway::alias' as const, apiModelId }
      expect(resolveMinOutputTokens(model, messages)).toBe(16)
      expect(resolveMinOutputTokens(model, ENDPOINT_TYPE.OPENAI_RESPONSES)).toBe(16)
      expect(resolveMinOutputTokens(model, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)).toBeUndefined()
    }
  )

  it('recognizes a gateway prefix or owner even without an API model ID', () => {
    expect(resolveMinOutputTokens({ id: 'gateway::OpenAI/future' }, messages)).toBe(16)
    expect(resolveMinOutputTokens({ id: 'gateway::alias', ownedBy: 'OpenAI' }, messages)).toBe(16)
  })

  it.each(['claude-opus-4-6', 'deepseek-v4'])('only applies the Responses minimum to %s on Responses', (apiModelId) => {
    const model = { id: 'gateway::alias' as const, apiModelId }
    expect(resolveMinOutputTokens(model, messages)).toBeUndefined()
    expect(resolveMinOutputTokens(model, undefined)).toBeUndefined()
    expect(resolveMinOutputTokens(model, ENDPOINT_TYPE.OPENAI_RESPONSES)).toBe(16)
  })
})

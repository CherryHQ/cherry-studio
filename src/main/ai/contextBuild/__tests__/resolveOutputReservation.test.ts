import { describe, expect, it } from 'vitest'

import type { Assistant } from '@shared/data/types/assistant'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'

const { boundAnthropicDefaultMaxOutputTokens, resolveRequestedMaxOutputTokens } =
  await import('../resolveOutputReservation')

function makeModel(overrides: Partial<Model> = {}): Model {
  return { id: 'p::m', providerId: 'p', maxOutputTokens: 64_000, ...overrides } as Model
}

function makeAssistant(settings: Partial<Assistant['settings']>): Assistant {
  return { id: 'a1', settings: { ...DEFAULT_ASSISTANT_SETTINGS, ...settings } } as Assistant
}

describe('resolveRequestedMaxOutputTokens', () => {
  const model = makeModel()

  it('uses the model limit for Anthropic Messages when assistant max tokens are disabled', () => {
    const assistant = makeAssistant({ enableMaxTokens: false, maxTokens: 4_096 })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).toBe(64_000)
  })

  it('uses an enabled assistant limit before the Anthropic model default', () => {
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: 16_000 })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).toBe(16_000)
  })

  it('uses a custom parameter before the assistant limit', () => {
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: 16_000 })

    expect(resolveRequestedMaxOutputTokens(undefined, 24_000, assistant, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe(
      24_000
    )
  })

  it('gives the per-request override highest precedence', () => {
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: 16_000 })

    expect(resolveRequestedMaxOutputTokens(32_000, 24_000, assistant, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe(
      32_000
    )
  })

  // The distinction the whole input-room calculation rests on: no max_tokens on
  // the wire means nothing is billed against the window, so nothing is reserved.
  it('does not use the model limit as an automatic cap for non-Anthropic endpoints', () => {
    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, undefined, model, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    ).toBeUndefined()
  })

  it('bounds a window-sized Anthropic default so input keeps room (#25536)', () => {
    const windowSized = makeModel({ contextWindow: 65_536, maxOutputTokens: 65_536 })
    const assistant = makeAssistant({ enableMaxTokens: false, maxTokens: 4_096 })

    expect(boundAnthropicDefaultMaxOutputTokens(windowSized)).toBe(52_428)
    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, windowSized, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).toBe(52_428)
  })

  it('leaves a non-window-sized Anthropic default untouched', () => {
    const roomy = makeModel({ contextWindow: 200_000, maxOutputTokens: 65_536 })

    expect(boundAnthropicDefaultMaxOutputTokens(roomy)).toBe(65_536)
  })

  it('lets an explicit assistant limit bypass the window bound', () => {
    const windowSized = makeModel({ contextWindow: 8_000, maxOutputTokens: 8_000 })
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: 16_000 })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, windowSized, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).toBe(16_000)
  })
})

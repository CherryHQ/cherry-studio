import { describe, expect, it } from 'vitest'

import {
  matchLmStudioContextWindow,
  parseLmStudioAnthropicRequestWithoutMaxTokens,
  resolveLmStudioAnthropicMaxTokens,
  resolveLmStudioServerRoot,
  transformLmStudioRequestBody
} from '../protocol'

describe('resolveLmStudioServerRoot', () => {
  it.each([
    ['http://localhost:1234', 'http://localhost:1234'],
    ['http://localhost:1234/v1', 'http://localhost:1234'],
    ['http://localhost:1234/v1/', 'http://localhost:1234'],
    ['http://localhost:1234/api/v0', 'http://localhost:1234'],
    ['http://localhost:1234/api/v1/', 'http://localhost:1234'],
    ['http://localhost:1234/v1#', 'http://localhost:1234']
  ])('normalizes %s to %s', (baseUrl, expected) => {
    expect(resolveLmStudioServerRoot(baseUrl)).toBe(expected)
  })
})

describe('matchLmStudioContextWindow', () => {
  it('prefers an exact loaded instance id over the model key and catalog window', () => {
    const models = [
      {
        key: 'qwen-test',
        max_context_length: 32768,
        loaded_instances: [
          { id: 'other-instance', config: { context_length: 16384 } },
          { id: 'target-instance', config: { context_length: 4096 } }
        ]
      }
    ]
    expect(matchLmStudioContextWindow(models, 'target-instance')).toBe(4096)
  })

  it('uses the smallest loaded window when addressed by model key', () => {
    const models = [
      {
        key: 'qwen-test',
        max_context_length: 32768,
        loaded_instances: [
          { id: 'large', config: { context_length: 16384 } },
          { id: 'small', config: { context_length: 2048 } }
        ]
      }
    ]
    expect(matchLmStudioContextWindow(models, 'qwen-test')).toBe(2048)
  })

  it('falls back to max_context_length when unloaded or when instance omits context_length', () => {
    expect(
      matchLmStudioContextWindow([{ key: 'qwen-test', max_context_length: 32768, loaded_instances: [] }], 'qwen-test')
    ).toBe(32768)

    expect(
      matchLmStudioContextWindow(
        [
          {
            key: 'qwen-test',
            max_context_length: 32768,
            loaded_instances: [{ id: 'target-instance', config: { context_length: null } }]
          }
        ],
        'target-instance'
      )
    ).toBe(32768)

    expect(matchLmStudioContextWindow([{ key: 'other', max_context_length: 8192 }], 'missing')).toBeUndefined()
  })
})

describe('resolveLmStudioAnthropicMaxTokens', () => {
  it.each([
    [4096, undefined, 3276],
    [2048, undefined, 1638],
    [32768, undefined, 26214],
    [undefined, undefined, 8192],
    [4096, 4000, 4001]
  ])('computes output budget for window %s and thinking %s -> %s', (window, thinkingBudget, expected) => {
    expect(resolveLmStudioAnthropicMaxTokens(window, thinkingBudget)).toBe(expected)
  })
})

describe('parseLmStudioAnthropicRequestWithoutMaxTokens', () => {
  it('detects POST /v1/messages JSON bodies that omit max_tokens', () => {
    const parsed = parseLmStudioAnthropicRequestWithoutMaxTokens('http://localhost:1234/v1/messages', {
      method: 'POST',
      body: JSON.stringify({
        model: 'qwen-instance',
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'enabled', budget_tokens: 1024 }
      })
    })
    expect(parsed).toEqual({
      body: {
        model: 'qwen-instance',
        messages: [{ role: 'user', content: 'hi' }],
        thinking: { type: 'enabled', budget_tokens: 1024 }
      },
      wireModelId: 'qwen-instance',
      thinkingBudgetTokens: 1024
    })
  })

  it('ignores requests that already specify max_tokens or target other paths or methods', () => {
    expect(
      parseLmStudioAnthropicRequestWithoutMaxTokens('http://localhost:1234/v1/messages', {
        method: 'POST',
        body: JSON.stringify({ model: 'qwen-instance', max_tokens: 128 })
      })
    ).toBeNull()

    expect(
      parseLmStudioAnthropicRequestWithoutMaxTokens('http://localhost:1234/v1/messages/count_tokens', {
        method: 'POST',
        body: JSON.stringify({ model: 'qwen-instance' })
      })
    ).toBeNull()

    expect(
      parseLmStudioAnthropicRequestWithoutMaxTokens('http://localhost:1234/api/v1/models', {
        method: 'GET'
      })
    ).toBeNull()

    expect(
      parseLmStudioAnthropicRequestWithoutMaxTokens('http://localhost:1234/v1/messages', {
        method: 'POST',
        body: 'not-json'
      })
    ).toBeNull()
  })
})

describe('transformLmStudioRequestBody', () => {
  it('strips data URI prefixes only when multiple images appear in a message', () => {
    const single = {
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } }] }]
    }
    expect(transformLmStudioRequestBody(single)).toBe(single)

    const multi = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BAUG' } }
          ]
        }
      ]
    }
    expect(transformLmStudioRequestBody(multi)).toEqual({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'AQID' } },
            { type: 'image_url', image_url: { url: 'BAUG' } }
          ]
        }
      ]
    })
  })
})

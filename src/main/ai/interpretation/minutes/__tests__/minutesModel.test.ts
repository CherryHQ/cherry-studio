import { describe, expect, it } from 'vitest'

import { makeModel, makeProvider } from '@main/ai/__tests__/fixtures'

import { requestLimit } from '../minutesModel'

describe('requestLimit', () => {
  it.each([
    ['a large window', 'service', { contextWindow: 1_000_000 }, 60_000],
    ['a declared window', 'service', { contextWindow: 16_000 }, 9_600],
    ['a limit for the input alone', 'service', { contextWindow: 200_000, maxInputTokens: 20_000 }, 17_000],
    ['no window', 'service', {}, 19_200],
    ['no window in Ollama', 'ollama', {}, 2_400],
    ['no window in LM Studio', 'lmstudio', {}, 2_400],
    ['a declared window in Ollama', 'ollama', { contextWindow: 16_000 }, 9_600]
  ])('leaves room for the answer with %s', (_, id, model, limit) => {
    expect(requestLimit(makeProvider({ id }), makeModel(model))).toBe(limit)
  })
})

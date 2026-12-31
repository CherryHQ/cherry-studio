import { describe, expect, it } from 'vitest'

import { ensureNestedV3Usage, getContextTokens, normalizeFlatV3Usage, recordTotalTokens } from '../usage'

describe('usage', () => {
  it('normalizes flat V3 usage and avoids double-counting cached input tokens', () => {
    const normalized = normalizeFlatV3Usage({
      inputTokens: 1000,
      cachedInputTokens: 250,
      outputTokens: 120,
      reasoningTokens: 40
    })

    expect(normalized).toEqual({
      inputTokens: { total: 1000, noCache: 750, cacheRead: 250, cacheWrite: undefined },
      outputTokens: { total: 120, text: undefined, reasoning: 40 }
    })

    const nested = ensureNestedV3Usage(normalized)
    expect(nested).toBe(normalized)
  })

  it('computes total tokens and Google/Vertex initial context tokens cleanly', () => {
    expect(
      recordTotalTokens({ inputTokens: 100, outputTokens: 25, totalTokens: 140 } as never, undefined, undefined)
    ).toBe(140)
    expect(recordTotalTokens({} as never, 10, 5)).toBe(15)

    expect(
      getContextTokens({ inputTokens: 900, totalTokens: 1000 }, { google: { initialPromptTokenCount: 300 } })
    ).toBe(400)
  })
})

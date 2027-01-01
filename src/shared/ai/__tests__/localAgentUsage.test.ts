import { describe, expect, it } from 'vitest'

import {
  type LocalAgentTurnUsage,
  normalizeLocalAgentTurnUsage,
  normalizeLocalAgentTurnUsageCounts
} from '@shared/ai/localAgentUsage'

describe('normalizeLocalAgentTurnUsageCounts', () => {
  it('reconciles exclusive-input ACP usage when inputTokens is smaller than cachedReadTokens', () => {
    const raw: LocalAgentTurnUsage['usage'] = {
      inputTokens: 99_125,
      outputTokens: 10_441,
      totalTokens: 991_777,
      noCacheTokens: 0,
      cacheReadTokens: 882_211,
      cacheWriteTokens: 0,
      reasoningTokens: 5_426
    }

    const normalized = normalizeLocalAgentTurnUsageCounts(raw)
    expect(normalized).toEqual({
      inputTokens: 981_336,
      outputTokens: 10_441,
      totalTokens: 991_777,
      noCacheTokens: 99_125,
      cacheReadTokens: 882_211,
      cacheWriteTokens: 0,
      reasoningTokens: 5_426
    })
    // Idempotent on already-normalized inclusive usage.
    expect(normalizeLocalAgentTurnUsageCounts(normalized)).toEqual(normalized)
  })

  it('reconciles exclusive-input ACP usage even when inputTokens exceeds cachedReadTokens', () => {
    const raw: LocalAgentTurnUsage['usage'] = {
      inputTokens: 27_344,
      outputTokens: 1_045,
      totalTokens: 51_295,
      noCacheTokens: 4_438,
      cacheReadTokens: 22_906,
      cacheWriteTokens: 0,
      reasoningTokens: 783
    }

    const normalized = normalizeLocalAgentTurnUsageCounts(raw)
    expect(normalized).toEqual({
      inputTokens: 50_250,
      outputTokens: 1_045,
      totalTokens: 51_295,
      noCacheTokens: 27_344,
      cacheReadTokens: 22_906,
      cacheWriteTokens: 0,
      reasoningTokens: 783
    })
    expect(normalizeLocalAgentTurnUsageCounts(normalized)).toEqual(normalized)
  })

  it('reconciles exclusive-input usage when reasoningTokens is also excluded from outputTokens', () => {
    const raw: LocalAgentTurnUsage['usage'] = {
      inputTokens: 1_000,
      outputTokens: 200,
      totalTokens: 10_700,
      noCacheTokens: 0,
      cacheReadTokens: 9_000,
      reasoningTokens: 500
    }

    expect(normalizeLocalAgentTurnUsageCounts(raw)).toEqual({
      inputTokens: 10_000,
      outputTokens: 200,
      totalTokens: 10_700,
      noCacheTokens: 1_000,
      cacheReadTokens: 9_000,
      reasoningTokens: 500
    })
  })

  it('preserves standard inclusive ACP and Codex usage unchanged', () => {
    const inclusive: LocalAgentTurnUsage['usage'] = {
      inputTokens: 261_341,
      outputTokens: 2_405,
      totalTokens: 263_746,
      noCacheTokens: 19_226,
      cacheReadTokens: 242_115,
      cacheWriteTokens: 0,
      reasoningTokens: 27
    }
    expect(normalizeLocalAgentTurnUsageCounts(inclusive)).toBe(inclusive)
  })

  it('does not misclassify inclusive usage when separate reasoningTokens coincidentally equals cached tokens', () => {
    const inclusiveWithSeparateReasoning: LocalAgentTurnUsage['usage'] = {
      inputTokens: 300,
      outputTokens: 50,
      totalTokens: 550,
      noCacheTokens: 100,
      cacheReadTokens: 200,
      reasoningTokens: 200
    }
    expect(normalizeLocalAgentTurnUsageCounts(inclusiveWithSeparateReasoning)).toBe(inclusiveWithSeparateReasoning)
  })

  it('leaves uncached turns untouched and preserves summary reference when unchanged', () => {
    const summary: LocalAgentTurnUsage = {
      nativeSessionId: 'native-1',
      model: 'gemini-4-neon',
      reportedAt: 1_000,
      correlation: 'unknown',
      usage: {
        inputTokens: 285_926,
        outputTokens: 7_273,
        totalTokens: 293_199,
        noCacheTokens: 285_926,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 4_701
      }
    }
    expect(normalizeLocalAgentTurnUsage(summary)).toBe(summary)
  })
})

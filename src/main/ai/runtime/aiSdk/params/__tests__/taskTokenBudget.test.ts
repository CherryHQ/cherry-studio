import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getMessageUsageProjection, getMessageTaskTokenBudgetBaseline } = vi.hoisted(() => ({
  getMessageUsageProjection: vi.fn(),
  getMessageTaskTokenBudgetBaseline: vi.fn()
}))

vi.mock('@data/services/AiUsageRecordService', () => ({
  aiUsageRecordService: { getMessageUsageProjection, getMessageTaskTokenBudgetBaseline }
}))

import { resolveTaskBudgetPriorUsedTokens } from '../taskTokenBudget'

describe('resolveTaskBudgetPriorUsedTokens', () => {
  beforeEach(() => {
    getMessageUsageProjection.mockReset()
    getMessageTaskTokenBudgetBaseline.mockReset()
  })

  it('seeds from the persisted projection minus the stamped retry baseline', () => {
    getMessageUsageProjection.mockReturnValue({ totalTokens: 15_000, inputTokens: 0, outputTokens: 0 })
    getMessageTaskTokenBudgetBaseline.mockReturnValue(9_000)

    expect(resolveTaskBudgetPriorUsedTokens('reply-1')).toBe(6_000)
  })

  it('honours an explicit baseline override over the stamped row baseline (retry fold)', () => {
    // Retry fold runs BEFORE `resetAssistantForRetry` stamps the pre-retry
    // total, so the row still carries the previous attempt's baseline (or
    // none). The caller captured the failed attempt's total (9,000) before
    // the fold; seeding from it scopes the fold to the new attempt alone.
    getMessageUsageProjection.mockReturnValue({ totalTokens: 9_500, inputTokens: 0, outputTokens: 0 })
    getMessageTaskTokenBudgetBaseline.mockReturnValue(0)

    expect(resolveTaskBudgetPriorUsedTokens('reply-1', 9_000)).toBe(500)
    expect(getMessageTaskTokenBudgetBaseline).not.toHaveBeenCalled()
  })

  it('clamps a projection below the baseline to zero', () => {
    getMessageUsageProjection.mockReturnValue({ totalTokens: 100, inputTokens: 0, outputTokens: 0 })

    expect(resolveTaskBudgetPriorUsedTokens('reply-1', 9_000)).toBe(0)
  })

  it('ignores an invalid baseline override and falls back to the stamped baseline', () => {
    getMessageUsageProjection.mockReturnValue({ totalTokens: 15_000, inputTokens: 0, outputTokens: 0 })
    getMessageTaskTokenBudgetBaseline.mockReturnValue(9_000)

    expect(resolveTaskBudgetPriorUsedTokens('reply-1', Number.NaN)).toBe(6_000)
    expect(resolveTaskBudgetPriorUsedTokens('reply-1', -1)).toBe(6_000)
  })
})

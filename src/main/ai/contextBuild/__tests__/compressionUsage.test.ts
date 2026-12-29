import type { LanguageModelV3 } from '@ai-sdk/provider'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { recordInvocation } = vi.hoisted(() => ({ recordInvocation: vi.fn() }))

vi.mock('@data/services/AiUsageRecordService', () => ({
  aiUsageRecordService: {
    recordInvocation,
    getMessageUsageProjection: vi.fn(() => ({ totalTokens: 0, inputTokens: 0, outputTokens: 0 })),
    getMessageTaskTokenBudgetBaseline: vi.fn(() => 0)
  }
}))

vi.mock('@main/ai/utils/usageCapture', () => ({
  assistantSourceSnapshot: vi.fn(() => null)
}))

import { createTaskTokenBudgetAssert } from '../../runtime/aiSdk/params/taskTokenBudget'
import { wrapCompressionModelForUsageTracking } from '../compressionUsage'

function usage(total: number) {
  return {
    inputTokens: { total: total - 1, noCache: total - 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 }
  }
}

function fakeModel(chunkTotals: number[]) {
  let calls = 0
  const model = {
    specificationVersion: 'v3',
    provider: 'openai',
    modelId: 'compressor',
    supportedUrls: {},
    doGenerate: vi.fn(async () => {
      const total = chunkTotals[calls++]
      return {
        content: [{ type: 'text' as const, text: 'summary' }],
        finishReason: { unified: 'stop' as const, raw: 'stop' },
        usage: usage(total),
        warnings: []
      }
    }),
    doStream: vi.fn()
  } as unknown as LanguageModelV3
  return { model, calls: () => calls }
}

function descriptor(model: LanguageModelV3) {
  return {
    languageModel: model,
    contextWindow: 128_000,
    usageContext: {
      providerId: 'openai',
      modelId: 'compressor',
      source: null,
      messageRef: null,
      pricingSnapshot: null,
      reportedCostCurrency: null,
      trustProviderReportedCost: false,
      credentialReceipt: undefined
    }
  } as never
}

describe('wrapCompressionModelForUsageTracking budget guard', () => {
  beforeEach(() => {
    recordInvocation.mockClear()
  })

  it('refuses the next chunk once charged chunks reach the task token budget', async () => {
    const { model, calls } = fakeModel([6_000, 6_000, 6_000])
    let usedTokens = 0
    const wrapped = wrapCompressionModelForUsageTracking({
      descriptor: descriptor(model),
      messageId: 'reply-1',
      onTotalTokens: (totalTokens) => {
        usedTokens += totalTokens
      },
      onBeforeGenerate: createTaskTokenBudgetAssert({
        budgetTokens: 10_000,
        getUsedTokens: () => usedTokens
      })
    })

    await wrapped.doGenerate({} as never)
    await wrapped.doGenerate({} as never)
    await expect(wrapped.doGenerate({} as never)).rejects.toMatchObject({ i18nKey: 'task_token_budget_reached' })

    // Two chunks billed (12k total, crossing the 10k cap on the second);
    // the third chunk is refused before the provider is contacted.
    expect(calls()).toBe(2)
    expect(usedTokens).toBe(12_000)
  })

  it('refuses the first chunk when prior task usage already reaches the budget', async () => {
    const { model, calls } = fakeModel([6_000])
    const wrapped = wrapCompressionModelForUsageTracking({
      descriptor: descriptor(model),
      messageId: 'reply-1',
      onBeforeGenerate: createTaskTokenBudgetAssert({
        budgetTokens: 10_000,
        getUsedTokens: () => 10_000
      })
    })

    await expect(wrapped.doGenerate({} as never)).rejects.toMatchObject({ i18nKey: 'task_token_budget_reached' })
    expect(calls()).toBe(0)
  })
})

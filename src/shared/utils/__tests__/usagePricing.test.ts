import { describe, expect, it } from 'vitest'

import { CHERRY_CLOUD_PROVIDER_ID, CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import type { AiUsageRecordEntry } from '@shared/data/types/aiUsageRecord'

import { computeCherryInFixedImageCost, hasFreeVariantModelId, isFreeUsageRecord } from '../usagePricing'

function makeEntry(
  overrides: Partial<Pick<AiUsageRecordEntry, 'providerId' | 'modelId' | 'costSource' | 'pricingSnapshot'>> = {}
): Pick<AiUsageRecordEntry, 'providerId' | 'modelId' | 'costSource' | 'pricingSnapshot'> {
  return {
    providerId: 'openai',
    modelId: 'gpt-4o',
    costSource: 'computed',
    pricingSnapshot: null,
    ...overrides
  }
}

describe('hasFreeVariantModelId', () => {
  it.each([
    'deepseek/deepseek-r1:free',
    'deepseek-v4.1-flash-1017-free',
    'qwen/qwen3.5-35b-a3b(free)',
    'cherryai-subscription::deepseek-v4.1-flash-1017-free',
    'deepseek-v4.1-flash-free-2605',
    'deepseek-v4.1-flash-free-20260501',
    'qwen3-32b-free@001'
  ])('matches explicit registry free-variant marker in %s', (modelId) => {
    expect(hasFreeVariantModelId(modelId)).toBe(true)
  })

  it.each([
    null,
    undefined,
    '',
    'free',
    '-free',
    ':free',
    '(free)',
    'freedom-70b',
    'handsfree-v1',
    'non-free-model',
    'non-free',
    'no-free',
    'deepseek-v4.1-flash'
  ])('does not treat %s as a free-variant model id', (modelId) => {
    expect(hasFreeVariantModelId(modelId)).toBe(false)
  })
})

describe('isFreeUsageRecord', () => {
  it('never masks a provider-billed record even when snapshot or model id looks free', () => {
    expect(
      isFreeUsageRecord(
        makeEntry({
          providerId: CHERRY_CLOUD_PROVIDER_ID,
          modelId: 'deepseek-v4.1-flash-1017-free',
          costSource: 'provider',
          pricingSnapshot: {
            currency: 'USD',
            inputPerMillionTokens: 0.3,
            isFreeQuota: true,
            capturedAt: '2026-11-01T00:00:00.000Z'
          }
        })
      )
    ).toBe(false)
  })

  it('prefers the persisted pricingSnapshot.isFreeQuota flag over live state and model id suffixes', () => {
    expect(
      isFreeUsageRecord(
        makeEntry({
          providerId: CHERRY_CLOUD_PROVIDER_ID,
          modelId: 'amd/kimi-k2.5',
          pricingSnapshot: {
            currency: 'USD',
            inputPerMillionTokens: 0.3,
            isFreeQuota: true,
            capturedAt: '2026-11-01T00:00:00.000Z'
          }
        }),
        { isCherryCloudModelFree: () => false }
      )
    ).toBe(true)

    expect(
      isFreeUsageRecord(
        makeEntry({
          providerId: CHERRY_CLOUD_PROVIDER_ID,
          modelId: 'deepseek-free',
          pricingSnapshot: {
            currency: 'USD',
            inputPerMillionTokens: 0.3,
            isFreeQuota: false,
            capturedAt: '2026-11-01T00:00:00.000Z'
          }
        }),
        { isCherryCloudModelFree: () => true }
      )
    ).toBe(false)
  })

  it('treats built-in managed CherryAI records as free without needing a snapshot flag', () => {
    expect(
      isFreeUsageRecord(
        makeEntry({
          providerId: CHERRYAI_PROVIDER_ID,
          modelId: 'qwen'
        })
      )
    ).toBe(true)
  })

  it('uses live Cherry Cloud availability for historical Cloud rows without an explicit snapshot flag', () => {
    expect(
      isFreeUsageRecord(
        makeEntry({
          providerId: CHERRY_CLOUD_PROVIDER_ID,
          modelId: 'amd/kimi-k2.5'
        }),
        { isCherryCloudModelFree: (id) => (id === `${CHERRY_CLOUD_PROVIDER_ID}::amd/kimi-k2.5` ? true : undefined) }
      )
    ).toBe(true)

    expect(
      isFreeUsageRecord(
        makeEntry({
          providerId: CHERRY_CLOUD_PROVIDER_ID,
          modelId: 'deepseek-free'
        }),
        { isCherryCloudModelFree: () => false }
      )
    ).toBe(false)

    expect(
      isFreeUsageRecord(
        makeEntry({
          providerId: CHERRY_CLOUD_PROVIDER_ID,
          modelId: 'deepseek-v4.1-flash-1017-free'
        }),
        { isCherryCloudModelFree: () => undefined }
      )
    ).toBe(true)
  })
})

it('charges cached image input once and assigns output to the image bucket only with complete rates', () => {
  const usage = { inputTokens: 100, outputTokens: 5, cacheReadTokens: 20 }
  const pricing = {
    currency: 'USD' as const,
    capturedAt: '2026-01-01T00:00:00Z',
    inputPerMillionTokens: 10,
    cacheReadPerMillionTokens: 2
  }
  expect(computeCherryInFixedImageCost(usage, pricing)).toBeUndefined()
  expect(computeCherryInFixedImageCost(usage, { ...pricing, outputPerMillionTokens: 20 })).toEqual({
    amount: expect.closeTo(0.00094, 12),
    breakdown: { input: 0.0008, cacheRead: 0.00004, image: 0.0001 }
  })
})

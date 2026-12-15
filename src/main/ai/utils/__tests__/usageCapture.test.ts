import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { CHERRY_CLOUD_PROVIDER_ID, CHERRYAI_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { CHERRYIN_WEEKDAY_BILLING } from '@shared/utils/providerBillingDefaults'

import { createAiUsageCaptureContext, resolveUsageFreeQuota } from '../usageCapture'

describe('resolveUsageFreeQuota & createAiUsageCaptureContext', () => {
  const getAccountReceipt = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(application, 'get').mockImplementation((name: string) => {
      if (name === 'CherryCloudService') {
        return { getAccountReceipt } as never
      }
      throw new Error(`Unexpected application.get(${name})`)
    })
  })

  it.each([
    { providerId: 'openai', billing: undefined },
    { providerId: 'cherryin', billing: CHERRYIN_WEEKDAY_BILLING }
  ])('omits the unknown-start marker for ordinary $providerId requests', ({ providerId, billing }) => {
    const { pricingSnapshot } = createAiUsageCaptureContext({
      providerId,
      modelId: 'gpt-4o',
      pricing: { input: { perMillionTokens: 2, currency: 'USD' }, output: { perMillionTokens: 6, currency: 'USD' } },
      billing
    })
    expect(pricingSnapshot).not.toBeNull()
    expect(pricingSnapshot).not.toHaveProperty('invocationStartUnknown')
  })

  it('marks built-in CherryAI invocations as free quota', () => {
    expect(resolveUsageFreeQuota({ providerId: CHERRYAI_PROVIDER_ID, modelId: 'qwen' })).toBe(true)

    const context = createAiUsageCaptureContext({
      providerId: CHERRYAI_PROVIDER_ID,
      modelId: 'qwen',
      pricing: {
        input: { perMillionTokens: 0.1, currency: 'USD' },
        output: { perMillionTokens: 0.2, currency: 'USD' }
      },
      isFreeQuota: resolveUsageFreeQuota({ providerId: CHERRYAI_PROVIDER_ID, modelId: 'qwen' })
    })

    expect(context.pricingSnapshot?.isFreeQuota).toBe(true)
  })

  it('uses CherryCloudService freeModelIds and entitlement state for Cherry Cloud models', () => {
    getAccountReceipt.mockReturnValue({
      models: {
        freshness: 'fresh',
        observedRevision: 1,
        value: {
          freeModelIds: [`${CHERRY_CLOUD_PROVIDER_ID}::amd/linked`],
          entitledModelIds: [
            `${CHERRY_CLOUD_PROVIDER_ID}::amd/linked`,
            `${CHERRY_CLOUD_PROVIDER_ID}::deepseek-free`,
            `${CHERRY_CLOUD_PROVIDER_ID}::claude-sonnet`
          ],
          catalogModelIds: null
        }
      }
    })

    expect(resolveUsageFreeQuota({ providerId: CHERRY_CLOUD_PROVIDER_ID, modelId: 'amd/linked' })).toBe(true)
    expect(resolveUsageFreeQuota({ providerId: CHERRY_CLOUD_PROVIDER_ID, modelId: 'deepseek-free' })).toBe(false)
    expect(resolveUsageFreeQuota({ providerId: CHERRY_CLOUD_PROVIDER_ID, modelId: 'claude-sonnet' })).toBeUndefined()
  })

  it('falls back to registry free-variant suffix when Cherry Cloud snapshot is unknown unless custom pricing is set', () => {
    getAccountReceipt.mockReturnValue({
      models: { freshness: 'unknown', error: null }
    })

    expect(
      resolveUsageFreeQuota({
        providerId: CHERRY_CLOUD_PROVIDER_ID,
        modelId: 'deepseek-v4.1-flash-1017-free'
      })
    ).toBe(true)

    expect(
      resolveUsageFreeQuota({
        providerId: CHERRY_CLOUD_PROVIDER_ID,
        modelId: 'deepseek-v4.1-flash-1017-free',
        hasCustomPricing: true
      })
    ).toBeUndefined()
  })

  it('captures third-party free-variant models as free unless custom pricing overrides it, and omits flag for paid models', () => {
    expect(resolveUsageFreeQuota({ providerId: 'openrouter', modelId: 'deepseek/deepseek-r1:free' })).toBe(true)
    expect(
      resolveUsageFreeQuota({
        providerId: 'openrouter',
        modelId: 'deepseek/deepseek-r1:free',
        hasCustomPricing: true
      })
    ).toBe(false)

    const regularContext = createAiUsageCaptureContext({
      providerId: 'openai',
      modelId: 'gpt-4o',
      pricing: {
        input: { perMillionTokens: 2.5, currency: 'USD' },
        output: { perMillionTokens: 10, currency: 'USD' }
      },
      isFreeQuota: resolveUsageFreeQuota({ providerId: 'openai', modelId: 'gpt-4o' })
    })

    expect(regularContext.pricingSnapshot?.isFreeQuota).toBeUndefined()
    expect('isFreeQuota' in (regularContext.pricingSnapshot ?? {})).toBe(false)
  })
})

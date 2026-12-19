import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { classifyModelPricing } from '../modelPricingStatus'

const zero = { perMillionTokens: 0 }
const missing = { perMillionTokens: null }
const paid = { perMillionTokens: 1 }
const pricing = { input: zero, output: zero }
const model = { capabilities: [], pricing }
const pricingFetchedAt = '2026-10-16T00:00:00.000Z'

describe('model pricing', () => {
  it('keeps automatic zero prices separate from manual zero and cleared prices', () => {
    expect(classifyModelPricing({ ...model, pricingFetchedAt })).toEqual({
      status: 'free',
      isManual: false,
      isOfficialFree: true,
      fetchedAt: pricingFetchedAt
    })
    expect(classifyModelPricing({ ...model, hasCustomPricing: true })).toEqual({
      status: 'free',
      isManual: true,
      isOfficialFree: false,
      fetchedAt: null
    })
    expect(
      classifyModelPricing({ ...model, pricing: { input: missing, output: missing }, hasCustomPricing: true })
    ).toMatchObject({ isManual: true, status: 'unknown' })
  })
  it('requires explicit zero rates and charges for any positive rate', () => {
    expect(classifyModelPricing({ capabilities: [] })).toMatchObject({ status: 'unknown', fetchedAt: null })
    for (const extra of [
      { input: missing },
      { output: { perMillionTokens: NaN } },
      { cacheRead: missing },
      { inputTokenTiers: [{ minInputTokens: 10, input: zero, output: missing }] }
    ]) {
      expect(classifyModelPricing({ ...model, pricing: { ...pricing, ...extra } }).status).toBe('unknown')
    }
    for (const extra of [
      { output: paid },
      { cacheWrite: paid },
      { input: missing, perImage: { price: 1 } },
      { perMinute: { price: 1 } },
      { inputTokenTiers: [{ minInputTokens: 10, ...pricing, cacheRead: paid }] }
    ]) {
      expect(classifyModelPricing({ ...model, pricing: { ...pricing, ...extra } }).status).toBe('paid')
    }
  })
  it.each([MODEL_CAPABILITY.AUDIO_GENERATION, MODEL_CAPABILITY.VIDEO_GENERATION])(
    'does not infer free %s from zero token rates',
    (capability) => {
      expect(classifyModelPricing({ ...model, capabilities: [capability] })).toMatchObject({
        status: 'unknown',
        isOfficialFree: false
      })
    }
  )

  it.each([ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH, ENDPOINT_TYPE.OPENAI_AUDIO_TRANSCRIPTION])(
    'requires explicit minute pricing for %s',
    (endpoint) => {
      const audio = { ...model, endpointTypes: [endpoint] }
      expect(classifyModelPricing(audio).status).toBe('unknown')
      expect(classifyModelPricing({ ...audio, pricing: { ...pricing, perMinute: { price: 0 } } }).isOfficialFree).toBe(
        true
      )
    }
  )

  it('requires an explicit image price for free image generation', () => {
    const image = { ...model, capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION] }
    expect(classifyModelPricing(image).status).toBe('unknown')
    expect(classifyModelPricing({ ...image, pricing: { ...pricing, perImage: { price: 0 } } }).isOfficialFree).toBe(
      true
    )
  })
})

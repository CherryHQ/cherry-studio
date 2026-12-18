import { MODEL_CAPABILITY, type Model } from '@shared/data/types/model'

type PricingModel = Pick<Model, 'pricing' | 'hasCustomPricing' | 'pricingFetchedAt' | 'capabilities'>

export interface ModelPricingClassification {
  status: 'free' | 'paid' | 'unknown'
  isManual: boolean
  isOfficialFree: boolean
  fetchedAt: string | null
}

function pricingStatus({ pricing, capabilities }: PricingModel): ModelPricingClassification['status'] {
  if (!pricing) return 'unknown'
  const rates: (number | null | undefined)[] = []
  for (const tier of [pricing, ...(pricing.inputTokenTiers ?? [])]) {
    rates.push(tier.input?.perMillionTokens, tier.output?.perMillionTokens)
    if (tier.cacheRead) rates.push(tier.cacheRead.perMillionTokens)
    if (tier.cacheWrite) rates.push(tier.cacheWrite.perMillionTokens)
  }
  if (pricing.perImage) rates.push(pricing.perImage.price)
  if (pricing.perMinute) rates.push(pricing.perMinute.price)
  if (rates.some((rate) => typeof rate === 'number' && Number.isFinite(rate) && rate > 0)) return 'paid'
  // Zero token rates alone say nothing about the cost of generating an image.
  if (capabilities.includes(MODEL_CAPABILITY.IMAGE_GENERATION) && !pricing.perImage) return 'unknown'
  return rates.every((rate) => rate === 0) ? 'free' : 'unknown'
}

export function classifyModelPricing(model: PricingModel): ModelPricingClassification {
  const status = pricingStatus(model)
  const isManual = Boolean(model.hasCustomPricing)
  return {
    status,
    isManual,
    isOfficialFree: !isManual && status === 'free',
    fetchedAt: !isManual && model.pricing ? (model.pricingFetchedAt ?? null) : null
  }
}

export function isOfficiallyFreeModel(model: PricingModel): boolean {
  return classifyModelPricing(model).isOfficialFree
}

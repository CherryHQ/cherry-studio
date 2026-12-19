import { ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY, type Model } from '@shared/data/types/model'

type PricingModel = Pick<
  Model,
  | 'pricing'
  | 'hasCustomPricing'
  | 'pricingFetchedAt'
  | 'capabilities'
  | 'endpointTypes'
  | 'inputModalities'
  | 'outputModalities'
>

export interface ModelPricingClassification {
  status: 'free' | 'paid' | 'unknown'
  isManual: boolean
  isOfficialFree: boolean
  fetchedAt: string | null
}

function pricingStatus({
  pricing,
  capabilities,
  endpointTypes,
  inputModalities,
  outputModalities
}: PricingModel): ModelPricingClassification['status'] {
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
  // Switching the model type to Text can remove media capabilities while retaining catalog modalities.
  if (
    !pricing.perImage &&
    (capabilities.includes(MODEL_CAPABILITY.IMAGE_GENERATION) || outputModalities?.includes(MODALITY.IMAGE))
  )
    return 'unknown'
  if (capabilities.includes(MODEL_CAPABILITY.VIDEO_GENERATION) || outputModalities?.includes(MODALITY.VIDEO))
    return 'unknown'
  const isTranscription =
    capabilities.includes(MODEL_CAPABILITY.AUDIO_TRANSCRIPT) ||
    (inputModalities?.includes(MODALITY.AUDIO) === true &&
      !inputModalities.includes(MODALITY.TEXT) &&
      outputModalities?.includes(MODALITY.TEXT) === true)
  if (
    !pricing.perMinute &&
    (capabilities.includes(MODEL_CAPABILITY.AUDIO_GENERATION) ||
      outputModalities?.includes(MODALITY.AUDIO) ||
      isTranscription ||
      endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH) ||
      endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_AUDIO_TRANSCRIPTION))
  )
    return 'unknown'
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

import { stripDateSnapshot } from '@cherrystudio/provider-registry'
import {
  CHERRY_CLOUD_PROVIDER_ID,
  isManagedCherryAiProviderId,
  isManagedCherryCloudModel
} from '@shared/data/presets/cherryai'
import {
  type AiUsageCostBreakdown,
  type AiUsagePricingSnapshot,
  AiUsagePricingSnapshotSchema,
  type AiUsageRecordEntry
} from '@shared/data/types/aiUsageRecord'
import { createUniqueModelId, type RuntimeModelPricing, type UniqueModelId } from '@shared/data/types/model'

const PER_MILLION = 1_000_000
const PROTECTED_FREE_COMPOUND_PREFIXES = ['non', 'no', 'pre', 'anti', 'post'] as const

function extractRawModelId(modelId: string): string {
  const separatorIndex = modelId.indexOf('::')
  return separatorIndex >= 0 ? modelId.slice(separatorIndex + 2) : modelId
}

/**
 * Matches only the registry's explicit free-channel variant markers (`:free`, `(free)`, `-free`),
 * after stripping optional `providerId::` / `org/` namespaces and trailing release-date stamps.
 */
export function hasFreeVariantModelId(modelId: string | null | undefined): boolean {
  if (!modelId) return false
  const raw = extractRawModelId(modelId)
  const slashIndex = raw.lastIndexOf('/')
  const baseName = (slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw).toLowerCase().trim()
  if (!baseName) return false

  const candidate = stripDateSnapshot(baseName)
  if (candidate.endsWith(':free')) {
    return candidate.length > ':free'.length
  }
  if (candidate.endsWith('(free)')) {
    return candidate.slice(0, -'(free)'.length).trim().length > 0
  }
  if (candidate.endsWith('-free')) {
    const remaining = candidate.slice(0, -'-free'.length)
    return (
      remaining.length > 0 &&
      !PROTECTED_FREE_COMPOUND_PREFIXES.some((prefix) => remaining === prefix || remaining.endsWith(`-${prefix}`))
    )
  }
  return false
}

/**
 * Determines whether a usage record came from a free channel/quota so locally computed
 * public-list estimates are never presented as an actual charge.
 */
export function isFreeUsageRecord(
  entry: Pick<AiUsageRecordEntry, 'providerId' | 'modelId' | 'costSource' | 'pricingSnapshot'>,
  options?: {
    isCherryCloudModelFree?: (uniqueModelId: UniqueModelId) => boolean | undefined
  }
): boolean {
  if (entry.costSource === 'provider') return false
  if (entry.pricingSnapshot?.isFreeQuota !== undefined) return entry.pricingSnapshot.isFreeQuota
  if (entry.providerId && isManagedCherryAiProviderId(entry.providerId)) return true

  if (
    entry.providerId &&
    isManagedCherryCloudModel(entry.providerId) &&
    entry.modelId &&
    options?.isCherryCloudModelFree
  ) {
    try {
      const uniqueModelId = createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, extractRawModelId(entry.modelId))
      const liveDecision = options.isCherryCloudModelFree(uniqueModelId)
      if (liveDecision !== undefined) return liveDecision
    } catch {
      // Malformed modelId cannot form a UniqueModelId; fall through to suffix check.
    }
  }

  return hasFreeVariantModelId(entry.modelId)
}

function pricingCurrency(pricing: RuntimeModelPricing): AiUsagePricingSnapshot['currency'] | undefined {
  const tokenRates = [
    pricing.input,
    pricing.output,
    pricing.cacheRead,
    pricing.cacheWrite,
    ...(pricing.inputTokenTiers ?? []).flatMap((tier) => [tier.input, tier.output, tier.cacheRead, tier.cacheWrite])
  ].filter((rate) => rate !== undefined)
  const explicitCurrencies = tokenRates
    .map((rate) => rate.currency)
    .filter((currency): currency is AiUsagePricingSnapshot['currency'] => currency !== undefined)
  if (explicitCurrencies.length === 0) return undefined
  if (explicitCurrencies.some((currency) => currency !== explicitCurrencies[0])) return undefined
  return explicitCurrencies[0]
}

export function createAiUsagePricingSnapshot(
  pricing: RuntimeModelPricing | null | undefined,
  capturedAt = new Date().toISOString()
): AiUsagePricingSnapshot | null {
  if (!pricing) return null
  const currency = pricingCurrency(pricing)
  if (!currency) return null

  const snapshot = {
    currency,
    ...(pricing.input?.perMillionTokens != null ? { inputPerMillionTokens: pricing.input.perMillionTokens } : {}),
    ...(pricing.output?.perMillionTokens != null ? { outputPerMillionTokens: pricing.output.perMillionTokens } : {}),
    ...(pricing.cacheRead?.perMillionTokens != null
      ? { cacheReadPerMillionTokens: pricing.cacheRead.perMillionTokens }
      : {}),
    ...(pricing.cacheWrite?.perMillionTokens != null
      ? { cacheWritePerMillionTokens: pricing.cacheWrite.perMillionTokens }
      : {}),
    ...(pricing.inputTokenTiers?.length
      ? {
          inputTokenTiers: pricing.inputTokenTiers.map((tier) => ({
            minInputTokens: tier.minInputTokens,
            ...(tier.input.perMillionTokens != null ? { inputPerMillionTokens: tier.input.perMillionTokens } : {}),
            ...(tier.output.perMillionTokens != null ? { outputPerMillionTokens: tier.output.perMillionTokens } : {}),
            ...(tier.cacheRead?.perMillionTokens != null
              ? { cacheReadPerMillionTokens: tier.cacheRead.perMillionTokens }
              : {}),
            ...(tier.cacheWrite?.perMillionTokens != null
              ? { cacheWritePerMillionTokens: tier.cacheWrite.perMillionTokens }
              : {})
          }))
        }
      : {}),
    ...(pricing.perImage
      ? {
          perImage: {
            price: pricing.perImage.price,
            unit: pricing.perImage.unit ?? 'image'
          }
        }
      : {}),
    capturedAt
  }
  const parsed = AiUsagePricingSnapshotSchema.safeParse(snapshot)
  return parsed.success ? parsed.data : null
}

interface LanguageCostUsage {
  inputTokens?: number
  outputTokens?: number
  inputTokenDetails?: {
    noCacheTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    cacheWriteBillableTokens?: number
  }
}

interface LanguageCostResult {
  cost: number
  breakdown: AiUsageCostBreakdown
}

/**
 * Compute the usage-record domain's cache-aware language cost from the all-in
 * input count and any provider breakdown. Partial cache details are subtracted
 * from the total so no token can be priced as both regular input and cached
 * input. A cost is returned only when every non-zero usage bucket has a known
 * rate.
 */
export function computeLanguageCost(
  usage: LanguageCostUsage,
  pricing: AiUsagePricingSnapshot
): LanguageCostResult | undefined {
  const details = usage.inputTokenDetails
  const inputTokens =
    usage.inputTokens ??
    (details?.noCacheTokens !== undefined
      ? details.noCacheTokens + (details.cacheReadTokens ?? 0) + (details.cacheWriteTokens ?? 0)
      : undefined)
  let rates: Pick<
    AiUsagePricingSnapshot,
    'inputPerMillionTokens' | 'outputPerMillionTokens' | 'cacheReadPerMillionTokens' | 'cacheWritePerMillionTokens'
  > = pricing
  if (pricing.inputTokenTiers?.length) {
    if (inputTokens === undefined) return undefined
    for (const tier of pricing.inputTokenTiers) {
      if (inputTokens < tier.minInputTokens) break
      rates = tier
    }
  }

  const cacheReadTokens = details?.cacheReadTokens
  const cacheWriteTokens = details?.cacheWriteTokens
  const hasCacheDetails = cacheReadTokens !== undefined || cacheWriteTokens !== undefined
  const nonCacheInput =
    details?.noCacheTokens ??
    (inputTokens !== undefined
      ? hasCacheDetails
        ? Math.max(0, inputTokens - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0))
        : inputTokens
      : undefined)

  const buckets = [
    ['input', nonCacheInput, rates.inputPerMillionTokens],
    ['cacheRead', cacheReadTokens, rates.cacheReadPerMillionTokens ?? rates.inputPerMillionTokens],
    [
      'cacheWrite',
      details?.cacheWriteBillableTokens ?? cacheWriteTokens,
      rates.cacheWritePerMillionTokens ?? rates.inputPerMillionTokens
    ],
    ['output', usage.outputTokens, rates.outputPerMillionTokens]
  ] as const

  if (!buckets.some(([, tokens, rate]) => tokens !== undefined && rate !== undefined)) return undefined
  if (buckets.some(([, tokens, rate]) => tokens !== undefined && tokens > 0 && rate === undefined)) return undefined

  const breakdown: AiUsageCostBreakdown = {}
  let cost = 0
  for (const [key, tokens, rate] of buckets) {
    if (tokens === undefined || rate === undefined) continue
    const value = (tokens * rate) / PER_MILLION
    breakdown[key] = value
    cost += value
  }

  return Number.isFinite(cost) && cost >= 0 ? { cost, breakdown } : undefined
}

export function computeCherryInFixedImageCost(
  {
    inputTokens,
    outputTokens,
    cacheReadTokens
  }: { inputTokens: number; outputTokens: number; cacheReadTokens: number },
  pricing: AiUsagePricingSnapshot
): { amount: number; breakdown: AiUsageCostBreakdown } | undefined {
  const computed = computeLanguageCost({ inputTokens, outputTokens, inputTokenDetails: { cacheReadTokens } }, pricing)
  if (!computed) return undefined
  const { output, ...input } = computed.breakdown
  return { amount: computed.cost, breakdown: { ...input, image: output } }
}

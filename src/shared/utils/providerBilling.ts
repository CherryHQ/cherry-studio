import type { AiUsagePricingSnapshot } from '@shared/data/types/aiUsageRecord'
import type { RuntimeModelPricing } from '@shared/data/types/model'
import { billingTimeMinutes, type BillingResolution, type ProviderBilling } from '@shared/data/types/providerBilling'

import {
  CHERRYIN_GEMINI_MODALITY_VERSION,
  CHERRYIN_WEEKDAY_BILLING,
  getCherryInGeminiModalityRates,
  getCherryInOpenAIImageRuleVersion,
  getCherryInPublishedPricing
} from './providerBillingDefaults'

function getRuleVersion(billing: ProviderBilling, modelId: string): string {
  if (billing.source === 'deepseek') return '2026-11-14-weekdays'
  if (billing.scheduleEnabled) return '2026-11-26-weekdays'
  if (getCherryInGeminiModalityRates(modelId)) return CHERRYIN_GEMINI_MODALITY_VERSION
  return getCherryInOpenAIImageRuleVersion(modelId) ?? '2026-11-26-cache-duration'
}

export function resolveProviderBilling(
  pricing: RuntimeModelPricing | null | undefined,
  billing: ProviderBilling | undefined,
  modelId: string,
  startedAt: Date | null,
  defaultBilling?: ProviderBilling
): { pricing: RuntimeModelPricing | null; billing?: BillingResolution } {
  // oxlint-disable-next-line no-restricted-globals -- Resolve nested pricing tiers once per estimate/request without exposing configured prices.
  if (!billing) return { pricing: pricing ? structuredClone(pricing) : null }
  const resolution: BillingResolution = {
    mode: 'multiplier',
    multiplier: billing.defaultMultiplier,
    timeZone: billing.timeZone,
    reason: 'default',
    ...(billing.source
      ? {
          source: billing.source,
          ruleVersion: getRuleVersion(billing, modelId)
        }
      : {}),
    ...(startedAt ? { pricedAt: startedAt.toISOString() } : {})
  }
  if (billing.scheduleEnabled && billing.periods.length > 0) {
    if (!startedAt) {
      const coveredMinutes = billing.periods.reduce((total, { start, end }) => {
        const duration = billingTimeMinutes(end) - billingTimeMinutes(start)
        return total + (duration > 0 ? duration : duration + 1440)
      }, 0)
      // Legacy model-price rules use the default multiplier for this time-independent estimate.
      const defaultApplies =
        Boolean(billing.calendar) || coveredMinutes < 1440 || billing.periods.some((period) => period.mode === 'prices')
      const peak = billing.periods
        .filter((period) => period.mode === 'multiplier')
        .sort((a, b) => b.multiplier - a.multiplier)[0]
      resolution.reason = 'peak_fallback'
      if (peak && (!defaultApplies || peak.multiplier > billing.defaultMultiplier)) {
        resolution.multiplier = peak.multiplier
        resolution.periodId = peak.id
        resolution.periodName = peak.name
      }
    } else {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: billing.timeZone,
        hourCycle: 'h23',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit'
      }).formatToParts(startedAt)
      const minute =
        Number(parts.find((part) => part.type === 'hour')?.value) * 60 +
        Number(parts.find((part) => part.type === 'minute')?.value)
      const weekday = parts.find((part) => part.type === 'weekday')?.value
      const weekend = billing.calendar === 'cn-weekdays' && (weekday === 'Sat' || weekday === 'Sun')
      const period = weekend
        ? undefined
        : billing.periods.find(({ start, end }) => {
            const from = billingTimeMinutes(start)
            const to = billingTimeMinutes(end)
            return to > from ? minute >= from && minute < to : minute >= from || minute < to
          })
      if (period) {
        resolution.periodId = period.id
        resolution.periodName = period.name
        resolution.reason = 'period'
        if (period.mode === 'prices') {
          const override = period.models.find((model) => model.modelId === modelId)
          if (override) {
            delete resolution.multiplier
            // oxlint-disable-next-line no-restricted-globals -- Resolve one scheduled pricing override without exposing provider configuration.
            return { pricing: structuredClone(override.pricing), billing: { ...resolution, mode: 'prices' } }
          }
          resolution.reason = 'model_fallback'
        } else resolution.multiplier = period.multiplier
      }
    }
  }
  if (defaultBilling?.source === 'cherryin') {
    resolution.source = defaultBilling.source
    resolution.ruleVersion = getRuleVersion(defaultBilling, modelId)
  }
  const basePricing = resolution.source === 'cherryin' ? (getCherryInPublishedPricing(modelId) ?? pricing) : pricing
  if (!basePricing) return { pricing: null, billing: resolution }
  // oxlint-disable-next-line no-restricted-globals -- Apply billing multipliers to private nested pricing tiers once per estimate/request.
  const effective = structuredClone(basePricing)
  const multiplier = resolution.multiplier ?? 1
  for (const rates of [effective, ...(effective.inputTokenTiers ?? [])]) {
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
      const rate = rates[key]
      if (rate?.perMillionTokens != null) rate.perMillionTokens *= multiplier
    }
  }
  if (effective.perImage) effective.perImage.price *= multiplier
  if (effective.perMinute) effective.perMinute.price *= multiplier
  return { pricing: effective, billing: resolution }
}

export function settleCherryInPricingSnapshot(
  snapshot: AiUsagePricingSnapshot | null,
  modelId: string,
  completedAt: number
): AiUsagePricingSnapshot | null {
  if (snapshot?.billing?.source !== 'cherryin' || snapshot.billing.reason !== 'peak_fallback') return snapshot

  const { billing } = resolveProviderBilling(null, CHERRYIN_WEEKDAY_BILLING, modelId, new Date(completedAt))
  const settled = { ...snapshot, billing }
  const multiplier = billing?.multiplier ?? 1
  const tokenRateKeys = [
    'inputPerMillionTokens',
    'outputPerMillionTokens',
    'cacheReadPerMillionTokens',
    'cacheWritePerMillionTokens'
  ] as const
  for (const key of tokenRateKeys) {
    if (settled[key] !== undefined) settled[key] *= multiplier
  }
  if (settled.inputTokenTiers) {
    settled.inputTokenTiers = settled.inputTokenTiers.map((tier) => {
      const scaled = { ...tier }
      for (const key of tokenRateKeys) {
        if (scaled[key] !== undefined) scaled[key] *= multiplier
      }
      return scaled
    })
  }
  if (settled.perImage) settled.perImage = { ...settled.perImage, price: settled.perImage.price * multiplier }
  return settled
}

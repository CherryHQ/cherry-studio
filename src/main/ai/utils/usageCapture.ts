import { application } from '@application'
import type {
  AiUsageCaptureContext,
  AiUsageCredentialReceipt,
  MessageRef,
  SourceSnapshot
} from '@data/services/AiUsageRecordService'
import {
  CHERRY_CLOUD_PROVIDER_ID,
  isManagedCherryAiProviderId,
  isManagedCherryCloudModel
} from '@shared/data/presets/cherryai'
import { type AiUsagePricingSnapshot, AiUsagePricingSnapshotSchema } from '@shared/data/types/aiUsageRecord'
import type { Assistant } from '@shared/data/types/assistant'
import { createUniqueModelId, type Currency, type RuntimeModelPricing } from '@shared/data/types/model'
import type { ProviderBilling } from '@shared/data/types/providerBilling'
import { resolveProviderBilling } from '@shared/utils/providerBilling'
import { createAiUsagePricingSnapshot as buildPricingSnapshot, hasFreeVariantModelId } from '@shared/utils/usagePricing'

/** Assistant source attribution for usage rows recorded outside `AiService` (e.g. compaction calls). */
export function assistantSourceSnapshot(assistant: Assistant | undefined): SourceSnapshot | undefined {
  return assistant
    ? {
        type: 'assistant',
        id: assistant.id,
        name: assistant.name,
        icon: assistant.emoji
      }
    : undefined
}

export interface CreateAiUsageCaptureContextInput {
  providerId: string
  providerName?: string | null
  modelId: string
  modelName?: string | null
  pricing?: RuntimeModelPricing | null
  pricingSnapshot?: AiUsagePricingSnapshot | null
  isFreeQuota?: boolean
  trustProviderReportedCost?: boolean
  reportedCostCurrency?: Currency | null
  credentialReceipt?: AiUsageCredentialReceipt
  source?: SourceSnapshot | null
  messageRef?: MessageRef | null
  capturedAt?: string
  billing?: ProviderBilling
  defaultBilling?: ProviderBilling
  billingModelId?: string
  invocationStartedAt?: Date | null
}

/**
 * Resolve at invocation capture time whether the call runs on a free channel/quota.
 * Returns `undefined` for ordinary non-free models so regular pricing snapshots stay unchanged.
 */
export function resolveUsageFreeQuota(input: {
  providerId: string
  modelId: string
  hasCustomPricing?: boolean
}): boolean | undefined {
  if (isManagedCherryAiProviderId(input.providerId)) {
    return true
  }

  if (isManagedCherryCloudModel(input.providerId)) {
    try {
      const modelsFact = application.get('CherryCloudService').getAccountReceipt().models
      if (modelsFact && modelsFact.freshness !== 'unknown') {
        const uniqueModelId = createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, input.modelId)
        if (modelsFact.value.freeModelIds.includes(uniqueModelId)) {
          return true
        }
        if (
          modelsFact.value.entitledModelIds.includes(uniqueModelId) ||
          modelsFact.value.catalogModelIds?.includes(uniqueModelId)
        ) {
          return hasFreeVariantModelId(input.modelId) ? false : undefined
        }
      }
    } catch {
      // CherryCloudService may be unavailable in isolated unit tests; fall back to variant check.
    }

    return !input.hasCustomPricing && hasFreeVariantModelId(input.modelId) ? true : undefined
  }

  if (hasFreeVariantModelId(input.modelId)) {
    return input.hasCustomPricing ? false : true
  }

  return undefined
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}

function cloneAndFreeze<T>(value: T): Readonly<T> {
  // oxlint-disable-next-line no-restricted-globals -- Freeze one invocation receipt after a single ownership copy of its nested inputs.
  return deepFreeze(structuredClone(value))
}

export function createAiUsagePricingSnapshot(
  ...args: Parameters<typeof buildPricingSnapshot>
): AiUsagePricingSnapshot | null {
  const snapshot = buildPricingSnapshot(...args)
  return snapshot ? cloneAndFreeze(snapshot) : null
}

/**
 * Freeze every attribution input after provider/model/credential selection and
 * before the provider call. Record completion must never consult mutable
 * provider, model, source, or rotation state.
 */
export function createAiUsageCaptureContext(input: CreateAiUsageCaptureContextInput): AiUsageCaptureContext {
  // CherryIN freezes the peak rates and selects the multiplier at settlement.
  const startedAt =
    input.billing?.source === 'cherryin' && input.billing.scheduleEnabled ? null : input.invocationStartedAt
  const resolved = resolveProviderBilling(
    input.pricing,
    input.billing,
    input.billingModelId ?? input.modelId,
    startedAt === undefined ? new Date(input.capturedAt ?? Date.now()) : startedAt,
    input.defaultBilling
  )
  const pricing = buildPricingSnapshot(resolved.pricing, input.capturedAt)
  if (pricing && resolved.billing) pricing.billing = resolved.billing
  if (pricing && input.isFreeQuota !== undefined) pricing.isFreeQuota = input.isFreeQuota
  return cloneAndFreeze({
    providerId: input.providerId,
    providerName: input.providerName ?? null,
    modelId: input.modelId,
    modelName: input.modelName ?? null,
    pricingSnapshot:
      input.pricingSnapshot === undefined
        ? pricing
        : input.pricingSnapshot === null
          ? null
          : (() => {
              const parsed = AiUsagePricingSnapshotSchema.safeParse(input.pricingSnapshot)
              return parsed.success ? parsed.data : null
            })(),
    trustProviderReportedCost: input.trustProviderReportedCost === true,
    reportedCostCurrency: input.reportedCostCurrency ?? null,
    credentialReceipt: input.credentialReceipt ?? { attribution: 'unknown' },
    source: input.source ?? null,
    messageRef: input.messageRef ?? null
  })
}

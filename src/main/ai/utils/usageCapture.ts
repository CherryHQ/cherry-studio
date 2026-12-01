import { application } from '@application'
import type { RuntimeProviderCallEvent, RuntimeProviderCallHandler } from '@cherrystudio/ai-core'
import {
  type AiUsageCaptureContext,
  type AiUsageCredentialReceipt,
  aiUsageRecordService,
  type MessageRef,
  type SourceSnapshot
} from '@data/services/AiUsageRecordService'
import {
  CHERRY_CLOUD_PROVIDER_ID,
  isManagedCherryAiProviderId,
  isManagedCherryCloudModel
} from '@shared/data/presets/cherryai'
import { type AiUsagePricingSnapshot, AiUsagePricingSnapshotSchema } from '@shared/data/types/aiUsageRecord'
import {
  createUniqueModelId,
  type Currency,
  type Model,
  type RuntimeModelPricing,
  parseUniqueModelId
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { ProviderBilling } from '@shared/data/types/providerBilling'
import { resolveProviderBilling } from '@shared/utils/providerBilling'
import { getDefaultProviderBilling } from '@shared/utils/providerBillingDefaults'
import { createAiUsagePricingSnapshot as buildPricingSnapshot, hasFreeVariantModelId } from '@shared/utils/usagePricing'

import { resolveEffectiveEndpoint } from '../provider/endpoint'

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

export function createModelUsageCaptureContext(input: {
  provider: Provider
  model: Model
  sdkModelId: string
  credentialReceipt: Parameters<typeof createAiUsageCaptureContext>[0]['credentialReceipt']
  source?: SourceSnapshot | null
  messageRef?: MessageRef | null
}): () => AiUsageCaptureContext {
  return () =>
    createAiUsageCaptureContext({
      providerId: input.provider.id,
      providerName: input.provider.name,
      modelId: input.sdkModelId,
      modelName: input.model.name,
      pricing: input.model.pricing,
      billing:
        input.provider.settings.billing ??
        getDefaultProviderBilling(
          input.provider,
          input.model,
          resolveEffectiveEndpoint(input.provider, input.model).baseUrl
        ),
      billingModelId: parseUniqueModelId(input.model.id).modelId,
      isFreeQuota: resolveUsageFreeQuota({
        providerId: input.provider.id,
        modelId: parseUniqueModelId(input.model.id).modelId,
        hasCustomPricing: input.model.hasCustomPricing
      }),
      trustProviderReportedCost: input.provider.reportsActualCost,
      reportedCostCurrency: input.provider.reportedCostCurrency,
      credentialReceipt: input.credentialReceipt,
      source: input.source,
      messageRef: input.messageRef
    })
}

export function createProviderCallHandler(context: AiUsageCaptureContext): RuntimeProviderCallHandler {
  return (event: RuntimeProviderCallEvent) => {
    aiUsageRecordService.recordInvocation({
      requestId: event.requestId,
      context,
      modality: event.modality,
      ...(event.modality === 'embedding' && event.usage
        ? { usage: { inputTokens: event.usage.tokens, totalTokens: event.usage.tokens } }
        : event.modality === 'image' && event.usage
          ? {
              usage: {
                ...(event.usage.inputTokens !== undefined ? { inputTokens: event.usage.inputTokens } : {}),
                ...(event.usage.outputTokens !== undefined ? { outputTokens: event.usage.outputTokens } : {}),
                ...(event.usage.totalTokens !== undefined ? { totalTokens: event.usage.totalTokens } : {})
              }
            }
          : {}),
      ...(event.modality === 'image' ? { imageCount: event.imageCount } : {}),
      metrics: event.metrics,
      completedAt: event.completedAt
    })
  }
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
  const resolved = resolveProviderBilling(
    input.pricing,
    input.billing,
    input.billingModelId ?? input.modelId,
    input.invocationStartedAt === undefined ? new Date(input.capturedAt ?? Date.now()) : input.invocationStartedAt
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

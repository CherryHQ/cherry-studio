/**
 * Resolve a Cherry-side compression-model selector (`<providerId>::<modelId>`
 * UniqueModelId) into a `LanguageModelV3` via the SAME path the agent uses:
 * Provider+Model rows (DataApi) → `resolveSdkConfig` → `createExecutor`
 * → `executor.languageModel(modelId)`.
 *
 * Returns `null` (never throws) on any failure — the compress feature treats
 * null as "compression off" so a misconfigured model never breaks the chat.
 */
import type { LanguageModelV3 } from '@ai-sdk/provider'
import { defaultSettingsMiddleware, wrapLanguageModel } from 'ai'

import { createExecutor } from '@cherrystudio/ai-core'
import type { AiUsageCaptureContext } from '@data/services/AiUsageRecordService'
import { loggerService } from '@logger'
import { buildConversationHeaders } from '@main/ai/provider/conversationHeader'
import { resolveEffectiveEndpoint } from '@main/ai/provider/endpoint'
import { resolveSdkConfig } from '@main/ai/provider/sdkConfig'
import { createAiUsageCaptureContext, resolveUsageFreeQuota } from '@main/ai/utils/usageCapture'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'
import { getDefaultProviderBilling } from '@shared/utils/providerBillingDefaults'

import type { ConversationRef } from '../types'
import { resolveContextWindow } from './resolveContextWindow'

const logger = loggerService.withContext('resolveCompressionModel')

/**
 * The compression model plus the window its OWN requests must fit.
 *
 * The two windows are genuinely different: chat-history trigger / keep budgets
 * belong to the request model, but the summarize call is issued against the
 * compressor, so its input+output budget must come from the compressor's
 * window. Chatting on a 128k model while compressing with an 8k one used to
 * hand the summarize call a 128k-derived budget and overflow it — durable then
 * fell back to un-compacted history, and in-loop failed the turn.
 *
 * `contextWindow` is `null` when the compressor row declares none.
 */
export interface CompressionModelDescriptor {
  readonly languageModel: LanguageModelV3
  readonly contextWindow: number | null
  /**
   * Usage-capture context for the compressor's own provider/model (message
   * attribution is filled in by the caller at wrap time). Summarize calls
   * are billed model invocations: recording them keeps the per-task token
   * budget and the per-call breakdown honest instead of invisible.
   */
  readonly usageContext?: AiUsageCaptureContext
}

function buildCompressionUsageContext(input: {
  providerId: string
  providerName: string | null
  modelId: string
  modelName: string | null
  credentialReceipt: AiUsageCaptureContext['credentialReceipt']
  pricingSnapshot: AiUsageCaptureContext['pricingSnapshot']
  trustProviderReportedCost: boolean
  reportedCostCurrency: AiUsageCaptureContext['reportedCostCurrency']
}): AiUsageCaptureContext {
  try {
    return createAiUsageCaptureContext({
      providerId: input.providerId,
      providerName: input.providerName,
      modelId: input.modelId,
      modelName: input.modelName,
      pricingSnapshot: input.pricingSnapshot,
      trustProviderReportedCost: input.trustProviderReportedCost,
      reportedCostCurrency: input.reportedCostCurrency,
      credentialReceipt: input.credentialReceipt,
      source: null,
      messageRef: null
    })
  } catch {
    // Accounting must never take compaction down with it.
    return {
      providerId: input.providerId,
      providerName: input.providerName,
      modelId: input.modelId,
      modelName: input.modelName,
      pricingSnapshot: null,
      trustProviderReportedCost: input.trustProviderReportedCost,
      reportedCostCurrency: input.reportedCostCurrency,
      credentialReceipt: input.credentialReceipt,
      source: null,
      messageRef: null
    }
  }
}

export async function resolveCompressionModel(
  modelIdRaw: string,
  conversation: ConversationRef
): Promise<CompressionModelDescriptor | null> {
  if (!modelIdRaw || !isUniqueModelId(modelIdRaw)) {
    logger.warn('compression modelId is not a valid UniqueModelId', { modelIdRaw })
    return null
  }

  const { providerId, modelId } = parseUniqueModelId(modelIdRaw)

  let provider
  let model
  try {
    provider = providerService.getByProviderId(providerId)
    model = modelService.getByKey(providerId, modelId)
  } catch (error) {
    logger.warn('compression provider/model lookup failed', {
      providerId,
      modelId,
      error: (error as Error).message
    })
    return null
  }

  if (model.supportsChat === false) {
    logger.warn('compression model does not support chat', { providerId, modelId })
    return null
  }

  try {
    const resolvedEndpoint = resolveEffectiveEndpoint(provider, model)
    const { sdkConfig, credentialReceipt } = await resolveSdkConfig(provider, model, resolvedEndpoint)
    // App provider extensions are registered beyond the executor's built-in type union.
    const executor = await createExecutor(
      sdkConfig.providerId as Parameters<typeof createExecutor>[0],
      sdkConfig.providerSettings as Parameters<typeof createExecutor>[1]
    )
    const languageModel = await executor.languageModel(sdkConfig.modelId)
    // Mirror AiService's capture-context pricing so summarize calls are
    // billed against the COMPRESSOR's pricing, not the chat model's.
    let pricingSnapshot: AiUsageCaptureContext['pricingSnapshot'] = null
    try {
      const defaultBilling = getDefaultProviderBilling(provider, model, resolvedEndpoint.baseUrl)
      pricingSnapshot = createAiUsageCaptureContext({
        providerId: provider.id,
        modelId,
        pricing: model.pricing,
        billing: provider.settings.billing ?? defaultBilling,
        defaultBilling,
        isFreeQuota: resolveUsageFreeQuota({
          providerId: provider.id,
          modelId,
          hasCustomPricing: model.hasCustomPricing
        })
      }).pricingSnapshot
    } catch (error) {
      logger.warn('Could not capture compression invocation pricing', {
        providerId,
        modelId,
        error: (error as Error).message
      })
    }
    return {
      languageModel: sdkConfig.conversationHeader
        ? wrapLanguageModel({
            model: languageModel,
            middleware: defaultSettingsMiddleware({
              settings: { headers: buildConversationHeaders(sdkConfig.conversationHeader, conversation.id) }
            })
          })
        : languageModel,
      contextWindow: resolveContextWindow(model.contextWindow),
      usageContext: buildCompressionUsageContext({
        providerId: provider.id,
        providerName: provider.name,
        modelId: sdkConfig.modelId,
        modelName: model.name,
        credentialReceipt,
        pricingSnapshot,
        trustProviderReportedCost: provider.reportsActualCost === true,
        reportedCostCurrency: provider.reportedCostCurrency ?? null
      })
    }
  } catch (error) {
    logger.warn('compression model resolution failed', {
      providerId,
      modelId,
      error: (error as Error).message
    })
    return null
  }
}

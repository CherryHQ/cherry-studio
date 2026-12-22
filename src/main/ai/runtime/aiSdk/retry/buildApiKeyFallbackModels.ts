import { type AiPlugin, resolveLanguageModel } from '@cherrystudio/ai-core'
import type { ServingCredentialReceipt } from '@main/ai/provider/credential'
import { providerService } from '@main/data/services/ProviderService'
import type { CompactionSink } from '@shared/ai/compaction'
import { isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import type { Assistant } from '@shared/data/types/assistant'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { AiChatRequest, AppProviderSettingsMap } from '../../../types'
import { buildAgentParams } from '../params/buildAgentParams'
import type { RequestFeature } from '../params/feature'
import type { FallbackResolver } from './createRetryableWrap'
import { resolveApiKeyFallbacks } from './resolveApiKeyFallbacks'

export interface BuildApiKeyFallbackModelsArgs {
  request: AiChatRequest & { messageId?: string; compactionSink?: CompactionSink }
  provider: Provider
  model: Model
  assistant: Assistant | undefined
  signal: AbortSignal | undefined
  extraFeatures: readonly RequestFeature[]
  primaryCredentialReceipt: ServingCredentialReceipt
  createUsagePlugin: (credentialReceipt: ServingCredentialReceipt) => AiPlugin
}

/** Bind the original value privately; an unchanged ID or masked suffix cannot prove it is still the same key. */
export function storedKeyGuard(providerId: string, id: string, key: string, signal?: AbortSignal) {
  return () => {
    signal?.throwIfAborted()
    try {
      const entries = providerService.getApiKeys(providerId, { enabled: true })
      const matches = entries.filter((entry) => entry.id === id)
      return matches.length === 1 && matches[0].isEnabled && matches[0].key === key
    } catch (error) {
      if (isDataApiResourceNotFoundError(error, 'Provider') && error.details?.id === providerId) return false
      throw error
    }
  }
}

/** Lazily builds the same provider/model with each remaining enabled key. */
export function buildApiKeyFallbackModels(args: BuildApiKeyFallbackModelsArgs): FallbackResolver[] {
  if (args.request.apiKeyOverride !== undefined || !('id' in args.primaryCredentialReceipt)) return []
  const keys = resolveApiKeyFallbacks(
    providerService.getApiKeys(args.provider.id, { enabled: true }),
    args.primaryCredentialReceipt
  )
  return keys.map(({ id, key }) => async () => {
    const isCredentialCurrent = storedKeyGuard(args.provider.id, id, key, args.signal)
    if (!isCredentialCurrent()) return null
    const repairUsagePlugins: { current?: AiPlugin[] } = {}
    const built = await buildAgentParams({
      request: { ...args.request, apiKeyOverride: key },
      signal: args.signal,
      provider: args.provider,
      model: args.model,
      assistant: args.assistant,
      extraFeatures: args.extraFeatures,
      getRepairUsagePlugins: () => repairUsagePlugins.current ?? [],
      compactionSink: args.request.compactionSink
    })
    args.signal?.throwIfAborted()
    const receipt = built.credentialReceipt
    if (receipt.attribution !== 'matched' || receipt.id !== id || !isCredentialCurrent()) return null
    const usagePlugin = args.createUsagePlugin(receipt)
    repairUsagePlugins.current = [usagePlugin]
    const resolved = await resolveLanguageModel<AppProviderSettingsMap>(
      built.sdkConfig.providerId,
      built.sdkConfig.providerSettings,
      built.sdkConfig.modelId,
      [...built.plugins, usagePlugin]
    )
    if (!isCredentialCurrent()) return null
    return {
      model: resolved,
      providerId: args.provider.id,
      modelId: args.model.apiModelId ?? args.model.id,
      repairToolCall: built.options.repairToolCall,
      replayRouteId: built.replayRouteId,
      isCredentialCurrent
    }
  })
}

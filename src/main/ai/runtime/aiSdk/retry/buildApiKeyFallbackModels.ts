import { type AiPlugin, resolveLanguageModel } from '@cherrystudio/ai-core'
import type { ServingCredentialReceipt } from '@main/ai/provider/credential'
import { providerService } from '@main/data/services/ProviderService'
import type { CompactionSink } from '@shared/ai/compaction'
import type { Assistant } from '@shared/data/types/assistant'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { AiChatRequest, AppProviderSettingsMap } from '../../../types'
import type { PromptProgressSink } from '../../../utils/promptProgressFetch'
import type { TaskAuxiliaryTokenUsage } from '../loop/toolLoopTermination'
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
  promptProgressSink?: PromptProgressSink
  extraFeatures: readonly RequestFeature[]
  primaryCredentialReceipt: ServingCredentialReceipt
  createUsagePlugin: (credentialReceipt: ServingCredentialReceipt) => AiPlugin
  /**
   * Primary build's auxiliary-token counter, shared so fallback compaction /
   * repair charges land in the object the live loop's budget stop reads.
   */
  taskAuxiliaryTokenUsage?: TaskAuxiliaryTokenUsage
}

/** Lazily builds the same provider/model with each remaining enabled key. */
export function buildApiKeyFallbackModels(args: BuildApiKeyFallbackModelsArgs): FallbackResolver[] {
  if (args.request.apiKeyOverride !== undefined || !('id' in args.primaryCredentialReceipt)) return []
  const keys = resolveApiKeyFallbacks(
    providerService.getApiKeys(args.provider.id, { enabled: true }),
    args.primaryCredentialReceipt
  )
  return keys.map((key) => async () => {
    const repairUsagePlugins: { current?: AiPlugin[] } = {}
    const built = await buildAgentParams({
      request: { ...args.request, apiKeyOverride: key.key },
      signal: args.signal,
      provider: args.provider,
      model: args.model,
      assistant: args.assistant,
      extraFeatures: args.extraFeatures,
      promptProgressSink: args.promptProgressSink,
      getRepairUsagePlugins: () => repairUsagePlugins.current ?? [],
      compactionSink: args.request.compactionSink,
      taskAuxiliaryTokenUsage: args.taskAuxiliaryTokenUsage
    })
    const usagePlugin = args.createUsagePlugin(built.credentialReceipt)
    repairUsagePlugins.current = [usagePlugin]
    const resolved = await resolveLanguageModel<AppProviderSettingsMap>(
      built.sdkConfig.providerId,
      built.sdkConfig.providerSettings,
      built.sdkConfig.modelId,
      [...built.plugins, usagePlugin]
    )
    return {
      model: resolved,
      providerId: args.provider.id,
      modelId: args.model.apiModelId ?? args.model.id,
      repairToolCall: built.options.repairToolCall
    }
  })
}

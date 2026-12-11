import { application } from '@application'
import { extensionRegistry } from '@cherrystudio/ai-core/provider'
import { resolvePortableCapabilities } from '@cherrystudio/model-runtime/runtime'
import type { Assistant } from '@shared/data/types/assistant'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { WebToolRoutes } from '@shared/utils/provider'

import type { KimiFormulaCredentials } from '../../../provider/custom/moonshotProvider'
import { getAiSdkProviderId } from '../../../provider/factory'
import type { AppProviderId } from '../../../types'
import type { AppWebSearchPluginConfig } from '../../../utils/websearch'

export interface ResolvedCapabilities {
  enableReasoning: boolean
  enableGenerateImage: boolean
  isSupportedToolUse: boolean
  streamOutput: boolean
  webSearchPluginConfig?: AppWebSearchPluginConfig
}

export interface ResolveCapabilitiesOptions {
  webToolRoutes?: WebToolRoutes
  serving?: KimiFormulaCredentials
  runtimeProviderId?: AppProviderId
}

export function resolveCapabilities(
  model: Model,
  provider: Provider,
  assistant: Assistant,
  options: ResolveCapabilitiesOptions = {}
): ResolvedCapabilities {
  return resolvePortableCapabilities({
    model,
    provider,
    streamOutput: assistant.settings?.streamOutput !== false,
    webToolRoutes: options.webToolRoutes,
    serving: options.serving,
    aiSdkProviderId: options.runtimeProviderId ?? getAiSdkProviderId(provider, model),
    hasExtension: (id) => extensionRegistry.has(id),
    getWebSearchConfig: () => {
      const preferenceService = application.get('PreferenceService')
      return {
        maxResults: preferenceService.get('chat.web_search.max_results'),
        excludeDomains: preferenceService.get('chat.web_search.exclude_domains')
      }
    }
  }) as ResolvedCapabilities
}

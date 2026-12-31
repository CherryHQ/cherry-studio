import { CHERRYAI_PROVIDER_ID, isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import type { Provider } from '@shared/data/types/provider'

import { getProviderHostTopology } from './providerTopology'

export {
  canManageProvider,
  DASHSCOPE_HOSTED_WEB_SEARCH_MODELS,
  finalizeWebToolRoutes,
  getClaudeSupportedProviders,
  isAgentOnlyProvider,
  isAIGatewayProvider,
  isAnthropicProvider,
  isAwsBedrockProvider,
  isAzureOpenAIProvider,
  isBuiltinWebFetchAvailable,
  isBuiltinWebSearchAvailable,
  isExternalCliProvider,
  isGeminiProvider,
  isGeminiWebSearchProvider,
  isLoginBasedProvider,
  isNewApiProvider,
  isOllamaProvider,
  isOpenAIChatProvider,
  isOpenAICompatibleProvider,
  isOpenAIProvider,
  isOpenAIResponsesProvider,
  isPerplexityProvider,
  isServerToolModelEligible,
  isSupportAnthropicPromptCacheProvider,
  isSupportedOpenRouterChatModel,
  isSupportEnableThinkingProvider,
  isSupportFastMode,
  isSystemProvider,
  isVertexProvider,
  matchesPreset,
  OLLAMA_PLACEHOLDER_AUTH_TOKEN,
  resolveEndpointDialect,
  resolveWebToolRoutes,
  sanitizeProviderName,
  type WebToolRoute,
  type WebToolRoutes,
  type WebToolUnavailableReason
} from '@cherrystudio/model-runtime/types'

export function isCherryAIProvider(provider: Provider): boolean {
  return isManagedCherryProviderId(provider.id) || provider.presetProviderId === CHERRYAI_PROVIDER_ID
}

export const API_KEY_OAUTH_PROVIDER_IDS = ['302ai', 'aihubmix', 'ppio', 'aionly', 'tokendance'] as const

export function isProviderSupportAuth(provider: Pick<Provider, 'id'>): boolean {
  return (API_KEY_OAUTH_PROVIDER_IDS as readonly string[]).includes(provider.id)
}

export function isAnthropicSupportedProvider(provider: Provider): boolean {
  return getProviderHostTopology(provider).hasAnthropicEndpoint
}

export function hasApiKeys(provider: Provider): boolean {
  return provider.apiKeys.length > 0 && provider.apiKeys.some((k) => k.isEnabled)
}

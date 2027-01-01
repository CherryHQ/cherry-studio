import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import {
  isAIGatewayProvider,
  isAnthropicSupportedProvider,
  isAzureOpenAIProvider,
  isOpenAICompatibleProvider,
  isSystemProvider
} from '@shared/utils/provider'

function isOpenAIOptionsProvider(provider: Provider): boolean {
  return isOpenAICompatibleProvider(provider) || isAzureOpenAIProvider(provider)
}

function hasOpenAIResponsesEndpoint(provider: Provider): boolean {
  return (
    provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES ||
    provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_RESPONSES] !== undefined
  )
}

export function getProviderApiOptionsVisibility(provider: Provider) {
  const showDialectSettings = !isSystemProvider(provider)
  // The Vercel AI Gateway caches through its own request option, not an Anthropic endpoint.
  const isSupportAnthropicPromptCache = isAnthropicSupportedProvider(provider) || isAIGatewayProvider(provider)
  const isOpenAIProvider = isOpenAIOptionsProvider(provider)
  const showReasoningSummaryOption = showDialectSettings && hasOpenAIResponsesEndpoint(provider)

  return {
    isOpenAIProvider,
    isSupportAnthropicPromptCache,
    showDialectSettings,
    showReasoningSummaryOption,
    hasVisibleApiOptions: showDialectSettings || isSupportAnthropicPromptCache
  }
}

export function hasVisibleProviderApiOptions(provider: Provider): boolean {
  return getProviderApiOptionsVisibility(provider).hasVisibleApiOptions
}

import type { KimiFormulaCredentials } from '../providers/moonshotProvider'
import { mapRegexToPatterns } from '../types/blacklistMatchPattern'
import { ENDPOINT_TYPE, type RuntimeModel } from '../types/model'
import {
  getRawModelId,
  isOpenAIDeepResearchModel,
  isOpenAIWebSearchChatCompletionOnlyModel
} from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'
import {
  DASHSCOPE_HOSTED_WEB_SEARCH_MODELS,
  isBuiltinWebFetchAvailable,
  isBuiltinWebSearchAvailable,
  matchesPreset
} from '../types/providerPredicates'

export interface PortableWebSearchToolConfigMap {
  openai?: {
    searchContextSize?: 'low' | 'medium' | 'high'
    [key: string]: unknown
  }
  'openai-chat'?: {
    searchContextSize?: 'low' | 'medium' | 'high'
    [key: string]: unknown
  }
  anthropic?: {
    maxUses?: number
    blockedDomains?: string[]
    [key: string]: unknown
  }
  'xai-responses'?: {
    webSearch?: {
      enableImageUnderstanding?: boolean
      excludedDomains?: string[]
      [key: string]: unknown
    }
    xSearch?: {
      enableImageUnderstanding?: boolean
      [key: string]: unknown
    }
    [key: string]: unknown
  }
  openrouter?: {
    maxResults?: number
    excludedDomains?: string[]
    [key: string]: unknown
  }
  [providerId: string]: unknown
}

export type AppWebSearchPluginConfig = PortableWebSearchToolConfigMap & { moonshot?: KimiFormulaCredentials }

export interface CherryWebSearchConfig {
  maxResults: number
  excludeDomains: string[]
}

type WebSearchModel = Pick<
  RuntimeModel,
  | 'id'
  | 'apiModelId'
  | 'providerId'
  | 'capabilities'
  | 'inputModalities'
  | 'outputModalities'
  | 'endpointTypes'
  | 'supportsChat'
>
type WebSearchProvider = Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>

export function getWebSearchParams(
  model: WebSearchModel,
  provider: WebSearchProvider | undefined
): Record<string, any> {
  if (provider && matchesPreset(provider, 'zai')) {
    return { web_search: { enable: true, search_engine: 'search_pro_jina', search_result: true } }
  }

  if (provider && matchesPreset(provider, 'zhipu')) {
    return { web_search: { enable: true, search_engine: 'search_pro', search_result: true } }
  }

  if (provider && matchesPreset(provider, 'dashscope')) {
    const apiModelId = getRawModelId(model)
    const searchStrategy = isBuiltinWebFetchAvailable(model, provider)
      ? 'agent_max'
      : /qwen3-max|omni|qwen3-vl/.test(apiModelId)
        ? 'agent'
        : undefined
    return {
      enable_search: true,
      search_options: {
        forced_search: true,
        ...(searchStrategy ? { search_strategy: searchStrategy } : {})
      }
    }
  }

  if (provider && matchesPreset(provider, 'qwencloud')) {
    const apiModelId = getRawModelId(model)
    if (!isBuiltinWebSearchAvailable(model, provider, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)) {
      return {}
    }
    const searchStrategy =
      /qwen3[.-]8-omni-flash|qwen3[.-]7-(?:max|plus|flash)|qwen3[.-]6-(?:plus|flash)|qwen3[.-]5-(?:plus|flash)|qwen3-max/.test(
        apiModelId
      )
        ? 'agent'
        : undefined
    return {
      enable_search: true,
      search_options: {
        forced_search: true,
        ...(searchStrategy ? { search_strategy: searchStrategy } : {})
      }
    }
  }

  if (provider && matchesPreset(provider, 'perplexity')) {
    return { tools: [{ type: 'web_search' }] }
  }

  if (provider && matchesPreset(provider, 'poe')) {
    return {
      extra_body: {
        web_search: true
      }
    }
  }

  if (isOpenAIWebSearchChatCompletionOnlyModel(model)) {
    return {
      web_search_options: {}
    }
  }
  return {}
}

function servesResponsesWebSearch(model: Pick<RuntimeModel, 'id' | 'apiModelId'>): boolean {
  const rawId = getRawModelId(model)
  return (
    /^qwen3[.-]/.test(rawId) ||
    DASHSCOPE_HOSTED_WEB_SEARCH_MODELS.some((row) => row.wireIds.some((wireId) => wireId === rawId))
  )
}

function mapMaxResultToOpenAIContextSize(
  maxResults: number
): NonNullable<PortableWebSearchToolConfigMap['openai']>['searchContextSize'] {
  if (maxResults <= 33) return 'low'
  if (maxResults <= 66) return 'medium'
  return 'high'
}

export function buildProviderBuiltinWebSearchConfig(
  providerId: string,
  webSearchConfig: CherryWebSearchConfig,
  model?: WebSearchModel,
  provider?: WebSearchProvider,
  serving?: KimiFormulaCredentials
): AppWebSearchPluginConfig | undefined {
  switch (providerId) {
    case 'moonshot':
      return { moonshot: serving ?? {} }
    case 'azure-responses':
    case 'open-responses':
    case 'openai': {
      if (provider && matchesPreset(provider, 'doubao')) {
        return { openai: {} }
      }
      if (provider && matchesPreset(provider, 'deepseek')) {
        return { openai: {} }
      }
      if (model && provider && matchesPreset(provider, 'dashscope')) {
        return servesResponsesWebSearch(model) ? { openai: {} } : undefined
      }
      if (model && provider && matchesPreset(provider, 'qwencloud')) {
        return isBuiltinWebSearchAvailable(model, provider, ENDPOINT_TYPE.OPENAI_RESPONSES) ? { openai: {} } : undefined
      }
      const searchContextSize =
        model && isOpenAIDeepResearchModel(model)
          ? 'medium'
          : mapMaxResultToOpenAIContextSize(webSearchConfig.maxResults)
      return {
        openai: {
          searchContextSize
        }
      }
    }
    case 'openai-chat': {
      const searchContextSize =
        model && isOpenAIDeepResearchModel(model)
          ? 'medium'
          : mapMaxResultToOpenAIContextSize(webSearchConfig.maxResults)
      return {
        'openai-chat': {
          searchContextSize
        }
      }
    }
    case 'anthropic': {
      const blockedDomains = mapRegexToPatterns(webSearchConfig.excludeDomains)
      const anthropicSearchOptions: NonNullable<PortableWebSearchToolConfigMap['anthropic']> = {
        maxUses: webSearchConfig.maxResults,
        blockedDomains: blockedDomains.length > 0 ? blockedDomains : undefined
      }
      return {
        anthropic: anthropicSearchOptions
      }
    }
    case 'xai':
    case 'xai-responses': {
      const excludeDomains = mapRegexToPatterns(webSearchConfig.excludeDomains)
      const xaiWebConfig: NonNullable<NonNullable<PortableWebSearchToolConfigMap['xai-responses']>['webSearch']> = {
        enableImageUnderstanding: true
      }
      if (excludeDomains.length > 0) {
        xaiWebConfig.excludedDomains = excludeDomains.slice(0, 5)
      }
      return {
        'xai-responses': {
          webSearch: xaiWebConfig,
          xSearch: { enableImageUnderstanding: true }
        }
      }
    }
    case 'openrouter': {
      const excludedDomains = mapRegexToPatterns(webSearchConfig.excludeDomains)
      const openrouterWebConfig: NonNullable<PortableWebSearchToolConfigMap['openrouter']> = {
        maxResults: webSearchConfig.maxResults
      }
      if (excludedDomains.length > 0) {
        openrouterWebConfig.excludedDomains = excludedDomains
      }
      return { openrouter: openrouterWebConfig }
    }
    case 'cherryin': {
      const endpoint = model?.endpointTypes?.[0]
      const proxied: string | undefined =
        endpoint === ENDPOINT_TYPE.OPENAI_RESPONSES
          ? 'openai'
          : endpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
            ? 'openai-chat'
            : endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
              ? 'anthropic'
              : endpoint
      return proxied ? buildProviderBuiltinWebSearchConfig(proxied, webSearchConfig, model, provider, serving) : {}
    }
    default: {
      return {}
    }
  }
}

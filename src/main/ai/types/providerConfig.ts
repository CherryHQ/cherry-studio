import type { StringKeys } from '@cherrystudio/ai-core/provider'

import type { AppProviderSettingsMap, AppRuntimeConfig } from './merged'

/**
 * Provider 配置
 * 基于 RuntimeConfig，用于构建 provider 实例的基础配置
 */
export type ProviderConfig<T extends StringKeys<AppProviderSettingsMap> = StringKeys<AppProviderSettingsMap>> = Omit<
  AppRuntimeConfig<T>,
  'plugins' | 'provider'
> & {
  /**
   * API endpoint path extracted from baseURL
   * Used for identifying image generation endpoints and other special cases
   * @example 'chat/completions', 'images/generations', 'predict'
   */
  endpoint?: string
  /**
   * Header this provider keys on the conversation (OpenCode's `x-opencode-session`).
   * A builder declares it; the chat pipeline fills it from `request.conversation.id`.
   */
  conversationHeader?: string
  /**
   * Serving request URLs for routed (full-URL) image operations, keyed by
   * operation. `AiService` uses the selected operation's URL as the trusted
   * origin for authenticated result downloads when the fetch wrapper routes
   * an operation to a different host than the entry `baseURL`.
   */
  imageOperationBaseURLs?: { generation?: string; edit?: string }
}

/**
 * Model capability flags computed from model properties and assistant settings.
 * Used by provider-specific option builders to decide which parameters to include.
 */
export interface ProviderCapabilities {
  /** Whether reasoning/thinking parameters should be sent to the provider. */
  enableReasoning: boolean
  /** Whether provider-native web search should be enabled. */
  enableWebSearch: boolean
  /** Whether the model should generate images inline. */
  enableGenerateImage: boolean
}

/**
 * Result of completions operation
 */
export type CompletionsResult = {
  getText: () => string
  usage?: any
}

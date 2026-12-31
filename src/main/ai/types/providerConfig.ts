import type { StringKeys } from '@cherrystudio/model-runtime/runtime'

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
}

/** Model capability flags computed from model properties and assistant settings. */
export type { ProviderCapabilities } from '@cherrystudio/model-runtime/types'

/**
 * Result of completions operation
 */
export type CompletionsResult = {
  getText: () => string
  usage?: any
}

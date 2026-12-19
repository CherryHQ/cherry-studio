import type { EndpointType, Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { formatApiHost, withoutTrailingApiVersion, withoutTrailingSlash } from '@shared/utils/api'
import { resolveGeminiBaseUrl } from '@shared/utils/gemini'

import {
  CODEX_CHAT_ENDPOINT,
  CODEX_RESPONSES_ENDPOINT,
  HERMES_ENDPOINTS,
  MINIMAX_ENDPOINTS,
  OPEN_CODE_ENDPOINTS,
  PI_ENDPOINTS
} from './constants'

export interface OpenCodeNpmInfo {
  package: string
  providerType: 'anthropic' | 'google' | 'openai' | 'openai-compatible'
  endpointType: EndpointType
}

export type PiApi = 'anthropic-messages' | 'google-generative-ai' | 'openai-completions' | 'openai-responses'

export interface PiProviderInfo {
  api: PiApi
  baseUrl: string
  endpointType: EndpointType
}

export type OmpApi = PiApi

export interface OmpProviderInfo {
  api: OmpApi
  baseUrl: string
  endpointType: EndpointType
}

export const HERMES_API_MODES = ['anthropic_messages', 'chat_completions', 'codex_responses'] as const
export type HermesApiMode = (typeof HERMES_API_MODES)[number]

export interface HermesProviderInfo {
  apiMode: HermesApiMode
  baseUrl: string
  endpointType: EndpointType
}

export { resolveGeminiBaseUrl }

export function resolveClaudeBaseUrl(provider: Provider): string {
  const baseUrl = provider.endpointConfigs?.['anthropic-messages']?.baseUrl
  return baseUrl ? withoutTrailingApiVersion(formatApiHost(baseUrl, false)) : ''
}

export function resolveCodexBaseUrl(provider: Provider): string {
  return formatApiHost(provider.endpointConfigs?.[CODEX_RESPONSES_ENDPOINT]?.baseUrl)
}

export function resolveOpenAIBaseUrl(provider: Provider): string {
  const responses = provider.endpointConfigs?.[CODEX_RESPONSES_ENDPOINT]?.baseUrl
  const chat = provider.endpointConfigs?.[CODEX_CHAT_ENDPOINT]?.baseUrl
  return formatApiHost(responses ?? chat)
}

/** Single source of truth for the OpenCode endpointType <-> OpenCode provider package mapping (both directions derive from it). */
const OPEN_CODE_NPM_ENTRIES: Array<Pick<OpenCodeNpmInfo, 'endpointType' | 'package' | 'providerType'>> = [
  { endpointType: 'google-generate-content', package: '@opencode/ai/providers/google', providerType: 'google' },
  { endpointType: 'anthropic-messages', package: '@opencode/ai/providers/anthropic', providerType: 'anthropic' },
  { endpointType: 'openai-responses', package: '@opencode/ai/providers/openai', providerType: 'openai' }
]
const OPEN_CODE_DEFAULT_NPM_INFO: Pick<OpenCodeNpmInfo, 'package' | 'providerType'> = {
  package: '@opencode/ai/providers/openai-compatible',
  providerType: 'openai-compatible'
}

function toOpenCodeNpmInfo(endpointType: EndpointType): OpenCodeNpmInfo {
  const entry = OPEN_CODE_NPM_ENTRIES.find((e) => e.endpointType === endpointType)
  return {
    package: entry?.package ?? OPEN_CODE_DEFAULT_NPM_INFO.package,
    providerType: entry?.providerType ?? OPEN_CODE_DEFAULT_NPM_INFO.providerType,
    endpointType
  }
}

export function resolveSupportedEndpointType(
  provider: Provider,
  modelEndpointTypes: EndpointType[] | undefined,
  supportedEndpoints: readonly EndpointType[],
  fallbackEndpoint: EndpointType
): EndpointType {
  const hasEndpoint = (type: EndpointType) => Boolean(provider.endpointConfigs?.[type]?.baseUrl)
  const isSupported = (type: EndpointType | undefined): type is EndpointType =>
    Boolean(type && supportedEndpoints.includes(type))

  return (
    modelEndpointTypes?.find((type) => isSupported(type) && hasEndpoint(type)) ??
    (isSupported(provider.defaultChatEndpoint) && hasEndpoint(provider.defaultChatEndpoint)
      ? provider.defaultChatEndpoint
      : undefined) ??
    supportedEndpoints.find(hasEndpoint) ??
    fallbackEndpoint
  )
}

/** V1 configs stored the bare AI SDK package under `npm` (no `aisdk:` prefix). Accepted on read so a
 * config-only edit against a V1-written file re-derives the right providerType and re-renders the
 * normalized V2 package value. */
const OPEN_CODE_V1_NPM_ENTRIES: Array<Pick<OpenCodeNpmInfo, 'package' | 'providerType'>> = [
  { package: '@ai-sdk/google', providerType: 'google' },
  { package: '@ai-sdk/anthropic', providerType: 'anthropic' },
  { package: '@ai-sdk/openai', providerType: 'openai' }
]

/** Reverse lookup of `toOpenCodeNpmInfo`, used when re-deriving info from an already-written opencode.json draft. */
export function openCodeNpmInfoFromPackage(pkg: string): OpenCodeNpmInfo {
  const entry = OPEN_CODE_NPM_ENTRIES.find((e) => e.package === pkg)
  if (entry) {
    return { package: pkg, providerType: entry.providerType, endpointType: entry.endpointType }
  }
  // A prior config-only edit already normalized a legacy bare package to its `aisdk:` form;
  // strip the prefix so a second edit recognizes the same alias instead of defaulting to
  // openai-compatible (which would replace `settings.thinking` with `reasoningEffort`).
  const bare = pkg.startsWith('aisdk:') ? pkg.slice('aisdk:'.length) : pkg
  const v1Entry = OPEN_CODE_V1_NPM_ENTRIES.find((e) => e.package === bare)
  if (v1Entry || bare.startsWith('@ai-sdk/')) {
    const providerType = v1Entry?.providerType ?? OPEN_CODE_DEFAULT_NPM_INFO.providerType
    const v2Entry = OPEN_CODE_NPM_ENTRIES.find((e) => e.providerType === providerType)
    return {
      package: `aisdk:${bare}`,
      providerType,
      endpointType: v2Entry?.endpointType ?? 'openai-chat-completions'
    }
  }
  return {
    package: pkg,
    providerType: OPEN_CODE_DEFAULT_NPM_INFO.providerType,
    endpointType: 'openai-chat-completions'
  }
}

export function resolveOpenCodeNpmInfo(provider: Provider, modelEndpointTypes?: EndpointType[]): OpenCodeNpmInfo {
  return toOpenCodeNpmInfo(
    resolveSupportedEndpointType(provider, modelEndpointTypes, OPEN_CODE_ENDPOINTS, 'openai-chat-completions')
  )
}

export function resolvePiProviderInfo(provider: Provider, modelEndpointTypes?: EndpointType[]): PiProviderInfo {
  const endpointType = resolveSupportedEndpointType(
    provider,
    modelEndpointTypes,
    PI_ENDPOINTS,
    'openai-chat-completions'
  )
  const rawBaseUrl = provider.endpointConfigs?.[endpointType]?.baseUrl
  const apiByEndpoint: Partial<Record<EndpointType, PiApi>> = {
    'anthropic-messages': 'anthropic-messages',
    'google-generate-content': 'google-generative-ai',
    'openai-chat-completions': 'openai-completions',
    'openai-responses': 'openai-responses'
  }
  const baseUrl =
    endpointType === 'google-generate-content'
      ? formatApiHost(rawBaseUrl, true, 'v1beta')
      : endpointType === 'openai-chat-completions' || endpointType === 'openai-responses'
        ? formatApiHost(rawBaseUrl)
        : withoutTrailingSlash(rawBaseUrl ?? '')

  return { api: apiByEndpoint[endpointType]!, baseUrl, endpointType }
}

export function resolveOmpProviderInfo(provider: Provider, modelEndpointTypes?: EndpointType[]): OmpProviderInfo {
  // OMP inherits Pi's provider schema; delegate so endpoint mapping stays in sync.
  // OmpApi is an alias of PiApi and OmpProviderInfo is structurally identical to PiProviderInfo.
  return resolvePiProviderInfo(provider, modelEndpointTypes)
}

export function resolveHermesProviderInfo(provider: Provider, modelEndpointTypes?: EndpointType[]): HermesProviderInfo {
  const endpointType = resolveSupportedEndpointType(
    provider,
    modelEndpointTypes,
    HERMES_ENDPOINTS,
    'openai-chat-completions'
  )
  const rawBaseUrl = provider.endpointConfigs?.[endpointType]?.baseUrl
  const apiMode: HermesApiMode =
    endpointType === 'anthropic-messages'
      ? 'anthropic_messages'
      : endpointType === 'openai-responses'
        ? 'codex_responses'
        : 'chat_completions'
  const baseUrl =
    endpointType === 'anthropic-messages'
      ? withoutTrailingApiVersion(formatApiHost(rawBaseUrl, false))
      : formatApiHost(rawBaseUrl)

  return { apiMode, baseUrl, endpointType }
}

/** MiniMax Code `api` values (`custom_provider.<key>.api`); the default is `anthropic-messages`. */
export type MinimaxApi = 'anthropic-messages' | 'openai-completions' | 'openai-responses'

export interface MinimaxProviderInfo {
  api: MinimaxApi
  baseUrl: string
  endpointType: EndpointType
}

export function resolveMinimaxProviderInfo(
  provider: Provider,
  modelEndpointTypes?: EndpointType[]
): MinimaxProviderInfo {
  const endpointType = resolveSupportedEndpointType(
    provider,
    modelEndpointTypes,
    MINIMAX_ENDPOINTS,
    'openai-chat-completions'
  )
  const rawBaseUrl = provider.endpointConfigs?.[endpointType]?.baseUrl
  const api: MinimaxApi =
    endpointType === 'anthropic-messages'
      ? 'anthropic-messages'
      : endpointType === 'openai-responses'
        ? 'openai-responses'
        : 'openai-completions'
  const baseUrl =
    endpointType === 'anthropic-messages'
      ? withoutTrailingApiVersion(formatApiHost(rawBaseUrl, false))
      : formatApiHost(rawBaseUrl)

  return { api, baseUrl, endpointType }
}

export function modelSupportsReasoningEffort(modelRecord: Model | null): boolean {
  return !!modelRecord?.reasoning?.selectableEfforts?.length
}

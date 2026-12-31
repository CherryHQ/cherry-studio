import type { CherryInProviderSettings } from '../providers/cherryin/cherryinProvider'
import { ENDPOINT_TYPE, type EndpointType, type RuntimeModel } from '../types/model'
import { isGenerateImageModel } from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'
import {
  isGeminiProvider,
  isOllamaProvider,
  isVertexProvider,
  resolveEndpointDialect
} from '../types/providerPredicates'
import { SystemProviderIds } from '../types/systemProviderId'
import {
  formatApiHost,
  formatOllamaApiHost,
  isBareVertexApiHost,
  isWithTrailingSharp,
  withoutTrailingApiVersion,
  withoutTrailingSlash
} from '../wire/apiUrl'
import { getBaseUrl, getExtraHeaders, getProviderAppHeaders, routeToEndpoint } from './providerHeaders'

export const IMAGE_EXTENSION_PRESETS = [
  SystemProviderIds.modelscope,
  SystemProviderIds.ppio,
  SystemProviderIds.silicon,
  SystemProviderIds.doubao,
  SystemProviderIds.dmxapi,
  SystemProviderIds.tokenhub,
  SystemProviderIds.qwencloud
] as const

export interface PortableBaseConfig {
  baseURL: string
  apiKey: string
}

export interface PortableBuilderContext<TProviderId extends string = string> {
  actualProvider: RuntimeProvider
  model: RuntimeModel
  baseConfig: PortableBaseConfig
  resolvedBaseUrl: string
  endpointType?: EndpointType
  endpoint?: string
  aiSdkProviderId: TProviderId
}

export interface PortableProviderConfig<
  TProviderId extends string = string,
  TSettings extends Record<string, any> = Record<string, any>
> {
  providerId: TProviderId
  endpoint?: string
  providerSettings: TSettings
  conversationHeader?: string
}

export interface PortableProviderConfigOptions {
  isCanonicalProvider?: (id: string) => boolean
  appHeaders?: Record<string, string>
  resolveExtraHeaders?: (provider: RuntimeProvider) => Record<string, string>
}

const NO_VERSION_PROVIDERS = ['copilot', 'cherryai', 'perplexity', 'newapi', 'new-api', 'azure-openai']

export function formatBaseURL(
  baseURL: string,
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'authType'>,
  endpointType?: EndpointType
): string {
  if (!baseURL) return ''

  const appendApiVersion = !isWithTrailingSharp(baseURL)

  if (isVertexProvider(provider)) {
    return isBareVertexApiHost(baseURL) ? '' : formatApiHost(baseURL, appendApiVersion)
  }

  if (endpointType === ENDPOINT_TYPE.OLLAMA_CHAT || endpointType === ENDPOINT_TYPE.OLLAMA_GENERATE) {
    return formatOllamaApiHost(baseURL)
  }
  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    return formatApiHost(baseURL, appendApiVersion, 'v1beta')
  }

  if (
    endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    withoutTrailingSlash(baseURL.trim()) === 'https://generativelanguage.googleapis.com/v1beta'
  ) {
    return 'https://generativelanguage.googleapis.com/v1beta/openai'
  }

  if (isOllamaProvider(provider)) return formatOllamaApiHost(baseURL)
  if (isGeminiProvider(provider)) return formatApiHost(baseURL, appendApiVersion, 'v1beta')

  if (NO_VERSION_PROVIDERS.includes(provider.id) || NO_VERSION_PROVIDERS.includes(provider.presetProviderId ?? '')) {
    return formatApiHost(baseURL, false)
  }

  return formatApiHost(baseURL, appendApiVersion)
}

export function resolveRoutedBaseUrl(
  baseUrl: string,
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'authType'>,
  endpointType?: EndpointType
): { baseURL: string; endpoint: string } {
  const trimmedBaseUrl = (baseUrl || '').trim()
  const hasTrailingSharp = isWithTrailingSharp(trimmedBaseUrl)
  const formattedBaseUrl = formatBaseURL(trimmedBaseUrl, provider, endpointType)
  return routeToEndpoint(hasTrailingSharp && formattedBaseUrl ? `${formattedBaseUrl}#` : formattedBaseUrl, endpointType)
}

export function deriveImageBaseURL(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'authType' | 'endpointConfigs' | 'defaultChatEndpoint'>
): string {
  const baseURL = formatBaseURL(
    getBaseUrl(provider, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS),
    provider,
    ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  )
  const normalized = withoutTrailingSlash(baseURL)
  const compatSuffix = '/compatible-mode/v1'
  return normalized.endsWith(compatSuffix) ? normalized.slice(0, -compatSuffix.length) : normalized
}

export function buildEndpointBaseURLs(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'authType' | 'endpointConfigs'>
): Partial<Record<EndpointType, string>> {
  const entries = Object.entries(provider.endpointConfigs ?? {}).flatMap(([endpointType, config]) => {
    if (!config?.baseUrl) return []
    return [
      [endpointType, resolveRoutedBaseUrl(config.baseUrl, provider, endpointType as EndpointType).baseURL] as const
    ]
  })
  return Object.fromEntries(entries)
}

export function mapCherryinEndpointType(epType: string | undefined): CherryInProviderSettings['endpointType'] {
  if (!epType) return undefined

  switch (epType) {
    case ENDPOINT_TYPE.ANTHROPIC_MESSAGES:
      return 'anthropic'
    case ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT:
      return 'gemini'
    case ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS:
    case ENDPOINT_TYPE.OLLAMA_CHAT:
      return 'openai'
    case ENDPOINT_TYPE.OPENAI_RESPONSES:
      return 'openai-response'
    case ENDPOINT_TYPE.JINA_RERANK:
      return 'jina-rerank'
    case ENDPOINT_TYPE.OPENAI_EMBEDDINGS:
      return 'embedding'
    default:
      return 'openai'
  }
}

export function formatAzureBaseURL(baseURL: string, forAnthropic: boolean, includeApiVersion = false): string {
  const normalized = baseURL.replace(/\/v1$/, '').replace(/\/openai$/, '')
  return forAnthropic ? normalized : `${normalized}/openai${includeApiVersion ? '/v1' : ''}`
}

export function isOfficialAzureOpenAIBaseURL(baseURL: string): boolean {
  const hostname = new URL(baseURL).hostname
  return (
    hostname.endsWith('.openai.azure.com') ||
    hostname.endsWith('.services.ai.azure.com') ||
    hostname.endsWith('.cognitiveservices.azure.com')
  )
}

export function formatNewApiBaseURL(baseURL: string, endpointType: EndpointType | undefined): string {
  const host = withoutTrailingApiVersion(baseURL)
  return endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    ? formatApiHost(host, true, 'v1beta')
    : formatApiHost(host, true)
}

function buildHeaders(provider: RuntimeProvider, options?: PortableProviderConfigOptions): Record<string, string> {
  return {
    ...getProviderAppHeaders(provider, options?.isCanonicalProvider, options?.appHeaders),
    ...(options?.resolveExtraHeaders ? options.resolveExtraHeaders(provider) : getExtraHeaders(provider))
  }
}

export function buildPortableCommonOptions(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): { headers: Record<string, string> } {
  const headers = buildHeaders(ctx.actualProvider, options)
  if (ctx.aiSdkProviderId === 'openai') {
    headers['X-Api-Key'] = ctx.baseConfig.apiKey
  }
  return { headers }
}

export function buildPortableOllamaConfig(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<'ollama'> {
  const headers = buildHeaders(ctx.actualProvider, options)
  if (ctx.baseConfig.apiKey.trim().length > 0) {
    headers.Authorization = `Bearer ${ctx.baseConfig.apiKey}`
  }

  return {
    providerId: 'ollama',
    endpoint: ctx.endpoint,
    providerSettings: { ...ctx.baseConfig, headers }
  }
}

export function buildPortableCherryinConfig<TProviderId extends string = string>(
  ctx: PortableBuilderContext<TProviderId>,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<TProviderId> {
  const provider = ctx.actualProvider
  const rawAnthropicBaseUrl = provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl
  const anthropicBaseURL = rawAnthropicBaseUrl
    ? resolveRoutedBaseUrl(rawAnthropicBaseUrl, provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES).baseURL
    : formatApiHost(rawAnthropicBaseUrl)
  const rawGeminiBaseUrl = getBaseUrl(provider, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
  const geminiBaseURL = rawGeminiBaseUrl
    ? resolveRoutedBaseUrl(rawGeminiBaseUrl, provider, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT).baseURL
    : formatApiHost(rawGeminiBaseUrl, true, 'v1beta')

  return {
    providerId: ctx.aiSdkProviderId,
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      endpointType: mapCherryinEndpointType(ctx.endpointType),
      anthropicBaseURL,
      geminiBaseURL,
      headers: buildHeaders(provider, options)
    }
  }
}

function stripGroqReasoningHistory(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.messages)) return body

  const messages = body.messages.map((message: unknown) => {
    if (
      !message ||
      typeof message !== 'object' ||
      !('role' in message) ||
      message.role !== 'assistant' ||
      !('reasoning_content' in message)
    ) {
      return message
    }
    const stripped: Record<string, unknown> = { ...message }
    delete stripped.reasoning_content
    return stripped
  })
  return { ...body, messages }
}

export function buildPortableOpenAICompatibleConfig(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<'openai-compatible'> {
  const isDirectGroqChat =
    (ctx.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS ||
      (ctx.endpointType === undefined && ctx.aiSdkProviderId === 'openai-compatible')) &&
    URL.parse(ctx.baseConfig.baseURL)?.origin === 'https://api.groq.com'

  return {
    providerId: 'openai-compatible',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      ...buildPortableCommonOptions(ctx, options),
      name: ctx.actualProvider.id,
      includeUsage: resolveEndpointDialect(ctx.actualProvider, ctx.endpointType).streamOptions,
      ...(isDirectGroqChat && { transformRequestBody: stripGroqReasoningHistory })
    }
  }
}

export function buildPortableGenericProviderConfig<TProviderId extends string = string>(
  ctx: PortableBuilderContext<TProviderId>,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<TProviderId> {
  return {
    providerId: ctx.aiSdkProviderId,
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      ...buildPortableCommonOptions(ctx, options)
    }
  }
}

export function buildPortableOpenCodeGoConfig<TProviderId extends string = string>(
  ctx: PortableBuilderContext<TProviderId>,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<TProviderId | 'openai-compatible'> {
  const config: PortableProviderConfig<TProviderId | 'openai-compatible'> =
    ctx.aiSdkProviderId === 'openai-compatible'
      ? buildPortableOpenAICompatibleConfig(ctx, options)
      : buildPortableGenericProviderConfig(ctx, options)
  const headers = (config.providerSettings as { headers?: Record<string, string | undefined> }).headers
  const hasExplicitSession = Object.keys(headers ?? {}).some((name) => name.toLowerCase() === 'x-opencode-session')
  return hasExplicitSession ? config : { ...config, conversationHeader: 'x-opencode-session' }
}

export function buildPortableOpenResponsesConfig(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<'open-responses'> {
  return {
    providerId: 'open-responses',
    endpoint: ctx.endpoint,
    providerSettings: {
      url: `${ctx.baseConfig.baseURL.replace(/\/+$/, '')}/responses`,
      name: 'openai',
      apiKey: ctx.baseConfig.apiKey,
      headers: {
        ...buildHeaders(ctx.actualProvider, options),
        'X-Api-Key': ctx.baseConfig.apiKey
      }
    }
  }
}

export function buildPortableAiHubMixConfig(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<'aihubmix'> {
  return {
    providerId: 'aihubmix',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      endpointBaseURLs: buildEndpointBaseURLs(ctx.actualProvider),
      headers: buildHeaders(ctx.actualProvider, options)
    }
  }
}

export function buildPortableDmxapiConfig(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<'dmxapi'> {
  return {
    providerId: 'dmxapi',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      endpointBaseURLs: buildEndpointBaseURLs(ctx.actualProvider),
      headers: buildHeaders(ctx.actualProvider, options)
    }
  }
}

export function buildPortableDashScopeConfig(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<'dashscope'> {
  return {
    providerId: 'dashscope',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      ...(isGenerateImageModel(ctx.model) && {
        imageBaseURL: deriveImageBaseURL(ctx.actualProvider)
      }),
      headers: buildHeaders(ctx.actualProvider, options),
      includeUsage: resolveEndpointDialect(ctx.actualProvider, ctx.endpointType).streamOptions
    }
  }
}

export function buildPortableNewApiConfig(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<'newapi'> {
  const endpointType = ctx.endpointType
  let rawBaseURL: string

  if (endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    const anthropicBaseURL = getBaseUrl(ctx.actualProvider, endpointType)
    rawBaseURL = anthropicBaseURL || ctx.baseConfig.baseURL
  } else {
    rawBaseURL = ctx.baseConfig.baseURL
  }

  const baseURL = isWithTrailingSharp(ctx.resolvedBaseUrl.trim())
    ? ctx.baseConfig.baseURL
    : formatNewApiBaseURL(rawBaseURL, endpointType)

  return {
    providerId: 'newapi',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      baseURL,
      endpointType: mapCherryinEndpointType(endpointType),
      headers: buildHeaders(ctx.actualProvider, options)
    }
  }
}

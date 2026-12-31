import type { FetchFunction } from '@ai-sdk/provider-utils'

import type { CherryInProviderSettings } from '../providers/cherryin/cherryinProvider'
import { dmxapiUsesCustomTransport } from '../providers/dmxapi/dmxapiImageRouting'
import { ENDPOINT_TYPE, type EndpointType, type RuntimeModel } from '../types/model'
import { isGenerateImageModel } from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'
import {
  isAzureOpenAIProvider,
  isGeminiProvider,
  isOllamaProvider,
  isVertexProvider,
  matchesPreset,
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
import { normalizeArkResponsesResponse, stripArkUnsupportedIncludes } from '../wire/ark'
import { COMMAND_CODE_SESSION_HEADER } from '../wire/conversationHeader'
import { normalizeDashScopeResponsesCallIds } from '../wire/dashscopeResponsesCallIds'
import { appendDashScopeWebExtractor } from '../wire/dashscopeWebExtractor'
import { transformLmStudioRequestBody } from '../wire/lmstudio'
import { transformZhipuRequestBody } from '../wire/zhipuWebSearch'
import { hasProviderConfig } from './extensions'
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
  baseFetch?: FetchFunction
  enableDoubaoTrace?: boolean
  wrapCherryinFetch?: (baseFetch: FetchFunction) => FetchFunction
  hasRegisteredProvider?: (id: string) => boolean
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

const COMMAND_CODE_PROVIDER_ORIGIN = 'https://api.commandcode.ai'
const COMMAND_CODE_PROVIDER_PATH_RE = /^\/provider(?:\/|$)/

export function targetsCommandCodeProviderApi(baseURL: string): boolean {
  const parsed = URL.parse(baseURL)
  return (
    parsed !== null &&
    parsed.origin === COMMAND_CODE_PROVIDER_ORIGIN &&
    COMMAND_CODE_PROVIDER_PATH_RE.test(parsed.pathname)
  )
}

export function withCommandCodeSessionHeader<TConfig extends PortableProviderConfig>(config: TConfig): TConfig {
  const headers = (config.providerSettings as { headers?: Record<string, string | undefined> }).headers
  const hasExplicitSession = Object.entries(headers ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === COMMAND_CODE_SESSION_HEADER.toLowerCase() &&
      typeof value === 'string' &&
      value.trim().length > 0
  )
  return hasExplicitSession ? config : { ...config, conversationHeader: COMMAND_CODE_SESSION_HEADER }
}

export function buildPortableCommandCodeConfig<TProviderId extends string = string>(
  ctx: PortableBuilderContext<TProviderId>,
  options?: PortableProviderConfigOptions
): PortableProviderConfig {
  const config: PortableProviderConfig =
    ctx.aiSdkProviderId === 'open-responses'
      ? buildPortableOpenResponsesConfig(ctx, options)
      : ctx.aiSdkProviderId === 'openai-compatible'
        ? buildPortableOpenAICompatibleConfig(ctx, options)
        : buildPortableGenericProviderConfig(ctx, options)
  return withCommandCodeSessionHeader(config)
}

export function buildPortableAzureConfig(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): PortableProviderConfig<'azure' | 'azure-anthropic' | 'azure-responses'> {
  const modelId = ctx.model.apiModelId ?? ctx.model.id
  const endpointType = ctx.endpointType
  const headers = buildHeaders(ctx.actualProvider, options)

  if (modelId.startsWith('claude') || endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    return {
      providerId: 'azure-anthropic',
      endpoint: ctx.endpoint,
      providerSettings: {
        ...ctx.baseConfig,
        baseURL: formatAzureBaseURL(ctx.baseConfig.baseURL, true),
        headers
      }
    }
  }

  const apiVersion = ctx.actualProvider.settings?.apiVersion?.trim()
  const isResponsesVariant = ctx.aiSdkProviderId === 'azure-responses'
  const useDeploymentBasedUrls = Boolean(apiVersion && !isResponsesVariant)
  const useCustomGatewayV1 = !isOfficialAzureOpenAIBaseURL(ctx.baseConfig.baseURL) && !useDeploymentBasedUrls

  const providerSettings: Record<string, any> = {
    ...ctx.baseConfig,
    baseURL: formatAzureBaseURL(ctx.baseConfig.baseURL, false, useCustomGatewayV1),
    headers
  }

  if (apiVersion) {
    providerSettings.apiVersion = apiVersion
    if (useDeploymentBasedUrls) {
      providerSettings.useDeploymentBasedUrls = true
    }
  }

  if (useCustomGatewayV1) {
    const baseFetch = options?.baseFetch ?? globalThis.fetch
    providerSettings.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      url.searchParams.set('api-version', apiVersion || 'v1')
      return baseFetch(url, init)
    }
  }

  return {
    providerId: isResponsesVariant ? 'azure-responses' : 'azure',
    endpoint: ctx.endpoint,
    providerSettings
  }
}

/**
 * Resolves provider SDK configuration for all portable (non-host-bespoke) providers.
 * Hosts handle platform-specific providers (OAuth/IAM/local binaries) first and delegate
 * the full portable catalog here.
 */
export function resolvePortableProviderConfig(
  ctx: PortableBuilderContext,
  options?: PortableProviderConfigOptions
): PortableProviderConfig {
  const provider = ctx.actualProvider
  const model = ctx.model
  const id = ctx.aiSdkProviderId
  const baseFetch = options?.baseFetch ?? globalThis.fetch
  const imageExtensionPreset = IMAGE_EXTENSION_PRESETS.find((preset) => matchesPreset(provider, preset))

  if (matchesPreset(provider, SystemProviderIds.opencode)) {
    return buildPortableOpenCodeGoConfig(ctx, options)
  }
  if (matchesPreset(provider, SystemProviderIds.commandcode)) {
    return buildPortableCommandCodeConfig(ctx, options)
  }
  if (isOllamaProvider(provider)) {
    return buildPortableOllamaConfig(ctx, options)
  }
  if (isAzureOpenAIProvider(provider)) {
    return buildPortableAzureConfig(ctx, options)
  }
  if (matchesPreset(provider, SystemProviderIds.dashscope) && id === 'openai-compatible') {
    return buildPortableDashScopeConfig(ctx, options)
  }
  if (id === 'openai-compatible' && (matchesPreset(provider, 'zhipu') || matchesPreset(provider, 'zai'))) {
    const config = buildPortableOpenAICompatibleConfig(ctx, options)
    config.providerSettings.transformRequestBody = transformZhipuRequestBody
    return config
  }
  if (id === 'openai-compatible' && matchesPreset(provider, SystemProviderIds.lmstudio)) {
    const config = buildPortableOpenAICompatibleConfig(ctx, options)
    config.providerSettings.transformRequestBody = transformLmStudioRequestBody
    return config
  }
  if (id === 'openai-compatible' && matchesPreset(provider, 'moonshot')) {
    return {
      providerId: 'moonshot',
      endpoint: ctx.endpoint,
      providerSettings: {
        ...ctx.baseConfig,
        ...buildPortableCommonOptions(ctx, options),
        includeUsage: resolveEndpointDialect(provider, ctx.endpointType).streamOptions
      }
    }
  }
  if (id === 'openai' && matchesPreset(provider, SystemProviderIds.doubao)) {
    const config = buildPortableGenericProviderConfig(ctx, options)
    const settings = config.providerSettings as {
      headers?: Record<string, string>
      fetch?: FetchFunction
    }
    if (options?.enableDoubaoTrace) {
      settings.headers = { ...settings.headers, 'X-Fornax-Trace': 'true' }
    }
    settings.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await baseFetch(input, { ...init, body: stripArkUnsupportedIncludes(init?.body) })
      return normalizeArkResponsesResponse(input, response)
    }
    return config
  }
  if (id === 'openai' && matchesPreset(provider, SystemProviderIds.dashscope)) {
    const config = buildPortableGenericProviderConfig(ctx, options)
    if (isGenerateImageModel(model)) {
      config.providerSettings = {
        ...config.providerSettings,
        imageBaseURL: deriveImageBaseURL(provider)
      }
    }
    config.providerSettings.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const body = appendDashScopeWebExtractor(init?.body)
      return baseFetch(input, {
        ...init,
        body: ctx.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ? normalizeDashScopeResponsesCallIds(body) : body
      })
    }
    return config
  }
  if (
    (id === 'openai-compatible' || imageExtensionPreset === SystemProviderIds.qwencloud) &&
    isGenerateImageModel(model) &&
    imageExtensionPreset !== undefined &&
    (imageExtensionPreset !== SystemProviderIds.dmxapi || dmxapiUsesCustomTransport(model.apiModelId ?? model.id))
  ) {
    return {
      providerId: imageExtensionPreset,
      endpoint: ctx.endpoint,
      providerSettings: {
        ...ctx.baseConfig,
        ...(imageExtensionPreset === SystemProviderIds.qwencloud && {
          imageBaseURL: deriveImageBaseURL(provider)
        }),
        headers: buildHeaders(provider, options)
      }
    }
  }
  if (id === 'open-responses') {
    return buildPortableOpenResponsesConfig(ctx, options)
  }
  if (
    id === 'openai-compatible' &&
    isGenerateImageModel(model) &&
    matchesPreset(provider, 'minimax') &&
    !model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION)
  ) {
    return {
      providerId: 'minimax',
      endpoint: ctx.endpoint,
      providerSettings: {
        ...ctx.baseConfig,
        headers: buildHeaders(provider, options)
      }
    }
  }
  if (matchesPreset(provider, SystemProviderIds.cherryin)) {
    const config = buildPortableCherryinConfig(ctx, options)
    if (options?.wrapCherryinFetch) {
      config.providerSettings.fetch = options.wrapCherryinFetch(baseFetch)
    }
    return config
  }
  if (id === 'newapi') {
    return buildPortableNewApiConfig(ctx, options)
  }
  if (id === 'aihubmix') {
    return buildPortableAiHubMixConfig(ctx, options)
  }
  if (id === 'dmxapi') {
    return buildPortableDmxapiConfig(ctx, options)
  }

  const isRegistered = options?.hasRegisteredProvider ? options.hasRegisteredProvider(id) : hasProviderConfig(id)
  if (isRegistered && id !== 'openai-compatible') {
    return buildPortableGenericProviderConfig(ctx, options)
  }
  return buildPortableOpenAICompatibleConfig(ctx, options)
}

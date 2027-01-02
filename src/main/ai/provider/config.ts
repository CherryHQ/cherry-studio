/**
 * `Provider + Model` → `ProviderConfig` for `@cherrystudio/ai-core`.
 * Resolves the serving credential and its safe identity in one step so billing
 * can attribute the request without consulting mutable rotation state later.
 */

import { isEmpty } from 'es-toolkit/compat'

import { application } from '@application'
import { formatPrivateKey, hasProviderConfig, type StringKeys } from '@cherrystudio/ai-core/provider'
import type { CherryInProviderSettings } from '@cherrystudio/ai-sdk-provider'
import { loggerService } from '@logger'
import { providerService, type ResolvedProviderApiKey } from '@main/data/services/ProviderService'
import { t } from '@main/i18n'
import { copilotService } from '@main/services/CopilotService'
import { mergeHeaders } from '@main/utils/http'
import { CHERRYAI_PROVIDER_ID, isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import {
  resolveAihubmixChatFamily,
  resolveAihubmixChatRoute,
  resolveDmxapiChatFamily
} from '@shared/data/presets/gatewayChatRouting'
import { GROK_CLI_PROVIDER_ID } from '@shared/data/presets/grokCli'
import { LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { EndpointType, Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import {
  formatApiHost,
  formatOllamaApiHost,
  isBareVertexApiHost,
  isWithTrailingSharp,
  withoutTrailingApiVersion,
  withoutTrailingSharp,
  withoutTrailingSlash
} from '@shared/utils/api'
import { isGenerateImageModel } from '@shared/utils/model'
import {
  isAzureOpenAIProvider,
  isGeminiProvider,
  isOllamaProvider,
  isSystemProvider,
  isVertexProvider,
  matchesPreset,
  resolveEndpointDialect
} from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { declaredUpstreamBodyLimit, upstreamBodyLimit } from '../messages/outboundMediaBudget'
import type { ProviderConfig } from '../types'
import { type AppProviderId, appProviderIds, type AppProviderSettingsMap } from '../types'
import { customFetch } from '../utils/customFetch'
import { withGzipRequestBody } from '../utils/gzipRequestBody'
import { createPromptProgressFetch, type PromptProgressSink } from '../utils/promptProgressFetch'
import {
  getBaseUrl,
  getExtraHeaders,
  getProviderAppHeaders,
  headersWithoutCredentials,
  routeToEndpoint
} from '../utils/provider'
import { withReasoningParamFallback } from '../utils/reasoningParamFallback'
import { withRequestBodyLimitGuard } from '../utils/requestBodyLimitGuard'
import { withResponsesSseNormalizer } from '../utils/responsesSseNormalizer'
import { withSseKeepaliveFilter } from '../utils/sseKeepaliveFilter'
import { normalizeArkResponsesResponse, stripArkUnsupportedIncludes } from './ark'
import { generateSignature } from './cherryai'
import { buildCherryCloudProviderConfig, ModelUnavailableError } from './cherryCloud'
import {
  CODEX_SKIP_WEBSOCKET,
  CODEX_TOPIC_HEADER,
  buildCodexRequestHeaders,
  prepareCodexBody,
  resolveCodexSessionId
} from './codex'
import { getCodexClientVersion } from './codexClientVersion'
import { codexWebSocketPool } from './codexWebSocket'
import { COPILOT_DEFAULT_HEADERS } from './constants'
import { COMMAND_CODE_SESSION_HEADER } from './conversationHeader'
import type { ServingAuthMethod, ServingCredentialReceipt } from './credential'
import { normalizeComfyuiBaseUrl } from './custom/comfyui/comfyuiHttp'
import { normalizeDashScopeResponsesCallIds } from './custom/dashscope/dashscopeResponsesCallIds'
import { appendDashScopeWebExtractor } from './custom/dashscope/dashscopeWebExtractor'
import { dmxapiUsesCustomTransport } from './custom/dmxapi/dmxapiImageRouting'
import { resolveAiSdkProviderId, type ResolvedEndpoint, resolveEffectiveEndpoint, resolveWireModelId } from './endpoint'
import { buildGrokCliRequestHeaders, rewriteGrokCliResponsesBody } from './grokCli'
import { createLmStudioAnthropicFetch, transformLmStudioRequestBody } from './lmstudio'
import { isVertexMaasModelId, normalizeVertexCredentials } from './vertex'
import { transformZhipuRequestBody } from './zhipuWebSearch'

interface BaseConfig {
  baseURL: string
  apiKey: string
}

interface BuilderContext {
  actualProvider: Provider
  model: Model
  baseConfig: BaseConfig
  resolvedBaseUrl: string
  apiKeyOverride?: string
  utilityTask?: boolean
  routeOnly?: boolean
  endpointType?: EndpointType
  endpoint?: string
  aiSdkProviderId: StringKeys<AppProviderSettingsMap>
}

type ApiKeyBuilderContext = BuilderContext & {
  apiKeySelection: ResolvedProviderApiKey['apiKeySelection']
}

interface ProviderToAiSdkConfigOptions {
  apiKeyOverride?: string
  utilityTask?: boolean
  routeOnly?: boolean
  resolvedEndpoint?: ResolvedEndpoint
  promptProgressSink?: PromptProgressSink
}

export interface ResolvedProviderAiSdkConfig {
  config: ProviderConfig
  credentialReceipt: ServingCredentialReceipt
}

/** Applies endpoint-/provider-specific formatting (API version, Ollama/Gemini paths). */
function formatBaseURL(baseURL: string, provider: Provider, endpointType?: EndpointType): string {
  if (!baseURL) return ''

  const appendApiVersion = !isWithTrailingSharp(baseURL)

  // Preserve the v1 Vertex contract before generic endpoint formatting:
  // official bare hosts are SDK-derived, while every explicit override keeps
  // its host/port/path and receives Vertex's default /v1 when needed.
  if (isVertexProvider(provider)) {
    return isBareVertexApiHost(baseURL) ? '' : formatApiHost(baseURL, appendApiVersion)
  }

  // Endpoint-driven formatting
  if (endpointType === ENDPOINT_TYPE.OLLAMA_CHAT || endpointType === ENDPOINT_TYPE.OLLAMA_GENERATE) {
    return formatOllamaApiHost(baseURL)
  }
  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    return formatApiHost(baseURL, appendApiVersion, 'v1beta')
  }

  // Google serves OpenAI-compatible chat under a separate prefix from native Gemini.
  if (
    endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    withoutTrailingSlash(baseURL.trim()) === 'https://generativelanguage.googleapis.com/v1beta'
  ) {
    return 'https://generativelanguage.googleapis.com/v1beta/openai'
  }

  // Provider-driven formatting (for providers without endpoint type info)
  if (isOllamaProvider(provider)) return formatOllamaApiHost(baseURL)
  if (isGeminiProvider(provider)) return formatApiHost(baseURL, appendApiVersion, 'v1beta')

  // Providers that don't append API version
  const noVersionProviders = ['copilot', CHERRYAI_PROVIDER_ID, 'perplexity', 'newapi', 'new-api', 'azure-openai']
  if (noVersionProviders.includes(provider.id) || noVersionProviders.includes(provider.presetProviderId ?? '')) {
    return formatApiHost(baseURL, false)
  }

  return formatApiHost(baseURL, appendApiVersion)
}

/**
 * Formats a configured host while preserving the trailing `#` marker through to
 * `routeToEndpoint`, so full endpoint URLs like `.../v1/chat/completions#` split
 * into `{ baseURL: '.../v1', endpoint: 'chat/completions' }` instead of getting
 * their endpoint segment concatenated a second time by the SDK.
 */
function resolveRoutedBaseUrl(
  baseUrl: string,
  provider: Provider,
  endpointType?: EndpointType
): { baseURL: string; endpoint: string } {
  const trimmedBaseUrl = (baseUrl || '').trim()
  const hasTrailingSharp = isWithTrailingSharp(trimmedBaseUrl)
  const formattedBaseUrl = formatBaseURL(trimmedBaseUrl, provider, endpointType)
  return routeToEndpoint(hasTrailingSharp && formattedBaseUrl ? `${formattedBaseUrl}#` : formattedBaseUrl, endpointType)
}

/** Presets whose IMAGE models route to the extension provider's own transport (see the builder). */
const IMAGE_EXTENSION_PRESETS = [
  SystemProviderIds.modelscope,
  SystemProviderIds.ppio,
  SystemProviderIds.silicon,
  SystemProviderIds.doubao,
  SystemProviderIds.dmxapi,
  SystemProviderIds.tokenhub,
  SystemProviderIds.qwencloud
] as const

/**
 * Image-endpoint origin for AIGC transports that hang off the chat host: strip the
 * `/compatible-mode/v1` suffix so `https://maas.qwencloudapi.com/compatible-mode/v1/`
 * yields `https://maas.qwencloudapi.com` (chat/custom hosts track the user config).
 */
function deriveImageBaseURL(provider: Provider): string {
  const baseURL = formatBaseURL(
    getBaseUrl(provider, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS),
    provider,
    ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  )
  const normalized = withoutTrailingSlash(baseURL) ?? baseURL
  const compatSuffix = '/compatible-mode/v1'
  return normalized.endsWith(compatSuffix) ? normalized.slice(0, -compatSuffix.length) : normalized
}

// ── SDK Config Building ──

type ProviderConfigBuilder = (ctx: BuilderContext) => ProviderConfig | Promise<ProviderConfig>

interface ResolvedProviderConfigBuild {
  config: ProviderConfig
  credentialReceipt: ServingCredentialReceipt
}

type ConfigBuilderEntry = {
  match: (provider: Provider, aiSdkProviderId: AppProviderId) => boolean
  build: (ctx: BuilderContext) => ResolvedProviderConfigBuild | Promise<ResolvedProviderConfigBuild>
}

function selectApiKey(ctx: BuilderContext): ApiKeyBuilderContext {
  if (ctx.routeOnly) return { ...ctx, apiKeySelection: { attribution: 'unknown' } }
  const resolved = providerService.resolveApiKey(ctx.actualProvider.id, ctx.apiKeyOverride)
  return {
    ...ctx,
    baseConfig: { ...ctx.baseConfig, apiKey: resolved.value },
    apiKeySelection: resolved.apiKeySelection
  }
}

function withSelectedApiKey(build: ProviderConfigBuilder): ConfigBuilderEntry['build'] {
  return async (ctx) => {
    const selected = selectApiKey(ctx)
    return {
      config: await build(selected),
      credentialReceipt: selected.apiKeySelection
    }
  }
}

function withProviderAuth(method: ServingAuthMethod, build: ProviderConfigBuilder): ConfigBuilderEntry['build'] {
  return async (ctx) => ({
    config: await build(ctx),
    credentialReceipt: { attribution: 'auth', method }
  })
}

function withoutCredential(build: ProviderConfigBuilder): ConfigBuilderEntry['build'] {
  return async (ctx) => ({
    config: await build(ctx),
    credentialReceipt: { attribution: 'unknown' }
  })
}

const logger = loggerService.withContext('ProviderConfig')

/** Returns the endpoint URL to call verbatim when `completePath` is enabled for this endpoint. */
function resolveCompletePathUrl(
  provider: Provider,
  endpointType: EndpointType | undefined,
  baseUrl: string
): string | undefined {
  if (!endpointType || provider.endpointConfigs?.[endpointType]?.completePath !== true) return undefined
  return withoutTrailingSharp(baseUrl.trim()) || undefined
}

/**
 * The configured complete-path URL carrying the query the caller built. The URL the SDK assembles is
 * discarded so the configured route is used, but its query string is not: the Google SDK puts the
 * required `alt=sse` there, and an endpoint that returns JSON instead of a stream breaks the parser.
 * A parameter the configured URL already sets wins, so a user can override what the SDK asked for.
 */
function completePathTarget(url: string, input: RequestInfo | URL): string {
  const source = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  let search: string
  try {
    search = new URL(source).search
  } catch {
    return url
  }
  if (!search) return url
  try {
    const target = new URL(url)
    for (const [key, value] of new URLSearchParams(search)) {
      if (!target.searchParams.has(key)) target.searchParams.append(key, value)
    }
    return target.toString()
  } catch {
    return url
  }
}

/** Redirects every request to `url`, logging only origin and path so keys in query strings never leak. */
function sendToCompletePath(inner: typeof globalThis.fetch, url: string): typeof globalThis.fetch {
  return (input, init) => {
    const target = completePathTarget(url, input)
    logger.debug('Sending request to complete-path endpoint', { url: redactUrlForLog(target) })
    return inner(target, init)
  }
}

function redactUrlForLog(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return '[invalid url]'
  }
}

/** Endpoint priority: `model.endpointTypes[0]` > `provider.defaultChatEndpoint` > fallback. */
export async function providerToAiSdkConfig(
  provider: Provider,
  model: Model,
  options?: ProviderToAiSdkConfigOptions
): Promise<ProviderConfig> {
  return (await resolveProviderAiSdkConfig(provider, model, options)).config
}

/** Resolve SDK configuration plus the exact non-secret serving-credential receipt. */
export async function resolveProviderAiSdkConfig(
  provider: Provider,
  model: Model,
  options?: ProviderToAiSdkConfigOptions
): Promise<ResolvedProviderAiSdkConfig> {
  const { endpointType, baseUrl } = options?.resolvedEndpoint ?? resolveEffectiveEndpoint(provider, model)

  const aiSdkProviderId = appProviderIds[resolveAiSdkProviderId(provider, endpointType)]

  const { baseURL, endpoint } = resolveRoutedBaseUrl(baseUrl, provider, endpointType)
  const imageExtensionPreset = IMAGE_EXTENSION_PRESETS.find((preset) => matchesPreset(provider, preset))

  const ctx: BuilderContext = {
    actualProvider: provider,
    model,
    resolvedBaseUrl: baseUrl,
    // Credential selection is intentionally deferred until a key-backed builder
    // wins dispatch. OAuth/IAM/no-credential routes must not advance rotation
    // for a key they never serve with.
    baseConfig: { baseURL, apiKey: '' },
    apiKeyOverride: options?.apiKeyOverride,
    utilityTask: options?.utilityTask,
    routeOnly: options?.routeOnly,
    endpointType,
    endpoint,
    aiSdkProviderId
  }

  const builders: ConfigBuilderEntry[] = [
    { match: (p) => matchesPreset(p, SystemProviderIds.copilot), build: withProviderAuth('oauth', buildCopilotConfig) },
    {
      match: (p) => matchesPreset(p, SystemProviderIds.opencode),
      build: withSelectedApiKey(buildOpenCodeGoConfig)
    },
    {
      match: (p) => matchesPreset(p, SystemProviderIds.commandcode),
      build: withSelectedApiKey(buildCommandCodeConfig)
    },
    { match: (p) => p.id === OPENAI_CODEX_PROVIDER_ID, build: withProviderAuth('oauth', buildCodexConfig) },
    { match: (p) => p.id === GROK_CLI_PROVIDER_ID, build: withProviderAuth('oauth', buildGrokCliConfig) },
    {
      match: (p) => isManagedCherryCloudModel(p.id),
      build: withoutCredential((ctx) => buildCherryCloudProviderConfig(ctx.endpointType, ctx.endpoint, ctx.model.id))
    },
    { match: (p) => p.id === CHERRYAI_PROVIDER_ID, build: withSelectedApiKey(buildCherryAIConfig) },
    // Local embedding runs fully in-process (transformers.js in a worker): no
    // endpoint, baseURL, or apiKey. Without this entry it falls through to the
    // openai-compatible builder, which hands ai-core an empty baseURL and throws
    // "Invalid URL". Route it to its own registered provider so embed calls reach
    // LocalEmbeddingModel.doEmbed directly.
    {
      match: (p) => p.id === LOCAL_EMBEDDING_PROVIDER_ID,
      build: withoutCredential((ctx) => ({
        providerId: LOCAL_EMBEDDING_PROVIDER_ID,
        endpoint: ctx.endpoint,
        providerSettings: {}
      }))
    },
    // Local chat runs in the `inference.llm` utility process, so it has no endpoint either.
    {
      match: (p) => p.id === LOCAL_LLM_PROVIDER_ID,
      build: withoutCredential((ctx) => ({
        providerId: LOCAL_LLM_PROVIDER_ID,
        endpoint: ctx.endpoint,
        providerSettings: ctx.utilityTask ? { utilityTask: true } : {}
      }))
    },
    { match: (p) => isOllamaProvider(p), build: withSelectedApiKey(buildOllamaConfig) },
    // ComfyUI has no OpenAI fallback; its key is for partner nodes, not the server.
    { match: (p) => matchesPreset(p, SystemProviderIds.comfyui), build: withSelectedApiKey(buildComfyuiConfig) },
    { match: (p) => isAzureOpenAIProvider(p), build: withSelectedApiKey(buildAzureConfig) },
    // DashScope chat is OpenAI-compatible, but Bailian rerank uses a provider-specific URL.
    // Only replace the OpenAI-compatible branch so other DashScope endpoint families stay routed normally.
    {
      match: (p, id) => matchesPreset(p, SystemProviderIds.dashscope) && id === 'openai-compatible',
      build: withSelectedApiKey(buildDashScopeConfig)
    },
    // Zhipu chat is OpenAI-compatible, but BigModel's built-in web search rides the
    // tools array, which providerOptions cannot reach — the body transform moves the
    // web_search marker into `tools` (see zhipuWebSearch.ts). Z.AI global (zai)
    // shares the same tool shape with its own `search_pro_jina` engine
    // (see getWebSearchParams), so it rides the same transform via its
    // `presetProviderId: zhipu` link — the explicit zai match keeps delivery
    // if that grouping ever changes.
    {
      match: (p, id) => id === 'openai-compatible' && (matchesPreset(p, 'zhipu') || matchesPreset(p, 'zai')),
      build: withSelectedApiKey((ctx) => {
        const config = buildOpenAICompatibleConfig(ctx)
        config.providerSettings.transformRequestBody = transformZhipuRequestBody
        return config
      })
    },
    // LM Studio's OpenAI-compatible endpoint expects bare base64 for images when
    // a message contains multiple image blocks. Keep single-image requests on
    // the unchanged OpenAI data-URI format (lmstudio/).
    {
      match: (p, id) => id === 'openai-compatible' && matchesPreset(p, SystemProviderIds.lmstudio),
      build: withSelectedApiKey((ctx) => {
        const config = buildOpenAICompatibleConfig(ctx)
        config.providerSettings.transformRequestBody = transformLmStudioRequestBody
        return config
      })
    },
    // LM Studio's Anthropic-compatible `/v1/messages` rejects requests without `max_tokens`.
    // When a request omits `max_tokens`, resolve the active context window from `/api/v1/models`
    // and inject an 80% output budget inside the LM Studio transport (lmstudio/).
    {
      match: (p, id) => id === 'anthropic' && matchesPreset(p, SystemProviderIds.lmstudio),
      build: withSelectedApiKey((ctx) => {
        const config = buildGenericProviderConfig(ctx)
        if (!ctx.routeOnly) {
          config.providerSettings.fetch = createLmStudioAnthropicFetch({
            baseUrl: ctx.resolvedBaseUrl,
            apiKey: ctx.baseConfig.apiKey,
            extraHeaders: getExtraHeaders(ctx.actualProvider),
            fallbackContextWindow: ctx.model.contextWindow,
            fetch: withRequestBodyLimitGuard(customFetch, upstreamBodyLimit(provider))
          })
        }
        return config
      })
    },
    // Moonshot chat routes to its extension so the `$web_search` echo-tool factory
    // resolves under providerId 'moonshot'; the provider's transformRequestBody
    // rewrites the declaration to Kimi's builtin_function shape (moonshotProvider.ts).
    {
      match: (p, id) => id === 'openai-compatible' && matchesPreset(p, 'moonshot'),
      build: withSelectedApiKey((ctx) => ({
        providerId: 'moonshot',
        endpoint: ctx.endpoint,
        providerSettings: {
          ...ctx.baseConfig,
          ...buildCommonOptions(ctx),
          includeUsage: resolveEndpointDialect(ctx.actualProvider, ctx.endpointType).streamOptions
        }
      }))
    },
    // Doubao's built-in search rides the OpenAI Responses adapter, which auto-adds
    // `include: web_search_call.action.sources` alongside the web_search tool. Ark accepts the
    // tool but 400s on that include, so strip it on the way out (ark.ts). Ark data reporting
    // (X-Fornax-Trace) rides along in developer mode, mirroring applyHttpTrace's gate.
    {
      match: (p, id) => id === 'openai' && matchesPreset(p, SystemProviderIds.doubao),
      build: withSelectedApiKey((ctx) => {
        const config = buildGenericProviderConfig(ctx)
        const settings = config.providerSettings as {
          headers?: Record<string, string>
          fetch?: typeof globalThis.fetch
        }
        if (application.get('PreferenceService').get('app.developer_mode.enabled')) {
          settings.headers = { ...settings.headers, 'X-Fornax-Trace': 'true' }
        }
        settings.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await customFetch(input, { ...init, body: stripArkUnsupportedIncludes(init?.body) })
          return normalizeArkResponsesResponse(input, response)
        }
        return config
      })
    },
    // DashScope's web_extractor (help.aliyun.com/zh/model-studio/web-extractor) is a Responses tool that
    // must accompany web_search and needs thinking mode. @ai-sdk/openai drops any tool id it does not
    // know, so it is appended to the serialized body (dashscopeWebExtractor.ts) rather than via a factory.
    {
      match: (p, id) => id === 'openai' && matchesPreset(p, SystemProviderIds.dashscope),
      build: withSelectedApiKey((ctx) => {
        const config = buildGenericProviderConfig(ctx)
        if (isGenerateImageModel(ctx.model)) {
          config.providerSettings = {
            ...config.providerSettings,
            imageBaseURL: deriveImageBaseURL(ctx.actualProvider)
          }
        }
        config.providerSettings.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
          const body = appendDashScopeWebExtractor(init?.body)
          return customFetch(input, {
            ...init,
            body: ctx.endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ? normalizeDashScopeResponsesCallIds(body) : body
          })
        }
        return config
      })
    },
    // Native image models use preset-owned transports and providerOptions namespaces.
    // QwenCloud's image transport is independent of the selected text adapter.
    {
      match: (_, id) =>
        (id === 'openai-compatible' || imageExtensionPreset === SystemProviderIds.qwencloud) &&
        isGenerateImageModel(model) &&
        imageExtensionPreset !== undefined &&
        (imageExtensionPreset !== SystemProviderIds.dmxapi || dmxapiUsesCustomTransport(model.apiModelId ?? model.id)),
      build: withSelectedApiKey((ctx) => ({
        // Non-null by the match above.
        providerId: imageExtensionPreset!,
        endpoint: ctx.endpoint,
        providerSettings: {
          ...ctx.baseConfig,
          // QwenCloud's AIGC transport hangs off the chat host; the other presets
          // pin their origin inside their transport defaults.
          ...(imageExtensionPreset === SystemProviderIds.qwencloud && {
            imageBaseURL: deriveImageBaseURL(ctx.actualProvider)
          }),
          headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
        }
      }))
    },
    // Native image transports take precedence over the selected text adapter.
    { match: (_, id) => id === 'open-responses', build: withSelectedApiKey(buildOpenResponsesConfig) },
    {
      match: (p, id) =>
        id === 'openai-compatible' &&
        isGenerateImageModel(model) &&
        matchesPreset(p, 'minimax') &&
        !model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION),
      build: withSelectedApiKey((ctx) => ({
        providerId: 'minimax',
        endpoint: ctx.endpoint,
        providerSettings: {
          ...ctx.baseConfig,
          headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
        }
      }))
    },
    { match: (_, id) => id === 'bedrock', build: buildBedrockConfig },
    // `google-vertex-anthropic` (Vertex on an anthropic-messages endpoint) must route here
    // too — `buildVertexConfig` branches on `isAnthropic`. Otherwise it falls through to the
    // generic builder, dropping project/location/googleCredentials and the publisher baseURL.
    {
      match: (_, id) => id === 'google-vertex' || id === 'google-vertex-anthropic',
      build: withProviderAuth('iam-gcp', buildVertexConfig)
    },
    {
      match: (p) => matchesPreset(p, SystemProviderIds.cherryin),
      build: withSelectedApiKey(buildCherryinConfig)
    },
    { match: (_, id) => id === 'newapi', build: withSelectedApiKey(buildNewApiConfig) },
    { match: (_, id) => id === 'aihubmix', build: withSelectedApiKey(buildAiHubMixConfig) },
    { match: (_, id) => id === 'dmxapi', build: withSelectedApiKey(buildDmxapiConfig) }
  ]

  const builder = builders.find((b) => b.match(provider, aiSdkProviderId))
  let resolved: ResolvedProviderConfigBuild
  if (builder) {
    resolved = await builder.build(ctx)
  } else if (hasProviderConfig(aiSdkProviderId) && aiSdkProviderId !== 'openai-compatible') {
    resolved = await withSelectedApiKey(buildGenericProviderConfig)(ctx)
  } else {
    resolved = await withSelectedApiKey(buildOpenAICompatibleConfig)(ctx)
  }

  const config =
    !resolved.config.conversationHeader && targetsCommandCodeProviderApi(ctx.baseConfig.baseURL)
      ? withCommandCodeSessionHeader(resolved.config)
      : resolved.config
  // Other adapters can silently finish empty streams after removing heartbeats.
  const isOpenAICompatibleChat =
    config.providerId === 'openai-compatible' &&
    (endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS || endpointType === undefined)
  const providerFetch = config.providerSettings.fetch ?? customFetch
  // Keep prompt-progress inside reasoning fallback so dual rejections share one stripped retry.
  const progressFetch =
    isOpenAICompatibleChat && options?.promptProgressSink
      ? createPromptProgressFetch(providerFetch, options.promptProgressSink, {
          autoInject: !isSystemProvider(provider) || provider.authOptional === true
        })
      : providerFetch
  // Preserve provider-specific wrappers and the one-shot reasoning fallback (#24593).
  const baseFetch = withReasoningParamFallback(progressFetch)
  const isResponsesEndpoint =
    endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES ||
    (config.providerId === 'aihubmix' &&
      resolveAihubmixChatRoute(model.apiModelId ?? model.id).endpointType === ENDPOINT_TYPE.OPENAI_RESPONSES)
  const streamFetch = isOpenAICompatibleChat
    ? withSseKeepaliveFilter(baseFetch)
    : isResponsesEndpoint
      ? withResponsesSseNormalizer(baseFetch)
      : baseFetch
  const bodyLimit = usesAnthropicMessages(config.providerId, model, endpointType)
    ? upstreamBodyLimit(provider)
    : declaredUpstreamBodyLimit(provider)
  config.providerSettings.fetch =
    bodyLimit !== undefined ? withRequestBodyLimitGuard(streamFetch, bodyLimit) : streamFetch

  const completePathUrl = resolveCompletePathUrl(provider, endpointType, baseUrl)
  if (completePathUrl) {
    config.providerSettings.fetch = sendToCompletePath(config.providerSettings.fetch, completePathUrl)
  }

  return {
    config,
    credentialReceipt: resolved.credentialReceipt
  }
}

function usesAnthropicMessages(providerId: AppProviderId, model: Model, endpointType?: EndpointType): boolean {
  switch (providerId) {
    case 'anthropic':
    case 'azure-anthropic':
    case 'google-vertex-anthropic':
      return true
    case 'aihubmix':
      return resolveAihubmixChatFamily(resolveWireModelId(model, endpointType)) === 'anthropic'
    case 'dmxapi':
      return resolveDmxapiChatFamily(resolveWireModelId(model, endpointType)) === 'anthropic'
    case 'cherryin':
    case 'newapi':
      return endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    default:
      return false
  }
}

// ── Config Builders ──

async function buildCopilotConfig(ctx: BuilderContext): Promise<ProviderConfig<'github-copilot-openai-compatible'>> {
  const storedHeaders = {} // TODO: read from PreferenceService if copilot headers are persisted
  const headers = mergeHeaders(COPILOT_DEFAULT_HEADERS, storedHeaders)
  const token = ctx.routeOnly ? '' : (await copilotService.getToken(headers)).token

  return {
    providerId: 'github-copilot-openai-compatible',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      apiKey: token,
      headers: mergeHeaders(headers, getExtraHeaders(ctx.actualProvider)),
      name: ctx.actualProvider.id
    }
  }
}

/**
 * OpenCode Go/Zen requires `x-opencode-session` on every request. The builder only
 * declares that; the chat pipeline fills it from the request's conversation.
 */
function buildOpenCodeGoConfig(ctx: BuilderContext): ProviderConfig {
  const config =
    ctx.aiSdkProviderId === 'openai-compatible' ? buildOpenAICompatibleConfig(ctx) : buildGenericProviderConfig(ctx)
  const headers = (config.providerSettings as { headers?: Record<string, string | undefined> }).headers
  const hasExplicitSession = Object.keys(headers ?? {}).some((name) => name.toLowerCase() === 'x-opencode-session')
  return hasExplicitSession ? config : { ...config, conversationHeader: 'x-opencode-session' }
}

const COMMAND_CODE_PROVIDER_ORIGIN = 'https://api.commandcode.ai'
const COMMAND_CODE_PROVIDER_PATH_RE = /^\/provider(?:\/|$)/

/**
 * @quirk commandcode-custom-provider-session-header: Attach CommandCode-Session-Id when a custom provider targets https://api.commandcode.ai/provider/*
 * @why Command Code's Provider API rejects requests without CommandCode-Session-Id with HTTP 400 even when configured as a custom provider instead of the built-in preset
 * @revisit If Command Code drops the mandatory session header or custom providers gain dynamic per-conversation header templates
 */
function targetsCommandCodeProviderApi(baseURL: string): boolean {
  const parsed = URL.parse(baseURL)
  return (
    parsed !== null &&
    parsed.origin === COMMAND_CODE_PROVIDER_ORIGIN &&
    COMMAND_CODE_PROVIDER_PATH_RE.test(parsed.pathname)
  )
}

function withCommandCodeSessionHeader(config: ProviderConfig): ProviderConfig {
  const headers = (config.providerSettings as { headers?: Record<string, string | undefined> }).headers
  const hasExplicitSession = Object.entries(headers ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === COMMAND_CODE_SESSION_HEADER.toLowerCase() &&
      typeof value === 'string' &&
      value.trim().length > 0
  )
  return hasExplicitSession ? config : { ...config, conversationHeader: COMMAND_CODE_SESSION_HEADER }
}

function buildCommandCodeConfig(ctx: BuilderContext): ProviderConfig {
  const config =
    ctx.aiSdkProviderId === 'open-responses'
      ? buildOpenResponsesConfig(ctx)
      : ctx.aiSdkProviderId === 'openai-compatible'
        ? buildOpenAICompatibleConfig(ctx)
        : buildGenericProviderConfig(ctx)
  return withCommandCodeSessionHeader(config)
}

/**
 * OpenAI Codex routes through the standard OpenAI Responses adapter, but against
 * the ChatGPT backend codex endpoint (`…/backend-api/codex/responses`, no `/v1`
 * segment) with OAuth bearer auth instead of an API key. The per-request `fetch`
 * is the single place that (1) injects a freshly-refreshed OAuth token + account
 * header, and (2) coerces the body to what the codex backend demands —
 * `store: false` plus encrypted-reasoning round-tripping — neither of which the
 * generic Responses adapter sets on its own.
 */
function buildCodexConfig(ctx: BuilderContext): ProviderConfig<'openai'> {
  // Use the raw configured baseURL (the adapter appends `/responses`); the
  // formatted one in baseConfig has `/v1` tacked on, which the codex path rejects.
  const rawBaseUrl =
    getBaseUrl(ctx.actualProvider, ENDPOINT_TYPE.OPENAI_RESPONSES) || 'https://chatgpt.com/backend-api/codex'
  const baseURL = rawBaseUrl.replace(/\/+$/, '')

  const headers = { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
  return {
    providerId: 'openai',
    conversationHeader: CODEX_TOPIC_HEADER,
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      baseURL,
      // The SDK rejects an empty key; the real bearer token is injected per
      // request in the custom fetch below, overriding this placeholder.
      apiKey: 'codex-oauth',
      headers,
      fetch: buildCodexFetch()
    }
  }
}

export function buildCodexFetch() {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const { body, parsed } = prepareCodexBody(init?.body)
    const sessionId = resolveCodexSessionId(init?.headers, parsed)
    const url = new URL(input instanceof Request ? input.url : input)
    const streaming =
      sessionId &&
      !Reflect.get(init ?? {}, CODEX_SKIP_WEBSOCKET) &&
      init?.method === 'POST' &&
      parsed?.stream === true &&
      url.pathname.endsWith('/responses') &&
      ['https:', 'http:'].includes(url.protocol)

    return application.get('OAuthRuntimeService').authenticatedFetch(
      OPENAI_CODEX_PROVIDER_ID,
      (creds) => ({
        input,
        init: {
          ...init,
          headers: buildCodexRequestHeaders(
            init?.headers,
            { accessToken: creds.accessToken, accountId: creds.accountId ?? null },
            getCodexClientVersion(),
            sessionId
          ),
          body
        }
      }),
      async (target, request) => {
        if (streaming) {
          const response = await codexWebSocketPool.send(url, request, application.get('ProxyService').appliedProxyKey)
          if (response) return response
        }
        return customFetch(target, request)
      },
      { notSignedInMessage: 'Not signed in to OpenAI Codex. Open the provider settings and sign in again.' }
    )
  }
}

/**
 * Grok CLI routes through the OpenAI Responses adapter against xAI's Grok CLI
 * proxy (`cli-chat-proxy.grok.com/v1/responses`) with OAuth bearer auth. The
 * per-request `fetch` injects a freshly-refreshed token + the Grok-CLI proxy
 * headers, and rewrites the body into the shape the proxy accepts (hoisting
 * system turns into `instructions`, normalizing reasoning) — none of which
 * the generic Responses adapter does on its own.
 */
function buildGrokCliConfig(ctx: BuilderContext): ProviderConfig<'openai'> {
  // Use the raw configured baseURL (already `…/v1`; the adapter appends
  // `/responses`); the formatted one in baseConfig would double the `/v1`.
  const rawBaseUrl =
    getBaseUrl(ctx.actualProvider, ENDPOINT_TYPE.OPENAI_RESPONSES) || 'https://cli-chat-proxy.grok.com/v1'
  const baseURL = rawBaseUrl.replace(/\/+$/, '')

  return {
    providerId: 'openai',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      baseURL,
      // The SDK rejects an empty key; the real bearer token is injected per
      // request in the custom fetch below, overriding this placeholder.
      apiKey: 'grok-cli-oauth',
      headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) },
      fetch: buildGrokCliFetch()
    }
  }
}

function buildGrokCliFetch() {
  // See buildCodexFetch: shared token/refresh/401-retry lives in
  // OAuthRuntimeService.authenticatedFetch; this only shapes the Grok request.
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let modelId = ''
    let body = init?.body
    if (typeof body === 'string') {
      try {
        const json = JSON.parse(body)
        modelId = typeof json.model === 'string' ? json.model : ''
        body = JSON.stringify(rewriteGrokCliResponsesBody(json))
      } catch {
        // Non-JSON body (shouldn't happen for responses) — leave untouched.
      }
    }

    return application.get('OAuthRuntimeService').authenticatedFetch(
      GROK_CLI_PROVIDER_ID,
      (creds) => ({
        input,
        init: {
          ...init,
          headers: buildGrokCliRequestHeaders(init?.headers, { accessToken: creds.accessToken, modelId }),
          body
        }
      }),
      customFetch,
      { notSignedInMessage: 'Not signed in to Grok CLI. Open the provider settings and sign in again.' }
    )
  }
}

async function buildCherryAIConfig(ctx: BuilderContext): Promise<ProviderConfig<'openai-compatible'>> {
  return {
    providerId: 'openai-compatible',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      name: ctx.actualProvider.id,
      includeUsage: resolveEndpointDialect(ctx.actualProvider, ctx.endpointType).streamOptions,
      headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) },
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        // The built-in free model needs a Cherry AI sign-in for conversations; utility tasks run signed out.
        if (!ctx.utilityTask) {
          const { phase } = await application.get('CherryCloudService').getStatus()
          if (phase !== 'signed-in') {
            // Same identity as OAuthAuthenticationRequiredError; the renderer routes managed Cherry providers to Account settings.
            throw Object.assign(new ModelUnavailableError(t('chat.cherryai.sign_in_required')), {
              i18nKey: 'chat.provider_sign_in_required',
              providerId: CHERRYAI_PROVIDER_ID
            })
          }
        }
        const signature = generateSignature({
          method: 'POST',
          path: '/chat/completions',
          query: '',
          body: init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined
        })
        return customFetch(input, { ...init, headers: { ...init?.headers, ...signature } })
      }
    }
  }
}

function buildCommonOptions(ctx: BuilderContext) {
  const options: Record<string, any> = {
    headers: {
      ...getProviderAppHeaders(ctx.actualProvider),
      ...getExtraHeaders(ctx.actualProvider)
    }
  }
  if (ctx.aiSdkProviderId === 'openai') {
    options.headers['X-Api-Key'] = ctx.baseConfig.apiKey
  }
  return options
}

function buildOllamaConfig(ctx: BuilderContext): ProviderConfig<'ollama'> {
  const headers: Record<string, string> = {
    ...getProviderAppHeaders(ctx.actualProvider),
    ...getExtraHeaders(ctx.actualProvider)
  }
  if (!isEmpty(ctx.baseConfig.apiKey)) {
    headers.Authorization = `Bearer ${ctx.baseConfig.apiKey}`
  }

  return {
    providerId: 'ollama',
    endpoint: ctx.endpoint,
    providerSettings: { ...ctx.baseConfig, headers }
  }
}

/**
 * ComfyUI: a credential-free local server, so no `Authorization` ever goes to it.
 * The key, when one is set, is a Comfy API key: the transport hands it to the
 * workflow's partner nodes (Flux Pro, Kling, …) in the `/prompt` body, which is
 * where ComfyUI reads it. `baseURL` is the server root; the transport appends its
 * own paths (`/prompt`, `/history/{id}`, `/view?…`).
 */
function buildComfyuiConfig(ctx: BuilderContext): ProviderConfig<'comfyui'> {
  return {
    providerId: 'comfyui',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      baseURL: normalizeComfyuiBaseUrl(ctx.resolvedBaseUrl),
      headers: headersWithoutCredentials(ctx.actualProvider)
    }
  }
}

function buildBedrockConfig(ctx: BuilderContext): ResolvedProviderConfigBuild {
  const authConfig = providerService.getAuthConfigForRuntime(ctx.actualProvider.id)
  const base = { providerId: 'bedrock' as const, endpoint: ctx.endpoint }

  // SDK treats `""` as a valid baseURL → every request hits `""/model/...`. Guard region too.
  // (Mirrors renderer-side fix for upstream #14425.)
  const baseURL = ctx.baseConfig.baseURL || undefined

  if (authConfig?.type === 'iam-aws') {
    const region = authConfig.region?.trim() || undefined
    return {
      config: {
        ...base,
        providerSettings: {
          baseURL,
          region,
          ...(authConfig.accessKeyId && { accessKeyId: authConfig.accessKeyId }),
          ...(authConfig.secretAccessKey && { secretAccessKey: authConfig.secretAccessKey })
        }
      },
      credentialReceipt: { attribution: 'auth', method: 'iam-aws' }
    }
  }

  // API-key fallback. Region undefined so the SDK picks its own default, not a hardcode.
  const selected = selectApiKey(ctx)
  return {
    config: { ...base, providerSettings: { ...selected.baseConfig, baseURL } },
    credentialReceipt: selected.apiKeySelection
  }
}

function buildVertexConfig(
  ctx: BuilderContext
): ProviderConfig<'google-vertex'> | ProviderConfig<'google-vertex-maas'> {
  const authConfig = providerService.getAuthConfigForRuntime(ctx.actualProvider.id)

  if (authConfig?.type !== 'iam-gcp') {
    throw new Error('VertexAI requires iam-gcp auth configuration.')
  }

  const { project, location, credentials } = authConfig
  const googleCredentials = credentials as Record<string, string> | undefined

  const { privateKey, clientEmail } = normalizeVertexCredentials(googleCredentials)
  const creds = googleCredentials
    ? { ...googleCredentials, clientEmail, privateKey: formatPrivateKey(privateKey ?? '') }
    : undefined

  const modelId = ctx.model.apiModelId ?? ctx.model.id
  const isAnthropic = ctx.aiSdkProviderId === 'google-vertex-anthropic' || modelId.startsWith('claude')

  // MaaS open/partner models (Llama, DeepSeek, Qwen, GLM, Kimi, gpt-oss) are served over
  // Vertex's OpenAI-compatible Chat Completions endpoint, not the Gemini generateContent
  // SDK that `google-vertex` uses. They carry a `{publisher}/{model}` id — the model listing
  // bakes the publisher prefix in (§listModels/vertex), and that same id is the `model` the
  // OpenAI-compatible endpoint expects. Route them to the dedicated MaaS adapter, which mints
  // the GCP bearer token itself from the iam-gcp credentials.
  // Manually-added MaaS models must use the same `publisher/model-maas` form as listed models.
  if (!isAnthropic && isVertexMaasModelId(modelId)) {
    return {
      providerId: 'google-vertex-maas',
      endpoint: ctx.endpoint,
      providerSettings: {
        project,
        location,
        // Standard providers leave baseURL empty so the adapter derives the aiplatform host
        // from project+location; a custom host (proxy) passes through untouched.
        ...(ctx.baseConfig.baseURL && { baseURL: ctx.baseConfig.baseURL }),
        ...(creds && { googleCredentials: creds }),
        headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
      }
    } as ProviderConfig<'google-vertex-maas'>
  }

  // Standard Vertex providers leave baseURL empty. Appending the publisher suffix to `''`
  // yields a truthy host-less URL (`/publishers/google`), which the Vertex SDK's `?? ` default
  // does NOT override — so it must stay `undefined` to let the SDK derive the full aiplatform
  // host. Only append the suffix when a custom host is actually configured.
  const baseURL = ctx.baseConfig.baseURL
    ? ctx.baseConfig.baseURL + (isAnthropic ? '/publishers/anthropic/models' : '/publishers/google')
    : undefined

  return {
    providerId: isAnthropic ? 'google-vertex-anthropic' : 'google-vertex',
    endpoint: ctx.endpoint,
    providerSettings: {
      baseURL,
      project,
      location,
      ...(creds && { googleCredentials: creds })
    }
  } as ProviderConfig<'google-vertex'>
}

function mapCherryinEndpointType(epType: string | undefined): CherryInProviderSettings['endpointType'] {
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

// Matches official CherryIN gateway hosts in providerBillingDefaults.ts; custom relays stay uncompressed.
const CHERRYIN_GZIP_HOSTS = new Set(['open.cherryin.net', 'open.cherryin.ai', 'open.cherryin.cc'])

function isOfficialCherryinRequest(input: RequestInfo | URL): boolean {
  const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const parsed = URL.parse(target)
  return parsed !== null && parsed.protocol === 'https:' && !parsed.port && CHERRYIN_GZIP_HOSTS.has(parsed.hostname)
}

function buildCherryinConfig(ctx: BuilderContext): ProviderConfig {
  const provider = ctx.actualProvider
  const rawAnthropicBaseUrl = provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl
  const anthropicBaseURL = rawAnthropicBaseUrl
    ? resolveRoutedBaseUrl(rawAnthropicBaseUrl, provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES).baseURL
    : formatApiHost(rawAnthropicBaseUrl)
  const rawGeminiBaseUrl = getBaseUrl(provider, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
  const geminiBaseURL = rawGeminiBaseUrl
    ? resolveRoutedBaseUrl(rawGeminiBaseUrl, provider, ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT).baseURL
    : formatApiHost(rawGeminiBaseUrl, true, 'v1beta')

  const cherryinEndpointType = mapCherryinEndpointType(ctx.endpointType)

  return {
    providerId: ctx.aiSdkProviderId,
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      endpointType: cherryinEndpointType,
      anthropicBaseURL,
      geminiBaseURL,
      headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) },
      fetch: withGzipRequestBody(customFetch, { shouldCompress: isOfficialCherryinRequest })
    }
  }
}

function formatAzureBaseURL(baseURL: string, forAnthropic: boolean, includeApiVersion = false): string {
  const normalized = baseURL.replace(/\/v1$/, '').replace(/\/openai$/, '')
  return forAnthropic ? normalized : `${normalized}/openai${includeApiVersion ? '/v1' : ''}`
}

function isOfficialAzureOpenAIBaseURL(baseURL: string): boolean {
  const hostname = new URL(baseURL).hostname
  return (
    hostname.endsWith('.openai.azure.com') ||
    hostname.endsWith('.services.ai.azure.com') ||
    hostname.endsWith('.cognitiveservices.azure.com')
  )
}

function buildAzureConfig(
  ctx: BuilderContext
): ProviderConfig<'azure'> | ProviderConfig<'azure-anthropic'> | ProviderConfig<'azure-responses'> {
  const modelId = ctx.model.apiModelId ?? ctx.model.id
  const endpointType = ctx.endpointType

  // Azure + Claude model → azure-anthropic
  if (modelId.startsWith('claude') || endpointType === ENDPOINT_TYPE.ANTHROPIC_MESSAGES) {
    return {
      providerId: 'azure-anthropic',
      endpoint: ctx.endpoint,
      providerSettings: {
        ...ctx.baseConfig,
        baseURL: formatAzureBaseURL(ctx.baseConfig.baseURL, true),
        headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
      }
    }
  }

  const apiVersion = ctx.actualProvider.settings?.apiVersion?.trim()
  const isResponsesVariant = ctx.aiSdkProviderId === 'azure-responses'
  const useDeploymentBasedUrls = Boolean(apiVersion && !isResponsesVariant)
  const useCustomGatewayV1 = !isOfficialAzureOpenAIBaseURL(ctx.baseConfig.baseURL) && !useDeploymentBasedUrls

  const providerSettings: AppProviderSettingsMap['azure'] & {
    apiVersion?: string
    useDeploymentBasedUrls?: boolean
  } = {
    ...ctx.baseConfig,
    baseURL: formatAzureBaseURL(ctx.baseConfig.baseURL, false, useCustomGatewayV1),
    headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
  }

  if (apiVersion) {
    providerSettings.apiVersion = apiVersion
    if (useDeploymentBasedUrls) {
      providerSettings.useDeploymentBasedUrls = true
    }
  }

  if (useCustomGatewayV1) {
    // The Azure SDK treats non-Azure hosts as complete URLs, so preserve Cherry's v1/version contract here.
    providerSettings.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      url.searchParams.set('api-version', apiVersion || 'v1')
      return customFetch(url, init)
    }
  }

  if (isResponsesVariant) {
    return {
      providerId: 'azure-responses',
      endpoint: ctx.endpoint,
      providerSettings
    }
  }

  return {
    providerId: 'azure',
    endpoint: ctx.endpoint,
    providerSettings
  }
}

/**
 * @quirk groq-compatible-strip-reasoning-content: Strip reasoning_content from assistant history when origin is https://api.groq.com
 * @why Patched @ai-sdk/openai-compatible emits reasoning_content on every assistant message, which Groq rejects with HTTP 400 on custom compatible providers
 * @revisit When @ai-sdk/openai-compatible stops emitting empty reasoning_content or Groq accepts the field
 */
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

function buildOpenAICompatibleConfig(ctx: BuilderContext): ProviderConfig<'openai-compatible'> {
  const commonOptions = buildCommonOptions(ctx)
  const isDirectGroqChat =
    (ctx.endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS ||
      (ctx.endpointType === undefined && ctx.aiSdkProviderId === 'openai-compatible')) &&
    URL.parse(ctx.baseConfig.baseURL)?.origin === 'https://api.groq.com'

  return {
    providerId: 'openai-compatible',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      ...commonOptions,
      name: ctx.actualProvider.id,
      includeUsage: resolveEndpointDialect(ctx.actualProvider, ctx.endpointType).streamOptions,
      ...(isDirectGroqChat && { transformRequestBody: stripGroqReasoningHistory })
    }
  }
}

function buildGenericProviderConfig(ctx: BuilderContext): ProviderConfig {
  const commonOptions = buildCommonOptions(ctx)

  return {
    providerId: ctx.aiSdkProviderId,
    endpoint: ctx.endpoint,
    providerSettings: { ...ctx.baseConfig, ...commonOptions }
  }
}

/**
 * `createOpenResponses` takes a full POST endpoint URL and a `name` that sets both the
 * providerOptions namespace and the model's `provider` string. `name: 'openai'` keeps
 * wire options under `providerOptions.openai` and lets tool-factory resolution fall
 * back to the OpenAI extension — matching the `@ai-sdk/openai` behavior it replaces.
 */
function buildOpenResponsesConfig(ctx: BuilderContext): ProviderConfig<'open-responses'> {
  return {
    providerId: 'open-responses',
    endpoint: ctx.endpoint,
    providerSettings: {
      url: `${ctx.baseConfig.baseURL.replace(/\/+$/, '')}/responses`,
      name: 'openai',
      apiKey: ctx.baseConfig.apiKey,
      headers: {
        ...getProviderAppHeaders(ctx.actualProvider),
        ...getExtraHeaders(ctx.actualProvider),
        // Parity with buildCommonOptions' 'openai' branch — these providers received it before.
        'X-Api-Key': ctx.baseConfig.apiKey
      }
    }
  }
}

function buildEndpointBaseURLs(provider: Provider): Partial<Record<EndpointType, string>> {
  const entries = Object.entries(provider.endpointConfigs ?? {}).flatMap(([endpointType, config]) => {
    if (!config?.baseUrl) return []
    return [
      [endpointType, resolveRoutedBaseUrl(config.baseUrl, provider, endpointType as EndpointType).baseURL] as const
    ]
  })
  return Object.fromEntries(entries)
}

function buildAiHubMixConfig(ctx: BuilderContext): ProviderConfig<'aihubmix'> {
  return {
    providerId: 'aihubmix',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      endpointBaseURLs: buildEndpointBaseURLs(ctx.actualProvider),
      headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
    }
  }
}

function buildDmxapiConfig(ctx: BuilderContext): ProviderConfig<'dmxapi'> {
  return {
    providerId: 'dmxapi',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      endpointBaseURLs: buildEndpointBaseURLs(ctx.actualProvider),
      headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
    }
  }
}

function buildDashScopeConfig(ctx: BuilderContext): ProviderConfig<'dashscope'> {
  return {
    providerId: 'dashscope',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      ...(isGenerateImageModel(ctx.model) && {
        imageBaseURL: deriveImageBaseURL(ctx.actualProvider)
      }),
      headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) },
      includeUsage: resolveEndpointDialect(ctx.actualProvider, ctx.endpointType).streamOptions
    }
  }
}

/**
 * NewAPI multiplexes every protocol over ONE host, so the version segment belongs to the ROUTE, not
 * the host: `/v1` for chat / responses / messages (the Anthropic SDK appends `/messages` to it) and
 * `/v1beta` for Gemini. Whatever version the user typed is therefore dropped and re-derived per
 * endpoint — otherwise a `/v1beta` host reaches chat as `/v1beta/chat/completions` (404) and a `/v1`
 * host reaches Gemini without its `/v1beta`. A `#`-terminated host still opts out entirely.
 */
function formatNewApiBaseURL(baseURL: string, endpointType: EndpointType | undefined): string {
  const host = withoutTrailingApiVersion(baseURL)
  return endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    ? formatApiHost(host, true, 'v1beta')
    : formatApiHost(host, true)
}

function buildNewApiConfig(ctx: BuilderContext): ProviderConfig<'newapi'> {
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
      headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
    }
  }
}

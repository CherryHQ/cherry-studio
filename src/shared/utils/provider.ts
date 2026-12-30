import {
  hasServerToolDeclarations,
  isServerToolModelEligible as isRegistryServerToolModelEligible,
  isWebSearchEffortUnsupported,
  matchVendor,
  normalizeModelId,
  SERVER_TOOL,
  SERVER_TOOL_MODEL_SCOPE,
  type ServerTool,
  type ServerToolConfig,
  supportsServerToolFunctionMixing
} from '@cherrystudio/provider-registry'
import { CHERRYAI_PROVIDER_ID, isManagedCherryProviderId } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'
import type { EndpointDialect, Provider } from '@shared/data/types/provider'

import { getLowerBaseModelName, getRawModelId, isFunctionCallingModel, isGeminiModel, isNonChatModel } from './model'
import { getProviderHostTopology } from './providerTopology'

// Azure/Vertex/Bedrock reuse other vendors' endpoint protocols, so authType
// is the only reliable discriminator (seeded skeletons may lack a distinct
// defaultChatEndpoint). See presetProviderSeeder.ts.
export function isVertexProvider(provider: Provider): boolean {
  return provider.authType === 'iam-gcp'
}

export function isAzureOpenAIProvider(provider: Provider): boolean {
  return provider.authType === 'iam-azure'
}

export function isAwsBedrockProvider(provider: Provider): boolean {
  return provider.authType === 'iam-aws' || provider.authType === 'api-key-aws'
}

export function isOllamaProvider(provider: Pick<Provider, 'id' | 'presetProviderId' | 'defaultChatEndpoint'>): boolean {
  return (
    provider.id === 'ollama' ||
    provider.presetProviderId === 'ollama' ||
    provider.defaultChatEndpoint === ENDPOINT_TYPE.OLLAMA_CHAT
  )
}

/**
 * Ollama's local server does not validate credentials, but the SDKs backing
 * Claude Code and OpenCode still require a non-empty auth token string — used
 * as a stand-in wherever an Ollama provider has no configured API key.
 */
export const OLLAMA_PLACEHOLDER_AUTH_TOKEN = 'ollama'

// `&& !iam-gcp` excludes Vertex, which the seeder gives the same
// google-generate-content endpoint as Gemini.
export function isGeminiProvider(provider: Provider): boolean {
  return (
    (provider.id === 'google' ||
      provider.id === 'gemini' ||
      provider.presetProviderId === 'gemini' ||
      provider.defaultChatEndpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) &&
    provider.authType !== 'iam-gcp'
  )
}

export function isAnthropicProvider(provider: Provider): boolean {
  return (
    provider.presetProviderId === 'anthropic' ||
    provider.id === 'anthropic' ||
    provider.defaultChatEndpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  )
}

export function isOpenAIProvider(provider: Provider): boolean {
  return provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES
}

export function isOpenAIChatProvider(provider: Provider): boolean {
  return provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
}

export function isOpenAIResponsesProvider(provider: Provider): boolean {
  return provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES
}

export function isOpenAICompatibleProvider(provider: Provider): boolean {
  return (
    provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS ||
    provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES ||
    provider.presetProviderId === 'new-api' ||
    provider.presetProviderId === 'mistral'
  )
}

export function isPerplexityProvider(provider: Provider): boolean {
  return provider.id === 'perplexity' || provider.presetProviderId === 'perplexity'
}

export function isCherryAIProvider(provider: Provider): boolean {
  return isManagedCherryProviderId(provider.id) || provider.presetProviderId === CHERRYAI_PROVIDER_ID
}

export function isNewApiProvider(provider: Provider): boolean {
  return matchesPreset(provider, 'new-api') || matchesPreset(provider, 'cherryin') || matchesPreset(provider, 'aionly')
}

export function isAIGatewayProvider(provider: Provider): boolean {
  return provider.presetProviderId === 'gateway' || provider.id === 'gateway'
}

export function isGeminiWebSearchProvider(provider: Provider): boolean {
  return isGeminiProvider(provider) || isVertexProvider(provider)
}

/**
 * Whether this host injects Google's NATIVE web tools for a Gemini model — the thing pre-3 Gemini
 * refuses to mix with function declarations. Direct Gemini/Vertex do; so do the gateways whose models
 * carry a `<host>.google` provider segment (cherryin, aihubmix, new-api), because
 * `resolveToolCapability`'s aggregator fallback lands on the same google factory. Their declarations
 * are exactly the ones narrowed to the `gemini` vendor, so read that instead of the host id — keying
 * the guard to the host let those gateways ship native tools alongside function tools.
 * Hosts that serve Gemini through their own search (OpenRouter's `plugins`) declare no gemini vendor
 * and stay out: nothing native is injected, so there is no conflict to avoid.
 */
function servesGeminiNativeWebTools(provider: Provider): boolean {
  if (isGeminiWebSearchProvider(provider)) return true
  return (provider.serverTools ?? []).some((tool) => tool.vendors?.includes('gemini'))
}

export function isSystemProvider(provider: Provider): boolean {
  return provider.presetProviderId != null
}

type ProviderIdentity = { id: string; presetProviderId?: string | null }

export function matchesPreset(provider: ProviderIdentity, presetId: string): boolean {
  return provider.id === presetId || provider.presetProviderId === presetId
}

// Jev Router supports chat, but these IDs require the Decisions API (#20806).
const EXCLUDED_OPENROUTER_DECISION_MODEL_IDS = new Set(['typesafe/jev-1.13', '~typesafe/jev-latest'])

export function isSupportedOpenRouterChatModel(provider: ProviderIdentity, modelId: string): boolean {
  return !matchesPreset(provider, 'openrouter') || !EXCLUDED_OPENROUTER_DECISION_MODEL_IDS.has(modelId.toLowerCase())
}

/**
 * Canonical preset providers are seeded built-ins whose runtime ID equals the
 * linked preset ID. Preset-derived user providers remain user-manageable.
 */
export function canManageProvider(provider: Provider): boolean {
  return provider.presetProviderId == null || provider.presetProviderId !== provider.id
}

/**
 * Providers whose API key is obtained via a hosted OAuth "get key" flow (the
 * `OauthButton`), keyed by runtime id. Single source of truth: `OauthButton`
 * supplies one handler per id (a missing handler is a compile error there), and
 * `isProviderSupportAuth` gates whether the button renders.
 */
export const API_KEY_OAUTH_PROVIDER_IDS = ['302ai', 'aihubmix', 'ppio', 'aionly', 'tokendance'] as const

export function isProviderSupportAuth(provider: Pick<Provider, 'id'>): boolean {
  return (API_KEY_OAUTH_PROVIDER_IDS as readonly string[]).includes(provider.id)
}

/**
 * Login-based providers authenticate via a sign-in flow (CLI login / hosted
 * OAuth) and accept no user API key, so the generic API-key/host UI is
 * suppressed and their sign-in panel renders through the provider registry
 * instead. Derived from the provider's `authMethods` (registry capability):
 * login-based ⇔ it declares methods and none is `'api-key'`. Absent ⇒ default
 * `['api-key']` ⇒ not login-based. CherryIN declares `['api-key', 'oauth']`, so
 * it is *not* login-based — its key inputs stay alongside the OAuth panel.
 */
export function isLoginBasedProvider(provider: Pick<Provider, 'authMethods'>): boolean {
  const methods = provider.authMethods
  return methods !== undefined && methods.length > 0 && !methods.includes('api-key')
}

/**
 * External-CLI providers (e.g. Claude Code) reuse a CLI's own stored login and
 * hold no app-side credential, so they cannot serve a normal chat/generation
 * request: they are surfaced only to agent pickers (hidden from chat selectors,
 * rejected as a topic-naming model). Capability-derived from `authMethods`, not
 * keyed to a specific provider id, so a second such provider is covered for free.
 */
export function isExternalCliProvider(provider: Pick<Provider, 'authMethods'>): boolean {
  return provider.authMethods?.includes('external-cli') ?? false
}

/**
 * Agent-only providers are surfaced only to Agent pickers / runtimes — never to
 * general chat selectors or the public gateway catalog. External-CLI providers have
 * no app-side credential, so their models cannot be used outside their Agent runtime.
 */
export function isAgentOnlyProvider(provider: Pick<Provider, 'authMethods'>): boolean {
  return isExternalCliProvider(provider)
}

export function isAnthropicSupportedProvider(provider: Provider): boolean {
  return getProviderHostTopology(provider).hasAnthropicEndpoint
}

/** Effective Fast support belongs to the provider-model pair, not either side alone. */
export function isSupportFastMode(
  provider: Pick<Provider, 'fastMode'>,
  model: Pick<Model, 'supportsFastMode'>
): provider is Pick<Provider, 'fastMode'> & { fastMode: NonNullable<Provider['fastMode']> } {
  return provider.fastMode !== undefined && model.supportsFastMode === true
}

/**
 * The dialect this host speaks on one endpoint. Declared per endpoint because
 * the same provider may expose chat-completions and Responses with different
 * compatibility behavior.
 */
export function resolveEndpointDialect(
  provider: Pick<Provider, 'endpointConfigs'>,
  endpointType: EndpointType | undefined
): Required<EndpointDialect> {
  const declared = endpointType ? provider.endpointConfigs?.[endpointType]?.dialect : undefined
  return {
    streamOptions: declared?.streamOptions ?? true,
    developerRole: declared?.developerRole ?? false,
    reasoningSummary: declared?.reasoningSummary ?? false,
    imageEditDialect: declared?.imageEditDialect ?? 'openai-multipart'
  }
}

/**
 * Image-edit request body dialect for `/images/edits`.
 * Reads the `OPENAI_IMAGE_EDIT` endpoint's dialect; every other endpoint falls
 * back to OpenAI multipart. Centralizes the default so `AiService` and UI
 * cannot disagree on it.
 */
export function resolveImageEditDialect(
  provider: Pick<Provider, 'endpointConfigs'>
): 'openai-multipart' | 'json-images' {
  return provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]?.dialect?.imageEditDialect ?? 'openai-multipart'
}

/**
 * Presets whose image generation never reaches the direct `openai-compatible`
 * SDK path the JSON dialect is patched onto:
 * - always-job transports (`imageTransportRegistry` registers
 *   `supports: () => true` for these), so `AiService.generateImage` returns
 *   via `generateImageViaJob` before the dialect is ever read;
 * - image-extension presets silicon/doubao, whose image models main resolves
 *   to their own extension `providerId` (`IMAGE_EXTENSION_PRESETS` in
 *   `provider/config.ts`), so `sdkConfig.providerId` is never
 *   `openai-compatible` for an image-capable model.
 *
 * DMXAPI is intentionally absent: its transport is per-model, so other
 * models still take the SDK path.
 */
const JSON_IMAGE_EDIT_UNREACHABLE_PRESETS = [
  'ppio',
  'dashscope',
  'qwencloud',
  'modelscope',
  'tokenhub',
  'comfyui',
  'silicon',
  'doubao'
] as const

/**
 * Whether the JSON image-edit dialect can take effect for this provider.
 * `AiService` only activates it on the direct `openai-compatible` SDK path;
 * a missing adapter family falls back to `openai-compatible` in main-process
 * endpoint resolution, while an explicit non-compatible family (built-in
 * OpenAI's `openai`, `newapi`, …) silently ignores the setting. Job-transport
 * and image-extension presets never reach the SDK path at all.
 */
export function supportsJsonImageEditDialect(
  provider: Pick<Provider, 'endpointConfigs' | 'id' | 'presetProviderId' | 'defaultChatEndpoint'>
): boolean {
  if (JSON_IMAGE_EDIT_UNREACHABLE_PRESETS.some((presetId) => matchesPreset(provider, presetId))) return false
  const configs = provider.endpointConfigs
  const editFamily = configs?.[ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]?.adapterFamily
  if (editFamily) return editFamily === 'openai-compatible'
  // No edit-endpoint family declared: edits resolve through the provider's
  // image-generation endpoint family when one is declared (e.g. OpenRouter's
  // bespoke `openrouter` adapter), which keeps the resolved SDK provider off
  // the `openai-compatible` path the JSON model requires.
  const generationFamily = configs?.[ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]?.adapterFamily
  if (generationFamily) return generationFamily === 'openai-compatible'
  // An image endpoint configured without a family (a custom relay's baseUrl,
  // or the persisted dialect override itself) falls back to openai-compatible
  // in main-process resolution — that path can honor the dialect.
  if (configs?.[ENDPOINT_TYPE.OPENAI_IMAGE_EDIT] || configs?.[ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]) return true
  // No image endpoint at all: image calls resolve through the provider's
  // default endpoint, so a declared non-compatible family there (built-in
  // Gemini's `google`, Vertex, …) keeps the SDK provider off the JSON path
  // just as an explicit image family would.
  const defaultFamily = provider.defaultChatEndpoint
    ? configs?.[provider.defaultChatEndpoint]?.adapterFamily
    : undefined
  return !defaultFamily || defaultFamily === 'openai-compatible'
}

// These hosted SKUs search through Responses or Anthropic, never Chat enable_search.
// Keep their vendor wire spellings when catalog normalization collapses aliases.
export const DASHSCOPE_HOSTED_WEB_SEARCH_MODELS = [
  { canonicalId: 'glm-5-2', wireIds: ['glm-5.2'] },
  { canonicalId: 'kimi-k3', wireIds: ['kimi-k3', 'kimi/kimi-k3'] }
] as const

/** Whether the host serves this tool for the model's vendor family (declaration `vendors` narrowing). */
function serverToolServesModelVendor(tool: ServerToolConfig, model: Model): boolean {
  if (!tool.vendors?.length) return true
  // VENDOR_PATTERNS are anchored and assume a namespace-stripped id: a gateway's
  // `google/gemini-3-pro-preview` matches nothing, silently withholding the tool from
  // every namespaced model whose vendor slug differs from its namespace.
  const vendor = matchVendor(getLowerBaseModelName(getRawModelId(model)))
  return vendor !== undefined && tool.vendors.includes(vendor)
}

/** Whether the host serves this tool over the effective endpoint protocol. */
function serverToolServesEndpoint(tool: ServerToolConfig, endpointType: EndpointType | undefined): boolean {
  if (!tool.endpointTypes?.length) return true
  return endpointType !== undefined && tool.endpointTypes.includes(endpointType)
}

function resolveServerToolEndpoint(
  model: Model,
  provider: Pick<Provider, 'defaultChatEndpoint'>,
  endpointType: EndpointType | undefined
): EndpointType | undefined {
  return endpointType ?? model.endpointTypes?.[0] ?? provider.defaultChatEndpoint
}

/** Model-side eligibility for a provider-native tool, compiled from the serving provider declaration. */
export function isServerToolModelEligible(
  model: Model,
  provider: Pick<Provider, 'id' | 'presetProviderId'>,
  tool: ServerTool,
  endpointType?: EndpointType
): boolean {
  if (isNonChatModel(model)) return false

  const rawId = getRawModelId(model)
  // Prefer the runtime id when it owns generated declarations (e.g. zai
  // keeps its own GLM list while grouping under its preset zhipu);
  // otherwise fall back to the preset so user-copied providers without
  // their own entry still resolve through their preset's list.
  if (isRegistryServerToolModelEligible(rawId, provider.id, tool, endpointType)) return true
  if (hasServerToolDeclarations(provider.id, tool)) return false
  return isRegistryServerToolModelEligible(rawId, provider.presetProviderId ?? provider.id, tool, endpointType)
}

/**
 * Effective built-in web-search availability for one provider-model pair over one endpoint.
 * A provider may declare the tool several times to split its serving scope by model line ×
 * endpoint; eligibility then needs BOTH on the same declaration, so `undefined` (no such tool
 * declaration) and "declared but not on this endpoint" both read as unavailable.
 */
export function isBuiltinWebSearchAvailable(
  model: Model,
  provider: Pick<Provider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>,
  endpointType?: EndpointType
): boolean {
  return isBuiltinServerToolAvailable(model, provider, SERVER_TOOL.WEB_SEARCH, endpointType)
}

/** Effective provider-native URL-fetch availability for one provider-model pair. */
export function isBuiltinWebFetchAvailable(
  model: Model,
  provider: Pick<Provider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>,
  endpointType?: EndpointType
): boolean {
  return isBuiltinServerToolAvailable(model, provider, SERVER_TOOL.URL_CONTEXT, endpointType)
}

function isBuiltinServerToolAvailable(
  model: Model,
  provider: Pick<Provider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>,
  toolId: ServerTool,
  endpointType?: EndpointType
): boolean {
  const endpoint = resolveServerToolEndpoint(model, provider, endpointType)
  const declarations =
    provider.serverTools?.filter(
      (tool) =>
        tool.id === toolId && serverToolServesModelVendor(tool, model) && serverToolServesEndpoint(tool, endpoint)
    ) ?? []
  if (declarations.length === 0) return false
  if (isNonChatModel(model)) return false

  if (
    endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
    (matchesPreset(provider, 'dashscope') || matchesPreset(provider, 'qwencloud'))
  ) {
    const rawId = getRawModelId(model)
    const canonicalId = normalizeModelId(rawId)
    // Catalog normalization collapses dated aliases; these tools are documented only for the named SKUs.
    if (canonicalId === 'deepseek-v4-1-flash' && rawId !== 'deepseek-v4.1-flash-1017') return false
    if (canonicalId === 'deepseek-v4-flash' && rawId !== 'deepseek-v4-flash-0731') return false
  }

  if (toolId === SERVER_TOOL.WEB_SEARCH && matchesPreset(provider, 'dashscope')) {
    const rawId = getRawModelId(model)
    const hostedModel = DASHSCOPE_HOSTED_WEB_SEARCH_MODELS.find((row) => row.canonicalId === normalizeModelId(rawId))
    if (
      hostedModel &&
      ((endpoint !== ENDPOINT_TYPE.OPENAI_RESPONSES && endpoint !== ENDPOINT_TYPE.ANTHROPIC_MESSAGES) ||
        !hostedModel.wireIds.some((wireId) => wireId === rawId))
    ) {
      return false
    }
  }

  if (declarations.some((d) => d.modelScope === SERVER_TOOL_MODEL_SCOPE.ALL_CHAT_MODELS)) {
    return true
  }

  return isServerToolModelEligible(model, provider, toolId, endpoint)
}

export type WebToolRoute = 'client' | 'server' | 'none'

/** Why an enabled web capability resolved to 'none' — codes only, UI maps them to copy. */
export type WebToolUnavailableReason =
  | 'no-backend'
  | 'model-unsupported'
  | 'gemini-function-tool-conflict'
  | 'openai-minimal-reasoning'

export interface WebToolRoutes {
  webSearch: WebToolRoute
  webFetch: WebToolRoute
  reasons?: Partial<Record<'webSearch' | 'webFetch', WebToolUnavailableReason>>
}

/**
 * Route search and fetch independently through their preferred side and then
 * the available fallback. Pre-3 Gemini is the exception: when that would mix
 * Google-native and function tools, the side covering more capabilities wins.
 */
export function resolveWebToolRoutes(
  model: Model,
  provider: Provider | undefined,
  options: {
    webSearchEnabled: boolean
    clientSearchAvailable: boolean
    clientFetchAvailable: boolean
    modelToolsPreferred: boolean
    /** Non-web function tools expected on the request (MCP/KB/attachments/…); predictive in the renderer. */
    hasFunctionToolSignals?: boolean
    /** Effective reasoning effort selection for the request. */
    reasoningEffort?: string
    /** Effective endpoint protocol selected for this request. */
    endpointType?: EndpointType
  }
): WebToolRoutes {
  const supportsClientTools = isFunctionCallingModel(model)
  const clientSearchAvailable = options.webSearchEnabled && supportsClientTools && options.clientSearchAvailable
  const clientFetchAvailable = options.webSearchEnabled && supportsClientTools && options.clientFetchAvailable
  const serverSearchEligible =
    options.webSearchEnabled && provider ? isBuiltinWebSearchAvailable(model, provider, options.endpointType) : false
  const serverFetchEligible =
    options.webSearchEnabled && provider ? isBuiltinWebFetchAvailable(model, provider, options.endpointType) : false

  const googleFunctionToolMixingUnsupported =
    supportsClientTools &&
    provider !== undefined &&
    servesGeminiNativeWebTools(provider) &&
    isGeminiModel(model) &&
    !supportsServerToolFunctionMixing(getRawModelId(model))
  const googleToolConflict = options.hasFunctionToolSignals === true && googleFunctionToolMixingUnsupported
  const openaiMinimalConflict =
    options.reasoningEffort !== undefined &&
    provider !== undefined &&
    (isOpenAIProvider(provider) || isOpenAIChatProvider(provider) || isAzureOpenAIProvider(provider)) &&
    isWebSearchEffortUnsupported(getRawModelId(model), options.reasoningEffort)

  const serverSearchAvailable = serverSearchEligible && !googleToolConflict && !openaiMinimalConflict
  const serverFetchAvailable = serverFetchEligible && !googleToolConflict

  const selectRoute = (clientAvailable: boolean, serverAvailable: boolean): WebToolRoute => {
    if (options.modelToolsPreferred) {
      return serverAvailable ? 'server' : clientAvailable ? 'client' : 'none'
    }
    return clientAvailable ? 'client' : serverAvailable ? 'server' : 'none'
  }

  let webSearch = selectRoute(clientSearchAvailable, serverSearchAvailable)
  let webFetch = selectRoute(clientFetchAvailable, serverFetchAvailable)
  let coordinatedGoogleConflict = false

  // Qwen's Anthropic web_fetch requires native web_search in the same request.
  if (
    webFetch === 'server' &&
    provider &&
    resolveServerToolEndpoint(model, provider, options.endpointType) === ENDPOINT_TYPE.ANTHROPIC_MESSAGES &&
    (matchesPreset(provider, 'dashscope') || matchesPreset(provider, 'qwencloud'))
  ) {
    if (serverSearchAvailable) webSearch = 'server'
    else webFetch = clientFetchAvailable ? 'client' : 'none'
  }

  if (
    googleFunctionToolMixingUnsupported &&
    ((webSearch === 'server' && webFetch === 'client') || (webSearch === 'client' && webFetch === 'server'))
  ) {
    coordinatedGoogleConflict = true
    const clientCoverage = Number(clientSearchAvailable) + Number(clientFetchAvailable)
    const serverCoverage = Number(serverSearchAvailable) + Number(serverFetchAvailable)
    const selectedSide: Exclude<WebToolRoute, 'none'> =
      clientCoverage === serverCoverage
        ? options.modelToolsPreferred
          ? 'server'
          : 'client'
        : clientCoverage > serverCoverage
          ? 'client'
          : 'server'

    webSearch = selectedSide === 'client' ? (clientSearchAvailable ? 'client' : 'none') : 'server'
    if (selectedSide === 'server' && !serverSearchAvailable) webSearch = 'none'
    webFetch = selectedSide === 'client' ? (clientFetchAvailable ? 'client' : 'none') : 'server'
    if (selectedSide === 'server' && !serverFetchAvailable) webFetch = 'none'
  }

  const reasons: NonNullable<WebToolRoutes['reasons']> = {}
  if (webSearch === 'none') {
    reasons.webSearch =
      (serverSearchEligible && googleToolConflict) ||
      (coordinatedGoogleConflict && (serverSearchAvailable || clientSearchAvailable))
        ? 'gemini-function-tool-conflict'
        : serverSearchEligible && openaiMinimalConflict
          ? 'openai-minimal-reasoning'
          : options.clientSearchAvailable && !supportsClientTools
            ? 'model-unsupported'
            : 'no-backend'
  }
  if (webFetch === 'none') {
    reasons.webFetch =
      (serverFetchEligible && googleToolConflict) ||
      (coordinatedGoogleConflict && (serverFetchAvailable || clientFetchAvailable))
        ? 'gemini-function-tool-conflict'
        : options.clientFetchAvailable && !supportsClientTools
          ? 'model-unsupported'
          : 'no-backend'
  }

  return { webSearch, webFetch, ...(Object.keys(reasons).length > 0 ? { reasons } : {}) }
}

/**
 * Final request-time amendment to the routes, once the resolved ToolSet is
 * known: pre-3 Gemini rejects requests mixing its native tools with function
 * tools, so surviving server routes are withdrawn. Normally the conflict is
 * already predicted by `resolveWebToolRoutes` (which prefers falling back to
 * the client side); this is the exact safety net for under-predicted signals.
 * The amended routes are the single source of truth on the request scope.
 */
export function finalizeWebToolRoutes(
  routes: WebToolRoutes,
  model: Model,
  provider: Provider,
  hasFunctionTools: boolean
): WebToolRoutes {
  if (!hasFunctionTools || !isGeminiModel(model) || supportsServerToolFunctionMixing(getRawModelId(model))) {
    return routes
  }

  let next = routes
  if (next.webFetch === 'server') {
    next = { ...next, webFetch: 'none', reasons: { ...next.reasons, webFetch: 'gemini-function-tool-conflict' } }
  }
  // Search only conflicts when the injected tool is Google's own — gemini/vertex directly, plus the
  // gateways that resolve the same google factory. OpenRouter serves gemini models with its own
  // search, which tolerates function tools.
  if (next.webSearch === 'server' && servesGeminiNativeWebTools(provider)) {
    next = { ...next, webSearch: 'none', reasons: { ...next.reasons, webSearch: 'gemini-function-tool-conflict' } }
  }
  return next
}

const NOT_SUPPORT_QWEN3_ENABLE_THINKING_PROVIDERS = ['ollama', 'lmstudio', 'nvidia', 'gpustack'] as const

export function isSupportEnableThinkingProvider(provider: Provider): boolean {
  return !NOT_SUPPORT_QWEN3_ENABLE_THINKING_PROVIDERS.some((id) => matchesPreset(provider, id))
}

export function hasApiKeys(provider: Provider): boolean {
  return provider.apiKeys.length > 0 && provider.apiKeys.some((k) => k.isEnabled)
}

export function getClaudeSupportedProviders<T extends Provider>(providers: T[]): T[] {
  return providers.filter(
    (p) =>
      isAnthropicProvider(p) ||
      isNewApiProvider(p) ||
      p.id === 'aihubmix' ||
      p.id === 'openrouter' ||
      isAzureOpenAIProvider(p)
  )
}

export function isSupportAnthropicPromptCacheProvider(provider: Provider): boolean {
  return (
    isAnthropicProvider(provider) ||
    isNewApiProvider(provider) ||
    isAIGatewayProvider(provider) ||
    provider.id === 'aihubmix' ||
    provider.id === 'openrouter' ||
    isAzureOpenAIProvider(provider)
  )
}

/**
 * Sanitize a provider display name for use in config file keys / launch args.
 * Shared by the renderer (writes CLI config files) and main (assembles the
 * matching launch command) — they must agree on the exact same output.
 */
export function sanitizeProviderName(name: string, fallback: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_\s.-]/g, '').replace(/\s+/g, '-')
  return sanitized || fallback
}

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

import { ENDPOINT_TYPE, type EndpointType, type RuntimeModel } from './model'
import {
  getLowerBaseModelName,
  getRawModelId,
  isFunctionCallingModel,
  isGeminiModel,
  isNonChatModel
} from './modelPredicates'
import type { EndpointDialect, RuntimeProvider } from './provider'

export function isVertexProvider(provider: Pick<RuntimeProvider, 'authType'>): boolean {
  return provider.authType === 'iam-gcp'
}

export function isAzureOpenAIProvider(provider: Pick<RuntimeProvider, 'authType'>): boolean {
  return provider.authType === 'iam-azure'
}

export function isAwsBedrockProvider(provider: Pick<RuntimeProvider, 'authType'>): boolean {
  return provider.authType === 'iam-aws' || provider.authType === 'api-key-aws'
}

export function isOllamaProvider(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint'>
): boolean {
  return (
    provider.id === 'ollama' ||
    provider.presetProviderId === 'ollama' ||
    provider.defaultChatEndpoint === ENDPOINT_TYPE.OLLAMA_CHAT
  )
}

export const OLLAMA_PLACEHOLDER_AUTH_TOKEN = 'ollama'

export function isGeminiProvider(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'authType'>
): boolean {
  return (
    (provider.id === 'google' ||
      provider.id === 'gemini' ||
      provider.presetProviderId === 'gemini' ||
      provider.defaultChatEndpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) &&
    provider.authType !== 'iam-gcp'
  )
}

export function isAnthropicProvider(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint'>
): boolean {
  return (
    provider.presetProviderId === 'anthropic' ||
    provider.id === 'anthropic' ||
    provider.defaultChatEndpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  )
}

export function isOpenAIProvider(provider: Pick<RuntimeProvider, 'defaultChatEndpoint'>): boolean {
  return provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES
}

export function isOpenAIChatProvider(provider: Pick<RuntimeProvider, 'defaultChatEndpoint'>): boolean {
  return provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
}

export function isOpenAIResponsesProvider(provider: Pick<RuntimeProvider, 'defaultChatEndpoint'>): boolean {
  return provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES
}

export function isOpenAICompatibleProvider(
  provider: Pick<RuntimeProvider, 'presetProviderId' | 'defaultChatEndpoint'>
): boolean {
  return (
    provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS ||
    provider.defaultChatEndpoint === ENDPOINT_TYPE.OPENAI_RESPONSES ||
    provider.presetProviderId === 'new-api' ||
    provider.presetProviderId === 'mistral'
  )
}

export function isPerplexityProvider(provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>): boolean {
  return provider.id === 'perplexity' || provider.presetProviderId === 'perplexity'
}

export function isNewApiProvider(provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>): boolean {
  return matchesPreset(provider, 'new-api') || matchesPreset(provider, 'cherryin') || matchesPreset(provider, 'aionly')
}

export function isAIGatewayProvider(provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>): boolean {
  return provider.presetProviderId === 'gateway' || provider.id === 'gateway'
}

export function isGeminiWebSearchProvider(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'authType'>
): boolean {
  return isGeminiProvider(provider) || isVertexProvider(provider)
}

function servesGeminiNativeWebTools(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'authType' | 'serverTools'>
): boolean {
  if (isGeminiWebSearchProvider(provider)) return true
  return (provider.serverTools ?? []).some((tool) => tool.vendors?.includes('gemini'))
}

export function isSystemProvider(provider: Pick<RuntimeProvider, 'presetProviderId'>): boolean {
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

export function canManageProvider(provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>): boolean {
  return provider.presetProviderId == null || provider.presetProviderId !== provider.id
}

export function isLoginBasedProvider(provider: Pick<RuntimeProvider, 'authMethods'>): boolean {
  const methods = provider.authMethods
  return methods !== undefined && methods.length > 0 && !methods.includes('api-key')
}

export function isExternalCliProvider(provider: Pick<RuntimeProvider, 'authMethods'>): boolean {
  return provider.authMethods?.includes('external-cli') ?? false
}

export function isAgentOnlyProvider(provider: Pick<RuntimeProvider, 'authMethods'>): boolean {
  return isExternalCliProvider(provider)
}

export function isSupportFastMode(
  provider: Pick<RuntimeProvider, 'fastMode'>,
  model: Pick<RuntimeModel, 'supportsFastMode'>
): provider is Pick<RuntimeProvider, 'fastMode'> & { fastMode: NonNullable<RuntimeProvider['fastMode']> } {
  return provider.fastMode !== undefined && model.supportsFastMode === true
}

export function resolveEndpointDialect(
  provider: Pick<RuntimeProvider, 'endpointConfigs'>,
  endpointType: EndpointType | undefined
): Required<EndpointDialect> {
  const declared = endpointType ? provider.endpointConfigs?.[endpointType]?.dialect : undefined
  return {
    streamOptions: declared?.streamOptions ?? true,
    developerRole: declared?.developerRole ?? false,
    reasoningSummary: declared?.reasoningSummary ?? false
  }
}

export const DASHSCOPE_HOSTED_WEB_SEARCH_MODELS = [
  { canonicalId: 'glm-5-2', wireIds: ['glm-5.2'] },
  { canonicalId: 'kimi-k3', wireIds: ['kimi-k3', 'kimi/kimi-k3'] }
] as const

type ServerToolModel = Pick<
  RuntimeModel,
  'id' | 'apiModelId' | 'capabilities' | 'inputModalities' | 'outputModalities' | 'endpointTypes' | 'supportsChat'
>

function serverToolServesModelVendor(tool: ServerToolConfig, model: Pick<RuntimeModel, 'id' | 'apiModelId'>): boolean {
  if (!tool.vendors?.length) return true
  const vendor = matchVendor(getLowerBaseModelName(getRawModelId(model)))
  return vendor !== undefined && tool.vendors.includes(vendor)
}

function serverToolServesEndpoint(tool: ServerToolConfig, endpointType: EndpointType | undefined): boolean {
  if (!tool.endpointTypes?.length) return true
  return endpointType !== undefined && tool.endpointTypes.includes(endpointType)
}

function resolveServerToolEndpoint(
  model: Pick<RuntimeModel, 'endpointTypes'>,
  provider: Pick<RuntimeProvider, 'defaultChatEndpoint'>,
  endpointType: EndpointType | undefined
): EndpointType | undefined {
  return endpointType ?? model.endpointTypes?.[0] ?? provider.defaultChatEndpoint
}

export function isServerToolModelEligible(
  model: ServerToolModel,
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>,
  tool: ServerTool,
  endpointType?: EndpointType
): boolean {
  if (isNonChatModel(model)) return false

  const rawId = getRawModelId(model)
  // Prefer the runtime id when it owns generated declarations; fall back to preset for user copies.
  if (isRegistryServerToolModelEligible(rawId, provider.id, tool, endpointType)) return true
  if (hasServerToolDeclarations(provider.id, tool)) return false
  return isRegistryServerToolModelEligible(rawId, provider.presetProviderId ?? provider.id, tool, endpointType)
}

export function isBuiltinWebSearchAvailable(
  model: ServerToolModel,
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>,
  endpointType?: EndpointType
): boolean {
  return isBuiltinServerToolAvailable(model, provider, SERVER_TOOL.WEB_SEARCH, endpointType)
}

export function isBuiltinWebFetchAvailable(
  model: ServerToolModel,
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>,
  endpointType?: EndpointType
): boolean {
  return isBuiltinServerToolAvailable(model, provider, SERVER_TOOL.URL_CONTEXT, endpointType)
}

function isBuiltinServerToolAvailable(
  model: ServerToolModel,
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'serverTools'>,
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

type WebToolRoutingProvider = Pick<
  RuntimeProvider,
  'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'authType' | 'serverTools'
>

export function resolveWebToolRoutes(
  model: ServerToolModel,
  provider: WebToolRoutingProvider | undefined,
  options: {
    webSearchEnabled: boolean
    clientSearchAvailable: boolean
    clientFetchAvailable: boolean
    modelToolsPreferred: boolean
    hasFunctionToolSignals?: boolean
    reasoningEffort?: string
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

export function finalizeWebToolRoutes(
  routes: WebToolRoutes,
  model: Pick<RuntimeModel, 'id' | 'apiModelId'>,
  provider: WebToolRoutingProvider,
  hasFunctionTools: boolean
): WebToolRoutes {
  if (!hasFunctionTools || !isGeminiModel(model) || supportsServerToolFunctionMixing(getRawModelId(model))) {
    return routes
  }

  let next = routes
  if (next.webFetch === 'server') {
    next = { ...next, webFetch: 'none', reasons: { ...next.reasons, webFetch: 'gemini-function-tool-conflict' } }
  }
  if (next.webSearch === 'server' && servesGeminiNativeWebTools(provider)) {
    next = { ...next, webSearch: 'none', reasons: { ...next.reasons, webSearch: 'gemini-function-tool-conflict' } }
  }
  return next
}

const NOT_SUPPORT_QWEN3_ENABLE_THINKING_PROVIDERS = ['ollama', 'lmstudio', 'nvidia', 'gpustack'] as const

export function isSupportEnableThinkingProvider(provider: ProviderIdentity): boolean {
  return !NOT_SUPPORT_QWEN3_ENABLE_THINKING_PROVIDERS.some((id) => matchesPreset(provider, id))
}

export function getClaudeSupportedProviders<
  T extends Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'authType'>
>(providers: T[]): T[] {
  return providers.filter(
    (p) =>
      isAnthropicProvider(p) ||
      isNewApiProvider(p) ||
      p.id === 'aihubmix' ||
      p.id === 'openrouter' ||
      isAzureOpenAIProvider(p)
  )
}

export function isSupportAnthropicPromptCacheProvider(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId' | 'defaultChatEndpoint' | 'authType'>
): boolean {
  return (
    isAnthropicProvider(provider) ||
    isNewApiProvider(provider) ||
    isAIGatewayProvider(provider) ||
    provider.id === 'aihubmix' ||
    provider.id === 'openrouter' ||
    isAzureOpenAIProvider(provider)
  )
}

export function sanitizeProviderName(name: string, fallback: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_\s.-]/g, '').replace(/\s+/g, '-')
  return sanitized || fallback
}

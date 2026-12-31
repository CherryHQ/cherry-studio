import { application } from '@application'
import { usesAnthropicMessagesSdk } from '@cherrystudio/model-runtime/route'
import {
  buildPortableGenericProviderConfig,
  formatPrivateKey,
  hasProviderConfig,
  type PortableBuilderContext,
  resolvePortableProviderConfig,
  resolveRoutedBaseUrl,
  type StringKeys,
  targetsCommandCodeProviderApi,
  withCommandCodeSessionHeader,
  wrapWireFetchPipeline
} from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import { providerRegistryService } from '@main/data/services/ProviderRegistryService'
import { providerService, type ResolvedProviderApiKey } from '@main/data/services/ProviderService'
import { t } from '@main/i18n'
import { copilotService } from '@main/services/CopilotService'
import { mergeHeaders } from '@main/utils/http'
import { CHERRYAI_PROVIDER_ID, isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import { GROK_CLI_PROVIDER_ID } from '@shared/data/presets/grokCli'
import { LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isSystemProvider, matchesPreset, resolveEndpointDialect } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { declaredUpstreamBodyLimit, upstreamBodyLimit } from '../messages/outboundMediaBudget'
import type { ProviderConfig } from '../types'
import { type AppProviderId, appProviderIds, type AppProviderSettingsMap } from '../types'
import { customFetch } from '../utils/customFetch'
import { withGzipRequestBody } from '../utils/gzipRequestBody'
import { createPromptProgressFetch, type PromptProgressSink } from '../utils/promptProgressFetch'
import { getBaseUrl, getExtraHeaders, getProviderAppHeaders, headersWithoutCredentials } from '../utils/provider'
import { withRequestBodyLimitGuard } from '../utils/requestBodyLimitGuard'
import { withResponsesSseNormalizer } from '../utils/responsesSseNormalizer'
import { generateSignature } from './cherryai'
import { buildCherryCloudProviderConfig, ModelUnavailableError } from './cherryCloud'
import {
  buildCodexRequestHeaders,
  CODEX_SKIP_WEBSOCKET,
  CODEX_TOPIC_HEADER,
  prepareCodexBody,
  resolveCodexSessionId
} from './codex'
import { getCodexClientVersion } from './codexClientVersion'
import { codexWebSocketPool } from './codexWebSocket'
import { COPILOT_DEFAULT_HEADERS } from './constants'
import type { ServingAuthMethod, ServingCredentialReceipt } from './credential'
import { normalizeComfyuiBaseUrl } from './custom/comfyui/comfyuiHttp'
import { resolveAiSdkProviderId, type ResolvedEndpoint, resolveEffectiveEndpoint, resolveWireModelId } from './endpoint'
import { buildGrokCliRequestHeaders, rewriteGrokCliResponsesBody } from './grokCli'
import { createLmStudioAnthropicFetch } from './lmstudio'
import { isVertexMaasModelId, normalizeVertexCredentials } from './vertex'

const wireFallbackLogger = loggerService.withContext('ReasoningParamFallback')

type BuilderContext = PortableBuilderContext<StringKeys<AppProviderSettingsMap>> & {
  actualProvider: Provider
  model: Model
  apiKeyOverride?: string
  utilityTask?: boolean
  routeOnly?: boolean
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

const configOptions = {
  isCanonicalProvider: (id: string) => providerRegistryService.isRegistryProvider(id),
  resolveExtraHeaders: (provider: unknown) => getExtraHeaders(provider as Provider)
}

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

export async function providerToAiSdkConfig(
  provider: Provider,
  model: Model,
  options?: ProviderToAiSdkConfigOptions
): Promise<ProviderConfig> {
  return (await resolveProviderAiSdkConfig(provider, model, options)).config
}

// Matches official CherryIN gateway hosts in providerBillingDefaults.ts; custom relays stay uncompressed.
const CHERRYIN_GZIP_HOSTS = new Set(['open.cherryin.net', 'open.cherryin.ai', 'open.cherryin.cc'])

function isOfficialCherryinRequest(input: RequestInfo | URL): boolean {
  const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const parsed = URL.parse(target)
  return parsed !== null && parsed.protocol === 'https:' && !parsed.port && CHERRYIN_GZIP_HOSTS.has(parsed.hostname)
}

export async function resolveProviderAiSdkConfig(
  provider: Provider,
  model: Model,
  options?: ProviderToAiSdkConfigOptions
): Promise<ResolvedProviderAiSdkConfig> {
  const { endpointType, baseUrl } = options?.resolvedEndpoint ?? resolveEffectiveEndpoint(provider, model)

  const aiSdkProviderId = appProviderIds[resolveAiSdkProviderId(provider, endpointType)]
  const { baseURL, endpoint } = resolveRoutedBaseUrl(baseUrl, provider, endpointType)

  const ctx: BuilderContext = {
    actualProvider: provider,
    model,
    resolvedBaseUrl: baseUrl,
    baseConfig: { baseURL, apiKey: '' },
    apiKeyOverride: options?.apiKeyOverride,
    utilityTask: options?.utilityTask,
    routeOnly: options?.routeOnly,
    endpointType,
    endpoint,
    aiSdkProviderId
  }

  // Desktop-host-specific builders (OAuth, IAM, local binaries, ComfyUI, LM Studio Anthropic).
  // All portable providers delegate directly to `@cherrystudio/model-runtime/runtime`'s
  // `resolvePortableProviderConfig()`.
  const desktopHostBuilders: ConfigBuilderEntry[] = [
    { match: (p) => matchesPreset(p, SystemProviderIds.copilot), build: withProviderAuth('oauth', buildCopilotConfig) },
    { match: (p) => p.id === OPENAI_CODEX_PROVIDER_ID, build: withProviderAuth('oauth', buildCodexConfig) },
    { match: (p) => p.id === GROK_CLI_PROVIDER_ID, build: withProviderAuth('oauth', buildGrokCliConfig) },
    {
      match: (p) => isManagedCherryCloudModel(p.id),
      build: withoutCredential((c) => buildCherryCloudProviderConfig(c.endpointType, c.endpoint, c.model.id))
    },
    { match: (p) => p.id === CHERRYAI_PROVIDER_ID, build: withSelectedApiKey(buildCherryAIConfig) },
    {
      match: (p) => p.id === LOCAL_EMBEDDING_PROVIDER_ID,
      build: withoutCredential((c) => ({
        providerId: LOCAL_EMBEDDING_PROVIDER_ID,
        endpoint: c.endpoint,
        providerSettings: {}
      }))
    },
    // Local chat runs in the `inference.llm` utility process, so it has no endpoint either.
    {
      match: (p) => p.id === LOCAL_LLM_PROVIDER_ID,
      build: withoutCredential((c) => ({
        providerId: LOCAL_LLM_PROVIDER_ID,
        endpoint: c.endpoint,
        providerSettings: c.utilityTask ? { utilityTask: true } : {}
      }))
    },
    { match: (p) => matchesPreset(p, SystemProviderIds.comfyui), build: withSelectedApiKey(buildComfyuiConfig) },
    // LM Studio's Anthropic-compatible `/v1/messages` rejects requests without `max_tokens`.
    // Resolve the active context window from `/api/v1/models` and inject an 80% output budget.
    {
      match: (p, id) => id === 'anthropic' && matchesPreset(p, SystemProviderIds.lmstudio),
      build: withSelectedApiKey((c) => {
        const config = buildPortableGenericProviderConfig(c, configOptions) as ProviderConfig
        if (!c.routeOnly) {
          config.providerSettings.fetch = createLmStudioAnthropicFetch({
            baseUrl: c.resolvedBaseUrl,
            apiKey: c.baseConfig.apiKey,
            extraHeaders: getExtraHeaders(c.actualProvider),
            fallbackContextWindow: c.model.contextWindow,
            fetch: withRequestBodyLimitGuard(customFetch, upstreamBodyLimit(provider))
          })
        }
        return config
      })
    },
    { match: (_, id) => id === 'bedrock', build: buildBedrockConfig },
    {
      match: (_, id) => id === 'google-vertex' || id === 'google-vertex-anthropic',
      build: withProviderAuth('iam-gcp', buildVertexConfig)
    }
  ]

  const desktopBuilder = desktopHostBuilders.find((b) => b.match(provider, aiSdkProviderId))
  const resolved: ResolvedProviderConfigBuild = desktopBuilder
    ? await desktopBuilder.build(ctx)
    : await withSelectedApiKey(
        (c) =>
          resolvePortableProviderConfig(c, {
            ...configOptions,
            baseFetch: customFetch,
            enableDoubaoTrace:
              aiSdkProviderId === 'openai' &&
              matchesPreset(provider, SystemProviderIds.doubao) &&
              Boolean(application.get('PreferenceService').get('app.developer_mode.enabled')),
            wrapCherryinFetch: (base) => withGzipRequestBody(base, { shouldCompress: isOfficialCherryinRequest }),
            hasRegisteredProvider: hasProviderConfig
          }) as ProviderConfig
      )(ctx)

  const config =
    !resolved.config.conversationHeader && targetsCommandCodeProviderApi(ctx.baseConfig.baseURL)
      ? withCommandCodeSessionHeader(resolved.config)
      : resolved.config

  const bodyLimit = usesAnthropicMessagesSdk(config.providerId, {
    endpointType,
    sdkConfig: { modelId: resolveWireModelId(model, endpointType) }
  })
    ? upstreamBodyLimit(provider)
    : declaredUpstreamBodyLimit(provider)

  config.providerSettings.fetch = wrapWireFetchPipeline({
    providerId: config.providerId,
    modelId: model.apiModelId ?? model.id,
    endpointType,
    baseFetch: config.providerSettings.fetch ?? customFetch,
    bodyLimitBytes: bodyLimit,
    logger: wireFallbackLogger,
    ...(options?.promptProgressSink
      ? {
          wrapPromptProgress: (base) =>
            createPromptProgressFetch(base, options.promptProgressSink!, {
              autoInject: !isSystemProvider(provider) || provider.authOptional === true
            })
        }
      : {}),
    wrapResponsesSse: withResponsesSseNormalizer
  })

  return {
    config,
    credentialReceipt: resolved.credentialReceipt
  }
}

async function buildCopilotConfig(ctx: BuilderContext): Promise<ProviderConfig<'github-copilot-openai-compatible'>> {
  const storedHeaders = {}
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

function buildCodexConfig(ctx: BuilderContext): ProviderConfig<'openai'> {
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

function buildGrokCliConfig(ctx: BuilderContext): ProviderConfig<'openai'> {
  const rawBaseUrl =
    getBaseUrl(ctx.actualProvider, ENDPOINT_TYPE.OPENAI_RESPONSES) || 'https://cli-chat-proxy.grok.com/v1'
  const baseURL = rawBaseUrl.replace(/\/+$/, '')

  return {
    providerId: 'openai',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      baseURL,
      apiKey: 'grok-cli-oauth',
      headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) },
      fetch: buildGrokCliFetch()
    }
  }
}

function buildGrokCliFetch() {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let modelId = ''
    let body = init?.body
    if (typeof body === 'string') {
      try {
        const json = JSON.parse(body)
        modelId = typeof json.model === 'string' ? json.model : ''
        body = JSON.stringify(rewriteGrokCliResponsesBody(json))
      } catch {
        // Non-JSON body — leave untouched.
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

  if (!isAnthropic && isVertexMaasModelId(modelId)) {
    return {
      providerId: 'google-vertex-maas',
      endpoint: ctx.endpoint,
      providerSettings: {
        project,
        location,
        ...(ctx.baseConfig.baseURL && { baseURL: ctx.baseConfig.baseURL }),
        ...(creds && { googleCredentials: creds }),
        headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) }
      }
    } as ProviderConfig<'google-vertex-maas'>
  }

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

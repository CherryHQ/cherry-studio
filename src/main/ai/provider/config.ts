import { application } from '@application'
import { formatPrivateKey, hasProviderConfig, type StringKeys } from '@cherrystudio/ai-core/provider'
import {
  buildPortableAiHubMixConfig,
  buildPortableCherryinConfig,
  buildPortableCommonOptions,
  buildPortableDashScopeConfig,
  buildPortableDmxapiConfig,
  buildPortableGenericProviderConfig,
  buildPortableNewApiConfig,
  buildPortableOllamaConfig,
  buildPortableOpenAICompatibleConfig,
  buildPortableOpenCodeGoConfig,
  buildPortableOpenResponsesConfig,
  deriveImageBaseURL,
  formatAzureBaseURL,
  formatBaseURL,
  IMAGE_EXTENSION_PRESETS,
  isOfficialAzureOpenAIBaseURL,
  type PortableBuilderContext
} from '@cherrystudio/model-runtime/runtime'
import { providerRegistryService } from '@main/data/services/ProviderRegistryService'
import { providerService, type ResolvedProviderApiKey } from '@main/data/services/ProviderService'
import { t } from '@main/i18n'
import { copilotService } from '@main/services/CopilotService'
import { mergeHeaders } from '@main/utils/http'
import { CHERRYAI_PROVIDER_ID, isManagedCherryCloudModel } from '@shared/data/presets/cherryai'
import { OPENAI_CODEX_PROVIDER_ID } from '@shared/data/presets/codex'
import { GROK_CLI_PROVIDER_ID } from '@shared/data/presets/grokCli'
import { LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { isGenerateImageModel } from '@shared/utils/model'
import { isAzureOpenAIProvider, isOllamaProvider, matchesPreset, resolveEndpointDialect } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import type { ProviderConfig } from '../types'
import { type AppProviderId, appProviderIds, type AppProviderSettingsMap } from '../types'
import { customFetch } from '../utils/customFetch'
import {
  getBaseUrl,
  getExtraHeaders,
  getProviderAppHeaders,
  headersWithoutCredentials,
  routeToEndpoint
} from '../utils/provider'
import { normalizeArkResponsesResponse, stripArkUnsupportedIncludes } from './ark'
import { generateSignature } from './cherryai'
import { buildCherryCloudProviderConfig, ModelUnavailableError } from './cherryCloud'
import { buildCodexRequestHeaders, coerceCodexRequestBody } from './codex'
import { COPILOT_DEFAULT_HEADERS } from './constants'
import type { ServingAuthMethod, ServingCredentialReceipt } from './credential'
import { normalizeComfyuiBaseUrl } from './custom/comfyui/comfyuiHttp'
import { appendDashScopeWebExtractor } from './custom/dashscope/dashscopeWebExtractor'
import { dmxapiUsesCustomTransport } from './custom/dmxapi/dmxapiImageRouting'
import { resolveAiSdkProviderId, type ResolvedEndpoint, resolveEffectiveEndpoint } from './endpoint'
import { buildGrokCliRequestHeaders, rewriteGrokCliResponsesBody } from './grokCli'
import { transformLmStudioRequestBody } from './lmstudio'
import { isVertexMaasModelId, normalizeVertexCredentials } from './vertex'
import { transformZhipuRequestBody } from './zhipuWebSearch'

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
}

export interface ResolvedProviderAiSdkConfig {
  config: ProviderConfig
  credentialReceipt: ServingCredentialReceipt
}

const configOptions = {
  isCanonicalProvider: (id: string) => providerRegistryService.isRegistryProvider(id)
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

export async function resolveProviderAiSdkConfig(
  provider: Provider,
  model: Model,
  options?: ProviderToAiSdkConfigOptions
): Promise<ResolvedProviderAiSdkConfig> {
  const { endpointType, baseUrl } = options?.resolvedEndpoint ?? resolveEffectiveEndpoint(provider, model)

  const aiSdkProviderId = appProviderIds[resolveAiSdkProviderId(provider, endpointType)]

  const formattedBaseUrl = formatBaseURL(baseUrl, provider, endpointType)
  const { baseURL, endpoint } = routeToEndpoint(formattedBaseUrl)
  const imageExtensionPreset = IMAGE_EXTENSION_PRESETS.find((preset) => matchesPreset(provider, preset))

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

  const builders: ConfigBuilderEntry[] = [
    { match: (p) => p.id === SystemProviderIds.copilot, build: withProviderAuth('oauth', buildCopilotConfig) },
    {
      match: (p) => matchesPreset(p, SystemProviderIds.opencode),
      build: withSelectedApiKey((c) => buildPortableOpenCodeGoConfig(c, configOptions) as ProviderConfig)
    },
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
    {
      match: (p) => isOllamaProvider(p),
      build: withSelectedApiKey((c) => buildPortableOllamaConfig(c, configOptions))
    },
    { match: (p) => matchesPreset(p, SystemProviderIds.comfyui), build: withSelectedApiKey(buildComfyuiConfig) },
    { match: (p) => isAzureOpenAIProvider(p), build: withSelectedApiKey(buildAzureConfig) },
    {
      match: (p, id) => matchesPreset(p, SystemProviderIds.dashscope) && id === 'openai-compatible',
      build: withSelectedApiKey((c) => buildPortableDashScopeConfig(c, configOptions))
    },
    {
      match: (p, id) => id === 'openai-compatible' && matchesPreset(p, 'zhipu'),
      build: withSelectedApiKey((c) => {
        const config = buildPortableOpenAICompatibleConfig(c, configOptions)
        config.providerSettings.transformRequestBody = transformZhipuRequestBody
        return config
      })
    },
    {
      match: (p, id) => id === 'openai-compatible' && matchesPreset(p, SystemProviderIds.lmstudio),
      build: withSelectedApiKey((c) => {
        const config = buildPortableOpenAICompatibleConfig(c, configOptions)
        config.providerSettings.transformRequestBody = transformLmStudioRequestBody
        return config
      })
    },
    {
      match: (p, id) => id === 'openai-compatible' && matchesPreset(p, 'moonshot'),
      build: withSelectedApiKey((c) => ({
        providerId: 'moonshot',
        endpoint: c.endpoint,
        providerSettings: {
          ...c.baseConfig,
          ...buildPortableCommonOptions(c, configOptions),
          includeUsage: resolveEndpointDialect(c.actualProvider, c.endpointType).streamOptions
        }
      }))
    },
    {
      match: (p, id) => id === 'openai' && matchesPreset(p, SystemProviderIds.doubao),
      build: withSelectedApiKey((c) => {
        const config = buildPortableGenericProviderConfig(c, configOptions) as ProviderConfig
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
    {
      match: (p, id) => id === 'openai' && matchesPreset(p, SystemProviderIds.dashscope),
      build: withSelectedApiKey((c) => {
        const config = buildPortableGenericProviderConfig(c, configOptions) as ProviderConfig
        if (isGenerateImageModel(c.model)) {
          config.providerSettings = {
            ...config.providerSettings,
            imageBaseURL: deriveImageBaseURL(c.actualProvider)
          }
        }
        config.providerSettings.fetch = (input: RequestInfo | URL, init?: RequestInit) =>
          customFetch(input, { ...init, body: appendDashScopeWebExtractor(init?.body) })
        return config
      })
    },
    {
      match: (_, id) =>
        (id === 'openai-compatible' || imageExtensionPreset === SystemProviderIds.qwencloud) &&
        isGenerateImageModel(model) &&
        imageExtensionPreset !== undefined &&
        (imageExtensionPreset !== SystemProviderIds.dmxapi || dmxapiUsesCustomTransport(model.apiModelId ?? model.id)),
      build: withSelectedApiKey((c) => ({
        providerId: imageExtensionPreset!,
        endpoint: c.endpoint,
        providerSettings: {
          ...c.baseConfig,
          ...(imageExtensionPreset === SystemProviderIds.qwencloud && {
            imageBaseURL: deriveImageBaseURL(c.actualProvider)
          }),
          headers: { ...getProviderAppHeaders(c.actualProvider), ...getExtraHeaders(c.actualProvider) }
        }
      }))
    },
    {
      match: (_, id) => id === 'open-responses',
      build: withSelectedApiKey((c) => buildPortableOpenResponsesConfig(c, configOptions))
    },
    {
      match: (p, id) =>
        id === 'openai-compatible' &&
        isGenerateImageModel(model) &&
        matchesPreset(p, 'minimax') &&
        !model.endpointTypes?.includes(ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION),
      build: withSelectedApiKey((c) => ({
        providerId: 'minimax',
        endpoint: c.endpoint,
        providerSettings: {
          ...c.baseConfig,
          headers: { ...getProviderAppHeaders(c.actualProvider), ...getExtraHeaders(c.actualProvider) }
        }
      }))
    },
    { match: (_, id) => id === 'bedrock', build: buildBedrockConfig },
    {
      match: (_, id) => id === 'google-vertex' || id === 'google-vertex-anthropic',
      build: withProviderAuth('iam-gcp', buildVertexConfig)
    },
    {
      match: (p) => matchesPreset(p, SystemProviderIds.cherryin),
      build: withSelectedApiKey((c) => buildPortableCherryinConfig(c, configOptions) as ProviderConfig)
    },
    {
      match: (_, id) => id === 'newapi',
      build: withSelectedApiKey((c) => buildPortableNewApiConfig(c, configOptions))
    },
    {
      match: (_, id) => id === 'aihubmix',
      build: withSelectedApiKey((c) => buildPortableAiHubMixConfig(c, configOptions))
    },
    {
      match: (_, id) => id === 'dmxapi',
      build: withSelectedApiKey((c) => buildPortableDmxapiConfig(c, configOptions))
    }
  ]

  const builder = builders.find((b) => b.match(provider, aiSdkProviderId))
  let resolved: ResolvedProviderConfigBuild
  if (builder) {
    resolved = await builder.build(ctx)
  } else if (hasProviderConfig(aiSdkProviderId) && aiSdkProviderId !== 'openai-compatible') {
    resolved = await withSelectedApiKey((c) => buildPortableGenericProviderConfig(c, configOptions) as ProviderConfig)(
      ctx
    )
  } else {
    resolved = await withSelectedApiKey((c) => buildPortableOpenAICompatibleConfig(c, configOptions))(ctx)
  }

  const { config } = resolved
  config.providerSettings.fetch ??= customFetch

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

  return {
    providerId: 'openai',
    endpoint: ctx.endpoint,
    providerSettings: {
      ...ctx.baseConfig,
      baseURL,
      apiKey: 'codex-oauth',
      headers: { ...getProviderAppHeaders(ctx.actualProvider), ...getExtraHeaders(ctx.actualProvider) },
      fetch: buildCodexFetch()
    }
  }
}

function buildCodexFetch() {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    application.get('OAuthRuntimeService').authenticatedFetch(
      OPENAI_CODEX_PROVIDER_ID,
      (creds) => ({
        input,
        init: {
          ...init,
          headers: buildCodexRequestHeaders(init?.headers, {
            accessToken: creds.accessToken,
            accountId: creds.accountId ?? null
          }),
          body: coerceCodexRequestBody(init?.body)
        }
      }),
      customFetch,
      { notSignedInMessage: 'Not signed in to OpenAI Codex. Open the provider settings and sign in again.' }
    )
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
          if (phase !== 'signed-in') throw new ModelUnavailableError(t('chat.cherryai.sign_in_required'))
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
  const authConfig = providerService.getAuthConfig(ctx.actualProvider.id)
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
  const authConfig = providerService.getAuthConfig(ctx.actualProvider.id)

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

function buildAzureConfig(
  ctx: BuilderContext
): ProviderConfig<'azure'> | ProviderConfig<'azure-anthropic'> | ProviderConfig<'azure-responses'> {
  const modelId = ctx.model.apiModelId ?? ctx.model.id
  const endpointType = ctx.endpointType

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

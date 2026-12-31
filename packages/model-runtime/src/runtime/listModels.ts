import { APICallError } from '@ai-sdk/provider'
import {
  createJsonErrorResponseHandler,
  createJsonResponseHandler,
  type FetchFunction,
  getFromApi as aiSdkGetFromApi,
  postJsonToApi,
  zodSchema
} from '@ai-sdk/provider-utils'
import * as z from 'zod'

import { noopLogger, type RuntimeLogger } from '../host'
import {
  createUniqueModelId,
  ENDPOINT_TYPE,
  endpointImpliedCapability,
  type EndpointType,
  MODALITY,
  MODEL_CAPABILITY,
  type RuntimeModel,
  type RuntimeReasoning
} from '../types/model'
import { deriveModelGroupName } from '../types/modelPredicates'
import type { RuntimeProvider } from '../types/provider'
import {
  isAIGatewayProvider,
  isGeminiProvider,
  isNewApiProvider,
  isOllamaProvider,
  isSupportedOpenRouterChatModel,
  matchesPreset
} from '../types/providerPredicates'
import { SystemProviderIds } from '../types/systemProviderId'
import { formatApiHost, formatOllamaApiHost, withoutTrailingApiVersion, withoutTrailingSlash } from '../wire/apiUrl'
import { mergeHeaders } from '../wire/http'
import {
  AIHubMixModelsResponseSchema,
  AnthropicModelsResponseSchema,
  CommandCodeModelsResponseSchema,
  GeminiModelsResponseSchema,
  LMStudioModelsResponseSchema,
  NewApiModelsResponseSchema,
  OllamaShowResponseSchema,
  OllamaTagsResponseSchema,
  OmlxModelStatusResponseSchema,
  OpenAIModelsResponseSchema,
  PoeModelsResponseSchema,
  TogetherModelsResponseSchema,
  TokenDanceModelsResponseSchema,
  VercelGatewayModelsResponseSchema
} from './listModelsSchemas'
import { buildDefaultHeaders, getBaseUrl, getExtraHeaders, getProviderAppHeaders } from './providerHeaders'

export type PortableListedModel = Partial<RuntimeModel> & {
  group?: string
  ownedBy?: string
  description?: string
  supportsStreaming?: boolean
  isEnabled?: boolean
  isHidden?: boolean
}

export interface PortableListedModels<M = PortableListedModel> {
  models: M[]
  skippedModels?: string[]
  /** Live IDs intentionally excluded from listing must stay out of registry supplementation. */
  excludedModelIds?: string[]
}

export interface PortableModelFetcher<
  TProvider extends RuntimeProvider = RuntimeProvider,
  TModel extends PortableListedModel = PortableListedModel
> {
  id?: string
  match: (provider: TProvider) => boolean
  fetch: (
    provider: TProvider,
    signal?: AbortSignal,
    options?: { throwOnError?: boolean }
  ) => Promise<PortableListedModels<TModel>>
}

export interface PortableModelListHost<
  TProvider extends RuntimeProvider = RuntimeProvider,
  TModel extends PortableListedModel = PortableListedModel
> {
  readonly fetch?: FetchFunction
  readonly logger?: RuntimeLogger
  readonly perfNow?: () => number
  readonly getRotatedApiKey?: (providerId: string) => string
  readonly getDefaultHeaders?: (provider: TProvider) => Record<string, string>
  readonly getAppHeaders?: (provider: TProvider) => Record<string, string>
  readonly resolveProviderHeaders?: (provider: TProvider) => Record<string, string>
  readonly isCanonicalProvider?: (id: string) => boolean
  readonly resolveHuggingFaceRouterBaseUrl?: () => string | undefined
  readonly resolveRegistryModelEndpointTypes?: (provider: TProvider, modelId: string) => EndpointType[] | undefined
  readonly parseOpenRouterReasoning?: (raw: unknown) => { isReasoning: boolean; reasoning?: RuntimeReasoning }
  readonly extraFetchers?: readonly PortableModelFetcher<TProvider, TModel>[]
}

export function listing<M = PortableListedModel>(models: M[], excluded?: ReadonlySet<string>): PortableListedModels<M> {
  return excluded?.size ? { models, excludedModelIds: [...excluded] } : { models }
}

export function getListModelsErrorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

function getApiErrorStatusCode(error: unknown): number | undefined {
  return APICallError.isInstance(error) ? error.statusCode : undefined
}

function isOptionalEndpointNotImplemented(error: unknown): boolean {
  return getApiErrorStatusCode(error) === 404
}

export function recoverOptionalModelListFailure<T>(
  error: unknown,
  context: Record<string, string>,
  logger: RuntimeLogger = noopLogger
): { data: T[] } {
  const statusCode = getApiErrorStatusCode(error)
  logger.warn('Optional model list endpoint failed; continuing with primary models', {
    ...context,
    errorType: getListModelsErrorType(error),
    ...(statusCode !== undefined ? { statusCode } : {})
  })
  return { data: [] }
}

export function handleOptionalModelListFailure<T>(
  error: unknown,
  options: { throwOnError?: boolean } | undefined,
  context: Record<string, string>,
  logger: RuntimeLogger = noopLogger,
  canRecoverInStrictMode = false
): { data: T[] } {
  if (options?.throwOnError && !canRecoverInStrictMode) {
    throw error
  }
  return recoverOptionalModelListFailure<T>(error, context, logger)
}

export function warnSkippedOpenAIModelEntries(
  providerId: string,
  logger: RuntimeLogger,
  ...responses: Array<{ data: unknown[]; skippedModelCount?: number }>
): void {
  const skippedModelCount = responses.reduce((total, response) => total + (response.skippedModelCount ?? 0), 0)
  if (skippedModelCount > 0) {
    logger.warn('Skipped malformed OpenAI-compatible model entries', { providerId, skippedModelCount })
  }
}

export const ModelListApiErrorSchema = z.object({
  error: z
    .object({
      message: z.string().optional(),
      code: z.string().optional()
    })
    .optional(),
  message: z.string().optional()
})

export type ModelListApiError = z.infer<typeof ModelListApiErrorSchema>
export type OpenAIModelResponseItem = z.infer<typeof OpenAIModelsResponseSchema>['data'][number]
type NewApiModelResponseItem = z.infer<typeof NewApiModelsResponseSchema>['data'][number]

export function createPortableModelListGetFromApi(fetchFn?: FetchFunction) {
  return async function getFromApi<T>({
    url,
    headers,
    responseSchema,
    abortSignal,
    fetch: fetchOverride
  }: {
    url: string
    headers?: Record<string, string>
    responseSchema: z.ZodType<T>
    abortSignal?: AbortSignal
    fetch?: FetchFunction
  }): Promise<T> {
    const resolvedFetch = fetchOverride ?? fetchFn
    const { value } = await aiSdkGetFromApi({
      url,
      headers,
      successfulResponseHandler: createJsonResponseHandler(zodSchema(responseSchema)),
      failedResponseHandler: createJsonErrorResponseHandler({
        errorSchema: zodSchema(ModelListApiErrorSchema),
        errorToMessage: (error: ModelListApiError) => error.error?.message || error.message || 'Unknown error'
      }),
      abortSignal,
      ...(resolvedFetch ? { fetch: resolvedFetch } : {})
    })

    return value
  }
}

function defaultGroup(modelId: string, providerId: string): string {
  return deriveModelGroupName(modelId) ?? providerId
}

export function toPortableModel(
  apiModelId: string,
  provider: Pick<RuntimeProvider, 'id'>,
  extra?: PortableListedModel
): PortableListedModel {
  const safeModelId = apiModelId.replace(/[?#]/g, '')
  return {
    id: createUniqueModelId(provider.id, safeModelId),
    providerId: provider.id,
    apiModelId,
    name: extra?.name || apiModelId,
    group: extra?.group || defaultGroup(apiModelId, provider.id),
    ownedBy: extra?.ownedBy,
    description: extra?.description,
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false,
    ...extra
  }
}

export function dedupListedItems<T>(items: T[], getId: (item: T) => string | undefined): T[] {
  const seen = new Set<string>()
  return items.filter((item) => {
    const id = getId(item)?.trim()
    if (!id || seen.has(id)) return false
    seen.add(id)
    return true
  })
}

export function pickPreferredString(values: Array<unknown>): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) return trimmed
    }
  }
  return undefined
}

export function readOllamaContextLength(modelInfo: Record<string, unknown> | undefined): number | undefined {
  const architecture = modelInfo?.['general.architecture']
  if (typeof architecture !== 'string') return undefined
  const contextLength = modelInfo?.[`${architecture}.context_length`]
  return typeof contextLength === 'number' && contextLength > 0 ? contextLength : undefined
}

const GEMINI_MODEL_TYPES: Array<{ methods: string[]; metadata: Partial<RuntimeModel> | null }> = [
  { methods: ['predictLongRunning', 'bidiGenerateContent', 'bidiGenerateMusic'], metadata: null },
  {
    methods: ['embedContent', 'batchEmbedContents', 'asyncBatchEmbedContent'],
    metadata: {
      capabilities: [MODEL_CAPABILITY.EMBEDDING],
      outputModalities: [MODALITY.VECTOR],
      supportsStreaming: false
    }
  },
  {
    methods: ['predict'],
    metadata: {
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      outputModalities: [MODALITY.IMAGE],
      supportsStreaming: false
    }
  },
  { methods: ['generateContent', 'batchGenerateContent'], metadata: { supportsStreaming: true } }
]

const EXCLUDED_GEMINI_MODEL_KEYWORDS = ['tts'] as const

export function getGeminiModelMetadata(
  model: z.infer<typeof GeminiModelsResponseSchema>['models'][number]
): Partial<RuntimeModel> | null {
  const id = (model.name.startsWith('models/') ? model.name.slice(7) : model.name).toLowerCase()
  if (EXCLUDED_GEMINI_MODEL_KEYWORDS.some((keyword) => id.includes(keyword))) return null

  const methods = model.supportedGenerationMethods ?? []
  if (methods.length === 0) return {}
  return GEMINI_MODEL_TYPES.find((type) => type.methods.some((method) => methods.includes(method)))?.metadata ?? null
}

const ENDPOINT_TYPE_ALIASES: Record<string, EndpointType> = {
  anthropic: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  'anthropic:messages': ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
  embeddings: ENDPOINT_TYPE.OPENAI_EMBEDDINGS,
  gemini: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  'gemini:generate-content': ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
  'image-edit': ENDPOINT_TYPE.OPENAI_IMAGE_EDIT,
  'image-generation': ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
  'jina-rerank': ENDPOINT_TYPE.JINA_RERANK,
  openai: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  'openai:chat-completions': ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  'openai:embeddings': ENDPOINT_TYPE.OPENAI_EMBEDDINGS,
  'openai:image-generations': ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
  'openai:responses': ENDPOINT_TYPE.OPENAI_RESPONSES,
  'openai-response': ENDPOINT_TYPE.OPENAI_RESPONSES,
  'openai-response-compact': ENDPOINT_TYPE.OPENAI_RESPONSES,
  'openai-video': ENDPOINT_TYPE.OPENAI_VIDEO_GENERATION
}
const ENDPOINT_TYPE_VALUES = new Set<string>(Object.values(ENDPOINT_TYPE))

export function normalizeEndpointTypes(values: string[] | undefined): EndpointType[] | undefined {
  if (!values?.length) {
    return undefined
  }

  const endpointTypes = dedupListedItems(
    values
      .map((value) => {
        const normalized = value.trim().toLowerCase()
        const alias = Object.hasOwn(ENDPOINT_TYPE_ALIASES, normalized) ? ENDPOINT_TYPE_ALIASES[normalized] : undefined
        return alias ?? (ENDPOINT_TYPE_VALUES.has(normalized) ? (normalized as EndpointType) : undefined)
      })
      .filter((value): value is EndpointType => Boolean(value)),
    (value) => value
  )

  if (endpointTypes[0] === ENDPOINT_TYPE.OPENAI_EMBEDDINGS) {
    const chatEndpoint = endpointTypes.find((endpointType) => endpointImpliedCapability(endpointType) === undefined)
    if (chatEndpoint) {
      return [chatEndpoint, ...endpointTypes.filter((endpointType) => endpointType !== chatEndpoint)]
    }
  }

  return endpointTypes.length > 0 ? endpointTypes : undefined
}

const EXCLUDED_OPENAI_MODEL_KEYWORDS = ['tts', 'whisper', 'transcribe', 'speech', 'audio', 'realtime', 'sora'] as const

export function isSupportedOpenAIModel(modelId: string): boolean {
  const id = modelId.toLowerCase()
  return !EXCLUDED_OPENAI_MODEL_KEYWORDS.some((keyword) => id.includes(keyword))
}

export function resolvePoeEndpointTypes(
  supportedEndpoints: readonly string[] | undefined,
  registryEndpointTypes?: readonly EndpointType[]
): EndpointType[] | undefined {
  if (!supportedEndpoints?.length) {
    return registryEndpointTypes?.length ? [...registryEndpointTypes] : [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
  }

  const chatPaths = [
    ['/v1/messages', ENDPOINT_TYPE.ANTHROPIC_MESSAGES],
    ['/v1/responses', ENDPOINT_TYPE.OPENAI_RESPONSES],
    ['/v1/chat/completions', ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
  ] as const
  const declared = chatPaths.filter(([path]) => supportedEndpoints.includes(path)).map(([, endpoint]) => endpoint)
  if (!declared.length) {
    return supportedEndpoints.includes('/v1/videos') ? [ENDPOINT_TYPE.OPENAI_VIDEO_GENERATION] : undefined
  }

  const preferred = registryEndpointTypes?.filter((endpoint) => declared.some((type) => type === endpoint))
  return preferred?.length ? [...new Set(preferred)] : declared
}

export const resolvePoeChatEndpointTypes = resolvePoeEndpointTypes

export function resolveCommandCodeChatEndpointTypes(
  supportedEndpoints: readonly string[] | undefined,
  registryEndpointTypes?: readonly EndpointType[]
): EndpointType[] | undefined {
  if (!supportedEndpoints?.length) {
    return registryEndpointTypes?.length ? [...registryEndpointTypes] : [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
  }

  const routeToEndpointType = (route: string): EndpointType | undefined => {
    const normalized = route.trim().toLowerCase().replace(/\/+$/, '')
    if (normalized === '/messages' || normalized === '/v1/messages' || normalized === 'messages') {
      return ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    }
    if (normalized === '/responses' || normalized === '/v1/responses' || normalized === 'responses') {
      return ENDPOINT_TYPE.OPENAI_RESPONSES
    }
    if (
      normalized === '/chat/completions' ||
      normalized === '/v1/chat/completions' ||
      normalized === 'chat/completions'
    ) {
      return ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    }
    return undefined
  }

  const declared = dedupListedItems(
    supportedEndpoints.map(routeToEndpointType).filter((endpoint): endpoint is EndpointType => Boolean(endpoint)),
    (endpoint) => endpoint
  )
  if (!declared.length) return undefined

  const preferred = registryEndpointTypes?.filter((endpoint) => declared.includes(endpoint))
  return preferred?.length ? [...new Set(preferred)] : declared
}

const ANTHROPIC_VERSION = '2023-06-01'

function resolveHeadersForProvider<TProvider extends RuntimeProvider>(
  provider: TProvider,
  host: PortableModelListHost<TProvider>
): Record<string, string> {
  if (host.getDefaultHeaders) {
    return host.getDefaultHeaders(provider)
  }
  return buildDefaultHeaders(provider, {
    apiKey: host.getRotatedApiKey?.(provider.id),
    isCanonicalProvider: host.isCanonicalProvider
  })
}

function resolveAppHeadersForProvider<TProvider extends RuntimeProvider>(
  provider: TProvider,
  host: PortableModelListHost<TProvider>
): Record<string, string> {
  if (host.getAppHeaders) {
    return host.getAppHeaders(provider)
  }
  return getProviderAppHeaders(provider, host.isCanonicalProvider)
}

function readDeclaredOutputModalities(model: OpenAIModelResponseItem): string[] | undefined {
  function normalize(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined
    const modalities = value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
    return modalities.length ? modalities : undefined
  }

  const { architecture } = model
  if (architecture && typeof architecture === 'object' && 'output_modalities' in architecture) {
    return normalize(architecture.output_modalities) ?? normalize(model.output)
  }
  return normalize(model.output)
}

function isDecisionOnlyOpenAIModel(model: OpenAIModelResponseItem): boolean {
  const modalities = readDeclaredOutputModalities(model)
  return modalities?.every((m) => m === 'decision' || m === 'decisions') ?? false
}

function partitionOpenAIModels(
  provider: Pick<RuntimeProvider, 'id' | 'presetProviderId'>,
  entries: OpenAIModelResponseItem[]
) {
  const supported: OpenAIModelResponseItem[] = []
  const excluded = new Set<string>()
  for (const entry of entries) {
    if (isSupportedOpenRouterChatModel(provider, entry.id) && !isDecisionOnlyOpenAIModel(entry)) {
      supported.push(entry)
    } else {
      excluded.add(entry.id.trim())
    }
  }
  return { supported, excluded }
}

export async function listPortableOpenAICompatibleModels<TProvider extends RuntimeProvider>(
  provider: TProvider,
  baseUrl: string,
  host: PortableModelListHost<TProvider>,
  signal?: AbortSignal
): Promise<PortableListedModels> {
  const logger = host.logger ?? noopLogger
  const getFromApi = createPortableModelListGetFromApi(host.fetch)
  const response = await getFromApi({
    url: `${baseUrl}/models`,
    headers: resolveHeadersForProvider(provider, host),
    responseSchema: OpenAIModelsResponseSchema,
    abortSignal: signal
  })
  warnSkippedOpenAIModelEntries(provider.id, logger, response)
  const { supported, excluded } = partitionOpenAIModels(
    provider,
    dedupListedItems(response.data, (m) => m.id)
  )
  const isOpenRouterPreset = matchesPreset(provider, SystemProviderIds.openrouter)
  return listing(
    supported.map((m) => {
      const openRouterReasoning = isOpenRouterPreset ? host.parseOpenRouterReasoning?.(m) : undefined
      return toPortableModel(m.id, provider, {
        name: m.name || m.id,
        ownedBy: m.owned_by,
        ...(openRouterReasoning?.isReasoning ? { capabilities: [MODEL_CAPABILITY.REASONING] } : {}),
        ...(openRouterReasoning?.reasoning ? { reasoning: openRouterReasoning.reasoning } : {})
      })
    }),
    excluded
  )
}

export async function probePortableOllamaModel(
  provider: RuntimeProvider,
  modelApiId: string | undefined,
  options: {
    apiKey?: string
    isCanonicalProvider?: (id: string) => boolean
    appHeaders?: Record<string, string>
    fetch?: FetchFunction
    perfNow?: () => number
    signal?: AbortSignal
  } = {}
): Promise<{ latency: number }> {
  const readNow =
    options.perfNow ??
    (() => {
      const perf = (globalThis as { performance?: { now?: () => number } }).performance
      return typeof perf?.now === 'function' ? perf.now() : Date.now()
    })
  const start = readNow()
  const baseUrl = formatOllamaApiHost(getBaseUrl(provider))
  const headers = mergeHeaders(
    options.appHeaders ?? getProviderAppHeaders(provider, options.isCanonicalProvider),
    getExtraHeaders(provider),
    {
      'Content-Type': 'application/json',
      ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}`, 'X-Api-Key': options.apiKey } : {})
    }
  )
  const fetchFn = options.fetch ?? fetch
  const response = await fetchFn(`${baseUrl}/show`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: modelApiId ?? '' }),
    signal: options.signal
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { error?: string; message?: string } | undefined
    throw new Error(body?.error ?? body?.message ?? `Ollama /api/show returned ${response.status}`)
  }
  return { latency: readNow() - start }
}

export function createPortableModelFetchers<
  TProvider extends RuntimeProvider = RuntimeProvider,
  TModel extends PortableListedModel = PortableListedModel
>(host: PortableModelListHost<TProvider, TModel> = {}): PortableModelFetcher<TProvider, TModel>[] {
  const logger = host.logger ?? noopLogger
  const getFromApi = createPortableModelListGetFromApi(host.fetch)

  const fetchOllamaModelDetails = async (
    baseUrl: string,
    provider: TProvider,
    model: string,
    signal?: AbortSignal
  ): Promise<{ contextWindow?: number; vision?: boolean }> => {
    try {
      const { value } = await postJsonToApi({
        url: `${baseUrl}/api/show`,
        headers: resolveHeadersForProvider(provider, host),
        body: { model },
        successfulResponseHandler: createJsonResponseHandler(zodSchema(OllamaShowResponseSchema)),
        failedResponseHandler: createJsonErrorResponseHandler({
          errorSchema: zodSchema(ModelListApiErrorSchema),
          errorToMessage: (error: ModelListApiError) => error.error?.message || error.message || 'Unknown error'
        }),
        abortSignal: signal,
        ...(host.fetch ? { fetch: host.fetch } : {})
      })
      return {
        contextWindow: readOllamaContextLength(value.model_info),
        vision: value.capabilities?.includes('vision')
      }
    } catch (error) {
      logger.warn('failed to read Ollama model details', { model, error })
      return {}
    }
  }

  const aiHubMixFetcher: PortableModelFetcher<TProvider> = {
    id: 'aihubmix',
    match: (p) => matchesPreset(p, SystemProviderIds.aihubmix),
    fetch: async (provider, signal) => {
      const response = await getFromApi({
        url: `${withoutTrailingSlash(getBaseUrl(provider)).replace(/\/v1$/, '')}/api/v1/models`,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: AIHubMixModelsResponseSchema,
        abortSignal: signal
      })
      return listing(
        dedupListedItems(response.data, (m) => m.model_id).map((m) =>
          toPortableModel(m.model_id, provider, {
            name: m.model_name || m.model_id,
            description: m.desc
          })
        )
      )
    }
  }

  const ollamaFetcher: PortableModelFetcher<TProvider> = {
    id: 'ollama',
    match: (p) => isOllamaProvider(p),
    fetch: async (provider, signal) => {
      const baseUrl = withoutTrailingSlash(getBaseUrl(provider))
        .replace(/\/v1$/, '')
        .replace(/\/api$/, '')
      const response = await getFromApi({
        url: `${baseUrl}/api/tags`,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: OllamaTagsResponseSchema,
        abortSignal: signal
      })
      const models = dedupListedItems(response.models, (m) => m.name)
      const details = await Promise.all(models.map((m) => fetchOllamaModelDetails(baseUrl, provider, m.name, signal)))
      return listing(
        models.map((m, index) => {
          const { contextWindow, vision } = details[index]
          const capabilities: RuntimeModel['capabilities'] = []
          if (m.capabilities?.includes('thinking')) capabilities.push(MODEL_CAPABILITY.REASONING)
          if (m.capabilities?.includes('tools')) capabilities.push(MODEL_CAPABILITY.FUNCTION_CALL)
          if (m.capabilities?.includes('embedding')) capabilities.push(MODEL_CAPABILITY.EMBEDDING)
          if (vision || m.capabilities?.includes('vision')) capabilities.push(MODEL_CAPABILITY.IMAGE_RECOGNITION)
          return toPortableModel(m.name, provider, {
            ownedBy: 'ollama',
            capabilities,
            ...(contextWindow ? { contextWindow } : {})
          })
        })
      )
    }
  }

  const lmStudioFetcher: PortableModelFetcher<TProvider> = {
    id: 'lmstudio',
    match: (p) => matchesPreset(p, SystemProviderIds.lmstudio),
    fetch: async (provider, signal) => {
      const root = withoutTrailingApiVersion(formatApiHost(getBaseUrl(provider), false).replace(/\/api\/v[01]$/, ''))
      let response: z.infer<typeof LMStudioModelsResponseSchema>
      try {
        response = await getFromApi({
          url: `${root}/api/v1/models`,
          headers: resolveHeadersForProvider(provider, host),
          responseSchema: LMStudioModelsResponseSchema,
          abortSignal: signal
        })
      } catch (error) {
        logger.warn('LM Studio /api/v1/models failed; falling back to /v1/models', {
          providerId: provider.id,
          errorType: getListModelsErrorType(error)
        })
        return listPortableOpenAICompatibleModels(provider, formatApiHost(root), host, signal)
      }

      return listing(
        dedupListedItems(response.models, (m) => m.key).map((m) => {
          const endpointTypes = m.type === 'embedding' ? [ENDPOINT_TYPE.OPENAI_EMBEDDINGS] : undefined
          const implied = endpointImpliedCapability(endpointTypes?.[0])
          const capabilities: RuntimeModel['capabilities'] = []
          if (implied) {
            capabilities.push(implied)
          } else {
            if (m.capabilities?.trained_for_tool_use) capabilities.push(MODEL_CAPABILITY.FUNCTION_CALL)
            if (m.capabilities?.vision) capabilities.push(MODEL_CAPABILITY.IMAGE_RECOGNITION)
          }

          return toPortableModel(m.key, provider, {
            name: m.display_name || m.key,
            ownedBy: m.publisher,
            ...(endpointTypes ? { endpointTypes } : {}),
            capabilities,
            ...(m.max_context_length ? { contextWindow: m.max_context_length } : {})
          })
        })
      )
    }
  }

  const omlxFetcher: PortableModelFetcher<TProvider> = {
    id: 'omlx',
    match: (p) => matchesPreset(p, SystemProviderIds.omlx),
    fetch: async (provider, signal) => {
      const root = withoutTrailingApiVersion(formatApiHost(getBaseUrl(provider), false))
      const response = await getFromApi({
        url: `${root}/v1/models/status`,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: OmlxModelStatusResponseSchema,
        abortSignal: signal
      })
      return listing(
        dedupListedItems(
          response.models.filter(
            (m) => m.model_type === 'llm' || m.model_type === 'vlm' || m.model_type === 'markitdown'
          ),
          (m) => m.id
        )
          .filter((m) => !(m.config_model_type ?? '').startsWith('diffusion'))
          .filter((m) => m.is_hidden !== true)
          .map((m) => {
            const endpointTypes: EndpointType[] =
              m.model_type === 'markitdown'
                ? [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
                : [
                    ...new Set([
                      provider.defaultChatEndpoint ?? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
                      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
                      ENDPOINT_TYPE.ANTHROPIC_MESSAGES
                    ])
                  ]

            return toPortableModel(m.id, provider, {
              ownedBy: 'omlx',
              ...(m.model_alias ? { name: m.model_alias } : {}),
              endpointTypes,
              ...(m.max_context_window ? { contextWindow: m.max_context_window } : {}),
              ...(m.max_tokens ? { maxOutputTokens: m.max_tokens } : {}),
              ...(m.model_type === 'vlm'
                ? {
                    capabilities: [MODEL_CAPABILITY.IMAGE_RECOGNITION],
                    inputModalities: [MODALITY.TEXT, MODALITY.IMAGE]
                  }
                : {})
            })
          })
      )
    }
  }

  const geminiFetcher: PortableModelFetcher<TProvider> = {
    id: 'gemini',
    match: (p) => isGeminiProvider(p),
    fetch: async (provider, signal) => {
      let baseUrl = withoutTrailingSlash(getBaseUrl(provider))
      baseUrl = baseUrl.replace(/\/v1(beta)?$/, '')
      const apiKey = host.getRotatedApiKey?.(provider.id) ?? ''
      const url = new URL(`${baseUrl}/v1beta/models`)
      const headers = mergeHeaders(
        resolveAppHeadersForProvider(provider, host),
        { 'x-goog-api-key': apiKey },
        host.resolveProviderHeaders ? host.resolveProviderHeaders(provider) : provider.settings?.extraHeaders
      )
      const models: z.infer<typeof GeminiModelsResponseSchema>['models'] = []
      const seenTokens = new Set<string>()
      while (true) {
        const page = await getFromApi({
          url: url.toString(),
          headers,
          responseSchema: GeminiModelsResponseSchema,
          abortSignal: signal
        })
        models.push(...page.models)
        if (!page.nextPageToken) break
        if (seenTokens.has(page.nextPageToken)) throw new Error('Gemini model list returned a repeated page token')
        seenTokens.add(page.nextPageToken)
        url.searchParams.set('pageToken', page.nextPageToken)
      }
      return listing(
        dedupListedItems(models, (m) => m.name).flatMap((m) => {
          const metadata = getGeminiModelMetadata(m)
          if (!metadata) return []
          const id = m.name.startsWith('models/') ? m.name.slice(7) : m.name
          return [
            toPortableModel(id, provider, {
              name: m.displayName || id,
              description: m.description,
              ...metadata
            })
          ]
        })
      )
    }
  }

  const togetherFetcher: PortableModelFetcher<TProvider> = {
    id: 'together',
    match: (p) => matchesPreset(p, SystemProviderIds.together),
    fetch: async (provider, signal) => {
      const baseUrl = formatApiHost(getBaseUrl(provider))
      const response = await getFromApi({
        url: `${baseUrl}/models`,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: TogetherModelsResponseSchema,
        abortSignal: signal
      })
      return listing(
        dedupListedItems(response, (m) => m.id).map((m) =>
          toPortableModel(m.id, provider, {
            name: m.display_name || m.id,
            description: m.description,
            ownedBy: m.organization
          })
        )
      )
    }
  }

  const newApiFetcher: PortableModelFetcher<TProvider> = {
    id: 'newapi',
    match: isNewApiProvider,
    fetch: async (provider, signal) => {
      const baseUrl = formatApiHost(getBaseUrl(provider))
      const response = await getFromApi({
        url: `${baseUrl}/models`,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: NewApiModelsResponseSchema,
        abortSignal: signal
      })
      return listing(
        dedupListedItems(response.data, (m) => m.id).map((m: NewApiModelResponseItem) => {
          const endpointTypes = normalizeEndpointTypes(m.supported_endpoint_types)
          const impliedCapability = endpointImpliedCapability(endpointTypes?.[0])

          return toPortableModel(m.id, provider, {
            ownedBy: m.owned_by,
            endpointTypes,
            ...(impliedCapability ? { capabilities: [impliedCapability] } : {})
          })
        })
      )
    }
  }

  const tokenDanceFetcher: PortableModelFetcher<TProvider> = {
    id: 'tokendance',
    match: (p) => matchesPreset(p, SystemProviderIds.tokendance),
    fetch: async (provider, signal) => {
      const modelsUrl =
        provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.modelsApiUrls?.default ??
        `${formatApiHost(getBaseUrl(provider))}/models`
      const response = await getFromApi({
        url: modelsUrl,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: TokenDanceModelsResponseSchema,
        abortSignal: signal
      })

      return listing(
        dedupListedItems(response.data, (m) => m.id)
          .map((m) => {
            const endpointTypes = normalizeEndpointTypes(m.supported_protocols)
            if (!endpointTypes) return undefined

            const impliedCapability = endpointImpliedCapability(endpointTypes[0])

            return toPortableModel(m.id, provider, {
              name: m.name || m.id,
              description: m.description,
              contextWindow: m.context_length,
              endpointTypes,
              ...(impliedCapability ? { capabilities: [impliedCapability] } : {})
            })
          })
          .filter((model): model is PortableListedModel => Boolean(model))
      )
    }
  }

  const openRouterFetcher: PortableModelFetcher<TProvider> = {
    id: 'openrouter',
    match: (p) => {
      if (p.id === SystemProviderIds.openrouter) return true
      if (p.presetProviderId !== SystemProviderIds.openrouter) return false
      // Copies inherit registry URLs even when the user points them at a different relay.
      const urls = p.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.modelsApiUrls
      const base = formatApiHost(getBaseUrl(p))
      return (
        urls?.default === `${base}/models` &&
        [urls.embedding, urls.image, urls.reranker].every((url) => url?.startsWith(`${base}/`))
      )
    },
    fetch: async (provider, signal, options) => {
      const headers = resolveHeadersForProvider(provider, host)
      const modelsApiUrls = provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.modelsApiUrls
      const [modelsResponse, embedModelsResponse, imageModelsResponse, rerankModelsResponse] = await Promise.all([
        getFromApi({
          url: modelsApiUrls?.default ?? 'https://openrouter.ai/api/v1/models',
          headers,
          responseSchema: OpenAIModelsResponseSchema,
          abortSignal: signal
        }),
        getFromApi({
          url: modelsApiUrls?.embedding ?? 'https://openrouter.ai/api/v1/embeddings/models',
          headers,
          responseSchema: OpenAIModelsResponseSchema,
          abortSignal: signal
        }).catch((error) =>
          handleOptionalModelListFailure<OpenAIModelResponseItem>(
            error,
            options,
            {
              providerId: provider.id,
              endpoint: 'openrouter-embedding-models'
            },
            logger
          )
        ),
        getFromApi({
          url: modelsApiUrls?.image ?? 'https://openrouter.ai/api/v1/images/models',
          headers,
          responseSchema: OpenAIModelsResponseSchema,
          abortSignal: signal
        }).catch((error) =>
          recoverOptionalModelListFailure<OpenAIModelResponseItem>(
            error,
            {
              providerId: provider.id,
              endpoint: 'openrouter-image-models'
            },
            logger
          )
        ),
        getFromApi({
          url: modelsApiUrls?.reranker ?? 'https://openrouter.ai/api/v1/models?output_modalities=rerank',
          headers,
          responseSchema: OpenAIModelsResponseSchema,
          abortSignal: signal
        }).catch((error) =>
          recoverOptionalModelListFailure<OpenAIModelResponseItem>(
            error,
            {
              providerId: provider.id,
              endpoint: 'openrouter-reranker-models'
            },
            logger
          )
        )
      ])
      warnSkippedOpenAIModelEntries(
        provider.id,
        logger,
        modelsResponse,
        embedModelsResponse,
        imageModelsResponse,
        rerankModelsResponse
      )
      const imageModelsById = new Map(imageModelsResponse.data.map((model) => [model.id, model]))
      const rerankModelIds = new Set(rerankModelsResponse.data.map((model) => model.id.trim()))
      const { supported, excluded } = partitionOpenAIModels(provider, [
        ...modelsResponse.data,
        ...embedModelsResponse.data,
        ...imageModelsResponse.data,
        ...rerankModelsResponse.data
      ])
      return listing(
        dedupListedItems(supported, (m) => m.id).map((m) => {
          excluded.delete(m.id.trim())
          const imageModel = imageModelsById.get(m.id)
          const openRouterReasoning = imageModel ? undefined : host.parseOpenRouterReasoning?.(m)
          const model = toPortableModel(m.id, provider, {
            name: imageModel?.name ?? m.name,
            ownedBy: m.owned_by,
            ...(openRouterReasoning?.isReasoning ? { capabilities: [MODEL_CAPABILITY.REASONING] } : {}),
            ...(openRouterReasoning?.reasoning ? { reasoning: openRouterReasoning.reasoning } : {}),
            ...(imageModel
              ? {
                  capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
                  endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
                }
              : {})
          })
          if (rerankModelIds.has(m.id.trim())) {
            model.capabilities = Array.from(new Set([...(model.capabilities ?? []), MODEL_CAPABILITY.RERANK]))
          }
          return model
        }),
        excluded
      )
    }
  }

  const ppioFetcher: PortableModelFetcher<TProvider> = {
    id: 'ppio',
    match: (p) => matchesPreset(p, SystemProviderIds.ppio),
    fetch: async (provider, signal, options) => {
      const baseUrl = formatApiHost(getBaseUrl(provider))
      const headers = resolveHeadersForProvider(provider, host)
      const [chat, embed, reranker] = await Promise.all([
        getFromApi({
          url: `${baseUrl}/models`,
          headers,
          responseSchema: OpenAIModelsResponseSchema,
          abortSignal: signal
        }),
        getFromApi({
          url: `${baseUrl}/models?model_type=embedding`,
          headers,
          responseSchema: OpenAIModelsResponseSchema,
          abortSignal: signal
        }).catch((error) =>
          handleOptionalModelListFailure<OpenAIModelResponseItem>(
            error,
            options,
            {
              providerId: provider.id,
              endpoint: 'ppio-embedding-models'
            },
            logger,
            isOptionalEndpointNotImplemented(error)
          )
        ),
        getFromApi({
          url: `${baseUrl}/models?model_type=reranker`,
          headers,
          responseSchema: OpenAIModelsResponseSchema,
          abortSignal: signal
        }).catch((error) =>
          handleOptionalModelListFailure<OpenAIModelResponseItem>(
            error,
            options,
            {
              providerId: provider.id,
              endpoint: 'ppio-reranker-models'
            },
            logger,
            isOptionalEndpointNotImplemented(error)
          )
        )
      ])
      warnSkippedOpenAIModelEntries(provider.id, logger, chat, embed, reranker)
      const modelsById = new Map<string, PortableListedModel>()
      const mergeModel = (model: OpenAIModelResponseItem, capability?: (typeof MODEL_CAPABILITY.RERANK)[]) => {
        const id = model.id?.trim()
        if (!id) return

        const existing = modelsById.get(id)
        if (!existing) {
          modelsById.set(id, toPortableModel(id, provider, { ownedBy: model.owned_by, capabilities: capability ?? [] }))
          return
        }

        if (capability) {
          existing.capabilities = Array.from(new Set([...(existing.capabilities ?? []), ...capability]))
        }
      }

      for (const model of chat.data) mergeModel(model)
      for (const model of embed.data) mergeModel(model)
      for (const model of reranker.data) mergeModel(model, [MODEL_CAPABILITY.RERANK])

      return listing(Array.from(modelsById.values()))
    }
  }

  const gatewayFetcher: PortableModelFetcher<TProvider> = {
    id: 'gateway',
    match: (p) => isAIGatewayProvider(p),
    fetch: async (provider, signal) => {
      const response = await getFromApi({
        url: 'https://ai-gateway.vercel.sh/v3/ai/config',
        headers: {
          ...resolveHeadersForProvider(provider, host),
          'ai-gateway-protocol-version': '0.0.1'
        },
        responseSchema: VercelGatewayModelsResponseSchema,
        abortSignal: signal
      })
      return listing(
        dedupListedItems(response.models, (m) => m.id).map((m) =>
          toPortableModel(m.id, provider, {
            name: m.name || m.id,
            description: m.description,
            ownedBy: m.specification?.provider
          })
        )
      )
    }
  }

  const anthropicFetcher: PortableModelFetcher<TProvider> = {
    id: 'anthropic',
    match: (p) => matchesPreset(p, SystemProviderIds.anthropic),
    fetch: async (provider, signal) => {
      const baseUrl = formatApiHost(getBaseUrl(provider))
      const apiKey = host.getRotatedApiKey?.(provider.id) ?? ''
      const response = await getFromApi({
        url: `${baseUrl}/models?limit=1000`,
        headers: mergeHeaders(
          resolveAppHeadersForProvider(provider, host),
          { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
          host.resolveProviderHeaders ? host.resolveProviderHeaders(provider) : provider.settings?.extraHeaders
        ),
        responseSchema: AnthropicModelsResponseSchema,
        abortSignal: signal
      })
      return listing(
        dedupListedItems(response.data, (m) => m.id).map((m) =>
          toPortableModel(m.id, provider, { name: m.display_name || m.id, ownedBy: 'anthropic' })
        )
      )
    }
  }

  const jinaFetcher: PortableModelFetcher<TProvider> = {
    id: 'jina',
    match: (p) => matchesPreset(p, SystemProviderIds.jina),
    fetch: async (provider, signal) => {
      const baseUrl = formatApiHost(getBaseUrl(provider))
      const response = await getFromApi({
        url: `${baseUrl}/models`,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: OpenAIModelsResponseSchema,
        abortSignal: signal
      })
      warnSkippedOpenAIModelEntries(provider.id, logger, response)
      return listing(
        dedupListedItems(response.data, (m) => m.id).map((m) => {
          const apiModelId = m.id.replace(/^jina-ai\//, '')
          return toPortableModel(apiModelId, provider, { name: m.name || apiModelId, ownedBy: m.owned_by })
        })
      )
    }
  }

  const huggingFaceFetcher: PortableModelFetcher<TProvider> = {
    id: 'huggingface',
    match: (p) => matchesPreset(p, SystemProviderIds.huggingface),
    fetch: async (provider, signal) => {
      const baseUrl = formatApiHost(getBaseUrl(provider))
      const routerBaseUrl = host.resolveHuggingFaceRouterBaseUrl?.()
      if (!routerBaseUrl || baseUrl !== formatApiHost(routerBaseUrl)) {
        return listPortableOpenAICompatibleModels(provider, baseUrl, host, signal)
      }
      const response = await getFromApi({
        url: `${baseUrl}/models`,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: OpenAIModelsResponseSchema,
        abortSignal: signal
      })
      warnSkippedOpenAIModelEntries(provider.id, logger, response)
      return listing(
        dedupListedItems(response.data, (m) => m.id).map((m) =>
          toPortableModel(m.id, provider, {
            ownedBy: m.owned_by,
            endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
          })
        )
      )
    }
  }

  const openAIFetcher: PortableModelFetcher<TProvider> = {
    id: 'openai',
    match: (p) => matchesPreset(p, SystemProviderIds.openai),
    fetch: async (provider, signal) => {
      const baseUrl = formatApiHost(getBaseUrl(provider))
      const response = await getFromApi({
        url: `${baseUrl}/models`,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: OpenAIModelsResponseSchema,
        abortSignal: signal
      })
      warnSkippedOpenAIModelEntries(provider.id, logger, response)
      return listing(
        dedupListedItems(response.data, (m) => m.id)
          .filter((m) => isSupportedOpenAIModel(m.id) && !isDecisionOnlyOpenAIModel(m))
          .map((m) => toPortableModel(m.id, provider, { ownedBy: m.owned_by }))
      )
    }
  }

  const commandCodeFetcher: PortableModelFetcher<TProvider> = {
    id: 'commandcode',
    match: (p) => matchesPreset(p, SystemProviderIds.commandcode),
    fetch: async (provider, signal) => {
      const modelsUrl =
        provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.modelsApiUrls?.default ??
        `${formatApiHost(getBaseUrl(provider))}/models`
      const response = await getFromApi({
        url: modelsUrl,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: CommandCodeModelsResponseSchema,
        abortSignal: signal
      })
      return listing(
        dedupListedItems(response.data, (m) => m.id).map((m) => {
          const overrideEndpointTypes = host.resolveRegistryModelEndpointTypes?.(provider, m.id)
          return toPortableModel(m.id, provider, {
            name: m.name || m.id,
            ownedBy: m.owned_by,
            ...(m.context_length ? { contextWindow: m.context_length } : {}),
            endpointTypes: resolveCommandCodeChatEndpointTypes(m.supported_endpoints, overrideEndpointTypes)
          })
        })
      )
    }
  }

  const poeFetcher: PortableModelFetcher<TProvider> = {
    id: 'poe',
    match: (p) => matchesPreset(p, SystemProviderIds.poe),
    fetch: async (provider, signal) => {
      const response = await getFromApi({
        url: `${formatApiHost(getBaseUrl(provider))}/models`,
        headers: resolveHeadersForProvider(provider, host),
        responseSchema: PoeModelsResponseSchema,
        abortSignal: signal
      })
      warnSkippedOpenAIModelEntries(provider.id, logger, response)
      return listing(
        dedupListedItems(response.data, (m) => m.id).map((m) => {
          const overrideEndpointTypes = host.resolveRegistryModelEndpointTypes?.(provider, m.id)
          return toPortableModel(m.id, provider, {
            name: m.name || m.id,
            ownedBy: m.owned_by,
            endpointTypes: resolvePoeEndpointTypes(m.supported_endpoints, overrideEndpointTypes)
          })
        })
      )
    }
  }

  const openAICompatibleFetcher: PortableModelFetcher<TProvider> = {
    id: 'openai-compatible',
    match: () => true,
    fetch: (provider, signal) =>
      listPortableOpenAICompatibleModels(provider, formatApiHost(getBaseUrl(provider)), host, signal)
  }

  return [
    aiHubMixFetcher as PortableModelFetcher<TProvider, TModel>,
    ollamaFetcher as PortableModelFetcher<TProvider, TModel>,
    lmStudioFetcher as PortableModelFetcher<TProvider, TModel>,
    omlxFetcher as PortableModelFetcher<TProvider, TModel>,
    geminiFetcher as PortableModelFetcher<TProvider, TModel>,
    ...(host.extraFetchers ?? []),
    togetherFetcher as PortableModelFetcher<TProvider, TModel>,
    newApiFetcher as PortableModelFetcher<TProvider, TModel>,
    tokenDanceFetcher as PortableModelFetcher<TProvider, TModel>,
    openRouterFetcher as PortableModelFetcher<TProvider, TModel>,
    ppioFetcher as PortableModelFetcher<TProvider, TModel>,
    gatewayFetcher as PortableModelFetcher<TProvider, TModel>,
    anthropicFetcher as PortableModelFetcher<TProvider, TModel>,
    jinaFetcher as PortableModelFetcher<TProvider, TModel>,
    huggingFaceFetcher as PortableModelFetcher<TProvider, TModel>,
    openAIFetcher as PortableModelFetcher<TProvider, TModel>,
    poeFetcher as PortableModelFetcher<TProvider, TModel>,
    commandCodeFetcher as PortableModelFetcher<TProvider, TModel>,
    openAICompatibleFetcher as PortableModelFetcher<TProvider, TModel>
  ]
}

export async function listPortableModels<
  TProvider extends RuntimeProvider = RuntimeProvider,
  TModel extends PortableListedModel = PortableListedModel
>(
  provider: TProvider,
  host: PortableModelListHost<TProvider, TModel> = {},
  abortSignal?: AbortSignal,
  options?: { throwOnError?: boolean }
): Promise<PortableListedModels<TModel>> {
  const logger = host.logger ?? noopLogger
  try {
    const fetchers = createPortableModelFetchers(host)
    const fetcher = fetchers.find((f) => f.match(provider))!
    return await fetcher.fetch(provider, abortSignal, options)
  } catch (error) {
    logger.error('Error listing models', { providerId: provider.id, errorType: getListModelsErrorType(error) })
    if (options?.throwOnError) {
      throw error
    }
    return listing([])
  }
}

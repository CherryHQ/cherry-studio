import { AnthropicMessagesLanguageModel } from '@ai-sdk/anthropic/internal'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { GoogleGenerativeAILanguageModel } from '@ai-sdk/google/internal'
import type { OpenAIProviderSettings } from '@ai-sdk/openai'
import { OpenAICompatibleChatLanguageModel, OpenAICompatibleImageModel } from '@ai-sdk/openai-compatible'
import {
  OpenAICompletionLanguageModel,
  OpenAIEmbeddingModel,
  OpenAIImageModel,
  OpenAIResponsesLanguageModel,
  OpenAISpeechModel,
  OpenAITranscriptionModel
} from '@ai-sdk/openai/internal'
import {
  type EmbeddingModelV3,
  type ImageModelV3,
  type JSONValue,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3StreamPart,
  type LanguageModelV3Usage,
  type ProviderV3,
  type RerankingModelV3,
  type SpeechModelV3,
  type TranscriptionModelV3
} from '@ai-sdk/provider'
import { createIdGenerator, type FetchFunction, loadApiKey, withoutTrailingSlash } from '@ai-sdk/provider-utils'

import { OpenAICompatibleRerankingModel } from './openai-compatible-reranking-model'
import { applyReasoningModelMaxTokensConversion } from './reasoningModelTransform'

export const CHERRYIN_PROVIDER_NAME = 'cherryin' as const
const generateGeminiId = createIdGenerator({ prefix: CHERRYIN_PROVIDER_NAME })
export const DEFAULT_CHERRYIN_BASE_URL = 'https://open.cherryin.net/v1'
export const DEFAULT_CHERRYIN_ANTHROPIC_BASE_URL = 'https://open.cherryin.net/v1'
export const DEFAULT_CHERRYIN_GEMINI_BASE_URL = 'https://open.cherryin.net/v1beta'

const ANTHROPIC_PREFIX = /^anthropic\//i
const GEMINI_PREFIX = /^google\//i
// const GEMINI_EXCLUDED_SUFFIXES = ['-nothink', '-search']

type HeaderValue = string | undefined

type HeadersInput = Record<string, HeaderValue> | (() => Record<string, HeaderValue>)

export interface CherryInProviderSettings {
  /**
   * CherryIN API key.
   *
   * If omitted, the provider will read the `CHERRYIN_API_KEY` environment variable.
   */
  apiKey?: string
  /**
   * Optional custom fetch implementation.
   */
  fetch?: FetchFunction
  /**
   * Base URL for OpenAI-compatible CherryIN endpoints.
   *
   * Defaults to `https://open.cherryin.net/v1`.
   */
  baseURL?: string
  /**
   * Base URL for Anthropic-compatible endpoints.
   *
   * Defaults to `https://open.cherryin.net/anthropic`.
   */
  anthropicBaseURL?: string
  /**
   * Base URL for Gemini-compatible endpoints.
   *
   * Defaults to `https://open.cherryin.net/v1beta`.
   */
  geminiBaseURL?: string
  /**
   * Optional static headers applied to every request.
   */
  headers?: HeadersInput
  /**
   * Optional endpoint type to distinguish different endpoint behaviors.
   * "image-generation" is also openai endpoint, but specifically for image generation.
   */
  endpointType?:
    | 'openai'
    | 'openai-response'
    | 'anthropic'
    | 'gemini'
    | 'image-generation'
    | 'jina-rerank'
    | 'embedding'
}

export interface CherryInProvider extends ProviderV3 {
  (modelId: string, settings?: OpenAIProviderSettings): LanguageModelV3
  languageModel(modelId: string, settings?: OpenAIProviderSettings): LanguageModelV3
  chat(modelId: string, settings?: OpenAIProviderSettings): LanguageModelV3
  responses(modelId: string): LanguageModelV3
  completion(modelId: string, settings?: OpenAIProviderSettings): LanguageModelV3
  embedding(modelId: string, settings?: OpenAIProviderSettings): EmbeddingModelV3
  embeddingModel(modelId: string, settings?: OpenAIProviderSettings): EmbeddingModelV3
  image(modelId: string, settings?: OpenAIProviderSettings): ImageModelV3
  imageModel(modelId: string, settings?: OpenAIProviderSettings): ImageModelV3
  transcription(modelId: string): TranscriptionModelV3
  transcriptionModel(modelId: string): TranscriptionModelV3
  speech(modelId: string): SpeechModelV3
  speechModel(modelId: string): SpeechModelV3
  rerankingModel(modelId: string): RerankingModelV3
}

const resolveApiKey = (options: CherryInProviderSettings): string =>
  loadApiKey({
    apiKey: options.apiKey,
    environmentVariableName: 'CHERRYIN_API_KEY',
    description: 'CherryIN'
  })

const isAnthropicModel = (modelId: string) => ANTHROPIC_PREFIX.test(modelId)
const isGeminiModel = (modelId: string) => GEMINI_PREFIX.test(modelId)
const isQwenImageModel = (modelId: string) => {
  const normalized = modelId.toLowerCase()
  return normalized.includes('qwen') && normalized.includes('image')
}
const stripGooglePrefix = (modelId: string) => modelId.replace(/^(?:models\/)?google\//i, '')
const isGoogleGeminiImageModel = (modelId: string) => {
  const normalized = stripGooglePrefix(modelId).toLowerCase()
  return (
    normalized.startsWith('gemini-nano-banana-') || (normalized.startsWith('gemini-') && normalized.includes('image'))
  )
}
const isGoogleImageModel = (modelId: string) =>
  stripGooglePrefix(modelId).toLowerCase().startsWith('imagen-') || isGoogleGeminiImageModel(modelId)

const createCustomFetch = (originalFetch?: FetchFunction): FetchFunction => {
  return async (input, options) => {
    if (typeof options?.body === 'string') {
      try {
        const body = JSON.parse(options.body)
        let changed = false
        if (Array.isArray(body.tools) && body.tools.length === 0 && body.tool_choice) {
          delete body.tool_choice
          changed = true
        }
        const thinkingDisabled = body.enable_thinking === false || body.reasoning_effort === 'none'
        if (body.model === 'qwen/qwen4-max' && thinkingDisabled) {
          // CherryIN Chat Completions rejects larger non-thinking requests.
          const maxOutputTokens = 131_072
          for (const field of ['max_tokens', 'max_completion_tokens']) {
            if (typeof body[field] === 'number' && body[field] > maxOutputTokens) {
              body[field] = maxOutputTokens
              changed = true
            }
          }
        }
        if (changed) options = { ...options, body: JSON.stringify(body) }
      } catch (error) {
        // ignore error
      }
    }

    return (originalFetch ?? fetch)(input, options)
  }
}

class CherryInOpenAIChatLanguageModel extends OpenAICompatibleChatLanguageModel {
  constructor(modelId: string, settings: any) {
    super(modelId, {
      ...settings,
      fetch: createCustomFetch(settings.fetch),
      transformRequestBody: applyReasoningModelMaxTokensConversion
    })
  }
}

const resolveConfiguredHeaders = (headers?: HeadersInput): Record<string, HeaderValue> => {
  if (typeof headers === 'function') {
    return { ...headers() }
  }
  return headers ? { ...headers } : {}
}

const toBearerToken = (authorization?: string) => (authorization ? authorization.replace(/^Bearer\s+/i, '') : undefined)

const normalizePersonGeneration = (value: unknown) => {
  if (typeof value !== 'string') return undefined
  switch (value.toUpperCase()) {
    case 'ALLOW_ALL':
      return 'allow_all'
    case 'ALLOW_ADULT':
      return 'allow_adult'
    case 'DONT_ALLOW':
      return 'dont_allow'
    default:
      return value
  }
}

const normalizeAspectRatio = (value: unknown): `${number}:${number}` | undefined => {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/^ASPECT_/i, '').replace('_', ':')
  return /^\d+:\d+$/.test(normalized) ? (normalized as `${number}:${number}`) : undefined
}

const normalizeImageSize = (value: unknown) => {
  if (typeof value !== 'string') return undefined
  const normalized = value.toUpperCase()
  return ['512', '1K', '2K', '4K', '8K'].includes(normalized) ? normalized : undefined
}

const normalizeImageBackground = (value: unknown) => {
  if (typeof value !== 'string') return undefined
  const normalized = value.toUpperCase()
  return normalized === 'TRANSPARENT' || normalized === 'OPAQUE' ? normalized : undefined
}

const normalizeImageTask = (task: unknown, outputFormat: unknown) => {
  const normalized = typeof task === 'string' ? task.toUpperCase() : undefined
  if (normalized === 'UPSCALE' || normalized === 'SVG_LAYERING') return normalized
  return typeof outputFormat === 'string' && outputFormat.toLowerCase() === 'svg' ? 'SVG_LAYERING' : undefined
}

const withGoogleImageOptions = (model: ImageModelV3, providerKey: string, isGeminiImage: boolean): ImageModelV3 => ({
  specificationVersion: model.specificationVersion,
  provider: model.provider,
  modelId: model.modelId,
  maxImagesPerCall: model.maxImagesPerCall,
  doGenerate(options) {
    const providerOptions = options.providerOptions ?? {}
    const source = {
      ...(providerOptions.openai as Record<string, unknown> | undefined),
      ...(providerOptions[providerKey] as Record<string, unknown> | undefined)
    } as Record<string, unknown>
    const existingGoogle = (providerOptions.google ?? {}) as Record<string, unknown>
    const rawImageConfig = (existingGoogle.imageConfig ?? {}) as Record<string, unknown>
    const task = normalizeImageTask(rawImageConfig.task ?? source.task, source.outputFormat ?? source.output_format)
    // UPSCALE works from the source image alone; an aspectRatio would conflict with it.
    const isUpscale = task === 'UPSCALE'
    const existingImageConfig = { ...rawImageConfig }
    if (isUpscale) delete existingImageConfig.aspectRatio

    const aspectRatio = isUpscale
      ? undefined
      : (options.aspectRatio ??
        normalizeAspectRatio(options.size) ??
        normalizeAspectRatio(source.aspectRatio ?? source.aspect_ratio))
    const personGeneration = normalizePersonGeneration(source.personGeneration ?? source.person_generation)
    const imageSize = normalizeImageSize(
      source.imageResolution ?? source.imageSize ?? source.image_size ?? source.resolution
    )
    const background = normalizeImageBackground(existingImageConfig.background ?? source.background)

    const googleOptions: Record<string, unknown> = {
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(personGeneration ? { personGeneration } : {}),
      ...existingGoogle
    }

    if (
      isGeminiImage &&
      (aspectRatio || imageSize || background || task || Object.keys(existingImageConfig).length > 0)
    ) {
      googleOptions.imageConfig = {
        ...existingImageConfig,
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(imageSize ? { imageSize } : {}),
        ...(background ? { background } : {}),
        ...(task ? { task } : {})
      }
    }

    return model.doGenerate({
      ...options,
      ...(aspectRatio ? { aspectRatio, size: undefined } : {}),
      ...(isUpscale ? { aspectRatio: undefined } : {}),
      providerOptions: {
        ...providerOptions,
        google: googleOptions as Record<string, JSONValue>
      }
    })
  }
})

const createJsonHeadersGetter = (options: CherryInProviderSettings): (() => Record<string, HeaderValue>) => {
  return () => ({
    Authorization: `Bearer ${resolveApiKey(options)}`,
    ...resolveConfiguredHeaders(options.headers)
  })
}

const createAuthHeadersGetter = (options: CherryInProviderSettings): (() => Record<string, HeaderValue>) => {
  return () => ({
    Authorization: `Bearer ${resolveApiKey(options)}`,
    ...resolveConfiguredHeaders(options.headers)
  })
}

// CherryIN's Anthropic upstream rejects input_examples (#21994).
function omitToolInputExamples(options: LanguageModelV3CallOptions): LanguageModelV3CallOptions {
  if (!options.tools?.some((tool) => tool.type === 'function' && tool.inputExamples != null)) return options

  return {
    ...options,
    tools: options.tools.map((tool) => {
      if (tool.type !== 'function' || tool.inputExamples == null) return tool
      const { inputExamples, ...rest } = tool
      return rest
    })
  }
}

class CherryInAnthropicMessagesLanguageModel extends AnthropicMessagesLanguageModel {
  private prepareOptions(options: LanguageModelV3CallOptions): LanguageModelV3CallOptions {
    const prepared = omitToolInputExamples(options)
    /**
     * @quirk cherryin-sonnet-45-no-eager-tool-streaming: Strip eager_input_streaming at request and per-tool levels for Claude Sonnet 4.5 on CherryIN
     * @why CherryIN's Bedrock route for Claude Sonnet 4.5 rejects tool definitions carrying eager_input_streaming with HTTP 400
     * @revisit Remove once CherryIN's Bedrock route for Sonnet 4.5 accepts eager_input_streaming
     */
    if (!/^(?:anthropic\/)?claude-sonnet-4[.-]5(?:-\d{8})?$/i.test(this.modelId)) return prepared

    // CherryIN's Bedrock route for Sonnet 4.5 rejects the per-tool wire field.
    return {
      ...prepared,
      providerOptions: {
        ...prepared.providerOptions,
        [CHERRYIN_PROVIDER_NAME]: {
          ...prepared.providerOptions?.[CHERRYIN_PROVIDER_NAME],
          toolStreaming: false
        }
      },
      tools: prepared.tools?.map((tool) => {
        if (tool.type !== 'function' || tool.providerOptions?.anthropic?.eagerInputStreaming !== true) return tool
        return {
          ...tool,
          providerOptions: {
            ...tool.providerOptions,
            anthropic: { ...tool.providerOptions.anthropic, eagerInputStreaming: false }
          }
        }
      })
    }
  }

  override doGenerate(options: LanguageModelV3CallOptions) {
    return super.doGenerate(this.prepareOptions(options))
  }

  override doStream(options: LanguageModelV3CallOptions) {
    return super.doStream(this.prepareOptions(options))
  }
}

function includeGeminiToolPromptUsage(usage: LanguageModelV3Usage): LanguageModelV3Usage {
  const toolPrompt = usage.raw?.toolUsePromptTokenCount
  const prompt = usage.raw?.promptTokenCount ?? 0
  if (typeof toolPrompt !== 'number' || toolPrompt <= 0 || typeof prompt !== 'number' || prompt < 0) return usage

  // CherryIN bills promptTokenCount and toolUsePromptTokenCount together.
  const total = prompt + toolPrompt
  const noCache = total - (usage.inputTokens.cacheRead ?? 0)
  if (!Number.isSafeInteger(total) || noCache < 0 || total === usage.inputTokens.total) return usage
  return { ...usage, inputTokens: { ...usage.inputTokens, total, noCache } }
}

class CherryInGeminiLanguageModel extends GoogleGenerativeAILanguageModel {
  override async doGenerate(options: LanguageModelV3CallOptions) {
    const result = await super.doGenerate(options)
    return { ...result, usage: includeGeminiToolPromptUsage(result.usage) }
  }

  override async doStream(options: LanguageModelV3CallOptions) {
    const result = await super.doStream(options)
    const stream = result.stream.pipeThrough(
      new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
        transform(part, controller) {
          controller.enqueue(
            part.type === 'finish' ? { ...part, usage: includeGeminiToolPromptUsage(part.usage) } : part
          )
        }
      })
    )
    return { ...result, stream }
  }
}

export const createCherryIn = (options: CherryInProviderSettings = {}): CherryInProvider => {
  const {
    baseURL = DEFAULT_CHERRYIN_BASE_URL,
    anthropicBaseURL = DEFAULT_CHERRYIN_ANTHROPIC_BASE_URL,
    geminiBaseURL = DEFAULT_CHERRYIN_GEMINI_BASE_URL,
    fetch,
    endpointType
  } = options

  const getJsonHeaders = createJsonHeadersGetter(options)
  const getAuthHeaders = createAuthHeadersGetter(options)
  const geminiApiRoot = geminiBaseURL.replace(/\/models\/?$|\/$/, '')

  const geminiFetch = (apiModelId: string): FetchFunction | undefined => {
    const modelId = stripGooglePrefix(apiModelId)
    if (modelId === apiModelId) return fetch
    // The SDK uses bare model IDs for feature detection; the relay needs the catalog ID.
    const sdkPath = `${geminiApiRoot}/models/${modelId}:`
    const relayPath = `${geminiApiRoot}/models/${apiModelId.replace(/^models\//i, '')}:`
    return (input, init) =>
      (fetch ?? globalThis.fetch)(
        typeof input === 'string' && input.startsWith(sdkPath) ? `${relayPath}${input.slice(sdkPath.length)}` : input,
        init
      )
  }

  const url = ({ path }: { path: string; modelId: string }) => `${withoutTrailingSlash(baseURL)}${path}`

  const createAnthropicModel = (modelId: string) =>
    new CherryInAnthropicMessagesLanguageModel(modelId, {
      provider: `${CHERRYIN_PROVIDER_NAME}.anthropic`,
      baseURL: anthropicBaseURL,
      supportsStrictTools: false,
      headers: () => {
        const headers = getJsonHeaders()
        const apiKey = toBearerToken(headers.Authorization)
        return {
          ...headers,
          'x-api-key': apiKey
        }
      },
      fetch,
      supportedUrls: () => ({
        'image/*': [/^https?:\/\/.*$/]
      })
    })

  const createGeminiModel = (modelId: string) =>
    new CherryInGeminiLanguageModel(stripGooglePrefix(modelId), {
      provider: `${CHERRYIN_PROVIDER_NAME}.google`,
      baseURL: geminiApiRoot,
      headers: () => {
        const headers = getJsonHeaders()
        const apiKey = toBearerToken(headers.Authorization)
        return {
          ...headers,
          'x-goog-api-key': apiKey
        }
      },
      fetch: geminiFetch(modelId),
      generateId: generateGeminiId,
      supportedUrls: () => ({})
    })

  const createOpenAIChatModel = (modelId: string, settings: OpenAIProviderSettings = {}) =>
    new CherryInOpenAIChatLanguageModel(modelId, {
      provider: `${CHERRYIN_PROVIDER_NAME}.openai-chat`,
      url,
      headers: () => ({
        ...getJsonHeaders(),
        ...settings.headers
      }),
      fetch
    })

  const createChatModelByModelId = (modelId: string, settings: OpenAIProviderSettings = {}) => {
    if (isAnthropicModel(modelId)) {
      return createAnthropicModel(modelId)
    }
    if (isGeminiModel(modelId)) {
      return createGeminiModel(modelId)
    }
    return new OpenAIResponsesLanguageModel(modelId, {
      provider: `${CHERRYIN_PROVIDER_NAME}.openai`,
      url,
      headers: () => ({
        ...getJsonHeaders(),
        ...settings.headers
      }),
      fetch
    })
  }

  const createChatModel = (modelId: string, settings: OpenAIProviderSettings = {}) => {
    if (!endpointType) return createChatModelByModelId(modelId, settings)
    switch (endpointType) {
      case 'anthropic':
        return createAnthropicModel(modelId)
      case 'gemini':
        return createGeminiModel(modelId)
      case 'openai':
        return createOpenAIChatModel(modelId)
      case 'embedding':
        throw new Error('Use embeddingModel() for embedding endpoint type')
      case 'jina-rerank':
        throw new Error('Use rerankingModel() for jina-rerank endpoint type')
      case 'openai-response':
      default:
        return new OpenAIResponsesLanguageModel(modelId, {
          provider: `${CHERRYIN_PROVIDER_NAME}.openai`,
          url,
          headers: () => ({
            ...getJsonHeaders(),
            ...settings.headers
          }),
          fetch
        })
    }
  }

  const createCompletionModel = (modelId: string, settings: OpenAIProviderSettings = {}) =>
    new OpenAICompletionLanguageModel(modelId, {
      provider: `${CHERRYIN_PROVIDER_NAME}.completion`,
      url,
      headers: () => ({
        ...getJsonHeaders(),
        ...settings.headers
      }),
      fetch
    })

  const createEmbeddingModel = (modelId: string, settings: OpenAIProviderSettings = {}) =>
    new OpenAIEmbeddingModel(modelId, {
      provider: `${CHERRYIN_PROVIDER_NAME}.embeddings`,
      url,
      headers: () => ({
        ...getJsonHeaders(),
        ...settings.headers
      }),
      fetch
    })

  const createResponsesModel = (modelId: string) =>
    new OpenAIResponsesLanguageModel(modelId, {
      provider: `${CHERRYIN_PROVIDER_NAME}.responses`,
      url,
      headers: () => ({
        ...getJsonHeaders()
      }),
      fetch
    })

  const createImageModel = (modelId: string, settings: OpenAIProviderSettings = {}) => {
    if (endpointType === 'gemini' || isGoogleImageModel(modelId)) {
      const googleProvider = createGoogleGenerativeAI({
        apiKey: resolveApiKey(options),
        baseURL: geminiApiRoot,
        headers: {
          ...resolveConfiguredHeaders(options.headers),
          ...settings.headers
        },
        fetch: geminiFetch(modelId),
        name: `${CHERRYIN_PROVIDER_NAME}.google`
      })
      const isGeminiImage = isGoogleGeminiImageModel(modelId)
      const googleImageModel = googleProvider.image(stripGooglePrefix(modelId))
      return withGoogleImageOptions(googleImageModel, CHERRYIN_PROVIDER_NAME, isGeminiImage)
    }

    const imageFetch: FetchFunction = (input, init) => {
      if (
        modelId.startsWith('openai/gpt-image-') &&
        input === url({ path: '/images/generations', modelId }) &&
        typeof init?.body === 'string' &&
        new Headers(init.headers).get('content-type')?.startsWith('application/json')
      ) {
        // The SDK's default-format check only recognizes unprefixed GPT Image IDs.
        const body = JSON.parse(init.body)
        if (body.response_format === 'b64_json') {
          delete body.response_format
          init = { ...init, body: JSON.stringify(body) }
        }
      }
      return (fetch ?? globalThis.fetch)(input, init)
    }
    const config = {
      provider: `${CHERRYIN_PROVIDER_NAME}.image`,
      url,
      headers: () => ({
        ...getJsonHeaders(),
        ...settings.headers
      }),
      fetch: imageFetch
    }
    return isQwenImageModel(modelId)
      ? new OpenAICompatibleImageModel(modelId, config)
      : new OpenAIImageModel(modelId, config)
  }

  const createTranscriptionModel = (modelId: string) =>
    new OpenAITranscriptionModel(modelId, {
      provider: `${CHERRYIN_PROVIDER_NAME}.transcription`,
      url,
      headers: () => ({
        ...getAuthHeaders()
      }),
      fetch
    })

  const createSpeechModel = (modelId: string) =>
    new OpenAISpeechModel(modelId, {
      provider: `${CHERRYIN_PROVIDER_NAME}.speech`,
      url,
      headers: () => ({
        ...getJsonHeaders()
      }),
      fetch
    })

  const createRerankingModel = (modelId: string) =>
    new OpenAICompatibleRerankingModel(modelId, {
      provider: `${CHERRYIN_PROVIDER_NAME}.rerank`,
      url,
      headers: getJsonHeaders,
      fetch
    })

  const provider = (modelId: string, settings?: OpenAIProviderSettings) => createChatModel(modelId, settings)
  provider.specificationVersion = 'v3' as const
  provider.languageModel = createChatModel
  provider.chat = createOpenAIChatModel

  provider.responses = createResponsesModel
  provider.completion = createCompletionModel

  provider.embedding = createEmbeddingModel
  provider.embeddingModel = createEmbeddingModel

  provider.image = createImageModel
  provider.imageModel = createImageModel

  provider.transcription = createTranscriptionModel
  provider.transcriptionModel = createTranscriptionModel

  provider.speech = createSpeechModel
  provider.speechModel = createSpeechModel

  provider.rerankingModel = createRerankingModel

  return provider
}

export const cherryIn = createCherryIn()

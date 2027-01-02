import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3Prompt,
  type LanguageModelV3FunctionTool,
  type LanguageModelV3GenerateResult,
  type LanguageModelV3StreamPart,
  type LanguageModelV3StreamResult,
  type ProviderV3,
  type SharedV3Warning,
  UnsupportedFunctionalityError
} from '@ai-sdk/provider'
import { type FetchFunction, generateId } from '@ai-sdk/provider-utils'

import { application } from '@application'
import {
  LLM_CONTEXT_OVERFLOW,
  LLM_INCOMPATIBLE_RUNTIME,
  LLM_OFFLOAD_FAILED,
  extractIncompatibleRuntimeDetail,
  resolveLocalLlmModel
} from '@main/ai/localModel'
import { t } from '@main/i18n'
import { ProviderContextOverflowError } from '@shared/ai/providerError'
import { LOCAL_LLM_PROVIDER_ID, localLlmProgressKey, type LocalLlmModel } from '@shared/data/presets/localLlm'
import { parseDataUrl } from '@shared/utils/dataUrl'

/**
 * `LanguageModelV3` over the `inference.llm` utility process. The model id is the
 * local-model bundle id; media travels inline with the conversation in its original order.
 */
class LocalLlmLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = 'v3'
  readonly provider = LOCAL_LLM_PROVIDER_ID
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    private readonly utilityTask?: boolean
  ) {}

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    return this.generate(options)
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const readerCancellation = new AbortController()
    const abortSignal = options.abortSignal
      ? AbortSignal.any([options.abortSignal, readerCancellation.signal])
      : readerCancellation.signal
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: async (controller) => {
        try {
          await this.generate({ ...options, abortSignal }, (part) => {
            if (!readerCancellation.signal.aborted) controller.enqueue(part)
          })
          if (readerCancellation.signal.aborted) return
        } catch (error) {
          if (readerCancellation.signal.aborted) return
          controller.enqueue({ type: 'error', error })
        }
        controller.close()
      },
      cancel: (reason) => readerCancellation.abort(reason)
    })
    return { stream }
  }

  private async generate(
    options: LanguageModelV3CallOptions,
    onEvent?: (part: LanguageModelV3StreamPart) => void
  ): Promise<LanguageModelV3GenerateResult> {
    const model = resolveLocalLlmModel(this.modelId)
    const warnings = unsupportedOptionWarnings(options, model)
    const localOptions = options.providerOptions?.[LOCAL_LLM_PROVIDER_ID]
    const sessionId = localOptions?.agentSessionId
    const refusal =
      !this.utilityTask && (localOptions?.localToolRefusal === 'stop' || localOptions?.localToolRefusal === 'text-only')
        ? localOptions.localToolRefusal
        : undefined
    // The approval card already records the result. A second inference can contradict a final refusal.
    if (refusal === 'stop' && options.prompt.at(-1)?.role === 'tool') {
      const finishReason = { unified: 'stop' as const, raw: undefined }
      const usage = {
        inputTokens: { total: 0, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 0, text: undefined, reasoning: undefined }
      }
      onEvent?.({ type: 'stream-start', warnings })
      onEvent?.({ type: 'finish', finishReason, usage })
      return { content: [], finishReason, usage, warnings }
    }
    const choice = refusal ? { type: 'none' as const } : options.toolChoice
    const tools =
      choice?.type === 'none'
        ? undefined
        : options.tools?.filter((tool): tool is LanguageModelV3FunctionTool => {
            if (tool.type === 'function') return true
            warnings.push({ type: 'unsupported', feature: `provider tool ${tool.name}` })
            return false
          })

    const selected =
      model?.supportsToolChoice && choice?.type === 'tool'
        ? tools?.filter((tool) => tool.name === choice.toolName)
        : tools
    const requireTool = choice?.type === 'tool' || choice?.type === 'required'
    const withoutToolSupport = model && !model.functionCall
    if (requireTool && (withoutToolSupport || !selected?.length)) {
      throw new UnsupportedFunctionalityError({
        functionality: 'required tool calls for ' + (model?.name ?? this.modelId)
      })
    }
    if (withoutToolSupport && tools?.length) warnings.push({ type: 'unsupported', feature: 'tools' })
    const { abortSignal, headers: _headers, ...call } = options
    const input = {
      ...call,
      ...(this.utilityTask && { utilityTask: true }),
      providerOptions: this.utilityTask
        ? undefined
        : localOptions && {
            [LOCAL_LLM_PROVIDER_ID]: model?.supportsGenerationControls
              ? localOptions
              : { ...localOptions, minP: undefined }
          },
      ...(!model?.supportsGenerationControls && {
        stopSequences: undefined,
        frequencyPenalty: undefined,
        seed: undefined
      }),
      prompt: inlinePrompt(call.prompt, model),
      tools: !withoutToolSupport && selected?.length ? selected : undefined,
      toolChoice: model?.supportsToolChoice ? choice : undefined
    }
    onEvent?.({ type: 'stream-start', warnings })
    const preparation =
      !this.utilityTask && typeof sessionId === 'string' ? trackPreparation(sessionId, abortSignal) : undefined
    try {
      const result = await application.get('LlmInferenceService').generate(this.modelId, input, {
        signal: abortSignal,
        onProgress: preparation?.onProgress,
        onEvent:
          onEvent &&
          ((part) => {
            preparation?.clear()
            onEvent(part)
          })
      })
      return warnings.length ? { ...result, warnings: [...warnings, ...result.warnings] } : result
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (code === LLM_CONTEXT_OVERFLOW) {
        // Structured overflow lets recovery layers act while keeping retries off for blind resends.
        throw new ProviderContextOverflowError({
          message: (error as Error).message,
          url: LOCAL_LLM_PROVIDER_ID,
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
          data: { error: { code: 'context_length_exceeded' } },
          cause: error
        })
      }
      if (code === LLM_INCOMPATIBLE_RUNTIME) {
        // remoteError strips custom fields across worker IPC, so parse the message when detail is absent.
        const rawDetail = (error as { detail?: unknown }).detail
        const detail =
          typeof rawDetail === 'string' && rawDetail.trim()
            ? rawDetail.trim()
            : extractIncompatibleRuntimeDetail(error instanceof Error ? error.message : '')
        throw new APICallError({
          message: detail
            ? t('local_model.errors.incompatible_runtime_detail', { detail })
            : t('local_model.errors.incompatible_runtime'),
          url: LOCAL_LLM_PROVIDER_ID,
          requestBodyValues: {},
          statusCode: 422,
          isRetryable: false,
          cause: error
        })
      }
      if (code !== LLM_OFFLOAD_FAILED) throw error
      // A 400 the same prompt can never pass, so retry layers and the agent gateway give up at once.
      throw new APICallError({
        message: t('local_model.errors.offload'),
        url: LOCAL_LLM_PROVIDER_ID,
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
        cause: error
      })
    } finally {
      preparation?.clear()
    }
  }
}

function trackPreparation(sessionId: string, signal?: AbortSignal) {
  if (signal?.aborted) return
  const key = localLlmProgressKey(sessionId)
  const requestId = generateId()
  const cache = application.get('CacheService')
  let active = true
  const clear = () => {
    if (!active) return
    active = false
    signal?.removeEventListener('abort', clear)
    if (cache.getShared(key)?.requestId === requestId) cache.deleteShared(key)
  }
  cache.setShared(key, { requestId })
  signal?.addEventListener('abort', clear, { once: true })
  return {
    clear,
    onProgress(percent: number) {
      if (!active) return
      const current = cache.getShared(key)
      if (current?.requestId === requestId && current.percent !== percent) cache.setShared(key, { requestId, percent })
    }
  }
}

// URL objects cannot cross the worker boundary. Keep SDK message parts and tool IDs intact.
function inlinePrompt(prompt: LanguageModelV3Prompt, model?: LocalLlmModel): LanguageModelV3Prompt {
  const calls = new Set<string>()
  return prompt.map((message) => {
    if (message.role === 'system') return message
    if (message.role === 'user')
      return {
        ...message,
        content: message.content.map((part) => {
          if (part.type !== 'file') return part
          const { mediaType, data } = part
          if (!model?.inputModalities.some((item) => item !== 'text' && mediaType.startsWith(item + '/')))
            throw new UnsupportedFunctionalityError({
              functionality: `${mediaType} input for ${model?.name ?? 'local model'}`
            })
          const value = data instanceof Uint8Array ? Buffer.from(data).toString('base64') : data.toString()
          const parsed = parseDataUrl(value)
          const base64 = parsed ? (parsed.isBase64 ? parsed.data : undefined) : value
          if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64))
            throw new UnsupportedFunctionalityError({ functionality: 'local model attachments without inline bytes' })
          return { ...part, data: base64 }
        })
      }
    for (const part of message.content) {
      if (part.type === 'tool-call') calls.add(part.toolCallId)
      if (part.type === 'tool-result' && !calls.has(part.toolCallId))
        throw new UnsupportedFunctionalityError({ functionality: 'tool results without their call' })
      if (message.role === 'assistant' && !['text', 'reasoning', 'tool-call'].includes(part.type))
        throw new UnsupportedFunctionalityError({ functionality: part.type + ' parts' })
    }
    return message
  })
}

function unsupportedOptionWarnings(options: LanguageModelV3CallOptions, model?: LocalLlmModel): SharedV3Warning[] {
  const used = {
    toolChoice:
      !model?.supportsToolChoice && (options.toolChoice?.type === 'required' || options.toolChoice?.type === 'tool'),
    stopSequences: !model?.supportsGenerationControls && Boolean(options.stopSequences?.length),
    frequencyPenalty: !model?.supportsGenerationControls && options.frequencyPenalty !== undefined,
    seed: !model?.supportsGenerationControls && options.seed !== undefined,
    responseFormat: options.responseFormat?.type === 'json'
  }
  return Object.entries(used)
    .filter(([, isUsed]) => isUsed)
    .map(([feature]): SharedV3Warning => ({ type: 'unsupported', feature }))
}

export interface LocalLlmProviderSettings {
  utilityTask?: boolean
  /** Accepted for provider settings compatibility. The worker manages its own loopback credentials. */
  apiKey?: string
  /** The worker connects directly to the local runtime, independently of provider networking. */
  fetch?: FetchFunction
}

/** Chat-only `ProviderV3` for models installed through Local Models. */
export function createLocalLlmProvider(settings: LocalLlmProviderSettings = {}): ProviderV3 {
  const unsupported = (capability: string) => (): never => {
    throw new Error(`local-llm provider only supports chat models, not ${capability}`)
  }
  return {
    specificationVersion: 'v3',
    languageModel: (modelId) => new LocalLlmLanguageModel(modelId, settings.utilityTask),
    embeddingModel: unsupported('embedding models'),
    imageModel: unsupported('image models')
  }
}

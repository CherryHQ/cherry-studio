import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage
} from '@ai-sdk/provider'

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function toFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

const wrappedOpenAIUsageModels = new WeakSet<LanguageModelV3>()
const wrappedOpenAIUsageProviders = new WeakSet<object>()
const LANGUAGE_MODEL_PROVIDER_METHODS = new Set<PropertyKey>([
  'languageModel',
  'chat',
  'chatModel',
  'responses',
  'completion',
  'completionModel'
])

/**
 * Normalizes OpenAI-dialect usage so contradictory splits clear all three cache
 * breakdown buckets (`cacheRead`, `cacheWrite`, `noCache`), missing cache-read
 * counts remain undefined while preserving explicit `0` (and write-only
 * `noCache` deductions), and synthesized zero `cacheWrite` counts are cleared.
 */
export function normalizeOpenAIUsage(usage: LanguageModelV3Usage): LanguageModelV3Usage {
  if (!usage || !isRecord(usage.raw)) return usage

  const { raw, inputTokens } = usage
  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined
  const inputDetails = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined
  const rawRead =
    toFiniteNumber(raw.prompt_cache_hit_tokens) ??
    toFiniteNumber(promptDetails?.cached_tokens) ??
    toFiniteNumber(promptDetails?.cache_read_tokens) ??
    toFiniteNumber(inputDetails?.cache_read_input_tokens) ??
    toFiniteNumber(inputDetails?.cached_tokens) ??
    toFiniteNumber(inputDetails?.cache_read_tokens) ??
    toFiniteNumber(raw.cache_read_input_tokens)
  const rawWrite =
    toFiniteNumber(promptDetails?.cache_write_tokens) ??
    toFiniteNumber(promptDetails?.cached_creation_tokens) ??
    toFiniteNumber(promptDetails?.cache_creation_input_tokens) ??
    toFiniteNumber(promptDetails?.cache_creation_tokens) ??
    toFiniteNumber(inputDetails?.cache_write_tokens) ??
    toFiniteNumber(inputDetails?.cached_creation_tokens) ??
    toFiniteNumber(inputDetails?.cache_creation_input_tokens) ??
    toFiniteNumber(inputDetails?.cache_creation_tokens) ??
    toFiniteNumber(raw.cache_creation_input_tokens)

  const total = inputTokens.total
  const cacheWrite = inputTokens.cacheWrite
  const effectiveCacheWrite = rawWrite === undefined && cacheWrite === 0 ? undefined : cacheWrite

  const isContradictory =
    (typeof total === 'number' && total < 0) ||
    (rawRead !== undefined && rawRead < 0) ||
    (effectiveCacheWrite !== undefined && effectiveCacheWrite < 0) ||
    (typeof total === 'number' && (rawRead ?? 0) + (effectiveCacheWrite ?? 0) > total)

  if (isContradictory) {
    if (
      inputTokens.cacheRead === undefined &&
      inputTokens.cacheWrite === undefined &&
      inputTokens.noCache === undefined
    ) {
      return usage
    }
    return {
      ...usage,
      inputTokens: {
        ...inputTokens,
        cacheRead: undefined,
        cacheWrite: undefined,
        noCache: undefined
      }
    }
  }

  if (rawRead === undefined) {
    const nextNoCache = effectiveCacheWrite === undefined ? undefined : inputTokens.noCache
    if (
      inputTokens.cacheRead === undefined &&
      inputTokens.cacheWrite === effectiveCacheWrite &&
      inputTokens.noCache === nextNoCache
    ) {
      return usage
    }
    return {
      ...usage,
      inputTokens: {
        ...inputTokens,
        cacheRead: undefined,
        cacheWrite: effectiveCacheWrite,
        noCache: nextNoCache
      }
    }
  }

  if (inputTokens.cacheWrite !== effectiveCacheWrite) {
    return {
      ...usage,
      inputTokens: {
        ...inputTokens,
        cacheWrite: effectiveCacheWrite
      }
    }
  }

  return usage
}

/**
 * Proxies an OpenAI-dialect AI SDK provider so language models returned from
 * callable calls or model factories normalize cache usage while preserving
 * `.tools`, image/embedding/video models, and other properties.
 */
export function wrapOpenAIUsageProvider<T extends object>(provider: T): T {
  if (wrappedOpenAIUsageProviders.has(provider)) return provider

  const wrapped = new Proxy(provider, {
    apply(target, thisArg, argArray) {
      return wrapOpenAIUsageModel(
        Reflect.apply(target as unknown as (...args: unknown[]) => LanguageModelV3, thisArg, argArray)
      )
    },
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value === 'function' && LANGUAGE_MODEL_PROVIDER_METHODS.has(prop)) {
        return (...args: unknown[]) => wrapOpenAIUsageModel(value.apply(target, args))
      }
      return value
    }
  })

  wrappedOpenAIUsageProviders.add(wrapped)
  return wrapped
}

/**
 * Wraps a `LanguageModelV3` to normalize OpenAI/Azure cache-read usage on both
 * `doGenerate` results and `doStream` `finish` chunks.
 */
export function wrapOpenAIUsageModel(model: LanguageModelV3): LanguageModelV3 {
  if (wrappedOpenAIUsageModels.has(model)) return model

  const wrapped: LanguageModelV3 = {
    get specificationVersion() {
      return model.specificationVersion
    },
    get provider() {
      return model.provider
    },
    get modelId() {
      return model.modelId
    },
    get supportedUrls() {
      return model.supportedUrls
    },
    async doGenerate(options: LanguageModelV3CallOptions) {
      const result = await model.doGenerate(options)
      return { ...result, usage: normalizeOpenAIUsage(result.usage) }
    },
    async doStream(options: LanguageModelV3CallOptions) {
      const result = await model.doStream(options)
      const stream = result.stream.pipeThrough(
        new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(chunk, controller) {
            controller.enqueue(chunk.type === 'finish' ? { ...chunk, usage: normalizeOpenAIUsage(chunk.usage) } : chunk)
          }
        })
      )
      return { ...result, stream }
    }
  }

  wrappedOpenAIUsageModels.add(wrapped)
  return wrapped
}

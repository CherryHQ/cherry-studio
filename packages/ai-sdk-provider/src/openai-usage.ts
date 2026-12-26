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

/**
 * Normalizes `@ai-sdk/openai` / `@ai-sdk/azure` usage so missing or contradictory
 * cache-read counts leave `cacheRead` and `noCache` undefined while preserving
 * explicit `0` (and write-only `noCache` deductions).
 */
export function normalizeOpenAIUsage(usage: LanguageModelV3Usage): LanguageModelV3Usage {
  if (!usage || !isRecord(usage.raw)) return usage

  const { raw, inputTokens } = usage
  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined
  const inputDetails = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined
  const rawRead =
    toFiniteNumber(promptDetails?.cached_tokens) ??
    toFiniteNumber(promptDetails?.cache_read_tokens) ??
    toFiniteNumber(inputDetails?.cached_tokens) ??
    toFiniteNumber(inputDetails?.cache_read_tokens) ??
    toFiniteNumber(raw.cache_read_input_tokens)

  const total = inputTokens.total
  const cacheWrite = inputTokens.cacheWrite

  if (rawRead === undefined) {
    const nextNoCache = cacheWrite === undefined ? undefined : inputTokens.noCache
    if (inputTokens.cacheRead === undefined && inputTokens.noCache === nextNoCache) return usage
    return {
      ...usage,
      inputTokens: {
        ...inputTokens,
        cacheRead: undefined,
        noCache: nextNoCache
      }
    }
  }

  if (rawRead < 0 || (typeof total === 'number' && rawRead + (cacheWrite ?? 0) > total)) {
    if (inputTokens.cacheRead === undefined && inputTokens.noCache === undefined) return usage
    return {
      ...usage,
      inputTokens: {
        ...inputTokens,
        cacheRead: undefined,
        noCache: undefined
      }
    }
  }

  return usage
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

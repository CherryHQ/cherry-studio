import type { OpenAICompatibleProviderSettings } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3Usage } from '@ai-sdk/provider'

export type OpenAICompatibleChatUsage = Parameters<NonNullable<OpenAICompatibleProviderSettings['convertUsage']>>[0]

/**
 * `convertUsage` hook for `@ai-sdk/openai-compatible`.
 *
 * Preserves explicit `prompt_tokens_details.cached_tokens` (including `0` for
 * a real zero-hit request) while leaving `cacheRead` and `noCache` undefined
 * when cache details are omitted or out of range (`< 0` or `> prompt_tokens`),
 * preserving `total` and `raw`.
 */
export function convertOpenAICompatibleChatUsage(usage: OpenAICompatibleChatUsage): LanguageModelV3Usage {
  if (usage == null) {
    return {
      inputTokens: {
        total: undefined,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined
      },
      outputTokens: {
        total: undefined,
        text: undefined,
        reasoning: undefined
      },
      raw: undefined
    }
  }

  const promptTokens = usage.prompt_tokens ?? 0
  const completionTokens = usage.completion_tokens ?? 0
  const rawCacheReadTokens = usage.prompt_tokens_details?.cached_tokens ?? undefined
  const hasValidCacheRead =
    typeof rawCacheReadTokens === 'number' &&
    Number.isFinite(rawCacheReadTokens) &&
    rawCacheReadTokens >= 0 &&
    rawCacheReadTokens <= promptTokens
  const cacheReadTokens = hasValidCacheRead ? rawCacheReadTokens : undefined
  const noCacheTokens = hasValidCacheRead ? promptTokens - rawCacheReadTokens : undefined
  const reasoningTokens = usage.completion_tokens_details?.reasoning_tokens ?? 0

  return {
    inputTokens: {
      total: promptTokens,
      noCache: noCacheTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: undefined
    },
    outputTokens: {
      total: completionTokens,
      text: Math.max(0, completionTokens - reasoningTokens),
      reasoning: reasoningTokens
    },
    raw: usage as LanguageModelV3Usage['raw']
  }
}

/**
 * Reasoning-model request-body conversion for `@ai-sdk/openai-compatible`.
 *
 * OpenAI reasoning models (o1, o3, o4-mini, GPT-5) reject `max_tokens` and
 * require `max_completion_tokens` instead. The compatible SDK always sends
 * `max_tokens`, so this `transformRequestBody` hook rewrites the field for
 * matching models and removes conflicting legacy limits when both are present.
 */

import type { OpenAICompatibleChatLanguageModel } from '@ai-sdk/openai-compatible'

type RequestBodyTransform = NonNullable<
  ConstructorParameters<typeof OpenAICompatibleChatLanguageModel>[1]['transformRequestBody']
>

/**
 * Detect OpenAI reasoning models that require `max_completion_tokens` instead of
 * `max_tokens`. Matches the pattern used internally by `@ai-sdk/openai`.
 */
export function isOpenAIReasoningModelId(modelId: string): boolean {
  const id = modelId.toLowerCase().replace(/^openai[/:]/, '')
  return (
    id.startsWith('o1') ||
    id.startsWith('o3') ||
    id.startsWith('o4-mini') ||
    id.startsWith('gpt-6') ||
    (id.startsWith('gpt-5') && !id.startsWith('gpt-5-chat'))
  )
}

/**
 * `transformRequestBody` hook for `@ai-sdk/openai-compatible`: rewrites
 * `max_tokens` → `max_completion_tokens` for OpenAI reasoning models.
 */
export function applyReasoningModelMaxTokensConversion(
  args: Parameters<RequestBodyTransform>[0]
): ReturnType<RequestBodyTransform> {
  if (typeof args.model !== 'string') return args
  if (args.max_tokens == null) return args
  if (args.max_completion_tokens == null && !isOpenAIReasoningModelId(args.model)) return args
  const { max_tokens, ...rest } = args
  // An explicit completion limit takes precedence over the SDK-derived legacy limit.
  return args.max_completion_tokens != null ? rest : { ...rest, max_completion_tokens: max_tokens }
}

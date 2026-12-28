/**
 * Reasoning-model request-body conversion for `@ai-sdk/openai-compatible`.
 *
 * OpenAI reasoning models (o1, o3, o4-mini, GPT-5) reject `max_tokens` and
 * require `max_completion_tokens` instead. The compatible SDK always sends
 * `max_tokens`, so this `transformRequestBody` hook rewrites the field for
 * matching models and removes conflicting legacy limits when both are present.
 */

function matchesOpenAIReasoningName(id: string): boolean {
  return (
    id.startsWith('o1') ||
    id.startsWith('o3') ||
    id.startsWith('o4-mini') ||
    id.startsWith('gpt-6') ||
    (id.startsWith('gpt-5') && !id.startsWith('gpt-5-chat'))
  )
}

/**
 * Detect OpenAI reasoning models that require `max_completion_tokens` instead of
 * `max_tokens`. Matches the pattern used internally by `@ai-sdk/openai`, plus
 * relay/aggregator namespaces (`external/gpt-5.6-luna`, `openai:gpt-6.1-sol`).
 */
export function isOpenAIReasoningModelId(modelId: string): boolean {
  const segment = modelId.toLowerCase().split('/').pop() ?? ''
  if (matchesOpenAIReasoningName(segment)) return true
  const colonIndex = segment.indexOf(':')
  return colonIndex >= 0 && matchesOpenAIReasoningName(segment.slice(colonIndex + 1))
}

/**
 * `transformRequestBody` hook for `@ai-sdk/openai-compatible`: rewrites
 * `max_tokens` → `max_completion_tokens` for OpenAI reasoning models.
 */
export function applyReasoningModelMaxTokensConversion(args: Record<string, any>): Record<string, any> {
  if (typeof args.model !== 'string') return args
  if (args.max_tokens == null) return args
  if (args.max_completion_tokens == null && !isOpenAIReasoningModelId(args.model)) return args
  const { max_tokens, ...rest } = args
  // An explicit completion limit takes precedence over the SDK-derived legacy limit.
  return args.max_completion_tokens != null ? rest : { ...rest, max_completion_tokens: max_tokens }
}

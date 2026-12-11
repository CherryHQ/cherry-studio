export const ANTHROPIC_INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14'
export const ANTHROPIC_WEB_SEARCH_BETA = 'web-search-2025-03-05'

export interface AnthropicBetaHeaderOptions {
  readonly isClaude45Reasoning: boolean
  readonly isClaude4Series: boolean
  readonly isVertex?: boolean
  readonly isBedrock?: boolean
  readonly serverWebSearch?: boolean
}

export function resolveAnthropicBetaHeaders({
  isClaude45Reasoning,
  isClaude4Series,
  isVertex = false,
  isBedrock = false,
  serverWebSearch = false
}: AnthropicBetaHeaderOptions): string[] {
  const headers: string[] = []

  // Claude 4.5 reasoning with native function-calling tool use — NOT on Vertex / Bedrock
  // (those providers handle interleaved thinking differently).
  if (isClaude45Reasoning && !isVertex && !isBedrock) {
    headers.push(ANTHROPIC_INTERLEAVED_THINKING_BETA)
  }

  // Claude 4 series on Vertex when the request actually routes web search to the server side.
  if (isClaude4Series && isVertex && serverWebSearch) {
    headers.push(ANTHROPIC_WEB_SEARCH_BETA)
  }

  return headers
}

export function mergeAnthropicBetaHeader(
  headers: Record<string, string> | undefined,
  betas: readonly string[]
): Record<string, string> | undefined {
  if (betas.length === 0) return headers
  return {
    ...headers,
    'anthropic-beta': betas.join(',')
  }
}

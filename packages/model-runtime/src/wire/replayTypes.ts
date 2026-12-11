import type { LanguageModelV3Message, LanguageModelV3Prompt, SharedV3ProviderMetadata } from '@ai-sdk/provider'

export type AssistantPart = Extract<LanguageModelV3Message, { role: 'assistant' }>['content'][number]

export type ReplayBinding = 'none' | 'plain-reasoning' | 'opaque-state'

const BINDING_RANK: Record<ReplayBinding, number> = {
  none: 0,
  'plain-reasoning': 1,
  'opaque-state': 2
}

/** Return the stronger binding in the monotonic lattice `none < plain-reasoning < opaque-state`. */
export function maxReplayBinding(a: ReplayBinding, b: ReplayBinding): ReplayBinding {
  return BINDING_RANK[a] >= BINDING_RANK[b] ? a : b
}

/** Read a block's replay binding, accepting both current `replayBinding` and legacy boolean flags. */
export function readReplayBinding(cherry: Record<string, unknown> | undefined): ReplayBinding {
  if (!cherry || typeof cherry.replayRouteId !== 'string') return 'none'
  if (
    cherry.replayBinding === 'opaque-state' ||
    cherry.replayBinding === 'plain-reasoning' ||
    cherry.replayBinding === 'none'
  ) {
    return cherry.replayBinding
  }
  if (cherry.replayRequiresRoute === false) return 'none'
  if (cherry.replayPlainReasoning === true) return 'plain-reasoning'
  return 'opaque-state'
}

export interface ReplayContract<TEndpoint = string> {
  endpoint: TEndpoint | undefined
  hasOpaqueState: (metadata: SharedV3ProviderMetadata | undefined) => boolean
  omitOpaqueState?: (part: Exclude<AssistantPart, { type: 'reasoning' }>) => AssistantPart
  isLegacyForeign?: (part: AssistantPart) => boolean
  tracksPlainReasoning: boolean
  requiresPlainToolReasoning: boolean
  responsesOptionsKey?: string
  filterCurrentTurn: boolean
}

export interface ActiveToolStep<Target> {
  routeId: string
  binding: Exclude<ReplayBinding, 'none'>
  toolCallIds: readonly string[]
  target: Target
}

export type ContinuationDecision<Target> =
  | { kind: 'use-target' }
  | { kind: 'pin-origin'; routeId: string; target: Target }

export class ToolContinuationRouteError extends Error {
  constructor() {
    super('The route required to continue this tool call is unavailable. The tool results were retained.')
    this.name = 'ToolContinuationRouteError'
  }
}

/** Decide whether an active tool continuation must pin its source route or can run on the target route. */
export function decideContinuationRoute<Target>(input: {
  steps: readonly ActiveToolStep<Target>[]
  completedToolCallIds: ReadonlySet<string>
  targetRequiresPlainReasoning: boolean
}): ContinuationDecision<Target> {
  let pinned: { routeId: string; target: Target } | undefined
  for (const step of input.steps) {
    if (step.binding === 'plain-reasoning' && !input.targetRequiresPlainReasoning) continue
    if (!step.toolCallIds.some((id) => input.completedToolCallIds.has(id))) continue
    if (pinned && pinned.routeId !== step.routeId) throw new ToolContinuationRouteError()
    pinned = { routeId: step.routeId, target: step.target }
  }
  return pinned ? { kind: 'pin-origin', ...pinned } : { kind: 'use-target' }
}

export function isReplayUserMessage(
  message: LanguageModelV3Message
): message is Extract<LanguageModelV3Message, { role: 'user' }> {
  return message.role === 'user' && message.providerOptions?.cherry?.toolResultMedia !== true
}

function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i])) return i
  }
  return -1
}

export function getPendingReplayRoute(
  prompt: LanguageModelV3Prompt,
  options?: { targetRequiresPlainReasoning?: boolean }
): string | undefined {
  const active = prompt.slice(findLastIndex(prompt, isReplayUserMessage) + 1)
  const completedToolCallIds = new Set(
    active.flatMap((message) =>
      message.role === 'tool'
        ? message.content.flatMap((part) => (part.type === 'tool-result' ? [part.toolCallId] : []))
        : []
    )
  )
  const steps: ActiveToolStep<string>[] = active
    .filter((message) => message.role === 'assistant')
    .flatMap((message) => {
      const toolCallIds = message.content.flatMap((part) =>
        part.type === 'tool-call' && !part.providerExecuted ? [part.toolCallId] : []
      )
      return message.content.flatMap((part) => {
        const cherry = part.providerOptions?.cherry
        const routeId = cherry?.replayRouteId
        const binding = readReplayBinding(cherry)
        return typeof routeId === 'string' && binding !== 'none'
          ? [{ routeId, binding, toolCallIds, target: routeId }]
          : []
      })
    })
  const decision = decideContinuationRoute({
    steps,
    completedToolCallIds,
    targetRequiresPlainReasoning: options?.targetRequiresPlainReasoning ?? true
  })
  return decision.kind === 'pin-origin' ? decision.routeId : undefined
}

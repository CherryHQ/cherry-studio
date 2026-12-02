import type { LanguageModelV3Message, SharedV3ProviderMetadata } from '@ai-sdk/provider'

import type { EndpointType } from '@shared/data/types/model'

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

export interface ReplayContract {
  endpoint: EndpointType | undefined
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

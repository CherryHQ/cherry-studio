import type { OperationResult, ThreadContextUsage } from '@cherrystudio/agent-runtime'

/** Product model association for a harness-owned context reading. */
export interface AgentSessionContextUsage {
  readonly modelId?: string
  /** Session that owns a cached reading; stamped when the runtime publishes it. */
  readonly sessionId?: string
  readonly result: OperationResult<ThreadContextUsage>
}

export const AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY = (sessionId: string) =>
  `agent.session.context_usage.${sessionId}` as const

/**
 * Explicit native invalidations that must clear a cached confirmed reading (#26743).
 *
 * ACP emits `missing-native-context-or-model` with a model-change message when the native model
 * switches while the execution id (`runtime:<agent-id>`) stays the same; Claude Code emits
 * `model-changed` / `compacted` / `reset` when the context it measured is no longer valid. Every
 * other non-confirmed result is a transient measurement failure (e.g. Claude `native-error` from
 * a failed turn-completion read) and must retain the last confirmed reading.
 */
export function isExplicitContextUsageInvalidation(result: OperationResult<ThreadContextUsage>): boolean {
  if (result.status === 'confirmed') return false
  const { code, message } = result.error
  if (code === 'model-changed' || code === 'compacted' || code === 'reset') return true
  return code === 'missing-native-context-or-model' && message.includes('Model changed')
}

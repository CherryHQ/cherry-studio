import type { OperationResult, ThreadContextUsage } from '@cherrystudio/agent-runtime'

/**
 * Explicit native invalidations that must clear a cached confirmed reading (#26743).
 *
 * ACP emits `missing-native-context-or-model` with a model-change message when the native model
 * switches while the execution id (`runtime:<agent-id>`) stays the same; Claude Code emits
 * `model-changed` / `compacted` / `reset` when the context it measured is no longer valid; Pi
 * Durable emits `committed` when a native commit (including automatic compaction) changes the
 * measured history. Every other non-confirmed result is a transient measurement failure (e.g.
 * Claude `native-error` from a failed turn-completion read, or a superseded passive Pi Durable
 * read returning `context-changed`) and must retain the last confirmed reading.
 */
export function isExplicitContextUsageInvalidation(result: OperationResult<ThreadContextUsage>): boolean {
  if (result.status === 'confirmed') return false
  const { code, message } = result.error
  if (code === 'model-changed' || code === 'compacted' || code === 'reset' || code === 'committed') return true
  return code === 'missing-native-context-or-model' && message.includes('Model changed')
}

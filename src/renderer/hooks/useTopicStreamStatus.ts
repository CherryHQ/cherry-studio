// Per-topic stream state. Main owns the shared status entry (incl.
// `lastCompletedAt`); the "last completion this window has acknowledged"
// marker is a separate cross-window shared cache key.

import { useCallback, useEffect, useMemo, useRef } from 'react'

import { cacheService } from '@renderer/data/CacheService'
import { useSharedCacheSelector } from '@renderer/data/hooks/useCache'
import { type ActiveExecution, classifyTurn, type TopicStreamStatus } from '@shared/ai/transport'
import { topicLastSeenCompletionCacheKey, topicStreamStatusCacheKey } from '@shared/data/cache/cacheKey'

interface TopicStreamStatusView {
  status: TopicStreamStatus | undefined
  activeExecutions: ActiveExecution[]
  /**
   * Survives the exec's own terminal status — MCP `needsApproval` ends the
   * stream via `done` while still awaiting. Single cross-window authority
   * for "which message is the approval anchor".
   */
  awaitingApprovalAnchors: ActiveExecution[]
  isPending: boolean
  lastCompletedAt: number | null
  /**
   * `done` AND this window's `lastSeenCompletion` does not match the
   * authoritative `lastCompletedAt`. Read-receipt model: per-completion
   * identity rather than a sticky 1-bit "ever seen" gate.
   */
  isFulfilled: boolean
  markSeen: () => void
}

export function useTopicStreamStatus(topicId: string): TopicStreamStatusView {
  const [entry, lastSeenCompletion] = useSharedCacheSelector(
    topicId ? ([topicStreamStatusCacheKey(topicId), topicLastSeenCompletionCacheKey(topicId)] as const) : ([] as const),
    ([status, seen]) => [status, seen ?? null] as const
  )

  const status = entry?.status
  const lastCompletedAt = entry?.lastCompletedAt ?? null
  const activeExecutions = useMemo(() => entry?.activeExecutions ?? [], [entry])
  const awaitingApprovalAnchors = useMemo(() => entry?.awaitingApprovalAnchors ?? [], [entry])

  const flags = classifyTurn(status)
  const isPending = flags.isStreamLive
  const isFulfilled = status === 'done' && lastCompletedAt !== lastSeenCompletion

  const markSeen = useCallback(() => {
    if (topicId && lastCompletedAt != null && lastCompletedAt !== lastSeenCompletion) {
      cacheService.setShared(topicLastSeenCompletionCacheKey(topicId), lastCompletedAt)
    }
  }, [lastCompletedAt, lastSeenCompletion, topicId])

  return { status, activeExecutions, awaitingApprovalAnchors, isPending, lastCompletedAt, isFulfilled, markSeen }
}

function useTopicStatusEntry(topicId: string) {
  return useSharedCacheSelector(topicId ? [topicStreamStatusCacheKey(topicId)] : [], ([entry]) => entry)
}

export function useTopicAwaitingApproval(topicId: string): boolean {
  const entry = useTopicStatusEntry(topicId)

  return classifyTurn(entry?.status).isAwaitingApproval
}

// Fire `refresh` once when a live turn pauses for approval.
// useHistoryReplies handles settled attempts once history can display them.
export function useTopicDbRefreshOnAwaitingApproval<TResult>(topicId: string, refresh: () => Promise<TResult>): void {
  const entry = useTopicStatusEntry(topicId)
  const status = entry?.status
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  const prevRef = useRef<{ status: typeof status; topicId: string } | undefined>(undefined)
  useEffect(() => {
    const previous = prevRef.current
    const prev = previous?.topicId === topicId ? previous.status : undefined
    prevRef.current = { status, topicId }

    if (classifyTurn(prev).isStreamLive && classifyTurn(status).isAwaitingApproval) {
      void refreshRef.current().catch(() => {
        // Caller logs; the invalidation signal must not throw out of the effect.
      })
    }
  }, [status, topicId])
}

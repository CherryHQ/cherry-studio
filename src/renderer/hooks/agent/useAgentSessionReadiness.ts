import { useSharedCacheSelector, useSharedCacheValue } from '@renderer/data/hooks/useCache'
import {
  AGENT_SESSION_READINESS_CACHE_KEY,
  isAgentSessionReadinessSnapshot,
  isPendingApprovalReadiness,
  type AgentSessionReadinessSnapshot
} from '@shared/ai/agentSessionReadiness'

const EMPTY_SESSION_ID = '__none__'
const IDLE_READINESS: AgentSessionReadinessSnapshot = { busy: false }

/**
 * Authoritative main-owned `scope: 'idle'` readiness snapshot for an agent session.
 *
 * Main owns this key, so renderer callers must only read it via this hook instead of
 * stitching together closing, background, approval, or queue flags locally.
 */
export function useAgentSessionReadiness(sessionId: string | undefined): AgentSessionReadinessSnapshot {
  const cached = useSharedCacheValue(AGENT_SESSION_READINESS_CACHE_KEY(sessionId ?? EMPTY_SESSION_ID))

  if (!sessionId || !isAgentSessionReadinessSnapshot(cached)) return IDLE_READINESS
  return cached
}

/** Batched pending-approval flags for session lists; keeps raw readiness cache access inside this hook module. */
export function useAgentSessionPendingApprovalStatuses(sessionIds: readonly string[]): readonly boolean[] {
  return useSharedCacheSelector(sessionIds.map(AGENT_SESSION_READINESS_CACHE_KEY), (values) =>
    values.map(isPendingApprovalReadiness)
  )
}

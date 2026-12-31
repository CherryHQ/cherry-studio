import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import {
  AGENT_SESSION_SHELL_WAKEUPS_CACHE_KEY,
  type AgentSessionPendingShellWakeups
} from '@shared/ai/agentSessionShellWakeups'

const EMPTY_SESSION_ID = '__none__'
const NO_WAKEUPS: AgentSessionPendingShellWakeups = []

/**
 * Finished background shell tasks whose wake turn is still waiting for the next idle slot.
 * Main owns this key and republishes the full pending set on every change (replace semantics).
 */
export function useAgentSessionShellWakeups(sessionId: string | undefined): AgentSessionPendingShellWakeups {
  const cached = useSharedCacheValue(AGENT_SESSION_SHELL_WAKEUPS_CACHE_KEY(sessionId ?? EMPTY_SESSION_ID))
  if (!sessionId) return NO_WAKEUPS
  return cached ?? NO_WAKEUPS
}

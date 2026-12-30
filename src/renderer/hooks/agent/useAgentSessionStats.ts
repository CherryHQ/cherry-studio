import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import type { AgentSessionStats } from '@shared/ai/agentSessionStats'

export function useAgentSessionStats(sessionId: string | undefined): AgentSessionStats | null {
  const { data, mutate } = useQuery('/agent-sessions/:sessionId/stats', {
    params: { sessionId: sessionId! },
    enabled: Boolean(sessionId),
    swrOptions: { keepPreviousData: false }
  })
  useDataChange(
    '/agent-sessions/:sessionId/stats',
    () => {
      if (sessionId) void mutate()
    },
    { routeParams: { sessionId: sessionId ?? '' } }
  )
  return sessionId ? (data ?? null) : null
}

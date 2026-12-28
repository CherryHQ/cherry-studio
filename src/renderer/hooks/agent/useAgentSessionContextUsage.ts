import type { OperationResult, ThreadContextUsage } from '@cherrystudio/agent-runtime'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY } from '@shared/ai/agentSessionContextUsage'
import type { Model } from '@shared/data/types/model'

interface AgentSessionContextUsageState {
  usage: ThreadContextUsage | null
  percentage: number | null
  maxTokens: number | null
  status: OperationResult<ThreadContextUsage>['status'] | null
}

export function useAgentSessionContextUsage(
  sessionId: string | undefined,
  model?: Model
): AgentSessionContextUsageState {
  const live = useSharedCacheValue(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(sessionId ?? '__none__'))
  const { data: saved, mutate } = useQuery('/agent-sessions/:sessionId/context-usage', {
    params: { sessionId: sessionId! },
    enabled: Boolean(sessionId),
    swrOptions: { keepPreviousData: false }
  })
  useDataChange(
    '/agent-sessions/:sessionId/context-usage',
    () => {
      if (sessionId) void mutate()
    },
    { routeParams: { sessionId: sessionId ?? '' } }
  )
  const cached = live ?? saved
  const result =
    sessionId && cached?.sessionId === sessionId && (!model || !cached?.modelId || cached.modelId === model.id)
      ? cached?.result
      : undefined
  const usage = result?.status === 'confirmed' ? result.value : null
  const maxTokens = usage?.contextWindow ?? null
  const percentage =
    usage?.used && maxTokens ? Math.round(Math.min(100, Math.max(0, (usage.used.tokens / maxTokens) * 100))) : null
  return { usage, percentage, maxTokens, status: result?.status ?? null }
}

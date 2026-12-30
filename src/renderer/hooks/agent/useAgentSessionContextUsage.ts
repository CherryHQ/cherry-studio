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

export interface AgentSessionChildContextScope {
  ownerSessionId: string
  toolCallId: string
}

export function useAgentSessionContextUsage(
  sessionId: string | undefined,
  model?: Model,
  childScope?: AgentSessionChildContextScope
): AgentSessionContextUsageState {
  const live = useSharedCacheValue(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(sessionId ?? '__none__'))
  const useChildRoute = Boolean(childScope?.ownerSessionId && childScope?.toolCallId)
  const { data: savedConversation, mutate: mutateConversation } = useQuery('/agent-sessions/:sessionId/context-usage', {
    params: { sessionId: sessionId! },
    enabled: Boolean(sessionId) && !useChildRoute,
    swrOptions: { keepPreviousData: false }
  })
  const { data: savedChild, mutate: mutateChild } = useQuery(
    '/agent-sessions/:sessionId/children/:toolCallId/context-usage',
    {
      params: {
        sessionId: childScope?.ownerSessionId ?? '',
        toolCallId: childScope?.toolCallId ?? ''
      },
      enabled: useChildRoute,
      swrOptions: { keepPreviousData: false }
    }
  )
  useDataChange(
    '/agent-sessions/:sessionId/context-usage',
    () => {
      if (sessionId && !useChildRoute) void mutateConversation()
    },
    { routeParams: { sessionId: sessionId ?? '' } }
  )
  useDataChange(
    '/agent-sessions/:sessionId/children/:toolCallId/context-usage',
    () => {
      if (useChildRoute) void mutateChild()
    },
    {
      routeParams: {
        sessionId: childScope?.ownerSessionId ?? '',
        toolCallId: childScope?.toolCallId ?? ''
      }
    }
  )
  const saved = useChildRoute ? savedChild : savedConversation
  const cached = live ?? saved
  const expectedSessionId = sessionId ?? (useChildRoute ? cached?.sessionId : undefined)
  const result =
    expectedSessionId &&
    cached?.sessionId === expectedSessionId &&
    (!model || !cached?.modelId || cached.modelId === model.id)
      ? cached?.result
      : undefined
  const usage = result?.status === 'confirmed' ? result.value : null
  const maxTokens = usage?.contextWindow ?? null
  const percentage =
    usage?.used && maxTokens ? Math.round(Math.min(100, Math.max(0, (usage.used.tokens / maxTokens) * 100))) : null
  return { usage, percentage, maxTokens, status: result?.status ?? null }
}

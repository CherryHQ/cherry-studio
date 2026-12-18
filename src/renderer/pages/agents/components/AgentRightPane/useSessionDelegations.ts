import useSWR from 'swr'

import { useDataChange } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import type { AgentDelegationListItem } from '@shared/ai/agentSessionDelivery'
import type { CherryUIMessage } from '@shared/data/types/message'

const EMPTY_DELEGATIONS: AgentDelegationListItem[] = []

/**
 * Side-pane delegation flows render incoming task prompts inline as normal user prompt bubbles
 * instead of collapsed cross-session delivery cards.
 */
export function normalizeDelegationFlowMessages(messages: readonly CherryUIMessage[]): CherryUIMessage[] {
  let changed = false
  const next = messages.map((message) => {
    const delivery = message.metadata?.delivery
    if (message.role !== 'user' || !delivery?.delegation || delivery.inReplyTo || delivery.approvalReview) {
      return message
    }
    changed = true
    return {
      ...message,
      metadata: {
        ...message.metadata,
        delivery: undefined
      }
    }
  })
  return changed ? next : [...messages]
}

export function useSessionDelegations(sessionId?: string | null) {
  const { data, isLoading, mutate } = useSWR(
    sessionId ? ['agent-session-delegations', sessionId] : null,
    () => ipcApi.request('ai.agent.delegation.list', { originSessionId: sessionId! }),
    {
      refreshInterval: (items) => (Array.isArray(items) && items.some((item) => !item.terminal) ? 1500 : 0),
      shouldRetryOnError: false
    }
  )

  useDataChange('/agent-sessions', () => void mutate())
  useDataChange('/agent-sessions/:sessionId', () => void mutate())

  return {
    delegations: Array.isArray(data) ? data : EMPTY_DELEGATIONS,
    isLoading,
    mutate
  }
}

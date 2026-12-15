import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'

import { shouldPollSessionDelivery } from './sessionDeliveryStatus'

/**
 * Live delivery read for `session_send` sender cards via DataApi.
 *
 * Uses the focused delivery projection (`/agent-sessions/:sessionId/deliveries/:requestId`)
 * instead of the IPC capability route: SQLite business reads belong to DataApi,
 * while retry orchestration stays in the lifecycle service (`ai.agent.delivery.retry`).
 * Revalidates on targeted data-change notifications (delivery mutations publish
 * `/agent-sessions/:sessionId/messages` effects) and keeps polling retryable
 * failures so a target-side retry un-stales the card. A deleted row returns
 * `null` (explicit miss: stop polling, keep frozen accept-time presentation).
 */
export function useLiveSessionDelivery(originSessionId?: string, requestId?: string) {
  const enabled = Boolean(originSessionId && requestId)
  const query = useQuery('/agent-sessions/:sessionId/deliveries/:requestId', {
    params: enabled ? { sessionId: originSessionId!, requestId: requestId! } : (undefined as never),
    enabled,
    swrOptions: {
      refreshInterval: (snapshot: unknown) => {
        if (snapshot === null) return 0
        const delivery = (snapshot as { delivery?: Parameters<typeof shouldPollSessionDelivery>[0] } | null)?.delivery
        return shouldPollSessionDelivery(delivery) ? 1000 : 0
      }
    }
  })

  useDataChange('/agent-sessions/:sessionId/messages', (effects) => {
    if (!enabled) return
    if (query.data === null) return
    const liveSessionId = (query.data as { sessionId?: string } | undefined)?.sessionId
    const relevant = effects.some((effect) => {
      const sid = effect.routeParams?.sessionId
      return sid === originSessionId || (liveSessionId && sid === liveSessionId)
    })
    if (relevant) void query.refetch()
  })

  const error = query.error
  const isMissing =
    query.data === null || (error !== undefined && isDataApiError(error) && error.code === ErrorCode.NOT_FOUND)
  return {
    live: isMissing ? null : query.data,
    isMissing,
    error: isMissing ? undefined : error,
    refetch: query.refetch
  }
}

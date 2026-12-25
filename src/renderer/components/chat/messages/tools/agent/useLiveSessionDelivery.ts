import { useDataChange, useQuery } from '@renderer/data/hooks/useDataApi'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'

import { shouldPollSessionDelivery } from './sessionDeliveryStatus'

type LiveDeliverySnapshot = {
  requestId?: string
  sessionId?: string
  delivery?: Parameters<typeof shouldPollSessionDelivery>[0]
}

/**
 * Live delivery read for `session_send` sender cards via DataApi.
 *
 * Uses the focused delivery projection (`/agent-sessions/:sessionId/deliveries/:requestId`)
 * instead of the IPC capability route: SQLite business reads belong to DataApi,
 * while retry orchestration stays in the lifecycle service (`ai.agent.delivery.retry`).
 * Revalidates only on data-change notifications that name this delivery (or a
 * retry follow-up resolved through it) and keeps polling retryable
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
    const live = query.data as LiveDeliverySnapshot | undefined
    // Terminal receipts that can no longer change (consumed, or a permanent
    // failure retry refuses) must not refetch on unrelated writes. Retryable
    // failures keep matching: a target-side retry publishes the original
    // request id, which un-stales this card.
    if (live && !shouldPollSessionDelivery(live.delivery)) return
    const liveSessionId = live?.sessionId
    const knownIds = new Set([requestId, live?.requestId].filter((id): id is string => Boolean(id)))
    const relevant = effects.some((effect) => {
      const sid = effect.routeParams?.sessionId
      if (sid !== originSessionId && sid !== liveSessionId) return false
      // Publishers name the exact message ids they changed; when they do, only
      // this delivery (or its resolved follow-up) counts. Effects without ids
      // cannot prove irrelevance, so they keep the session-level match.
      if (!effect.entityIds?.length) return true
      return effect.entityIds.some((id) => knownIds.has(id))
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

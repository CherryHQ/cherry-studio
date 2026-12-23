import { useCallback, useMemo } from 'react'
import useSWR from 'swr'

import { usePersistCache } from '@data/hooks/useCache'
import { useCherryAccountSession } from '@renderer/hooks/useCherryAccountSession'
import { useCherryCloudReceipt } from '@renderer/hooks/useCherryCloudReceipt'

/** Plans preserve last-known paid display; current entitlement decisions also require isPlansReady. */
export function useCherryCloudPlans(enabled = true) {
  const session = useCherryAccountSession(enabled)
  const { receipt, refresh, isRefreshing } = useCherryCloudReceipt(enabled)
  const scopeId = session.status?.phase === 'signed-in' ? session.status.scopeId : null
  const initial = useSWR(
    enabled && scopeId ? ['cherry-cloud/account-initial', scopeId] : null,
    async () => {
      const result = await refresh('initial')
      // An interrupted refresh publishes nothing, so without an error the page would keep loading.
      if (result.outcome === 'aborted' || result.outcome === 'failed') {
        throw new Error(`Cherry Cloud account refresh ${result.outcome}`)
      }
      return result
    },
    { errorRetryCount: 1, revalidateOnFocus: false, revalidateOnReconnect: false }
  )
  const fact = receipt?.status.scopeId === scopeId ? receipt.plans : undefined
  const plansFreshness = fact?.freshness ?? 'unknown'
  const isPlansReady = plansFreshness === 'fresh'
  const data = fact && fact.freshness !== 'unknown' ? fact.value : undefined
  const error = useMemo(() => {
    if (fact && fact.freshness !== 'fresh' && fact.error) return new Error(fact.error)
    // Once a later refresh publishes plans, a failed initial load no longer describes them.
    return fact && fact.freshness !== 'unknown' ? undefined : initial.error
  }, [fact, initial.error])
  const mutate = useCallback(() => refresh('focus_refresh'), [refresh])
  const activePaid = useMemo(
    () => data?.entitlements.find((item) => item.state === 'active' && !item.plan.is_free),
    [data]
  )
  const upcomingPaid = useMemo(
    () => data?.entitlements.find((item) => item.state === 'upcoming' && !item.plan.is_free),
    [data]
  )
  const plansQuery = {
    data,
    error,
    isLoading: Boolean(scopeId && !data && !error),
    isValidating: initial.isValidating || isRefreshing,
    mutate
  }
  return { session, plansQuery, activePaid, upcomingPaid, isPlansReady, plansFreshness }
}

/** Subscribe dot, quiet while current-account plans are unknown. */
export function useCherryCloudSubscribeReminder(): boolean {
  const [subscribePromptSeen] = usePersistCache('ui.cherry_cloud.subscribe_prompt_seen')
  const remindToSubscribe = !subscribePromptSeen
  const { session, isPlansReady, activePaid, upcomingPaid } = useCherryCloudPlans(remindToSubscribe)
  return remindToSubscribe && (session.status?.phase === 'signed-out' || (isPlansReady && !activePaid && !upcomingPaid))
}

/** Subscribe offer for a user without a paid plan, quiet while current-account plans are unknown. */
export function useCherryCloudSubscriptionOffer(enabled: boolean): boolean {
  const { session, isPlansReady, activePaid, upcomingPaid } = useCherryCloudPlans(enabled)
  return enabled && (session.status?.phase === 'signed-out' || (isPlansReady && !activePaid && !upcomingPaid))
}

import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import useSWR, { useSWRConfig } from 'swr'

import type { PluginEventToken } from '@cherrystudio/plugin-sdk'
import type { BoundPluginScope } from '@renderer/hooks/plugins/pluginScope'
import type { PluginQueryHostManager } from '@renderer/services/plugins/pluginUiQuery'
import type { UiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import type { PluginQueryEventSubscription, PluginQueryOptions, PluginQueryResult } from '@renderer/types/pluginQuery'

function normalizeEventSubscription(sub: PluginQueryEventSubscription): {
  readonly token: PluginEventToken<any>
  readonly force: boolean
  readonly match?: (payload: any) => boolean
} {
  if ('token' in sub) {
    return { token: sub.token, force: Boolean(sub.force), match: sub.match }
  }
  return { token: sub, force: false }
}

const DEFAULT_STALE_TIME_MS = 30_000
const DEFAULT_JITTER_RATIO = 0.15
const DEFAULT_MAX_BACKOFF_MS = 5 * 60_000

function resolveBasePollInterval<T>(
  poll: PluginQueryOptions<T>['poll'],
  data: T | undefined,
  error: unknown,
  consecutiveFailures: number
): number | null {
  if (poll === undefined) return null
  const baseInterval = typeof poll === 'function' ? poll({ data, error, consecutiveFailures }) : poll
  if (baseInterval === false || baseInterval === null || baseInterval === undefined || baseInterval <= 0) {
    return null
  }
  return baseInterval
}

export function useHostPluginQuery<T>(
  manager: PluginQueryHostManager,
  registry: UiPluginRegistry,
  pluginId: string,
  options: PluginQueryOptions<T>,
  subscribeEvent: BoundPluginScope['subscribeEvent']
): PluginQueryResult<T> {
  if (!options.key) {
    throw new Error('usePluginQuery requires a non-empty key')
  }

  manager.ensureBarrierSubscription(pluginId)

  const barrier = useSyncExternalStore(
    useCallback((listener) => registry.onBarrierChange(pluginId, listener), [pluginId, registry]),
    useCallback(() => registry.getBarrier(pluginId), [pluginId, registry]),
    useCallback(() => registry.getBarrier(pluginId), [pluginId, registry])
  )

  const enabled = options.enabled !== false && (!barrier.registered || barrier.active)
  const swrKey = enabled ? `${pluginId}\0${barrier.generation}\0${barrier.cacheEpoch}\0${options.key}` : null

  const optionsRef = useRef(options)
  optionsRef.current = options
  const barrierRef = useRef(barrier)
  barrierRef.current = barrier
  const latestDataRef = useRef<T | undefined>(undefined)
  const latestErrorRef = useRef<unknown>(undefined)

  const { mutate } = useSWRConfig()

  useEffect(() => {
    if (!swrKey) return
    const release = manager.acquireKey(swrKey)
    // If an inactive key had a lingering in-flight request fenced by an event or eviction,
    // SWR's mount revalidation skipped while FETCH[key] existed; force a fresh revalidation now.
    if (manager.consumeStaleInFlight(swrKey)) {
      void mutate(swrKey)
    }
    return release
  }, [manager, mutate, swrKey])

  const staleTimeMs = options.staleTimeMs ?? DEFAULT_STALE_TIME_MS
  const refreshOnFocus = Boolean(options.refreshOn?.includes('focus'))
  const refreshOnVisible = Boolean(options.refreshOn?.includes('visible'))
  const refreshOnOnline = Boolean(options.refreshOn?.includes('online'))

  // Only suppress mount revalidation when retained cached data is actually present and fresh.
  const mountFreshRef = useRef<{ key: string | null; fresh: boolean }>({ key: null, fresh: false })
  if (mountFreshRef.current.key !== swrKey) {
    const updatedAt = manager.getUpdatedAt(swrKey)
    mountFreshRef.current = {
      key: swrKey,
      fresh: manager.hasCachedData(swrKey) && updatedAt !== undefined && Date.now() - updatedAt < staleTimeMs
    }
  }

  const fetcher = useCallback(
    async (key: string): Promise<T> => {
      const startBarrier = barrierRef.current
      const flightSeq = manager.beginFlight(key)
      const force = manager.consumeForce(key)
      const controller = new AbortController()
      const untrack = manager.trackController(pluginId, key, controller)
      try {
        const result = await optionsRef.current.fetcher({ signal: controller.signal, force })
        if (!registry.isBarrierCurrent(pluginId, startBarrier) || !manager.isLatestFlight(key, flightSeq)) {
          return undefined as T
        }
        return result
      } catch (error) {
        if (!registry.isBarrierCurrent(pluginId, startBarrier) || !manager.isLatestFlight(key, flightSeq)) {
          // SWR 2.3.8 omits timestamp fencing in its catch branch; resolve cleanly into its discard path.
          return undefined as T
        }
        throw error
      } finally {
        untrack()
      }
    },
    [manager, pluginId, registry]
  )

  // Keep dedupingInterval at 0 so in-flight requests still coalesce via SWR's FETCH map
  // without blocking sub-staleTimeMs polling or fresh remounts (handled via revalidateOnMount).
  const swr = useSWR<T>(swrKey, fetcher, {
    dedupingInterval: 0,
    revalidateOnMount: !mountFreshRef.current.fresh,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: !mountFreshRef.current.fresh,
    shouldRetryOnError: false,
    onSuccess: (data, key) => {
      latestDataRef.current = data
      latestErrorRef.current = undefined
      manager.recordSuccess(key)
    },
    onError: (err, key) => {
      latestErrorRef.current = err
      manager.recordError(key)
    }
  })

  latestDataRef.current = swr.data
  latestErrorRef.current = swr.error

  const resolvePollDelay = useCallback((): number | null => {
    const currentOptions = optionsRef.current
    if (currentOptions.poll === undefined || !swrKey) return null
    const consecutiveFailures = manager.getFailureCount(swrKey)
    const baseInterval = resolveBasePollInterval(
      currentOptions.poll,
      latestDataRef.current,
      latestErrorRef.current,
      consecutiveFailures
    )
    if (baseInterval === null) return null
    let delay = baseInterval
    if (consecutiveFailures > 0) {
      const maxBackoff = currentOptions.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
      delay = Math.min(baseInterval * 2 ** Math.min(consecutiveFailures, 4), maxBackoff)
    }
    const jitterRatio = currentOptions.jitterRatio ?? DEFAULT_JITTER_RATIO
    if (jitterRatio > 0) {
      const jitter = delay * jitterRatio
      delay = Math.max(1, Math.round(delay - jitter + Math.random() * jitter * 2))
    }
    return Math.max(1, delay)
  }, [manager, swrKey])

  // Re-evaluate desired base interval across data/error transitions so dynamic polls
  // returning `false` before initial data start automatically once active state arrives.
  const desiredPollBaseMs = swrKey
    ? resolveBasePollInterval(options.poll, swr.data, swr.error, manager.getFailureCount(swrKey))
    : null

  useEffect(() => {
    if (!swrKey || desiredPollBaseMs === null) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    const canPollNow = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return false
      return true
    }

    const scheduleNext = () => {
      clearTimer()
      if (cancelled || !canPollNow()) return
      const delay = resolvePollDelay()
      if (delay === null) return
      timer = setTimeout(() => {
        if (cancelled) return
        if (!canPollNow()) return
        void mutate(swrKey).finally(() => {
          if (!cancelled) scheduleNext()
        })
      }, delay)
    }

    const onActivityChange = () => {
      if (canPollNow()) {
        if (timer === undefined) scheduleNext()
      } else {
        clearTimer()
      }
    }

    scheduleNext()
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onActivityChange)
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onActivityChange)
      window.addEventListener('offline', onActivityChange)
    }

    return () => {
      cancelled = true
      clearTimer()
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onActivityChange)
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', onActivityChange)
        window.removeEventListener('offline', onActivityChange)
      }
    }
  }, [desiredPollBaseMs, mutate, resolvePollDelay, swrKey])

  // Stale-aware focus / visible / online revalidation.
  useEffect(() => {
    if (!swrKey || (!refreshOnFocus && !refreshOnVisible && !refreshOnOnline)) return
    const triggerIfStale = () => {
      const updatedAt = manager.getUpdatedAt(swrKey)
      if (
        manager.hasCachedData(swrKey) &&
        updatedAt !== undefined &&
        Date.now() - updatedAt < (optionsRef.current.staleTimeMs ?? DEFAULT_STALE_TIME_MS)
      ) {
        return
      }
      void mutate(swrKey)
    }
    const onFocus = () => triggerIfStale()
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'hidden') triggerIfStale()
    }
    const onOnline = () => triggerIfStale()

    if (refreshOnFocus && typeof window !== 'undefined') window.addEventListener('focus', onFocus)
    if (refreshOnVisible && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    if (refreshOnOnline && typeof window !== 'undefined') window.addEventListener('online', onOnline)

    return () => {
      if (refreshOnFocus && typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
      if (refreshOnVisible && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (refreshOnOnline && typeof window !== 'undefined') window.removeEventListener('online', onOnline)
    }
  }, [manager, mutate, refreshOnFocus, refreshOnOnline, refreshOnVisible, swrKey])

  const normalizedEventsSnapshot = (options.events ?? []).map(normalizeEventSubscription)
  const eventsKey = normalizedEventsSnapshot
    .map((normalized) => `${normalized.token.pluginId}:${normalized.token.event}:${normalized.force ? '1' : '0'}`)
    .join('\u0001')

  // Scope mutable match predicates to the active (swrKey, eventsKey) registration so switching keys
  // freezes the prior key's retained inactive predicates instead of overwriting them with the new key's rules.
  const activeEventMatchesBoxRef = useRef<{
    readonly swrKey: string
    readonly eventsKey: string
    matches: readonly (((payload: any) => boolean) | undefined)[]
  } | null>(null)
  if (
    activeEventMatchesBoxRef.current &&
    activeEventMatchesBoxRef.current.swrKey === swrKey &&
    activeEventMatchesBoxRef.current.eventsKey === eventsKey
  ) {
    activeEventMatchesBoxRef.current.matches = normalizedEventsSnapshot.map((rule) => rule.match)
  }

  useEffect(() => {
    if (!swrKey) return
    const normalizedEvents = (optionsRef.current.events ?? []).map(normalizeEventSubscription)
    const registrationBox = {
      swrKey,
      eventsKey,
      matches: normalizedEvents.map((rule) => rule.match)
    }
    activeEventMatchesBoxRef.current = registrationBox
    const unsubscribers: Array<() => void> = []
    let unregisterDeps: (() => void) | undefined
    try {
      for (let index = 0; index < normalizedEvents.length; index += 1) {
        const rule = normalizedEvents[index]
        const unsub = subscribeEvent(rule.token, (payload) => {
          const latestMatch = registrationBox.matches[index]
          if (latestMatch && !latestMatch(payload)) return
          manager.scheduleEventRevalidate(
            swrKey,
            (force) => {
              if (force) {
                manager.bumpFlight(swrKey)
                manager.abortKey(swrKey)
                manager.markForce(swrKey)
              }
              void mutate(swrKey)
            },
            { force: rule.force }
          )
        })
        unsubscribers.push(unsub)
      }
      unregisterDeps = manager.registerQueryEvents(
        swrKey,
        normalizedEvents.map((rule, index) => ({
          eventKey: `${rule.token.pluginId}:${rule.token.event}`,
          token: rule.token,
          force: rule.force,
          match: (payload) => {
            const latestMatch = registrationBox.matches[index]
            return latestMatch ? latestMatch(payload) : true
          }
        }))
      )
    } catch (error) {
      if (activeEventMatchesBoxRef.current === registrationBox) activeEventMatchesBoxRef.current = null
      unregisterDeps?.()
      for (const unsub of unsubscribers) unsub()
      throw error
    }
    return () => {
      if (activeEventMatchesBoxRef.current === registrationBox) activeEventMatchesBoxRef.current = null
      unregisterDeps?.()
      for (const unsub of unsubscribers) unsub()
    }
  }, [eventsKey, manager, mutate, subscribeEvent, swrKey])

  const refresh = useCallback(
    async (refreshOptions?: { readonly force?: boolean }): Promise<T | undefined> => {
      if (!swrKey) return undefined
      const force = refreshOptions?.force !== false
      if (force) {
        manager.bumpFlight(swrKey)
        manager.abortKey(swrKey)
        manager.markForce(swrKey)
      }
      return (await mutate(swrKey)) as T | undefined
    },
    [manager, mutate, swrKey]
  )

  return {
    data: swr.data,
    error: swr.error,
    isLoading: swr.isLoading,
    isFetching: swr.isValidating,
    updatedAt: manager.getUpdatedAt(swrKey),
    refresh
  }
}

import { isEqual } from 'es-toolkit/compat'
import { useEffect, useMemo, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { LocalAgentSessionView } from '@shared/ai/localAgent'

const logger = loggerService.withContext('useLocalAgentSessionInfo')
const MAX_CACHED_LOCAL_SESSIONS = 16

const cachedSessionViews = new Map<string, LocalAgentSessionView>()
const inFlightSessionInfoRequests = new Map<string, Promise<LocalAgentSessionView>>()

function cacheKeyFor(sessionId: string, bindingKey?: string): string {
  return `${sessionId}\0${bindingKey ?? ''}`
}

function getCachedSessionView(key: string): LocalAgentSessionView | undefined {
  const existing = cachedSessionViews.get(key)
  if (existing === undefined) return undefined
  cachedSessionViews.delete(key)
  cachedSessionViews.set(key, existing)
  return existing
}

function setCachedSessionView(key: string, view: LocalAgentSessionView): void {
  cachedSessionViews.delete(key)
  cachedSessionViews.set(key, view)
  if (cachedSessionViews.size > MAX_CACHED_LOCAL_SESSIONS) {
    const oldestKey = cachedSessionViews.keys().next().value
    if (oldestKey !== undefined) cachedSessionViews.delete(oldestKey)
  }
}

function fetchLocalSessionInfoDeduped(sessionId: string): Promise<LocalAgentSessionView> {
  const existing = inFlightSessionInfoRequests.get(sessionId)
  if (existing) return existing
  const promise = Promise.resolve(ipcApi.request('ai.local_agents.session_info', { sessionId })).finally(() => {
    if (inFlightSessionInfoRequests.get(sessionId) === promise) {
      inFlightSessionInfoRequests.delete(sessionId)
    }
  })
  inFlightSessionInfoRequests.set(sessionId, promise)
  return promise
}

/**
 * Subscribe to a narrow slice of local-agent session info so unrelated session_updated
 * broadcasts bail out via `equalityFn` instead of re-rendering high-level page or composer shells.
 * Shares in-flight reads and keeps a bounded LRU snapshot so revisiting a local session renders
 * its controls immediately while revalidating in the background.
 */
export function useLocalAgentSessionInfoSelector<T>(
  sessionId: string,
  enabled: boolean,
  selector: (view: LocalAgentSessionView | undefined) => T,
  bindingKey?: string,
  equalityFn: (a: T, b: T) => boolean = isEqual
): T {
  const scope = useMemo(() => ({ sessionId, enabled, bindingKey }), [sessionId, enabled, bindingKey])
  const cacheKey = enabled && sessionId ? cacheKeyFor(sessionId, bindingKey) : null
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const equalityFnRef = useRef(equalityFn)
  equalityFnRef.current = equalityFn
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; value: T }>()
  const committedRef = useRef<{ scope: typeof scope; value: T } | undefined>(undefined)

  useEffect(() => {
    if (!scope.enabled || !cacheKey) {
      committedRef.current = undefined
      return
    }
    let cancelled = false
    let receivedUpdate = false
    const cached = getCachedSessionView(cacheKey)
    if (cached !== undefined) {
      const next = selectorRef.current(cached)
      committedRef.current = { scope, value: next }
    }
    const commit = (view: LocalAgentSessionView) => {
      setCachedSessionView(cacheKey, view)
      const next = selectorRef.current(view)
      const previous = committedRef.current
      if (previous && previous.scope === scope && equalityFnRef.current(previous.value, next)) return
      const nextSnapshot = { scope, value: next }
      committedRef.current = nextSnapshot
      setSnapshot(nextSnapshot)
    }
    const unsubscribe = ipcApi.on('ai.local_agents.session_updated', (event) => {
      if (cancelled || event.sessionId !== scope.sessionId) return
      receivedUpdate = true
      commit(event)
    })
    void fetchLocalSessionInfoDeduped(scope.sessionId)
      .then((view) => {
        if (!cancelled && !receivedUpdate) commit(view)
      })
      .catch((error) => logger.warn('Failed to read local agent capabilities', { error }))
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [cacheKey, scope])

  if (snapshot?.scope === scope) return snapshot.value
  const cached = cacheKey ? getCachedSessionView(cacheKey) : undefined
  return selector(cached)
}

const IDENTITY_SELECTOR = (view: LocalAgentSessionView | undefined) => view

export function useLocalAgentSessionInfo(sessionId: string, enabled: boolean, bindingKey?: string) {
  return useLocalAgentSessionInfoSelector(sessionId, enabled, IDENTITY_SELECTOR, bindingKey)
}

export const __testing = {
  clearCache() {
    cachedSessionViews.clear()
    inFlightSessionInfoRequests.clear()
  }
}

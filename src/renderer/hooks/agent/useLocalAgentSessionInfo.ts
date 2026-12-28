import { isEqual } from 'es-toolkit/compat'
import { useEffect, useMemo, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { LocalAgentSessionView } from '@shared/ai/localAgent'

const logger = loggerService.withContext('useLocalAgentSessionInfo')

/**
 * Subscribe to a narrow slice of local-agent session info so unrelated session_updated
 * broadcasts bail out via `equalityFn` instead of re-rendering high-level page or composer shells.
 */
export function useLocalAgentSessionInfoSelector<T>(
  sessionId: string,
  enabled: boolean,
  selector: (view: LocalAgentSessionView | undefined) => T,
  bindingKey?: string,
  equalityFn: (a: T, b: T) => boolean = isEqual
): T {
  const scope = useMemo(() => ({ sessionId, enabled, bindingKey }), [sessionId, enabled, bindingKey])
  const selectorRef = useRef(selector)
  selectorRef.current = selector
  const equalityFnRef = useRef(equalityFn)
  equalityFnRef.current = equalityFn
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; value: T }>()
  const committedRef = useRef<{ scope: typeof scope; value: T } | undefined>(undefined)

  useEffect(() => {
    if (!scope.enabled) {
      committedRef.current = undefined
      return
    }
    let cancelled = false
    let receivedUpdate = false
    const commit = (view: LocalAgentSessionView) => {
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
    void ipcApi
      .request('ai.local_agents.session_info', { sessionId: scope.sessionId })
      .then((view) => {
        if (!cancelled && !receivedUpdate) commit(view)
      })
      .catch((error) => logger.warn('Failed to read local agent capabilities', { error }))
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [scope])

  return snapshot?.scope === scope ? snapshot.value : selector(undefined)
}

const IDENTITY_SELECTOR = (view: LocalAgentSessionView | undefined) => view

export function useLocalAgentSessionInfo(sessionId: string, enabled: boolean, bindingKey?: string) {
  return useLocalAgentSessionInfoSelector(sessionId, enabled, IDENTITY_SELECTOR, bindingKey)
}

import { createContext, use, useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'

import { SessionChangeIndex } from './agentTurnDiffModel'

export const SessionChangesContext = createContext<SessionChangeIndex | null>(null)
// Index only the supplied message rows. A delegated run must never load its owner's other turns.
export function useSessionChangeIndex(
  scopeId: string | undefined,
  workspacePath: string | null | undefined,
  ...[messages, rows, hasOlder]: Parameters<SessionChangeIndex['reconcile']>
) {
  const index = useMemo(() => new SessionChangeIndex(workspacePath, scopeId), [workspacePath, scopeId])
  useLayoutEffect(() => {
    index.reconcile(messages, rows, hasOlder)
  }, [index, messages, rows, hasOlder])
  return index
}

const idle = () => () => {}
const empty = () => undefined
export function useSessionChanges(sessionId?: string) {
  const owner = use(SessionChangesContext)
  const index = owner?.sessionId === sessionId ? owner : null
  return useSyncExternalStore(index?.subscribe ?? idle, index?.getSnapshot ?? empty)
}

export function useChangedTurnIds(sessionId?: string) {
  const owner = use(SessionChangesContext)
  const index = owner?.sessionId === sessionId ? owner : null
  return useSyncExternalStore(index?.subscribe ?? idle, index?.getTurnIds ?? empty)
}
export function useTurnChanges(id: string) {
  const index = use(SessionChangesContext)
  const subscribe = useCallback(
    (notify: () => void) => index?.subscribeKey('turn:' + id, notify) ?? idle(),
    [index, id]
  )
  return useSyncExternalStore(subscribe, () => index?.getSnapshot()?.turnById.get(id))
}

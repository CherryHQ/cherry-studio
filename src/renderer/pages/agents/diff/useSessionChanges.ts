import { createContext, use, useCallback, useSyncExternalStore } from 'react'

import type { SessionChangeIndex } from './agentTurnDiffModel'

export const SessionChangesContext = createContext<SessionChangeIndex | null>(null)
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

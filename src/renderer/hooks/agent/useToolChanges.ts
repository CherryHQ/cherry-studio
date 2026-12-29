import { createContext, use, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'

import { projectFileEdits } from '@renderer/services/agentDiff'

type Edits = ReturnType<typeof projectFileEdits>
interface ToolQueries {
  subscribeKey: (key: string, listener: () => void) => () => void
  getToolChanges: (id: string) => Edits | undefined
}

export const ToolChangesContext = createContext<ToolQueries | null>(null)
const empty: Edits = []
const idle = () => {}

// Tool cards are also used outside an Agent session, including standalone message previews.
export function useToolChanges(id: string | undefined, done: boolean, ...input: Parameters<typeof projectFileEdits>) {
  const index = use(ToolChangesContext)
  const subscribe = useCallback(
    (notify: () => void) => (id && done && index ? index.subscribeKey('tool-call:' + id, notify) : idle),
    [index, id, done]
  )
  const recorded = useSyncExternalStore(subscribe, () => (id && done ? index?.getToolChanges(id) : undefined))
  const [canonical, name, args, deferredEdit] = input
  const standalone = useMemo(
    () => (done && !(index && id) ? projectFileEdits(canonical, name, args, deferredEdit) : empty),
    [done, index, id, canonical, name, args, deferredEdit]
  )
  const [resolved, setResolved] = useState<{ input: Edits; changes: Edits }>()
  useEffect(() => {
    const tasks = standalone.flatMap((change) => (change.resolveStats ? [change.resolveStats()] : []))
    if (!tasks.length) return
    let active = true
    void Promise.all(tasks).then(() => {
      if (active) setResolved({ input: standalone, changes: projectFileEdits(canonical, name, args, deferredEdit) })
    })
    return () => {
      active = false
    }
  }, [standalone, canonical, name, args, deferredEdit])
  const changes = recorded ?? (resolved?.input === standalone ? resolved.changes : standalone)
  return useMemo(
    () =>
      changes.filter((change) => change.hunks.length || change.partial || change.inOutput || change.deferredEditRef),
    [changes]
  )
}

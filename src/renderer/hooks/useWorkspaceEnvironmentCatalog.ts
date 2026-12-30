import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'

import { workspaceEnvironmentCatalogService as catalog } from '@renderer/services/agents'

export function useWorkspaceEnvironmentCatalog(workspaceId: string | null) {
  const subscribe = useCallback((listener: () => void) => catalog.subscribe(workspaceId, listener), [workspaceId])
  const snapshot = useSyncExternalStore(subscribe, () => catalog.getSnapshot(workspaceId))
  const refresh = useCallback(() => catalog.refresh(workspaceId), [workspaceId])
  return { ...snapshot, refresh }
}

/** Keep unchanged workspace probes alive across session list edits without subscribing rows to updates. */
export function useRetainWorkspaceEnvironmentCatalogs(workspaceIds: ReadonlySet<string>) {
  const subscriptions = useRef(new Map<string, () => void>())
  useEffect(() => {
    const active = subscriptions.current
    for (const id of workspaceIds) {
      if (!active.has(id))
        active.set(
          id,
          catalog.subscribe(id, () => {})
        )
    }
    for (const [id, dispose] of active) {
      if (workspaceIds.has(id)) continue
      dispose()
      active.delete(id)
    }
  }, [workspaceIds])
  useEffect(() => {
    const active = subscriptions.current
    return () => {
      for (const dispose of active.values()) dispose()
      active.clear()
    }
  }, [])
}

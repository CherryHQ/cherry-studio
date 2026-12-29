import { useCallback, useSyncExternalStore } from 'react'

import { workspaceIconService, type WorkspaceIconSubscription } from '@renderer/services/WorkspaceIconService'

export function useWorkspaceIcon(
  workspaceId: string | undefined,
  { current = false, includeSource = false, icon = null }: Omit<WorkspaceIconSubscription, 'workspaceId'> = {}
) {
  const subscribe = useCallback(
    (listener: () => void) =>
      workspaceId ? workspaceIconService.subscribe({ workspaceId, current, includeSource, icon }, listener) : () => {},
    [workspaceId, current, includeSource, icon]
  )
  const getSnapshot = useCallback(
    () => (workspaceId ? workspaceIconService.get(workspaceId, icon) : undefined),
    [workspaceId, icon]
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

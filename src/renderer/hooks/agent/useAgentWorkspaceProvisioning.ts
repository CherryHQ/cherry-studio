import { useCallback, useSyncExternalStore } from 'react'

import {
  agentWorkspaceProvisioningService,
  type AgentWorkspaceProvisioningService,
  type SessionProvisioningSnapshot
} from '@renderer/services/AgentWorkspaceProvisioningService'

export function useAgentWorkspaceProvisioning(
  sessionId: string | null,
  service: AgentWorkspaceProvisioningService = agentWorkspaceProvisioningService
): SessionProvisioningSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => (sessionId ? service.subscribeSession(sessionId, listener) : () => {}),
    [service, sessionId]
  )
  const getSnapshot = useCallback(() => service.getSnapshot(sessionId), [service, sessionId])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

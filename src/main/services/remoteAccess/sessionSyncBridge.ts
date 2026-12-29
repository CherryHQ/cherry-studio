import { agentSessionService } from '@data/services/AgentSessionService'
import type { Disposable } from '@main/core/lifecycle'

import type { RemoteAgentHub } from './agentJournal'

/**
 * Centralizes Main-process domain event subscriptions that update active RemoteAgentHub journals.
 * Each P0 slice wires its internal owner Event here so RemoteAccessService stays slim and never hooks renderer IPC.
 */
export function attachSessionSyncBridge(hub: RemoteAgentHub): Disposable {
  const disposables: Disposable[] = [
    agentSessionService.onSessionUpdated(({ sessionId, messagesChanged }) =>
      hub.publishSession(sessionId, messagesChanged)
    )
  ]
  return {
    dispose() {
      for (const disposable of disposables) disposable.dispose()
    }
  }
}

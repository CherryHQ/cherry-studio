import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import type { Disposable, Event } from '@main/core/lifecycle'

import type { RemoteAgentHub } from './agentJournal'

/**
 * Centralizes Main-process domain event subscriptions that update active RemoteAgentHub journals.
 * Each P0 slice wires its internal owner Event here so RemoteAccessService stays slim and never hooks renderer IPC.
 */
export function attachSessionSyncBridge(hub: RemoteAgentHub): Disposable {
  const disposables: Disposable[] = [
    agentSessionService.onSessionUpdated(({ sessionId, messagesChanged }) =>
      hub.publishSession(sessionId, messagesChanged)
    ),
    agentService.onAgentUpdated(({ agentId }) => {
      hub.forEachOpenSession((sessionId) => {
        if (hub.sessionAgentId(sessionId) === agentId) {
          hub.publishSession(sessionId, false)
        }
      })
    })
  ]
  const composerFollowups = application.get('ComposerFollowupQueueService') as {
    onSessionChanged?: Event<string>
  }
  if (composerFollowups.onSessionChanged) {
    disposables.push(composerFollowups.onSessionChanged((sessionId) => hub.publishSession(sessionId, false)))
  }
  const runtime = (application.getExisting?.('AgentSessionRuntimeService') ??
    application.get('AgentSessionRuntimeService')) as {
    onFollowupsChanged?: Event<string>
    onLocalSessionUpdated?: Event<{ sessionId: string }>
  }
  if (runtime?.onFollowupsChanged) {
    disposables.push(runtime.onFollowupsChanged((sessionId) => hub.publishSession(sessionId, false)))
  }
  if (runtime?.onLocalSessionUpdated) {
    disposables.push(runtime.onLocalSessionUpdated(({ sessionId }) => hub.publishSession(sessionId, false)))
  }
  return {
    dispose() {
      for (const disposable of disposables) disposable.dispose()
    }
  }
}

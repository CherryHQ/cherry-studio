import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { pinService } from '@data/services/PinService'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import type { Disposable, Event } from '@main/core/lifecycle'
import { extractAgentContextId, extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'

import type { RemoteAgentHub } from './agentJournal'
import type { RemoteCatalogTracker } from './RemoteCatalogTracker'

/**
 * Centralizes Main-process domain event subscriptions that update active RemoteAgentHub journals
 * and the RemoteCatalogTracker. Each P0 slice wires its internal owner Event here so
 * RemoteAccessService stays slim and never hooks renderer IPC.
 */
export function attachSessionSyncBridge(
  hub: RemoteAgentHub,
  catalogTracker: RemoteCatalogTracker = hub.catalogTracker
): Disposable {
  const publishAttentionChange = (sessionId: string) => {
    catalogTracker.record({ domains: ['attention', 'sessions'], sessionIds: [sessionId] })
    hub.publishSession(sessionId, false)
  }

  const disposables: Disposable[] = [
    agentSessionService.onSessionUpdated(({ sessionId, messagesChanged }) => {
      if (messagesChanged !== false) {
        catalogTracker.record({ domains: ['sessions', 'attention'], sessionIds: [sessionId] })
      }
      hub.publishSession(sessionId, messagesChanged)
    }),
    agentSessionService.onCatalogChanged(({ kind, sessionIds }) => {
      catalogTracker.record({
        domains: kind === 'membership' ? ['sessions', 'attention'] : ['sessions'],
        sessionIds
      })
    }),
    agentSessionService.onSessionsDeleted(({ sessionIds }) => {
      for (const sessionId of sessionIds) hub.evictSession(sessionId)
    }),
    agentService.onCatalogChanged(({ kind }) => {
      catalogTracker.record({
        domains: kind === 'membership' ? ['agents', 'sessions', 'attention'] : ['agents']
      })
    }),
    pinService.onPinChanged(({ entityType, entityId }) => {
      if (entityType === 'session') hub.publishSession(entityId, false)
    }),
    agentService.onAgentUpdated(({ agentId }) => {
      hub.forEachOpenSession((sessionId) => {
        if (hub.sessionAgentId(sessionId) === agentId) {
          hub.publishSession(sessionId, false)
        }
      })
    }),
    pinService.onPinsChanged(({ entityType, entityIds }) => {
      if (entityType === 'agent') {
        catalogTracker.record({ domains: ['agents'] })
      } else if (entityType === 'session') {
        catalogTracker.record({ domains: ['sessions'], sessionIds: entityIds })
      }
    }),
    toolApprovalRegistry.onSessionChanged(publishAttentionChange),
    toolApprovalRegistry.onAborted(({ sessionId }) => publishAttentionChange(sessionId)),
    toolApprovalRegistry.onAutoResolved(({ sessionId }) => publishAttentionChange(sessionId))
  ]
  const publishFollowupChange = (sessionId: string) => {
    catalogTracker.record({ domains: ['sessions'], sessionIds: [sessionId] })
    hub.publishSession(sessionId, false)
  }

  const composerFollowups = application.get('ComposerFollowupQueueService') as {
    onSessionChanged?: Event<string>
  }
  if (composerFollowups.onSessionChanged) {
    disposables.push(composerFollowups.onSessionChanged(publishFollowupChange))
  }

  const streamManager = application.get('AiStreamManager')
  if (streamManager.onTopicActivityChanged) {
    disposables.push(
      streamManager.onTopicActivityChanged(({ topicId, active }) => {
        if (!isAgentSessionTopic(topicId) || extractAgentContextId(topicId) !== undefined) return
        const sessionId = extractAgentSessionId(topicId)
        if (active) hub.peekJournal(sessionId)?.poll()
        publishAttentionChange(sessionId)
      })
    )
  }

  const runtime = (application.getExisting?.('AgentSessionRuntimeService') ??
    application.get('AgentSessionRuntimeService')) as {
    onFollowupsChanged?: Event<string>
    onLocalSessionUpdated?: Event<{ sessionId: string }>
  }
  if (runtime?.onFollowupsChanged) {
    disposables.push(runtime.onFollowupsChanged(publishFollowupChange))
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

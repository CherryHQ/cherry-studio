import { application } from '@application'
import type { AgentWorkspaceSelection, SessionManagementMethod } from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError } from '@cherrystudio/remote-transport'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  AgentLifecyclePausedError,
  AgentSessionArchiveBusyError,
  AgentSessionWorkspaceNotEmptyError
} from '@main/ai/agents/AgentLifecycleService'
import { isDataApiError } from '@shared/data/api/errors'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'

import {
  type AgentHandlerContext,
  type AgentHandlerMap,
  assertNever,
  mapDataApiErrorToRemoteReason
} from './agentHandlerContext'

export { mapLinkedSource } from './agentQueries'

export function toWorkspaceSource(workspace: AgentWorkspaceSelection): AgentSessionWorkspaceSource {
  switch (workspace.kind) {
    case 'system':
      return { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    case 'registered':
      return { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: workspace.id }
    default:
      return assertNever(workspace, 'Unsupported remote workspace selection')
  }
}

export function fromWorkspaceSource(source: AgentSessionWorkspaceSource): AgentWorkspaceSelection {
  switch (source.type) {
    case AGENT_WORKSPACE_TYPE.SYSTEM:
      return { kind: 'system' }
    case AGENT_WORKSPACE_TYPE.USER:
      return { kind: 'registered', id: source.workspaceId }
    default:
      return assertNever(source, 'Unsupported agent workspace source')
  }
}

function mapSessionManagementError(error: unknown): never {
  if (error instanceof RemoteRpcError) throw error
  if (error instanceof AgentSessionArchiveBusyError) {
    throw new RemoteRpcError('CONFLICT', 'Session has active work and cannot be deleted')
  }
  if (error instanceof AgentSessionWorkspaceNotEmptyError) {
    throw new RemoteRpcError('CONFLICT', error.message)
  }
  if (error instanceof AgentLifecyclePausedError) {
    throw new RemoteRpcError('TARGET_UNAVAILABLE', error.message)
  }
  if (isDataApiError(error)) {
    throw new RemoteRpcError(mapDataApiErrorToRemoteReason(error.code), error.message)
  }
  throw error
}

export function createSessionManagementHandlers(ctx: AgentHandlerContext): AgentHandlerMap<SessionManagementMethod> {
  return {
    'agent.sessions.update': (params) => {
      ctx.summaryOf(params.sessionId)
      try {
        agentSessionService.updateMetadata(params.sessionId, {
          name: params.title,
          completed: params.completed,
          pinned: params.pinned
        })
      } catch (error) {
        mapSessionManagementError(error)
      }
      return { session: ctx.summaryOf(params.sessionId) }
    },
    'agent.sessions.delete': (params, auth) =>
      ctx.command(auth, 'agent.sessions.delete', params, params.sessionId, async () => {
        ctx.summaryOf(params.sessionId)
        try {
          const { deletedAt } = await application.get('AgentLifecycleService').archiveConversation(params.sessionId)
          return {
            status: 'applied',
            sessionId: params.sessionId,
            result: { sessionId: params.sessionId, deletedAt }
          }
        } catch (error) {
          mapSessionManagementError(error)
        }
      }),
    'agent.sessions.restore': (params, auth) =>
      ctx.command(auth, 'agent.sessions.restore', params, params.sessionId, async () => {
        try {
          await application.get('AgentLifecycleService').restoreConversation(params.sessionId)
          return {
            status: 'applied',
            sessionId: params.sessionId,
            result: { sessionId: params.sessionId }
          }
        } catch (error) {
          mapSessionManagementError(error)
        }
      }),
    'agent.sessions.setWorkspace': async (params) => {
      ctx.summaryOf(params.sessionId)
      try {
        await application
          .get('AgentLifecycleService')
          .setSessionWorkspace(params.sessionId, toWorkspaceSource(params.workspace))
      } catch (error) {
        mapSessionManagementError(error)
      }
      ctx.access.requireAgent()
      return { session: ctx.summaryOf(params.sessionId) }
    }
  }
}

import { application } from '@application'
import type { RemoteFailure } from '@cherrystudio/remote-protocol'
import {
  agentUploadLimits,
  type AgentFollowupItem,
  type FollowupMethod,
  type FollowupPersistence,
  type FollowupState
} from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError } from '@cherrystudio/remote-transport'
import {
  AgentFollowupError,
  type AgentFollowupErrorCode,
  type AgentFollowupItemView,
  type AgentFollowupPersistence,
  type AgentFollowupState,
  agentFollowupService
} from '@main/ai/agentSession/AgentFollowupService'

import type { AgentHandlerContext, AgentHandlerMap } from './agentHandlerContext'
import { pageOf } from './agentPagination'

const PERSISTENCE_MAP = {
  durable: 'durable',
  memory: 'memory'
} as const satisfies Record<AgentFollowupPersistence, FollowupPersistence>

const STATE_MAP = {
  queued: 'queued',
  editing: 'editing',
  sending: 'sending'
} as const satisfies Record<AgentFollowupState, FollowupState>

const ERROR_REASON_MAP = {
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  PAUSE_UNSUPPORTED: 'CONFLICT',
  TARGET_UNAVAILABLE: 'TARGET_UNAVAILABLE',
  FORBIDDEN: 'FORBIDDEN',
  RESOURCE_EXHAUSTED: 'RESOURCE_EXHAUSTED'
} as const satisfies Record<AgentFollowupErrorCode, RemoteFailure['reason']>

function rethrowFollowupError(error: unknown): never {
  if (error instanceof AgentFollowupError) {
    const details = error.code === 'PAUSE_UNSUPPORTED' ? { code: 'PAUSE_UNSUPPORTED', ...error.details } : error.details
    throw new RemoteRpcError(ERROR_REASON_MAP[error.code], error.message, details)
  }
  throw error
}

function toWireFollowupItem(item: AgentFollowupItemView): AgentFollowupItem {
  return {
    followupId: item.followupId,
    revision: String(item.revision),
    text: item.text,
    attachments: item.attachments.map((attachment) => ({ ...attachment })),
    state: STATE_MAP[item.state]
  }
}

export function createFollowupHandlers(ctx: AgentHandlerContext): AgentHandlerMap<FollowupMethod> {
  const { access, hub } = ctx
  return {
    'agent.followups.list': ({ sessionId, cursor, limit }) => {
      try {
        const view = agentFollowupService.list(sessionId, {
          hasActiveExecution: Boolean(hub.activeExecutionId(sessionId))
        })
        const page = pageOf(view.items.map(toWireFollowupItem), cursor, limit)
        return {
          ...page,
          queueRevision: String(view.queueRevision),
          paused: view.paused,
          persistence: PERSISTENCE_MAP[view.persistence],
          canPause: view.canPause,
          canSteer: view.canSteer
        }
      } catch (error) {
        rethrowFollowupError(error)
      }
    },

    'agent.followups.enqueue': async (params, auth) => {
      const presence = application.get('AttachmentPresenceService')
      const scope = hub.uploads.scope(auth)
      let ran = false
      let submittedSequence: string | undefined
      const receipt = await ctx.command(auth, 'agent.followups.enqueue', params, params.sessionId, async () => {
        ran = true
        submittedSequence = presence.submitting(scope, params.selectionId, params.commandId)
        try {
          return await hub.uploads.withFiles(auth, params.attachments ?? [], async (attachments) => {
            access.requireAgent()
            try {
              const activeExecutionId = hub.activeExecutionId(params.sessionId)
              const fencedExecutionId = params.expectedExecutionId ?? activeExecutionId
              const result = await agentFollowupService.enqueue(params.sessionId, {
                text: params.text,
                attachments,
                mode: params.mode,
                expectedExecutionId: params.expectedExecutionId,
                activeExecutionId,
                verifyExecution: () =>
                  fencedExecutionId !== undefined && hub.activeExecutionId(params.sessionId) === fencedExecutionId
              })
              return {
                status: 'applied',
                ...(result.executionId ? { executionId: result.executionId } : {}),
                result: {
                  followupId: result.followupId,
                  revision: result.revision,
                  mode: result.mode,
                  userMessageId: result.userMessageId
                }
              }
            } catch (error) {
              rethrowFollowupError(error)
            }
          })
        } finally {
          if (submittedSequence !== undefined) {
            presence.submitting(scope, params.selectionId, params.commandId, submittedSequence)
          }
        }
      })
      if (receipt.status === 'applied') {
        const appliedMode =
          receipt.result && typeof receipt.result === 'object' && 'mode' in receipt.result
            ? receipt.result.mode
            : params.mode
        if (appliedMode !== 'steer') {
          if (!ran || submittedSequence !== undefined) {
            presence.clear(scope, params.selectionId, params.commandId, submittedSequence)
          }
        } else if (!ran || submittedSequence !== undefined) {
          presence.submitting(scope, params.selectionId, params.commandId, submittedSequence)
        }
      }
      return receipt
    },

    'agent.followups.steer': (params, auth) =>
      ctx.command(auth, 'agent.followups.steer', params, params.sessionId, async () => {
        try {
          const result = await agentFollowupService.steer(params.sessionId, {
            followupId: params.followupId,
            expectedRevision: params.expectedRevision,
            expectedExecutionId: params.expectedExecutionId,
            activeExecutionId: hub.activeExecutionId(params.sessionId),
            verifyExecution: () => hub.activeExecutionId(params.sessionId) === params.expectedExecutionId
          })
          return {
            status: 'applied',
            executionId: result.executionId,
            result: { followupId: result.followupId, executionId: result.executionId }
          }
        } catch (error) {
          rethrowFollowupError(error)
        }
      }),

    'agent.followups.edit': (params, auth) =>
      ctx.command(auth, 'agent.followups.edit', params, params.sessionId, async () =>
        hub.uploads.withFiles(auth, params.addAttachments ?? [], async (addAttachments) => {
          access.requireAgent()
          try {
            const result = await agentFollowupService.edit(params.sessionId, {
              followupId: params.followupId,
              expectedRevision: params.expectedRevision,
              text: params.text,
              retainAttachmentIds: params.retainAttachmentIds,
              addAttachments,
              attachmentBudget: {
                maxFiles: agentUploadLimits.files,
                maxBytes: agentUploadLimits.messageBytes
              }
            })
            return {
              status: 'applied',
              result: { followupId: result.followupId, revision: result.revision }
            }
          } catch (error) {
            rethrowFollowupError(error)
          }
        })
      ),

    'agent.followups.reorder': (params, auth) =>
      ctx.command(auth, 'agent.followups.reorder', params, params.sessionId, async () => {
        try {
          const result = await agentFollowupService.reorder(params.sessionId, {
            expectedOrder: params.expectedOrder,
            order: params.order
          })
          return {
            status: 'applied',
            result: { order: result.order, queueRevision: result.queueRevision }
          }
        } catch (error) {
          rethrowFollowupError(error)
        }
      }),

    'agent.followups.withdraw': (params, auth) =>
      ctx.command(auth, 'agent.followups.withdraw', params, params.sessionId, async () => {
        try {
          const result = await agentFollowupService.withdraw(params.sessionId, {
            followupId: params.followupId,
            expectedRevision: params.expectedRevision
          })
          return {
            status: 'applied',
            result: { followupId: result.followupId, withdrawn: result.withdrawn }
          }
        } catch (error) {
          rethrowFollowupError(error)
        }
      }),

    'agent.followups.setPaused': (params, auth) =>
      ctx.command(auth, 'agent.followups.setPaused', params, params.sessionId, async () => {
        try {
          const result = await agentFollowupService.setPaused(params.sessionId, {
            paused: params.paused,
            expectedQueueRevision: params.expectedQueueRevision
          })
          return {
            status: 'applied',
            result: { paused: result.paused, queueRevision: result.queueRevision }
          }
        } catch (error) {
          rethrowFollowupError(error)
        }
      })
  }
}

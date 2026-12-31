import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentSessionService } from '@data/services/AgentSessionService'
import type { NotifyChannel } from '@main/ai/runtime/agentMcpServers'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { ServiceTierSelection } from '@shared/data/types/model'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { agentChatContextProvider } from '../context/AgentChatContextProvider'
import type { StreamListener } from '../types'

/**
 * Start an agent-session stream from a non-renderer caller.
 *
 * Durable cross-Session delivery is deliberately not supported here. AgentSessionDeliveryService
 * owns its claim, persistence, recovery, and finalization; this facade remains for scheduled and
 * channel turns that need the ordinary runtime admission path.
 */
export type StartAgentSessionRunResult =
  | { mode: 'started' }
  | { mode: 'not-started'; reason: 'busy' | 'session-invalid' }

export async function startAgentSessionRun(input: {
  sessionId: string
  runId?: string
  userParts: CherryMessagePart[]
  listeners: StreamListener[]
  headless?: boolean
  autoApproveHeadlessTools?: boolean
  readonlyEventTurn?: boolean
  /** Explicit override from a bound channel, scoped to this headless turn. */
  permissionModeOverride?: AgentPermissionMode
  /** Recipients authorized only for this run; [] deliberately disables notify. */
  trustedNotifyChannels?: readonly NotifyChannel[]
  wakeupKind?: 'mcp-task' | 'mcp-events'
  requireIdle?: { expectedAgentId: string }
  /** Synchronously assert admission after preparation, inside the message-write transaction. */
  beforePersist?: (tx?: DbOrTx) => void
  /** Commit caller-owned durable admission alongside the reserved messages, before activation. */
  onPersist?: (tx: DbOrTx, messages: { assistantMessageId: string; userMessageId: string }) => void
  reasoningEffort?: ReasoningEffortOption
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
}): Promise<StartAgentSessionRunResult> {
  if (input.listeners.length === 0) {
    throw new Error('startAgentSessionRun requires at least one listener')
  }
  const [primary, ...extras] = input.listeners

  const topicId = buildAgentSessionTopicId(input.sessionId)
  const manager = application.get('AiStreamManager')
  let result: StartAgentSessionRunResult = { mode: 'not-started', reason: 'session-invalid' }

  await manager.withDispatchLock(topicId, async () => {
    // A cleanup listener of the previous turn may release this caller mid-dispatch; admitting now
    // would evict that stream before its terminal lifecycle ran (stale-generation guard skips it).
    await manager.whenTerminalDispatchSettled(topicId)

    if (manager.isWriteQuiesced) {
      throw new Error(
        'AiStreamManager is write-quiesced (backup restore in progress); refusing a new agent-session turn'
      )
    }

    if (input.requireIdle) {
      if (
        manager.hasLiveStream(topicId) ||
        application.get('AgentSessionRuntimeService').getSessionBusyState(input.sessionId, { scope: 'foreground' }).busy
      ) {
        result = { mode: 'not-started', reason: 'busy' }
        return
      }
      try {
        const session = agentSessionService.getById(input.sessionId)
        if (session.agentId !== input.requireIdle.expectedAgentId) {
          result = { mode: 'not-started', reason: 'session-invalid' }
          return
        }
      } catch (error) {
        if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
          result = { mode: 'not-started', reason: 'session-invalid' }
          return
        }
        throw error
      }
    }

    let prepared
    try {
      prepared = await agentChatContextProvider.prepareAgentSessionDispatch(
        primary,
        {
          trigger: 'submit-message',
          topicId,
          userMessageParts: input.userParts,
          headless: input.headless === true,
          ...(input.reasoningEffort !== undefined && { reasoningEffort: input.reasoningEffort }),
          ...(input.serviceTier !== undefined && { serviceTier: input.serviceTier }),
          ...(input.fastMode !== undefined && { fastMode: input.fastMode })
        },
        {
          trustedNotifyChannels: input.trustedNotifyChannels,
          ...(input.wakeupKind ? { wakeupKind: input.wakeupKind } : {}),
          ...(input.autoApproveHeadlessTools ? { autoApproveHeadlessTools: true } : {}),
          ...(input.readonlyEventTurn ? { readonlyEventTurn: true } : {}),
          ...(input.permissionModeOverride ? { permissionModeOverride: input.permissionModeOverride } : {})
        },
        {
          hasLiveStream: false,
          requireIdle: input.requireIdle !== undefined,
          expectedAgentId: input.requireIdle?.expectedAgentId,
          beforePersist: input.beforePersist
        },
        input.onPersist
      )
    } catch (error) {
      if (input.requireIdle && isDataApiError(error) && error.code === ErrorCode.RESOURCE_LOCKED) {
        result = { mode: 'not-started', reason: 'busy' }
        return
      }
      if (input.requireIdle && isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        result = { mode: 'not-started', reason: 'session-invalid' }
        return
      }
      throw error
    }

    manager.send({
      topicId: prepared.topicId,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      models: prepared.models,
      listeners: input.requireIdle
        ? [primary, ...extras, ...prepared.listeners.filter((listener) => listener.id !== primary.id)]
        : [...prepared.listeners, ...extras],
      siblingsGroupId: prepared.siblingsGroupId,
      lifecycle: prepared.lifecycle
    })
    result = { mode: 'started' }
  })
  return result
}

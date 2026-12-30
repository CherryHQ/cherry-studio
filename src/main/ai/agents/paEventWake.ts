import { and, eq, isNull } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { assistantProjectTable, personalAssistantTable } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { findProjectTx } from '@data/services/assistantProjects'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import type { ProjectedMcpEventRecord } from '@data/services/McpAutomationReadService'
import {
  deletePaEventSubscriptionState,
  notifyPaEventSubscriptionsChanged,
  recordPaEventSubscriptionReceipt,
  setPaEventSubscriptionNotifyDuringQuietHours
} from '@data/services/paQuietHours'
import { type CoordinatorBinding, personalAssistantService } from '@data/services/PersonalAssistantService'
import { publishCoordinatorDelivery } from '@main/ai/agentSession/coordinatorEvents'
import { coordinatorService } from '@main/ai/agentSession/CoordinatorService'
import { assertCoordinatorTurn, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import { saveMessageWithDeferredToolMedia } from '@main/ai/agentSession/persistence/AgentSessionMessageWriter'
import type { AgentSessionDeliveryEnvelope } from '@shared/ai/agentSessionDelivery'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { McpEventPermissionProfile, McpEventSubscriptionLifecycle } from '@shared/types/mcpEvents'

import { eligibleScheduledRunTx } from './paScheduleAdmission'

export class McpEventInputCorrection extends Error {}

export type CoordinatorAgentInspection =
  | { kind: 'none' }
  | { kind: 'inactive' }
  | { kind: 'active'; binding: CoordinatorBinding }

export function inspectCoordinatorAgentTx(tx: DbOrTx, agentId: string): CoordinatorAgentInspection {
  const global = personalAssistantService.getGlobalBindingTx(tx, 'empty')
  if (global?.agentId === agentId) return { kind: 'active', binding: global }

  const globalRow = tx
    .select({ scope: personalAssistantTable.scope })
    .from(personalAssistantTable)
    .where(eq(personalAssistantTable.agentId, agentId))
    .get()
  if (globalRow) return { kind: 'inactive' }

  const projectRow = tx
    .select({ workspaceId: assistantProjectTable.workspaceId })
    .from(assistantProjectTable)
    .where(eq(assistantProjectTable.agentId, agentId))
    .get()
  if (!projectRow) return { kind: 'none' }

  const project = findProjectTx(tx, projectRow.workspaceId)
  if (
    project &&
    project.state === 'active' &&
    project.scope.binding === 'bound' &&
    project.agentId === agentId &&
    project.mainSessionId
  ) {
    return {
      kind: 'active',
      binding: {
        agentId: project.agentId,
        mainSessionId: project.mainSessionId,
        workspaceId: project.workspaceId
      }
    }
  }
  return { kind: 'inactive' }
}

export function resolveCoordinatorBindingByAgentIdTx(tx: DbOrTx, agentId: string): CoordinatorBinding | undefined {
  const inspected = inspectCoordinatorAgentTx(tx, agentId)
  return inspected.kind === 'active' ? inspected.binding : undefined
}

export interface AdmitPaMcpEventBatchInput {
  row: ProjectedMcpEventRecord
  content: string
  batchInfo: {
    batchSize: number
    truncated: boolean
    deliveredEventIds: ReadonlySet<string>
    deliveredTruncated: boolean
  }
  beforePersist: (tx: DbOrTx) => void
  onPersist: (tx: DbOrTx, targetSessionId: string) => void
}

function hasHigherPriorityWorkTx(tx: DbOrTx, sessionId: string, waitingUser: boolean): boolean {
  const runtime = application.getExisting('AgentSessionRuntimeService')
  const manager = application.getExisting('AiStreamManager')
  if (waitingUser) return true
  if (runtime?.isSessionBusy?.(sessionId)) return true
  if (manager?.hasLiveStream?.(buildAgentSessionTopicId(sessionId))) return true

  if (runtime && manager) {
    if (coordinatorService.hasPriorityUserTx(tx, sessionId)) return true
  } else if (
    runtime?.hasPendingCoordinatorInput?.(sessionId) ||
    agentSessionMessageService.getCoordinatorInputOwnerTx(tx, sessionId)
  ) {
    return true
  }

  const priorityDelivery = coordinatorService.nextEligiblePriorityReceiptTx(tx, sessionId)

  if (runtime && manager) {
    const candidate = coordinatorService.nextBackgroundInputTx(tx, sessionId, priorityDelivery, true)
    if (
      candidate &&
      (candidate.source === 'user' || candidate.source === 'user_work' || candidate.source === 'manual_schedule')
    ) {
      return true
    }
    return false
  }

  if (priorityDelivery && !assistantWorkService.isBackgroundScheduledDeliveryMessageTx(tx, priorityDelivery)) {
    return true
  }
  return eligibleScheduledRunTx(tx, sessionId)?.run.operationKind === 'manual'
}

/**
 * Admit a debounced MCP events batch onto a coordinator's fixed mainSessionId as a P2 durable
 * self-delivery. Never preempts P0 user input or P1 user_work / manual_schedule candidates.
 */
export async function admitPaMcpEventBatch(
  input: AdmitPaMcpEventBatchInput
): Promise<'admitted' | 'busy' | 'unavailable'> {
  const deliveryService = application.getExisting('AgentSessionDeliveryService')
  const manager = application.getExisting('AiStreamManager')
  if (deliveryService?.isWriteQuiesced || manager?.isWriteQuiesced) return 'busy'

  const preCheck = inspectCoordinatorAgentTx(application.get('DbService').getDb(), input.row.agentId)
  if (preCheck.kind !== 'active') {
    try {
      recordPaEventSubscriptionReceipt(application.get('DbService'), input.row.id, 'failed')
    } catch {
      // Receipt bookkeeping must not affect wakeup admission status.
    }
    return 'unavailable'
  }
  const waitingUser = coordinatorService.hasWaitingUser(preCheck.binding.mainSessionId)
  if (waitingUser) return 'busy'

  const result = application.get('DbService').withWriteTx((tx) => {
    const inspected = inspectCoordinatorAgentTx(tx, input.row.agentId)
    if (inspected.kind !== 'active') return { outcome: 'unavailable' as const }
    const { binding } = inspected
    const sessionId = binding.mainSessionId

    if (hasHigherPriorityWorkTx(tx, sessionId, waitingUser)) return { outcome: 'busy' as const }

    input.beforePersist(tx)

    const target = tx
      .select({
        sessionName: agentSessionTable.name,
        agentId: agentSessionTable.agentId,
        agentName: agentTable.name
      })
      .from(agentSessionTable)
      .innerJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
      .where(
        and(
          eq(agentSessionTable.id, sessionId),
          eq(agentSessionTable.purpose, 'coordinator'),
          isNull(agentSessionTable.deletedAt),
          isNull(agentTable.deletedAt)
        )
      )
      .get()
    if (!target || target.agentId !== binding.agentId) return { outcome: 'unavailable' as const }

    const id = uuidv7()
    const statusAt = new Date().toISOString()
    const identity = { agentId: binding.agentId, sessionId }
    const snapshot = { agentName: target.agentName, sessionName: target.sessionName }
    const readonlyEventTurn = input.row.permissionProfile === 'readonly_notify'
    const delivery: AgentSessionDeliveryEnvelope = {
      version: 1,
      sender: identity,
      receiver: identity,
      senderSnapshot: snapshot,
      receiverSnapshot: snapshot,
      replyPolicy: 'none',
      sourceMessageId: null,
      outcome: null,
      error: null,
      statusAt,
      wakeupKind: 'mcp-events',
      eventSubscriptionId: input.row.id,
      autoApproveHeadlessTools: input.row.permissionProfile === 'elevated',
      ...(readonlyEventTurn ? { readonlyEventTurn: true } : {})
    }

    const runtime = application.getExisting('AgentSessionRuntimeService')
    const replyAnchor =
      runtime?.getExecutionHead?.(sessionId) ??
      getAgentSessionHead(tx, sessionId) ??
      ensureAgentSessionRootTx(tx, sessionId)

    const saved = saveMessageWithDeferredToolMedia(
      {
        sessionId,
        deliveryReplyAnchor: replyAnchor,
        message: {
          id,
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: input.content }] },
          delivery,
          deliveryStatus: 'accepted',
          deliveryInReplyTo: null,
          deliverySenderSessionId: sessionId
        }
      },
      { db: tx }
    )

    input.onPersist(tx, sessionId)
    return { outcome: 'admitted' as const, message: saved }
  })

  if (result.outcome === 'admitted') {
    agentSessionMessageService.publishDeliveryChanges([result.message])
    publishCoordinatorDelivery('input', result.message)
  } else if (result.outcome === 'unavailable') {
    try {
      recordPaEventSubscriptionReceipt(application.get('DbService'), input.row.id, 'failed')
    } catch {
      // Receipt bookkeeping must not affect wakeup admission status.
    }
  }
  return result.outcome
}

export async function listCoordinatorEventCatalog(
  origin: TrustedTurn,
  input?: { server_id?: string },
  signal?: AbortSignal
) {
  assertCoordinatorTurn(origin)
  const events = await application.get('McpEventSubscriptionService').listCatalog(input?.server_id, signal)
  return { events }
}

export function listCoordinatorEventSubscriptions(origin: TrustedTurn) {
  assertCoordinatorTurn(origin)
  const subscriptions = application.get('McpEventSubscriptionService').listSubscriptions({ agentId: origin.agentId })
  return { subscriptions }
}

export interface SubscribeCoordinatorEventInput {
  server_id: string
  event_name: string
  instruction: string
  lifecycle?: McpEventSubscriptionLifecycle
  ttl_seconds?: number
  debounce_ms?: number
  arguments?: Record<string, unknown>
  permission_profile?: McpEventPermissionProfile
  notify_during_quiet_hours?: boolean
}

export async function subscribeCoordinatorEvent(origin: TrustedTurn, input: SubscribeCoordinatorEventInput) {
  const profile = input.permission_profile ?? 'readonly_notify'
  if (origin.scheduledRun) throw DataApiErrorFactory.notFound('Coordinator turn')
  if (
    origin.isEventWake &&
    application.getExisting('AgentSessionRuntimeService')?.getInteractionState?.(origin.sessionId, origin.contextId)
      ?.readonlyEventTurn === true
  ) {
    throw new McpEventInputCorrection('Event subscriptions cannot be modified during a read-only event wakeup turn.')
  }
  if (profile === 'elevated') {
    if (origin.isEventWake)
      throw new McpEventInputCorrection('Elevated event subscriptions require an interactive turn.')
    try {
      assertCoordinatorTurn(origin, { interactiveOnly: true })
    } catch {
      throw new McpEventInputCorrection('Elevated event subscriptions require an interactive turn.')
    }
  } else {
    assertCoordinatorTurn(origin)
  }

  const binding = personalAssistantService.getCoordinatorBinding(origin.sessionId)
  if (!binding || binding.agentId !== origin.agentId) throw DataApiErrorFactory.notFound('Coordinator turn')

  try {
    const subscription = await application.get('McpEventSubscriptionService').createSubscription({
      scope: 'session',
      agentId: origin.agentId,
      sessionId: origin.sessionId,
      serverId: input.server_id,
      eventName: input.event_name,
      arguments: input.arguments,
      lifecycle: input.lifecycle ?? 'persistent',
      ttlMs: input.ttl_seconds !== undefined ? input.ttl_seconds * 1_000 : undefined,
      debounceMs: input.debounce_ms,
      instruction: input.instruction,
      reuseSession: true,
      permissionProfile: profile
    })
    if (input.notify_during_quiet_hours !== undefined) {
      try {
        setPaEventSubscriptionNotifyDuringQuietHours(
          application.get('DbService'),
          subscription.id,
          input.notify_during_quiet_hours
        )
      } catch (preferenceError) {
        try {
          application
            .get('McpEventSubscriptionService')
            .deleteSubscription(subscription.id, { agentId: origin.agentId, sessionId: origin.sessionId })
        } catch {
          // Best-effort rollback when persisting quiet-hours preference fails.
        }
        throw preferenceError
      }
    } else {
      notifyPaEventSubscriptionsChanged(subscription.id)
    }
    return { subscription }
  } catch (error) {
    if (error instanceof Error) throw new McpEventInputCorrection(error.message)
    throw error
  }
}

export function unsubscribeCoordinatorEvent(origin: TrustedTurn, input: { subscription_id: string }) {
  assertCoordinatorTurn(origin)
  if (origin.scheduledRun) throw DataApiErrorFactory.notFound('Coordinator turn')
  if (
    origin.isEventWake &&
    application.getExisting('AgentSessionRuntimeService')?.getInteractionState?.(origin.sessionId, origin.contextId)
      ?.readonlyEventTurn === true
  ) {
    throw new McpEventInputCorrection('Event subscriptions cannot be modified during a read-only event wakeup turn.')
  }
  const removed = application
    .get('McpEventSubscriptionService')
    .deleteSubscription(input.subscription_id, { agentId: origin.agentId, sessionId: origin.sessionId })
  if (!removed) {
    throw new McpEventInputCorrection(`Subscription not found: ${input.subscription_id}`)
  }
  deletePaEventSubscriptionState(application.get('DbService'), input.subscription_id)
  return { removed: true, subscription_id: input.subscription_id }
}

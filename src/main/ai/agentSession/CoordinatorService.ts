import { and, eq, inArray, isNull, ne } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { assertProjectWorkAllowedTx } from '@data/services/assistantProjects'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { eligibleScheduledRunTx } from '@main/ai/agents/paScheduleAdmission'
import type { StreamListener } from '@main/ai/streamManager'
import {
  assertPersonalAssistantChannelUploadTx,
  assertPersonalAssistantUploadTx,
  consumePersonalAssistantChannelUploads,
  consumePersonalAssistantUploads,
  assertClaimedWorkspaceFilesTx,
  type PendingWorkspaceFile,
  workspaceFilePart
} from '@main/services/file'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AiStreamOpenRequest } from '@shared/ai/transport'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CoordinatorQuery, WorkSelection } from '@shared/data/api/schemas/personalAssistant'
import type { FileEntryId } from '@shared/data/types/file'
import { readCherryMeta, withCherryMeta } from '@shared/data/types/uiParts'
import type { WindowId } from '@shared/ipc/types'

import { publishCoordinatorEvent } from './coordinatorEvents'
import { type Candidate, COORDINATOR_WAIT_MS, pickNext } from './coordinatorScheduler'

export const COORDINATOR_FANIN_HOLD_MS = 15_000

type Input = Pick<
  Extract<AiStreamOpenRequest, { trigger: 'submit-message' }>,
  'userMessageParts' | 'reasoningEffort' | 'fastMode' | 'serviceTier' | 'followUp'
> &
  Partial<WorkSelection> &
  CoordinatorQuery & { workspaceId?: string; workspaceFiles?: readonly PendingWorkspaceFile[]; channelOwner?: object }
export type CoordinatorAdmission = Readonly<
  { sessionId: string; ref: string; readyAt: number } & (
    | {
        recover: false
        coordinatorWorkspaceId?: string
        workspaceId?: string
        selection?: WorkSelection
        uploadIds: readonly FileEntryId[]
        workspaceFiles?: readonly PendingWorkspaceFile[]
        interactionWindowId?: WindowId
        channelOwner?: object
      }
    | { recover: true; updatedAt: number }
  )
>

/** Acquire once, from outside dispatch. Callers inside the topic lock only recheck eligibility. */
export function withCoordinatorAdmission<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
  const manager = application.get('AiStreamManager')
  const topicId = buildAgentSessionTopicId(sessionId)
  return manager.withDispatchLock(topicId, async () => {
    await manager.whenTerminalDispatchSettled(topicId)
    return operation()
  })
}

class CoordinatorService {
  // A waiting caller owns its request. Track only its place while the topic lock is contested.
  private readonly waiting = new Set<CoordinatorAdmission>()

  async submit(input: Input, subscriber: StreamListener, interactionWindowId?: WindowId) {
    const tx = application.get('DbService').getDb()
    const { coordinatorWorkspaceId, workspaceId, workRef, expectedRevision, channelOwner } = input
    const binding = pa.getScopeBindingTx(tx, coordinatorWorkspaceId)
    if (!binding) throw DataApiErrorFactory.notFound('Personal Assistant', coordinatorWorkspaceId ?? 'global')
    if (coordinatorWorkspaceId !== undefined) {
      assertProjectWorkAllowedTx(tx, coordinatorWorkspaceId)
      if (workspaceId !== undefined && workspaceId !== coordinatorWorkspaceId)
        throw DataApiErrorFactory.notFound(workRef ? 'Work selection' : 'Personal Assistant')
    }
    const { mainSessionId } = binding
    if ((workRef === undefined) !== (expectedRevision === undefined))
      throw DataApiErrorFactory.notFound('Work selection')
    const selection =
      workRef !== undefined && expectedRevision !== undefined ? { workRef, expectedRevision } : undefined
    const uploadIds = input.userMessageParts.flatMap((part) => {
      if (part.type !== 'file') return []
      const id = readCherryMeta(part)?.fileEntryId
      if (!id) throw DataApiErrorFactory.notFound('Personal Assistant upload')
      return [id]
    })
    const workspaceFiles = input.workspaceFiles ?? []
    if (selection && workspaceFiles.length) throw DataApiErrorFactory.notFound('Personal Assistant workspace file')
    const parts = workspaceFiles.length
      ? [...input.userMessageParts, ...workspaceFiles.map(workspaceFilePart)]
      : input.userMessageParts
    const textIndex = parts.findIndex((part) => part.type === 'text')
    if (workspaceFiles.length) {
      const text = parts[textIndex]
      const tokens = workspaceFiles.map(({ source }, index) => ({
        kind: 'file' as const,
        id: `file:${source.id}`,
        label: source.filename,
        index,
        textOffset: text?.type === 'text' ? text.text.length : 0
      }))
      const content = withCherryMeta(text?.type === 'text' ? text : { type: 'text', text: '' }, {
        composer: { version: 1, tokens }
      })
      if (textIndex < 0) parts.unshift(content)
      else parts[textIndex] = content
    }
    const result = await this.dispatch(
      {
        sessionId: mainSessionId,
        ref: uuidv7(),
        readyAt: Date.now(),
        recover: false,
        selection,
        coordinatorWorkspaceId,
        workspaceId: coordinatorWorkspaceId ?? workspaceId,
        uploadIds,
        workspaceFiles,
        interactionWindowId,
        channelOwner
      },
      { ...input, userMessageParts: parts },
      subscriber,
      interactionWindowId
    )
    if (result.mode !== 'blocked' && uploadIds.length) {
      if (interactionWindowId) consumePersonalAssistantUploads(interactionWindowId, uploadIds)
      else if (channelOwner) consumePersonalAssistantChannelUploads(channelOwner, uploadIds)
    }
    return result
  }

  private async dispatch(
    admission: CoordinatorAdmission,
    input: Input,
    subscriber: StreamListener,
    interactionWindowId?: WindowId
  ) {
    this.waiting.add(admission)
    const { sessionId } = admission
    try {
      const { userMessageParts, reasoningEffort, serviceTier, fastMode, followUp } = input
      return await application.get('AiStreamManager').dispatch(
        subscriber,
        {
          topicId: buildAgentSessionTopicId(sessionId),
          trigger: 'submit-message',
          userMessageParts,
          reasoningEffort,
          serviceTier,
          fastMode,
          followUp,
          interactionWindowId
        },
        admission
      )
    } finally {
      this.waiting.delete(admission)
      if (!admission.recover) publishCoordinatorEvent({ kind: 'released', sessionId })
    }
  }

  assertInput(sessionId: string, admission: CoordinatorAdmission) {
    return this.assertInputTx(application.get('DbService').getDb(), sessionId, admission)
  }

  assertInputTx(tx: DbOrTx, sessionId: string, admission: CoordinatorAdmission) {
    const binding = admission.recover
      ? pa.getCoordinatorBindingTx(tx, sessionId)
      : pa.getScopeBindingTx(tx, admission.coordinatorWorkspaceId)
    if (!this.waiting.has(admission) || admission.sessionId !== sessionId || binding?.mainSessionId !== sessionId)
      throw DataApiErrorFactory.notFound('Session', sessionId)
    if (binding.workspaceId !== undefined) {
      assertProjectWorkAllowedTx(tx, binding.workspaceId)
      if (admission.recover && !pa.isProjectUserInputTx(tx, binding, admission.ref))
        throw DataApiErrorFactory.notFound('Assistant request')
    }
    if (!admission.recover) {
      for (const id of admission.uploadIds) {
        if (admission.channelOwner) assertPersonalAssistantChannelUploadTx(tx, admission.channelOwner, id)
        else assertPersonalAssistantUploadTx(tx, admission.interactionWindowId, id)
      }
      assertClaimedWorkspaceFilesTx(
        tx,
        admission.interactionWindowId,
        admission.workspaceId,
        admission.workspaceFiles ?? []
      )
      return undefined
    }
    const pending = messages.getPendingCoordinatorInputTx(tx, sessionId)
    if (pending?.id !== admission.ref || pending.updatedAt !== admission.updatedAt)
      throw DataApiErrorFactory.resourceLocked('Message', admission.ref, 'a changed input')
    return pending.options
  }

  /** No subscriber or window survives a restart. Reuse the original input and its unchanged branch. */
  async recover(sessionId: string, subscriber: StreamListener): Promise<boolean> {
    const binding = pa.getCoordinatorBinding(sessionId)
    if (!binding || (binding.workspaceId !== undefined && pa.resolveProject(binding.workspaceId).state !== 'active'))
      return false
    if (binding.workspaceId !== undefined) {
      const tx = application.get('DbService').getDb()
      const original = messages.getCoordinatorInputOwnerTx(tx, sessionId)
      if (original && !pa.isProjectUserInputTx(tx, binding, original.id)) return false
    }
    const runtime = application.get('AgentSessionRuntimeService')
    runtime.resumeCoordinatorInput(sessionId)
    if (runtime.isSessionBusy(sessionId) || this.hasWaitingUser(sessionId)) return false
    let pending = messages.getCoordinatorInputOwner(sessionId)
    if (pending?.contextId) {
      await runtime.reconcileCoordinatorInput(sessionId)
      if (runtime.isSessionBusy(sessionId) || this.hasWaitingUser(sessionId)) return false
      pending = messages.getCoordinatorInputOwner(sessionId)
    }
    if (!pending || pending.contextId) return false
    if (
      binding.workspaceId !== undefined &&
      !pa.isProjectUserInputTx(application.get('DbService').getDb(), binding, pending.id)
    )
      return false
    const message = messages.getSessionMessage(sessionId, pending.id)
    await this.dispatch(
      { sessionId, ref: pending.id, readyAt: pending.createdAt, recover: true, updatedAt: pending.updatedAt },
      {
        ...pending.options,
        userMessageParts: message.data.parts ?? []
      },
      subscriber
    )
    return true
  }

  hasWaitingUser(sessionId: string) {
    return Array.from(this.waiting).some((item) => item.sessionId === sessionId)
  }

  private deliveryCandidateTx(tx: DbOrTx, message: AgentSessionMessageEntity, order: number): Candidate {
    const scheduled = assistantWorkService.isBackgroundScheduledDeliveryMessageTx(tx, message)
    return {
      ref: message.id,
      source: scheduled ? 'scheduled_delivery' : 'user_work',
      readyAt: Date.parse(message.createdAt),
      order
    }
  }

  private eligibleReceiptsTx(
    db: DbOrTx,
    sessionId: string,
    accepted: readonly AgentSessionMessageEntity[],
    head: string | null
  ) {
    return accepted.filter((message) => {
      if (messages.branchTip(sessionId, message.id, db) !== head) return false
      if (message.delivery?.coordinated) {
        try {
          pa.assertCoordinatorClaimTx(db, sessionId, message.id)
        } catch (error) {
          // A held item stays queued. The normal dispatch path settles invalid deliveries.
          if (isDataApiError(error) && error.code === ErrorCode.RESOURCE_LOCKED) return false
          if (!isDataApiError(error)) throw error
        }
      }
      return true
    })
  }

  /** Hold a successful completion receipt briefly while an unblocked sibling work is still running. */
  siblingFanInHoldUntilTx(
    tx: DbOrTx,
    sessionId: string,
    receipt: AgentSessionMessageEntity,
    now = Date.now()
  ): number | undefined {
    if (
      !receipt.delivery?.coordinated ||
      !receipt.delivery.inReplyTo ||
      receipt.delivery.outcome !== 'success' ||
      receipt.delivery.projectEvent
    ) {
      return undefined
    }
    const work = assistantWorkService.byDeliveryTx(tx, receipt.delivery.inReplyTo)
    if (!work || work.ownerSessionId !== sessionId) return undefined
    const createdAt = Date.parse(receipt.createdAt)
    if (!Number.isFinite(createdAt) || now - createdAt >= COORDINATOR_FANIN_HOLD_MS) return undefined

    const activeSiblings = tx
      .select({
        deliveryId: assistantWorkTable.deliveryId,
        delivery: agentSessionMessageTable.delivery
      })
      .from(assistantWorkTable)
      .innerJoin(
        agentSessionMessageTable,
        and(
          eq(agentSessionMessageTable.id, assistantWorkTable.deliveryId),
          eq(agentSessionMessageTable.sessionId, assistantWorkTable.sessionId)
        )
      )
      .where(
        and(
          eq(assistantWorkTable.ownerSessionId, work.ownerSessionId),
          eq(assistantWorkTable.sourceId, work.sourceId),
          work.parentDeliveryId
            ? eq(assistantWorkTable.parentDeliveryId, work.parentDeliveryId)
            : isNull(assistantWorkTable.parentDeliveryId),
          ne(assistantWorkTable.deliveryId, work.deliveryId),
          inArray(agentSessionMessageTable.deliveryStatus, ['accepted', 'delivering'])
        )
      )
      .all()

    const runtime = application.getExisting('AgentSessionRuntimeService')
    const hasUnblockedSibling = activeSiblings.some(
      (sibling) => !sibling.delivery?.approvalUnavailable && !runtime?.pendingWorkInteraction?.(sibling.deliveryId)
    )
    return hasUnblockedSibling ? createdAt + COORDINATOR_FANIN_HOLD_MS : undefined
  }

  /** Return the highest-priority runnable receipt on the active branch, excluding held/locked project receipts. */
  nextEligiblePriorityReceiptTx(tx: DbOrTx, sessionId: string): AgentSessionMessageEntity | undefined {
    const accepted = messages.listAcceptedSessionDeliveriesTx(tx, sessionId)
    if (!accepted.length) return undefined
    const head = getAgentSessionHead(tx, sessionId)
    const eligible = this.eligibleReceiptsTx(tx, sessionId, accepted, head)
    return eligible.find((msg) => !assistantWorkService.isBackgroundScheduledDeliveryMessageTx(tx, msg)) ?? eligible[0]
  }

  /** Choose among receipts whose original branch and responsibility can advance. */
  nextReceiptTx(db: DbOrTx, sessionId: string, accepted: readonly AgentSessionMessageEntity[], now = Date.now()) {
    if (!accepted.length) return undefined
    const head = getAgentSessionHead(db, sessionId)
    const eligible = this.eligibleReceiptsTx(db, sessionId, accepted, head).filter(
      (message) => this.siblingFanInHoldUntilTx(db, sessionId, message, now) === undefined
    )
    if (eligible.length < 2) return eligible[0]
    const first = pickNext(
      eligible.map((item, order) => this.deliveryCandidateTx(db, item, order)),
      COORDINATOR_WAIT_MS
    )
    return first ? eligible[first.order] : undefined
  }

  nextHeldReceiptWakeDelayMsTx(
    db: DbOrTx,
    sessionId: string,
    accepted: readonly AgentSessionMessageEntity[],
    now = Date.now()
  ): number | undefined {
    if (!accepted.length) return undefined
    const head = getAgentSessionHead(db, sessionId)
    let minDelay: number | undefined
    for (const message of this.eligibleReceiptsTx(db, sessionId, accepted, head)) {
      const holdUntil = this.siblingFanInHoldUntilTx(db, sessionId, message, now)
      if (holdUntil === undefined) continue
      const delay = Math.max(1, holdUntil - now)
      if (minDelay === undefined || delay < minDelay) minDelay = delay
    }
    return minDelay
  }

  /** The delivery owner calls this inside its existing lock, including after any awaited validation. */
  allowsReceipt(receipt: AgentSessionMessageEntity, head: string): boolean {
    const { sessionId } = receipt
    const runtime = application.get('AgentSessionRuntimeService')
    if (runtime.hasPendingCoordinatorInput(sessionId)) return false
    const db = application.get('DbService').getDb()
    if (getAgentSessionHead(db, sessionId) !== head || messages.branchTip(sessionId, receipt.id, db) !== head)
      return false
    const choice = this.nextBackgroundInputTx(db, sessionId, receipt, true)
    return choice?.source === 'user_work' || choice?.source === 'scheduled_delivery'
  }

  hasPriorityUserTx(tx: DbOrTx, sessionId: string): boolean {
    const runtime = application.get('AgentSessionRuntimeService')
    return Boolean(
      runtime.hasPendingCoordinatorInput?.(sessionId) ||
      application.get('AiStreamManager').hasPendingSessionUser?.(buildAgentSessionTopicId(sessionId)) ||
      application.getExisting('ComposerFollowupQueueService')?.hasRunnableItemsForSession?.(sessionId) ||
      this.hasWaitingUser(sessionId) ||
      messages.getCoordinatorInputOwnerTx(tx, sessionId)
    )
  }

  nextBackgroundInputTx(
    tx: DbOrTx,
    sessionId: string,
    receipt?: AgentSessionMessageEntity,
    respectCoordinatorUser = receipt?.delivery?.coordinated === true
  ): Candidate | null {
    const accepted: Candidate | null = receipt ? this.deliveryCandidateTx(tx, receipt, 0) : null
    const scheduled = eligibleScheduledRunTx(tx, sessionId)
    if (!scheduled && !respectCoordinatorUser && accepted?.source !== 'scheduled_delivery') return accepted

    if (this.hasPriorityUserTx(tx, sessionId)) return { ref: sessionId, source: 'user', readyAt: 0, order: 0 }

    const candidates: Candidate[] = accepted ? [accepted] : []
    if (scheduled)
      candidates.push({
        ref: scheduled.run.id,
        source: scheduled.run.operationKind === 'manual' ? 'manual_schedule' : 'schedule',
        readyAt: scheduled.readyAt,
        order: 0
      })
    candidates.sort((a, b) => a.readyAt - b.readyAt || a.ref.localeCompare(b.ref))
    return pickNext(
      candidates.map((candidate, order) => ({ ...candidate, order })),
      COORDINATOR_WAIT_MS
    )
  }
}

export const coordinatorService = new CoordinatorService()

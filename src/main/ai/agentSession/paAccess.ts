import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessagePartTable, agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { assertProjectClaimTx, readAssignmentTx } from '@data/services/assistantAssignments'
import { readCoordinatedMaterialDeliveryTx } from '@data/services/assistantMaterials'
import { assertProjectWorkAllowedTx } from '@data/services/assistantProjects'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { AgentSessionDeliveryEnvelopeSchema } from '@shared/ai/agentSessionDelivery'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import { DataApiErrorFactory, ErrorCode, isDataApiError } from '@shared/data/api/errors'

import { readScheduledTurnTx } from '../agents/paScheduleRuns'
import type { CoordinatorFact } from '../agents/prompt/coordinatorPrompt'

export type SessionAccess =
  | { kind: 'ordinary' }
  | { kind: 'coordinator-input' }
  | { kind: 'work-card'; workRef: string }
  | { kind: 'authorized-delivery'; deliveryId: string; turnRef?: string }

export const ordinarySessionAccess = { kind: 'ordinary' } as const

/** The caller is a Main-owned entry point. Never pass through renderer-supplied access. */
export function assertSessionAccess(sessionId: string, access: SessionAccess): void {
  switch (access.kind) {
    case 'ordinary':
      if (personalAssistantService.isOrdinarySession(sessionId)) return
      break
    case 'coordinator-input': {
      const tx = application.get('DbService').getDb()
      const binding = personalAssistantService.getCoordinatorBindingTx(tx, sessionId)
      if (!binding) break
      if (binding.workspaceId !== undefined) assertProjectWorkAllowedTx(tx, binding.workspaceId)
      return
    }
    case 'authorized-delivery': {
      const target = personalAssistantService.getDeliveryTarget(sessionId, access.deliveryId)
      if (
        !target?.envelope ||
        target.envelope.receiver.sessionId !== sessionId ||
        target.envelope.receiver.agentId !== target.agentId
      )
        break
      if (
        target.status !== 'accepted' &&
        !(target.status === 'delivering' && access.turnRef && target.turnRef === access.turnRef)
      )
        break
      const binding = personalAssistantService.getGlobalBinding()
      if (
        binding?.mainSessionId === target.envelope.sender.sessionId &&
        binding.agentId === target.envelope.sender.agentId
      )
        return
      break
    }
    case 'work-card':
      break
  }
  throw DataApiErrorFactory.notFound('Session', sessionId)
}

export function assertOrdinarySessionTopic(topicId: string): void {
  if (isAgentSessionTopic(topicId)) assertSessionAccess(extractAgentSessionId(topicId), ordinarySessionAccess)
}

function readVerifiedCoordinatorEventWakeTx(
  tx: DbOrTx,
  sessionId: string,
  inputId: string,
  expectedStatus: 'accepted' | 'delivering',
  turnRef?: string
): { eventSubscriptionId?: string } | null {
  const binding = personalAssistantService.getCoordinatorBindingTx(tx, sessionId)
  if (!binding) return null
  if (binding.workspaceId !== undefined) {
    try {
      assertProjectWorkAllowedTx(tx, binding.workspaceId)
    } catch (error) {
      if (isDataApiError(error)) return null
      throw error
    }
  }
  const row = tx
    .select({
      status: agentSessionMessageTable.deliveryStatus,
      turnRef: agentSessionMessageTable.deliveryTurnRef,
      inReplyTo: agentSessionMessageTable.deliveryInReplyTo,
      senderSessionId: agentSessionMessageTable.deliverySenderSessionId,
      replyId: agentSessionMessageTable.replyId,
      data: agentSessionMessageTable.data,
      envelope: agentSessionMessageTable.delivery,
      agentId: agentTable.id,
      purpose: agentSessionTable.purpose
    })
    .from(agentSessionMessageTable)
    .innerJoin(agentSessionTable, eq(agentSessionTable.id, agentSessionMessageTable.sessionId))
    .innerJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
    .where(
      and(
        eq(agentSessionMessageTable.id, inputId),
        eq(agentSessionMessageTable.sessionId, sessionId),
        eq(agentSessionMessageTable.role, 'user'),
        eq(agentSessionMessageTable.status, 'success'),
        isNull(agentSessionTable.deletedAt),
        isNull(agentTable.deletedAt)
      )
    )
    .get()
  if (!row || row.purpose !== 'coordinator' || row.agentId !== binding.agentId) return null
  if (row.status !== expectedStatus || row.inReplyTo !== null || row.senderSessionId !== sessionId) return null
  if (row.data.locallyHandled || row.data.stagedFollowup || row.data.managedScheduleRunId) return null
  if (
    expectedStatus === 'delivering' &&
    (!row.turnRef || row.replyId !== row.turnRef || (turnRef && row.turnRef !== turnRef))
  )
    return null
  const parsed = AgentSessionDeliveryEnvelopeSchema.safeParse(row.envelope)
  if (!parsed.success) return null
  const env = parsed.data
  const valid =
    env.wakeupKind === 'mcp-events' &&
    env.replyPolicy === 'none' &&
    !env.coordinated &&
    !env.delegation &&
    !env.scheduledRun &&
    !env.projectEvent &&
    env.sourceMessageId === null &&
    env.sender.sessionId === sessionId &&
    env.sender.agentId === binding.agentId &&
    env.receiver.sessionId === sessionId &&
    env.receiver.agentId === binding.agentId
  if (!valid) return null
  return { ...(env.eventSubscriptionId ? { eventSubscriptionId: env.eventSubscriptionId } : {}) }
}

function readVerifiedCoordinatorEventWakePiTurnTx(
  db: DbOrTx,
  live: Pick<TurnIdentity<unknown>, 'agentId' | 'sessionId' | 'contextId' | 'nativeRoot' | 'turnRef' | 'sourceRef'>
): { eventSubscriptionId?: string } | null {
  const { agentId, sessionId, contextId, nativeRoot, turnRef, sourceRef } = live
  const binding = personalAssistantService.getCoordinatorBindingTx(db, sessionId)
  if (!binding || binding.agentId !== agentId) return null
  const verifiedWake = readVerifiedCoordinatorEventWakeTx(db, sessionId, sourceRef, 'delivering', turnRef)
  if (!verifiedWake) return null
  const replyMessages = alias(agentSessionMessageTable, 'event_wake_reply')
  const match = db
    .select({ id: agentSessionMessageTable.id })
    .from(agentSessionMessageTable)
    .innerJoin(agentSessionTable, eq(agentSessionTable.id, agentSessionMessageTable.sessionId))
    .innerJoin(agentTable, eq(agentTable.id, agentSessionTable.agentId))
    .innerJoin(agentSessionContextTable, eq(agentSessionContextTable.id, agentSessionMessageTable.inputContextId))
    .innerJoin(replyMessages, eq(replyMessages.id, agentSessionMessageTable.replyId))
    .where(
      and(
        eq(agentSessionTable.id, sessionId),
        eq(agentTable.id, agentId),
        eq(agentTable.type, 'pi-durable'),
        isNull(agentSessionTable.deletedAt),
        isNull(agentTable.deletedAt),
        eq(agentSessionContextTable.id, contextId),
        eq(agentSessionContextTable.sessionId, sessionId),
        eq(agentSessionContextTable.runtimeKind, 'pi-durable'),
        eq(agentSessionContextTable.status, 'active'),
        eq(agentSessionContextTable.nativeThreadId, nativeRoot),
        isNull(agentSessionContextTable.parentContextId),
        eq(agentSessionMessageTable.id, sourceRef),
        eq(replyMessages.id, turnRef),
        eq(replyMessages.sessionId, sessionId),
        eq(replyMessages.role, 'assistant'),
        eq(replyMessages.status, 'pending'),
        or(isNull(replyMessages.contextId), eq(replyMessages.contextId, contextId))
      )
    )
    .get()
  return match ? verifiedWake : null
}

/** Recheck the committed completion inside the same transaction that claims it. */
export function assertCoordinatorReceipt(sessionId: string, inputId: string, tx?: DbOrTx): void {
  const db = tx ?? application.get('DbService').getDb()
  if (readVerifiedCoordinatorEventWakeTx(db, sessionId, inputId, 'accepted')) return
  personalAssistantService.assertCoordinatorClaimTx(db, sessionId, inputId)
}

function hasCompactionPartTx(db: DbOrTx, sessionId: string, messageId: string): boolean {
  return Boolean(
    db
      .select({ id: agentSessionMessagePartTable.id })
      .from(agentSessionMessagePartTable)
      .where(
        and(
          eq(agentSessionMessagePartTable.sessionId, sessionId),
          eq(agentSessionMessagePartTable.messageId, messageId),
          inArray(agentSessionMessagePartTable.type, ['data-compaction-anchor', 'data-compaction']),
          sql`coalesce(json_extract(${agentSessionMessagePartTable.payload}, '$.data.status'), 'done') = 'done'`
        )
      )
      .limit(1)
      .get()
  )
}

function readMessageTurnMetaTx(db: DbOrTx, sessionId: string, inputId: string) {
  const reply = alias(agentSessionMessageTable, 'pa_turn_reply')
  return db
    .select({
      id: agentSessionMessageTable.id,
      parentId: agentSessionMessageTable.parentId,
      inputContextId: agentSessionMessageTable.inputContextId,
      replyId: agentSessionMessageTable.replyId,
      turnAt: sql<number>`coalesce(${reply.createdAt}, ${agentSessionMessageTable.createdAt})`
    })
    .from(agentSessionMessageTable)
    .leftJoin(
      reply,
      and(eq(reply.id, agentSessionMessageTable.replyId), eq(reply.sessionId, agentSessionMessageTable.sessionId))
    )
    .where(and(eq(agentSessionMessageTable.sessionId, sessionId), eq(agentSessionMessageTable.id, inputId)))
    .get()
}

function eligibleCoordinatorLane(
  db: DbOrTx,
  sessionId: string,
  binding: ReturnType<typeof personalAssistantService.getCoordinatorBindingTx>,
  messageId: string
): string | null | undefined {
  const receipt = personalAssistantService.readCoordinatorReceipt(sessionId, messageId, db)
  if (receipt) {
    if (receipt.kind === 'start' || receipt.kind === 'review') return receipt.requestId
    const work = receipt.workRef ? assistantWorkService.byDeliveryTx(db, receipt.requestId) : undefined
    return work?.parentDeliveryId ?? null
  }
  if (!personalAssistantService.isCoordinatorUserInput(sessionId, messageId, db)) return undefined
  if (binding?.workspaceId && !personalAssistantService.isProjectUserInputTx(db, binding, messageId)) return undefined
  return null
}

function shouldInjectActiveWork(
  db: DbOrTx,
  sessionId: string,
  inputId: string,
  parentDeliveryId: string | null = null
): boolean {
  const current = readMessageTurnMetaTx(db, sessionId, inputId)
  if (!current) return false
  if (current.parentId && hasCompactionPartTx(db, sessionId, current.parentId)) return true
  if (!current.inputContextId) return false

  const binding = personalAssistantService.getCoordinatorBindingTx(db, sessionId)
  const reply = alias(agentSessionMessageTable, 'pa_prior_reply')
  const priorTurnAt = sql<number>`coalesce(${reply.createdAt}, ${agentSessionMessageTable.createdAt})`

  const contextCount = db
    .select({ id: agentSessionContextTable.id })
    .from(agentSessionContextTable)
    .where(
      and(
        eq(agentSessionContextTable.sessionId, sessionId),
        isNull(agentSessionContextTable.parentContextId),
        sql`json_type(${agentSessionContextTable.projectionState}, '$.managedSchedule') IS NULL`
      )
    )
    .limit(2)
    .all().length
  if (contextCount > 1) {
    const priors = db
      .select({ id: agentSessionMessageTable.id })
      .from(agentSessionMessageTable)
      .leftJoin(
        reply,
        and(eq(reply.id, agentSessionMessageTable.replyId), eq(reply.sessionId, agentSessionMessageTable.sessionId))
      )
      .where(
        and(
          eq(agentSessionMessageTable.sessionId, sessionId),
          eq(agentSessionMessageTable.inputContextId, current.inputContextId),
          eq(agentSessionMessageTable.role, 'user'),
          ne(agentSessionMessageTable.id, current.id),
          sql`coalesce(json_extract(${agentSessionMessageTable.data}, '$.locallyHandled'), 0) != 1`,
          sql`(${priorTurnAt} < ${current.turnAt} OR (${priorTurnAt} = ${current.turnAt} AND ${agentSessionMessageTable.id} < ${current.id}))`
        )
      )
      .orderBy(asc(priorTurnAt), asc(agentSessionMessageTable.id))
      .all()
    if (!priors.some((row) => eligibleCoordinatorLane(db, sessionId, binding, row.id) === parentDeliveryId)) return true
  }

  const compactedAssistant = db
    .select({
      id: agentSessionMessageTable.id,
      createdAt: agentSessionMessageTable.createdAt
    })
    .from(agentSessionMessageTable)
    .innerJoin(
      agentSessionMessagePartTable,
      and(
        eq(agentSessionMessagePartTable.sessionId, agentSessionMessageTable.sessionId),
        eq(agentSessionMessagePartTable.messageId, agentSessionMessageTable.id),
        inArray(agentSessionMessagePartTable.type, ['data-compaction-anchor', 'data-compaction']),
        sql`coalesce(json_extract(${agentSessionMessagePartTable.payload}, '$.data.status'), 'done') = 'done'`
      )
    )
    .where(
      and(
        eq(agentSessionMessageTable.sessionId, sessionId),
        eq(agentSessionMessageTable.contextId, current.inputContextId),
        eq(agentSessionMessageTable.role, 'assistant'),
        ne(agentSessionMessageTable.status, 'pending'),
        sql`(${agentSessionMessageTable.createdAt} < ${current.turnAt} OR (${agentSessionMessageTable.createdAt} = ${current.turnAt} AND ${agentSessionMessageTable.id} < ${current.id}))`
      )
    )
    .orderBy(desc(agentSessionMessageTable.createdAt), desc(agentSessionMessageTable.id))
    .limit(1)
    .get()
  if (!compactedAssistant) return false

  const between = db
    .select({
      id: agentSessionMessageTable.id,
      replyId: agentSessionMessageTable.replyId,
      hasReminder: sql<number>`json_type(${agentSessionMessageTable.data}, '$.paReminder') IS NOT NULL`
    })
    .from(agentSessionMessageTable)
    .leftJoin(
      reply,
      and(eq(reply.id, agentSessionMessageTable.replyId), eq(reply.sessionId, agentSessionMessageTable.sessionId))
    )
    .where(
      and(
        eq(agentSessionMessageTable.sessionId, sessionId),
        eq(agentSessionMessageTable.inputContextId, current.inputContextId),
        eq(agentSessionMessageTable.role, 'user'),
        ne(agentSessionMessageTable.id, current.id),
        sql`coalesce(json_extract(${agentSessionMessageTable.data}, '$.locallyHandled'), 0) != 1`,
        sql`(${priorTurnAt} > ${compactedAssistant.createdAt} OR (${priorTurnAt} = ${compactedAssistant.createdAt} AND ${agentSessionMessageTable.id} > ${compactedAssistant.id}))`,
        sql`(${priorTurnAt} < ${current.turnAt} OR (${priorTurnAt} = ${current.turnAt} AND ${agentSessionMessageTable.id} < ${current.id}))`
      )
    )
    .orderBy(asc(priorTurnAt), asc(agentSessionMessageTable.id))
    .all()
  return !between.some(
    (row) =>
      (current.replyId === null || row.replyId !== null || row.hasReminder === 1) &&
      eligibleCoordinatorLane(db, sessionId, binding, row.id) === parentDeliveryId
  )
}

function activeDeliveryStatus(
  deliveryId: string,
  status: string | null | undefined,
  delivery: { approvalUnavailable?: boolean } | null | undefined
): 'accepted' | 'running' | 'blocked' | undefined {
  if (status !== 'accepted' && status !== 'delivering') return undefined
  const runtime = application.getExisting('AgentSessionRuntimeService')
  if (delivery?.approvalUnavailable || runtime?.pendingWorkInteraction?.(deliveryId)) return 'blocked'
  return status === 'delivering' ? 'running' : 'accepted'
}

function collectActiveWorkFacts(
  db: DbOrTx,
  sessionId: string,
  scope: string | undefined,
  parentDeliveryId: string | null,
  excludeDeliveryIds: ReadonlySet<string> = new Set(),
  limit = 10
): Extract<CoordinatorFact, { kind: 'active_work' }>[] {
  const activeFacts: Extract<CoordinatorFact, { kind: 'active_work' }>[] = []
  if (limit <= 0) return activeFacts
  if (parentDeliveryId === null) {
    const reader = publications.workReaderTx(db)
    for (const { work } of assistantWorkService.listCurrent(sessionId, db, scope)) {
      if (work.parentDeliveryId !== null || excludeDeliveryIds.has(work.deliveryId)) continue
      let card: ReturnType<typeof publications.work>
      try {
        card = reader.resolve(work.workRef, scope).card
      } catch (error) {
        if (isDataApiError(error)) continue
        throw error
      }
      if (card.revision !== work.revision || card.blocker === 'unavailable') continue
      if (card.status !== 'accepted' && card.status !== 'running' && card.status !== 'blocked') continue
      activeFacts.push({
        kind: 'active_work',
        workId: work.workRef,
        revision: work.revision,
        deliveryId: work.deliveryId,
        status: card.status
      })
      if (activeFacts.length >= limit) break
    }
    return activeFacts
  }

  const parent = assistantWorkService.byDeliveryTx(db, parentDeliveryId)
  if (!parent || parent.sessionId !== sessionId) return activeFacts
  const isPublic = assistantWorkService.isPublicTx(db, parent)
  const privateScope = isPublic ? undefined : { sourceId: parent.sourceId, parentDeliveryId }
  for (const { work, status, delivery } of assistantWorkService.listCurrent(
    sessionId,
    db,
    parent.workspaceId ?? scope,
    privateScope
  )) {
    if (work.parentDeliveryId !== parentDeliveryId || excludeDeliveryIds.has(work.deliveryId)) continue
    try {
      assistantWorkService.verifyTx(db, work, sessionId, work.sessionId)
    } catch (error) {
      if (isDataApiError(error)) continue
      throw error
    }
    const activeStatus = activeDeliveryStatus(work.deliveryId, status, delivery)
    if (!activeStatus) continue
    activeFacts.push({
      kind: 'active_work',
      workId: work.workRef,
      revision: work.revision,
      deliveryId: work.deliveryId,
      status: activeStatus
    })
    if (activeFacts.length >= limit) break
  }
  return activeFacts
}

/** Read validated result facts for a native prompt. Historical facts grant no claim or turn access. */
export function readCoordinatorFacts(
  sessionId: string,
  inputId: string,
  db: DbOrTx = application.get('DbService').getDb()
): readonly CoordinatorFact[] {
  const receipt = personalAssistantService.readCoordinatorReceipt(sessionId, inputId, db)
  const binding = personalAssistantService.getCoordinatorBindingTx(db, sessionId)
  if (!receipt) {
    if (!personalAssistantService.isCoordinatorUserInput(sessionId, inputId, db)) return []
    if (binding?.workspaceId && !personalAssistantService.isProjectUserInputTx(db, binding, inputId)) return []
    const selected = publications.selectionTx(db, sessionId, inputId)
    const project = publications.inputProjectTx(db, sessionId, inputId)
    const facts: CoordinatorFact[] = [{ kind: 'request', inputId }]
    if (project)
      facts.push({
        kind: 'project',
        workspaceId: project.workspaceId,
        revision: project.revision
      })
    if (selected) {
      const work = assistantWorkService.byRevisionTx(db, selected.workRef, selected.expectedRevision)
      if (work?.ownerSessionId === sessionId)
        facts.push({ kind: 'work', workId: work.workRef, revision: work.revision, deliveryId: work.deliveryId })
    }
    if (shouldInjectActiveWork(db, sessionId, inputId, null)) {
      const scope = project?.workspaceId ?? binding?.workspaceId
      facts.push(...collectActiveWorkFacts(db, sessionId, scope, null))
    }
    const runtime = application.getExisting('AgentSessionRuntimeService')
    if (runtime?.activeWorkspaceTurnCounts) {
      const targetWorkspaceId = project?.workspaceId ?? binding?.workspaceId
      if (targetWorkspaceId) {
        const counts = runtime.activeWorkspaceTurnCounts(targetWorkspaceId)
        if (counts.ordinary + counts.worker > 0) {
          facts.push({
            kind: 'active_workspace',
            workspaceId: targetWorkspaceId,
            ordinaryTurns: counts.ordinary,
            workerTurns: counts.worker
          })
        }
      } else {
        let workspaceCount = 0
        for (const item of personalAssistantService.listProjects()) {
          if (item.state !== 'active') continue
          const counts = runtime.activeWorkspaceTurnCounts(item.workspaceId)
          if (counts.ordinary + counts.worker === 0) continue
          facts.push({
            kind: 'active_workspace',
            workspaceId: item.workspaceId,
            ordinaryTurns: counts.ordinary,
            workerTurns: counts.worker
          })
          if (++workspaceCount >= 5) break
        }
      }
    }
    return facts
  }
  const statuses = { success: 'completed', failed: 'failed', interrupted: 'cancelled', partial: 'partial' } as const
  const { requestId: deliveryId, workRef: workId, revision } = receipt
  if ((receipt.kind === 'start' || receipt.kind === 'review') && workId && revision) {
    const facts: CoordinatorFact[] = [{ kind: 'assignment', inputId, assignmentId: deliveryId, workId, revision }]
    if (shouldInjectActiveWork(db, sessionId, inputId, deliveryId)) {
      facts.push(...collectActiveWorkFacts(db, sessionId, binding?.workspaceId, deliveryId, new Set([deliveryId])))
    }
    return facts
  }
  if (!receipt.outcome) return [{ kind: 'pending', inputId, deliveryId, workId, revision }]
  const facts: CoordinatorFact[] = []
  const currentWork = workId ? assistantWorkService.byDeliveryTx(db, deliveryId) : undefined
  if (currentWork) {
    const parent = currentWork.parentDeliveryId && assistantWorkService.byDeliveryTx(db, currentWork.parentDeliveryId)
    if (parent && parent.sessionId === sessionId)
      facts.push({
        kind: 'assignment',
        inputId,
        assignmentId: parent.deliveryId,
        workId: parent.workRef,
        revision: parent.revision
      })
  }
  facts.push({ kind: 'result', inputId, deliveryId, workId, revision, status: statuses[receipt.outcome] })
  const seenDeliveries = new Set<string>(currentWork ? [currentWork.deliveryId] : [])
  let siblingActiveCount = 0
  if (currentWork) {
    const scope = binding?.workspaceId
    const reader = currentWork.parentDeliveryId === null ? publications.workReaderTx(db) : undefined
    const siblings = db
      .select()
      .from(assistantWorkTable)
      .where(
        and(
          eq(assistantWorkTable.ownerSessionId, currentWork.ownerSessionId),
          eq(assistantWorkTable.sourceId, currentWork.sourceId),
          currentWork.parentDeliveryId === null
            ? isNull(assistantWorkTable.parentDeliveryId)
            : eq(assistantWorkTable.parentDeliveryId, currentWork.parentDeliveryId),
          ne(assistantWorkTable.deliveryId, currentWork.deliveryId)
        )
      )
      .orderBy(asc(assistantWorkTable.item), asc(assistantWorkTable.deliveryId))
      .all()
    for (const sibling of siblings) {
      if (assistantWorkService.currentTx(db, sibling.workRef)?.deliveryId !== sibling.deliveryId) continue
      const receiptRow = db
        .select({ id: agentSessionMessageTable.id })
        .from(agentSessionMessageTable)
        .where(
          and(
            eq(agentSessionMessageTable.sessionId, sessionId),
            eq(agentSessionMessageTable.deliveryInReplyTo, sibling.deliveryId),
            inArray(agentSessionMessageTable.deliveryStatus, ['accepted', 'delivering', 'consumed'])
          )
        )
        .orderBy(desc(agentSessionMessageTable.createdAt), desc(agentSessionMessageTable.id))
        .limit(1)
        .get()
      const siblingReceipt = receiptRow
        ? personalAssistantService.readCoordinatorReceipt(sessionId, receiptRow.id, db)
        : undefined
      if (siblingReceipt?.outcome) {
        const includeConsumed =
          siblingReceipt.status === 'accepted' ||
          (sibling.parentDeliveryId === null
            ? !publications.isWorkDeliveredTx(db, sibling)
            : readAssignmentTx(db, sibling.parentDeliveryId)?.outcome === null)
        if (includeConsumed) {
          facts.push({
            kind: 'sibling_result',
            workId: sibling.workRef,
            revision: sibling.revision,
            deliveryId: sibling.deliveryId,
            status: statuses[siblingReceipt.outcome]
          })
        }
        seenDeliveries.add(sibling.deliveryId)
        continue
      }
      if (sibling.parentDeliveryId === null) {
        let card: ReturnType<typeof publications.work>
        try {
          card = reader!.resolve(sibling.workRef, scope).card
        } catch (error) {
          if (isDataApiError(error)) continue
          throw error
        }
        if (card.revision !== sibling.revision || card.blocker === 'unavailable') continue
        if (card.status !== 'accepted' && card.status !== 'running' && card.status !== 'blocked') continue
        facts.push({
          kind: 'active_work',
          workId: sibling.workRef,
          revision: sibling.revision,
          deliveryId: sibling.deliveryId,
          status: card.status
        })
        seenDeliveries.add(sibling.deliveryId)
        siblingActiveCount++
      } else {
        let verified: ReturnType<typeof assistantWorkService.verifyTx>
        try {
          verified = assistantWorkService.verifyTx(db, sibling, sessionId, sibling.sessionId)
        } catch (error) {
          if (isDataApiError(error)) continue
          throw error
        }
        const activeStatus = activeDeliveryStatus(sibling.deliveryId, verified.status, verified.envelope)
        if (!activeStatus) continue
        facts.push({
          kind: 'active_work',
          workId: sibling.workRef,
          revision: sibling.revision,
          deliveryId: sibling.deliveryId,
          status: activeStatus
        })
        seenDeliveries.add(sibling.deliveryId)
        siblingActiveCount++
      }
    }
  }
  const laneParent = currentWork?.parentDeliveryId ?? null
  if (shouldInjectActiveWork(db, sessionId, inputId, laneParent)) {
    facts.push(
      ...collectActiveWorkFacts(
        db,
        sessionId,
        binding?.workspaceId,
        laneParent,
        seenDeliveries,
        Math.max(0, 10 - siblingActiveCount)
      )
    )
  }
  return facts
}

const trustedTurnBrand = Symbol('trusted-turn')
const issuedTurns = new WeakMap<object, boolean>()

type TurnIdentity<Permission> = {
  agentId: string
  sessionId: string
  contextId: string
  nativeRoot: string
  turnRef: string
  sourceRef: string
  sourceRefs?: readonly string[]
  isEventWake?: true
  eventSubscriptionId?: string
  scheduledRun?: Readonly<{
    id: string
    taskId: string
    operationKind: 'initialize' | 'manual' | null
    execution: 'work' | 'coordinate'
  }>
  checkPermission?: () => boolean
  permission: Permission
}

export type TrustedTurn<Permission = unknown> = Readonly<TurnIdentity<Permission>> & { [trustedTurnBrand]: true }

type LiveTurn<Permission> = TurnIdentity<Permission> & { headless: boolean }

/** The Pi tool host supplies its actual root thread and original permission reference for the live call. */
export function createTrustedTurn<Permission extends object>(
  live: LiveTurn<Permission>
): TrustedTurn<Permission> | undefined {
  const { agentId, sessionId, contextId, nativeRoot, turnRef, sourceRef, permission, headless } = live
  if (live.checkPermission && !live.checkPermission()) return undefined
  const runtime = application.getExisting('AgentSessionRuntimeService')
  const active = runtime?.inspect(sessionId)
  if (!runtime || active?.status !== 'active' || active.assistantMessageId !== turnRef) return undefined
  if (runtime.getInteractionState(sessionId, contextId).currentTurn !== (headless ? 'headless' : 'interactive'))
    return undefined

  let isEventWake = false
  let eventSubscriptionId: string | undefined
  const source = personalAssistantService.getPiTurnSource(live)
  if (!source) {
    const verifiedWake = headless
      ? readVerifiedCoordinatorEventWakePiTurnTx(application.get('DbService').getDb(), live)
      : null
    if (!verifiedWake) {
      return undefined
    }
    isEventWake = true
    eventSubscriptionId = verifiedWake.eventSubscriptionId
  } else if (source.data.locallyHandled || source.data.stagedFollowup || source.data.wakeupKind) {
    return undefined
  }

  const scheduled =
    !isEventWake && headless
      ? readScheduledTurnTx(application.get('DbService').getDb(), sessionId, sourceRef, turnRef)
      : null
  if (source?.data.managedScheduleRunId && source.data.managedScheduleRunId !== scheduled?.run.id) return undefined
  if (!isEventWake && source) {
    try {
      if (scheduled) {
        const { execution, targetAgentId } = scheduled.plan
        if (
          source.envelope ||
          source.status !== null ||
          source.inReplyTo !== null ||
          targetAgentId !== agentId ||
          execution === 'remind' ||
          (execution === 'coordinate'
            ? source.purpose !== 'coordinator'
            : source.purpose !== 'ordinary' && source.purpose !== 'worker')
        )
          return undefined
      } else if (source.purpose === 'coordinator') {
        const tx = application.get('DbService').getDb()
        const binding = personalAssistantService.getCoordinatorBindingTx(tx, sessionId)
        if (!binding || binding.agentId !== agentId) return undefined
        if (headless) {
          const receipt = personalAssistantService.readCoordinatorReceipt(sessionId, sourceRef, tx)
          if (receipt?.status !== 'delivering' || receipt.turnRef !== turnRef) return undefined
          // A receipt already claimed before pausing may still settle at its original outlet.
          if (binding.workspaceId && !personalAssistantService.projectTurnTx(tx, sessionId, sourceRef, turnRef)) {
            const work = assistantWorkService.byDeliveryTx(tx, receipt.requestId)
            if (
              !work ||
              work.ownerSessionId !== sessionId ||
              work.parentDeliveryId ||
              !personalAssistantService.isProjectUserInputTx(tx, binding, work.sourceId)
            )
              return undefined
          }
        } else {
          if (source.envelope || source.status !== null || source.inReplyTo !== null) return undefined
          if (binding.workspaceId) {
            if (!personalAssistantService.isProjectUserInputTx(tx, binding, sourceRef)) return undefined
            assertProjectWorkAllowedTx(tx, binding.workspaceId)
          }
        }
      } else if (source.purpose === 'worker' || (source.purpose === 'ordinary' && source.envelope?.coordinated)) {
        if (
          !headless ||
          source.status !== 'delivering' ||
          source.deliveryTurnRef !== turnRef ||
          source.inReplyTo !== null
        )
          return undefined
        if (source.envelope?.coordinated) {
          const tx = application.get('DbService').getDb()
          const work = assistantWorkService.byDeliveryTx(tx, sourceRef)
          const binding = work && personalAssistantService.getCoordinatorBindingTx(tx, work.ownerSessionId)
          if (!work || !binding || source.envelope.sender.agentId !== binding.agentId || work.agentId !== agentId)
            return undefined
          personalAssistantService.assertWorkDeliveryTx(tx, sessionId, sourceRef, 'delivering')
        } else assertSessionAccess(sessionId, { kind: 'authorized-delivery', deliveryId: sourceRef, turnRef })
      } else {
        return undefined
      }
    } catch (error) {
      if (
        isDataApiError(error) &&
        [ErrorCode.NOT_FOUND, ErrorCode.CONFLICT, ErrorCode.RESOURCE_LOCKED].some((code) => code === error.code)
      )
        return undefined
      throw error
    }
  }

  const turn = Object.freeze({
    agentId,
    sessionId,
    contextId,
    nativeRoot,
    turnRef,
    sourceRef,
    ...(live.sourceRefs && { sourceRefs: Object.freeze([...live.sourceRefs]) }),
    ...(isEventWake && { isEventWake: true as const }),
    ...(eventSubscriptionId && { eventSubscriptionId }),
    ...(scheduled &&
      scheduled.plan.execution !== 'remind' && {
        scheduledRun: Object.freeze({
          id: scheduled.run.id,
          taskId: scheduled.run.taskId,
          operationKind: scheduled.run.operationKind,
          execution: scheduled.plan.execution
        })
      }),
    ...(live.checkPermission && { checkPermission: live.checkPermission }),
    permission,
    [trustedTurnBrand]: true as const
  })
  issuedTurns.set(turn, headless)
  return turn
}

type WorkerTurn = Pick<TurnIdentity<unknown>, 'agentId' | 'sessionId' | 'contextId' | 'nativeRoot' | 'turnRef'>

function readWorkerApprovalSource(live: WorkerTurn, tx: DbOrTx = application.get('DbService').getDb()) {
  const delivery = readCoordinatedMaterialDeliveryTx(tx, live.sessionId, live.turnRef)
  if (delivery?.delivery?.replyPolicy !== 'completion') return
  const work = assistantWorkService.byDeliveryTx(tx, delivery.id)
  if (!work || !assistantWorkService.isPublicTx(tx, work)) return
  try {
    // Trusted turns check the current revision, target session and checkout, including parent revisions.
    if (!createTrustedTurn({ ...live, headless: true, sourceRef: delivery.id, permission: live })) return
    const root = work.parentDeliveryId ? assistantWorkService.byDeliveryTx(tx, work.parentDeliveryId) : work
    if (!root || !personalAssistantService.isCoordinatorUserInput(root.ownerSessionId, root.sourceId, tx)) return
    if (work.parentDeliveryId) {
      const receipt = personalAssistantService.readCoordinatorReceipt(work.ownerSessionId, work.sourceId, tx)
      if (!receipt || receipt.status === 'accepted') return
      const source = assistantWorkService.byDeliveryTx(tx, receipt.requestId)
      if (!source || (source.parentDeliveryId ?? source.deliveryId) !== root.deliveryId) return
    }
    return { work, root }
  } catch (error) {
    if (isDataApiError(error)) return
    throw error
  }
}

/** Losing the right to prompt (e.g. a paused project) still leaves a verified delivery to report on. */
export function recordUnavailableWorkerApproval(live: WorkerTurn): boolean {
  let isWorker = false
  const changed = application.get('DbService').withWriteTx((tx) => {
    const source = readWorkerApprovalSource(live, tx)
    isWorker = Boolean(source)
    return source && agentSessionMessageService.markApprovalUnavailableTx(tx, source.work.deliveryId, live.turnRef)
  })
  if (changed) publications.notify()
  return isWorker
}

/** Revalidate the delivery on each lookup. Its original owner can be idle while the worker runs. */
export function resolveWorkerApprovalRoute(live: WorkerTurn) {
  const source = readWorkerApprovalSource(live)
  if (!source) return
  const { work, root } = source
  try {
    const tx = application.get('DbService').getDb()
    assertProjectClaimTx(tx, work, false)
    const agentName = agentService.getNameIncludingDeletedTx(tx, live.agentId)
    if (!agentName) return
    return {
      ownerSessionId: root.ownerSessionId,
      rootDeliveryId: root.deliveryId,
      deliveryId: work.deliveryId,
      source: { workRef: root.workRef, workTitle: work.title, agentName }
    }
  } catch (error) {
    if (isDataApiError(error)) return
    throw error
  }
}

/** Check the precise Main-issued object again after any asynchronous preparation. */
export function assertScheduledToolTurn(turn: TrustedTurn) {
  const headless = issuedTurns.get(turn)
  if (
    !headless ||
    !turn.scheduledRun ||
    !turn.permission ||
    typeof turn.permission !== 'object' ||
    !turn.checkPermission ||
    !turn.checkPermission()
  )
    throw DataApiErrorFactory.notFound('Schedule turn')
  const live = createTrustedTurn({ ...turn, headless, permission: turn.permission })
  if (live?.scheduledRun?.id !== turn.scheduledRun.id) throw DataApiErrorFactory.notFound('Schedule turn')
  return live.scheduledRun
}

export function assertCoordinatorTurn(turn: TrustedTurn, options?: { interactiveOnly?: boolean }): void {
  const headless = issuedTurns.get(turn)
  if (
    headless === undefined ||
    (options?.interactiveOnly && headless) ||
    !turn.permission ||
    typeof turn.permission !== 'object' ||
    !createTrustedTurn({ ...turn, headless, permission: turn.permission }) ||
    !personalAssistantService.getCoordinatorBinding(turn.sessionId) ||
    (turn.scheduledRun &&
      (turn.scheduledRun.execution !== 'coordinate' || turn.scheduledRun.operationKind === 'initialize'))
  )
    throw DataApiErrorFactory.notFound('Coordinator turn')
}

/** Recheck the immutable native-turn evidence against the current persisted schedule authorization. */
export function readScheduledCoordinateTx(tx: DbOrTx, origin: TrustedTurn) {
  if (!origin.scheduledRun) throw DataApiErrorFactory.notFound('Scheduled coordinator')
  assertCoordinatorTurn(origin)
  const source = personalAssistantService.readScheduledWorkSourceTx(tx, origin.sessionId, origin.sourceRef)
  if (!source || source.run.id !== origin.scheduledRun.id || source.run.assistantMessageId !== origin.turnRef)
    throw DataApiErrorFactory.notFound('Scheduled coordinator')
  return source
}

export function assertScheduledDispatchTx(tx: DbOrTx, origin: TrustedTurn) {
  const source = readScheduledCoordinateTx(tx, origin)
  if (source.run.reasonCode === 'awaiting-work' || source.run.reasonCode === 'reviewing-work')
    throw DataApiErrorFactory.resourceLocked('Schedule', source.run.taskId, 'paused dispatch')
  return source
}

export function mayDispatchScheduledWork(tx: DbOrTx, origin: TrustedTurn, tool: string): boolean {
  if (tool !== 'dispatch_work' && tool !== 'coordinate_project') return false
  try {
    const { plan } = assertScheduledDispatchTx(tx, origin)
    return (
      tool === 'dispatch_work' ||
      (plan.workspaceId !== undefined &&
        personalAssistantService.getGlobalBindingTx(tx)?.mainSessionId === origin.sessionId)
    )
  } catch (error) {
    if (isDataApiError(error)) return false
    throw error
  }
}

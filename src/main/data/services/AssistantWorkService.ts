import { and, desc, eq, gt, inArray, isNull, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { agentTable as agents } from '@data/db/schemas/agent'
import { agentSessionTable as sessions, ordinarySessionPurposeFilter } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable as environments } from '@data/db/schemas/agentWorkspaceEnvironment'
import {
  assistantLinkTable as links,
  assistantProjectTable as projects,
  assistantWorkTable as works,
  type AssistantWorkRow,
  type InsertAssistantWorkRow
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { agentProviderService } from './AgentProviderService'
import { agentSessionPathIds, getAgentSessionHead } from './agentSessionMessageTree'
import { agentTaskConversationService } from './AgentTaskConversationService'
import { agentWorkspaceEnvironmentService } from './AgentWorkspaceEnvironmentService'
import { admitItemTx, readAssignmentTx, verifyAssignmentHolderTx } from './assistantAssignments'
import { coordinatedDeliverySql } from './coordinatedMessageVisibility'

const newer = alias(works, 'newer')
const parentWork = alias(works, 'summary_parent')
const workSource = alias(messages, 'summary_origin')

function sameTarget(
  a: Pick<AssistantWorkRow, 'agentId' | 'workspaceId' | 'environmentId'>,
  b: { agentId: string | null; workspaceId: string; environmentId: string | null }
) {
  return a.agentId === b.agentId && a.workspaceId === b.workspaceId && a.environmentId === b.environmentId
}

class AssistantWorkService {
  /** Called from an explicit user action. The model cannot grant itself a new conversation. */
  linkTx(tx: DbOrTx, coordinatorId: string, sessionId: string) {
    const target = this.targetTx(tx, sessionId)
    const anchorId = getAgentSessionHead(tx, sessionId)
    if (!target || target.purpose !== 'ordinary' || !anchorId) throw DataApiErrorFactory.notFound('Session')
    const existing = this.linkedTx(tx, coordinatorId, sessionId)
    if (existing && sameTarget(existing, target)) return existing
    const { agentId, workspaceId, environmentId } = target
    const link = { coordinatorId, sessionId, agentId, workspaceId, environmentId, grantId: uuidv4(), anchorId }
    return tx.insert(links).values(link).onConflictDoUpdate({ target: links.sessionId, set: link }).returning().get()
  }

  unlinkTx(tx: DbOrTx, coordinatorId: string, sessionId: string) {
    tx.delete(links)
      .where(and(eq(links.coordinatorId, coordinatorId), eq(links.sessionId, sessionId)))
      .run()
  }

  linkedTx(tx: DbOrTx, coordinatorId: string, sessionId: string) {
    return tx
      .select()
      .from(links)
      .where(and(eq(links.coordinatorId, coordinatorId), eq(links.sessionId, sessionId)))
      .get()
  }

  targetTx(tx: DbOrTx, sessionId: string) {
    const target = tx
      .select({
        sessionId: sessions.id,
        agentId: agents.id,
        agentType: agents.type,
        name: sessions.name,
        workspaceId: sessions.workspaceId,
        environmentId: sessions.environmentId,
        purpose: sessions.purpose,
        configuration: agents.configuration
      })
      .from(sessions)
      .innerJoin(agents, eq(sessions.agentId, agents.id))
      .where(
        and(
          eq(sessions.id, sessionId),
          eq(sessions.type, 'conversation'),
          isNull(sessions.ownerSessionId),
          isNull(sessions.deletedAt),
          isNull(agents.deletedAt)
        )
      )
      .get()
    if (
      !target ||
      target.purpose === 'coordinator' ||
      agentTaskConversationService.isBoundByAnyTaskTx(tx, sessionId) ||
      target.configuration.builtin_role === BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT ||
      target.configuration.builtin_role === BUILTIN_AGENT_ROLE.DOCTOR ||
      (target.agentType === 'local' && !agentProviderService.isEnabledTx(tx, target.agentId))
    )
      return undefined
    return { ...target, purpose: target.purpose }
  }

  isDefaultPrivateTargetTx(tx: DbOrTx, work: AssistantWorkRow) {
    const target = this.targetTx(tx, work.sessionId)
    return (
      target?.purpose === 'worker' &&
      target.configuration.builtin_role === BUILTIN_AGENT_ROLE.ASSISTANT &&
      tx
        .select({ type: agentWorkspaceTable.type })
        .from(agentWorkspaceTable)
        .where(eq(agentWorkspaceTable.id, work.workspaceId))
        .get()?.type === 'system'
    )
  }

  resolveTargetTx(tx: DbOrTx, coordinatorId: string, sessionId: string, previous?: AssistantWorkRow) {
    const target = this.targetTx(tx, sessionId)
    if (!target || (previous && (!sameTarget(previous, target) || previous.sessionId !== sessionId)))
      throw DataApiErrorFactory.notFound('Work target')
    const link = target.purpose === 'ordinary' ? this.linkedTx(tx, coordinatorId, sessionId) : undefined
    if (
      (target.purpose === 'ordinary' && (!link || !sameTarget(link, target))) ||
      (previous && previous.grantId !== (link?.grantId ?? null))
    )
      throw DataApiErrorFactory.notFound('Work grant')
    if (target.environmentId)
      agentWorkspaceEnvironmentService.assertBindableTx(tx, target.environmentId, target.workspaceId, 'dispatch work')
    return { ...target, grantId: link?.grantId ?? null, anchorId: link?.anchorId }
  }

  findIntentTx(tx: DbOrTx, owner: string, sourceId: string, item: number, parentId?: string) {
    return tx
      .select()
      .from(works)
      .where(
        and(
          eq(works.ownerSessionId, owner),
          parentId ? and(eq(works.parentDeliveryId, parentId), eq(works.revision, 1)) : eq(works.sourceId, sourceId),
          eq(works.item, item)
        )
      )
      .get()
  }

  byDeliveryTx(tx: DbOrTx, deliveryId: string) {
    return tx.select().from(works).where(eq(works.deliveryId, deliveryId)).get()
  }

  currentTx(tx: DbOrTx, workRef: string) {
    return tx.select().from(works).where(eq(works.workRef, workRef)).orderBy(desc(works.revision)).limit(1).get()
  }

  recordTx(tx: DbOrTx, work: InsertAssistantWorkRow) {
    return tx.insert(works).values(admitItemTx(tx, work)).returning().get()
  }

  /** Check the original holder, target, grant and message link before a claim or reply. */
  verifyTx(tx: DbOrTx, work: AssistantWorkRow, owner: string, sessionId: string, requireCurrent = true) {
    if (
      work.ownerSessionId !== owner ||
      work.sessionId !== sessionId ||
      (requireCurrent && this.currentTx(tx, work.workRef)?.deliveryId !== work.deliveryId)
    )
      throw DataApiErrorFactory.notFound('Work revision')
    if (work.parentDeliveryId) {
      const parent = this.byDeliveryTx(tx, work.parentDeliveryId)
      if (
        !parent ||
        parent.parentDeliveryId ||
        parent.sessionId !== owner ||
        parent.workspaceId !== work.workspaceId ||
        !readAssignmentTx(tx, parent.deliveryId) ||
        work.grantId ||
        work.environmentId
      )
        throw DataApiErrorFactory.notFound('Parent assignment')
      this.verifyTx(tx, parent, parent.ownerSessionId, owner, requireCurrent)
    }
    const assignment = readAssignmentTx(tx, work.deliveryId)
    const target = assignment ? verifyAssignmentHolderTx(tx, work) : this.resolveTargetTx(tx, owner, sessionId, work)
    const request = tx
      .select({
        envelope: messages.delivery,
        replyId: messages.replyId,
        status: messages.deliveryStatus,
        replyAnchor: messages.data,
        sender: messages.deliverySenderSessionId
      })
      .from(messages)
      .where(
        and(
          eq(messages.id, work.deliveryId),
          eq(messages.sessionId, sessionId),
          eq(messages.role, 'user'),
          isNull(messages.deliveryInReplyTo)
        )
      )
      .get()
    if (
      !request?.envelope?.coordinated ||
      request.sender !== owner ||
      request.envelope.sender.sessionId !== owner ||
      request.envelope.receiver.sessionId !== sessionId ||
      request.envelope.receiver.agentId !== target.agentId ||
      request.envelope.replyPolicy !== (assignment ? 'none' : 'completion') ||
      request.envelope.projectEvent ||
      (assignment && request.replyAnchor.deliveryReplyAnchor !== assignment.replyAnchor) ||
      !request.replyAnchor.deliveryReplyAnchor ||
      !tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.sessionId, owner),
            eq(messages.id, work.sourceId),
            eq(messages.replyId, request.replyAnchor.deliveryReplyAnchor)
          )
        )
        .get()
    )
      throw DataApiErrorFactory.notFound('Work request')
    return { ...request, envelope: request.envelope }
  }

  private originTx(tx: DbOrTx, work: AssistantWorkRow) {
    const root = work.parentDeliveryId ? this.byDeliveryTx(tx, work.parentDeliveryId) : work
    if (!root || root.parentDeliveryId) return
    return tx
      .select({ scheduled: sql<number>`json_type(${messages.data},'$.managedScheduleRunId') IS NOT NULL` })
      .from(messages)
      .where(and(eq(messages.id, root.sourceId), eq(messages.sessionId, root.ownerSessionId)))
      .get()
  }

  isPublicTx(tx: DbOrTx, work: AssistantWorkRow): boolean {
    return this.originTx(tx, work)?.scheduled === 0
  }

  isScheduledDeliveryTx(tx: DbOrTx, requestId: string): boolean {
    const work = this.byDeliveryTx(tx, requestId)
    return !!work && this.originTx(tx, work)?.scheduled === 1
  }

  isScheduledDeliveryMessageTx(tx: DbOrTx, { id, delivery }: Pick<AgentSessionMessageEntity, 'id' | 'delivery'>) {
    return (
      delivery?.coordinated === true &&
      this.isScheduledDeliveryTx(tx, delivery.projectEvent?.startId ?? delivery.inReplyTo ?? id)
    )
  }

  /** Native context ownership protects a retained or compacted delivery even if it is off the selected product path. */
  hasScheduledDeliveryHistoryTx(tx: DbOrTx, sessionId: string, branchHead?: string, contextId?: string): boolean {
    if (!branchHead && !contextId) return false
    return Boolean(
      tx
        .select({ id: messages.id })
        .from(messages)
        .innerJoin(
          works,
          eq(
            works.deliveryId,
            sql`coalesce(${messages.deliveryInReplyTo},${messages.delivery} ->> '$.projectEvent.startId',${messages.id})`
          )
        )
        .leftJoin(parentWork, eq(parentWork.deliveryId, works.parentDeliveryId))
        .innerJoin(
          workSource,
          and(
            eq(workSource.id, sql`coalesce(${parentWork.sourceId},${works.sourceId})`),
            eq(workSource.sessionId, sql`coalesce(${parentWork.ownerSessionId},${works.ownerSessionId})`),
            sql`json_type(${workSource.data},'$.managedScheduleRunId') IS NOT NULL`
          )
        )
        .where(
          and(
            eq(messages.sessionId, sessionId),
            eq(messages.role, 'user'),
            coordinatedDeliverySql(messages.delivery),
            or(
              branchHead
                ? inArray(messages.id, agentSessionPathIds(sessionId, branchHead, { stopAtContextBoundary: true }))
                : undefined,
              contextId ? eq(messages.inputContextId, contextId) : undefined
            )
          )
        )
        .limit(1)
        .get()
    )
  }

  listCurrent(
    owner: string,
    db: DbOrTx = application.get('DbService').getDb(),
    workspaceId?: string,
    scheduled?: { sourceId: string; parentDeliveryId?: string }
  ) {
    return db
      .select({
        work: works,
        status: messages.deliveryStatus,
        delivery: messages.delivery,
        projectId: projects.workspaceId
      })
      .from(works)
      .leftJoin(parentWork, eq(parentWork.deliveryId, works.parentDeliveryId))
      .innerJoin(
        workSource,
        and(
          eq(
            workSource.id,
            sql`CASE WHEN ${works.parentDeliveryId} IS NULL THEN ${works.sourceId} ELSE ${parentWork.sourceId} END`
          ),
          eq(workSource.sessionId, sql`coalesce(${parentWork.ownerSessionId},${works.ownerSessionId})`),
          scheduled
            ? and(
                eq(workSource.id, scheduled.sourceId),
                sql`json_type(${workSource.data},'$.managedScheduleRunId') = 'text'`,
                scheduled.parentDeliveryId
                  ? eq(works.parentDeliveryId, scheduled.parentDeliveryId)
                  : isNull(works.parentDeliveryId)
              )
            : sql`json_type(${workSource.data},'$.managedScheduleRunId') IS NULL`
        )
      )
      .leftJoin(projects, eq(projects.workspaceId, works.workspaceId))
      .leftJoin(messages, and(eq(messages.id, works.deliveryId), eq(messages.sessionId, works.sessionId)))
      .where(
        and(
          eq(works.ownerSessionId, owner),
          workspaceId === undefined ? undefined : eq(works.workspaceId, workspaceId),
          notExists(
            db
              .select({ id: newer.deliveryId })
              .from(newer)
              .where(and(eq(newer.workRef, works.workRef), gt(newer.revision, works.revision)))
          )
        )
      )
      .orderBy(desc(works.createdAt), desc(works.deliveryId))
      .all()
  }

  listLinked(owner: string) {
    const db = application.get('DbService').getDb()
    return db
      .select({ id: links.sessionId, name: sessions.name, grantId: links.grantId, workspaceId: links.workspaceId })
      .from(links)
      .innerJoin(sessions, eq(sessions.id, links.sessionId))
      .where(and(eq(links.coordinatorId, owner), ordinarySessionPurposeFilter, isNull(sessions.deletedAt)))
      .all()
  }

  locations() {
    const db = application.get('DbService').getDb()
    const workspaces = db
      .select({ id: agentWorkspaceTable.id, name: agentWorkspaceTable.name })
      .from(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.type, 'user'))
      .all()
    const active = db
      .select({ id: environments.id, name: environments.name, workspaceId: environments.workspaceId })
      .from(environments)
      .innerJoin(agentWorkspaceTable, eq(agentWorkspaceTable.id, environments.workspaceId))
      .where(and(eq(agentWorkspaceTable.type, 'user'), isNull(environments.releasedAt)))
      .all()
    return { workspaces, environments: active }
  }
}

export const assistantWorkService = new AssistantWorkService()

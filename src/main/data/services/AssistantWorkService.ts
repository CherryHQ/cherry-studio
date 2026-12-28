import { and, desc, eq, exists, gt, inArray, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { application } from '@application'
import { agentTable as agents } from '@data/db/schemas/agent'
import { agentProviderBindingTable as bindings } from '@data/db/schemas/agentProvider'
import { agentSessionTable as sessions, ordinarySessionPurposeFilter } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentTaskConversationTable as tasks } from '@data/db/schemas/agentTaskConversation'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable as environments } from '@data/db/schemas/agentWorkspaceEnvironment'
import {
  assistantProjectTable as projects,
  assistantWorkTable as works,
  type AssistantWorkRow
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { agentSessionPathIds, validateAgentSessionParent } from './agentSessionMessageTree'
import { agentWorkspaceEnvironmentService } from './AgentWorkspaceEnvironmentService'
import { admitItemTx, readAssignmentTx, verifyAssignmentHolderTx, type WorkAdmission } from './assistantAssignments'
import { coordinatedDeliverySql } from './coordinatedMessageVisibility'
import { notCoordinatorAgent } from './utils/coordinatorAgent'

const newer = alias(works, 'newer')
const parentWork = alias(works, 'summary_parent')
const workSource = alias(messages, 'summary_origin')

function eligibleAgentTx(tx: DbOrTx) {
  return and(
    isNull(agents.deletedAt),
    notCoordinatorAgent(tx),
    sql`json_extract(${agents.configuration}, '$.builtin_role') IS NOT ${BUILTIN_AGENT_ROLE.DOCTOR}`,
    or(
      ne(agents.type, 'local'),
      exists(
        tx
          .select({ id: bindings.agentId })
          .from(bindings)
          .where(and(eq(bindings.agentId, agents.id), eq(bindings.enabled, true)))
      )
    )
  )
}

function eligibleConversationTx(tx: DbOrTx) {
  return and(
    eq(sessions.type, 'conversation'),
    isNull(sessions.ownerSessionId),
    isNull(sessions.deletedAt),
    notExists(
      tx
        .select({ id: tasks.sessionId })
        .from(tasks)
        .where(and(eq(tasks.sessionId, sessions.id), eq(tasks.isBound, true)))
    )
  )
}

class AssistantWorkService {
  /** Keep this predicate independent of the agent alias used by each search query. */
  ordinaryTargetFilterTx(tx: DbOrTx) {
    return and(
      ordinarySessionPurposeFilter,
      eligibleConversationTx(tx),
      exists(
        tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.id, sessions.agentId), eligibleAgentTx(tx)))
      )
    )!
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
        head: sessions.activeNodeId,
        configuration: agents.configuration
      })
      .from(sessions)
      .innerJoin(agents, eq(sessions.agentId, agents.id))
      .where(
        and(
          eq(sessions.id, sessionId),
          or(eq(sessions.purpose, 'worker'), ordinarySessionPurposeFilter),
          eligibleConversationTx(tx),
          eligibleAgentTx(tx)
        )
      )
      .get()
    if (!target || target.purpose === 'coordinator') return undefined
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

  private hasReleasedEnvironmentTx(tx: DbOrTx, environmentId: string, workspaceId: string): boolean {
    const environment = tx
      .select({ workspaceId: environments.workspaceId, releasedAt: environments.releasedAt })
      .from(environments)
      .where(eq(environments.id, environmentId))
      .get()
    return Boolean(environment && environment.workspaceId === workspaceId && environment.releasedAt !== null)
  }

  private verifyTargetTx(tx: DbOrTx, coordinatorId: string, sessionId: string, work: AssistantWorkRow) {
    const target = this.targetTx(tx, sessionId)
    if (
      !target ||
      work.ownerSessionId !== coordinatorId ||
      work.sessionId !== sessionId ||
      (work.parentDeliveryId && target.purpose !== 'worker') ||
      work.agentId !== target.agentId ||
      work.workspaceId !== target.workspaceId
    )
      throw DataApiErrorFactory.notFound('Work target')
    if (work.environmentId === target.environmentId) {
      return { target, releasedEnvironment: false }
    }
    if (
      work.environmentId !== null &&
      target.environmentId === null &&
      this.hasReleasedEnvironmentTx(tx, work.environmentId, work.workspaceId)
    ) {
      return { target, releasedEnvironment: true }
    }
    throw DataApiErrorFactory.notFound('Work target')
  }

  resolveTargetTx(tx: DbOrTx, coordinatorId: string, sessionId: string, previous?: AssistantWorkRow) {
    const target = this.targetTx(tx, sessionId)
    if (
      !target ||
      (previous &&
        (previous.ownerSessionId !== coordinatorId ||
          previous.sessionId !== sessionId ||
          previous.agentId !== target.agentId ||
          previous.workspaceId !== target.workspaceId)) ||
      (previous?.parentDeliveryId && target.purpose !== 'worker')
    )
      throw DataApiErrorFactory.notFound('Work target')
    if (previous && previous.environmentId !== target.environmentId) {
      if (
        previous.environmentId !== null &&
        target.environmentId === null &&
        this.hasReleasedEnvironmentTx(tx, previous.environmentId, previous.workspaceId)
      ) {
        throw DataApiErrorFactory.invalidOperation(
          'dispatch work',
          'The isolated worktree for this work was already released. Request new_worktree: true or start new work.'
        )
      }
      throw DataApiErrorFactory.notFound('Work target')
    }
    if (target.environmentId)
      agentWorkspaceEnvironmentService.assertBindableTx(tx, target.environmentId, target.workspaceId, 'dispatch work')
    // A revision follows its persisted delivery even if the user selects a different branch.
    if (target.purpose === 'ordinary' && !previous) {
      if (!target.head) throw DataApiErrorFactory.notFound('Session branch')
      validateAgentSessionParent(tx, sessionId, target.head)
      return { ...target, anchorId: target.head }
    }
    return { ...target, anchorId: undefined }
  }

  findIntentTx(tx: DbOrTx, owner: string, sourceId: string, fingerprint: string, parentId?: string) {
    return tx
      .select()
      .from(works)
      .where(
        and(
          eq(works.ownerSessionId, owner),
          parentId ? and(eq(works.parentDeliveryId, parentId), eq(works.revision, 1)) : eq(works.sourceId, sourceId),
          eq(works.fingerprint, fingerprint)
        )
      )
      .orderBy(works.item)
      .get()
  }

  byDeliveryTx(tx: DbOrTx, deliveryId: string) {
    return tx.select().from(works).where(eq(works.deliveryId, deliveryId)).get()
  }

  byRevisionTx(tx: DbOrTx, workRef: string, revision: number) {
    return tx
      .select()
      .from(works)
      .where(and(eq(works.workRef, workRef), eq(works.revision, revision)))
      .get()
  }

  currentTx(tx: DbOrTx, workRef: string) {
    return tx.select().from(works).where(eq(works.workRef, workRef)).orderBy(desc(works.revision)).limit(1).get()
  }

  recordTx(tx: DbOrTx, work: WorkAdmission) {
    return tx.insert(works).values(admitItemTx(tx, work)).returning().get()
  }

  /** Check the original holder, target and message link before a claim or reply. */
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
        work.environmentId
      )
        throw DataApiErrorFactory.notFound('Parent assignment')
      this.verifyTx(tx, parent, parent.ownerSessionId, owner, requireCurrent)
    }
    const assignment = readAssignmentTx(tx, work.deliveryId)
    const { target, releasedEnvironment } = assignment
      ? { target: verifyAssignmentHolderTx(tx, work), releasedEnvironment: false }
      : this.verifyTargetTx(tx, owner, sessionId, work)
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
    if (work.environmentId) {
      const settled = request.status === 'consumed' || request.status === 'failed'
      if (releasedEnvironment) {
        if (!settled) throw DataApiErrorFactory.notFound('Selected worktree')
      } else if (
        agentWorkspaceEnvironmentService.checkoutIdentityTx(tx, work.environmentId, work.workspaceId) !==
        request.envelope.checkoutIdentity
      ) {
        throw DataApiErrorFactory.notFound('Selected worktree')
      }
    }
    return { ...request, envelope: request.envelope }
  }

  private originTx(tx: DbOrTx, work: AssistantWorkRow) {
    const root = work.parentDeliveryId ? this.byDeliveryTx(tx, work.parentDeliveryId) : work
    if (!root || root.parentDeliveryId) return
    return tx
      .select({
        scheduled: sql<number>`json_type(${messages.data},'$.managedScheduleRunId') IS NOT NULL`,
        runId: sql<string | null>`${messages.data} ->> '$.managedScheduleRunId'`
      })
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

  isBackgroundScheduledDeliveryMessageTx(
    tx: DbOrTx,
    { id, delivery }: Pick<AgentSessionMessageEntity, 'id' | 'delivery'>
  ): boolean {
    if (delivery?.coordinated !== true) return false
    const work = this.byDeliveryTx(tx, delivery.projectEvent?.startId ?? delivery.inReplyTo ?? id)
    if (!work) return false
    const origin = this.originTx(tx, work)
    if (origin?.scheduled !== 1) return false
    if (!origin.runId) return true
    const run = tx
      .select({ operationKind: agentTaskRunTable.operationKind })
      .from(agentTaskRunTable)
      .where(and(eq(agentTaskRunTable.id, origin.runId), isNotNull(agentTaskRunTable.planRevision)))
      .get()
    return run?.operationKind !== 'manual'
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
    scheduled?: { sourceId: string; parentDeliveryId?: string },
    workRef?: string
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
          workRef === undefined ? undefined : eq(works.workRef, workRef),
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

  recentSessionIdsTx(tx: DbOrTx, workspaceId: string | undefined, limit: number, offset: number) {
    return tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(this.ordinaryTargetFilterTx(tx), workspaceId ? eq(sessions.workspaceId, workspaceId) : undefined))
      .orderBy(desc(sessions.lastActivityAt), desc(sessions.id))
      .limit(limit)
      .offset(offset)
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

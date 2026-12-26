import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm'

import { agentChannelTable as channels } from '@data/db/schemas/agentChannel'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { jobScheduleTable as schedules } from '@data/db/schemas/job'
import {
  assistantProjectTable as projects,
  assistantWorkTable as works,
  personalAssistantTable as global
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import { openAssignmentsTx } from './assistantAssignments'
import { findProjectTx } from './assistantProjects'
import { assistantWorkService } from './AssistantWorkService'
import { assertWorkspacePlanTargetsTx } from './assistantWorkspacePlans'
import { coordinatedDeliverySql } from './coordinatedMessageVisibility'

/** Only a whole-workspace deletion can retire managed sessions. Repeat under the session locks and at commit. */
export function inspectWorkspaceDeletionTx(tx: DbOrTx, workspaceId: string) {
  function refuse(): never {
    throw DataApiErrorFactory.resourceLocked('Workspace', workspaceId, 'unverified session or assignment ownership')
  }
  assertWorkspacePlanTargetsTx(tx, workspaceId)
  const project = findProjectTx(tx, workspaceId)
  if (project?.scope.binding === 'needs_repair') refuse()
  const coordinator = project?.mainSessionId
  const agent = project?.agentId
  const owner = tx.select().from(global).get()
  const local = eq(sessions.workspaceId, workspaceId)
  const localIds = tx.select({ id: sessions.id }).from(sessions).where(local)
  const members = tx
    .select({
      id: sessions.id,
      agentId: sessions.agentId,
      purpose: sessions.purpose,
      owner: sessions.ownerSessionId,
      type: sessions.type,
      task: sessions.taskId,
      bound: projects.workspaceId
    })
    .from(sessions)
    .leftJoin(projects, eq(projects.mainSessionId, sessions.id))
    .where(local)
    .orderBy(asc(sessions.id))
    .all()
  const byId = new Map(members.map((m) => [m.id, m]))
  // A foreign child would be silently deleted by the owner_session_id cascade.
  if (
    tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          ne(sessions.workspaceId, workspaceId),
          or(inArray(sessions.ownerSessionId, localIds), agent ? eq(sessions.agentId, agent) : undefined)
        )
      )
      .get()
  )
    refuse()
  if (
    agent &&
    (tx.select({ id: channels.id }).from(channels).where(eq(channels.agentId, agent)).get() ||
      tx
        .select({ id: schedules.id })
        .from(schedules)
        .where(sql`json_extract(${schedules.jobInputTemplate}, '$.agentId') = ${agent}`)
        .get())
  )
    refuse()

  const workers = new Set<string>()
  for (const member of members) {
    if (member.id === owner?.mainSessionId || (member.bound && member.bound !== workspaceId)) refuse()
    if (member.owner) {
      const parent = byId.get(member.owner)
      if (
        !parent ||
        parent.owner ||
        member.type !== 'background' ||
        member.task !== null ||
        parent.agentId !== member.agentId
      )
        refuse()
      continue
    }
    if (member.id === coordinator) continue
    if (member.purpose === 'coordinator' || (agent && member.agentId === agent)) refuse()
    if (member.purpose === 'worker') {
      if (member.type !== 'conversation' || !member.agentId) refuse()
      workers.add(member.id)
    }
  }

  const related = tx
    .select({
      session: works.sessionId,
      agent: works.agentId,
      workspace: works.workspaceId,
      sender: works.ownerSessionId,
      status: messages.deliveryStatus,
      delivery: messages.delivery
    })
    .from(works)
    .leftJoin(messages, eq(messages.id, works.deliveryId))
    .where(or(inArray(works.sessionId, localIds), inArray(works.ownerSessionId, localIds)))
    .all()
  for (const work of related) {
    const target = byId.get(work.session)
    if (work.workspace !== workspaceId || (work.sender !== owner?.mainSessionId && work.sender !== coordinator))
      refuse()
    if (work.status === 'accepted' || work.status === 'delivering') {
      if (
        !target ||
        target.agentId !== work.agent ||
        !work.delivery?.coordinated ||
        work.delivery.sender.sessionId !== work.sender ||
        work.delivery.receiver.sessionId !== work.session ||
        work.delivery.receiver.agentId !== work.agent
      )
        refuse()
    }
    if (target?.agentId === work.agent) workers.delete(work.session)
  }
  if (workers.size) refuse()

  const open = openAssignmentsTx(tx, { project: workspaceId })
  for (const { work } of open) {
    if (
      !owner?.mainSessionId ||
      work.ownerSessionId !== owner.mainSessionId ||
      work.sessionId !== coordinator ||
      work.agentId !== agent
    )
      refuse()
    const start = assistantWorkService.verifyTx(tx, work, owner.mainSessionId, work.sessionId)
    if (start.envelope.sender.agentId !== owner.agentId) refuse()
  }
  if (
    owner?.mainSessionId &&
    tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.sessionId, owner.mainSessionId),
          inArray(messages.deliverySenderSessionId, localIds),
          eq(messages.deliveryStatus, 'delivering'),
          coordinatedDeliverySql(messages.delivery)
        )
      )
      .get()
  )
    throw DataApiErrorFactory.resourceLocked('Workspace', workspaceId, 'a coordinator processing a result')

  return { ids: members.map((m) => m.id), project, open }
}

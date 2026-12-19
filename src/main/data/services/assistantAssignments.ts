import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, notExists, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import {
  assistantAssignmentTable as assignments,
  assistantProjectTable as projects,
  assistantWorkTable as works,
  type AssistantWorkRow,
  type AssistantProjectRow,
  type InsertAssistantWorkRow
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { UpdateProject } from '@shared/data/api/schemas/personalAssistant'

import { assertProjectWorkAllowedTx, readProjectTx } from './assistantProjects'

export const MAX_WORK_ITEMS = 64

export function readAssignmentTx(tx: DbOrTx, deliveryId: string) {
  return tx.select().from(assignments).where(eq(assignments.deliveryId, deliveryId)).get()
}

export function confirmedStartFailureTx(tx: DbOrTx, deliveryId: string): boolean {
  const start = tx
    .select({ envelope: messages.delivery })
    .from(messages)
    .where(and(eq(messages.id, deliveryId), eq(messages.deliveryStatus, 'failed'), isNull(messages.replyId)))
    .get()
  const code = start?.envelope?.error?.code
  if (
    start?.envelope?.outcome !== 'failed' ||
    !code ||
    ![
      'TARGET_UNAVAILABLE',
      'SENDER_FORBIDDEN',
      'SESSION_TOOL_FORBIDDEN',
      'TARGET_AGENT_DELETED',
      'TARGET_SESSION_ORPHANED',
      'TARGET_SESSION_NOT_FOUND'
    ].includes(code)
  )
    return false
  return !tx.select({ id: works.deliveryId }).from(works).where(eq(works.parentDeliveryId, deliveryId)).get()
}

export function verifyAssignmentHolderTx(tx: DbOrTx, work: AssistantWorkRow) {
  const project = readProjectTx(tx, work.workspaceId)
  if (
    project.scope.binding !== 'bound' ||
    project.mainSessionId !== work.sessionId ||
    project.agentId !== work.agentId ||
    work.parentDeliveryId ||
    work.grantId ||
    work.environmentId
  )
    throw DataApiErrorFactory.notFound('Project assignment')
  return project
}

function itemsTx(tx: DbOrTx, { ownerSessionId, sourceId, parentDeliveryId, revision }: InsertAssistantWorkRow) {
  return tx
    .select()
    .from(works)
    .where(
      and(
        eq(works.ownerSessionId, ownerSessionId),
        parentDeliveryId && revision === 1
          ? and(eq(works.parentDeliveryId, parentDeliveryId), eq(works.revision, 1))
          : eq(works.sourceId, sourceId)
      )
    )
    .all()
}

function conflict(): never {
  throw DataApiErrorFactory.conflict('Refresh the original request and its accepted items.', 'Work')
}

/** Accepted rows are the budget. A replay or a rolled back delivery never spends a second slot. */
export function admitItemTx(tx: DbOrTx, input: InsertAssistantWorkRow) {
  const siblings = itemsTx(tx, input)
  if (siblings.some((row) => row.item === input.item)) conflict()
  const manifest = siblings.find((row) => row.jointItems)?.jointItems
  const items = input.jointItems
  if (
    items &&
    (items.length < 2 ||
      items.length > MAX_WORK_ITEMS ||
      input.item > items.length ||
      items.some((s) => !s.trim() || s.length > 140))
  )
    conflict()
  if (siblings.length && JSON.stringify(manifest ?? null) !== JSON.stringify(items ?? null)) conflict()
  let rootSource = input.sourceId
  let rootOwner = input.ownerSessionId
  if (input.parentDeliveryId) {
    const parent = tx.select().from(works).where(eq(works.deliveryId, input.parentDeliveryId)).get()
    const assignment = readAssignmentTx(tx, input.parentDeliveryId)
    if (
      !parent ||
      !assignment ||
      assignment.outcome ||
      parent.sessionId !== input.ownerSessionId ||
      parent.workspaceId !== input.workspaceId
    )
      conflict()
    verifyAssignmentHolderTx(tx, parent)
    rootSource = parent.sourceId
    rootOwner = parent.ownerSessionId
  }
  const root = alias(works, 'root')
  const starts = tx
    .select({ deliveryId: root.deliveryId })
    .from(root)
    .where(and(eq(root.ownerSessionId, rootOwner), eq(root.sourceId, rootSource)))
  const accepted = tx
    .select({ id: works.deliveryId })
    .from(works)
    .where(
      or(
        and(eq(works.ownerSessionId, rootOwner), eq(works.sourceId, rootSource)),
        inArray(works.parentDeliveryId, starts)
      )
    )
    .limit(MAX_WORK_ITEMS)
    .all()
  if (accepted.length >= MAX_WORK_ITEMS) conflict()
  return manifest ? { ...input, jointItems: null } : input
}

/** A revision inherits the last declared group unless its request declares a new one. */
export function readJointWorkTx(tx: DbOrTx, deliveryId: string) {
  const match = tx.select().from(works).where(eq(works.deliveryId, deliveryId)).get()
  if (!match) return
  const declared = tx
    .select({ source: works.sourceId })
    .from(works)
    .where(and(eq(works.ownerSessionId, match.ownerSessionId), isNotNull(works.jointItems)))
  const original =
    match.revision === 1
      ? match
      : tx
          .select()
          .from(works)
          .where(
            and(
              eq(works.workRef, match.workRef),
              lte(works.revision, match.revision),
              or(eq(works.revision, 1), inArray(works.sourceId, declared))
            )
          )
          .orderBy(desc(works.revision))
          .get()
  if (!original) return
  const accepted = itemsTx(tx, original)
  const manifest = accepted.find((row) => row.jointItems)?.jointItems
  if (!manifest) return
  const missing: string[] = []
  const members = manifest.map((title, i) => {
    const member = accepted.find((row) => row.item === i + 1)
    if (!member) {
      missing.push(title)
      return { title, item: i + 1 }
    }
    const current = tx
      .select({
        id: works.deliveryId,
        ref: works.workRef,
        revision: works.revision,
        assignment: assignments.deliveryId,
        final: assignments.outcome,
        status: messages.deliveryStatus,
        outcome: messages.delivery
      })
      .from(works)
      .leftJoin(assignments, eq(assignments.deliveryId, works.deliveryId))
      .leftJoin(messages, eq(messages.id, works.deliveryId))
      .where(eq(works.workRef, member.workRef))
      .orderBy(desc(works.revision))
      .limit(1)
      .get()!
    const outcome = current.assignment
      ? current.final
      : current.status === 'failed'
        ? 'failed'
        : current.status === 'consumed'
          ? current.outcome?.outcome
          : undefined
    return { title, item: i + 1, workRef: current.ref, revision: current.revision, deliveryId: current.id, outcome }
  })
  return { sourceId: original.sourceId, missing, members, ready: members.every((row) => !!row.outcome) }
}

/** Only the current holder can wait, acquire a new slot or protect a branch. */
export function openAssignmentsTx(tx: DbOrTx, filters: { project?: string; sessionId?: string } = {}) {
  const newer = alias(works, 'later_assignment')
  return tx
    .select({ work: works, assignment: assignments })
    .from(assignments)
    .innerJoin(works, eq(works.deliveryId, assignments.deliveryId))
    .where(
      and(
        isNull(assignments.outcome),
        filters.project ? eq(works.workspaceId, filters.project) : undefined,
        filters.sessionId ? eq(works.sessionId, filters.sessionId) : undefined,
        notExists(
          tx
            .select({ id: newer.deliveryId })
            .from(newer)
            .where(and(eq(newer.workRef, works.workRef), gt(newer.revision, works.revision)))
        )
      )
    )
    .all()
}

export function activeAssignmentDeliveryTx(tx: DbOrTx, work: AssistantWorkRow) {
  const assignment = readAssignmentTx(tx, work.deliveryId)
  if (!assignment) return
  return tx
    .select({ id: messages.id, turnRef: messages.deliveryTurnRef })
    .from(messages)
    .where(
      and(
        eq(messages.sessionId, work.sessionId),
        eq(messages.deliveryStatus, 'delivering'),
        or(
          eq(messages.id, work.deliveryId),
          assignment.reviewDeliveryId ? eq(messages.id, assignment.reviewDeliveryId) : undefined,
          inArray(
            messages.deliveryInReplyTo,
            tx.select({ id: works.deliveryId }).from(works).where(eq(works.parentDeliveryId, work.deliveryId))
          )
        )
      )
    )
    .get()
}

/** Both settings entry points advance the project and its open assignments in the same transaction. */
export function advanceProjectRevisionTx(
  tx: DbOrTx,
  current: AssistantProjectRow,
  patch: Pick<UpdateProject, 'state' | 'instructions'> = {}
) {
  const open = openAssignmentsTx(tx, { project: current.workspaceId })
  if (open.length && patch.state === 'archived')
    throw DataApiErrorFactory.resourceLocked('Project', current.workspaceId, 'open project assignments')
  const changed = patch.instructions !== undefined && patch.instructions !== current.instructions
  const revision = current.revision + 1
  const paused = (patch.state ?? current.state) === 'paused'
  for (const { work, assignment } of open) {
    const held = current.state === 'paused' && assignment.projectRevision + 1 === current.revision
    if ((!held && assignment.projectRevision !== current.revision) || assignment.needsReview) continue
    const active = activeAssignmentDeliveryTx(tx, work)
    const obsolete = changed || !!(active && held && !paused)
    // A held turn stays one revision behind through renames. It may settle but cannot dispatch.
    const projectRevision = paused && (held || active) ? current.revision : revision
    tx.update(assignments)
      .set(obsolete ? { needsReview: true } : { projectRevision })
      .where(eq(assignments.deliveryId, work.deliveryId))
      .run()
  }
  tx.update(projects)
    .set({ revision, instructions: patch.instructions, state: patch.state })
    .where(eq(projects.workspaceId, current.workspaceId))
    .run()
}

export function assertProjectClaimTx(tx: DbOrTx, work: AssistantWorkRow, scheduled: boolean) {
  assertProjectWorkAllowedTx(tx, work.workspaceId)
  const start = readAssignmentTx(tx, work.parentDeliveryId ?? work.deliveryId)
  if (!start) return
  const project = readProjectTx(tx, work.workspaceId)
  // Public assignments have a review checkpoint, not a user-specified execution deadline.
  if (start.needsReview || (scheduled && start.deadlineAt <= Date.now()) || start.projectRevision !== project.revision)
    throw DataApiErrorFactory.resourceLocked('Project', work.workspaceId, 'assignment needs review')
}

export function currentChildWorkTx(tx: DbOrTx, parentId: string) {
  const newer = alias(works, 'later_child')
  return tx
    .select()
    .from(works)
    .where(
      and(
        eq(works.parentDeliveryId, parentId),
        notExists(
          tx
            .select({ id: newer.deliveryId })
            .from(newer)
            .where(and(eq(newer.workRef, works.workRef), gt(newer.revision, works.revision)))
        )
      )
    )
    .all()
}

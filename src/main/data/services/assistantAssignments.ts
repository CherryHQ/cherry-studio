import { and, eq, gt, inArray, isNull, notExists, or } from 'drizzle-orm'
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
    work.environmentId
  )
    throw DataApiErrorFactory.notFound('Project assignment')
  return project
}

function conflict(): never {
  throw DataApiErrorFactory.conflict('Refresh the original request and its accepted items.', 'Work')
}

export type WorkAdmission = Omit<InsertAssistantWorkRow, 'item'>

/** Accepted rows are the budget. A replay or a rolled back delivery never spends a second slot. */
export function admitItemTx(tx: DbOrTx, input: WorkAdmission): InsertAssistantWorkRow {
  const { ownerSessionId, sourceId, parentDeliveryId, revision } = input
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
    .select({
      item: works.item,
      owner: works.ownerSessionId,
      source: works.sourceId,
      parent: works.parentDeliveryId,
      revision: works.revision
    })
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

  // New children share slots across project review turns. Every row also occupies its own source slot.
  const occupied = new Set<number>()
  for (const row of accepted) {
    if (row.owner !== ownerSessionId) continue
    const sibling = parentDeliveryId && revision === 1 && row.parent === parentDeliveryId && row.revision === 1
    if (row.source === sourceId || sibling) occupied.add(row.item)
  }
  let item = 1
  while (occupied.has(item)) item++
  return { ...input, item }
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

export function normalizePolicyOverride(
  override: UpdateProject['policyOverride']
): AssistantProjectRow['policyOverride'] | undefined {
  if (override === undefined) return undefined
  if (override === null) return null
  const normalized: NonNullable<AssistantProjectRow['policyOverride']> = {
    ...(override.permissionMode !== undefined ? { permissionMode: override.permissionMode } : {}),
    ...(override.mcps !== undefined ? { mcps: override.mcps } : {}),
    ...(override.disabledTools !== undefined ? { disabledTools: override.disabledTools } : {})
  }
  return Object.keys(normalized).length > 0 ? normalized : null
}

/** Both settings entry points advance the project and its open assignments in the same transaction. */
export function advanceProjectRevisionTx(
  tx: DbOrTx,
  current: AssistantProjectRow,
  patch: Pick<UpdateProject, 'state' | 'instructions' | 'policyOverride'> = {}
) {
  const open = openAssignmentsTx(tx, { project: current.workspaceId })
  if (open.length && patch.state === 'archived')
    throw DataApiErrorFactory.resourceLocked('Project', current.workspaceId, 'open project assignments')
  const changed = patch.instructions !== undefined && patch.instructions !== current.instructions
  const policyOverride = normalizePolicyOverride(patch.policyOverride)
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
    .set({
      revision,
      instructions: patch.instructions,
      state: patch.state,
      ...(policyOverride !== undefined ? { policyOverride } : {})
    })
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

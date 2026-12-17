import { and, desc, eq, inArray, isNotNull, or } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import {
  assistantAssignmentTable as assignments,
  assistantWorkTable as works,
  type AssistantWorkRow,
  type InsertAssistantWorkRow
} from '@data/db/schemas/personalAssistant'
import type { DbOrTx } from '@data/db/types'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import { readProjectTx } from './assistantProjects'

export const MAX_WORK_ITEMS = 64

export function readAssignmentTx(tx: DbOrTx, deliveryId: string) {
  return tx.select().from(assignments).where(eq(assignments.deliveryId, deliveryId)).get()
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

function itemsTx(tx: DbOrTx, owner: string, sourceId: string) {
  return tx
    .select()
    .from(works)
    .where(and(eq(works.ownerSessionId, owner), eq(works.sourceId, sourceId)))
    .all()
}

function conflict(): never {
  throw DataApiErrorFactory.conflict('Refresh the original request and its accepted items.', 'Work')
}

/** Accepted rows are the budget. A replay or a rolled back delivery never spends a second slot. */
export function admitItemTx(tx: DbOrTx, input: InsertAssistantWorkRow) {
  const siblings = itemsTx(tx, input.ownerSessionId, input.sourceId)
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

/** The original manifest survives a revision or an explicit transfer of one member. */
export function readJointWorkTx(tx: DbOrTx, deliveryId: string) {
  const match = tx.select().from(works).where(eq(works.deliveryId, deliveryId)).get()
  if (!match) return
  const original =
    match.revision === 1
      ? match
      : tx
          .select()
          .from(works)
          .where(and(eq(works.workRef, match.workRef), eq(works.revision, 1)))
          .get()
  if (!original) return
  const manifest = tx
    .select({ items: works.jointItems })
    .from(works)
    .where(
      and(
        eq(works.ownerSessionId, original.ownerSessionId),
        eq(works.sourceId, original.sourceId),
        isNotNull(works.jointItems)
      )
    )
    .get()?.items
  if (!manifest) return
  const accepted = itemsTx(tx, original.ownerSessionId, original.sourceId)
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

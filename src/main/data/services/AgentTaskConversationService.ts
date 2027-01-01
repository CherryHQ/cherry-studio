/**
 * Links between scheduled Agent tasks and conversations (`agent_task_conversation`).
 *
 * A task links a conversation while it is bound (`isBound`) or after the task has
 * delivered a report or run directly inside it (`hasDelivered`). Unbinding keeps
 * the link only when output was delivered, so never-used bindings leave no stale
 * entry in task-filtered discovery or "delete related conversations". Binding is
 * a flag on the link: a task binds at most one conversation, and a conversation
 * can be bound by several tasks. Callers validate the task and the conversation;
 * this owner keeps the links.
 */

import { and, eq, inArray } from 'drizzle-orm'
import { chunk } from 'es-toolkit'

import { application } from '@application'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { jobScheduleTable } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { jobScheduleService } from '@data/services/JobScheduleService'

const SQLITE_INARRAY_CHUNK = 500

export class AgentTaskConversationService {
  /** Make the conversation the task's bound conversation; callers unbind any current one first. */
  bindTx(tx: DbOrTx, taskId: string, sessionId: string): void {
    const now = Date.now()
    tx.insert(agentTaskConversationTable)
      .values({ taskId, sessionId, isBound: true, hasDelivered: false, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [agentTaskConversationTable.taskId, agentTaskConversationTable.sessionId],
        set: { isBound: true, updatedAt: now }
      })
      .run()
    jobScheduleService.touchUpdatedAtTx(tx, [taskId], now)
  }

  /** Link a conversation the task delivered a report into, keeping any binding it has. */
  linkTx(tx: DbOrTx, taskId: string, sessionId: string): void {
    // A report accepted after its task was deleted has no task left to link; the FK would fail the delivery.
    if (!tx.select({ id: jobScheduleTable.id }).from(jobScheduleTable).where(eq(jobScheduleTable.id, taskId)).get()) {
      return
    }
    const now = Date.now()
    tx.insert(agentTaskConversationTable)
      .values({ taskId, sessionId, isBound: false, hasDelivered: true, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [agentTaskConversationTable.taskId, agentTaskConversationTable.sessionId],
        set: { hasDelivered: true, updatedAt: now }
      })
      .run()
  }

  /** Unbind the task's bound conversation, keeping the link only if the task delivered output into it. */
  unbindTaskTx(tx: DbOrTx, taskId: string): boolean {
    const now = Date.now()
    const deleted = tx
      .delete(agentTaskConversationTable)
      .where(
        and(
          eq(agentTaskConversationTable.taskId, taskId),
          eq(agentTaskConversationTable.isBound, true),
          eq(agentTaskConversationTable.hasDelivered, false)
        )
      )
      .run()
    const updated = tx
      .update(agentTaskConversationTable)
      .set({ isBound: false, updatedAt: now })
      .where(
        and(
          eq(agentTaskConversationTable.taskId, taskId),
          eq(agentTaskConversationTable.isBound, true),
          eq(agentTaskConversationTable.hasDelivered, true)
        )
      )
      .run()
    const changed = deleted.changes + updated.changes > 0
    if (changed) jobScheduleService.touchUpdatedAtTx(tx, [taskId], now)
    return changed
  }

  /** Unbind the conversations from every task that binds them, pruning never-delivered links; returns those tasks. */
  unbindSessionsTx(tx: DbOrTx, sessionIds: readonly string[]): string[] {
    const now = Date.now()
    const taskIds: string[] = []
    for (const ids of chunk([...new Set(sessionIds)], SQLITE_INARRAY_CHUNK)) {
      const deleted = tx
        .delete(agentTaskConversationTable)
        .where(
          and(
            inArray(agentTaskConversationTable.sessionId, ids),
            eq(agentTaskConversationTable.isBound, true),
            eq(agentTaskConversationTable.hasDelivered, false)
          )
        )
        .returning({ taskId: agentTaskConversationTable.taskId })
        .all()
      const updated = tx
        .update(agentTaskConversationTable)
        .set({ isBound: false, updatedAt: now })
        .where(
          and(
            inArray(agentTaskConversationTable.sessionId, ids),
            eq(agentTaskConversationTable.isBound, true),
            eq(agentTaskConversationTable.hasDelivered, true)
          )
        )
        .returning({ taskId: agentTaskConversationTable.taskId })
        .all()
      for (const row of deleted) taskIds.push(row.taskId)
      for (const row of updated) taskIds.push(row.taskId)
    }
    const uniqueTaskIds = [...new Set(taskIds)]
    if (uniqueTaskIds.length > 0) jobScheduleService.touchUpdatedAtTx(tx, uniqueTaskIds, now)
    return uniqueTaskIds
  }

  isBoundTx(tx: DbOrTx, taskId: string, sessionId: string): boolean {
    return Boolean(
      tx
        .select({ taskId: agentTaskConversationTable.taskId })
        .from(agentTaskConversationTable)
        .where(
          and(
            eq(agentTaskConversationTable.taskId, taskId),
            eq(agentTaskConversationTable.sessionId, sessionId),
            eq(agentTaskConversationTable.isBound, true)
          )
        )
        .get()
    )
  }

  /** Whether any task binds the conversation, so its runs fork it and report into it. */
  isBoundByAnyTask(sessionId: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ taskId: agentTaskConversationTable.taskId })
        .from(agentTaskConversationTable)
        .where(and(eq(agentTaskConversationTable.sessionId, sessionId), eq(agentTaskConversationTable.isBound, true)))
        .get()
    )
  }

  /** Every task linked to the conversations, bound or not. */
  listTaskIdsForSessionsTx(tx: DbOrTx, sessionIds: readonly string[]): string[] {
    const taskIds = new Set<string>()
    for (const ids of chunk([...new Set(sessionIds)], SQLITE_INARRAY_CHUNK)) {
      for (const row of tx
        .select({ taskId: agentTaskConversationTable.taskId })
        .from(agentTaskConversationTable)
        .where(inArray(agentTaskConversationTable.sessionId, ids))
        .all()) {
        taskIds.add(row.taskId)
      }
    }
    return [...taskIds]
  }

  /** The conversation currently bound to the task, if any. */
  getBoundSessionIdTx(tx: DbOrTx, taskId: string): string | undefined {
    return tx
      .select({ sessionId: agentTaskConversationTable.sessionId })
      .from(agentTaskConversationTable)
      .where(and(eq(agentTaskConversationTable.taskId, taskId), eq(agentTaskConversationTable.isBound, true)))
      .get()?.sessionId
  }

  /** Every conversation linked to the task (bound or delivered). */
  listLinkedSessionIdsTx(tx: DbOrTx, taskId: string): string[] {
    return this.linkedSessionIdsQuery(tx, taskId)
      .all()
      .map((row) => row.sessionId)
  }

  /** The conversations linked to the task, as a subquery for session reads. */
  linkedSessionIdsQuery(tx: Pick<DbOrTx, 'select'>, taskId: string) {
    return tx
      .select({ sessionId: agentTaskConversationTable.sessionId })
      .from(agentTaskConversationTable)
      .where(eq(agentTaskConversationTable.taskId, taskId))
  }
}

export const agentTaskConversationService = new AgentTaskConversationService()

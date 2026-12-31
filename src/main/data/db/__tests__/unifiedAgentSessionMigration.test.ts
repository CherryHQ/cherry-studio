import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { groupTable } from '@data/db/schemas/group'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'

describe('migration 0073 migrate-forward', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0074_unified_agent_session_cutover' })

  it('adds unified columns, backfills agents, and cleans legacy tables after 0056', () => {
    const groupId = uuidv4()
    const agentGroupId = uuidv4()
    const assistantId = uuidv4()
    const agentId = uuidv4()
    const workspaceId = uuidv4()
    const sessionId = uuidv4()
    const rootMsgId = uuidv7()
    const userMsgId = uuidv7()

    dbh.db
      .insert(groupTable)
      .values([
        { id: groupId, entityType: 'assistant', name: 'Work', orderKey: 'a0', createdAt: 100, updatedAt: 100 },
        { id: agentGroupId, entityType: 'agent', name: 'Agents', orderKey: 'a1', createdAt: 100, updatedAt: 100 }
      ])
      .run()

    dbh.sqlite
      .prepare(
        `INSERT INTO assistant (id, name, prompt, emoji, description, group_id, settings, order_key, created_at, updated_at)
         VALUES (?, 'Legacy Assistant', 'Be concise.', '🤖', 'Legacy', ?, ?, 'a0', 100, 100)`
      )
      .run(assistantId, groupId, JSON.stringify(DEFAULT_ASSISTANT_SETTINGS))

    dbh.sqlite
      .prepare(
        `INSERT INTO agent (id, type, name, description, instructions, disabled_tools, configuration, order_key, created_at, updated_at)
         VALUES (?, 'pi-durable', 'Pre-0052 Agent', '', 'Hello', '[]', '{}', 'a0', 100, 100)`
      )
      .run(agentId)

    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'ws', path: '/tmp/pre-0052-ws', type: 'user', orderKey: 'a0' })
      .run()

    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, name: 'Existing Session', workspaceId, orderKey: 'a0' })
      .run()

    dbh.sqlite
      .prepare(
        `INSERT INTO agent_session_message (id, session_id, role, parent_id, data, status, created_at, updated_at)
         VALUES (?, ?, 'root', NULL, '{}', 'success', 100, 100),
                (?, ?, 'user', ?, '{}', 'success', 101, 101)`
      )
      .run(rootMsgId, sessionId, userMsgId, sessionId, rootMsgId)

    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    // Pre-existing agent survives and accepts new groupId column + ON DELETE SET NULL.
    dbh.db.update(agentTable).set({ groupId: agentGroupId }).where(eq(agentTable.id, agentId)).run()
    const [updatedAgent] = dbh.db.select().from(agentTable).where(eq(agentTable.id, agentId)).all()
    expect(updatedAgent.groupId).toBe(agentGroupId)

    dbh.db.delete(groupTable).where(eq(groupTable.id, agentGroupId)).run()
    const [afterGroupDelete] = dbh.db.select().from(agentTable).where(eq(agentTable.id, agentId)).all()
    expect(afterGroupDelete.groupId).toBeNull()

    // Pre-existing messages keep default siblingsGroupId = 0.
    const [migratedMsg] = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, userMsgId))
      .all()
    expect(migratedMsg.siblingsGroupId).toBe(0)

    // Cutover agent row is preserved while legacy assistant table + assistant group rows are dropped in 0056.
    expect(
      dbh.sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'assistant'`).all()
    ).toEqual([])
    expect(dbh.db.select().from(groupTable).where(eq(groupTable.id, groupId)).all()).toEqual([])
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, assistantId)).all()).toHaveLength(1)
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
  })
})

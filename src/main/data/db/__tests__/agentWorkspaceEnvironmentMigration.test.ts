import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { v4 as uuid } from 'uuid'
import { describe, expect, it } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'

describe('agent_workspace_environment migration (0049)', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0049_agent_workspace_environment' })

  // Catches migration loss on populated tables, broken FK ON DELETE SET NULL semantics, or accidental workspace mutation.
  it('migrates populated agent_workspace and agent_session rows intact and enforces environment FKs', () => {
    const workspaceId = uuid()
    const sessionId = uuid()
    dbh.sqlite
      .prepare(
        "INSERT INTO agent_workspace (id, name, type, path, order_key, created_at, updated_at) VALUES (?, 'Repo', 'user', '/tmp/repo', 'a0', 1, 1)"
      )
      .run(workspaceId)
    dbh.sqlite
      .prepare(
        "INSERT INTO agent_session (id, workspace_id, name, order_key, last_activity_at, created_at, updated_at) VALUES (?, ?, 'Existing', 'a0', 1, 1, 1)"
      )
      .run(sessionId, workspaceId)

    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

    expect(
      dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, workspaceId)).get()
    ).toMatchObject({
      id: workspaceId,
      type: 'user',
      path: '/tmp/repo'
    })
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).get()).toMatchObject({
      id: sessionId,
      workspaceId,
      environmentId: null
    })

    const envId = uuid()
    dbh.db
      .insert(agentWorkspaceEnvironmentTable)
      .values({
        id: envId,
        workspaceId,
        name: 'feat-1',
        path: '/tmp/repo-wt-1',
        pluginId: 'builtin.vcs',
        provisionerId: 'worktree',
        releasedAt: null
      })
      .run()
    dbh.db.update(agentSessionTable).set({ environmentId: envId }).where(eq(agentSessionTable.id, sessionId)).run()

    // Duplicate path must fail unique index.
    expect(() =>
      dbh.db
        .insert(agentWorkspaceEnvironmentTable)
        .values({
          id: uuid(),
          workspaceId,
          name: 'dup',
          path: '/tmp/repo-wt-1',
          pluginId: 'builtin.vcs',
          provisionerId: 'worktree',
          releasedAt: null
        })
        .run()
    ).toThrow(/UNIQUE constraint failed/)

    // Deleting the environment sets agent_session.environment_id to NULL rather than failing FK check.
    dbh.db.delete(agentWorkspaceEnvironmentTable).where(eq(agentWorkspaceEnvironmentTable.id, envId)).run()
    expect(
      dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).get()?.environmentId
    ).toBeNull()

    // Deleting the workspace sets agent_workspace_environment.workspace_id to NULL.
    const orphanEnvId = uuid()
    dbh.db
      .insert(agentWorkspaceEnvironmentTable)
      .values({
        id: orphanEnvId,
        workspaceId,
        name: 'orphan-wt',
        path: '/tmp/repo-wt-2',
        pluginId: 'builtin.vcs',
        provisionerId: 'worktree',
        releasedAt: null
      })
      .run()
    dbh.db.delete(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, workspaceId)).run()
    expect(
      dbh.db
        .select()
        .from(agentWorkspaceEnvironmentTable)
        .where(eq(agentWorkspaceEnvironmentTable.id, orphanEnvId))
        .get()?.workspaceId
    ).toBeNull()
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
  })
})

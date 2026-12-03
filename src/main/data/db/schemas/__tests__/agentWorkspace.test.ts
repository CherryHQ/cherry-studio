import { replayMigration, setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'

describe('agent workspace directory migration', () => {
  const migration = '0048_agent_workspace_additional_directories'
  const dbh = setupTestDatabase({ beforeMigration: migration })

  it('preserves populated workspaces when adding additional directories', () => {
    dbh.sqlite
      .prepare(
        'INSERT INTO agent_workspace (id, name, path, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)'
      )
      .run('existing', 'Existing', '/existing', 'a0')
    replayMigration(dbh, migration)
    expect(dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, 'existing')).get()).toMatchObject(
      {
        name: 'Existing',
        path: '/existing',
        additionalDirectories: []
      }
    )
  })
})

describe('agentWorkspaceTable', () => {
  const dbh = setupTestDatabase()

  it('rejects workspace type values outside the supported enum', async () => {
    await expect(
      dbh.db.insert(agentWorkspaceTable).values({
        id: 'workspace-invalid-type',
        name: 'Invalid Type',
        path: '/tmp/workspace-invalid-type',
        type: 'remote' as never,
        orderKey: 'a0'
      })
    ).rejects.toThrow()
  })
})

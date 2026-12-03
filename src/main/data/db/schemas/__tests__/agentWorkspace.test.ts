import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'

describe('agentWorkspaceTable', () => {
  const dbh = setupTestDatabase()

  it('accepts worktree as a valid workspace type under the check constraint', () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({
        id: 'workspace-worktree-type',
        name: 'Worktree Type',
        path: '/tmp/workspace-worktree-type',
        type: 'worktree',
        orderKey: 'a0'
      })
      .run()

    const [row] = dbh.db
      .select()
      .from(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.id, 'workspace-worktree-type'))
      .all()

    expect(row?.type).toBe('worktree')
  })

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

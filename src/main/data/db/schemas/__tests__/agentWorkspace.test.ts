import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'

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

  it('persists optional nullable workspace icon values', async () => {
    await dbh.db.insert(agentWorkspaceTable).values({
      id: 'workspace-with-icon',
      name: 'With Icon',
      path: '/tmp/workspace-with-icon',
      icon: 'lucide:rocket',
      type: 'user',
      orderKey: 'a0'
    })

    await dbh.db.insert(agentWorkspaceTable).values({
      id: 'workspace-no-icon',
      name: 'No Icon',
      path: '/tmp/workspace-no-icon',
      type: 'user',
      orderKey: 'a1'
    })

    const rows = await dbh.db.select().from(agentWorkspaceTable)
    expect(rows.find((row) => row.id === 'workspace-with-icon')?.icon).toBe('lucide:rocket')
    expect(rows.find((row) => row.id === 'workspace-no-icon')?.icon).toBeNull()
  })
})

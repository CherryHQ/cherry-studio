import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentMcpServerTable } from '@data/db/schemas/agentRelations'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { mcpToolTable } from '@data/db/schemas/mcpTool'

import { BrowserCapabilityUpgradeSeeder } from '../browserCapabilityUpgradeSeeder'

describe('browser capability upgrade', () => {
  const dbh = setupTestDatabase()
  it('preserves old restrictions and external MCP bindings across repeated upgrades', () => {
    const db = dbh.db
    db.insert(mcpServerTable)
      .values([
        {
          id: 'builtin',
          name: '@cherry/browser',
          type: 'inMemory',
          isActive: true
        },
        { id: 'remote', name: '@cherry/browser', type: 'streamableHttp', isActive: true }
      ])
      .run()
    db.insert(mcpToolTable).values({ serverId: 'builtin', toolName: 'click', autoApprove: false }).run()
    db.insert(agentTable)
      .values({ id: 'agent', type: 'pi', name: 'Agent', instructions: '', orderKey: 'a0', disabledTools: ['Bash'] })
      .run()
    db.insert(agentMcpServerTable)
      .values(['builtin', 'remote'].map((mcpServerId) => ({ agentId: 'agent', mcpServerId })))
      .run()
    const upgrade = new BrowserCapabilityUpgradeSeeder()
    upgrade.run(db)
    expect(db.select().from(agentTable).get()?.disabledTools).toEqual(['Bash', 'mcp__browser'])
    expect(
      db
        .select()
        .from(agentMcpServerTable)
        .all()
        .map((row) => row.mcpServerId)
    ).toEqual(['remote'])
    expect(db.select().from(mcpServerTable).where(eq(mcpServerTable.id, 'remote')).get()?.isActive).toBe(true)
    db.update(agentTable)
      .set({ disabledTools: ['Bash'] })
      .run()
    upgrade.run(db)
    expect(db.select().from(agentTable).get()?.disabledTools).toEqual(['Bash'])
  })
})

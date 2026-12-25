import { randomUUID } from 'node:crypto'

import { insertAgentSessionMessages, seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { LEGACY_DSH_TOOL_PREFIX } from '@shared/ai/retiredAgentRuntime'

import { RetiredAgentRuntimeSeeder } from '../RetiredAgentRuntimeSeeder'

describe('RetiredAgentRuntimeSeeder', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Work', path: '/work', type: 'user', orderKey: 'a0' })
      .run()
  })

  it('normalizes retired DSH and Pi agents to pi-durable and clears legacy migration state', () => {
    const dshAgentId = randomUUID()
    const piAgentId = randomUUID()
    const claudeAgentId = randomUUID()
    dbh.db
      .insert(agentTable)
      .values([
        {
          id: dshAgentId,
          type: 'dsh',
          name: 'Legacy DSH',
          instructions: '',
          configuration: { permission_mode: 'plan' },
          disabledTools: ['READ_IMAGE', 'PWSH', 'mcp__custom__tool'],
          orderKey: 'a0'
        },
        { id: piAgentId, type: 'pi', name: 'Legacy Pi', instructions: '', orderKey: 'a1' },
        { id: claudeAgentId, type: 'claude-code', name: 'Claude', instructions: '', orderKey: 'a2' }
      ])
      .run()

    const sessionId = randomUUID()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId: piAgentId, workspaceId: 'workspace', name: 'History', orderKey: 'a0' })
      .run()
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, sessionId),
      id: randomUUID(),
      sessionId,
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Preserved history' }] }
    })
    dbh.db
      .insert(appStateTable)
      .values({ key: `agent-runtime-migration:${sessionId}`, value: { sessionId, resumeToken: 'legacy-pi-thread' } })
      .run()
    const messagesBefore = dbh.db.select().from(agentSessionMessageTable).all()

    new SeedRunner(dbh.db).runAll([new RetiredAgentRuntimeSeeder()])

    const dshAgent = dbh.db.select().from(agentTable).where(eq(agentTable.id, dshAgentId)).get()
    expect(dshAgent?.type).toBe('pi-durable')
    expect(dshAgent?.configuration).toEqual({ permission_mode: 'default' })
    expect(dshAgent?.disabledTools).toEqual(['read', 'bash', `${LEGACY_DSH_TOOL_PREFIX}mcp__custom__tool`])
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, piAgentId)).get()?.type).toBe('pi-durable')
    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, claudeAgentId)).get()?.type).toBe('claude-code')
    expect(
      dbh.db
        .select()
        .from(appStateTable)
        .where(eq(appStateTable.key, `agent-runtime-migration:${sessionId}`))
        .get()
    ).toBeUndefined()
    expect(dbh.db.select().from(agentSessionMessageTable).all()).toEqual(messagesBefore)
  })

  it('re-runs normalization on upgrade when seed:retiredAgentRuntime journal is at version 1', () => {
    const piAgentId = randomUUID()
    dbh.db
      .insert(appStateTable)
      .values({ key: 'seed:retiredAgentRuntime', value: { version: '1' } })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: piAgentId,
        type: 'pi',
        name: 'Existing Pi',
        instructions: '',
        orderKey: 'a0'
      })
      .run()

    new SeedRunner(dbh.db).runAll([new RetiredAgentRuntimeSeeder()])

    expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, piAgentId)).get()?.type).toBe('pi-durable')
    expect(
      dbh.db.select().from(appStateTable).where(eq(appStateTable.key, 'seed:retiredAgentRuntime')).get()?.value
    ).toEqual({ version: '2' })
  })
})

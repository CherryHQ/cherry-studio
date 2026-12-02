import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentRuntimeBackendTable } from '@data/db/schemas/agentRuntimeBackend'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { appStateTable } from '@data/db/schemas/appState'
import { SeedRunner } from '@data/db/seeding/SeedRunner'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'

import { RetiredAgentRuntimeSeeder } from '../RetiredAgentRuntimeSeeder'

describe('RetiredAgentRuntimeSeeder (v2: dsh/pi -> pi-durable)', () => {
  const dbh = setupTestDatabase()

  function seedWorkspace() {
    const id = randomUUID()
    dbh.db.insert(agentWorkspaceTable).values({ id, name: 'Work', path: '/test', type: 'user', orderKey: 'a0' }).run()
    return id
  }

  function seedSessionWithPiContext(agentId: string, workspaceId: string) {
    const sessionId = randomUUID()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId, name: 'Legacy Pi Session', orderKey: 'a0' })
      .run()
    const rootId = ensureAgentSessionRootTx(dbh.db, sessionId)
    const piBackend = contexts.ensureBackendTx(dbh.db, { version: 1, kind: 'pi' }, 'bound')
    const piContext = contexts.reserveBranchTx(dbh.db, {
      sessionId,
      backendId: piBackend.id,
      anchorMessageId: rootId,
      nativeThreadId: 'legacy-pi-thread',
      bindingState: 'bound'
    })
    const user = messages.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Remember alpha-42' }] } }
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({ inputContextId: piContext.id })
      .where(eq(agentSessionMessageTable.id, user.id))
      .run()
    const assistant = messages.saveMessage({
      sessionId,
      runtimeResumeToken: 'legacy-pi-thread',
      nativeContextId: piContext.id,
      runtimeAnchor: { checkpoint: { runtime: 'pi', runtimeSessionId: 'legacy-pi-thread', leafId: 'leaf-1' } },
      message: {
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Stored alpha-42' }] }
      }
    })
    return { sessionId, piBackend, piContext, user, assistant }
  }

  it('upgrades dsh and pi agents (including soft-deleted), detaches retired pi branches, cleans obsolete app_state, and is idempotent', () => {
    const workspaceId = seedWorkspace()
    const timestamps = { dsh: 1001, pi: 1002, deletedPi: 1003, claude: 1004, local: 1005 }
    dbh.db
      .insert(agentTable)
      .values([
        { id: 'agent-dsh', type: 'dsh', name: 'DSH', instructions: '', orderKey: 'a0', updatedAt: timestamps.dsh },
        { id: 'agent-pi', type: 'pi', name: 'Pi', instructions: '', orderKey: 'a1', updatedAt: timestamps.pi },
        {
          id: 'agent-pi-deleted',
          type: 'pi',
          name: 'Deleted Pi',
          instructions: '',
          orderKey: 'a2',
          updatedAt: timestamps.deletedPi,
          deletedAt: 2000
        },
        {
          id: 'agent-claude',
          type: 'claude-code',
          name: 'Claude',
          instructions: '',
          orderKey: 'a3',
          updatedAt: timestamps.claude
        },
        {
          id: 'agent-local',
          type: 'local',
          name: 'Local',
          instructions: '',
          orderKey: 'a4',
          updatedAt: timestamps.local
        }
      ])
      .run()

    const { sessionId, piBackend, piContext, user } = seedSessionWithPiContext('agent-pi', workspaceId)

    // Seed a live claude-code context to ensure non-retired contexts stay attached.
    const claudeSessionId = randomUUID()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: claudeSessionId, agentId: 'agent-claude', workspaceId, name: 'Claude Session', orderKey: 'a1' })
      .run()
    const claudeRootId = ensureAgentSessionRootTx(dbh.db, claudeSessionId)
    const claudeBackend = contexts.ensureBackendTx(
      dbh.db,
      { version: 1, kind: 'claude-code', configDir: '/claude' },
      'bound'
    )
    const claudeContext = contexts.reserveBranchTx(dbh.db, {
      sessionId: claudeSessionId,
      backendId: claudeBackend.id,
      anchorMessageId: claudeRootId,
      nativeThreadId: 'claude-thread',
      bindingState: 'bound'
    })

    // Seed obsolete app_state keys.
    dbh.db
      .insert(appStateTable)
      .values([
        { key: 'agent-runtime-migration:legacy-session', value: { status: 'pending' } },
        {
          key: `conversation-import:session:${sessionId}`,
          value: {
            source: 'claude-code',
            originalSessionId: 'orig-1',
            initialization: { status: 'ready', nativeSessionId: 'legacy-pi-thread' }
          }
        }
      ])
      .run()

    const seeder = new RetiredAgentRuntimeSeeder()
    new SeedRunner(dbh.db).runAll([seeder])

    // Agent types upgraded without touching updatedAt or non-retired agents.
    const byId = new Map(
      dbh.db
        .select()
        .from(agentTable)
        .all()
        .map((row) => [row.id, row])
    )
    expect(byId.get('agent-dsh')).toMatchObject({ type: 'pi-durable', updatedAt: timestamps.dsh })
    expect(byId.get('agent-pi')).toMatchObject({ type: 'pi-durable', updatedAt: timestamps.pi })
    expect(byId.get('agent-pi-deleted')).toMatchObject({
      type: 'pi-durable',
      updatedAt: timestamps.deletedPi,
      deletedAt: 2000
    })
    expect(byId.get('agent-claude')).toMatchObject({ type: 'claude-code', updatedAt: timestamps.claude })
    expect(byId.get('agent-local')).toMatchObject({ type: 'local', updatedAt: timestamps.local })

    // Retired Pi context is detached (anchorMessageId = null) without deleting rows or mutating locator.kind.
    const detached = dbh.db
      .select()
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.id, piContext.id))
      .get()!
    expect(detached).toMatchObject({
      id: piContext.id,
      anchorMessageId: null,
      nativeThreadId: 'legacy-pi-thread',
      bindingState: 'bound'
    })
    expect(
      dbh.db.select().from(agentRuntimeBackendTable).where(eq(agentRuntimeBackendTable.id, piBackend.id)).get()!.locator
    ).toEqual({ version: 1, kind: 'pi' })
    // Foreign key on historical user message inputContextId remains valid.
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, user.id)).get()!
        .inputContextId
    ).toBe(piContext.id)
    // Live Claude context stays attached.
    expect(
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.id, claudeContext.id)).get()!
        .anchorMessageId
    ).toBe(claudeRootId)

    // Obsolete app_state markers cleaned while preserving conversation-import metadata.
    expect(
      dbh.db.select().from(appStateTable).where(eq(appStateTable.key, 'agent-runtime-migration:legacy-session')).get()
    ).toBeUndefined()
    const importState = dbh.db
      .select()
      .from(appStateTable)
      .where(eq(appStateTable.key, `conversation-import:session:${sessionId}`))
      .get()!.value
    expect(importState).toEqual({ source: 'claude-code', originalSessionId: 'orig-1' })

    // Migrated session resolves to pi-durable and prepares a fresh Durable branch with referenceHistory.
    expect(contexts.resolveRuntimeType(sessionId, 'pi-durable')).toBe('pi-durable')
    const durableBranch = prepareDurableBranch(sessionId)
    expect(contexts.backend(durableBranch.backendId).locator.kind).toBe('pi-durable')
    expect(durableBranch.checkpointMapping).toEqual({ referenceHistory: true })

    // Re-running seeder directly is idempotent.
    seeder.run(dbh.db)
    expect(contexts.context(durableBranch.id).anchorMessageId).not.toBeNull()
  })

  it('defensively detaches an attached retired pi context in prepareDurableBranch and injects product history once', async () => {
    const workspaceId = seedWorkspace()
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-restored', type: 'pi-durable', name: 'Restored', instructions: '', orderKey: 'a0' })
      .run()
    const { sessionId, piContext } = seedSessionWithPiContext('agent-restored', workspaceId)

    // Even if a backup restored an attached retired Pi context, resolveRuntimeType ignores retired 'pi' and falls back to agent.type.
    expect(contexts.resolveRuntimeType(sessionId, 'pi-durable')).toBe('pi-durable')

    // prepareDurableBranch detaches the retired Pi context and allocates a fresh pi-durable context with referenceHistory.
    const durableBranch = prepareDurableBranch(sessionId)
    expect(contexts.context(piContext.id).anchorMessageId).toBeNull()
    expect(contexts.backend(durableBranch.backendId).locator.kind).toBe('pi-durable')
    expect(durableBranch.checkpointMapping).toEqual({ referenceHistory: true })

    // First user turn on the fresh Durable context gets prior product history once.
    const nextUser = messages.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'What was the code?' }] } }
    })
    const firstContext = await readSessionHistory(sessionId, nextUser.id, durableBranch.id)
    expect(JSON.stringify(firstContext)).toContain('Remember alpha-42')
    expect(JSON.stringify(firstContext)).toContain('Stored alpha-42')

    // Once this Durable context submits input, readSessionHistory stops re-injecting product history.
    application.get('DbService').withWriteTx((tx) => {
      messages.bindInputContextTx(tx, sessionId, nextUser.id, durableBranch.id)
    })
    const secondUser = messages.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Follow up' }] } }
    })
    expect(await readSessionHistory(sessionId, secondUser.id, durableBranch.id)).toBeUndefined()
  })
})

import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as messages } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionForkService as forks } from '@data/services/AgentSessionForkService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { ClaudeForkCheckpointSchema } from '@main/ai/runtime/claudeCode'
import { allocateDurableBackendTx } from '@main/ai/runtime/piDurable/durableContext'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentSessionRuntimeDriver } from '@main/ai/runtime/types'

import { getForkAvailability } from '../availability'

describe('fork availability', () => {
  const dbh = setupTestDatabase()
  let sessionId: string
  beforeEach(() => {
    const agentId = randomUUID(),
      workspaceId = randomUUID()
    sessionId = randomUUID()
    runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'pi-durable', name: 'Agent', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Workspace', path: '/workspace', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, agentId, workspaceId, name: 'Source', orderKey: 'a0' })
      .run()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    runtimeDriverRegistry.clearForTest()
  })
  it('reports legacy, non-boundary and missing messages independently and deduplicates', async () => {
    const assistant = randomUUID(),
      user = randomUUID(),
      missing = randomUUID()
    for (const [id, role] of [
      [assistant, 'assistant'],
      [user, 'user']
    ] as const) {
      agentSessionMessageService.saveMessage({
        sessionId,
        message: { id, role, status: 'success', data: { parts: [] } }
      })
    }
    expect(await getForkAvailability(sessionId, [assistant, user, missing, assistant])).toEqual({
      items: [
        { messageId: assistant, availability: { enabled: false, reason: 'legacy_history' } },
        { messageId: user, availability: { enabled: false, reason: 'not_turn_boundary' } },
        { messageId: missing, availability: { enabled: false, reason: 'source_missing' } }
      ]
    })
  })
  function savePrefix() {
    const backendId = allocateDurableBackendTx(dbh.db).id
    const context = contexts.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'pi-durable',
      nativeThreadId: '1',
      durableStoreId: backendId,
      status: 'active'
    })
    return ['2', '3'].map(
      (entryId) =>
        agentSessionMessageService.saveMessage({
          sessionId,
          contextId: context.id,
          runtimeAnchor: { checkpoint: { runtime: 'pi-durable', backendId, conversationId: '1', entryId } },
          message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: entryId }] } }
        }).id
    )
  }

  it('yields between candidates without hydrating any fork prefixes', async () => {
    const ids = Array.from({ length: 13 }, () => savePrefix()).flat()
    const root = dbh.db.select({ id: messages.parentId }).from(messages).where(eq(messages.id, ids[0])).get()!.id!
    const prefix = Array.from({ length: 1000 - ids.length }, () => randomUUID())
    dbh.db
      .insert(messages)
      .values(
        prefix.map((id, i) => ({
          id,
          sessionId,
          parentId: prefix[i - 1] ?? root,
          role: 'user',
          status: 'success',
          data: {}
        }))
      )
      .run()
    dbh.db
      .update(messages)
      .set({ parentId: prefix.at(-1) })
      .where(eq(messages.id, ids[0]))
      .run()
    const checkpoints = vi.spyOn(contexts, 'listCheckpointsBySessionTx')
    const fullRead = vi.spyOn(agentSessionMessageService, 'readForkPrefixTx')
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    let yielded = false
    let yieldedBeforeProbe = false
    setImmediate(() => {
      yielded = true
    })
    driver.probeFork = async (candidates) => {
      yieldedBeforeProbe = yielded
      return new Map(candidates.map(({ messageId }) => [messageId, { enabled: true as const }]))
    }
    const { items } = await getForkAvailability(sessionId, ids)
    expect(items).toEqual(ids.map((messageId) => ({ messageId, availability: { enabled: true } })))
    expect.soft(yieldedBeforeProbe).toBe(true)
    expect(fullRead.mock.calls.length).toBe(0)
    expect(checkpoints).toHaveBeenCalledTimes(2)
  })

  function contextOf(id: string) {
    return dbh.db.select({ id: messages.contextId }).from(messages).where(eq(messages.id, id)).get()!.id!
  }

  it('matches fork bindings across a clear, a handoff and an inactive branch', () => {
    const [first, offBranch] = savePrefix()
    const original = contextOf(first)
    const clear = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
    }).id
    dbh.db.update(messages).set({ parentId: first, contextId: null }).where(eq(messages.id, clear)).run()
    const afterClear = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'assistant', status: 'success', data: { parts: [] } }
    }).id
    const fallback = contexts.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: allocateDurableBackendTx(dbh.db).id,
      nativeThreadId: '2',
      status: 'active'
    })
    const handoff = contexts.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: allocateDurableBackendTx(dbh.db).id,
      nativeThreadId: '3',
      status: 'active',
      handoffCutoffMessageId: offBranch,
      handoffStatus: 'delivered'
    })
    const snapshot = forks.readAvailabilitySnapshot(sessionId, [offBranch, afterClear])
    for (const id of [afterClear, offBranch]) {
      const full = forks.read(sessionId, id)
      expect(snapshot(id).contexts).toEqual(full.contexts)
      expect(snapshot(id).messages.map((row) => row.id)).toEqual(full.messages.map((row) => row.id))
    }
    expect(snapshot(afterClear).contexts.map((c) => c.id)).toEqual([original, fallback.id].sort())
    expect(snapshot(offBranch).contexts.map((c) => c.id)).toEqual([original, handoff.id].sort())
    dbh.db
      .update(agentSessionContextTable)
      .set({ status: 'reclaimable' })
      .where(eq(agentSessionContextTable.id, original))
      .run()
    const refreshed = forks.readAvailabilitySnapshot(sessionId, [offBranch])(offBranch)
    expect(refreshed.contexts.map((c) => c.id)).toEqual([handoff.id])
    expect(refreshed.messages.at(-1)?.forkAnchor).toBeUndefined()
  })

  it('probes imported checkpoints on the branch conversation and excludes rows across groups', async () => {
    const [first, excluded] = savePrefix()
    const [pending, last] = savePrefix()
    const contextId = contextOf(last)
    const anchor = contexts.readCheckpointTx(dbh.db, contextId, last) as { checkpoint: unknown }
    contexts.saveCheckpointTx(dbh.db, contextId, last, { ...anchor, excludedMessageIds: [excluded] })
    dbh.db.update(messages).set({ status: 'pending' }).where(eq(messages.id, pending)).run()
    dbh.db
      .update(messages)
      .set({ data: { importedHistory: { source: 'deepseek', messageId: last, status: 'success' } } })
      .where(eq(messages.id, last))
      .run()
    dbh.db
      .update(agentSessionContextTable)
      .set({ nativeThreadId: '99' })
      .where(eq(agentSessionContextTable.id, contextId))
      .run()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    const observed: unknown[] = []
    driver.probeFork = async (candidates) => {
      observed.push(...candidates.map((c) => [c.messageId, c.checkpoints.map((cp) => cp.conversationId)]))
      return new Map(candidates.map((c) => [c.messageId, { enabled: true as const }]))
    }
    expect((await getForkAvailability(sessionId, [last])).items[0].availability).toEqual({ enabled: true })
    expect(observed).toEqual([
      [first, ['1']],
      [last, ['99']]
    ])
    expect(forks.readAvailabilitySnapshot(sessionId, [last])(last).messages.at(-1)?.checkpointContextId).toBe(contextId)
  })

  it.each(['binding', 'prefix'])('rejects a changed %s during native validation', async (change) => {
    const [first, last] = savePrefix()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    driver.probeFork = async () => {
      if (change === 'binding')
        dbh.db
          .update(agentSessionContextTable)
          .set({ nativeThreadId: '9' })
          .where(eq(agentSessionContextTable.id, contextOf(first)))
          .run()
      else
        dbh.db
          .update(messages)
          .set({ updatedAt: sql`${messages.updatedAt}+1` })
          .where(eq(messages.id, first))
          .run()
      return new Map([[last, { enabled: true }]])
    }
    expect((await getForkAvailability(sessionId, [last])).items[0].availability).toEqual({
      enabled: false,
      reason: 'source_changed'
    })
  })

  it('keeps unresolved probes clickable alongside confirmed results', async () => {
    const [first, second] = savePrefix()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    driver.probeFork = async () => new Map([[first, { enabled: true }]])
    expect((await getForkAvailability(sessionId, [first, second])).items).toEqual([
      { messageId: first, availability: { enabled: true } },
      { messageId: second, availability: { enabled: null, reason: 'operation_failed' } }
    ])
    delete driver.probeFork
    expect((await getForkAvailability(sessionId, [first])).items[0].availability).toEqual({
      enabled: null,
      reason: 'operation_failed'
    })
  })

  it('disables a reply when an earlier native group is missing even if the last is unknown', async () => {
    const [, earlier] = savePrefix()
    const [, last] = savePrefix()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    driver.probeFork = async (candidates) =>
      new Map(
        candidates
          .filter((c) => c.messageId === earlier)
          .map((c) => [c.messageId, { enabled: false as const, reason: 'history_missing' as const }])
      )
    expect((await getForkAvailability(sessionId, [last])).items).toEqual([
      { messageId: last, availability: { enabled: false, reason: 'history_missing' } }
    ])
  })

  it('uses the complete product prefix and detects workspace changes during probing', async () => {
    const [, second] = savePrefix()
    const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
    let entries: unknown[] = []
    driver.probeFork = async (candidates) => {
      entries = candidates[0].checkpoints.map((checkpoint) => checkpoint.entryId)
      const session = dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).get()!
      dbh.db
        .update(agentWorkspaceTable)
        .set({ path: '/changed' })
        .where(eq(agentWorkspaceTable.id, session.workspaceId))
        .run()
      return new Map([[second, { enabled: true }]])
    }
    expect(await getForkAvailability(sessionId, [second])).toEqual({
      items: [{ messageId: second, availability: { enabled: false, reason: 'source_changed' } }]
    })
    expect(entries).toEqual(['2', '3'])
  })

  it('normalizes legacy cherry-claw agents to claude-code for fork availability', async () => {
    const legacyAgentId = randomUUID()
    const workspaceId = randomUUID()
    const legacySessionId = randomUUID()
    const claudeSessionId = randomUUID()
    let onProbe: (() => void) | undefined
    const claudeDriver: AgentSessionRuntimeDriver = {
      type: 'claude-code',
      fork: async () => {
        throw new Error('unused')
      },
      isForkCheckpoint: (value) => ClaudeForkCheckpointSchema.safeParse(value).success,
      probeFork: async (candidates) => {
        onProbe?.()
        return new Map(candidates.map(({ messageId }) => [messageId, { enabled: true as const }]))
      },
      validateSession: () => {},
      connect: async () => {
        throw new Error('unused')
      }
    }
    runtimeDriverRegistry.register(claudeDriver)
    dbh.db
      .insert(agentTable)
      .values({ id: legacyAgentId, type: 'cherry-claw', name: 'Legacy', instructions: '', orderKey: 'a1' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'LegacyWorkspace', path: '/legacy', type: 'user', orderKey: 'a1' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: legacySessionId, agentId: legacyAgentId, workspaceId, name: 'LegacySource', orderKey: 'a1' })
      .run()
    const context = contexts.reserveBranchTx(dbh.db, {
      sessionId: legacySessionId,
      runtimeKind: 'claude-code',
      nativeThreadId: claudeSessionId,
      status: 'active'
    })
    const replyId = agentSessionMessageService.saveMessage({
      sessionId: legacySessionId,
      contextId: context.id,
      runtimeAnchor: {
        checkpoint: {
          runtime: 'claude-code',
          runtimeSessionId: claudeSessionId,
          messageUuid: randomUUID(),
          configDir: '/claude-config'
        }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'reply' }] } }
    }).id

    expect(await getForkAvailability(legacySessionId, [replyId])).toEqual({
      items: [{ messageId: replyId, availability: { enabled: true } }]
    })

    onProbe = () => {
      dbh.db.update(agentTable).set({ type: 'claude-code' }).where(eq(agentTable.id, legacyAgentId)).run()
    }
    expect(await getForkAvailability(legacySessionId, [replyId])).toEqual({
      items: [{ messageId: replyId, availability: { enabled: true } }]
    })

    dbh.db.update(agentTable).set({ type: 'cherry-claw' }).where(eq(agentTable.id, legacyAgentId)).run()
    onProbe = () => {
      dbh.db.update(agentTable).set({ type: 'pi-durable' }).where(eq(agentTable.id, legacyAgentId)).run()
    }
    expect(await getForkAvailability(legacySessionId, [replyId])).toEqual({
      items: [{ messageId: replyId, availability: { enabled: false, reason: 'source_changed' } }]
    })
  })
})

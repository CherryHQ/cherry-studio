import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'

import { ensureAgentSessionRootTx } from '../agentSessionMessageTree'

describe('native association transactions', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Work', path: '/test', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session', workspaceId: 'workspace', name: 'Session', orderKey: 'a0' })
      .run()
  })

  it.each(['pi-durable', 'claude-code', 'local'] as const)(
    'does not reuse a same-runtime active context across a data-clear boundary (%s)',
    (runtimeKind) => {
      const store = runtimeKind === 'pi-durable' ? contexts.createDurableStoreTx(dbh.db, 'prior.sqlite') : undefined
      if (runtimeKind === 'local') dbh.db.insert(agentProviderTable).values({ id: 'provider', presetId: 'codex' }).run()
      const context = contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind,
        localProviderId: runtimeKind === 'local' ? 'provider' : undefined,
        nativeThreadId: 'prior',
        durableStoreId: store?.id
      })
      contexts.activateContext(context.id, 'prior', { supersedeSession: false })
      const answer = messages.saveMessage({
        sessionId: 'session',
        contextId: context.id,
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Prior answer' }] } }
      })
      const { anchor } = messages.persistContextBoundary('session', answer.id, () => undefined)
      expect(contexts.resolveBranchContextTx(dbh.db, 'session', anchor, runtimeKind)).toEqual({
        branchContext: undefined,
        hasVisibleHistory: false
      })
    }
  )

  it("resolves a session's bound root context when queried at root without a data-clear boundary", () => {
    const store = contexts.createDurableStoreTx(dbh.db, 'prior.sqlite')
    const context = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      nativeThreadId: 'prior',
      durableStoreId: store.id
    })
    contexts.activateContext(context.id, 'prior', { supersedeSession: false })
    messages.saveMessage({
      sessionId: 'session',
      contextId: context.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Prior answer' }] } }
    })

    const root = ensureAgentSessionRootTx(dbh.db, 'session')
    expect(contexts.resolveBranchContextTx(dbh.db, 'session', root, 'pi-durable')).toMatchObject({
      branchContext: { row: { id: context.id, status: 'active' } },
      hasVisibleHistory: false
    })
  })

  it('does not leak a prior context that only bound input_context_id before data-clear', () => {
    const context = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'claude-code',
      nativeThreadId: 'failed-turn'
    })
    contexts.activateContext(context.id, 'failed-turn', { supersedeSession: false })
    const input = messages.saveMessage({
      sessionId: 'session',
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Input with no reply' }] } }
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({ inputContextId: context.id })
      .where(eq(agentSessionMessageTable.id, input.id))
      .run()
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, input.id)).get()
    ).toMatchObject({ contextId: null, inputContextId: context.id })
    const { anchor } = messages.persistContextBoundary('session', input.id, () => undefined)
    expect(contexts.resolveBranchContextTx(dbh.db, 'session', anchor, 'claude-code')).toEqual({
      branchContext: undefined,
      hasVisibleHistory: false
    })
  })

  it('excludes multiple prior contexts (context_id and input_context_id) with constant query count after data-clear while resolving a fresh unattached context', () => {
    const reserveActiveContext = () =>
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'claude-code',
        nativeThreadId: randomUUID(),
        status: 'active'
      })
    const savePriorAnswer = () =>
      messages.saveMessage({
        sessionId: 'session',
        contextId: reserveActiveContext().id,
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Prior answer' }] } }
      })

    const { anchor: anchor1 } = messages.persistContextBoundary('session', savePriorAnswer().id, () => undefined)
    const prepare = vi.spyOn(dbh.sqlite, 'prepare')
    try {
      expect(contexts.resolveBranchContextTx(dbh.db, 'session', anchor1, 'claude-code')).toEqual({
        branchContext: undefined,
        hasVisibleHistory: false
      })
      const baselineQueries = prepare.mock.calls.length

      for (let index = 0; index < 5; index++) {
        savePriorAnswer()
      }
      for (let index = 0; index < 4; index++) {
        const context = reserveActiveContext()
        const input = messages.saveMessage({
          sessionId: 'session',
          message: { role: 'user', data: { parts: [{ type: 'text', text: 'Input with no reply' }] } }
        })
        dbh.db
          .update(agentSessionMessageTable)
          .set({ inputContextId: context.id })
          .where(eq(agentSessionMessageTable.id, input.id))
          .run()
      }
      const { anchor: anchor2 } = messages.persistContextBoundary(
        'session',
        messages.captureHead('session'),
        () => undefined
      )
      prepare.mockClear()
      expect(contexts.resolveBranchContextTx(dbh.db, 'session', anchor2, 'claude-code')).toEqual({
        branchContext: undefined,
        hasVisibleHistory: false
      })
      expect(prepare.mock.calls.length).toBe(baselineQueries)

      const fresh = contexts.reserveBranchTx(dbh.db, { sessionId: 'session', runtimeKind: 'claude-code' })
      expect(contexts.resolveBranchContextTx(dbh.db, 'session', anchor2, 'claude-code')).toMatchObject({
        branchContext: { row: { id: fresh.id } },
        hasVisibleHistory: false
      })
    } finally {
      prepare.mockRestore()
    }
  })

  it('still resolves a truly unattached context (empty prewarm and post-persistContextBoundary)', () => {
    const prewarm = contexts.reserveBranchTx(dbh.db, { sessionId: 'session', runtimeKind: 'claude-code' })
    const head = messages.captureHead('session')
    expect(contexts.resolveBranchContextTx(dbh.db, 'session', head, 'claude-code')).toMatchObject({
      branchContext: { row: { id: prewarm.id } },
      hasVisibleHistory: false
    })
    const { anchor } = messages.persistContextBoundary('session', head, () => undefined)
    const next = messages.persistContextBoundary('session', anchor, (tx) =>
      contexts.reserveBranchTx(tx, { sessionId: 'session', runtimeKind: 'claude-code' })
    )
    expect(contexts.resolveBranchContextTx(dbh.db, 'session', next.anchor, 'claude-code')).toMatchObject({
      branchContext: { row: { id: next.context.id } },
      hasVisibleHistory: false
    })
  })

  it('does not infer a native context from an archived checkpoint', () => {
    const saved = messages.saveMessage({
      sessionId: 'session',
      nativeThreadId: 'native',
      runtimeAnchor: { checkpoint: { runtime: 'pi', runtimeSessionId: 'native', leafId: 'leaf' } },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Retained answer' }] } }
    })
    expect(messages.getSessionMessage('session', saved.id).data.parts).toEqual([
      { type: 'text', text: 'Retained answer' }
    ])
    expect(dbh.db.select().from(agentDurableStoreTable).all()).toEqual([])
    expect(dbh.db.select().from(agentSessionContextTable).all()).toEqual([])
  })

  it('creates a durable store in creating state and binds it once', () => {
    const store = application.get('DbService').withWriteTx((tx) => contexts.createDurableStoreTx(tx, 'original.sqlite'))
    expect(store.state).toBe('creating')
    contexts.bindDurableStore(store.id)
    expect(contexts.durableStore(store.id).state).toBe('bound')
    expect(dbh.db.select().from(agentDurableStoreTable).all()).toHaveLength(1)
  })

  it('keeps a reserved identity pending, confirms it once, and rejects identity changes', () => {
    const reserved = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'claude-code',
      nativeThreadId: 'native'
    })
    expect(reserved).toMatchObject({ nativeThreadId: 'native', status: 'pending' })
    expect(messages.hasRuntimeResumeToken('session', 'native')).toBe(false)
    expect(() => contexts.bindContext(reserved.id, 'different')).toThrow('identity cannot change')
    expect(contexts.context(reserved.id).status).toBe('pending')
    contexts.bindContext(reserved.id, 'native')
    expect(contexts.context(reserved.id)).toMatchObject({
      id: reserved.id,
      nativeThreadId: 'native',
      status: 'pending'
    })
    expect(messages.hasRuntimeResumeToken('session', 'native')).toBe(false)
    contexts.confirmNativeAdmission(reserved.id)
    expect(messages.hasRuntimeResumeToken('session', 'native')).toBe(true)
    expect(contexts.context(reserved.id)).toMatchObject({
      id: reserved.id,
      nativeThreadId: 'native',
      status: 'active'
    })
    expect(() => contexts.bindContext(reserved.id, 'different')).toThrow('identity cannot change')
    expect(dbh.db.select().from(agentSessionContextTable).all()).toHaveLength(1)
    expect(() =>
      dbh.db
        .insert(agentSessionContextTable)
        .values({ sessionId: 'session', runtimeKind: 'pi-durable', status: 'active' })
        .run()
    ).toThrow()
  })

  // Native numeric IDs are local to each store; publishing one edit cannot rebind an older context.
  it('publishes only the selected context when another store has the same native ID', () => {
    const oldStore = contexts.createDurableStoreTx(dbh.db, 'old.sqlite', 'bound')
    const newStore = contexts.createDurableStoreTx(dbh.db, 'new.sqlite', 'bound')
    const first = messages.saveMessage({ sessionId: 'session', message: { role: 'user', data: { parts: [] } } })
    const original = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: oldStore.id,
      nativeThreadId: '2'
    })
    contexts.activateContext(original.id, '2', { supersedeSession: false })
    const oldCheckpoint = { runtime: 'pi-durable', backendId: oldStore.id, conversationId: '2', entryId: 'retained' }
    contexts.saveCheckpointTx(dbh.db, original.id, first.id, { checkpoint: oldCheckpoint })

    const edited = messages.saveMessage({
      sessionId: 'session',
      parentId: first.id,
      message: { role: 'user', data: { parts: [] } }
    })
    const target = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: newStore.id,
      nativeThreadId: '2'
    })
    application
      .get('DbService')
      .withWriteTx((tx) => messages.stampMessageContextTx(tx, 'session', [edited.id], target.id))
    expect(messages.hasRuntimeResumeToken('session', '2', target.id)).toBe(false)
    expect(messages.hasRuntimeResumeToken('session', '2', randomUUID())).toBe(false)
    const editedCheckpoint = {
      runtime: 'pi-durable',
      backendId: newStore.id,
      conversationId: '2',
      entryId: 'new-checkpoint'
    }
    contexts.publishBranchTx(dbh.db, 'session', '2', { [edited.id]: editedCheckpoint })
    expect(contexts.readCheckpointTx(dbh.db, original.id, first.id)).toEqual({ checkpoint: oldCheckpoint })
    expect(contexts.context(target.id)).toMatchObject({ status: 'active' })
    expect(contexts.readCheckpointTx(dbh.db, target.id, edited.id)).toEqual({ checkpoint: editedCheckpoint })
    expect(messages.hasRuntimeResumeToken('session', '2', target.id)).toBe(true)
  })
})

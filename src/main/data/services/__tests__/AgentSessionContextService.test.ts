import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'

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

  it('confirms recovered placement only for the original input binding, thread and store', () => {
    const store = contexts.createDurableStoreTx(dbh.db, 'pending.sqlite', 'bound')
    const root = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: store.id,
      nativeThreadId: '4'
    })
    const user = messages.saveMessage({ sessionId: 'session', message: { role: 'user', data: { parts: [] } } })
    const placement = { inputId: user.id, threadId: '4', storeId: store.id }
    expect(contexts.confirmNativeAdmission(root.id, placement)).toBeUndefined()
    messages.bindInputContextTx(dbh.db, 'session', user.id, root.id)
    for (const mismatch of [{ inputId: 'unknown' }, { threadId: '6' }, { storeId: 'other-store' }]) {
      expect(contexts.confirmNativeAdmission(root.id, { ...placement, ...mismatch })).toBeUndefined()
    }
    expect(contexts.context(root.id).status).toBe('pending')
    expect(contexts.confirmNativeAdmission(root.id, placement)?.activated.status).toBe('active')
    expect(contexts.confirmNativeAdmission(root.id, placement)).toBeUndefined()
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

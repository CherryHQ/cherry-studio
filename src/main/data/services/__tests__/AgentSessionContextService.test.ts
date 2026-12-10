import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import {
  agentSessionClaudeCodeReplayTable,
  type ClaudeCodeReplayState
} from '@data/db/schemas/agentSessionClaudeCodeReplay'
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

describe('Claude Code replay state', () => {
  const dbh = setupTestDatabase()
  const routed = (routeId: string): ClaudeCodeReplayState => ({
    modelAddress: 'wire:model',
    metadata: { cherry: { replayRouteId: routeId } }
  })

  beforeEach(() => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Work', path: '/test', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values([
        { id: 'session', workspaceId: 'workspace', name: 'Session', orderKey: 'a0' },
        { id: 'other-session', workspaceId: 'workspace', name: 'Other', orderKey: 'a1' }
      ])
      .run()
  })

  it('returns the saved state of each requested key within its own Session', () => {
    contexts.saveClaudeCodeReplay('session', [
      ['bound', routed('route-a')],
      ['unbound', null],
      ['unrequested', routed('route-b')]
    ])
    contexts.saveClaudeCodeReplay('other-session', [
      ['bound', routed('route-other')],
      ['foreign', routed('route-other')]
    ])

    expect(contexts.readClaudeCodeReplay('session', ['bound', 'unbound', 'foreign', 'never-saved'])).toEqual(
      new Map<string, ClaudeCodeReplayState | null>([
        ['bound', routed('route-a')],
        ['unbound', null]
      ])
    )
  })

  it('keeps a state saved twice and marks a key ambiguous once responses disagree', () => {
    contexts.saveClaudeCodeReplay('session', [
      ['repeated', routed('route-a')],
      ['rerouted', routed('route-a')],
      ['bound-later', null]
    ])
    contexts.saveClaudeCodeReplay('session', [
      ['repeated', routed('route-a')],
      ['rerouted', routed('route-b')],
      ['bound-later', routed('route-a')],
      ['same-response', null],
      ['same-response', routed('route-a')]
    ])
    contexts.saveClaudeCodeReplay('session', [['rerouted', routed('route-b')]])

    expect(contexts.readClaudeCodeReplay('session', ['repeated', 'rerouted', 'bound-later', 'same-response'])).toEqual(
      new Map<string, ClaudeCodeReplayState | 'ambiguous'>([
        ['repeated', routed('route-a')],
        ['rerouted', 'ambiguous'],
        ['bound-later', 'ambiguous'],
        ['same-response', 'ambiguous']
      ])
    )
  })

  it('writes only the keys of the saved response and leaves the context projection alone', () => {
    const context = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'claude-code',
      projectionState: { referenceHistory: true }
    })
    contexts.saveClaudeCodeReplay('session', [['earlier', routed('route-a')]])
    dbh.sqlite.exec(`
      UPDATE agent_session_claude_code_replay SET updated_at = 1;
      UPDATE agent_session_context SET updated_at = 1;
    `)

    contexts.saveClaudeCodeReplay('session', [['later', routed('route-b')]])

    const updatedAt = new Map(
      dbh.db
        .select()
        .from(agentSessionClaudeCodeReplayTable)
        .all()
        .map((row) => [row.key, row.updatedAt])
    )
    expect(updatedAt.get('earlier')).toBe(1)
    expect(updatedAt.get('later')).toBeGreaterThan(1)
    expect(contexts.context(context.id)).toMatchObject({ projectionState: { referenceHistory: true }, updatedAt: 1 })
  })

  it('reads every requested key when a transcript carries more keys than SQLite binds in one statement', () => {
    const keys = Array.from({ length: 40_000 }, (_, index) => `block-${index}`)
    contexts.saveClaudeCodeReplay(
      'session',
      keys.map((key) => [key, null])
    )

    expect([...contexts.readClaudeCodeReplay('session', keys).keys()].sort()).toEqual([...keys].sort())
  })

  it('drops replay rows with their Session and ignores a save for a Session that no longer exists', () => {
    contexts.saveClaudeCodeReplay('session', [['bound', routed('route-a')]])
    contexts.saveClaudeCodeReplay('other-session', [['bound', routed('route-b')]])

    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, 'session')).run()
    contexts.saveClaudeCodeReplay('session', [['late', routed('route-a')]])

    expect(
      dbh.db
        .select({ sessionId: agentSessionClaudeCodeReplayTable.sessionId, key: agentSessionClaudeCodeReplayTable.key })
        .from(agentSessionClaudeCodeReplayTable)
        .all()
    ).toEqual([{ sessionId: 'other-session', key: 'bound' }])
  })
})

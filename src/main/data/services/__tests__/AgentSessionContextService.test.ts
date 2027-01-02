import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import type { MessageSnapshot } from '@shared/data/types/message'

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

  it('retains active root contexts across distinct backends and supersedes only matching backend tuples', () => {
    dbh.db
      .insert(agentProviderTable)
      .values([
        { id: 'prov-codex', presetId: 'codex', createdAt: 100, updatedAt: 100 },
        { id: 'prov-cursor', presetId: 'cursor', createdAt: 100, updatedAt: 100 }
      ])
      .run()
    const store1 = contexts.createDurableStoreTx(dbh.db, 'dur-1.sqlite', 'bound')
    const store2 = contexts.createDurableStoreTx(dbh.db, 'dur-2.sqlite', 'bound')

    const dur1 = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: store1.id
    })
    const ccDirA1 = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'claude-code',
      runtimeMeta: { configDir: '/tmp/claude-a' }
    })
    const ccDirB = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'claude-code',
      runtimeMeta: { configDir: '/tmp/claude-b' }
    })
    const codex1 = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'local',
      localProviderId: 'prov-codex'
    })
    const cursor1 = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'local',
      localProviderId: 'prov-cursor'
    })

    expect(contexts.activateContext(dur1.id, 'dur-thread-1').superseded).toEqual([])
    expect(contexts.activateContext(ccDirA1.id, 'cc-a-1').superseded).toEqual([])
    expect(contexts.activateContext(ccDirB.id, 'cc-b-1').superseded).toEqual([])
    expect(contexts.activateContext(codex1.id, 'codex-1').superseded).toEqual([])
    expect(contexts.activateContext(cursor1.id, 'cursor-1').superseded).toEqual([])

    for (const id of [dur1.id, ccDirA1.id, ccDirB.id, codex1.id, cursor1.id]) {
      expect(contexts.context(id).status).toBe('active')
    }

    // Same backend tuple supersedes ONLY its matching prior root, leaving all other backends active.
    const dur2 = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: store2.id
    })
    expect(contexts.activateContext(dur2.id, 'dur-thread-2').superseded.map((c) => c.id)).toEqual([dur1.id])
    expect(contexts.context(dur1.id).status).toBe('reclaimable')
    expect(contexts.context(ccDirA1.id).status).toBe('active')
    expect(contexts.context(ccDirB.id).status).toBe('active')
    expect(contexts.context(codex1.id).status).toBe('active')
    expect(contexts.context(cursor1.id).status).toBe('active')

    const ccDirA2 = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'claude-code',
      runtimeMeta: { configDir: '/tmp/claude-a' }
    })
    expect(contexts.activateContext(ccDirA2.id, 'cc-a-2').superseded.map((c) => c.id)).toEqual([ccDirA1.id])
    expect(contexts.context(ccDirA1.id).status).toBe('reclaimable')
    expect(contexts.context(ccDirB.id).status).toBe('active')

    const codex2 = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'local',
      localProviderId: 'prov-codex'
    })
    expect(contexts.activateContext(codex2.id, 'codex-2').superseded.map((c) => c.id)).toEqual([codex1.id])
    expect(contexts.context(codex1.id).status).toBe('reclaimable')
    expect(contexts.context(cursor1.id).status).toBe('active')

    // A same-backend active root with retained messages stays active (sibling branch / tail edit / fork history).
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
    messages.saveMessage({
      sessionId: 'session',
      parentId: rootId,
      contextId: dur2.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'retained durable branch' }] } }
    })
    const store3 = contexts.createDurableStoreTx(dbh.db, 'dur-3.sqlite', 'bound')
    const dur3 = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: store3.id
    })
    expect(contexts.activateContext(dur3.id, 'dur-thread-3').superseded).toEqual([])
    expect(contexts.context(dur2.id).status).toBe('active')

    // Peer roots sharing the same durable store (e.g. edit/secondary roots) stay intact until referenced or closed.
    const sharedPeer = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: store3.id
    })
    const siblingOnSameStore = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: store3.id
    })
    expect(contexts.activateContext(siblingOnSameStore.id, 'dur-thread-3-sibling').superseded).toEqual([])
    expect(contexts.context(sharedPeer.id).status).toBe('pending')

    // Peer roots anchored to a distinct sibling branch cutoff also stay intact across independent store activation.
    const siblingMsg = messages.saveMessage({
      sessionId: 'session',
      parentId: rootId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'sibling branch anchor' }] } }
    })
    const branchStore = contexts.createDurableStoreTx(dbh.db, 'dur-branch-anchored.sqlite', 'bound')
    const branchAnchored = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: branchStore.id,
      handoffCutoffMessageId: siblingMsg.id
    })
    const otherBranchStore = contexts.createDurableStoreTx(dbh.db, 'dur-other-branch.sqlite', 'bound')
    const otherBranchRoot = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: otherBranchStore.id,
      handoffCutoffMessageId: null
    })
    const otherSuperseded = contexts
      .activateContext(otherBranchRoot.id, 'dur-thread-other-branch')
      .superseded.map((c) => c.id)
    expect(otherSuperseded).not.toContain(branchAnchored.id)
    expect(contexts.context(branchAnchored.id).status).toBe('pending')
  })

  it('resolves delta counts, branch divergence, lastCommittedAgent, and /clear isolation via resolveBranchContextsTx', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
    const store = contexts.createDurableStoreTx(dbh.db, 'dur.sqlite', 'bound')
    const snapA: MessageSnapshot = { id: 'ag-cc', name: 'Claude Agent', emoji: '🧠' }
    const snapB: MessageSnapshot = { id: 'ag-dur', name: 'Durable Agent', emoji: '🤖' }

    const hClaude = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: '/tmp/claude' }
      }).id,
      'cc-1'
    ).activated
    const u1 = messages.saveMessage({
      sessionId: 'session',
      parentId: rootId,
      contextId: hClaude.id,
      message: { role: 'user', messageSnapshot: snapA, data: { parts: [{ type: 'text', text: 'u1' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId: 'session',
      parentId: u1.id,
      contextId: hClaude.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: snapA,
        data: { parts: [{ type: 'text', text: 'a1' }] }
      }
    })

    // Switch to Pi Durable and add settled turns, a locallyHandled pair, and a pending assistant message.
    const hDur = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'pi-durable',
        durableStoreId: store.id,
        handoffCutoffMessageId: a1.id,
        handoffStatus: 'pending'
      }).id,
      'dur-1'
    ).activated
    const u2 = messages.saveMessage({
      sessionId: 'session',
      parentId: a1.id,
      contextId: hDur.id,
      message: { role: 'user', messageSnapshot: snapB, data: { parts: [{ type: 'text', text: 'u2' }] } }
    })
    const a2 = messages.saveMessage({
      sessionId: 'session',
      parentId: u2.id,
      contextId: hDur.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: snapB,
        data: { parts: [{ type: 'text', text: 'a2' }] }
      }
    })
    const uLocal = messages.saveMessage({
      sessionId: 'session',
      parentId: a2.id,
      contextId: hDur.id,
      message: {
        role: 'user',
        data: { parts: [{ type: 'text', text: '/goal' }] }
      }
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({ data: { locallyHandled: true } })
      .where(eq(agentSessionMessageTable.id, uLocal.id))
      .run()
    const aLocal = messages.saveMessage({
      sessionId: 'session',
      parentId: uLocal.id,
      contextId: hDur.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'goal notice' }] } }
    })
    const u3 = messages.saveMessage({
      sessionId: 'session',
      parentId: aLocal.id,
      contextId: hDur.id,
      message: { role: 'user', messageSnapshot: snapB, data: { parts: [{ type: 'text', text: 'u3' }] } }
    })
    const a3Pending = messages.saveMessage({
      sessionId: 'session',
      parentId: u3.id,
      contextId: hDur.id,
      message: {
        role: 'assistant',
        status: 'pending',
        messageSnapshot: { id: 'pending-agent', name: 'Pending' },
        data: { parts: [] }
      }
    })

    const resolved = contexts.resolveBranchContextsTx(dbh.db, 'session', a3Pending.id, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude'
    })
    expect(resolved.latestContext?.row.id).toBe(hDur.id)
    expect(resolved.matchingActiveContext?.row.id).toBe(hClaude.id)
    expect(resolved.lastSeenMessageId).toBe(a1.id)
    // Settled visible messages after a1 excluding locallyHandled (uLocal + aLocal) and pending (a3Pending): u2, a2, u3.
    expect(resolved.deltaMessageCount).toBe(3)
    expect(resolved.hasDivergedOutsideBranch).toBe(false)
    expect(resolved.hasVisibleHistory).toBe(true)
    expect(resolved.lastCommittedAgent).toEqual(snapB)

    // Diverge hClaude on a sibling branch outside pathRows -> hasDivergedOutsideBranch must flip to true.
    messages.saveMessage({
      sessionId: 'session',
      parentId: a1.id,
      contextId: hClaude.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'sibling claude turn' }] } }
    })
    const diverged = contexts.resolveBranchContextsTx(dbh.db, 'session', a3Pending.id, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude'
    })
    expect(diverged.hasDivergedOutsideBranch).toBe(true)

    // /clear boundary stops pathRows cleanly.
    const clearMsg = messages.saveMessage({
      sessionId: 'session',
      parentId: a2.id,
      message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
    })
    const postClear = contexts.resolveBranchContextsTx(dbh.db, 'session', clearMsg.id, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude'
    })
    expect(postClear).toEqual({
      latestContext: undefined,
      matchingActiveContext: undefined,
      lastSeenMessageId: null,
      deltaMessageCount: 0,
      hasDivergedOutsideBranch: false,
      hasVisibleHistory: false,
      lastCommittedAgent: null
    })
  })

  it('stops the multi-context walk at a stale-resume reset boundary, including after a backend-config switch (#23519 x #26587)', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
    const snap: MessageSnapshot = { id: 'ag-cc', name: 'Claude Agent', emoji: '🧠' }

    // Turns under Claude configuration A.
    const hA = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: '/tmp/claude-a' }
      }).id,
      'cc-a'
    ).activated
    const u1 = messages.saveMessage({
      sessionId: 'session',
      parentId: rootId,
      contextId: hA.id,
      message: { role: 'user', messageSnapshot: snap, data: { parts: [{ type: 'text', text: 'a u1' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId: 'session',
      parentId: u1.id,
      contextId: hA.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: snap,
        data: { parts: [{ type: 'text', text: 'a a1' }] }
      }
    })

    // Switch to configuration B and turn there.
    const hB = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: '/tmp/claude-b' }
      }).id,
      'cc-b'
    ).activated
    const u2 = messages.saveMessage({
      sessionId: 'session',
      parentId: a1.id,
      contextId: hB.id,
      message: { role: 'user', messageSnapshot: snap, data: { parts: [{ type: 'text', text: 'b u2' }] } }
    })
    const a2 = messages.saveMessage({
      sessionId: 'session',
      parentId: u2.id,
      contextId: hB.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: snap,
        data: { parts: [{ type: 'text', text: 'b a2' }] }
      }
    })

    // Before the stale reset, returning to A resolves A's retained context.
    const beforeReset = contexts.resolveBranchContextsTx(dbh.db, 'session', a2.id, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude-a'
    })
    expect(beforeReset.matchingActiveContext?.row.id).toBe(hA.id)
    expect(beforeReset.latestContext?.row.id).toBe(hB.id)

    // Stale resume on B: B's binding is retired and the reset boundary is
    // pinned on this branch head, leaving A untouched.
    messages.invalidateStaleResumeBindings('session', ['cc-b'], a2.id)
    expect(contexts.context(hB.id).status).toBe('reclaimable')
    expect(contexts.context(hA.id).status).toBe('active')
    expect(contexts.context(hA.id).nativeThreadId).toBe('cc-a')

    // Returning to A on the reset branch must NOT resume A's older
    // conversation: the multi-context walk truncates at the boundary and
    // gets no unattached-root fallback. The branch reconnects fresh.
    const afterReset = contexts.resolveBranchContextsTx(dbh.db, 'session', a2.id, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude-a'
    })
    expect(afterReset.latestContext).toBeUndefined()
    expect(afterReset.matchingActiveContext).toBeUndefined()
    expect(afterReset.lastSeenMessageId).toBeNull()
    expect(afterReset.deltaMessageCount).toBe(0)
    expect(afterReset.hasVisibleHistory).toBe(true)

    // A sibling branch whose path excludes the boundary row still resolves A.
    const sibling = messages.saveMessage({
      sessionId: 'session',
      parentId: a1.id,
      contextId: hA.id,
      message: { role: 'user', messageSnapshot: snap, data: { parts: [{ type: 'text', text: 'sibling' }] } }
    })
    const siblingResolved = contexts.resolveBranchContextsTx(dbh.db, 'session', sibling.id, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude-a'
    })
    expect(siblingResolved.matchingActiveContext?.row.id).toBe(hA.id)
    expect(siblingResolved.latestContext?.row.id).toBe(hA.id)
  })

  it('resolves deep linear branches via bounded early stop and detects non-leaf or sibling divergence', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
    const h = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: '/tmp/claude' }
      }).id,
      'cc-deep-linear'
    ).activated
    const snap = { id: 'agent-a', name: 'Agent A', emoji: 'A' }

    let parentId = rootId
    let ancestorId = rootId
    for (let i = 0; i < 200; i += 1) {
      const role = i % 2 === 0 ? 'user' : 'assistant'
      const saved = messages.saveMessage({
        sessionId: 'session',
        parentId,
        contextId: h.id,
        message: {
          role,
          status: 'success',
          messageSnapshot: snap,
          data: { parts: [{ type: 'text', text: `msg-${i}` }] }
        }
      })
      parentId = saved.id
      if (i === 100) ancestorId = saved.id
    }

    // Leaf head on a 200-row linear chain -> early stop + linear-chain proof.
    const leafResolved = contexts.resolveBranchContextsTx(dbh.db, 'session', parentId, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude'
    })
    expect(leafResolved.deltaMessageCount).toBe(0)
    expect(leafResolved.hasDivergedOutsideBranch).toBe(false)
    expect(leafResolved.hasVisibleHistory).toBe(true)
    expect(leafResolved.lastCommittedAgent).toEqual(snap)

    // Non-leaf ancestor where later rows belong to the same context -> diverged.
    const ancestorResolved = contexts.resolveBranchContextsTx(dbh.db, 'session', ancestorId, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude'
    })
    expect(ancestorResolved.hasDivergedOutsideBranch).toBe(true)

    // Sibling branch belonging to the same context -> diverged.
    messages.saveMessage({
      sessionId: 'session',
      parentId: ancestorId,
      contextId: h.id,
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snap,
        data: { parts: [{ type: 'text', text: 'sibling' }] }
      }
    })
    const siblingResolved = contexts.resolveBranchContextsTx(dbh.db, 'session', parentId, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude'
    })
    expect(siblingResolved.hasDivergedOutsideBranch).toBe(true)
  })

  it('attaches data-handoff idempotently onto bound user messages without indexing it in searchableText or FTS', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
    const h = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: '/tmp/claude' }
      }).id,
      'cc-handoff-fts'
    ).activated
    const userMsg = messages.saveMessage({
      sessionId: 'session',
      parentId: rootId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Visible user prompt' }] } }
    })
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, 'session', userMsg.id, h.id))

    const handoff = {
      mode: 'delta' as const,
      fromAgent: { id: 'ag-prev', name: 'HandoffSecretFromAgent' },
      toAgent: { id: 'ag-next', name: 'HandoffSecretToAgent' },
      deltaMessageCount: 2
    }
    expect(messages.attachContextHandoffPart('session', userMsg.id, handoff)).toBe(true)
    expect(messages.attachContextHandoffPart('session', userMsg.id, handoff)).toBe(false)

    const updated = messages.getSessionMessage('session', userMsg.id)
    expect(updated.data.parts).toEqual([
      { type: 'text', text: 'Visible user prompt' },
      { type: 'data-handoff', data: handoff }
    ])
    expect(updated.searchableText).toBe('Visible user prompt')

    const ftsMatches = dbh.sqlite
      .prepare('SELECT searchable_text FROM agent_session_message_fts WHERE agent_session_message_fts MATCH ?')
      .all('HandoffSecretFromAgent')
    expect(ftsMatches).toEqual([])
  })

  it('tolerates malformed message data JSON and context projection_state JSON without crashing', () => {
    const store = contexts.createDurableStoreTx(dbh.db, 'retention.sqlite', 'bound')
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
    const ctx = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'pi-durable',
        durableStoreId: store.id,
        nativeThreadId: 'thread-1'
      }).id,
      'thread-1'
    ).activated

    const parentMsg = messages.saveMessage({
      sessionId: 'session',
      parentId: rootId,
      contextId: ctx.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'parent' }] } }
    })
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, 'session', parentMsg.id, ctx.id))
    const childMsg = messages.saveMessage({
      sessionId: 'session',
      parentId: parentMsg.id,
      contextId: ctx.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'child' }] } }
    })

    // Corrupt message data JSON on both parent and child rows.
    dbh.sqlite
      .prepare('UPDATE agent_session_message SET data = ? WHERE id IN (?, ?)')
      .run('{malformed', parentMsg.id, childMsg.id)

    // Branch context resolution and branch path walking must not throw SqliteError.
    const resolved = contexts.resolveBranchContextTx(dbh.db, 'session', childMsg.id, 'pi-durable')
    expect(resolved.branchContext?.row.id).toBe(ctx.id)

    // Durable store retention snapshot must not throw SqliteError.
    const retention = contexts.readDurableStoreRetentionTx(dbh.db, store.id)
    expect(retention.contexts).toHaveLength(1)
    expect(retention.contexts[0].survivingInputs).toEqual([
      { messageId: parentMsg.id, nativeInputId: null, locallyHandled: false }
    ])

    // Corrupt context projection_state JSON.
    dbh.sqlite.prepare('UPDATE agent_session_context SET projection_state = ? WHERE id = ?').run('{malformed', ctx.id)
    expect(contexts.removedRootSourceIds(ctx.id)).toEqual([])
    expect(contexts.childPageMetadata(ctx.id, [childMsg.id])).toEqual({ diagnostic: undefined, composition: {} })

    // Valid JSON envelope but non-JSON string in $.root.removed must not throw SyntaxError.
    dbh.sqlite
      .prepare('UPDATE agent_session_context SET projection_state = ? WHERE id = ?')
      .run(JSON.stringify({ root: { removed: 'not-valid-json' } }), ctx.id)
    expect(contexts.removedRootSourceIds(ctx.id)).toEqual([])

    // Unattached root context lookup (findUnattachedRootContextsTx) must tolerate malformed message data rows.
    const unattachedCtx = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'pi-durable',
      durableStoreId: store.id
    })
    const unattachedMsg = messages.saveMessage({
      sessionId: 'session',
      parentId: rootId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'unattached' }] } }
    })
    const unattachedResolved = contexts.resolveBranchContextTx(dbh.db, 'session', unattachedMsg.id, 'pi-durable')
    expect(unattachedResolved.branchContext?.row.id).toBe(unattachedCtx.id)

    // readClaudeCodeReplay must tolerate a sibling claude-code context with malformed projection_state JSON.
    const ccBad = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'claude-code',
      runtimeMeta: { configDir: '/tmp/claude-bad' }
    })
    const ccGood = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'session',
      runtimeKind: 'claude-code',
      runtimeMeta: { configDir: '/tmp/claude-good' }
    })
    dbh.sqlite.prepare('UPDATE agent_session_context SET projection_state = ? WHERE id = ?').run('{malformed', ccBad.id)
    dbh.sqlite
      .prepare('UPDATE agent_session_context SET projection_state = ? WHERE id = ?')
      .run(JSON.stringify({ claudeCodeReplay: { 'msg-1': 'ambiguous' } }), ccGood.id)
    expect(contexts.readClaudeCodeReplay('session')).toEqual({ 'msg-1': 'ambiguous' })
  })

  it('attributes standalone manual compaction via data.contextId so a returning backend never retires itself or skips intervening turns', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
    const store = contexts.createDurableStoreTx(dbh.db, 'pi-compact-owner.sqlite', 'bound')
    const hPi = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'pi-durable',
        durableStoreId: store.id
      }).id,
      'pi-1'
    ).activated
    const u1 = messages.saveMessage({
      sessionId: 'session',
      parentId: rootId,
      contextId: hPi.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Pi turn 1' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId: 'session',
      parentId: u1.id,
      contextId: hPi.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Pi reply 1' }] } }
    })

    // Switch to Claude for a turn.
    const hClaude = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: '/tmp/claude' },
        handoffCutoffMessageId: a1.id,
        handoffStatus: 'pending'
      }).id,
      'cc-1'
    ).activated
    const u2 = messages.saveMessage({
      sessionId: 'session',
      parentId: a1.id,
      contextId: hClaude.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Claude turn 2' }] } }
    })
    const a2 = messages.saveMessage({
      sessionId: 'session',
      parentId: u2.id,
      contextId: hClaude.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Claude reply 2' }] } }
    })

    // Switch back to Pi and immediately invoke standalone /compact (system row has contextId = null,
    // but data-compaction-anchor carries data.contextId = hPi.id).
    const compactMsg = messages.saveMessage({
      sessionId: 'session',
      parentId: a2.id,
      message: {
        role: 'system',
        status: 'success',
        data: {
          parts: [
            {
              type: 'data-compaction-anchor',
              data: {
                phase: 'agent-session',
                status: 'done',
                trigger: 'manual',
                contextId: hPi.id,
                summary: 'Pi compacted its own native history',
                firstKeptMessageId: u1.id
              }
            }
          ]
        }
      }
    })

    // Pi must NOT retire itself and must still see Claude's 2 intervening turns as delta from a1.
    const piResolved = contexts.resolveBranchContextsTx(dbh.db, 'session', compactMsg.id, {
      runtimeKind: 'pi-durable'
    })
    expect(piResolved.matchingActiveContext?.row.id).toBe(hPi.id)
    expect(piResolved.lastSeenMessageId).toBe(a1.id)
    expect(piResolved.deltaMessageCount).toBe(2)

    // Meanwhile, Pi's manual compaction DOES retire Claude on this branch.
    const claudeResolved = contexts.resolveBranchContextsTx(dbh.db, 'session', compactMsg.id, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude'
    })
    expect(claudeResolved.matchingActiveContext).toBeUndefined()
  })

  it('keeps lastSeenMessageId and deltaMessageCount pending across handoffSuppressed inline /compact turns', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
    const store = contexts.createDurableStoreTx(dbh.db, 'pi-delta-suppress.sqlite', 'bound')
    const hClaude = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: '/tmp/claude' }
      }).id,
      'cc-1'
    ).activated
    const u1 = messages.saveMessage({
      sessionId: 'session',
      parentId: rootId,
      contextId: hClaude.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Claude turn 1' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId: 'session',
      parentId: u1.id,
      contextId: hClaude.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Claude reply 1' }] } }
    })

    const hPi = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'session',
        runtimeKind: 'pi-durable',
        durableStoreId: store.id,
        handoffCutoffMessageId: a1.id,
        handoffStatus: 'pending'
      }).id,
      'pi-1'
    ).activated
    const u2 = messages.saveMessage({
      sessionId: 'session',
      parentId: a1.id,
      contextId: hPi.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Pi turn 2' }] } }
    })
    const a2 = messages.saveMessage({
      sessionId: 'session',
      parentId: u2.id,
      contextId: hPi.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Pi reply 2' }] } }
    })

    // Return to Claude and send inline `/compact` whose delta context was suppressed.
    const u3 = messages.saveMessage({
      sessionId: 'session',
      parentId: a2.id,
      contextId: hClaude.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: '/compact focus' }] } }
    })
    const a3 = messages.saveMessage({
      sessionId: 'session',
      parentId: u3.id,
      contextId: hClaude.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Compacted' }] } }
    })
    messages.markHandoffSuppressed('session', [u3.id, a3.id])

    const resolved = contexts.resolveBranchContextsTx(dbh.db, 'session', a3.id, {
      runtimeKind: 'claude-code',
      configDir: '/tmp/claude'
    })
    expect(resolved.latestContext?.row.id).toBe(hPi.id)
    expect(resolved.matchingActiveContext?.row.id).toBe(hClaude.id)
    expect(resolved.lastSeenMessageId).toBe(a1.id)
    expect(resolved.deltaMessageCount).toBe(2)
  })
})

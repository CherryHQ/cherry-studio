import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import type { AgentSessionMessageStoredData } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { mintVerifiedStorageReclaim, type VerifiedStorageReclaim } from '@main/ai/runtime/verifiedStorageUnlink'

import {
  type ActiveHarnessContext,
  type AdmissibleExecutionPlan,
  asDurableStoreId,
  asHarnessContextId,
  asNativeThreadId,
  asProductMessageId,
  asProductSessionId,
  type HarnessContext,
  type HistoricalProvenance,
  mintVerifiedContextCheckpoint,
  type PendingHarnessContext,
  planSessionTransitionTx,
  type ReclaimableHarnessContext,
  resolveBranchContextAllocationTx,
  resolveExecutionTransition,
  type TargetAgentRuntime,
  toHarnessContext,
  type VerifiedContextCheckpoint
} from '../threadOwnership'

function makeContextRow(overrides: Partial<AgentSessionContextRow> = {}): AgentSessionContextRow {
  return {
    id: 'ctx-1',
    parentContextId: null,
    spawnToolCallId: null,
    sessionId: 'sess-1',
    runtimeKind: 'pi-durable',
    durableStoreId: 'store-1',
    localProviderId: null,
    runtimeMeta: null,
    nativeThreadId: 'native-1',
    status: 'active',
    handoffCutoffMessageId: null,
    handoffStatus: 'none',
    projectionState: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

describe('agent thread ownership contracts', () => {
  it('enforces context narrowing invariants at runtime boundaries', () => {
    const active = toHarnessContext(makeContextRow())
    expect(active.status).toBe('active')

    const reclaimable = toHarnessContext(makeContextRow({ status: 'reclaimable' }))
    expect(reclaimable.status).toBe('reclaimable')

    expect(() =>
      toHarnessContext(
        makeContextRow({ runtimeKind: 'claude-code', durableStoreId: null, status: 'active', nativeThreadId: null })
      )
    ).toThrow(/requires nativeThreadId/)
    expect(() =>
      toHarnessContext(makeContextRow({ status: 'active', handoffStatus: 'pending', handoffCutoffMessageId: 'msg-1' }))
    ).toThrow(/cannot have pending handoff/)
    expect(() =>
      toHarnessContext(makeContextRow({ status: 'pending', handoffStatus: 'pending', handoffCutoffMessageId: null }))
    ).toThrow(/requires a cutoffMessageId/)
  })

  it('decides reuse vs. fresh handoff deterministically across all runtimes', () => {
    const head = asProductMessageId('msg-head')
    const targetDurable: TargetAgentRuntime = { kind: 'pi-durable', agentId: 'a-dur', agentUpdatedAt: '2026-01-01' }
    const targetClaude: TargetAgentRuntime = {
      kind: 'claude-code',
      agentId: 'a-claude',
      agentUpdatedAt: '2026-01-01',
      claudeConfigDir: '/tmp/claude'
    }
    const targetLocalCodex: TargetAgentRuntime = {
      kind: 'local',
      agentId: 'a-local-codex',
      agentUpdatedAt: '2026-01-01',
      localProviderId: 'codex'
    }
    const targetLocalCursor: TargetAgentRuntime = {
      kind: 'local',
      agentId: 'a-local-cursor',
      agentUpdatedAt: '2026-01-01',
      localProviderId: 'cursor'
    }

    // Empty session
    expect(
      resolveExecutionTransition({
        target: targetDurable,
        branchContext: undefined,
        branchHead: head,
        hasVisibleHistory: false
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: null, supersedesPriorSessionContexts: false })

    // Imported history without context
    expect(
      resolveExecutionTransition({
        target: targetDurable,
        branchContext: undefined,
        branchHead: head,
        hasVisibleHistory: true
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: head, supersedesPriorSessionContexts: false })

    // Reclaimable context
    const reclaimableRow = makeContextRow({ runtimeKind: 'claude-code', durableStoreId: null, status: 'reclaimable' })
    expect(
      resolveExecutionTransition({
        target: targetDurable,
        branchContext: { context: toHarnessContext(reclaimableRow), row: reclaimableRow },
        branchHead: head,
        hasVisibleHistory: true
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: head, supersedesPriorSessionContexts: false })

    // Active matching runtime -> reuse
    const claudeRow = makeContextRow({
      runtimeKind: 'claude-code',
      durableStoreId: null,
      runtimeMeta: { configDir: '/tmp/claude' },
      status: 'active',
      nativeThreadId: 'c-1'
    })
    const claudeBranch = {
      context: toHarnessContext(claudeRow),
      row: claudeRow
    }
    expect(
      resolveExecutionTransition({
        target: targetClaude,
        branchContext: claudeBranch,
        branchHead: head,
        hasVisibleHistory: true
      })
    ).toMatchObject({ kind: 'reuse', context: { id: asHarnessContextId('ctx-1'), status: 'active' } })

    // Cross-runtime switch Claude -> Durable
    expect(
      resolveExecutionTransition({
        target: targetDurable,
        branchContext: claudeBranch,
        branchHead: head,
        hasVisibleHistory: true
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: head, supersedesPriorSessionContexts: true })

    // Seamless switch Claude -> Local CLI with handoff
    expect(
      resolveExecutionTransition({
        target: targetLocalCodex,
        branchContext: claudeBranch,
        branchHead: head,
        hasVisibleHistory: true
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: head, supersedesPriorSessionContexts: true })

    // Local provider match -> reuse; provider switch -> create_fresh handoff
    const localRow = makeContextRow({
      runtimeKind: 'local',
      durableStoreId: null,
      localProviderId: 'codex',
      status: 'active',
      nativeThreadId: 'loc-1'
    })
    const localBranch = { context: toHarnessContext(localRow), row: localRow }
    expect(
      resolveExecutionTransition({
        target: targetLocalCodex,
        branchContext: localBranch,
        branchHead: head,
        hasVisibleHistory: true
      })
    ).toMatchObject({ kind: 'reuse', context: { id: asHarnessContextId('ctx-1'), status: 'active' } })
    expect(
      resolveExecutionTransition({
        target: targetLocalCursor,
        branchContext: localBranch,
        branchHead: head,
        hasVisibleHistory: true
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: head, supersedesPriorSessionContexts: true })

    // Claude configDir change -> create_fresh handoff
    expect(
      resolveExecutionTransition({
        target: { ...targetClaude, claudeConfigDir: '/tmp/claude-alt' },
        branchContext: claudeBranch,
        branchHead: head,
        hasVisibleHistory: true
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: head, supersedesPriorSessionContexts: true })

    // Missing/unavailable matching context -> create_fresh without superseding session contexts
    expect(
      resolveExecutionTransition({
        target: targetClaude,
        branchContext: claudeBranch,
        branchHead: head,
        hasVisibleHistory: true,
        unavailableContextId: asHarnessContextId('ctx-1')
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: head, supersedesPriorSessionContexts: false })
    expect(
      resolveExecutionTransition({
        target: targetClaude,
        branchContext: claudeBranch,
        branchHead: head,
        hasVisibleHistory: false,
        unavailableContextId: asHarnessContextId('ctx-1')
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: null, supersedesPriorSessionContexts: false })
  })

  it('enforces compile-time branded IDs, state narrowing, proofs, and forbidden message fields', () => {
    const sess = asProductSessionId('s1')
    const msg = asProductMessageId('m1')
    const ctxId = asHarnessContextId('c1')
    const storeId = asDurableStoreId('s-store-1')
    const nativeId = asNativeThreadId('n1')

    // @ts-expect-error ProductSessionId cannot be assigned to HarnessContextId
    const _badCtx: HarnessContextId = sess
    // @ts-expect-error NativeThreadId cannot be assigned to HarnessContextId
    const _badNative: HarnessContextId = nativeId
    expect([_badCtx, _badNative]).toBeDefined()

    const pending: PendingHarnessContext = {
      id: ctxId,
      sessionId: sess,
      durableStoreId: storeId,
      localProviderId: null,
      configDir: null,
      kind: 'pi-durable',
      status: 'pending',
      nativeThreadId: null,
      handoff: { status: 'pending', cutoffMessageId: msg }
    }
    const reclaimable: ReclaimableHarnessContext = {
      id: ctxId,
      sessionId: sess,
      durableStoreId: null,
      localProviderId: null,
      configDir: null,
      kind: 'claude-code',
      status: 'reclaimable',
      nativeThreadId: nativeId
    }
    const resume = (ctx: ActiveHarnessContext) => Boolean(ctx)
    // @ts-expect-error PendingHarnessContext cannot satisfy ActiveHarnessContext
    resume(pending)
    // @ts-expect-error ReclaimableHarnessContext cannot satisfy ActiveHarnessContext
    resume(reclaimable)

    const active = toHarnessContext(makeContextRow()) as ActiveHarnessContext
    const checkpoint = mintVerifiedContextCheckpoint(active, msg, { checkpoint: { runtime: 'pi-durable' } })
    const reclaim = mintVerifiedStorageReclaim(storeId, 'pi-durable', '/tmp/store.sqlite')
    expect(checkpoint.messageId).toBe(msg)
    expect(reclaim.kind).toBe('pi-durable')

    // @ts-expect-error Unminted plain object cannot satisfy VerifiedContextCheckpoint
    const _forgedCp: VerifiedContextCheckpoint = {
      context: active,
      messageId: msg,
      anchor: { checkpoint: { runtime: 'pi-durable' } }
    }
    // @ts-expect-error Unminted plain object cannot satisfy VerifiedStorageReclaim
    const _forgedReclaim: VerifiedStorageReclaim = {
      ownerId: storeId,
      kind: 'pi-durable',
      filePath: '/tmp/store.sqlite'
    }
    // @ts-expect-error Unminted plain object cannot satisfy AdmissibleExecutionPlan
    const _forgedPlan: AdmissibleExecutionPlan = {
      kind: 'reuse',
      target: { kind: 'pi-durable', agentId: 'a', agentUpdatedAt: '1' },
      context: active
    }
    const provenance: HistoricalProvenance = {
      contextId: ctxId,
      kind: 'pi-durable',
      status: 'active'
    }
    // @ts-expect-error HistoricalProvenance cannot satisfy TargetAgentRuntime
    const _badRole: TargetAgentRuntime = provenance
    expect([_forgedCp, _forgedReclaim, _forgedPlan, _badRole]).toBeDefined()

    const _badTombstone: AgentSessionMessageStoredData = {
      // @ts-expect-error runtimeHistoryOnly is forbidden on Product Message data
      runtimeHistoryOnly: true
    }
    const _badAnchor: AgentSessionMessageStoredData = {
      // @ts-expect-error runtimeAnchor is forbidden on Product Message data
      runtimeAnchor: { checkpoint: { runtime: 'pi-durable' } }
    }
    const _badNativeSession: AgentSessionMessageStoredData = {
      // @ts-expect-error nativeSessionId is forbidden on Product Message data
      nativeSessionId: 'native-1'
    }
    expect([_badTombstone, _badAnchor, _badNativeSession]).toBeDefined()

    const full: HarnessContext = active
    expect(full.id).toBe(asHarnessContextId('ctx-1'))
  })
})

describe('planSessionTransitionTx', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-plan', name: 'Work', path: '/test', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'sess-plan', workspaceId: 'ws-plan', name: 'Plan', orderKey: 'a0' })
      .run()
  })

  const targetClaude: TargetAgentRuntime = {
    kind: 'claude-code',
    agentId: 'ag-cc',
    agentUpdatedAt: '2026-01-01',
    claudeConfigDir: '/tmp/claude'
  }
  const targetDurable: TargetAgentRuntime = {
    kind: 'pi-durable',
    agentId: 'ag-dur',
    agentUpdatedAt: '2026-01-01'
  }

  it('plans empty-session create_fresh, same-backend reuse, A->B->A resume_with_delta, uncommitted retry reuse, and divergence create_fresh', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'sess-plan'))

    // 1. Empty session -> create_fresh with null cutoff
    const emptyPlan = planSessionTransitionTx(dbh.db, 'sess-plan', targetClaude)
    expect(emptyPlan.hasVisibleHistory).toBe(false)
    expect(emptyPlan.lastCommittedAgent).toBeNull()
    expect(emptyPlan.plan).toMatchObject({
      kind: 'create_fresh',
      handoffCutoffMessageId: null,
      supersedesPriorSessionContexts: false
    })

    // 2. Active Claude context on turn 1 -> reuse
    const hClaude = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'sess-plan',
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: '/tmp/claude' }
      }).id,
      'cc-1'
    ).activated
    const u1 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: rootId,
      contextId: hClaude.id,
      message: {
        role: 'user',
        messageSnapshot: { id: 'ag-cc', name: 'Claude' },
        data: { parts: [{ type: 'text', text: 'hi' }] }
      }
    })
    const a1 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: u1.id,
      contextId: hClaude.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-cc', name: 'Claude' },
        data: { parts: [{ type: 'text', text: 'hello' }] }
      }
    })
    expect(planSessionTransitionTx(dbh.db, 'sess-plan', targetClaude, a1.id).plan).toMatchObject({
      kind: 'reuse',
      context: { id: asHarnessContextId(hClaude.id) }
    })

    // 3. Switch to Pi Durable while a pending turn was dispatched -> preTurnBranchHead steps back,
    // and since Durable has no active context yet, plans create_fresh with handoffCutoffMessageId = a1.
    const uPending = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: a1.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'new turn' }] } }
    })
    const aPending = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: uPending.id,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const toDurable = planSessionTransitionTx(dbh.db, 'sess-plan', targetDurable, aPending.id)
    expect(toDurable.preTurnBranchHead).toBe(asProductMessageId(a1.id))
    expect(toDurable.plan).toMatchObject({
      kind: 'create_fresh',
      handoffCutoffMessageId: asProductMessageId(a1.id),
      supersedesPriorSessionContexts: false
    })

    // If a pending Pi Durable context was created at a1 with deltaMessageCount === 0 and user switches back to Claude -> reuse!
    const hDurPending = contexts.reserveBranchTx(dbh.db, {
      sessionId: 'sess-plan',
      runtimeKind: 'pi-durable',
      durableStoreId: contexts.createDurableStoreTx(dbh.db, 'dur-plan.sqlite', 'bound').id,
      handoffCutoffMessageId: a1.id,
      handoffStatus: 'pending'
    })
    expect(planSessionTransitionTx(dbh.db, 'sess-plan', targetClaude, a1.id)).toMatchObject({
      latestContext: { row: { id: hDurPending.id } },
      plan: { kind: 'reuse', context: { id: asHarnessContextId(hClaude.id) } }
    })

    // Activate Pi Durable and settle u2 + a2 -> switching back to Claude plans resume_with_delta!
    const hDur = contexts.activateContext(hDurPending.id, 'dur-1').activated
    messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: a1.id,
      contextId: hDur.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'durable q' }] } }
    })
    const a2 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: uPending.id,
      contextId: hDur.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-dur', name: 'Durable' },
        data: { parts: [{ type: 'text', text: 'durable a' }] }
      }
    })
    // Ensure a2 is child of u2 on a clean chain
    const u2Clean = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: a1.id,
      contextId: hDur.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'durable q2' }] } }
    })
    const a2Clean = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: u2Clean.id,
      contextId: hDur.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-dur', name: 'Durable' },
        data: { parts: [{ type: 'text', text: 'durable a2' }] }
      }
    })
    expect(a2).toBeDefined()

    const backToClaude = planSessionTransitionTx(dbh.db, 'sess-plan', targetClaude, a2Clean.id)
    expect(backToClaude.lastCommittedAgent).toEqual({ id: 'ag-dur', name: 'Durable' })
    expect(backToClaude.plan).toMatchObject({
      kind: 'resume_with_delta',
      context: { id: asHarnessContextId(hClaude.id) },
      lastSeenMessageId: asProductMessageId(a1.id),
      deltaMessageCount: 2
    })

    // 4. Diverge hClaude on a sibling branch -> planSessionTransitionTx refuses delta and returns create_fresh.
    messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: a1.id,
      contextId: hClaude.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'sibling fork' }] } }
    })
    expect(planSessionTransitionTx(dbh.db, 'sess-plan', targetClaude, a2Clean.id).plan).toMatchObject({
      kind: 'create_fresh',
      handoffCutoffMessageId: asProductMessageId(a2Clean.id),
      supersedesPriorSessionContexts: false
    })
  })

  it('reuses settled exact-branch active context even when an input-bound staged follow-up exists outside the branch head', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'sess-plan'))
    const hDur = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'sess-plan',
        runtimeKind: 'pi-durable',
        durableStoreId: contexts.createDurableStoreTx(dbh.db, 'staged-reuse.sqlite', 'bound').id
      }).id,
      'dur-staged-1'
    ).activated
    const u1 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: rootId,
      contextId: hDur.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first turn' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: u1.id,
      contextId: hDur.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'first answer' }] } }
    })

    // Stage a follow-up message bound to hDur via inputContextId without advancing the branch head past a1.
    const staged = messages.saveMessage({
      sessionId: 'sess-plan',
      stageFollowup: true,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'staged follow-up' }] } }
    })
    messages.bindInputContextTx(dbh.db, 'sess-plan', staged.id, hDur.id)

    // Reconnecting at the settled committed answer a1 must reuse hDur (not create_fresh).
    const allocation = resolveBranchContextAllocationTx(dbh.db, 'sess-plan', targetDurable, a1.id)
    expect(allocation).toMatchObject({ kind: 'reuse', context: { id: hDur.id } })
  })

  it('preserves a newly published reserved_pending edit fork created after an earlier manual compaction', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'sess-plan'))
    const store = contexts.createDurableStoreTx(dbh.db, 'post-compact-edit.sqlite', 'bound')
    const hOrig = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'sess-plan',
        runtimeKind: 'pi-durable',
        durableStoreId: store.id
      }).id,
      'dur-orig-1'
    ).activated
    const u1 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: rootId,
      contextId: hOrig.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'turn 1' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: u1.id,
      contextId: hOrig.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'reply 1' }] } }
    })
    // Complete a manual /compact on hOrig, then continue conversation.
    const compactAnchor = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: a1.id,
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
                contextId: hOrig.id,
                summary: 'Compacted earlier turns',
                firstKeptMessageId: a1.id
              }
            }
          ]
        }
      }
    })
    const u2 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: compactAnchor.id,
      contextId: hOrig.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'turn 2' }] } }
    })
    const a2 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: u2.id,
      contextId: hOrig.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'reply 2' }] } }
    })

    // Edit-and-resend a later input after the earlier manual compaction: publish a new active edit
    // reservation context stamped on the replacement user input and pending assistant (matches
    // AgentChatContextProvider + AgentSessionForkOperations).
    const hEdit = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'sess-plan',
        runtimeKind: 'pi-durable',
        durableStoreId: store.id
      }).id,
      'dur-edit-fork-2',
      { supersedeSession: false }
    ).activated
    const uEdit = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: a2.id,
      contextId: hEdit.id,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'edited turn 3' }] } }
    })
    const aEditPending = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: uEdit.id,
      contextId: hEdit.id,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })

    // Pending assistant MUST resume the exact published edit reservation (hEdit) and durable store.
    const allocation = resolveBranchContextAllocationTx(dbh.db, 'sess-plan', targetDurable, aEditPending.id)
    expect(allocation).toMatchObject({
      kind: 'reuse',
      context: { id: hEdit.id, durableStoreId: store.id }
    })
  })

  it('allocates create_fresh for excludeContextId without detaching it so sibling branches keep native continuation (AC4)', () => {
    const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'sess-plan'))
    const hClaude = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'sess-plan',
        runtimeKind: 'claude-code',
        runtimeMeta: { configDir: '/tmp/claude' }
      }).id,
      'cc-shared-1'
    ).activated
    const u1 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: rootId,
      contextId: hClaude.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Shared turn 1' }] } }
    })
    const a1 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: u1.id,
      contextId: hClaude.id,
      message: {
        role: 'assistant',
        status: 'success',
        messageSnapshot: { id: 'ag-cc', name: 'Claude' },
        data: { parts: [{ type: 'text', text: 'Shared reply 1' }] }
      }
    })

    // Branch 1 switches to Durable and back, then requests rollover excluding hClaude.
    const hDur = contexts.activateContext(
      contexts.reserveBranchTx(dbh.db, {
        sessionId: 'sess-plan',
        runtimeKind: 'pi-durable',
        durableStoreId: contexts.createDurableStoreTx(dbh.db, 'dur-roll.sqlite', 'bound').id,
        handoffCutoffMessageId: a1.id,
        handoffStatus: 'pending'
      }).id,
      'dur-roll-1'
    ).activated
    const b1u2 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: a1.id,
      contextId: hDur.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Branch 1 durable turn' }] } }
    })
    const b1a2 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: b1u2.id,
      contextId: hDur.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Branch 1 reply' }] } }
    })

    // Sibling Branch 2 forks off a1 before rollover.
    const b2u2 = messages.saveMessage({
      sessionId: 'sess-plan',
      parentId: a1.id,
      contextId: hDur.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Branch 2 sibling turn' }] } }
    })

    const allocation = resolveBranchContextAllocationTx(dbh.db, 'sess-plan', targetClaude, b1a2.id, {
      excludeContextId: hClaude.id
    })
    expect(allocation).toMatchObject({
      kind: 'create_fresh',
      cutoffMessageId: asProductMessageId(b1a2.id)
    })
    expect(allocation.detached).toBeUndefined()

    // hClaude remains active with nativeThreadId intact so sibling Branch 2 still plans resume_with_delta on hClaude.
    const hClaudeAfter = contexts.context(hClaude.id)
    expect(hClaudeAfter.status).toBe('active')
    expect(hClaudeAfter.nativeThreadId).toBe('cc-shared-1')
    expect(planSessionTransitionTx(dbh.db, 'sess-plan', targetClaude, b2u2.id).plan).toMatchObject({
      kind: 'resume_with_delta',
      context: { id: asHarnessContextId(hClaude.id) }
    })
  })
})

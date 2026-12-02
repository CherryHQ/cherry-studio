import { describe, expect, it } from 'vitest'

import type { AgentRuntimeBackendRow } from '@data/db/schemas/agentRuntimeBackend'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import type { AgentSessionMessageStoredData } from '@data/db/schemas/agentSessionMessage'
import { mintVerifiedStorageReclaim, type VerifiedStorageReclaim } from '@main/ai/runtime/verifiedStorageUnlink'

import {
  type ActiveHarnessContext,
  type AdmissibleExecutionPlan,
  asHarnessBackendId,
  asHarnessContextId,
  asNativeThreadId,
  asProductMessageId,
  asProductSessionId,
  type HarnessContext,
  type HistoricalProvenance,
  mintVerifiedContextCheckpoint,
  type PendingHarnessContext,
  type ReclaimableHarnessContext,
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
    backendId: 'backend-1',
    nativeThreadId: 'native-1',
    localModel: null,
    bindingState: 'bound',
    status: 'active',
    handoffCutoffMessageId: null,
    handoffStatus: 'none',
    anchorMessageId: null,
    checkpointMapping: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

function makeBackend(
  kind: 'pi-durable' | 'claude-code' | 'local' | 'pi',
  localProviderId?: string
): AgentRuntimeBackendRow {
  return {
    id: 'backend-1',
    locator:
      kind === 'claude-code'
        ? { version: 1, kind: 'claude-code', configDir: '/tmp/claude' }
        : kind === 'pi-durable'
          ? { version: 1, kind: 'pi-durable', fileName: 'store.sqlite' }
          : { version: 1, kind },
    localProviderId: localProviderId ?? null,
    state: 'bound',
    needsRecoveryCheck: false,
    createdAt: 1,
    updatedAt: 1
  }
}

describe('agent thread ownership contracts', () => {
  it('enforces context narrowing invariants at runtime boundaries', () => {
    const active = toHarnessContext(makeContextRow(), 'pi-durable')
    expect(active.status).toBe('active')

    const retiredPi = toHarnessContext(makeContextRow({ status: 'active' }), 'pi')
    expect(retiredPi.status).toBe('reclaimable')

    expect(() => toHarnessContext(makeContextRow({ status: 'active', nativeThreadId: null }), 'claude-code')).toThrow(
      /requires nativeThreadId/
    )
    expect(() =>
      toHarnessContext(
        makeContextRow({ status: 'active', handoffStatus: 'pending', handoffCutoffMessageId: 'msg-1' }),
        'pi-durable'
      )
    ).toThrow(/cannot have pending handoff/)
    expect(() =>
      toHarnessContext(
        makeContextRow({ status: 'pending', handoffStatus: 'pending', handoffCutoffMessageId: null }),
        'pi-durable'
      )
    ).toThrow(/requires a cutoffMessageId/)
  })

  it('decides reuse vs. fresh handoff vs. rejection deterministically', () => {
    const head = asProductMessageId('msg-head')
    const targetDurable: TargetAgentRuntime = { kind: 'pi-durable', agentId: 'a-dur', agentUpdatedAt: '2026-01-01' }
    const targetClaude: TargetAgentRuntime = { kind: 'claude-code', agentId: 'a-claude', agentUpdatedAt: '2026-01-01' }
    const targetLocal: TargetAgentRuntime = { kind: 'local', agentId: 'a-local', agentUpdatedAt: '2026-01-01' }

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

    // Retired pi context
    const piRow = makeContextRow({ status: 'reclaimable' })
    expect(
      resolveExecutionTransition({
        target: targetDurable,
        branchContext: { context: toHarnessContext(piRow, 'pi'), backend: makeBackend('pi'), row: piRow },
        branchHead: head,
        hasVisibleHistory: true
      })
    ).toMatchObject({ kind: 'create_fresh', handoffCutoffMessageId: head, supersedesPriorSessionContexts: false })

    // Active matching runtime -> reuse
    const claudeRow = makeContextRow({ status: 'active', nativeThreadId: 'c-1' })
    const claudeBranch = {
      context: toHarnessContext(claudeRow, 'claude-code'),
      backend: makeBackend('claude-code'),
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

    // Local CLI non-empty restriction
    expect(
      resolveExecutionTransition({
        target: targetLocal,
        branchContext: claudeBranch,
        branchHead: head,
        hasVisibleHistory: true,
        targetLocalProviderId: 'codex'
      })
    ).toMatchObject({ kind: 'reject', reason: 'local_non_empty_switch' })
  })

  it('enforces compile-time branded IDs, state narrowing, proofs, and forbidden message fields', () => {
    const sess = asProductSessionId('s1')
    const msg = asProductMessageId('m1')
    const ctxId = asHarnessContextId('c1')
    const backendId = asHarnessBackendId('b1')
    const nativeId = asNativeThreadId('n1')

    // @ts-expect-error ProductSessionId cannot be assigned to HarnessContextId
    const _badCtx: HarnessContextId = sess
    // @ts-expect-error NativeThreadId cannot be assigned to HarnessContextId
    const _badNative: HarnessContextId = nativeId
    expect([_badCtx, _badNative]).toBeDefined()

    const pending: PendingHarnessContext = {
      id: ctxId,
      sessionId: sess,
      backendId,
      kind: 'pi-durable',
      status: 'pending',
      nativeThreadId: null,
      handoff: { status: 'pending', cutoffMessageId: msg }
    }
    const reclaimable: ReclaimableHarnessContext = {
      id: ctxId,
      sessionId: sess,
      backendId,
      kind: 'pi',
      status: 'reclaimable',
      nativeThreadId: nativeId
    }
    const resume = (ctx: ActiveHarnessContext) => Boolean(ctx)
    // @ts-expect-error PendingHarnessContext cannot satisfy ActiveHarnessContext
    resume(pending)
    // @ts-expect-error ReclaimableHarnessContext cannot satisfy ActiveHarnessContext
    resume(reclaimable)

    const active = toHarnessContext(makeContextRow(), 'pi-durable') as ActiveHarnessContext
    const checkpoint = mintVerifiedContextCheckpoint(active, msg, { checkpoint: { runtime: 'pi-durable' } })
    const reclaim = mintVerifiedStorageReclaim(backendId, 'pi-durable', '/tmp/store.sqlite')
    expect(checkpoint.messageId).toBe(msg)
    expect(reclaim.kind).toBe('pi-durable')

    // @ts-expect-error Unminted plain object cannot satisfy VerifiedContextCheckpoint
    const _forgedCp: VerifiedContextCheckpoint = {
      context: active,
      messageId: msg,
      anchor: { checkpoint: { runtime: 'pi-durable' } }
    }
    // @ts-expect-error Unminted plain object cannot satisfy VerifiedStorageReclaim
    const _forgedReclaim: VerifiedStorageReclaim = { backendId, kind: 'pi-durable', filePath: '/tmp/store.sqlite' }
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

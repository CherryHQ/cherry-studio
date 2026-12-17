import { and, eq, inArray, ne } from 'drizzle-orm'

import { application } from '@application'
import type { AgentDurableStoreRow } from '@data/db/schemas/agentDurableStore'
import { agentSessionContextTable, type AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { RuntimeForkAnchorSchema, type RuntimeForkAnchor } from '@data/services/agentSessionForkContract'

declare const idKind: unique symbol
type Brand<K extends string> = string & { readonly [idKind]: K }

export type ProductSessionId = Brand<'product-session'>
export type ProductMessageId = Brand<'product-message'>
export type HarnessContextId = Brand<'harness-context'>
export type DurableStoreId = Brand<'durable-store'>
export type NativeThreadId = Brand<'native-thread'>

function brandNonEmpty<K extends string>(label: string, value: string): Brand<K> {
  if (!value.trim()) throw new TypeError(`${label} must not be empty`)
  return value as Brand<K>
}

export function asProductSessionId(id: string): ProductSessionId {
  return brandNonEmpty<'product-session'>('ProductSessionId', id)
}

export function asProductMessageId(id: string): ProductMessageId {
  return brandNonEmpty<'product-message'>('ProductMessageId', id)
}

export function asHarnessContextId(id: string): HarnessContextId {
  return brandNonEmpty<'harness-context'>('HarnessContextId', id)
}

export function asDurableStoreId(id: string): DurableStoreId {
  return brandNonEmpty<'durable-store'>('DurableStoreId', id)
}

export function asNativeThreadId(id: string): NativeThreadId {
  return brandNonEmpty<'native-thread'>('NativeThreadId', id)
}

export function contextRuntimeBackendKey(
  row: Pick<AgentSessionContextRow, 'runtimeKind' | 'durableStoreId' | 'localProviderId' | 'runtimeMeta'>
): string {
  return row.durableStoreId ?? row.localProviderId ?? row.runtimeMeta?.configDir ?? row.runtimeKind
}

export type LiveRuntimeKind = 'pi-durable' | 'claude-code' | 'local'
export type RuntimeKind = LiveRuntimeKind

export function isLiveRuntimeKind(kind: string): kind is LiveRuntimeKind {
  return kind === 'pi-durable' || kind === 'claude-code' || kind === 'local'
}

export type HandoffState =
  | { readonly status: 'none'; readonly cutoffMessageId: null }
  | { readonly status: 'pending'; readonly cutoffMessageId: ProductMessageId }
  | { readonly status: 'delivered'; readonly cutoffMessageId: ProductMessageId }

export type PendingHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly durableStoreId: DurableStoreId | null
  readonly localProviderId: string | null
  readonly configDir: string | null
  readonly kind: LiveRuntimeKind
  readonly status: 'pending'
  readonly nativeThreadId: NativeThreadId | null
  readonly handoff: HandoffState
}

export type ActiveHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly durableStoreId: DurableStoreId | null
  readonly localProviderId: string | null
  readonly configDir: string | null
  readonly kind: LiveRuntimeKind
  readonly status: 'active'
  readonly nativeThreadId: NativeThreadId
  readonly handoff: Exclude<HandoffState, { status: 'pending' }>
}

export type ReclaimableHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly durableStoreId: DurableStoreId | null
  readonly localProviderId: string | null
  readonly configDir: string | null
  readonly kind: RuntimeKind
  readonly status: 'reclaimable'
  readonly nativeThreadId: NativeThreadId | null
}

export type HarnessContext = PendingHarnessContext | ActiveHarnessContext | ReclaimableHarnessContext

export function toHandoffState(
  status: AgentSessionContextRow['handoffStatus'],
  cutoffMessageId: string | null
): HandoffState {
  if (status === 'none') {
    if (cutoffMessageId !== null) throw new Error('Handoff status none cannot carry a cutoffMessageId')
    return { status: 'none', cutoffMessageId: null }
  }
  if (!cutoffMessageId) throw new Error(`Handoff status ${status} requires a cutoffMessageId`)
  return { status, cutoffMessageId: asProductMessageId(cutoffMessageId) }
}

/** Narrow a persisted context row into a validated lifecycle state. */
export function toHarnessContext(
  row: Pick<
    AgentSessionContextRow,
    | 'id'
    | 'sessionId'
    | 'runtimeKind'
    | 'durableStoreId'
    | 'localProviderId'
    | 'runtimeMeta'
    | 'nativeThreadId'
    | 'status'
    | 'handoffCutoffMessageId'
    | 'handoffStatus'
  >
): HarnessContext {
  const id = asHarnessContextId(row.id)
  const sessionId = asProductSessionId(row.sessionId)
  const kind = row.runtimeKind
  const durableStoreId = row.durableStoreId ? asDurableStoreId(row.durableStoreId) : null
  const localProviderId = row.localProviderId ?? null
  const configDir = row.runtimeMeta?.configDir ?? null
  const nativeThreadId = row.nativeThreadId ? asNativeThreadId(row.nativeThreadId) : null

  if (row.status === 'reclaimable') {
    return {
      id,
      sessionId,
      durableStoreId,
      localProviderId,
      configDir,
      kind,
      status: 'reclaimable',
      nativeThreadId
    }
  }

  const handoff = toHandoffState(row.handoffStatus, row.handoffCutoffMessageId)
  if (row.status === 'active') {
    if (!nativeThreadId) throw new Error(`Active context ${row.id} requires nativeThreadId`)
    if (handoff.status === 'pending') throw new Error(`Active context ${row.id} cannot have pending handoff`)
    return {
      id,
      sessionId,
      durableStoreId,
      localProviderId,
      configDir,
      kind,
      status: 'active',
      nativeThreadId,
      handoff
    }
  }

  return {
    id,
    sessionId,
    durableStoreId,
    localProviderId,
    configDir,
    kind,
    status: 'pending',
    nativeThreadId,
    handoff
  }
}

export interface TargetAgentRuntime {
  readonly kind: LiveRuntimeKind
  readonly agentId: string
  readonly agentUpdatedAt: string
  readonly localProviderId?: string | null
  readonly claudeConfigDir?: string | null
}

export interface HistoricalProvenance {
  readonly contextId: HarnessContextId
  readonly kind: RuntimeKind
  readonly status: HarnessContext['status']
}

const executionPlanProof: unique symbol = Symbol('execution-plan')
const checkpointProof: unique symbol = Symbol('context-checkpoint')

export type ExecutionPlan =
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'reuse'
      readonly target: TargetAgentRuntime
      readonly context: ActiveHarnessContext
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'create_fresh'
      readonly target: TargetAgentRuntime
      readonly handoffCutoffMessageId: ProductMessageId | null
      readonly supersedesPriorSessionContexts: boolean
    }

export type AdmissibleExecutionPlan = ExecutionPlan

export interface ResolvedBranchContext {
  readonly context: HarnessContext
  readonly durableStore?: AgentDurableStoreRow
  readonly row: AgentSessionContextRow
}

export interface BranchOwnershipResolution {
  readonly branchContext: ResolvedBranchContext | undefined
  readonly hasVisibleHistory: boolean
}

/**
 * Step back past a newly dispatched unsubmitted turn (pending assistant reply over an unbound user
 * input) so branch ownership and handoff cutoff inspect pre-turn settled history only.
 * Keep `branchHeadId` when the pending turn already carries an explicit non-reclaimable context
 * reservation (e.g. an edit-and-resend branch stamped with its newly forked context).
 */
export function resolvePreTurnBranchHeadTx(tx: DbOrTx, sessionId: string, branchHeadId: string): string {
  const head = tx
    .select({
      role: agentSessionMessageTable.role,
      status: agentSessionMessageTable.status,
      parentId: agentSessionMessageTable.parentId,
      contextId: agentSessionMessageTable.contextId
    })
    .from(agentSessionMessageTable)
    .where(and(eq(agentSessionMessageTable.sessionId, sessionId), eq(agentSessionMessageTable.id, branchHeadId)))
    .limit(1)
    .get()
  if (head?.role !== 'assistant' || head.status !== 'pending' || head.parentId === null) {
    return branchHeadId
  }
  const parent = tx
    .select({
      role: agentSessionMessageTable.role,
      parentId: agentSessionMessageTable.parentId,
      contextId: agentSessionMessageTable.contextId,
      inputContextId: agentSessionMessageTable.inputContextId,
      nativeInputId: agentSessionMessageTable.nativeInputId,
      pos: agentSessionMessageTable.pos
    })
    .from(agentSessionMessageTable)
    .where(and(eq(agentSessionMessageTable.sessionId, sessionId), eq(agentSessionMessageTable.id, head.parentId)))
    .limit(1)
    .get()
  if (
    parent?.role !== 'user' ||
    parent.inputContextId !== null ||
    parent.nativeInputId !== null ||
    parent.pos !== null
  ) {
    return branchHeadId
  }
  const stampedContextIds = [...new Set([head.contextId, parent.contextId].filter((id): id is string => id !== null))]
  if (stampedContextIds.length > 0) {
    const hasLiveReservation = Boolean(
      tx
        .select({ id: agentSessionContextTable.id })
        .from(agentSessionContextTable)
        .where(
          and(
            eq(agentSessionContextTable.sessionId, sessionId),
            inArray(agentSessionContextTable.id, stampedContextIds),
            ne(agentSessionContextTable.status, 'reclaimable')
          )
        )
        .limit(1)
        .get()
    )
    if (hasLiveReservation) return branchHeadId
  }
  return parent.parentId ?? branchHeadId
}

/** Resolve and narrow a branch's persisted harness context into an AI-domain lifecycle state. */
export function resolveBranchOwnershipTx(
  tx: DbOrTx,
  sessionId: string,
  branchHeadId: string,
  preferredKind?: RuntimeKind
): BranchOwnershipResolution {
  const { branchContext, hasVisibleHistory } = agentSessionContextService.resolveBranchContextTx(
    tx,
    sessionId,
    branchHeadId,
    preferredKind
  )
  if (!branchContext) return { branchContext: undefined, hasVisibleHistory }
  return {
    branchContext: {
      ...branchContext,
      context: toHarnessContext(branchContext.row)
    },
    hasVisibleHistory
  }
}

/** Resolve and narrow a branch's persisted harness context outside an explicit transaction. */
export function resolveBranchOwnership(
  sessionId: string,
  branchHeadId: string,
  preferredKind?: RuntimeKind
): BranchOwnershipResolution {
  return resolveBranchOwnershipTx(application.get('DbService').getDb(), sessionId, branchHeadId, preferredKind)
}

export interface ExecutionTransitionInput {
  readonly target: TargetAgentRuntime
  readonly branchContext: ResolvedBranchContext | undefined
  readonly branchHead: ProductMessageId
  readonly hasVisibleHistory: boolean
}

/** Pure transition policy deciding reuse vs. fresh-context handoff across all runtimes. */
export function resolveExecutionTransition(input: ExecutionTransitionInput): ExecutionPlan {
  const { target, branchContext, branchHead, hasVisibleHistory } = input
  const cutoff = hasVisibleHistory ? branchHead : null

  if (!branchContext || branchContext.context.status !== 'active') {
    return {
      [executionPlanProof]: true,
      kind: 'create_fresh',
      target,
      handoffCutoffMessageId: cutoff,
      supersedesPriorSessionContexts: false
    }
  }

  const active = branchContext.context
  if (active.kind !== target.kind) {
    return {
      [executionPlanProof]: true,
      kind: 'create_fresh',
      target,
      handoffCutoffMessageId: cutoff,
      supersedesPriorSessionContexts: true
    }
  }

  if (target.kind === 'local' && (active.localProviderId ?? null) !== (target.localProviderId ?? null)) {
    return {
      [executionPlanProof]: true,
      kind: 'create_fresh',
      target,
      handoffCutoffMessageId: cutoff,
      supersedesPriorSessionContexts: true
    }
  }

  if (target.kind === 'claude-code' && (active.configDir ?? null) !== (target.claudeConfigDir ?? null)) {
    return {
      [executionPlanProof]: true,
      kind: 'create_fresh',
      target,
      handoffCutoffMessageId: cutoff,
      supersedesPriorSessionContexts: true
    }
  }

  return {
    [executionPlanProof]: true,
    kind: 'reuse',
    target,
    context: active
  }
}

export interface VerifiedContextCheckpoint {
  readonly [checkpointProof]: true
  readonly context: ActiveHarnessContext
  readonly messageId: ProductMessageId
  readonly anchor: RuntimeForkAnchor
}

/** Mint a fork/edit checkpoint proof only for an active context. */
export function mintVerifiedContextCheckpoint(
  context: ActiveHarnessContext,
  messageId: ProductMessageId,
  anchor: RuntimeForkAnchor
): VerifiedContextCheckpoint {
  return { [checkpointProof]: true, context, messageId, anchor }
}

/** Read and verify an active context checkpoint for native fork/edit execution. */
export function readVerifiedContextCheckpointTx(
  tx: DbOrTx,
  contextId: string,
  messageId: string,
  expectedKind?: RuntimeKind
): VerifiedContextCheckpoint | undefined {
  const contextRow = agentSessionContextService.contextTx(tx, contextId)
  if (contextRow.status !== 'active') return undefined
  if (expectedKind && contextRow.runtimeKind !== expectedKind) return undefined
  const narrowed = toHarnessContext(contextRow)
  if (narrowed.status !== 'active') return undefined
  const raw = agentSessionContextService.readCheckpointTx(tx, contextId, messageId)
  const parsed = RuntimeForkAnchorSchema.safeParse(raw)
  if (!parsed.success) return undefined
  return mintVerifiedContextCheckpoint(narrowed, asProductMessageId(messageId), parsed.data)
}

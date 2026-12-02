import type { AgentRuntimeBackendRow } from '@data/db/schemas/agentRuntimeBackend'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import type { RuntimeForkAnchor } from '@data/services/agentSessionForkContract'

declare const idKind: unique symbol
type Brand<K extends string> = string & { readonly [idKind]: K }

export type ProductSessionId = Brand<'product-session'>
export type ProductMessageId = Brand<'product-message'>
export type HarnessContextId = Brand<'harness-context'>
export type HarnessBackendId = Brand<'harness-backend'>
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

export function asHarnessBackendId(id: string): HarnessBackendId {
  return brandNonEmpty<'harness-backend'>('HarnessBackendId', id)
}

export function asNativeThreadId(id: string): NativeThreadId {
  return brandNonEmpty<'native-thread'>('NativeThreadId', id)
}

export type LiveRuntimeKind = 'pi-durable' | 'claude-code' | 'local'
export type RuntimeKind = LiveRuntimeKind | 'pi'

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
  readonly backendId: HarnessBackendId
  readonly kind: LiveRuntimeKind
  readonly status: 'pending'
  readonly nativeThreadId: NativeThreadId | null
  readonly handoff: HandoffState
}

export type ActiveHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly backendId: HarnessBackendId
  readonly kind: LiveRuntimeKind
  readonly status: 'active'
  readonly nativeThreadId: NativeThreadId
  readonly handoff: Exclude<HandoffState, { status: 'pending' }>
}

export type ReclaimableHarnessContext = {
  readonly id: HarnessContextId
  readonly sessionId: ProductSessionId
  readonly backendId: HarnessBackendId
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

/** Narrow a persisted context row + backend kind into a validated lifecycle state. */
export function toHarnessContext(
  row: Pick<
    AgentSessionContextRow,
    'id' | 'sessionId' | 'backendId' | 'nativeThreadId' | 'status' | 'handoffCutoffMessageId' | 'handoffStatus'
  >,
  kind: RuntimeKind
): HarnessContext {
  const id = asHarnessContextId(row.id)
  const sessionId = asProductSessionId(row.sessionId)
  const backendId = asHarnessBackendId(row.backendId)
  const nativeThreadId = row.nativeThreadId ? asNativeThreadId(row.nativeThreadId) : null

  if (row.status === 'reclaimable' || kind === 'pi') {
    return {
      id,
      sessionId,
      backendId,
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
      backendId,
      kind,
      status: 'active',
      nativeThreadId,
      handoff
    }
  }

  return {
    id,
    sessionId,
    backendId,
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
}

export interface HistoricalProvenance {
  readonly contextId: HarnessContextId
  readonly kind: RuntimeKind
  readonly status: HarnessContext['status']
}

const executionPlanProof: unique symbol = Symbol('execution-plan')
const checkpointProof: unique symbol = Symbol('context-checkpoint')
const reclaimProof: unique symbol = Symbol('storage-reclaim')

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
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'reject'
      readonly reason: 'local_non_empty_switch' | 'runtime_unavailable'
    }

export type AdmissibleExecutionPlan = Exclude<ExecutionPlan, { kind: 'reject' }>

export interface ResolvedBranchContext {
  readonly context: HarnessContext
  readonly backend: AgentRuntimeBackendRow
  readonly row: AgentSessionContextRow
}

export interface ExecutionTransitionInput {
  readonly target: TargetAgentRuntime
  readonly branchContext: ResolvedBranchContext | undefined
  readonly branchHead: ProductMessageId
  readonly hasVisibleHistory: boolean
  readonly targetLocalProviderId?: string | null
}

/** Pure transition policy deciding reuse vs. fresh-context handoff vs. rejection. */
export function resolveExecutionTransition(input: ExecutionTransitionInput): ExecutionPlan {
  const { target, branchContext, branchHead, hasVisibleHistory, targetLocalProviderId } = input
  const cutoff = hasVisibleHistory ? branchHead : null

  if (!branchContext || branchContext.context.status !== 'active') {
    if (target.kind === 'local' && hasVisibleHistory && branchContext?.context.kind !== 'local') {
      return { [executionPlanProof]: true, kind: 'reject', reason: 'local_non_empty_switch' }
    }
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
    if (target.kind === 'local' && hasVisibleHistory) {
      return { [executionPlanProof]: true, kind: 'reject', reason: 'local_non_empty_switch' }
    }
    if (active.kind === 'local' && hasVisibleHistory) {
      return { [executionPlanProof]: true, kind: 'reject', reason: 'local_non_empty_switch' }
    }
    return {
      [executionPlanProof]: true,
      kind: 'create_fresh',
      target,
      handoffCutoffMessageId: cutoff,
      supersedesPriorSessionContexts: true
    }
  }

  if (
    target.kind === 'local' &&
    targetLocalProviderId &&
    branchContext.backend.localProviderId &&
    targetLocalProviderId !== branchContext.backend.localProviderId
  ) {
    if (hasVisibleHistory) {
      return { [executionPlanProof]: true, kind: 'reject', reason: 'local_non_empty_switch' }
    }
    return {
      [executionPlanProof]: true,
      kind: 'create_fresh',
      target,
      handoffCutoffMessageId: null,
      supersedesPriorSessionContexts: false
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

export interface VerifiedStorageReclaim {
  readonly [reclaimProof]: true
  readonly backendId: HarnessBackendId
  readonly kind: 'pi-durable' | 'claude-code'
  readonly filePath: string
}

/** Mint a storage unlink proof only after shared-claim, live-connection, recovery, and sidecar gates pass. */
export function mintVerifiedStorageReclaim(
  backendId: HarnessBackendId,
  kind: 'pi-durable' | 'claude-code',
  filePath: string
): VerifiedStorageReclaim {
  if (!filePath.trim()) throw new TypeError('Reclaim filePath must not be empty')
  return { [reclaimProof]: true, backendId, kind, filePath }
}

/** Harness-internal metadata forbidden on Product Message stored JSON payloads. */
export type ForbiddenHarnessFields = {
  runtimeHistoryOnly?: never
  runtimeAnchor?: never
  nativeSessionId?: never
  runtimeResumeToken?: never
}

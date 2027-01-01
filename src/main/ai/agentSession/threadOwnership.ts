import { and, eq, inArray, ne } from 'drizzle-orm'

import { application } from '@application'
import type { AgentDurableStoreRow } from '@data/db/schemas/agentDurableStore'
import { agentSessionContextTable, type AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import type { DbOrTx } from '@data/db/types'
import { agentSessionContextService, type BranchContextRow } from '@data/services/AgentSessionContextService'
import { RuntimeForkAnchorSchema, type RuntimeForkAnchor } from '@data/services/agentSessionForkContract'
import { ensureAgentSessionRootTx, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import type { MessageSnapshot } from '@shared/data/types/message'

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

export interface RuntimeIdentity {
  readonly kind: LiveRuntimeKind
  readonly localProviderId?: string | null
  readonly claudeConfigDir?: string | null
}

export interface TargetAgentRuntime extends RuntimeIdentity {
  readonly agentId: string
  readonly agentUpdatedAt: string
}

export type ExecutionPlanTarget = RuntimeIdentity | TargetAgentRuntime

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
      readonly target: ExecutionPlanTarget
      readonly context: ActiveHarnessContext
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'resume_with_delta'
      readonly target: ExecutionPlanTarget
      readonly context: ActiveHarnessContext
      readonly lastSeenMessageId: ProductMessageId
      readonly deltaMessageCount: number
    }
  | {
      readonly [executionPlanProof]: true
      readonly kind: 'create_fresh'
      readonly target: ExecutionPlanTarget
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

export type TurnBranchView =
  | {
      readonly kind: 'settled'
      readonly settledHead: ProductMessageId
      readonly hasVisibleHistory: boolean
      readonly branchContext: ResolvedBranchContext | undefined
    }
  | {
      readonly kind: 'unclaimed_pending'
      readonly pendingAssistantId: ProductMessageId
      readonly pendingUserId: ProductMessageId
      readonly settledHead: ProductMessageId
      readonly hasVisibleHistory: boolean
      readonly branchContext: ResolvedBranchContext | undefined
    }
  | {
      readonly kind: 'reserved_pending'
      readonly pendingAssistantId: ProductMessageId
      readonly pendingUserId: ProductMessageId
      readonly settledHead: ProductMessageId
      readonly hasVisibleHistory: boolean
      readonly branchContext: ResolvedBranchContext
    }

/**
 * Inspect `branchHeadId` into a structured pre-turn view separating the current turn's live
 * context reservation (e.g. an edit-and-resend branch) from pre-turn settled history (`settledHead`).
 */
export function inspectTurnBranchTx(
  tx: DbOrTx,
  sessionId: string,
  branchHeadId: string,
  preferredKind?: RuntimeKind
): TurnBranchView {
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
    const { branchContext, hasVisibleHistory } = resolveBranchOwnershipTx(tx, sessionId, branchHeadId, preferredKind)
    return { kind: 'settled', settledHead: asProductMessageId(branchHeadId), hasVisibleHistory, branchContext }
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
    const { branchContext, hasVisibleHistory } = resolveBranchOwnershipTx(tx, sessionId, branchHeadId, preferredKind)
    return { kind: 'settled', settledHead: asProductMessageId(branchHeadId), hasVisibleHistory, branchContext }
  }
  const settledHeadId = parent.parentId ?? branchHeadId
  const settled = resolveBranchOwnershipTx(tx, sessionId, settledHeadId, preferredKind)
  const stampedContextIds = [...new Set([head.contextId, parent.contextId].filter((id): id is string => id !== null))]
  if (stampedContextIds.length > 0) {
    const rows = tx
      .select()
      .from(agentSessionContextTable)
      .where(
        and(
          eq(agentSessionContextTable.sessionId, sessionId),
          inArray(agentSessionContextTable.id, stampedContextIds),
          ne(agentSessionContextTable.status, 'reclaimable')
        )
      )
      .all()
    const row = [head.contextId, parent.contextId]
      .map((id) => (id ? rows.find((candidate) => candidate.id === id) : undefined))
      .find((candidate): candidate is AgentSessionContextRow => candidate !== undefined)
    if (row) {
      const durableStore = row.durableStoreId
        ? agentSessionContextService.durableStoreTx(tx, row.durableStoreId)
        : undefined
      const reservedContext: ResolvedBranchContext = {
        row,
        context: toHarnessContext(row),
        ...(durableStore ? { durableStore } : {})
      }
      return {
        kind: 'reserved_pending',
        pendingAssistantId: asProductMessageId(branchHeadId),
        pendingUserId: asProductMessageId(head.parentId),
        settledHead: asProductMessageId(settledHeadId),
        hasVisibleHistory: settled.hasVisibleHistory,
        branchContext: reservedContext
      }
    }
  }
  return {
    kind: 'unclaimed_pending',
    pendingAssistantId: asProductMessageId(branchHeadId),
    pendingUserId: asProductMessageId(head.parentId),
    settledHead: asProductMessageId(settledHeadId),
    hasVisibleHistory: settled.hasVisibleHistory,
    branchContext: settled.branchContext
  }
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
  readonly target: ExecutionPlanTarget
  readonly branchContext: ResolvedBranchContext | undefined
  readonly branchHead: ProductMessageId
  readonly hasVisibleHistory: boolean
  readonly unavailableContextId?: HarnessContextId
}

export interface SessionTransitionPlanResult {
  readonly plan: ExecutionPlan
  readonly latestContext?: ResolvedBranchContext
  readonly hasVisibleHistory: boolean
  readonly lastCommittedAgent: MessageSnapshot | null
  readonly preTurnBranchHead: ProductMessageId
}

function toResolvedBranchContext(branchContext: BranchContextRow | undefined): ResolvedBranchContext | undefined {
  if (!branchContext) return undefined
  return {
    ...branchContext,
    context: toHarnessContext(branchContext.row)
  }
}

function matchesTargetRuntime(context: HarnessContext, target: ExecutionPlanTarget): boolean {
  if (context.kind !== target.kind) return false
  if (target.kind === 'local' && (context.localProviderId ?? null) !== (target.localProviderId ?? null)) {
    return false
  }
  if (target.kind === 'claude-code' && (context.configDir ?? null) !== (target.claudeConfigDir ?? null)) {
    return false
  }
  return true
}

/** Plan reuse, resume-with-delta, or fresh-context handoff for the target agent runtime. */
export function planSessionTransitionTx(
  tx: DbOrTx,
  sessionId: string,
  target: ExecutionPlanTarget,
  branchHeadId?: string
): SessionTransitionPlanResult {
  const rawHead = branchHeadId ?? getAgentSessionHead(tx, sessionId) ?? ensureAgentSessionRootTx(tx, sessionId)
  const view = inspectTurnBranchTx(tx, sessionId, rawHead, target.kind)
  const preTurnBranchHead = view.settledHead
  if (
    view.kind === 'reserved_pending' &&
    view.branchContext.context.status === 'active' &&
    !view.branchContext.row.projectionState?.nativePrefixDiverged &&
    matchesTargetRuntime(view.branchContext.context, target)
  ) {
    return {
      plan: { [executionPlanProof]: true, kind: 'reuse', target, context: view.branchContext.context },
      latestContext: view.branchContext,
      hasVisibleHistory: view.hasVisibleHistory,
      lastCommittedAgent: agentSessionContextService.findLastCommittedAgentTx(tx, sessionId, preTurnBranchHead),
      preTurnBranchHead
    }
  }
  if (
    view.kind === 'reserved_pending' &&
    view.branchContext.context.status === 'pending' &&
    !view.branchContext.row.projectionState?.nativePrefixDiverged &&
    matchesTargetRuntime(view.branchContext.context, target)
  ) {
    return {
      plan: {
        [executionPlanProof]: true,
        kind: 'create_fresh',
        target,
        handoffCutoffMessageId: view.hasVisibleHistory ? preTurnBranchHead : null,
        supersedesPriorSessionContexts: false
      },
      latestContext: view.branchContext,
      hasVisibleHistory: view.hasVisibleHistory,
      lastCommittedAgent: agentSessionContextService.findLastCommittedAgentTx(tx, sessionId, preTurnBranchHead),
      preTurnBranchHead
    }
  }
  const resolution = agentSessionContextService.resolveBranchContextsTx(tx, sessionId, preTurnBranchHead, {
    runtimeKind: target.kind,
    localProviderId: target.localProviderId ?? null,
    configDir: target.claudeConfigDir ?? null
  })
  const latestContext = toResolvedBranchContext(resolution.latestContext)
  const matchingActive = toResolvedBranchContext(resolution.matchingActiveContext)
  const activeMatch = matchingActive?.context.status === 'active' ? matchingActive.context : undefined

  let plan: ExecutionPlan
  if (!resolution.hasVisibleHistory) {
    plan =
      activeMatch && !resolution.hasDivergedOutsideBranch
        ? { [executionPlanProof]: true, kind: 'reuse', target, context: activeMatch }
        : {
            [executionPlanProof]: true,
            kind: 'create_fresh',
            target,
            handoffCutoffMessageId: null,
            supersedesPriorSessionContexts: false
          }
  } else if (
    !resolution.targetRetiredByCompaction &&
    latestContext?.context.status === 'active' &&
    matchesTargetRuntime(latestContext.context, target) &&
    !resolution.hasDivergedOutsideBranch
  ) {
    plan = { [executionPlanProof]: true, kind: 'reuse', target, context: latestContext.context }
  } else if (
    activeMatch &&
    !resolution.hasDivergedOutsideBranch &&
    resolution.lastSeenMessageId !== null &&
    resolution.deltaMessageCount > 0
  ) {
    plan = {
      [executionPlanProof]: true,
      kind: 'resume_with_delta',
      target,
      context: activeMatch,
      lastSeenMessageId: asProductMessageId(resolution.lastSeenMessageId),
      deltaMessageCount: resolution.deltaMessageCount
    }
  } else if (activeMatch && !resolution.hasDivergedOutsideBranch && resolution.deltaMessageCount === 0) {
    plan = { [executionPlanProof]: true, kind: 'reuse', target, context: activeMatch }
  } else {
    plan = {
      [executionPlanProof]: true,
      kind: 'create_fresh',
      target,
      handoffCutoffMessageId: preTurnBranchHead,
      supersedesPriorSessionContexts: false
    }
  }

  return {
    plan,
    ...(latestContext ? { latestContext } : {}),
    hasVisibleHistory: resolution.hasVisibleHistory,
    lastCommittedAgent: resolution.lastCommittedAgent,
    preTurnBranchHead
  }
}

export function planSessionTransition(
  sessionId: string,
  target: ExecutionPlanTarget,
  branchHeadId?: string
): SessionTransitionPlanResult {
  return planSessionTransitionTx(application.get('DbService').getDb(), sessionId, target, branchHeadId)
}

export type BranchContextAllocation =
  | { readonly kind: 'reuse'; readonly context: AgentSessionContextRow; readonly detached?: AgentSessionContextRow }
  | {
      readonly kind: 'create_fresh'
      readonly cutoffMessageId: ProductMessageId | null
      readonly preTurnBranchHead: ProductMessageId
      readonly hasVisibleHistory: boolean
      readonly branchContext?: ResolvedBranchContext
      readonly latestContext?: ResolvedBranchContext
      readonly detached?: AgentSessionContextRow
    }

/** Resolve whether a runtime driver should reuse a healthy branch/session context or allocate a fresh one. */
export function resolveBranchContextAllocationTx(
  tx: DbOrTx,
  sessionId: string,
  target: ExecutionPlanTarget,
  branchHeadId: string,
  options?: {
    replaceContextId?: string
    /** Skip reusing this context on the current branch without detaching it (preserves sibling branches). */
    excludeContextId?: string
    canReuse?: (row: AgentSessionContextRow) => boolean
  }
): BranchContextAllocation {
  const view = inspectTurnBranchTx(tx, sessionId, branchHeadId, target.kind)
  const existing = view.branchContext?.row
  let detached: AgentSessionContextRow | undefined
  if (existing) {
    if (existing.id === options?.replaceContextId) {
      detached = agentSessionContextService.detachBranchTx(tx, existing.id)
      return {
        kind: 'create_fresh',
        cutoffMessageId: view.hasVisibleHistory ? view.settledHead : null,
        preTurnBranchHead: view.settledHead,
        hasVisibleHistory: view.hasVisibleHistory,
        branchContext: view.branchContext,
        detached
      }
    } else if (existing.id === options?.excludeContextId) {
      return {
        kind: 'create_fresh',
        cutoffMessageId: view.hasVisibleHistory ? view.settledHead : null,
        preTurnBranchHead: view.settledHead,
        hasVisibleHistory: view.hasVisibleHistory,
        branchContext: view.branchContext
      }
    } else if (
      existing.status !== 'reclaimable' &&
      !existing.projectionState?.nativePrefixDiverged &&
      matchesTargetRuntime(toHarnessContext(existing), target) &&
      (view.kind === 'reserved_pending' ||
        existing.status === 'pending' ||
        !agentSessionContextService.isContextRetiredByManualCompactionTx(
          tx,
          sessionId,
          view.settledHead,
          existing.id
        )) &&
      (!options?.canReuse || options.canReuse(existing))
    ) {
      return { kind: 'reuse', context: existing }
    }
  }

  const transition = planSessionTransitionTx(tx, sessionId, target, view.settledHead)
  if (
    (transition.plan.kind === 'reuse' || transition.plan.kind === 'resume_with_delta') &&
    transition.plan.context.id === options?.replaceContextId
  ) {
    detached = agentSessionContextService.detachBranchTx(tx, options.replaceContextId)
    return {
      kind: 'create_fresh',
      cutoffMessageId: view.hasVisibleHistory ? view.settledHead : null,
      preTurnBranchHead: view.settledHead,
      hasVisibleHistory: view.hasVisibleHistory,
      ...(view.branchContext ? { branchContext: view.branchContext } : {}),
      ...(transition.latestContext ? { latestContext: transition.latestContext } : {}),
      detached
    }
  }
  if (
    (transition.plan.kind === 'reuse' || transition.plan.kind === 'resume_with_delta') &&
    transition.plan.context.id === options?.excludeContextId
  ) {
    return {
      kind: 'create_fresh',
      cutoffMessageId: view.hasVisibleHistory ? view.settledHead : null,
      preTurnBranchHead: view.settledHead,
      hasVisibleHistory: view.hasVisibleHistory,
      ...(view.branchContext ? { branchContext: view.branchContext } : {}),
      ...(transition.latestContext ? { latestContext: transition.latestContext } : {})
    }
  }
  if (transition.plan.kind === 'reuse' || transition.plan.kind === 'resume_with_delta') {
    const matched = agentSessionContextService.contextTx(tx, transition.plan.context.id)
    if (!options?.canReuse || options.canReuse(matched)) {
      return {
        kind: 'reuse',
        context: matched,
        ...(detached ? { detached } : {})
      }
    }
  }

  return {
    kind: 'create_fresh',
    cutoffMessageId: transition.plan.kind === 'create_fresh' ? transition.plan.handoffCutoffMessageId : null,
    preTurnBranchHead: transition.preTurnBranchHead,
    hasVisibleHistory: transition.hasVisibleHistory,
    ...(view.branchContext ? { branchContext: view.branchContext } : {}),
    ...(transition.latestContext ? { latestContext: transition.latestContext } : {}),
    ...(detached ? { detached } : {})
  }
}

/** Pure transition policy deciding reuse vs. fresh-context handoff across all runtimes. */
export function resolveExecutionTransition(input: ExecutionTransitionInput): ExecutionPlan {
  const { target, branchContext, branchHead, hasVisibleHistory, unavailableContextId } = input
  const cutoff = hasVisibleHistory ? branchHead : null

  if (
    !branchContext ||
    branchContext.context.status !== 'active' ||
    (unavailableContextId !== undefined && branchContext.context.id === unavailableContextId)
  ) {
    return {
      [executionPlanProof]: true,
      kind: 'create_fresh',
      target,
      handoffCutoffMessageId: cutoff,
      supersedesPriorSessionContexts: false
    }
  }

  const active = branchContext.context
  if (!matchesTargetRuntime(active, target)) {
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

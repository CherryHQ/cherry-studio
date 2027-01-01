import { isDeepStrictEqual } from 'node:util'

import { isDataUIPart, isToolUIPart, type UIMessageChunk } from 'ai'
import { omit } from 'es-toolkit'

import { applyRuntimePartEdit, partEdits, type LivePartInput, type RuntimePartEdit } from '@cherrystudio/agent-runtime'
import type { RootProjectionCheckpoint } from '@data/services/AgentSessionContextService'
import type { AgentControlChunk, AgentRuntimeEvent } from '@main/ai/runtime/types'
import {
  type AgentPartChange,
  dropEmptyContentParts,
  type ExecutionPart,
  finalizeInterruptedParts,
  stripTransientStatusParts
} from '@main/ai/streamManager'
import { orderAgentTimelineParts } from '@main/utils/agentTimelineOrder'
import { asMessagePartId, MessagePartBody, type MessagePartId, newMessagePartId } from '@main/utils/MessagePartBody'
import { SYNTHETIC_TASK_PLAN_DATA_ID } from '@main/utils/taskPlanProjection'
import type { LocalAgentPlanEntry } from '@shared/ai/localAgent'
import { updatedPartValue } from '@shared/ai/messageProjection'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { AgentTaskEventPartData } from '@shared/data/types/uiParts'

declare const AgentReplyIdBrand: unique symbol
declare const NativeSourceIdBrand: unique symbol
declare const ToolCallIdBrand: unique symbol

export type AgentReplyId = string & { readonly [AgentReplyIdBrand]: never }
export type NativeSourceId = string & { readonly [NativeSourceIdBrand]: never }
export type ToolCallId = string & { readonly [ToolCallIdBrand]: never }

export function asAgentReplyId(id: string): AgentReplyId {
  return id as AgentReplyId
}

export function asNativeSourceId(id: string): NativeSourceId {
  return id as NativeSourceId
}

export function asToolCallId(id: string): ToolCallId {
  return id as ToolCallId
}

export type Part = CherryUIMessage['parts'][number]

function isReasoningRefreshWithoutTiming(before: Part | undefined, incoming: Part): boolean {
  if (
    before?.type !== 'reasoning' ||
    incoming.type !== 'reasoning' ||
    before.text !== incoming.text ||
    before.state !== incoming.state
  )
    return false
  const { cherry: priorCherry, ...priorMetadata } = before.providerMetadata ?? {}
  const { cherry: incomingCherry, ...incomingMetadata } = incoming.providerMetadata ?? {}
  if (incomingCherry?.startedAt !== undefined || incomingCherry?.thinkingMs !== undefined) return false
  const { startedAt, thinkingMs, ...otherCherry } = priorCherry ?? {}
  return (
    (startedAt !== undefined || thinkingMs !== undefined) &&
    isDeepStrictEqual(otherCherry, incomingCherry ?? {}) &&
    isDeepStrictEqual(priorMetadata, incomingMetadata)
  )
}

export type HostDataPart = Extract<Part, { type: `data-${string}` }>
export type PartIdentity = { readonly partId: MessagePartId; readonly pos: number | null }
export type AdmittedPartIdentity = { readonly partId: MessagePartId; readonly pos: number }
export type AcceptedRootPart<P extends AgentPartChange = AgentPartChange> = {
  messageId: string
  patch: P
  completed?: ExecutionPart
}
export type PartFacts = { type: string; toolCallId?: ToolCallId; dataId?: string }
export type StoredPartFactRow = {
  partId: string
  pos: number | null
  type: string
  toolCallId: string | null
  dataId: string | null
  state: string | null
  approvalId: string | null
  approved: 0 | 1 | null
  approvalReason: string | null
  taskToolUseId: string | null
  taskStatus: string | null
}
export type ArchivedSourceRange = RootProjectionCheckpoint['root']['sources'][string]
export type ToolApprovalDecision = { readonly id: string; readonly approved: boolean; readonly reason?: string }
export type TimelineClock = { lastPos: number }

type PartOwner =
  | { readonly kind: 'source'; readonly sourceId: NativeSourceId }
  | { readonly kind: 'pending-tool'; readonly toolCallId: ToolCallId }
  | { readonly kind: 'extra' }

type PartSlot = {
  readonly partId: MessagePartId
  readonly pos: number | null
  owner: PartOwner
  value: { kind: 'live'; payload: Part } | { kind: 'stored'; facts: PartFacts }
}

type PendingToolEntry = {
  partId?: MessagePartId
  input?: Extract<UIMessageChunk, { type: 'tool-input-available' }>
}

type PendingApprovalEntry = {
  readonly approvalId: string
  readonly toolCallId: ToolCallId
  partId?: MessagePartId
  input?: Extract<UIMessageChunk, { type: 'tool-input-available' }>
}

const TERMINAL_TOOL_STATES: ReadonlySet<string> = new Set(['output-available', 'output-error', 'output-denied'])

export function partFacts(part: Part): PartFacts {
  return {
    type: part.type,
    ...(isToolUIPart(part) && { toolCallId: asToolCallId(part.toolCallId) }),
    ...(isDataUIPart(part) && part.id !== undefined && { dataId: part.id })
  }
}

export function sourcePartFacts({ value }: Pick<PartSlot, 'value'>): PartFacts {
  return value.kind === 'live' ? partFacts(value.payload) : value.facts
}

/** A part reaches its own semantic completion independently of the reply that contains it. */
export function isPartDone(part: Part): boolean {
  if (part.type === 'text' || part.type === 'reasoning') return part.state !== 'streaming' && part.text.trim() !== ''
  if (isToolUIPart(part))
    return TERMINAL_TOOL_STATES.has(part.state) && !(part.state === 'output-available' && part.preliminary)
  if (part.type === 'data-compaction-anchor') return part.data.status === 'done'
  if (part.type === 'data-agent-task-event') return part.data.status !== 'in_progress'
  return part.type !== 'data-retry' && part.type !== 'data-runtime-status'
}

/**
 * Single-reply projection ledger.
 * Owns one `slots` map keyed by `MessagePartId` with mutually exclusive `PartOwner`,
 * ensuring a part ID can never belong to two sources, an extra and a source, or another reply.
 */
export class ReplyLedger {
  private readonly slots = new Map<MessagePartId, PartSlot>()
  private readonly sourceOrder: NativeSourceId[] = []
  private readonly sourceSlots = new Map<NativeSourceId, (MessagePartId | null)[]>()
  private readonly extraOrder: MessagePartId[] = []
  private readonly pendingTools = new Map<ToolCallId, PendingToolEntry>()
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>()
  private readonly approvals = new Map<MessagePartId, ToolApprovalDecision>()
  private readonly retiredApprovals = new Set<MessagePartId>()
  private readonly pendingDecisions = new Map<ToolCallId, ToolApprovalDecision>()
  private touchedByControl = false

  constructor(
    readonly messageId: AgentReplyId,
    private readonly timeline: TimelineClock,
    private readonly committedValues: WeakSet<Part>
  ) {}

  static restore(
    messageId: AgentReplyId,
    storedFacts: readonly StoredPartFactRow[],
    archivedSources: readonly (readonly [NativeSourceId, ArchivedSourceRange])[],
    deferredApprovals: ReadonlyMap<ToolCallId, ToolApprovalDecision>,
    timeline: TimelineClock,
    committedValues: WeakSet<Part>
  ): ReplyLedger {
    const ledger = new ReplyLedger(messageId, timeline, committedValues)
    const latestToolPartId = new Map<ToolCallId, MessagePartId>()
    const pendingRetire = new Set<ToolCallId>()
    const body: PartSlot[] = []

    for (const part of storedFacts) {
      const partId = asMessagePartId(part.partId)
      const toolCallId = part.toolCallId ? asToolCallId(part.toolCallId) : undefined
      if (
        part.taskToolUseId &&
        (part.taskStatus === 'completed' || part.taskStatus === 'stopped' || part.taskStatus === 'error')
      ) {
        const taskToolId = asToolCallId(part.taskToolUseId)
        pendingRetire.add(taskToolId)
        const prevPartId = latestToolPartId.get(taskToolId)
        if (prevPartId) {
          ledger.retiredApprovals.add(prevPartId)
          for (const [approvalId, pending] of ledger.pendingApprovals) {
            if (pending.partId === prevPartId) ledger.pendingApprovals.delete(approvalId)
          }
        }
      }
      const slot: PartSlot = {
        partId,
        pos: part.pos,
        owner: { kind: 'extra' },
        value: {
          kind: 'stored',
          facts: {
            type: part.type,
            ...(toolCallId !== undefined && { toolCallId }),
            ...(part.dataId !== null && { dataId: part.dataId })
          }
        }
      }
      ledger.slots.set(partId, slot)
      body.push(slot)

      if (toolCallId !== undefined) {
        latestToolPartId.set(toolCallId, partId)
        if (part.state === 'approval-requested') {
          pendingRetire.delete(toolCallId)
          ledger.retiredApprovals.delete(partId)
          if (part.approvalId && part.approved === null && !deferredApprovals.has(toolCallId)) {
            ledger.pendingApprovals.set(part.approvalId, { approvalId: part.approvalId, toolCallId, partId })
          }
        } else if (pendingRetire.has(toolCallId)) {
          ledger.retiredApprovals.add(partId)
        }
        if (part.approvalId && part.approved !== null) {
          ledger.approvals.set(partId, {
            id: part.approvalId,
            approved: part.approved === 1,
            ...(part.approvalReason && { reason: part.approvalReason })
          })
        }
        const deferred = deferredApprovals.get(toolCallId)
        if (deferred) {
          ledger.approvals.set(partId, deferred)
          for (const [approvalId, pending] of ledger.pendingApprovals) {
            if (pending.partId === partId || approvalId === deferred.id) ledger.pendingApprovals.delete(approvalId)
          }
        }
      }
    }

    const byId = new Map(body.map((slot) => [slot.partId, slot]))
    const claimed = new Set<MessagePartId>()

    for (const [sourceId, range] of archivedSources) {
      const candidates: (PartSlot | undefined)[] =
        'partIds' in range
          ? range.partIds.map((rawId) => byId.get(asMessagePartId(rawId)))
          : body.slice(range.offset, range.offset + range.count)

      const ids: (MessagePartId | null)[] = []
      for (const slot of candidates) {
        if (!slot || claimed.has(slot.partId)) {
          ids.push(null)
          continue
        }
        claimed.add(slot.partId)
        slot.owner = { kind: 'source', sourceId }
        ids.push(slot.partId)
      }
      ledger.sourceOrder.push(sourceId)
      ledger.sourceSlots.set(sourceId, ids)
    }

    for (const slot of body) {
      if (!claimed.has(slot.partId)) {
        slot.owner = { kind: 'extra' }
        ledger.extraOrder.push(slot.partId)
      }
    }

    return ledger
  }

  private newIdentity(): AdmittedPartIdentity {
    return { partId: newMessagePartId(), pos: ++this.timeline.lastPos }
  }

  private allocateSlot(owner: PartOwner, payload: Part, identity = this.newIdentity()): PartSlot {
    const slot: PartSlot = {
      partId: identity.partId,
      pos: identity.pos,
      owner,
      value: { kind: 'live', payload }
    }
    this.slots.set(slot.partId, slot)
    if (owner.kind === 'extra') this.extraOrder.push(slot.partId)
    return slot
  }

  /** Atomically transfers an existing slot to a new owner, preserving unanswered approvals across handoffs. */
  private transferOwner(partId: MessagePartId, nextOwner: PartOwner): PartSlot {
    const slot = this.slots.get(partId)
    if (!slot) throw new Error(`Unknown partId "${partId}" in reply "${this.messageId}"`)
    const prevOwner = slot.owner
    if (prevOwner.kind === 'extra' && nextOwner.kind !== 'extra') {
      this.removeFromExtraOrder(partId)
    } else if (prevOwner.kind === 'pending-tool') {
      const pending = this.pendingTools.get(prevOwner.toolCallId)
      if (pending?.partId === partId) this.pendingTools.delete(prevOwner.toolCallId)
      this.bindPendingApprovalsToSlot(partId, prevOwner.toolCallId)
    } else if (
      prevOwner.kind === 'source' &&
      (nextOwner.kind !== 'source' || prevOwner.sourceId !== nextOwner.sourceId)
    ) {
      const ids = this.sourceSlots.get(prevOwner.sourceId)
      if (ids) {
        this.sourceSlots.set(
          prevOwner.sourceId,
          ids.map((id) => (id === partId ? null : id))
        )
      }
    }
    if (nextOwner.kind === 'extra' && prevOwner.kind !== 'extra') {
      this.extraOrder.push(partId)
    }
    slot.owner = nextOwner
    return slot
  }

  private bindPendingApprovalsToSlot(partId: MessagePartId, toolCallId: ToolCallId): void {
    for (const entry of this.pendingApprovals.values()) {
      if (entry.toolCallId === toolCallId && entry.partId === undefined) {
        entry.partId = partId
      }
    }
  }

  private findPendingApproval(toolCallId: ToolCallId, partId?: MessagePartId): PendingApprovalEntry | undefined {
    let byTool: PendingApprovalEntry | undefined
    for (const entry of this.pendingApprovals.values()) {
      if (partId !== undefined && entry.partId === partId) return entry
      if (entry.toolCallId === toolCallId && entry.partId === undefined) byTool = entry
    }
    return byTool
  }

  private findPendingApprovalForSlot(partId: MessagePartId, toolCallId?: ToolCallId): PendingApprovalEntry | undefined {
    for (const entry of this.pendingApprovals.values()) {
      if (entry.partId === partId) return entry
    }
    if (toolCallId === undefined) return undefined
    let byTool: PendingApprovalEntry | undefined
    for (const entry of this.pendingApprovals.values()) {
      if (entry.toolCallId === toolCallId && entry.partId === undefined) byTool = entry
    }
    return byTool
  }

  private removeFromExtraOrder(partId: MessagePartId): void {
    const index = this.extraOrder.indexOf(partId)
    if (index >= 0) this.extraOrder.splice(index, 1)
  }

  private deleteSlot(partId: MessagePartId): void {
    const slot = this.slots.get(partId)
    if (!slot) return
    if (slot.owner.kind === 'extra') this.removeFromExtraOrder(partId)
    else if (slot.owner.kind === 'pending-tool') {
      const pending = this.pendingTools.get(slot.owner.toolCallId)
      if (pending?.partId === partId) this.pendingTools.delete(slot.owner.toolCallId)
    }
    this.slots.delete(partId)
  }

  private findTransferableToolSlot(toolCallId: ToolCallId): PartSlot | undefined {
    const pendingPartId = this.pendingTools.get(toolCallId)?.partId
    if (pendingPartId) {
      const pendingSlot = this.slots.get(pendingPartId)
      if (pendingSlot && pendingSlot.owner.kind !== 'source') return pendingSlot
    }
    for (const partId of this.extraOrder) {
      const slot = this.slots.get(partId)
      if (slot && sourcePartFacts(slot).toolCallId === toolCallId) return slot
    }
    return undefined
  }

  private clearSupersededToolExtrasAndPending(toolCallId: ToolCallId, state?: string, partId?: MessagePartId): void {
    if (state?.startsWith('output-')) {
      const pending = this.pendingTools.get(toolCallId)
      if (pending) {
        this.pendingTools.delete(toolCallId)
        if (pending.partId) {
          const pendingSlot = this.slots.get(pending.partId)
          if (pendingSlot?.owner.kind === 'pending-tool') this.slots.delete(pending.partId)
        }
      }
      for (const [approvalId, entry] of this.pendingApprovals) {
        if (
          (partId !== undefined && entry.partId === partId) ||
          (entry.toolCallId === toolCallId && entry.partId === undefined)
        ) {
          this.pendingApprovals.delete(approvalId)
        }
      }
    }
    for (const extraId of [...this.extraOrder]) {
      const slot = this.slots.get(extraId)
      if (slot && sourcePartFacts(slot).toolCallId === toolCallId) {
        this.deleteSlot(extraId)
      }
    }
  }

  private bindPendingDecisionToSlot(partId: MessagePartId, toolCallId: ToolCallId): void {
    const pendingDecision = this.pendingDecisions.get(toolCallId)
    if (pendingDecision && !this.approvals.has(partId)) {
      this.approvals.set(partId, pendingDecision)
      this.pendingDecisions.delete(toolCallId)
    }
  }

  private findApprovalForToolPart(
    partId: MessagePartId | undefined,
    toolCallId: ToolCallId
  ): ToolApprovalDecision | undefined {
    if (partId) {
      const byPart = this.approvals.get(partId)
      if (byPart) return byPart
    }
    return this.pendingDecisions.get(toolCallId)
  }

  hasEntries(): boolean {
    return (
      this.sourceOrder.length > 0 ||
      this.extraOrder.length > 0 ||
      this.pendingTools.size > 0 ||
      this.pendingApprovals.size > 0 ||
      this.touchedByControl
    )
  }

  hasSource(sourceId: NativeSourceId): boolean {
    return this.sourceSlots.has(sourceId)
  }

  sourcePartIds(sourceId: NativeSourceId): readonly MessagePartId[] | undefined {
    return this.sourceSlots.get(sourceId)?.filter((id): id is MessagePartId => id !== null)
  }

  checkpointSources(): Record<string, ArchivedSourceRange> {
    const result: Record<string, ArchivedSourceRange> = {}
    for (const sourceId of this.sourceOrder) {
      const ids = this.sourceSlots.get(sourceId)
      if (ids) {
        result[sourceId] = {
          messageId: this.messageId,
          partIds: ids.filter((id): id is MessagePartId => id !== null)
        }
      }
    }
    return result
  }

  reconcileSource(
    sourceId: NativeSourceId,
    parts: readonly Part[],
    readStored: (slot: PartSlot) => Part | undefined
  ): boolean {
    const previousIds = this.sourceSlots.get(sourceId)
    const previousSlots = (previousIds ?? []).map((id) => (id ? this.slots.get(id) : undefined))
    const replaced = !previousIds
    if (replaced) this.sourceOrder.push(sourceId)
    return this.reconcileSlots(sourceId, previousSlots, parts, readStored) || replaced
  }

  mergeSources(
    oldIds: readonly NativeSourceId[],
    nextId: NativeSourceId,
    parts: readonly Part[],
    readStored: (slot: PartSlot) => Part | undefined
  ): boolean {
    const mergeSet = new Set<NativeSourceId>([...oldIds, nextId])
    const seen = new Set<MessagePartId>()
    const previousSlots: PartSlot[] = []
    for (const id of this.sourceOrder) {
      if (!mergeSet.has(id)) continue
      for (const pid of this.sourceSlots.get(id) ?? []) {
        if (!pid || seen.has(pid)) continue
        const slot = this.slots.get(pid)
        if (slot) {
          seen.add(pid)
          previousSlots.push(slot)
        }
      }
    }
    let inserted = false
    const nextOrder: NativeSourceId[] = []
    for (const id of this.sourceOrder) {
      if (!mergeSet.has(id)) {
        nextOrder.push(id)
      } else if (!inserted) {
        nextOrder.push(nextId)
        inserted = true
      }
    }
    if (!inserted) nextOrder.push(nextId)
    this.sourceOrder.length = 0
    this.sourceOrder.push(...nextOrder)
    for (const id of mergeSet) this.sourceSlots.delete(id)
    for (const slot of previousSlots) slot.owner = { kind: 'source', sourceId: nextId }
    this.sourceSlots.set(
      nextId,
      previousSlots.map((slot) => slot.partId)
    )
    this.reconcileSlots(nextId, previousSlots, parts, readStored)
    return true
  }

  renameSource(oldId: NativeSourceId, replacementId: NativeSourceId): void {
    const ids = this.sourceSlots.get(oldId)
    if (!ids) return
    const index = this.sourceOrder.indexOf(oldId)
    if (index >= 0) this.sourceOrder[index] = replacementId
    this.sourceSlots.delete(oldId)
    this.sourceSlots.set(replacementId, ids)
    for (const partId of ids) {
      if (!partId) continue
      const slot = this.slots.get(partId)
      if (slot) slot.owner = { kind: 'source', sourceId: replacementId }
    }
  }

  private releaseSlotOrKeepUnansweredApproval(partId: MessagePartId): void {
    const slot = this.slots.get(partId)
    const toolCallId = slot ? sourcePartFacts(slot).toolCallId : undefined
    const pendingApproval = slot ? this.findPendingApprovalForSlot(partId, toolCallId) : undefined
    if (slot && pendingApproval && !this.approvals.has(partId) && !this.retiredApprovals.has(partId)) {
      // Keep unanswered approvals alive in a pending-tool slot even after the native source is retracted or shrunk.
      slot.owner = { kind: 'pending-tool', toolCallId: pendingApproval.toolCallId }
      pendingApproval.partId = partId
      const existingPending = this.pendingTools.get(pendingApproval.toolCallId)
      const input = pendingApproval.input ?? existingPending?.input
      this.pendingTools.set(pendingApproval.toolCallId, { partId, ...(input && { input }) })
      return
    }
    this.slots.delete(partId)
  }

  removeSource(sourceId: NativeSourceId): boolean {
    const ids = this.sourceSlots.get(sourceId)
    if (!ids) return false
    const index = this.sourceOrder.indexOf(sourceId)
    if (index >= 0) this.sourceOrder.splice(index, 1)
    this.sourceSlots.delete(sourceId)
    for (const partId of ids) {
      if (!partId) continue
      this.releaseSlotOrKeepUnansweredApproval(partId)
    }
    return true
  }

  private reconcileSlots(
    sourceId: NativeSourceId,
    previousSlots: readonly (PartSlot | undefined)[],
    parts: readonly Part[],
    readStored: (slot: PartSlot) => Part | undefined
  ): boolean {
    let dataQueues: Map<string, PartSlot[]> | undefined
    let toolQueues: Map<ToolCallId, PartSlot[]> | undefined
    const previousById = new Map(previousSlots.flatMap((slot) => (slot ? [[slot.partId, slot] as const] : [])))
    const claimedInCall = new Set<MessagePartId>()
    let mutated = previousSlots.length !== parts.length

    const popUnclaimed = (queue: PartSlot[] | undefined): PartSlot | undefined => {
      while (queue?.length) {
        const candidate = queue.shift()!
        if (!claimedInCall.has(candidate.partId)) return candidate
      }
      return undefined
    }

    const nextSlots: PartSlot[] = parts.map((part, index) => {
      let matched: PartSlot | undefined
      if (isToolUIPart(part)) {
        if (!toolQueues) {
          toolQueues = new Map()
          for (const slot of previousSlots) {
            if (!slot) continue
            const { toolCallId } = sourcePartFacts(slot)
            if (toolCallId !== undefined) {
              const queue = toolQueues.get(toolCallId) ?? []
              queue.push(slot)
              toolQueues.set(toolCallId, queue)
            }
          }
        }
        matched = popUnclaimed(toolQueues.get(asToolCallId(part.toolCallId)))
        if (!matched) {
          const transferable = this.findTransferableToolSlot(asToolCallId(part.toolCallId))
          if (transferable && !claimedInCall.has(transferable.partId)) {
            matched = this.transferOwner(transferable.partId, { kind: 'source', sourceId })
          }
        }
      } else if (isDataUIPart(part) && part.id !== undefined) {
        if (!dataQueues) {
          dataQueues = new Map()
          for (const slot of previousSlots) {
            if (!slot) continue
            const { type, dataId } = sourcePartFacts(slot)
            if (dataId !== undefined) {
              const key = JSON.stringify([type, dataId])
              const queue = dataQueues.get(key) ?? []
              queue.push(slot)
              dataQueues.set(key, queue)
            }
          }
        }
        matched = popUnclaimed(dataQueues.get(JSON.stringify([part.type, part.id])))
      } else {
        const before = previousSlots[index]
        const facts = before && sourcePartFacts(before)
        if (
          before &&
          !claimedInCall.has(before.partId) &&
          facts?.type === part.type &&
          !facts.toolCallId &&
          facts.dataId === undefined
        ) {
          matched = before
        }
      }

      if (matched) {
        claimedInCall.add(matched.partId)
        if (isToolUIPart(part)) {
          const toolCallId = asToolCallId(part.toolCallId)
          this.bindPendingDecisionToSlot(matched.partId, toolCallId)
          if (!TERMINAL_TOOL_STATES.has(part.state)) this.bindPendingApprovalsToSlot(matched.partId, toolCallId)
        }
        if (previousById.has(matched.partId)) {
          const before = readStored(matched)
          if (
            before === part ||
            (matched.value.kind === 'stored' && isDeepStrictEqual(before, part)) ||
            isReasoningRefreshWithoutTiming(before, part)
          ) {
            matched.owner = { kind: 'source', sourceId }
            return matched
          }
        }
        matched.owner = { kind: 'source', sourceId }
        matched.value = { kind: 'live', payload: part }
        mutated = true
        return matched
      }

      const fresh = this.allocateSlot({ kind: 'source', sourceId }, part)
      claimedInCall.add(fresh.partId)
      if (isToolUIPart(part)) {
        const toolCallId = asToolCallId(part.toolCallId)
        this.bindPendingDecisionToSlot(fresh.partId, toolCallId)
        if (!TERMINAL_TOOL_STATES.has(part.state)) this.bindPendingApprovalsToSlot(fresh.partId, toolCallId)
      }
      mutated = true
      return fresh
    })

    for (const old of previousSlots) {
      if (old && !claimedInCall.has(old.partId)) this.releaseSlotOrKeepUnansweredApproval(old.partId)
    }

    this.sourceSlots.set(
      sourceId,
      nextSlots.map((slot) => slot.partId)
    )

    nextSlots.forEach((slot, index) => {
      const part = parts[index]
      if (!isToolUIPart(part)) return
      this.clearSupersededToolExtrasAndPending(asToolCallId(part.toolCallId), part.state, slot.partId)
    })

    return mutated || nextSlots.some((slot, index) => slot !== previousSlots[index])
  }

  applyTerminalDelta(
    sourceId: NativeSourceId,
    event: Extract<AgentRuntimeEvent, { type: 'local-tool-terminal' }>
  ): AcceptedRootPart[] {
    const ids = this.sourceSlots.get(sourceId)
    const partId = ids?.[event.part]
    const slot = partId ? this.slots.get(partId) : undefined
    if (!slot || slot.value.kind !== 'live') return []
    const terminalPatch = { type: 'part-tool-terminal' as const, partId: slot.partId, delta: event.delta }
    const part = updatedPartValue(slot.value.payload, terminalPatch)
    if (part?.type !== 'dynamic-tool') return []
    slot.value.payload = part
    return [
      {
        messageId: this.messageId,
        patch: {
          type: 'part-put',
          archiveMessageId: this.messageId,
          partId: slot.partId,
          part,
          terminalPatch
        }
      }
    ]
  }

  applyLiveEdit(
    sourceId: NativeSourceId,
    event: LivePartInput,
    readSingleStored: (partId: MessagePartId) => Part | undefined
  ): AcceptedRootPart[] {
    const ids = this.sourceSlots.get(sourceId)
    if (!ids) return []
    const edits = partEdits(event)
    const staged = new Map<number, Part>()
    const changes: { edit: RuntimePartEdit; part: Part }[] = []
    let length = ids.length

    for (const edit of edits) {
      if (
        edit.type === 'put' &&
        edit.value.type === 'dynamic-tool' &&
        (edit.value.state === 'output-error' || edit.value.state === 'output-available')
      ) {
        const toolCallId = asToolCallId(edit.value.toolCallId)
        const existingId = ids[edit.part] ?? undefined
        const candidateId = existingId ?? this.findTransferableToolSlot(toolCallId)?.partId
        if (this.findApprovalForToolPart(candidateId, toolCallId)?.approved === false) continue
      }
      const index = edit.part
      if (!Number.isSafeInteger(index) || index < 0 || index > length) return []
      const existingId = ids[index]
      if (index < ids.length && existingId === null) return []
      const slot = existingId ? this.slots.get(existingId) : undefined
      if (slot?.value.kind === 'stored' && edit.type !== 'put' && edit.type !== 'correct') return []
      const current =
        staged.get(index) ?? (slot && (slot.value.kind === 'live' ? slot.value.payload : readSingleStored(slot.partId)))
      const part = applyRuntimePartEdit(current, edit) as Part | undefined
      if (!part) return []
      staged.set(index, part)
      changes.push({ edit, part })
      if (index === length) length++
    }

    return changes.map(({ edit, part }) => {
      const existingId = ids[edit.part]
      let slot = existingId ? this.slots.get(existingId) : undefined
      let placement: { messageId: string; pos: number } | undefined

      if (!slot && isToolUIPart(part)) {
        const transferable = this.findTransferableToolSlot(asToolCallId(part.toolCallId))
        if (transferable) {
          slot = this.transferOwner(transferable.partId, { kind: 'source', sourceId })
        }
      }

      if (!slot) {
        slot = this.allocateSlot({ kind: 'source', sourceId }, part)
        placement = { messageId: this.messageId, pos: slot.pos! }
      }

      if (isToolUIPart(part)) {
        const toolCallId = asToolCallId(part.toolCallId)
        this.bindPendingDecisionToSlot(slot.partId, toolCallId)
        if (!TERMINAL_TOOL_STATES.has(part.state)) this.bindPendingApprovalsToSlot(slot.partId, toolCallId)
      }

      const partId = slot.partId
      let patch: AgentPartChange
      switch (edit.type) {
        case 'open':
          if (!placement) throw new Error('Cannot open an existing part')
          patch = {
            type: 'part-open',
            ...placement,
            partId,
            kind: edit.kind,
            ...(edit.providerMetadata && { providerMetadata: edit.providerMetadata })
          }
          break
        case 'append':
          patch = { type: 'part-append', partId, text: edit.text }
          break
        case 'finish':
          patch = {
            type: 'part-finish',
            partId,
            ...(edit.providerMetadata && { providerMetadata: edit.providerMetadata })
          }
          break
        case 'correct':
          if (part.type !== 'text' && part.type !== 'reasoning') throw new Error('Invalid text correction')
          patch = { type: 'part-correct', partId, part }
          break
        case 'put': {
          const value = this.decorate(part, partId)
          if (value.type === 'text' || value.type === 'reasoning') throw new Error('Invalid non-text part')
          if (isToolUIPart(value)) {
            this.clearSupersededToolExtrasAndPending(asToolCallId(value.toolCallId), value.state, partId)
          }
          patch = {
            archiveMessageId: this.messageId,
            partId,
            part: value,
            ...(placement ? { type: 'part-add', placement } : { type: 'part-put' })
          }
          break
        }
      }

      slot.value = { kind: 'live', payload: part }
      ids[edit.part] = partId

      const completed = isPartDone(part)
        ? {
            partId,
            pos: slot.pos,
            payload: patch.type === 'part-add' || patch.type === 'part-put' ? patch.part : part
          }
        : undefined
      return { messageId: this.messageId, patch, completed }
    })
  }

  control(
    chunk: Exclude<AgentControlChunk, { type: 'start' | 'message-metadata' | 'transient' }>,
    readSingleStored: (partId: MessagePartId) => Part | undefined
  ): 'reconcile' | AcceptedRootPart | false {
    this.touchedByControl = true
    if (chunk.type === 'tool-input-available' || chunk.type === 'tool-approval-request') {
      const toolCallId = asToolCallId(chunk.toolCallId)
      const pending = this.pendingTools.get(toolCallId) ?? {}

      if (chunk.type === 'tool-approval-request') {
        for (const extraId of this.extraOrder) {
          const slot = this.slots.get(extraId)
          if (!slot || sourcePartFacts(slot).toolCallId !== toolCallId) continue
          const existingApproval = this.approvals.get(extraId)
          if (existingApproval && existingApproval.id !== chunk.approvalId) this.approvals.delete(extraId)
          this.retiredApprovals.delete(extraId)
          const part = slot.value.kind === 'live' ? slot.value.payload : readSingleStored(extraId)
          if (
            !part ||
            !isToolUIPart(part) ||
            part.state === 'output-available' ||
            part.state === 'output-error' ||
            part.state === 'output-denied'
          ) {
            continue
          }
          slot.value = {
            kind: 'live',
            payload: { ...part, state: 'approval-requested', approval: { id: chunk.approvalId } }
          }
        }
        const pendingDecision = this.pendingDecisions.get(toolCallId)
        if (pendingDecision && pendingDecision.id !== chunk.approvalId) this.pendingDecisions.delete(toolCallId)
      }

      const existingPendingApproval =
        chunk.type === 'tool-approval-request'
          ? this.pendingApprovals.get(chunk.approvalId)
          : this.findPendingApproval(toolCallId)
      const input = chunk.type === 'tool-input-available' ? chunk : (pending.input ?? existingPendingApproval?.input)
      const approvalId = chunk.type === 'tool-approval-request' ? chunk.approvalId : existingPendingApproval?.approvalId
      let partId = existingPendingApproval?.partId ?? pending.partId ?? this.findActiveToolSlot(toolCallId)?.partId
      if (partId && chunk.type === 'tool-approval-request') {
        const existingApproval = this.approvals.get(partId)
        if (existingApproval && existingApproval.id !== chunk.approvalId) this.approvals.delete(partId)
        this.retiredApprovals.delete(partId)
      }
      if (
        input &&
        (chunk.type === 'tool-approval-request' || approvalId || (partId && this.retiredApprovals.has(partId)))
      ) {
        partId ??= this.ensurePendingToolSlot(toolCallId, input, approvalId)
      }
      if (chunk.type === 'tool-approval-request') {
        for (const [existingId, entry] of this.pendingApprovals) {
          if (existingId === chunk.approvalId) continue
          if (entry.partId === partId || (entry.toolCallId === toolCallId && entry.partId === undefined)) {
            this.pendingApprovals.delete(existingId)
          }
        }
        this.pendingApprovals.set(chunk.approvalId, {
          approvalId: chunk.approvalId,
          toolCallId,
          ...(partId !== undefined && { partId }),
          ...(input && { input })
        })
      } else if (existingPendingApproval) {
        existingPendingApproval.input = chunk
        if (partId !== undefined) existingPendingApproval.partId = partId
      }
      this.pendingTools.set(toolCallId, {
        ...(partId !== undefined && { partId }),
        ...(input && { input })
      })
      return 'reconcile'
    }
    if (chunk.type === 'data-compaction-anchor' && chunk.id === undefined) {
      return this.addDataPart(chunk)
    }
    return this.putDataPart(chunk)
  }

  private findActiveToolSlot(toolCallId: ToolCallId): PartSlot | undefined {
    let candidate: PartSlot | undefined
    for (const slot of this.slots.values()) {
      if (sourcePartFacts(slot).toolCallId !== toolCallId) continue
      if (
        slot.value.kind === 'stored' ||
        (isToolUIPart(slot.value.payload) && !TERMINAL_TOOL_STATES.has(slot.value.payload.state))
      ) {
        candidate = slot
      }
    }
    return candidate
  }

  private ensurePendingToolSlot(
    toolCallId: ToolCallId,
    input: Extract<UIMessageChunk, { type: 'tool-input-available' }>,
    approvalId?: string
  ): MessagePartId {
    const existing = this.pendingTools.get(toolCallId)?.partId
    if (existing && this.slots.has(existing)) return existing
    const active = this.findActiveToolSlot(toolCallId)
    if (active) {
      this.bindPendingDecisionToSlot(active.partId, toolCallId)
      return active.partId
    }
    const payload = this.buildPendingToolPayload(toolCallId, input, approvalId)
    const slot = this.allocateSlot({ kind: 'pending-tool', toolCallId }, payload)
    this.bindPendingDecisionToSlot(slot.partId, toolCallId)
    return slot.partId
  }

  private buildPendingToolPayload(
    toolCallId: ToolCallId,
    input: Extract<UIMessageChunk, { type: 'tool-input-available' }>,
    approvalId?: string
  ): Part {
    return {
      type: 'dynamic-tool',
      toolCallId,
      toolName: input.toolName,
      input: input.input,
      providerExecuted: input.providerExecuted,
      callProviderMetadata: input.providerMetadata,
      ...(approvalId
        ? { state: 'approval-requested' as const, approval: { id: approvalId } }
        : { state: 'input-available' as const })
    }
  }

  private addDataPart(part: HostDataPart): AcceptedRootPart<Extract<AgentPartChange, { type: 'part-add' }>> {
    const slot = this.allocateSlot({ kind: 'extra' }, part)
    return {
      messageId: this.messageId,
      patch: {
        type: 'part-add',
        placement: { messageId: this.messageId, pos: slot.pos! },
        archiveMessageId: this.messageId,
        partId: slot.partId,
        part
      },
      completed: isPartDone(part) ? { partId: slot.partId, pos: slot.pos, payload: part } : undefined
    }
  }

  putDataPart(part: HostDataPart): AcceptedRootPart {
    const previous = this.extraOrder
      .map((id) => this.slots.get(id)!)
      .find((entry) => {
        const { type, dataId } = sourcePartFacts(entry)
        return type === part.type && dataId === part.id
      })
    if (!previous) return this.addDataPart(part)
    previous.value = { kind: 'live', payload: part }
    return {
      messageId: this.messageId,
      patch: { type: 'part-put', archiveMessageId: this.messageId, partId: previous.partId, part },
      completed: isPartDone(part) ? { partId: previous.partId, pos: previous.pos, payload: part } : undefined
    }
  }

  taskEvent(data: AgentTaskEventPartData, readSingleStored: (partId: MessagePartId) => Part | undefined): boolean {
    const next = {
      type: 'data-agent-task-event' as const,
      id: `task-${data.taskId}`,
      data: omit(data, ['summary', 'prompt', 'outputFile'])
    }
    const previous = this.extraOrder
      .map((id) => this.slots.get(id)!)
      .find((entry) => sourcePartFacts(entry).dataId === next.id)
    if (previous) {
      const current = previous.value.kind === 'live' ? previous.value.payload : readSingleStored(previous.partId)
      if (isDeepStrictEqual(current, next)) return false
      this.removeFromExtraOrder(previous.partId)
      this.extraOrder.push(previous.partId)
      previous.value = { kind: 'live', payload: next }
      return true
    }
    this.allocateSlot({ kind: 'extra' }, next)
    return true
  }

  syncTaskPlan(
    entries: LocalAgentPlanEntry[] | undefined,
    readSingleStored: (partId: MessagePartId) => Part | undefined
  ): AcceptedRootPart | undefined {
    const previous = this.extraOrder
      .map((id) => this.slots.get(id)!)
      .find((entry) => {
        const { type, dataId } = sourcePartFacts(entry)
        return type === 'data-agent-plan' && dataId === SYNTHETIC_TASK_PLAN_DATA_ID
      })
    if (entries === undefined && !previous) return undefined
    const next: HostDataPart = {
      type: 'data-agent-plan',
      id: SYNTHETIC_TASK_PLAN_DATA_ID,
      data: entries === undefined ? {} : { entries }
    }
    if (previous) {
      const current = previous.value.kind === 'live' ? previous.value.payload : readSingleStored(previous.partId)
      if (isDeepStrictEqual(current, next)) return undefined
      return this.putDataPart(next)
    }
    return this.addDataPart(next)
  }

  hasToolCall(toolCallId: ToolCallId): boolean {
    if (this.pendingTools.has(toolCallId)) return true
    for (const entry of this.pendingApprovals.values()) {
      if (entry.toolCallId === toolCallId) return true
    }
    for (const slot of this.slots.values()) {
      if (sourcePartFacts(slot).toolCallId === toolCallId) return true
    }
    return false
  }

  hasMatchingApproval(toolCallId: ToolCallId, approvalId: string): boolean {
    if (this.pendingApprovals.get(approvalId)?.toolCallId === toolCallId) return true
    for (const slot of this.slots.values()) {
      if (sourcePartFacts(slot).toolCallId !== toolCallId) continue
      if (this.approvals.get(slot.partId)?.id === approvalId) return true
    }
    return false
  }

  hasNonTerminalTool(toolCallId: ToolCallId): boolean {
    if (this.pendingTools.has(toolCallId)) return true
    for (const entry of this.pendingApprovals.values()) {
      if (entry.toolCallId === toolCallId) return true
    }
    for (const slot of this.slots.values()) {
      if (sourcePartFacts(slot).toolCallId !== toolCallId) continue
      if (slot.value.kind === 'stored') return true
      if (isToolUIPart(slot.value.payload) && !TERMINAL_TOOL_STATES.has(slot.value.payload.state)) return true
    }
    return false
  }

  isPendingToolApproval(toolCallId: ToolCallId, approvalId: string): boolean {
    return this.pendingApprovals.get(approvalId)?.toolCallId === toolCallId
  }

  resolveToolApproval(toolCallId: ToolCallId, decision: ToolApprovalDecision): boolean {
    const pendingApproval = this.pendingApprovals.get(decision.id)
    this.pendingApprovals.delete(decision.id)
    const targetSlot = pendingApproval?.partId ? this.slots.get(pendingApproval.partId) : undefined
    if (targetSlot) {
      this.approvals.set(targetSlot.partId, decision)
      return true
    }
    const matching = [...this.slots.values()].filter((slot) => sourcePartFacts(slot).toolCallId === toolCallId)
    if (matching.length === 0) {
      this.pendingDecisions.set(toolCallId, decision)
      return pendingApproval !== undefined || this.pendingTools.has(toolCallId)
    }
    const target = matching.at(-1)!
    this.approvals.set(target.partId, decision)
    return true
  }

  retireToolApproval(toolCallId: ToolCallId): boolean {
    let pendingApproval: PendingApprovalEntry | undefined
    for (const entry of this.pendingApprovals.values()) {
      if (entry.toolCallId === toolCallId) pendingApproval = entry
    }
    const pending = this.pendingTools.get(toolCallId)
    if (pending && pending.input && !pending.partId && !pendingApproval?.partId) {
      pending.partId = this.ensurePendingToolSlot(toolCallId, pending.input, pendingApproval?.approvalId)
    }
    const matching = [...this.slots.values()].filter((slot) => sourcePartFacts(slot).toolCallId === toolCallId)
    const targetId = pendingApproval?.partId ?? pending?.partId ?? matching.at(-1)?.partId
    if (!targetId) return false
    if (this.approvals.has(targetId) || this.retiredApprovals.has(targetId)) return false
    this.retiredApprovals.add(targetId)
    for (const [approvalId, entry] of this.pendingApprovals) {
      if (entry.partId === targetId || (entry.toolCallId === toolCallId && entry.partId === undefined)) {
        this.pendingApprovals.delete(approvalId)
      }
    }
    return true
  }

  releasePart(partId: MessagePartId): boolean {
    const slot = this.slots.get(partId)
    if (!slot) return false
    if (slot.value.kind === 'stored') return true
    slot.value = { kind: 'stored', facts: partFacts(slot.value.payload) }
    return true
  }

  committedAll(): void {
    for (const slot of this.slots.values()) {
      if (slot.value.kind === 'live') {
        slot.value = { kind: 'stored', facts: partFacts(slot.value.payload) }
      }
    }
  }

  private decorate(part: Part, partId: MessagePartId): Part {
    if (!isToolUIPart(part)) return part
    const toolCallId = asToolCallId(part.toolCallId)
    const approval = this.findApprovalForToolPart(partId, toolCallId)
    if (approval) {
      if (!approval.approved) {
        return {
          ...part,
          state: 'output-denied',
          output: undefined,
          errorText: undefined,
          approval: { ...approval, approved: false }
        }
      }
      if (part.state === 'output-denied') return part
      const allowed = { ...approval, approved: true as const }
      return part.state === 'output-available' || part.state === 'output-error'
        ? { ...part, approval: allowed }
        : { ...part, state: 'approval-responded', approval: allowed }
    }
    if (part.state === 'output-available' || part.state === 'output-error' || part.state === 'output-denied') {
      return part
    }
    if (part.approval?.approved !== undefined) return part
    const pending = this.pendingTools.get(toolCallId)
    const pendingApproval = this.findPendingApproval(toolCallId, partId)
    if (this.retiredApprovals.has(partId)) {
      return {
        ...part,
        state: 'input-available',
        approval: undefined,
        input: pendingApproval?.input?.input ?? pending?.input?.input ?? part.input
      }
    }
    if (!pendingApproval) return part
    return {
      ...part,
      state: 'approval-requested',
      approval: { id: pendingApproval.approvalId },
      input: pendingApproval.input?.input ?? pending?.input?.input ?? part.input,
      callProviderMetadata:
        pendingApproval.input?.providerMetadata ?? pending?.input?.providerMetadata ?? part.callProviderMetadata
    }
  }

  private decorateExtra(part: Part, partId: MessagePartId): Part {
    return isToolUIPart(part) &&
      this.retiredApprovals.has(partId) &&
      part.state !== 'output-available' &&
      part.state !== 'output-error' &&
      part.state !== 'output-denied'
      ? { ...part, state: 'input-available', approval: undefined }
      : part
  }

  private pendingEntries(
    sourceParts: readonly ExecutionPart[],
    readStored: (slot: PartSlot) => Part | undefined
  ): { partId: MessagePartId; pos: number | null; payload: Part }[] {
    const entries: { partId: MessagePartId; pos: number | null; payload: Part }[] = []
    const existingIds = new Set(sourceParts.map(({ partId }) => partId))
    for (const slot of this.slots.values()) {
      if (slot.owner.kind !== 'pending-tool') continue
      const toolCallId = slot.owner.toolCallId
      const pendingApproval = this.findPendingApprovalForSlot(slot.partId, toolCallId)
      if (!pendingApproval && !this.approvals.has(slot.partId) && !this.retiredApprovals.has(slot.partId)) continue
      if (existingIds.has(slot.partId)) continue
      const pending = this.pendingTools.get(toolCallId)
      const input = pendingApproval?.input ?? pending?.input
      const raw =
        readStored(slot) ??
        (input ? this.buildPendingToolPayload(toolCallId, input, pendingApproval?.approvalId) : undefined)
      if (!raw) continue
      existingIds.add(slot.partId)
      entries.push({
        partId: slot.partId,
        pos: slot.pos,
        payload: this.decorate(raw, slot.partId)
      })
    }
    return entries
  }

  entries(
    readStored: (slot: PartSlot) => Part | undefined,
    readFacts: Parameters<typeof orderAgentTimelineParts>[1]
  ): readonly ExecutionPart[] {
    const project = (slot: PartSlot, decorate: (part: Part, partId: MessagePartId) => Part): ExecutionPart[] => {
      const part = readStored(slot)
      if (!part) return []
      const payload = decorate(part, slot.partId)
      if (slot.value.kind === 'stored' && isDeepStrictEqual(part, payload)) this.committedValues.add(payload)
      return [{ partId: slot.partId, pos: slot.pos, payload }]
    }

    const sourceParts = this.sourceOrder.flatMap((sourceId) =>
      (this.sourceSlots.get(sourceId) ?? []).flatMap((partId) => {
        const slot = partId ? this.slots.get(partId) : undefined
        return slot ? project(slot, (part, id) => this.decorate(part, id)) : []
      })
    )
    const extraParts = this.extraOrder.flatMap((partId) => {
      const slot = this.slots.get(partId)
      return slot ? project(slot, (part, id) => this.decorateExtra(part, id)) : []
    })
    const combined: ExecutionPart[] = [...sourceParts, ...extraParts]
    combined.push(...this.pendingEntries(combined, readStored))
    return orderAgentTimelineParts(combined, readFacts)
  }

  partBody(
    readStored: (slot: PartSlot) => Part | undefined,
    readFacts: Parameters<typeof orderAgentTimelineParts>[1],
    sessionId: string
  ): MessagePartBody {
    return MessagePartBody.fromEntries(
      this.entries(readStored, readFacts).map(({ partId, pos, payload }) => [
        asMessagePartId(partId),
        { payload, pos }
      ]),
      { onDuplicate: 'reject', sessionId, messageId: this.messageId }
    )
  }

  prepare(
    message: CherryUIMessage,
    status: 'success' | 'paused' | 'error',
    readStored: (slot: PartSlot) => Part | undefined,
    readFacts: Parameters<typeof orderAgentTimelineParts>[1]
  ): CherryUIMessage {
    for (const part of message.parts) {
      if (part.type === 'data-error') this.putDataPart(part)
    }

    const normalize = (entries: readonly ExecutionPart[]) =>
      entries.flatMap((entry) =>
        finalizeInterruptedParts(dropEmptyContentParts(stripTransientStatusParts([entry.payload])), status).map(
          (next) => ({ ...entry, payload: next })
        )
      )

    const sourceEntries: ExecutionPart[] = []
    const prepareSlotList = (
      partIds: readonly (MessagePartId | null)[],
      decorate: (part: Part, partId: MessagePartId) => Part
    ) =>
      partIds.flatMap((partId) => {
        if (!partId) return []
        const slot = this.slots.get(partId)
        if (!slot) return []
        const part = readStored(slot)
        if (!part) return []
        sourceEntries.push({ partId: slot.partId, pos: slot.pos, payload: part })
        const [entry] = normalize([{ partId: slot.partId, pos: slot.pos, payload: decorate(part, slot.partId) }])
        if (!entry) {
          this.slots.delete(slot.partId)
          return []
        }
        if (entry.payload !== part && !isDeepStrictEqual(entry.payload, part)) {
          slot.value = { kind: 'live', payload: entry.payload }
        }
        return [slot.partId]
      })

    for (const sourceId of this.sourceOrder) {
      const ids = this.sourceSlots.get(sourceId) ?? []
      this.sourceSlots.set(
        sourceId,
        prepareSlotList(ids, (part, id) => this.decorate(part, id))
      )
    }

    const survivingExtras = prepareSlotList(this.extraOrder, (part, id) => this.decorateExtra(part, id))
    const pendingEntries = normalize(this.pendingEntries(sourceEntries, readStored))
    const pendingIds: MessagePartId[] = []
    const promotedPending = new Set<MessagePartId>()

    for (const entry of pendingEntries) {
      const id = asMessagePartId(entry.partId)
      const slot = this.slots.get(id)
      if (!slot) continue
      slot.owner = { kind: 'extra' }
      slot.value = { kind: 'live', payload: entry.payload }
      promotedPending.add(id)
      pendingIds.push(id)
    }

    for (const [, pending] of this.pendingTools) {
      if (pending.partId && !promotedPending.has(pending.partId)) {
        const slot = this.slots.get(pending.partId)
        if (slot?.owner.kind === 'pending-tool') this.slots.delete(pending.partId)
      }
    }
    this.pendingTools.clear()
    this.pendingApprovals.clear()

    this.extraOrder.length = 0
    this.extraOrder.push(...pendingIds, ...survivingExtras)

    return {
      ...message,
      parts: this.entries(readStored, readFacts).map((entry) => entry.payload)
    }
  }
}

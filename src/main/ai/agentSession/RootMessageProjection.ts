import { isDataUIPart, isToolUIPart } from 'ai'

import type { LivePartInput } from '@cherrystudio/agent-runtime'
import {
  agentSessionContextService as contexts,
  type RootProjectionCheckpoint
} from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import type { AgentControlChunk, AgentRuntimeEvent, RuntimeMessageProjection } from '@main/ai/runtime/types'
import { type ExecutionPart } from '@main/ai/streamManager'
import { asMessagePartId, type MessagePartBody, type MessagePartId } from '@main/utils/MessagePartBody'
import { createTaskPlanProjector, hasTaskPlanToolPart } from '@main/utils/taskPlanProjection'
import type { DeferredToolResultRef } from '@shared/ai/transport'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { AgentTaskEventPartData } from '@shared/data/types/uiParts'

import {
  type AcceptedRootPart,
  type AgentReplyId,
  type ArchivedSourceRange,
  asAgentReplyId,
  asNativeSourceId,
  asToolCallId,
  isPartDone,
  type NativeSourceId,
  type Part,
  ReplyLedger,
  type TimelineClock,
  type ToolApprovalDecision,
  type ToolCallId
} from './ReplyLedger'

type ReplyEntry =
  | { readonly kind: 'active'; readonly ledger: ReplyLedger }
  | { readonly kind: 'archived'; readonly sources: NativeSourceId[] }

/** Groups native sources into product replies; selected model context never deletes retained sources. */
export class RootMessageProjection {
  private readonly replies = new Map<AgentReplyId, ReplyEntry>()
  private readonly sourceOwner = new Map<NativeSourceId, AgentReplyId>()
  private readonly archivedRanges = new Map<NativeSourceId, ArchivedSourceRange>()
  private readonly archivedPlanParts = new Map<AgentReplyId, readonly Part[]>()
  private readonly removed = new Set<NativeSourceId>()
  private readonly deferredApprovals = new Map<ToolCallId, ToolApprovalDecision>()
  private readonly committedValues = new WeakSet<Part>()
  private readonly sessionId: string

  /** Product input of the latest native user message; later answers without an owner belong to it. */
  private answering?: string

  /** `answerOwner` names the reply that still takes native answers to an input, if any. */
  constructor(
    readonly contextId: string,
    private readonly timeline: TimelineClock,
    private readonly answerOwner: (inputId: string) => string | undefined = () => undefined
  ) {
    const context = contexts.context(contextId)
    this.sessionId = context.sessionId
    const saved = context.projectionState?.root
    for (const id of saved?.removed ?? []) this.removed.add(asNativeSourceId(id))
    for (const [rawId, range] of Object.entries(saved?.sources ?? {})) {
      const sourceId = asNativeSourceId(rawId)
      if (this.removed.has(sourceId)) continue
      const replyId = asAgentReplyId(range.messageId)
      this.sourceOwner.set(sourceId, replyId)
      this.archivedRanges.set(sourceId, range)
      const entry = this.replies.get(replyId)
      if (entry?.kind === 'archived') {
        entry.sources.push(sourceId)
      } else {
        this.replies.set(replyId, { kind: 'archived', sources: [sourceId] })
      }
    }
  }

  private ensureReply(rawMessageId: string): ReplyLedger | undefined {
    const messageId = asAgentReplyId(rawMessageId)
    const existing = this.replies.get(messageId)
    if (!existing) {
      const ledger = new ReplyLedger(messageId, this.timeline, this.committedValues)
      this.replies.set(messageId, { kind: 'active', ledger })
      return ledger
    }
    if (existing.kind === 'active') return existing.ledger
    if (!messages.hasSessionMessage(this.sessionId, messageId)) {
      for (const sourceId of existing.sources) {
        this.removed.add(sourceId)
        this.sourceOwner.delete(sourceId)
        this.archivedRanges.delete(sourceId)
      }
      this.replies.delete(messageId)
      this.archivedPlanParts.delete(messageId)
      return undefined
    }
    const storedFacts = messages.getStoredMessagePartFacts(this.sessionId, messageId)
    const archivedSources = existing.sources.map((sourceId) => [sourceId, this.archivedRanges.get(sourceId)!] as const)
    const ledger = ReplyLedger.restore(
      messageId,
      storedFacts,
      archivedSources,
      this.deferredApprovals,
      this.timeline,
      this.committedValues
    )
    for (const fact of storedFacts) {
      if (fact.toolCallId) this.deferredApprovals.delete(asToolCallId(fact.toolCallId))
    }
    for (const sourceId of existing.sources) this.archivedRanges.delete(sourceId)
    this.archivedPlanParts.delete(messageId)
    this.replies.set(messageId, { kind: 'active', ledger })
    return ledger
  }

  private isArchivedReply(messageId: AgentReplyId): boolean {
    return this.replies.get(messageId)?.kind === 'archived'
  }

  private activeSourceOwner(rawSourceId: string): { sourceId: NativeSourceId; ledger: ReplyLedger } | undefined {
    const sourceId = asNativeSourceId(rawSourceId)
    const replyId = this.sourceOwner.get(sourceId)
    if (!replyId) return undefined
    const ledger = this.ensureReply(replyId)
    return ledger && ledger.hasSource(sourceId) ? { sourceId, ledger } : undefined
  }

  private replaceSourceOrder(
    replacements: ReadonlyMap<NativeSourceId, readonly [NativeSourceId, AgentReplyId] | null>
  ): void {
    const next = new Map<NativeSourceId, AgentReplyId>()
    for (const [sourceId, replyId] of this.sourceOwner) {
      const replacement = replacements.get(sourceId)
      if (replacement === undefined) {
        if (!next.has(sourceId)) next.set(sourceId, replyId)
      } else if (replacement !== null && !next.has(replacement[0])) {
        next.set(replacement[0], replacement[1])
      }
    }
    this.sourceOwner.clear()
    for (const [sourceId, replyId] of next) this.sourceOwner.set(sourceId, replyId)
  }

  private sourcePartReader(messageId: string, options?: { hydrateTaskPlanOutputs?: boolean }) {
    let stored: Map<string, Part> | undefined
    return (slot: {
      partId: string
      value: { kind: 'live'; payload: Part } | { kind: 'stored' }
    }): Part | undefined => {
      if (slot.value.kind === 'live') return slot.value.payload
      stored ??= new Map(
        messages
          .getStoredMessageParts(this.sessionId, messageId, options)
          .map(({ partId, payload }) => [partId, payload])
      )
      return stored.get(slot.partId)
    }
  }

  private readDeferredTaskPlanOutput(ref: DeferredToolResultRef): unknown {
    try {
      const resolved = messages.getSessionToolOutput(this.sessionId, ref.messageId, ref.toolCallId, ref.partId)
      return resolved?.found ? resolved.output : undefined
    } catch {
      return undefined
    }
  }

  private syncReplyTaskPlan(replyId: AgentReplyId, ledger: ReplyLedger): AcceptedRootPart | undefined {
    // The current reply resolves deferred outputs on demand so an unavailable one still protects the plan.
    const currentParts = ledger
      .entries(this.sourcePartReader(replyId), this.storedFactsReader(replyId))
      .map((entry) => entry.payload)
    const scan = hasTaskPlanToolPart(currentParts)
    if (!scan.hasAny) return undefined

    const projector = createTaskPlanProjector({ resolveDeferredOutput: (ref) => this.readDeferredTaskPlanOutput(ref) })
    if (scan.hasIncrementalLedger) {
      for (const [earlierId, entry] of this.replies) {
        if (earlierId === replyId) break
        let earlierParts: readonly Part[]
        if (entry.kind === 'active') {
          earlierParts = entry.ledger
            .entries(
              this.sourcePartReader(earlierId, { hydrateTaskPlanOutputs: true }),
              this.storedFactsReader(earlierId)
            )
            .map((e) => e.payload)
        } else {
          // Cached archived parts stay compact; the projector resolves their deferred outputs during replay.
          let cached = this.archivedPlanParts.get(earlierId)
          if (!cached) {
            try {
              cached = messages.getStoredMessageParts(this.sessionId, earlierId).map((p) => p.payload)
            } catch {
              cached = []
            }
            this.archivedPlanParts.set(earlierId, cached)
          }
          earlierParts = cached
        }
        projector.replayMessage(earlierId, earlierParts)
      }
    }

    const outcome = projector.applyMessage(replyId, currentParts)
    if (outcome.hasUnresolvedDeferred) return undefined
    return ledger.syncTaskPlan(outcome.writer === 'tool' ? outcome.entries : undefined, this.singlePartReader(replyId))
  }

  private singlePartReader(messageId: string) {
    return (partId: MessagePartId): Part | undefined => messages.getStoredMessagePart(this.sessionId, messageId, partId)
  }

  private storedFactsReader(messageId: string) {
    return () => messages.getStoredMessagePartFacts(this.sessionId, messageId)
  }

  accept(update: RuntimeMessageProjection, currentMessageId?: string): Map<string, readonly ExecutionPart[]> {
    this.syncRemoved()
    const changed = new Set<AgentReplyId>()

    const groups = new Map<NativeSourceId, NativeSourceId[]>()
    for (const [rawOld, source] of Object.entries(update.legacy ?? {})) {
      const old = asNativeSourceId(rawOld)
      const targetId = asNativeSourceId(source.messageId)
      if (this.removed.has(old) && !this.sourceOwner.has(targetId)) this.removed.add(targetId)
      if (!this.sourceOwner.has(old) || old === targetId) continue
      groups.set(targetId, [...(groups.get(targetId) ?? []), old])
    }

    for (const [targetId, oldIds] of groups) {
      const owners = new Set(oldIds.map((key) => this.sourceOwner.get(key)!))
      const message = update.messages.find((candidate) => candidate.id === targetId)
      if (owners.size !== 1 || !message) continue
      const owner = owners.values().next().value!
      const ledger = this.ensureReply(owner)
      if (!ledger) {
        this.removed.add(targetId)
        continue
      }
      const first = oldIds[0]
      const replacements = new Map<NativeSourceId, readonly [NativeSourceId, AgentReplyId] | null>()
      for (const old of oldIds) {
        replacements.set(old, old === first ? [targetId, owner] : null)
      }
      this.replaceSourceOrder(replacements)
      ledger.mergeSources(oldIds, targetId, message.parts, this.sourcePartReader(owner))
      changed.add(owner)
    }

    for (const rawId of update.removed) {
      const sourceId = asNativeSourceId(rawId)
      this.removed.add(sourceId)
      const active = this.activeSourceOwner(sourceId)
      if (active) {
        active.ledger.removeSource(sourceId)
        this.sourceOwner.delete(sourceId)
        changed.add(active.ledger.messageId)
      }
    }

    for (const [rawOld, rawReplacement] of Object.entries(update.replaces)) {
      const old = asNativeSourceId(rawOld)
      const replacement = asNativeSourceId(rawReplacement)
      const owner = this.sourceOwner.get(old)
      if (!owner) {
        if (this.removed.has(old) && !this.sourceOwner.has(replacement)) this.removed.add(replacement)
        continue
      }
      this.replaceSourceOrder(new Map([[old, [replacement, owner]]]))
      const reply = this.replies.get(owner)
      if (reply?.kind === 'active') {
        reply.ledger.renameSource(old, replacement)
      } else if (reply?.kind === 'archived') {
        const idx = reply.sources.indexOf(old)
        if (idx >= 0) reply.sources[idx] = replacement
        const range = this.archivedRanges.get(old)
        if (range) {
          this.archivedRanges.delete(old)
          this.archivedRanges.set(replacement, range)
        }
      }
      this.removed.add(old)
    }

    const live = new Set(update.live)
    const refresh = new Set(update.refresh)
    for (const message of update.messages) {
      if (message.role === 'user') this.answering = update.inputs?.[message.id]
      const sourceId = asNativeSourceId(message.id)
      if (message.role !== 'assistant' || this.removed.has(sourceId)) continue
      const existingOwner = this.sourceOwner.get(sourceId)
      if (existingOwner && !live.has(message.id) && !refresh.has(message.id)) continue
      const rawOwner =
        existingOwner ??
        (live.has(message.id) ? currentMessageId : undefined) ??
        (this.answering ? this.answerOwner(this.answering) : undefined)
      if (!rawOwner) continue
      const ledger = this.ensureReply(rawOwner)
      if (!ledger) continue
      const owner = ledger.messageId
      this.sourceOwner.set(sourceId, owner)
      if (ledger.reconcileSource(sourceId, message.parts, this.sourcePartReader(owner))) {
        this.syncReplyTaskPlan(owner, ledger)
        changed.add(owner)
      }
    }

    return new Map([...changed].map((id) => [id, this.replyEntries(id) ?? []]))
  }

  parts(messageId: string): CherryUIMessage['parts'] | undefined {
    return this.replyEntries(messageId)?.map((entry) => entry.payload)
  }

  changeTerminal(event: Extract<AgentRuntimeEvent, { type: 'local-tool-terminal' }>): AcceptedRootPart[] {
    const active = this.activeSourceOwner(event.itemId)
    return active ? active.ledger.applyTerminalDelta(active.sourceId, event) : []
  }

  changePart(event: LivePartInput): AcceptedRootPart[] {
    const active = this.activeSourceOwner(event.ref.id)
    if (!active) return []
    const accepted = active.ledger.applyLiveEdit(active.sourceId, event, this.singlePartReader(active.ledger.messageId))
    // Streaming input never feeds the plan, and syncing it would reread the whole reply on every delta.
    if (
      accepted.some(
        ({ patch }) =>
          (patch.type === 'part-add' || patch.type === 'part-put') &&
          isToolUIPart(patch.part) &&
          patch.part.state !== 'input-streaming'
      )
    ) {
      const planPatch = this.syncReplyTaskPlan(active.ledger.messageId, active.ledger)
      if (planPatch) accepted.push(planPatch)
    }
    return accepted
  }

  toolCallMessageId(rawToolCallId: string): string | undefined {
    this.syncRemoved()
    const toolCallId = asToolCallId(rawToolCallId)
    for (const entry of [...this.replies.values()].reverse()) {
      if (entry.kind === 'active' && entry.ledger.hasToolCall(toolCallId)) {
        return entry.ledger.messageId
      }
    }
    for (const { messageId } of messages.findStoredToolOwners(this.sessionId, rawToolCallId)) {
      const replyId = asAgentReplyId(messageId)
      if (this.isArchivedReply(replyId) && this.ensureReply(replyId)) return replyId
    }
    return undefined
  }

  get lastMessageId(): string | undefined {
    this.syncRemoved()
    for (const [, replyId] of [...this.sourceOwner.entries()].reverse()) {
      const entry = this.replies.get(replyId)
      if (entry?.kind === 'active' || messages.hasSessionMessage(this.sessionId, replyId)) return replyId
    }
    return undefined
  }

  partBody(messageId: string): MessagePartBody | undefined {
    this.syncRemoved()
    const replyId = asAgentReplyId(messageId)
    if (!this.replies.has(replyId)) return undefined
    const ledger = this.ensureReply(replyId)
    if (!ledger || !ledger.hasEntries()) return undefined
    return ledger.partBody(this.sourcePartReader(replyId), this.storedFactsReader(replyId), this.sessionId)
  }

  partPlacement(messageId: string): { partIds: string[]; positions: ReadonlyMap<string, number> } | undefined {
    const body = this.partBody(messageId)
    if (!body) return undefined
    return {
      partIds: [...body.partIds()],
      positions: body.positions()
    }
  }

  /** Completed parts whose content differs from their last save, with the reply's current part order. */
  completions(entries: readonly ExecutionPart[]): {
    order: string[]
    parts: Map<string, Part>
    positions?: ReadonlyMap<string, number>
  } {
    const parts = new Map<string, Part>()
    let positions: Map<string, number> | undefined
    for (const { partId, payload: part, pos } of entries) {
      if (!isPartDone(part) || this.committedValues.has(part)) continue
      parts.set(partId, part)
      if (pos !== null) (positions ??= new Map()).set(partId, pos)
    }
    return { order: entries.map((entry) => entry.partId), parts, ...(positions && { positions }) }
  }

  /** Releases committed source values for one reply after SQLite can serve them. */
  committed(messageId: string, parts: ReadonlyMap<string, Part>): void {
    const entry = this.replies.get(asAgentReplyId(messageId))
    for (const [rawId, part] of parts) {
      const partId = asMessagePartId(rawId)
      if (entry?.kind === 'active' && entry.ledger.releasePart(partId)) continue
      this.committedValues.add(part)
    }
  }

  committedReply(messageId: string): void {
    const entry = this.replies.get(asAgentReplyId(messageId))
    if (entry?.kind === 'active') entry.ledger.committedAll()
  }

  replyEntries(messageId: string): readonly ExecutionPart[] | undefined {
    this.syncRemoved()
    const replyId = asAgentReplyId(messageId)
    if (!this.replies.has(replyId)) return undefined
    const ledger = this.ensureReply(replyId)
    if (!ledger || !ledger.hasEntries()) return undefined
    return ledger.entries(this.sourcePartReader(replyId), this.storedFactsReader(replyId))
  }

  control(
    messageId: string,
    chunk: Exclude<AgentControlChunk, { type: 'start' | 'message-metadata' }>
  ): 'reconcile' | AcceptedRootPart | false {
    if ('transient' in chunk && chunk.transient) return false
    const ledger = this.ensureReply(messageId)
    if (!ledger) return false
    const result = ledger.control(chunk, this.singlePartReader(ledger.messageId))
    if (result === 'reconcile') this.syncReplyTaskPlan(ledger.messageId, ledger)
    return result
  }

  resolveToolApproval(rawToolCallId: string, approvalId: string, approved: boolean): void {
    const toolCallId = asToolCallId(rawToolCallId)
    const activeLedgers = [...this.replies.values()]
      .filter((entry): entry is Extract<ReplyEntry, { kind: 'active' }> => entry.kind === 'active')
      .map((entry) => entry.ledger)
      .reverse()

    const byApprovalId = activeLedgers.find((ledger) => ledger.hasMatchingApproval(toolCallId, approvalId))
    if (byApprovalId) {
      byApprovalId.resolveToolApproval(toolCallId, approvalId, approved)
      return
    }
    const byNonTerminal = activeLedgers.find((ledger) => ledger.hasNonTerminalTool(toolCallId))
    if (byNonTerminal) {
      byNonTerminal.resolveToolApproval(toolCallId, approvalId, approved)
      return
    }
    const byAny = activeLedgers.find((ledger) => ledger.hasToolCall(toolCallId))
    if (byAny) {
      byAny.resolveToolApproval(toolCallId, approvalId, approved)
      return
    }

    const decision: ToolApprovalDecision = { id: approvalId, approved }
    this.deferredApprovals.set(toolCallId, decision)
    if (activeLedgers.length > 0 && !this.hasArchivedReplies()) {
      activeLedgers[0].resolveToolApproval(toolCallId, approvalId, approved)
      this.deferredApprovals.delete(toolCallId)
    }
  }

  private hasArchivedReplies(): boolean {
    for (const entry of this.replies.values()) {
      if (entry.kind === 'archived') return true
    }
    return false
  }

  isPendingToolApproval(rawToolCallId: string, approvalId: string): boolean {
    const toolCallId = asToolCallId(rawToolCallId)
    for (const entry of [...this.replies.values()].reverse()) {
      if (entry.kind === 'active' && entry.ledger.isPendingToolApproval(toolCallId, approvalId)) return true
    }
    return false
  }

  retireToolApproval(rawToolCallId: string): boolean {
    const messageId = this.toolCallMessageId(rawToolCallId)
    if (!messageId) return false
    const entry = this.replies.get(asAgentReplyId(messageId))
    if (entry?.kind !== 'active') return false
    return entry.ledger.retireToolApproval(asToolCallId(rawToolCallId))
  }

  taskEvent(data: AgentTaskEventPartData): string | undefined {
    if (!data.toolUseId) return undefined
    const messageId = this.toolCallMessageId(data.toolUseId)
    if (!messageId) return undefined
    const entry = this.replies.get(asAgentReplyId(messageId))
    if (entry?.kind !== 'active') return undefined
    return entry.ledger.taskEvent(data, this.singlePartReader(messageId)) ? messageId : undefined
  }

  /** Normalize each owned source before saving its surviving part IDs. */
  prepare(message: CherryUIMessage, status: 'success' | 'paused' | 'error'): CherryUIMessage {
    const replyId = asAgentReplyId(message.id)
    const hadArchived = this.replies.get(replyId)?.kind === 'archived'
    const ledger = this.ensureReply(message.id)
    if (!ledger) return { ...message, parts: [] }
    if (!hadArchived && !ledger.hasEntries() && !message.parts.some(isDataUIPart)) {
      return { ...message, parts: [] }
    }
    const prepared = ledger.prepare(message, status, this.sourcePartReader(replyId), this.storedFactsReader(replyId))
    if (status !== 'success' && this.syncReplyTaskPlan(replyId, ledger)) {
      return {
        ...prepared,
        parts: ledger
          .entries(this.sourcePartReader(replyId), this.storedFactsReader(replyId))
          .map((entry) => entry.payload)
      }
    }
    return prepared
  }

  private syncRemoved(): void {
    for (const rawId of contexts.removedRootSourceIds(this.contextId)) {
      const sourceId = asNativeSourceId(rawId)
      this.removed.add(sourceId)
      const owner = this.sourceOwner.get(sourceId)
      if (!owner) continue
      this.sourceOwner.delete(sourceId)
      this.archivedRanges.delete(sourceId)
      if (!messages.hasSessionMessage(this.sessionId, owner)) {
        const entry = this.replies.get(owner)
        if (entry?.kind === 'archived') {
          for (const archivedSourceId of entry.sources) {
            this.sourceOwner.delete(archivedSourceId)
            this.archivedRanges.delete(archivedSourceId)
          }
        }
        this.replies.delete(owner)
        this.archivedPlanParts.delete(owner)
        continue
      }
      const entry = this.replies.get(owner)
      if (entry?.kind === 'active') {
        entry.ledger.removeSource(sourceId)
      } else if (entry?.kind === 'archived') {
        const idx = entry.sources.indexOf(sourceId)
        if (idx >= 0) entry.sources.splice(idx, 1)
        this.archivedPlanParts.delete(owner)
      }
    }
  }

  checkpoint(uncommitted: ReadonlySet<string> = new Set()): RootProjectionCheckpoint {
    this.syncRemoved()
    const sources: RootProjectionCheckpoint['root']['sources'] = {}
    const activeSources = new Map<AgentReplyId, Record<string, ArchivedSourceRange>>()
    for (const [sourceId, replyId] of this.sourceOwner) {
      if (uncommitted.has(replyId)) continue
      const entry = this.replies.get(replyId)
      if (!entry) continue
      if (entry.kind === 'archived') {
        const range = this.archivedRanges.get(sourceId)
        if (range) sources[sourceId] = range
      } else {
        let replySources = activeSources.get(replyId)
        if (!replySources) {
          replySources = entry.ledger.checkpointSources()
          activeSources.set(replyId, replySources)
        }
        const range = replySources[sourceId]
        if (range) sources[sourceId] = range
      }
    }
    return { contextId: this.contextId, root: { version: 3, sources, removed: [...this.removed] } }
  }
}

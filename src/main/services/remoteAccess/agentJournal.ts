import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { isToolUIPart, getToolName, type UIMessageChunk } from 'ai'

import { application } from '@application'
import { remoteLimits } from '@cherrystudio/remote-protocol'
import {
  type AgentCheckpointDescriptor,
  type AgentCheckpointPage,
  type AgentCursor,
  type AgentEvent,
  type AgentExecution,
  type AgentInteraction,
  type AgentInteractionSummary,
  type AgentPart,
  type AgentProjection,
  createAgentJournalWriter,
  encodeAgentCheckpointPage,
  textByteLength
} from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError } from '@cherrystudio/remote-transport'
import type { DbOrTx } from '@data/db/types'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { loggerService } from '@logger'
import { startAgentSessionRun } from '@main/ai/streamManager'
import type {
  AgentPartChange,
  StreamDoneResult,
  StreamErrorResult,
  StreamListener,
  StreamPausedResult
} from '@main/ai/streamManager'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'

import {
  contentOf,
  countPendingInteractionsForSession,
  decodeInlineDataUrl,
  formatRemoteExternalToolInput,
  formatRemoteExternalToolName,
  projectMessagePart,
  type ProjectedPart,
  getSession,
  historyRevisionOf,
  INLINE_TEXT_LIMIT,
  projectInteractionContent,
  revisionOf,
  sha256,
  toSessionSummary,
  toMessageModel,
  utf8,
  wireToolCallId,
  wireToolName,
  wireToolPartId
} from './agentQueries'
import { toMessageUsage } from './agentUsage'
import { describeInteraction, interactionCommandPolicy } from './interactionProjection'
import { RemoteCatalogTracker } from './RemoteCatalogTracker'
import { RemoteUploads } from './RemoteUploads'

const logger = loggerService.withContext('RemoteAgentJournal')
const integrity = { sha256 }
// Leave room for JSON escaping and event metadata within the 16 KiB batch limit.
const APPEND_CHARS = 2048
export const COALESCE_WINDOW_MS = 50
const PAGE_BYTES = 48_000
const MAX_JOURNALS = 128

type Distribute<T> = T extends unknown ? Omit<T, 'seq'> : never
type PendingEvent = Distribute<AgentEvent>
type CheckpointItem = AgentCheckpointPage['items'][number]
interface Entry {
  event: AgentEvent
  bytes: number
  at: number
  contentKey?: string
}
interface LiveExecution {
  executionId: string
  messageId?: string
  messageIds: Set<string>
  status: AgentExecution['status']
  approvals: Map<string, { toolCallId: string; status: 'pending' | 'approved' | 'denied' }>
  toolInputs: Map<
    string,
    {
      toolName: string
      input: unknown
      commandPolicy?: ReturnType<typeof interactionCommandPolicy>
      providerMetadata?: unknown
    }
  >
}

type PendingDelta =
  | {
      source: 'chunk'
      type: 'text-delta' | 'reasoning-delta' | 'tool-input-delta'
      identifier: string
      anchorMessageId: string | undefined
      text: string
    }
  | {
      source: 'part'
      partId: string
      text: string
    }

export interface Checkpoint {
  descriptor: AgentCheckpointDescriptor
  pages: AgentCheckpointPage[]
  content: Map<string, Uint8Array>
}

function hasUnsettledTopicWork(
  manager: ReturnType<typeof application.get<'AiStreamManager'>>,
  topicId: string
): boolean {
  return manager.hasUnsettledTopicWork?.(topicId) ?? manager.hasLiveStream(topicId)
}

function textOf(part: AgentPart | undefined): string | undefined {
  const content: unknown = part && 'content' in part ? part.content : undefined
  return typeof content === 'object' && content !== null && 'text' in content && typeof content.text === 'string'
    ? content.text
    : undefined
}

function safeSlice(text: string, max: number): string {
  const sliced = text.slice(0, max)
  return /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced
}

function* pieces(text: string): Generator<string> {
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + APPEND_CHARS)
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end += 1
    yield text.slice(start, end)
    start = end
  }
}

/** One canonical event history per session; every emitted event is applied to the package reducer first. */
export class SessionJournal {
  epoch = randomUUID()
  projection: AgentProjection
  private writeEvent: ReturnType<typeof createAgentJournalWriter>
  readonly pins = new Map<string, Uint8Array>()
  private readonly liveFiles = new Map<
    string,
    { fileEntryId: string; remoteAttachment?: { byteLength: number; sha256: string } }
  >()
  lastUsedAt = Date.now()
  private starting = 0
  private seq = 0
  private revision = 0
  private entries: Entry[] = []
  private retainedBytes = 0
  private listener?: RemoteAgentListener
  private execution?: LiveExecution
  private pendingSettlement = false
  private readonly interactionDetails = new Map<
    string,
    {
      messageId: string
      input: unknown
      providerMetadata?: unknown
      description: ReturnType<typeof describeInteraction>
    }
  >()
  private readonly observers = new Set<() => void>()
  private readonly topicId: string

  constructor(
    readonly sessionId: string,
    private readonly onAppend: () => void = () => {}
  ) {
    this.topicId = buildAgentSessionTopicId(sessionId)
    this.projection = this.emptyProjection()
    this.writeEvent = createAgentJournalWriter(this.projection, integrity)
  }

  get replayBytes(): number {
    return this.retainedBytes
  }

  get oldestReplayAt(): number {
    return this.entries[0]?.at ?? Infinity
  }

  get disposable(): boolean {
    return (
      !this.starting &&
      !this.execution &&
      !this.observers.size &&
      !application.get('AiStreamManager').hasUnsettledTopicWork(this.topicId) &&
      !application.get('AgentSessionRuntimeService').getSessionBusyState(this.sessionId, { scope: 'foreground' }).busy
    )
  }

  trimReplay(maxBytes: number): void {
    while (this.entries.length && this.retainedBytes > maxBytes) this.evictFirst()
  }

  get cursor(): AgentCursor {
    return { sessionId: this.sessionId, streamEpoch: this.epoch, seq: String(this.seq) }
  }
  get firstRetainedSeq(): number {
    return this.entries[0] ? Number(this.entries[0].event.seq) : this.seq + 1
  }
  get activeExecutionId(): string | undefined {
    return this.execution?.executionId
  }
  get activeExecutionStatus(): 'running' | 'awaiting-approval' | 'finalizing' | undefined {
    const status = this.execution?.status
    return status === 'running' || status === 'awaiting-approval' || status === 'finalizing' ? status : undefined
  }
  pendingInteractionSummary(interactionId: string): AgentInteractionSummary | undefined {
    if (this.execution?.approvals.get(interactionId)?.status !== 'pending') return undefined
    const summary = this.interactionDetails.get(interactionId)?.description.summary
    return summary?.status === 'pending' ? summary : undefined
  }
  observe(observer: () => void): () => void {
    this.observers.add(observer)
    return () => this.observers.delete(observer)
  }

  eventsAfter(seq: number, maxBytes: number): AgentEvent[] {
    const events: AgentEvent[] = []
    let bytes = 0
    for (const entry of this.entries) {
      if (Number(entry.event.seq) <= seq) continue
      if (events.length && bytes + entry.bytes > maxBytes) break
      events.push(entry.event)
      bytes += entry.bytes
    }
    return events
  }

  /** Publish the current projection as immutable pages; streaming text above the inline limit is pinned by revision. */
  capture(): Checkpoint {
    const content = new Map<string, Uint8Array>()
    const items: CheckpointItem[] = [{ kind: 'session', value: this.projection.session }]
    for (const value of Object.values(this.projection.executions)) items.push({ kind: 'execution', value })
    for (const value of Object.values(this.projection.messages)) items.push({ kind: 'message', value })
    for (const message of Object.values(this.projection.messages)) {
      for (const partId of message.partIds) {
        let part = this.projection.parts[partId]
        const text = textOf(part)
        if (text !== undefined && text.length > INLINE_TEXT_LIMIT) {
          content.set(`${partId}:${part.revision}`, utf8(text))
          part = { ...part, content: contentOf(partId, part.revision, text) }
        }
        items.push({ kind: 'part', messageId: message.messageId, value: part })
      }
    }
    for (const value of Object.values(this.projection.interactions)) items.push({ kind: 'interaction', value })
    const checkpointId = randomUUID()
    const pages: AgentCheckpointPage[] = []
    const chunks: Uint8Array[] = []
    let current: CheckpointItem[] = []
    const flush = (last: boolean) => {
      const page: AgentCheckpointPage = {
        checkpointId,
        pageIndex: pages.length,
        items: current,
        nextCursor: last ? null : String(pages.length + 1),
        pageDigest: '0'.repeat(64)
      }
      const bytes = encodeAgentCheckpointPage(page)
      page.pageDigest = sha256(bytes)
      pages.push(page)
      chunks.push(bytes)
      current = []
    }
    for (const item of items) {
      if (
        current.length &&
        (current.length >= 100 ||
          encodeAgentCheckpointPage({
            checkpointId,
            pageIndex: 0,
            items: [...current, item],
            nextCursor: null,
            pageDigest: '0'.repeat(64)
          }).length > PAGE_BYTES)
      )
        flush(false)
      current.push(item)
    }
    flush(true)
    const all = Buffer.concat(chunks)
    const descriptor: AgentCheckpointDescriptor = {
      checkpointId,
      cursor: this.cursor,
      historyRevision: this.projection.session.historyRevision,
      pageCount: pages.length,
      byteLength: String(all.length),
      sha256: sha256(all),
      expiresAt: new Date(Date.now() + remoteLimits.checkpointMs).toISOString()
    }
    return { descriptor, pages, content }
  }

  readPin(contentId: string, revision: string): Uint8Array | undefined {
    const pinned = this.pins.get(`${contentId}:${revision}`)
    if (pinned) return pinned
    const part = this.projection.parts[contentId]
    if (!part || part.revision !== revision) return undefined
    const text = textOf(part)
    return text !== undefined ? utf8(text) : undefined
  }

  liveFile(
    contentId: string,
    revision: string
  ): { fileEntryId: string; remoteAttachment?: { byteLength: number; sha256: string } } | undefined {
    const part = this.projection.parts[contentId]
    if (!part || part.kind !== 'file' || part.ref.revision !== revision) return undefined
    return this.liveFiles.get(`${contentId}:${revision}`)
  }

  /** Attach to a locally started execution; replay from the owner's buffer fills the projection. */
  poll(): void {
    const manager = application.get('AiStreamManager')
    this.evict()
    if (this.starting) return
    if (!manager.hasLiveStream(this.topicId)) {
      if (!(this.execution && this.listener) && !this.pendingSettlement) return
      const settled =
        !hasUnsettledTopicWork(manager, this.topicId) &&
        !application.get('AgentSessionRuntimeService').getSessionBusyState(this.sessionId, { scope: 'foreground' }).busy
      if (this.execution && this.listener && settled) {
        this.listener.dispose()
        this.abandonExecution(this.execution.executionId, new Error('Live stream ended without terminal event'))
      } else if (this.pendingSettlement && settled) {
        this.pendingSettlement = false
        this.publishSession(true)
      }
      return
    }
    const liveRunId = manager.getActiveStreamRunId?.(this.topicId)
    if (this.listener?.current) {
      if (!liveRunId || this.listener.executionId === liveRunId) return
      // Keep the prior listener intact while its terminal dispatch/persistence is still delivering
      // onDone/onPaused/onError (e.g., a chained follow-up started during terminal broadcast).
      if (
        manager.hasTerminalDispatchInFlight?.(this.topicId) ||
        manager.hasTerminalPersistenceInFlight?.(this.topicId)
      ) {
        return
      }
      const staleExecutionId = this.listener.executionId
      this.listener.dispose()
      this.listener = undefined
      this.abandonExecution(staleExecutionId, new Error('Superseded by successor execution'))
    }
    const executionId = liveRunId ?? randomUUID()
    const listener = new RemoteAgentListener(this, executionId)
    this.listener = listener
    let attached = false
    try {
      attached = manager.addListener(this.topicId, listener)
    } catch (error) {
      listener.dispose()
      if (this.listener === listener) this.listener = undefined
      this.abandonExecution(listener.executionId, error)
      logger.error('Failed to attach remote journal listener', error as Error)
      return
    }
    if (!attached) {
      listener.dispose()
      if (this.listener === listener) this.listener = undefined
      return
    }
    if (listener.current) this.ensureExecution(listener.executionId)
  }

  abandonExecution(executionId: string, error: unknown): void {
    if (this.listener?.executionId === executionId) this.listener = undefined
    const execution = this.execution
    if (!execution || execution.executionId !== executionId) return
    this.execution = undefined
    const unsettled =
      hasUnsettledTopicWork(application.get('AiStreamManager'), this.topicId) ||
      application.get('AgentSessionRuntimeService').getSessionBusyState(this.sessionId, { scope: 'foreground' }).busy
    this.pendingSettlement = unsettled
    const message = error instanceof Error ? error.message : String(error)
    const persistenceFailure = toExecutionFailure(
      { name: error instanceof Error ? error.name : 'Error', message, stack: null },
      undefined,
      'host'
    )
    try {
      this.append({
        kind: 'execution.updated',
        payload: {
          executionId: execution.executionId,
          status: 'interrupted',
          messageId: execution.messageId ?? randomUUID(),
          durable: false,
          persistenceFailure,
          error: { reason: 'INTERNAL', message: safeSlice(message || 'Execution interrupted', 512) }
        }
      })
      for (const [approvalId, approval] of execution.approvals) {
        if (approval.status === 'pending') this.setInteractionStatus(approvalId, 'expired')
      }
      if (!unsettled) this.publishSession(true)
    } catch (cleanupError) {
      logger.error('Remote journal execution cleanup failed; resetting epoch', cleanupError as Error)
      this.reset()
    }
  }

  async startRun(
    text: string,
    expectedAgentId: string,
    onPersist: (tx: DbOrTx, reservation: { executionId: string; messageId: string; userMessageId: string }) => void,
    beforePersist?: () => void,
    attachments: CherryMessagePart[] = []
  ): Promise<{ started: true; executionId: string } | { started: false; reason: 'busy' | 'session-invalid' }> {
    const listener = new RemoteAgentListener(this, randomUUID())
    this.starting += 1
    try {
      const result = await startAgentSessionRun({
        sessionId: this.sessionId,
        runId: listener.executionId,
        userParts: [...(text.trim() ? [{ type: 'text' as const, text }] : []), ...attachments],
        listeners: [listener],
        requireIdle: { expectedAgentId },
        beforePersist,
        onPersist: (tx, messages) => {
          onPersist(tx, {
            executionId: listener.executionId,
            messageId: messages.assistantMessageId,
            userMessageId: messages.userMessageId
          })
        }
      })
      if (result.mode !== 'started') {
        listener.current = false
        return { started: false, reason: result.reason }
      }
      this.listener = listener
      if (listener.current) this.ensureExecution(listener.executionId)
      return { started: true, executionId: listener.executionId }
    } finally {
      this.starting -= 1
      this.lastUsedAt = Date.now()
    }
  }

  ensureExecution(executionId: string): LiveExecution {
    this.pendingSettlement = false
    if (this.execution?.executionId === executionId) return this.execution
    this.execution = {
      executionId,
      status: 'running',
      messageIds: new Set(),
      approvals: new Map(),
      toolInputs: new Map()
    }
    this.commitHistory()
    this.append({ kind: 'execution.updated', payload: { executionId, status: 'running', durable: false } })
    this.publishSession()
    return this.execution
  }

  liveInteraction(interactionId: string): { messageId: string; executionId: string; toolCallId: string } | undefined {
    const approval = this.execution?.approvals.get(interactionId)
    const messageId = this.interactionDetails.get(interactionId)?.messageId
    return approval && this.execution && messageId
      ? {
          messageId,
          executionId: this.execution.executionId,
          toolCallId: approval.toolCallId
        }
      : undefined
  }

  /** Live approvals with their full input; persisted approval cards are listed by agentQueries. */
  interactions(includeForm = true): AgentInteraction[] {
    return [...this.interactionDetails.values()].map(({ messageId, input, description }) => {
      return projectInteractionContent(messageId, input, description, this.pins, includeForm)
    })
  }

  markInteraction(interactionId: string, status: 'approved' | 'denied'): void {
    const execution = this.execution
    const approval = execution?.approvals.get(interactionId)
    if (!execution || !approval || approval.status !== 'pending') return
    approval.status = status
    this.setInteractionStatus(interactionId, status)
    this.settleApprovals(execution)
  }

  onApprovalResolved(listener: RemoteAgentListener, approvalId: string, toolCallId: string, approved: boolean): void {
    if (!this.execution || this.execution.executionId !== listener.executionId) return
    const status = approved ? 'approved' : 'denied'
    if (this.execution.approvals.has(approvalId)) {
      this.markInteraction(approvalId, status)
      return
    }
    for (const [id, approval] of this.execution.approvals) {
      if (approval.toolCallId === toolCallId) this.markInteraction(id, status)
    }
  }

  private setInteractionStatus(interactionId: string, status: 'approved' | 'denied' | 'expired'): void {
    const details = this.interactionDetails.get(interactionId)
    if (!details) return
    const current = details.description.summary
    details.description = describeInteraction(
      { ...current, revision: this.next(), status },
      current.toolName,
      details.input,
      undefined,
      details.providerMetadata
    )
    this.append({ kind: 'interaction.updated', payload: details.description.summary })
  }

  onMessage(listener: RemoteAgentListener, message: CherryUIMessage): void {
    const execution = this.ensureExecution(listener.executionId)
    const messageId = this.ensureMessage(execution, message.id)
    const revision = this.next()
    const parts = message.parts.map((source, index) => {
      const stable = message.partIds?.[index]
      const key = stable ? `${messageId}:part:${stable}` : `${messageId}:${index}`
      return { source, key, values: projectMessagePart(source, key, revision, message.metadata?.modelId) }
    })
    const keys = new Set(parts.flatMap(({ values }) => values.map(({ part }) => part.partId)))
    for (const key of listener.projectedPartIds.keys())
      if (key.startsWith(`${messageId}:`) && !keys.has(key)) listener.projectedPartIds.delete(key)
    for (const key of listener.slotProjectedKeys.keys())
      if (key.startsWith(`${messageId}:`)) listener.slotProjectedKeys.delete(key)
    for (const key of listener.placementAnchors.keys())
      if (key.startsWith(`${messageId}:`)) listener.placementAnchors.delete(key)
    for (const key of keys)
      if (!listener.projectedPartIds.has(key)) listener.projectedPartIds.set(key, `${messageId}:view:${randomUUID()}`)
    const selected = new Set([...keys].map((key) => listener.projectedPartIds.get(key)!))
    for (const partId of this.projection.messages[messageId].partIds) {
      if (selected.has(partId)) continue
      this.append({
        kind: 'part.removed',
        payload: {
          messageId,
          partId,
          baseRevision: this.projection.parts[partId].revision,
          revision: this.next(),
          messageBaseRevision: this.projection.messages[messageId].revision,
          messageRevision: this.next()
        }
      })
    }
    let after: string | null = null
    for (const { source, key, values } of parts) {
      const slotKeys = values.map(({ part }) => part.partId)
      for (const value of values) {
        const id = listener.projectedPartIds.get(value.part.partId)!
        this.publishProjectedPart(messageId, id, value, source, after)
        after = id
      }
      if (slotKeys.length > 0) {
        listener.slotProjectedKeys.set(key, new Set(slotKeys))
      } else {
        listener.slotProjectedKeys.delete(key)
        if (after) listener.placementAnchors.set(key, after)
      }
      this.observeTool(execution, source)
    }
    this.settleApprovals(execution)
  }

  onPart(listener: RemoteAgentListener, change: AgentPartChange): void {
    const execution = this.ensureExecution(listener.executionId)
    const messageId = this.ensureMessage(
      execution,
      change.type === 'part-open'
        ? change.messageId
        : change.type === 'part-add'
          ? change.placement.messageId
          : undefined
    )
    const key = `${messageId}:part:${change.partId}`
    const ids = listener.projectedPartIds
    const id = ids.get(key)
    switch (change.type) {
      case 'part-open': {
        if (id) return
        const partId = `${messageId}:view:${randomUUID()}`
        ids.set(key, partId)
        listener.slotProjectedKeys.set(key, new Set([key]))
        listener.placementAnchors.delete(key)
        this.createPart(messageId, {
          partId,
          revision: this.next(),
          kind: change.kind,
          content: { text: '' },
          state: 'streaming'
        })
        return
      }
      case 'part-append':
        if (id) this.appendText(messageId, id, change.text)
        return
      case 'part-finish':
        if (id) this.completePart(messageId, id)
        return
      case 'part-correct':
      case 'part-add':
      case 'part-put': {
        const nextValues = projectMessagePart(change.part, key, this.next())
        const nextKeys = new Set(nextValues.map(({ part }) => part.partId))
        const anchor = ids.get(`${key}:in`) ?? listener.placementAnchors.get(key)
        let after = anchor && this.projection.parts[anchor] ? anchor : undefined
        const prevKeys = listener.slotProjectedKeys.get(key)
        if (prevKeys) {
          for (const mappedKey of prevKeys) {
            if (nextKeys.has(mappedKey)) continue
            const mappedPartId = ids.get(mappedKey)
            ids.delete(mappedKey)
            if (!mappedPartId || !this.projection.parts[mappedPartId]) continue
            this.append({
              kind: 'part.removed',
              payload: {
                messageId,
                partId: mappedPartId,
                baseRevision: this.projection.parts[mappedPartId].revision,
                revision: this.next(),
                messageBaseRevision: this.projection.messages[messageId].revision,
                messageRevision: this.next()
              }
            })
          }
        }
        for (const value of nextValues) {
          const partKey = value.part.partId
          const partId = ids.get(partKey) ?? `${messageId}:view:${randomUUID()}`
          ids.set(partKey, partId)
          this.publishProjectedPart(messageId, partId, value, change.part, after)
          after = partId
        }
        if (nextKeys.size > 0) {
          listener.slotProjectedKeys.set(key, nextKeys)
          listener.placementAnchors.delete(key)
        } else {
          listener.slotProjectedKeys.delete(key)
        }
        this.observeTool(execution, change.part)
        this.settleApprovals(execution)
        return
      }
      default:
        change satisfies never
    }
  }

  private publishProjectedPart(
    messageId: string,
    partId: string,
    { part: projected, text }: ProjectedPart,
    source: CherryMessagePart,
    after?: string | null
  ): void {
    projected.partId = partId
    if (projected.kind === 'file') {
      projected.ref = { ...projected.ref, contentId: partId }
    } else if ('ref' in projected.content) {
      projected.content = { ref: { ...projected.content.ref, contentId: partId } }
    }
    const part: AgentPart =
      projected.kind === 'text' || projected.kind === 'reasoning'
        ? {
            ...projected,
            state: 'state' in source && source.state === 'streaming' ? 'streaming' : 'completed'
          }
        : projected
    const previous = this.projection.parts[part.partId]
    if (
      previous &&
      textOf(previous) === text &&
      isDeepStrictEqual(previous, {
        ...part,
        revision: previous.revision,
        ...('content' in previous ? { content: previous.content } : {})
      })
    ) {
      return
    }
    if (part.kind === 'file' && source.type === 'file') {
      const meta = readCherryMeta(source)
      if (meta?.fileEntryId) {
        this.liveFiles.set(`${part.partId}:${part.ref.revision}`, {
          fileEntryId: meta.fileEntryId,
          remoteAttachment: meta.remoteAttachment
        })
      } else {
        const inlineBytes = decodeInlineDataUrl(source.url)
        if (inlineBytes) this.pins.set(`${part.partId}:${part.ref.revision}`, inlineBytes)
      }
    }
    if (text.length > INLINE_TEXT_LIMIT) this.pins.set(`${part.partId}:${part.revision}`, utf8(text))
    if (previous) this.append({ kind: 'part.replaced', payload: { messageId, baseRevision: previous.revision, part } })
    else this.createPart(messageId, part, after)
  }

  private observeTool(execution: LiveExecution, part: CherryMessagePart): void {
    if (!isToolUIPart(part)) return
    execution.toolInputs.set(part.toolCallId, {
      toolName: getToolName(part),
      input: part.input,
      commandPolicy: interactionCommandPolicy(part),
      providerMetadata: part.callProviderMetadata
    })
    if (typeof part.approval?.approved === 'boolean') {
      const status = part.approval.approved ? 'approved' : 'denied'
      if (part.approval.id && execution.approvals.has(part.approval.id)) {
        this.markInteraction(part.approval.id, status)
      } else {
        for (const [id, approval] of execution.approvals) {
          if (approval.toolCallId === part.toolCallId) this.markInteraction(id, status)
        }
      }
      return
    }
    if (part.state !== 'output-available' && part.state !== 'output-denied') return
    for (const [id, approval] of execution.approvals)
      if (approval.toolCallId === part.toolCallId)
        this.markInteraction(id, part.state === 'output-denied' ? 'denied' : 'approved')
  }

  private settleApprovals(execution: LiveExecution): void {
    if (
      execution.status === 'awaiting-approval' &&
      ![...execution.approvals.values()].some((approval) => approval.status === 'pending')
    )
      this.setStatus(execution, 'running')
  }

  onChunk(listener: RemoteAgentListener, chunk: UIMessageChunk, anchorMessageId?: string): void {
    const execution = this.ensureExecution(listener.executionId)
    const messageId = this.ensureMessage(
      execution,
      anchorMessageId ?? (chunk.type === 'start' ? chunk.messageId : undefined)
    )
    switch (chunk.type) {
      case 'text-start':
      case 'reasoning-start':
        this.createPart(messageId, {
          partId: `${messageId}:${chunk.type === 'text-start' ? 'text' : 'reasoning'}:${chunk.id}`,
          revision: this.next(),
          executionId: execution.executionId,
          kind: chunk.type === 'text-start' ? 'text' : 'reasoning',
          content: { text: '' },
          state: 'streaming'
        })
        return
      case 'text-delta':
      case 'reasoning-delta': {
        const kind = chunk.type === 'text-delta' ? 'text' : 'reasoning'
        const partId = `${messageId}:${kind}:${chunk.id}`
        if (!this.projection.parts[partId])
          this.createPart(messageId, {
            partId,
            revision: this.next(),
            executionId: execution.executionId,
            kind,
            content: { text: '' },
            state: 'streaming'
          })
        this.appendText(messageId, partId, chunk.delta)
        return
      }
      case 'text-end':
      case 'reasoning-end':
        this.completePart(messageId, `${messageId}:${chunk.type === 'text-end' ? 'text' : 'reasoning'}:${chunk.id}`)
        return
      case 'tool-input-start':
        this.createPart(messageId, {
          partId: wireToolPartId(messageId, chunk.toolCallId, 'in'),
          revision: this.next(),
          executionId: execution.executionId,
          toolCallId: wireToolCallId(chunk.toolCallId),
          kind: 'tool-input',
          toolName: wireToolName(chunk.toolName),
          content: { text: '' },
          state: 'streaming'
        })
        return
      case 'tool-input-delta':
        this.appendText(messageId, wireToolPartId(messageId, chunk.toolCallId, 'in'), chunk.inputTextDelta)
        return
      case 'tool-input-available':
      case 'tool-input-error': {
        const chunkProviderMetadata = 'providerMetadata' in chunk ? chunk.providerMetadata : undefined
        execution.toolInputs.set(chunk.toolCallId, {
          toolName: chunk.toolName,
          input: chunk.input,
          commandPolicy: interactionCommandPolicy(chunk),
          providerMetadata: chunkProviderMetadata
        })
        this.replaceTool(
          messageId,
          wireToolPartId(messageId, chunk.toolCallId, 'in'),
          formatRemoteExternalToolName(chunk.toolName, chunk.input, chunkProviderMetadata),
          chunk.toolCallId,
          'tool-input',
          JSON.stringify(formatRemoteExternalToolInput(chunk.input, chunkProviderMetadata)),
          'completed'
        )
        if (chunk.type === 'tool-input-available') {
          for (const [approvalId, approval] of execution.approvals) {
            if (approval.toolCallId === chunk.toolCallId && approval.status === 'pending')
              this.markInteraction(approvalId, 'approved')
          }
        }
        if (chunk.type === 'tool-input-error')
          this.replaceTool(
            messageId,
            wireToolPartId(messageId, chunk.toolCallId, 'out'),
            formatRemoteExternalToolName(chunk.toolName, chunk.input, chunkProviderMetadata),
            chunk.toolCallId,
            'tool-output',
            JSON.stringify(chunk.errorText),
            'failed'
          )
        return
      }
      case 'tool-output-available':
      case 'tool-output-error':
      case 'tool-output-denied': {
        const input = execution.toolInputs.get(chunk.toolCallId)
        const failed = chunk.type !== 'tool-output-available'
        const text = JSON.stringify(
          chunk.type === 'tool-output-available'
            ? (chunk.output ?? null)
            : chunk.type === 'tool-output-error'
              ? chunk.errorText
              : 'denied'
        )
        this.replaceTool(
          messageId,
          wireToolPartId(messageId, chunk.toolCallId, 'out'),
          input ? formatRemoteExternalToolName(input.toolName, input.input, input.providerMetadata) : 'tool',
          chunk.toolCallId,
          'tool-output',
          text,
          failed ? 'failed' : 'completed'
        )
        if (chunk.type === 'tool-output-available' || chunk.type === 'tool-output-denied') {
          for (const [approvalId, approval] of execution.approvals) {
            if (approval.toolCallId === chunk.toolCallId)
              this.markInteraction(approvalId, chunk.type === 'tool-output-denied' ? 'denied' : 'approved')
          }
        }
        this.settleApprovals(execution)
        return
      }
      case 'tool-approval-request': {
        const tool = execution.toolInputs.get(chunk.toolCallId)
        const pending = toolApprovalRegistry.peekCall(chunk.approvalId)
        const registered = pending?.sessionId === this.sessionId ? pending : undefined
        const input = registered?.originalInput ?? tool?.input
        const description = describeInteraction(
          {
            interactionId: chunk.approvalId,
            revision: this.next(),
            executionId: execution.executionId,
            toolCallId: wireToolCallId(chunk.toolCallId),
            status: 'pending'
          },
          registered?.toolName ?? tool?.toolName,
          input,
          tool?.commandPolicy,
          tool?.providerMetadata
        )
        this.interactionDetails.set(chunk.approvalId, {
          messageId,
          input,
          providerMetadata: tool?.providerMetadata,
          description
        })
        execution.approvals.set(chunk.approvalId, { toolCallId: chunk.toolCallId, status: 'pending' })
        this.append({ kind: 'interaction.updated', payload: description.summary })
        this.setStatus(execution, 'awaiting-approval')
        return
      }
      case 'file':
        this.createPart(messageId, {
          partId: `${messageId}:file:${this.next()}`,
          revision: this.next(),
          executionId: execution.executionId,
          kind: 'data',
          name: 'file',
          content: { text: JSON.stringify({ mediaType: chunk.mediaType }) }
        })
        return
      case 'source-url':
      case 'source-document':
        this.createPart(messageId, {
          partId: `${messageId}:source:${chunk.sourceId}`,
          revision: this.next(),
          executionId: execution.executionId,
          kind: 'data',
          name: chunk.type,
          content: { text: safeSlice(JSON.stringify(chunk), INLINE_TEXT_LIMIT) }
        })
        return
      case 'error':
        return
      default:
        return
    }
  }

  onTerminal(listener: RemoteAgentListener, result: StreamDoneResult | StreamPausedResult | StreamErrorResult): void {
    if (!listener.current || (this.execution && this.execution.executionId !== listener.executionId)) return
    const execution = this.ensureExecution(listener.executionId)
    listener.current = false
    if (this.listener === listener) this.listener = undefined
    const saved =
      result.persistence?.status === 'saved' && 'historyRevision' in result.persistence.message
        ? result.persistence.message
        : undefined
    const anchor = saved?.messageId ?? result.finalMessage?.id ?? result.anchorMessageId ?? execution.messageId
    if (!anchor) throw new Error('Terminal execution has no assistant message identity')
    const messageId = this.ensureMessage(execution, anchor)
    const failure =
      result.status === 'error' ? (result.failure ?? toExecutionFailure(result.error, result.modelId)) : undefined
    const persistenceFailure =
      result.persistence?.status === 'failed'
        ? result.persistence.failure
        : saved
          ? undefined
          : toExecutionFailure(
              { name: 'PersistenceError', message: 'Execution result was not saved', stack: null },
              result.modelId,
              'host'
            )
    const stored = saved ? agentSessionMessageService.getSessionMessage(this.sessionId, messageId) : undefined
    const stats = stored
      ? stored.stats
      : {
          ...result.finalMessage?.metadata?.stats,
          ...(result.runtimeTiming ? { runtimeTiming: result.runtimeTiming } : {})
        }
    const model = toMessageModel(
      stored ?? {
        modelId: result.modelId ?? result.finalMessage?.metadata?.modelId,
        messageSnapshot: result.finalMessage?.metadata?.messageSnapshot
      }
    )
    const usage = toMessageUsage(stats)
    const status = result.status === 'success' ? 'completed' : result.status === 'paused' ? 'cancelled' : 'failed'
    const message = this.projection.messages[messageId]
    if (message)
      this.append({
        kind: 'message.updated',
        payload: {
          baseRevision: message.revision,
          message: {
            ...message,
            revision: this.next(),
            ...(usage ? { usage } : {}),
            ...(model ? { model } : {}),
            status: result.status === 'error' ? 'error' : result.status === 'paused' ? 'paused' : 'success',
            ...(failure ? { failure } : {})
          }
        }
      })
    this.append({
      kind: 'execution.updated',
      payload: {
        executionId: execution.executionId,
        status,
        messageId,
        durable: Boolean(saved),
        ...(saved
          ? { history: { messageRevision: saved.messageRevision, historyRevision: saved.historyRevision } }
          : {}),
        ...(persistenceFailure ? { persistenceFailure } : {}),
        ...(failure ? { failure, error: { reason: 'INTERNAL', message: safeSlice(failure.message, 512) } } : {})
      }
    })
    const committed = saved ? this.commitHistory() : new Set<string>()
    if (saved) committed.add(saved.messageId)
    this.execution = undefined
    for (const [approvalId, approval] of execution.approvals) {
      if (approval.status === 'pending') this.setInteractionStatus(approvalId, 'expired')
    }
    for (const messageId of execution.messageIds) {
      if (!committed.has(messageId)) continue
      const message = this.projection.messages[messageId]
      if (!message) continue
      this.append({
        kind: 'message.removed',
        payload: { messageId, baseRevision: message.revision, revision: this.next() }
      })
    }
    this.publishSession()
    const manager = application.get('AiStreamManager')
    const liveRunId = manager.getActiveStreamRunId?.(this.topicId)
    if (manager.hasLiveStream(this.topicId) && (!liveRunId || liveRunId !== execution.executionId)) {
      this.poll()
    }
  }

  dispose(): void {
    this.listener?.dispose()
    this.observers.clear()
  }

  private next(): string {
    return String(++this.revision)
  }

  private emptyProjection(): AgentProjection {
    const session = toSessionSummary(getSession(this.sessionId), this.execution?.executionId, {
      includeControls: true,
      pendingInteractionCount: countPendingInteractionsForSession(this.sessionId)
    })
    if (!session) throw new RemoteRpcError('NOT_FOUND', 'Session has no agent')
    return {
      cursor: { sessionId: this.sessionId, streamEpoch: this.epoch, seq: '0' },
      session,
      executions: Object.create(null),
      messages: Object.create(null),
      parts: Object.create(null),
      interactions: Object.create(null),
      tombstones: []
    }
  }

  publishSession(messagesChanged = false): void {
    const manager = application.get('AiStreamManager')
    const unsettled =
      hasUnsettledTopicWork(manager, this.topicId) ||
      application.get('AgentSessionRuntimeService').getSessionBusyState(this.sessionId, { scope: 'foreground' }).busy
    if (this.pendingSettlement) {
      if (unsettled) return
      this.pendingSettlement = false
      messagesChanged = true
    }
    let entity
    try {
      entity = getSession(this.sessionId)
    } catch (error) {
      if (error instanceof RemoteRpcError && error.data.reason === 'NOT_FOUND') return
      throw error
    }
    if (messagesChanged && !this.execution && !this.starting && !manager.hasLiveStream(this.topicId) && !unsettled) {
      this.commitHistory()
    }
    const session = toSessionSummary(entity, this.execution?.executionId, {
      includeControls: true,
      pendingInteractionCount: countPendingInteractionsForSession(this.sessionId)
    })
    if (!session) return
    const next = { ...session, historyRevision: this.projection.session.historyRevision }
    if (isDeepStrictEqual(next, this.projection.session)) return
    this.append({
      kind: 'session.updated',
      payload: next
    })
  }

  /** Durable rows changed since the last committed revision; transcript timestamps own historyRevision. */
  private commitHistory(): Set<string> {
    const session = getSession(this.sessionId)
    const previous = Number(this.projection.session.historyRevision)
    const historyRevision = historyRevisionOf(session)
    if (Number(historyRevision) <= previous) return new Set()
    const messages = agentSessionMessageService.listUpdatedMessageRevisions(this.sessionId, previous)
    this.append({
      kind: 'history.committed',
      payload: {
        historyRevision,
        ...(this.execution ? { executionId: this.execution.executionId } : {}),
        messages: messages.map((message) => ({ messageId: message.id, revision: revisionOf(message.updatedAt) }))
      }
    })
    return new Set(messages.map((message) => message.id))
  }

  private ensureMessage(execution: LiveExecution, messageId?: string): string {
    if (execution.messageId && (!messageId || messageId === execution.messageId)) return execution.messageId
    const id = messageId ?? randomUUID()
    execution.messageId = id
    execution.messageIds.add(id)
    if (!this.projection.messages[id] && !this.projection.tombstones.includes(id))
      this.append({
        kind: 'message.created',
        payload: { messageId: id, revision: this.next(), role: 'assistant', partIds: [], status: 'pending' }
      })
    this.append({
      kind: 'execution.updated',
      payload: { executionId: execution.executionId, status: execution.status, messageId: id, durable: false }
    })
    return id
  }

  private setStatus(execution: LiveExecution, status: AgentExecution['status']): void {
    execution.status = status
    this.append({
      kind: 'execution.updated',
      payload: {
        executionId: execution.executionId,
        status,
        durable: false,
        ...(execution.messageId ? { messageId: execution.messageId } : {})
      }
    })
  }

  private createPart(messageId: string, part: AgentPart, after?: string | null): void {
    const message = this.projection.messages[messageId]
    if (!message || this.projection.parts[part.partId]) return
    this.append({
      kind: 'part.created',
      payload: {
        messageId,
        afterPartId: after === undefined ? (message.partIds.at(-1) ?? null) : after,
        messageBaseRevision: message.revision,
        messageRevision: this.next(),
        part
      }
    })
  }

  private appendText(messageId: string, partId: string, delta: string): void {
    for (const piece of pieces(delta)) {
      const part = this.projection.parts[partId]
      const text = textOf(part)
      if (!part || text === undefined || !('state' in part) || part.state !== 'streaming') return
      this.append({
        kind: 'part.append',
        payload: {
          messageId,
          partId,
          baseRevision: part.revision,
          revision: this.next(),
          offsetUtf8: String(textByteLength(part, text)),
          text: piece
        }
      })
    }
  }

  private completePart(messageId: string, partId: string): void {
    const part = this.projection.parts[partId]
    const text = textOf(part)
    if (!part || text === undefined || !('state' in part) || part.state !== 'streaming') return
    const bytes = utf8(text)
    this.append({
      kind: 'part.completed',
      payload: {
        messageId,
        partId,
        baseRevision: part.revision,
        revision: this.next(),
        byteLength: String(bytes.length),
        sha256: sha256(bytes)
      }
    })
  }

  private replaceTool(
    messageId: string,
    partId: string,
    toolName: string,
    toolCallId: string,
    kind: 'tool-input' | 'tool-output',
    text: string,
    state: 'completed' | 'failed'
  ): void {
    const revision = this.next()
    if (text.length > INLINE_TEXT_LIMIT) this.pins.set(`${partId}:${revision}`, utf8(text))
    const content = contentOf(partId, revision, text)
    const executionId = this.execution?.executionId
    const wireName = wireToolName(toolName)
    const wireCallId = wireToolCallId(toolCallId)
    const part: AgentPart =
      kind === 'tool-input'
        ? {
            partId,
            revision,
            executionId,
            toolCallId: wireCallId,
            kind,
            toolName: wireName,
            content,
            state: 'completed'
          }
        : { partId, revision, executionId, toolCallId: wireCallId, kind, toolName: wireName, content, state }
    const existing = this.projection.parts[partId]
    if (existing) this.append({ kind: 'part.replaced', payload: { messageId, baseRevision: existing.revision, part } })
    else this.createPart(messageId, part)
  }

  private append(pending: PendingEvent): void {
    const event: AgentEvent = { ...pending, seq: String(this.seq + 1) }
    const part = pending.kind === 'part.created' || pending.kind === 'part.replaced' ? pending.payload.part : undefined
    const ref = part && part.kind !== 'file' && 'ref' in part.content ? part.content.ref : undefined
    const key = ref ? `${ref.contentId}:${ref.revision}` : undefined
    const bytes = key ? this.pins.get(key) : undefined
    const reason = this.writeEvent(event, ref && key && bytes ? { [key]: bytes } : {})
    if (reason) {
      logger.error('Remote journal rejected its own event; starting a new epoch', {
        sessionId: this.sessionId,
        kind: event.kind,
        reason
      })
      this.reset()
      return
    }
    // The owner retains current values independently of replay pins, including completed tool output.
    if (part && bytes) {
      this.projection.parts[part.partId] = { ...part, content: { text: new TextDecoder().decode(bytes) } }
    }
    if (
      this.liveFiles.size &&
      (pending.kind === 'message.removed' || pending.kind === 'part.removed' || pending.kind === 'part.replaced')
    ) {
      for (const liveKey of this.liveFiles.keys()) {
        const split = liveKey.lastIndexOf(':')
        const livePart = this.projection.parts[liveKey.slice(0, split)]
        if (!livePart || livePart.kind !== 'file' || livePart.ref.revision !== liveKey.slice(split + 1))
          this.liveFiles.delete(liveKey)
      }
    }
    this.seq += 1
    const eventBytes = utf8(JSON.stringify(event)).length
    this.entries.push({ event, bytes: eventBytes, at: Date.now(), contentKey: key })
    this.retainedBytes += eventBytes + (bytes?.byteLength ?? 0)
    this.lastUsedAt = Date.now()
    this.evict()
    this.onAppend()
    for (const observer of this.observers) observer()
  }

  private reset(): void {
    this.epoch = randomUUID()
    this.seq = 0
    this.entries = []
    this.retainedBytes = 0
    this.pins.clear()
    this.liveFiles.clear()
    this.interactionDetails.clear()
    this.pendingSettlement = false
    this.projection = this.emptyProjection()
    this.writeEvent = createAgentJournalWriter(this.projection, integrity)
    if (this.execution) {
      this.execution.messageId = undefined
      this.execution.messageIds.clear()
    }
    for (const observer of this.observers) observer()
  }

  private evict(): void {
    const cutoff = Date.now() - remoteLimits.replayMs
    while (this.entries.length && (this.retainedBytes > remoteLimits.replayBytes || this.entries[0].at < cutoff)) {
      this.evictFirst()
    }
  }

  private evictFirst(): void {
    const entry = this.entries.shift()!
    this.retainedBytes -= entry.bytes
    if (entry.contentKey) {
      this.retainedBytes -= this.pins.get(entry.contentKey)?.byteLength ?? 0
      this.pins.delete(entry.contentKey)
    }
  }
}

class RemoteAgentListener implements StreamListener {
  readonly id: string
  readonly terminalPhase = 'cleanup' as const
  current = true
  readonly projectedPartIds = new Map<string, string>()
  readonly slotProjectedKeys = new Map<string, Set<string>>()
  readonly placementAnchors = new Map<string, string>()
  private projected = false
  private pending?: PendingDelta
  private pendingStartedAt = 0
  private flushTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly journal: SessionJournal,
    readonly executionId: string
  ) {
    this.id = `remote:${executionId}`
  }

  readonly content: NonNullable<StreamListener['content']> = {
    snapshot: (message, source) => {
      if (!this.current || source !== 'messages') return
      this.projected = true
      this.guard(() => {
        this.flushPending()
        this.journal.onMessage(this, message)
      })
    },
    part: (change) => {
      if (!this.current) return
      this.projected = true
      this.guard(() => {
        if (change.type !== 'part-append') {
          this.flushPending()
          this.journal.onPart(this, change)
          return
        }
        this.queueDelta(
          { source: 'part', partId: change.partId, text: change.text },
          (pending) => pending.source === 'part' && pending.partId === change.partId
        )
      })
    }
  }

  onApprovalResolved(approvalId: string, toolCallId: string, approved: boolean): void {
    if (!this.current) return
    this.guard(() => {
      this.flushPending()
      this.journal.onApprovalResolved(this, approvalId, toolCallId, approved)
    })
  }

  onChunk(chunk: UIMessageChunk, _sourceModelId?: unknown, anchorMessageId?: string): void {
    if (!this.current) return
    if (this.projected && chunk.type !== 'tool-approval-request') return
    this.guard(() => {
      if (chunk.type !== 'text-delta' && chunk.type !== 'reasoning-delta' && chunk.type !== 'tool-input-delta') {
        this.flushPending()
        this.journal.onChunk(this, chunk, anchorMessageId)
        return
      }
      const identifier = chunk.type === 'tool-input-delta' ? chunk.toolCallId : chunk.id
      const text = chunk.type === 'tool-input-delta' ? chunk.inputTextDelta : chunk.delta
      this.queueDelta(
        { source: 'chunk', type: chunk.type, identifier, anchorMessageId, text },
        (pending) =>
          pending.source === 'chunk' &&
          pending.type === chunk.type &&
          pending.identifier === identifier &&
          pending.anchorMessageId === anchorMessageId
      )
    })
  }
  private queueDelta(next: PendingDelta, sameTarget: (pending: PendingDelta) => boolean): void {
    if (this.pending && (!sameTarget(this.pending) || this.pending.text.length + next.text.length > APPEND_CHARS))
      this.flushPending()
    if (this.pending) this.pending.text += next.text
    else {
      this.pending = next
      this.pendingStartedAt = performance.now()
      this.flushTimer = setTimeout(() => this.guard(() => this.flushPending()), COALESCE_WINDOW_MS)
      this.flushTimer.unref()
    }
    if (this.pending.text.length >= APPEND_CHARS || performance.now() - this.pendingStartedAt >= COALESCE_WINDOW_MS)
      this.flushPending()
  }
  onDone(result: StreamDoneResult): void {
    this.onTerminal(result)
  }
  onPaused(result: StreamPausedResult): void {
    this.onTerminal(result)
  }
  onError(result: StreamErrorResult): void {
    this.onTerminal(result)
  }
  dispose(): void {
    this.current = false
    this.pending = undefined
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = undefined
  }
  private onTerminal(result: StreamDoneResult | StreamPausedResult | StreamErrorResult): void {
    this.guard(() => {
      this.flushPending()
      if (this.projected && result.finalMessage) this.journal.onMessage(this, result.finalMessage)
      this.journal.onTerminal(this, result)
    })
  }
  private flushPending(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = undefined
    const pending = this.pending
    this.pending = undefined
    if (!pending || !this.current) return
    if (pending.source === 'part') {
      this.journal.onPart(this, { type: 'part-append', partId: pending.partId, text: pending.text })
      return
    }
    const chunk: UIMessageChunk =
      pending.type === 'tool-input-delta'
        ? { type: pending.type, toolCallId: pending.identifier, inputTextDelta: pending.text }
        : { type: pending.type, id: pending.identifier, delta: pending.text }
    this.journal.onChunk(this, chunk, pending.anchorMessageId)
  }
  private guard(fn: () => void): void {
    try {
      fn()
    } catch (error) {
      this.dispose()
      this.journal.abandonExecution(this.executionId, error)
      logger.error('Remote journal projection failed', error as Error)
    }
  }
  isAlive(): boolean {
    return this.current
  }
}

/** Shared journals: one per session regardless of how many devices subscribe. */
export class RemoteAgentHub {
  readonly uploads = new RemoteUploads()
  readonly catalogTracker = new RemoteCatalogTracker()
  private readonly journals = new Map<string, SessionJournal>()
  private readonly evictionListeners = new Set<(sessionId: string) => void>()

  onEvict(listener: (sessionId: string) => void): () => void {
    this.evictionListeners.add(listener)
    return () => this.evictionListeners.delete(listener)
  }

  publishSession(sessionId: string, messagesChanged = false): void {
    this.journals.get(sessionId)?.publishSession(messagesChanged)
  }

  forEachOpenSession(fn: (sessionId: string) => void): void {
    for (const sessionId of this.journals.keys()) fn(sessionId)
  }

  sessionAgentId(sessionId: string): string | undefined {
    return this.journals.get(sessionId)?.projection.session.agentId
  }

  evictSession(sessionId: string): void {
    const journal = this.journals.get(sessionId)
    if (journal) {
      journal.dispose()
      this.journals.delete(sessionId)
    }
    for (const listener of [...this.evictionListeners]) listener(sessionId)
  }

  peekJournal(sessionId: string): SessionJournal | undefined {
    return this.journals.get(sessionId)
  }

  journal(sessionId: string): SessionJournal {
    let journal = this.journals.get(sessionId)
    if (!journal) {
      if (this.journals.size >= MAX_JOURNALS) {
        const oldest = [...this.journals.values()]
          .filter((value) => value.disposable)
          .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0]
        if (!oldest) throw new RemoteRpcError('RESOURCE_EXHAUSTED', 'Too many retained session journals')
        oldest.dispose()
        this.journals.delete(oldest.sessionId)
      }
      journal = new SessionJournal(sessionId, () => this.enforceReplayBudget())
      this.journals.set(sessionId, journal)
    }
    journal.lastUsedAt = Date.now()
    journal.poll()
    return journal
  }

  activeExecutionId(sessionId: string): string | undefined {
    const topicId = buildAgentSessionTopicId(sessionId)
    const manager = application.get('AiStreamManager')
    const journal = this.journals.get(sessionId)
    if (journal) {
      journal.poll()
      return journal.activeExecutionId
    }
    if (typeof manager.getActiveStreamRunId === 'function') {
      return manager.getActiveStreamRunId(topicId)
    }
    const busy =
      manager.hasLiveStream(topicId) ||
      application.get('AgentSessionRuntimeService').getSessionBusyState(sessionId, { scope: 'foreground' }).busy
    return busy ? this.journal(sessionId).activeExecutionId : undefined
  }

  isIdle(): boolean {
    return this.journals.size === 0
  }

  sweep(): void {
    this.uploads.sweep()
    for (const journal of this.journals.values()) {
      if (journal.disposable && journal.lastUsedAt <= Date.now() - remoteLimits.replayMs) {
        journal.dispose()
        this.journals.delete(journal.sessionId)
      } else journal.poll()
    }
  }

  private enforceReplayBudget(): void {
    const journals = [...this.journals.values()].sort((a, b) => a.oldestReplayAt - b.oldestReplayAt)
    let excess = journals.reduce((bytes, journal) => bytes + journal.replayBytes, 0) - remoteLimits.globalReplayBytes
    for (const journal of journals) {
      if (excess <= 0) break
      const before = journal.replayBytes
      journal.trimReplay(Math.max(0, before - excess))
      excess -= before - journal.replayBytes
    }
  }

  dispose(): void {
    for (const journal of this.journals.values()) journal.dispose()
    this.journals.clear()
  }
}

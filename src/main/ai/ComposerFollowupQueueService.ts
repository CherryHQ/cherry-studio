import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { application } from '@application'
import { loggerService } from '@logger'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'
import {
  COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY,
  COMPOSER_FOLLOWUPS_CACHE_KEY,
  type ComposerFollowupDraft,
  type ComposerFollowupQueueItem,
  type ComposerFollowupQueueSnapshot
} from '@shared/ai/composerFollowups'
import type { AiStreamOpenResponse, ComposerQueuedAttachment, ComposerQueuedMessagePayload } from '@shared/ai/transport'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import type { ServiceTierSelection } from '@shared/data/types/model'
import { readCherryMeta, withCherryMeta } from '@shared/data/types/uiParts'
import type { WindowId } from '@shared/ipc/types'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { type CanonicalFilePath, canonicalizeFilePath, toFileUrl } from '@shared/utils/file'

import {
  BaseService,
  DependsOn,
  type Disposable,
  Emitter,
  type Event,
  Injectable,
  Phase,
  ServicePhase
} from '../core/lifecycle'
import { agentSessionService } from '../data/services/AgentSessionService'
import { getMetadataByPath } from '../services/file'
import { isSameOrInside } from '../utils/file'
import type { MainDispatchRequest, StreamListener } from './streamManager'

const logger = loggerService.withContext('ComposerFollowupQueueService')

const backgroundListener: StreamListener = {
  id: 'composer-followup-queue',
  onChunk: () => {},
  onDone: () => {},
  onPaused: () => {},
  onError: () => {},
  isAlive: () => false
}

export interface ComposerFollowupQueueItemWithRevision extends ComposerFollowupQueueItem {
  revision: number
  /** Preassigned user message ID for remote-enqueued items so presence/receipts correlate on dispatch. */
  userMessageId?: string
}

export interface ComposerFollowupSendOptions {
  expectedRevision?: number
  requireBusy?: boolean
  requireNativeSteer?: boolean
  expectedTurnId?: string
  verifyExecution?: () => boolean
  reasoningEffort?: ReasoningEffortOption
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
}

export interface ComposerFollowupQueueState {
  items: ComposerFollowupQueueItemWithRevision[]
  paused: boolean
  queueRevision: number
}

interface EditingFollowup {
  windowId: WindowId
}

interface QueueRecord {
  topicId: string
  statusTopicId: string
  items: ComposerFollowupQueueItemWithRevision[]
  queueRevision: number
  paused: boolean
  sendingIds: Set<string>
  editors: Map<string, EditingFollowup>
  retentions: Map<string, Map<string, Disposable>>
  unsubscribeStatus?: () => void
}

interface EnqueueInput {
  topicId: string
  statusTopicId?: string
  draft: ComposerFollowupDraft
  payload: ComposerQueuedMessagePayload
  consumeEditId?: string
  userMessageId?: string
}

interface EditOutgoingInput {
  id: string
  draft: ComposerFollowupDraft
  payload: ComposerQueuedMessagePayload
}

function cloneItem(item: ComposerFollowupQueueItemWithRevision): ComposerFollowupQueueItemWithRevision {
  return {
    ...item,
    draft: { ...item.draft, tokens: [...item.draft.tokens] },
    payload: {
      ...item.payload,
      userMessageParts: [...item.payload.userMessageParts],
      ...(item.payload.attachments ? { attachments: [...item.payload.attachments] } : {})
    }
  }
}

function collectTrustedPrePublishedParts(item: ComposerFollowupQueueItemWithRevision | undefined): FileUIPart[] {
  if (!item) return []
  const parts: FileUIPart[] = []
  for (const part of item.payload.userMessageParts) {
    if (part.type === 'file') parts.push(part)
  }
  for (const attachment of item.payload.attachments ?? []) {
    if (attachment.prePublishedPart) parts.push(attachment.prePublishedPart)
  }
  return parts
}

function hasTrustedRendererPrePublishedParts(
  payload: ComposerQueuedMessagePayload,
  trustedSource: ComposerFollowupQueueItemWithRevision | undefined
): boolean {
  const incoming = (payload.attachments ?? [])
    .map((attachment) => attachment.prePublishedPart)
    .filter((part): part is FileUIPart => part !== undefined)
  if (!incoming.length) return true
  const trusted = collectTrustedPrePublishedParts(trustedSource)
  if (!trusted.length) return false
  return incoming.every((candidate) => trusted.some((known) => isDeepStrictEqual(candidate, known)))
}

function collectPrePublishedFileEntryIds(payload: ComposerQueuedMessagePayload): Set<string> {
  const ids = new Set<string>()
  const collectPart = (part: CherryMessagePart) => {
    if (part.type !== 'file') return
    const meta = readCherryMeta(part)
    if (meta?.fileEntryId) ids.add(meta.fileEntryId)
    if (meta?.workingFileEntryId) ids.add(meta.workingFileEntryId)
  }
  for (const part of payload.userMessageParts) collectPart(part)
  for (const attachment of payload.attachments ?? []) {
    if (attachment.prePublishedPart) collectPart(attachment.prePublishedPart)
  }
  return ids
}

function isNonTemporaryRetentionError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Only automatic internal entries support temporary retention')
}

function disposeRetentionMap(retentions: Map<string, Disposable> | undefined): void {
  if (!retentions) return
  for (const handle of retentions.values()) {
    try {
      handle.dispose()
    } catch (error) {
      logger.warn('Failed to dispose follow-up temporary file retention', { error })
    }
  }
  retentions.clear()
}

function tryCanonicalizeFilePath(path: string): CanonicalFilePath | undefined {
  // Match `toPathKey` in renderer: leading `//` collapses to `/` in canonicalizeFilePath,
  // and UNC `\\server\share` paths throw because they have no canonical dedup key.
  if (path.startsWith('//')) return undefined
  try {
    return canonicalizeFilePath(path)
  } catch {
    return undefined
  }
}

function bytes(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (Array.isArray(data)) return Uint8Array.from(data)
  return undefined
}

@Injectable('ComposerFollowupQueueService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['AiStreamManager', 'FileManager', 'WindowManager'])
export class ComposerFollowupQueueService extends BaseService {
  private readonly queues = new Map<string, QueueRecord>()
  private readonly queueRevisions = new Map<string, number>()
  private readonly _onSessionChanged = new Emitter<string>()

  /** Fired whenever an agent session's composer follow-up queue changes membership. */
  public readonly onSessionChanged: Event<string> = this._onSessionChanged.event

  protected onInit(): void {
    const windows = application.get('WindowManager')
    const restoreWindowEdits = (windowId: WindowId) => {
      const releasedTopicIds: string[] = []
      for (const record of this.queues.values()) {
        let changed = false
        for (const [id, edit] of [...record.editors]) {
          if (edit.windowId !== windowId) continue
          record.editors.delete(id)
          changed = true
        }
        if (changed) {
          this.publish(record)
          releasedTopicIds.push(record.topicId)
        }
      }
      for (const topicId of releasedTopicIds) void this.maybeDrain(topicId)
    }
    this.registerDisposable(windows.onWindowDestroyed((window) => restoreWindowEdits(window.id)))
    this.registerDisposable(windows.onWindowReleasedToPool((window) => restoreWindowEdits(window.id)))
    this.registerDisposable(() => this.releaseAllRetentions())
  }

  protected override onStop(): void {
    this.releaseAllRetentions()
  }

  private releaseAllRetentions(): void {
    for (const record of this.queues.values()) {
      for (const handles of record.retentions.values()) disposeRetentionMap(handles)
      record.retentions.clear()
      record.unsubscribeStatus?.()
    }
    this.queues.clear()
  }

  private acquireFileRetentions(
    fileEntryIds: ReadonlySet<string>,
    existing?: Map<string, Disposable>
  ): Map<string, Disposable> {
    const next = new Map<string, Disposable>()
    const newlyAcquired: Disposable[] = []
    try {
      const fileManager = fileEntryIds.size > 0 ? application.get('FileManager') : undefined
      for (const id of fileEntryIds) {
        const reused = existing?.get(id)
        if (reused) {
          next.set(id, reused)
          continue
        }
        if (!fileManager || typeof fileManager.retainTemporaryEntry !== 'function') continue
        try {
          const handle = fileManager.retainTemporaryEntry(id)
          newlyAcquired.push(handle)
          next.set(id, handle)
        } catch (error) {
          if (isNonTemporaryRetentionError(error)) continue
          throw error
        }
      }
    } catch (error) {
      for (const handle of newlyAcquired) {
        try {
          handle.dispose()
        } catch {
          // Best-effort rollback of newly acquired temporary retentions.
        }
      }
      throw error
    }
    return next
  }

  private releaseDroppedRetentions(previous: Map<string, Disposable> | undefined, kept: Map<string, Disposable>): void {
    if (!previous) return
    for (const [id, handle] of previous) {
      if (kept.get(id) === handle) continue
      try {
        handle.dispose()
      } catch (error) {
        logger.warn('Failed to dispose dropped follow-up file retention', { id, error })
      }
    }
  }

  private releaseItemRetentions(record: QueueRecord, itemId: string): void {
    const handles = record.retentions.get(itemId)
    if (!handles) return
    record.retentions.delete(itemId)
    disposeRetentionMap(handles)
  }

  private statusKey(topicId: string) {
    return `topic.stream.statuses.${topicId}` as const
  }

  private nextQueueRevision(topicId: string): number {
    const next = (this.queueRevisions.get(topicId) ?? 0) + 1
    this.queueRevisions.set(topicId, next)
    return next
  }

  private recordFor(topicId: string, statusTopicId = topicId): QueueRecord {
    let record = this.queues.get(topicId)
    if (record) return record
    record = {
      topicId,
      statusTopicId,
      items: [],
      queueRevision: this.queueRevisions.get(topicId) ?? 0,
      paused: false,
      sendingIds: new Set(),
      editors: new Map(),
      retentions: new Map()
    }
    const cache = application.get('CacheService')
    record.unsubscribeStatus = cache.subscribeSharedChange(this.statusKey(statusTopicId), () => {
      void this.maybeDrain(topicId)
    })
    this.queues.set(topicId, record)
    return record
  }

  private existingRecord(topicId: string): QueueRecord | undefined {
    return this.queues.get(topicId)
  }

  private snapshotItems(record: QueueRecord): ComposerFollowupQueueItemWithRevision[] {
    return record.items.map((item) => ({
      ...cloneItem(item),
      ...(record.sendingIds.has(item.id) ? { sending: true as const } : {}),
      ...(record.editors.has(item.id) ? { editing: true as const } : {})
    }))
  }

  getSnapshot(topicId: string): ComposerFollowupQueueState {
    const record = this.existingRecord(topicId)
    if (!record) {
      return {
        items: [],
        paused: false,
        queueRevision: this.queueRevisions.get(topicId) ?? 0
      }
    }
    return {
      items: this.snapshotItems(record),
      paused: record.paused,
      queueRevision: record.queueRevision
    }
  }

  private publish(record: QueueRecord): void {
    const cache = application.get('CacheService')
    const key = COMPOSER_FOLLOWUPS_CACHE_KEY(record.topicId)
    record.queueRevision = this.nextQueueRevision(record.topicId)
    if (!record.items.length && !record.editors.size && !record.sendingIds.size) {
      cache.deleteShared(key)
      record.unsubscribeStatus?.()
      for (const handles of record.retentions.values()) disposeRetentionMap(handles)
      record.retentions.clear()
      this.queues.delete(record.topicId)
      this.notifyDeliveryQueue(record.topicId)
      return
    }
    const snapshot: ComposerFollowupQueueSnapshot = {
      items: this.snapshotItems(record),
      paused: record.paused,
      queueRevision: record.queueRevision
    }
    cache.setShared(key, snapshot)
    this.notifyDeliveryQueue(record.topicId)
  }

  /**
   * Durable cross-Session deliveries yield to the user's composer queue. A paused queue
   * does not block them, so a paused draft cannot starve background work forever.
   */
  hasRunnableItemsForSession(sessionId: string): boolean {
    for (const [key, record] of this.queues) {
      if (record.paused) continue
      if (!isAgentSessionTopic(key) || extractAgentSessionId(key) !== sessionId) continue
      if (record.items.length > 0 || record.sendingIds.size > 0) return true
    }
    return false
  }

  /** Wake delivery scheduling once the composer queue no longer owns the next turn. */
  private notifyDeliveryQueue(topicId: string): void {
    const baseTopicId = topicId.split(':edit:', 1)[0]
    if (isAgentSessionTopic(baseTopicId)) {
      this._onSessionChanged.fire(extractAgentSessionId(baseTopicId))
    }
    const record = this.existingRecord(topicId)
    if (record && !record.paused && (record.items.length > 0 || record.sendingIds.size > 0)) return
    if (!isAgentSessionTopic(topicId)) return
    application.getExisting('AgentSessionDeliveryService')?.kick(extractAgentSessionId(topicId))
  }

  enqueue(input: EnqueueInput, windowId?: WindowId): ComposerFollowupQueueItemWithRevision {
    const existingRecord = this.existingRecord(input.topicId)
    if (input.consumeEditId) {
      const edit = existingRecord?.editors.get(input.consumeEditId)
      if (!edit || edit.windowId !== windowId)
        throw new Error('Cannot consume a follow-up edit owned by another window')
    }
    const consumedItem = input.consumeEditId
      ? existingRecord?.items.find((candidate) => candidate.id === input.consumeEditId)
      : undefined
    // Renderer IPC may only round-trip prePublishedParts already owned by the edited main-process item.
    if (windowId !== undefined && !hasTrustedRendererPrePublishedParts(input.payload, consumedItem)) {
      throw new Error('Untrusted prePublishedPart attachment in renderer enqueue')
    }
    // Acquire file retentions before creating or mutating any queue state so failures stay atomic.
    const retentions = this.acquireFileRetentions(collectPrePublishedFileEntryIds(input.payload))
    const record = existingRecord ?? this.recordFor(input.topicId, input.statusTopicId ?? input.topicId)
    const userMessageId = input.userMessageId ?? consumedItem?.userMessageId
    const item: ComposerFollowupQueueItemWithRevision = {
      id: randomUUID(),
      revision: 0,
      ...(userMessageId ? { userMessageId } : {}),
      draft: input.draft,
      payload: input.payload
    }
    record.items.push(item)
    if (retentions.size > 0) record.retentions.set(item.id, retentions)
    if (input.consumeEditId) {
      const consumedIndex = record.items.findIndex((candidate) => candidate.id === input.consumeEditId)
      if (consumedIndex !== -1) record.items.splice(consumedIndex, 1)
      record.editors.delete(input.consumeEditId)
      this.releaseItemRetentions(record, input.consumeEditId)
    }
    this.publish(record)
    void this.maybeDrain(record.topicId)
    return cloneItem(item)
  }

  updateItem(
    topicId: string,
    id: string,
    expectedRevision: number,
    draft: ComposerFollowupDraft,
    payload: ComposerQueuedMessagePayload
  ): ComposerFollowupQueueItemWithRevision | null {
    const record = this.existingRecord(topicId)
    if (!record || record.sendingIds.has(id) || record.editors.has(id)) return null
    const index = record.items.findIndex((candidate) => candidate.id === id)
    if (index === -1) return null
    const current = record.items[index]
    if (current.revision !== expectedRevision) return null

    const previousRetentions = record.retentions.get(id)
    const nextRetentions = this.acquireFileRetentions(collectPrePublishedFileEntryIds(payload), previousRetentions)
    const updated: ComposerFollowupQueueItemWithRevision = {
      id: current.id,
      revision: current.revision + 1,
      ...(current.userMessageId ? { userMessageId: current.userMessageId } : {}),
      draft,
      payload
    }
    record.items[index] = updated
    if (nextRetentions.size > 0) record.retentions.set(id, nextRetentions)
    else record.retentions.delete(id)
    this.releaseDroppedRetentions(previousRetentions, nextRetentions)
    this.publish(record)
    return cloneItem(updated)
  }

  remove(topicId: string, id: string, options?: { expectedRevision?: number }): boolean {
    const record = this.existingRecord(topicId)
    if (!record || record.sendingIds.has(id)) return false
    const index = record.items.findIndex((item) => item.id === id)
    if (index === -1) return false
    if (options?.expectedRevision !== undefined && record.items[index].revision !== options.expectedRevision) {
      return false
    }
    record.items.splice(index, 1)
    record.editors.delete(id)
    this.releaseItemRetentions(record, id)
    this.publish(record)
    return true
  }

  reorder(topicId: string, before: string[], after: string[]): boolean {
    const record = this.existingRecord(topicId)
    if (!record) return false
    const current = record.items.map((item) => item.id)
    if (before.length !== current.length || before.some((id, index) => id !== current[index])) return false
    const byId = new Map(record.items.map((item) => [item.id, item]))
    if (after.length !== before.length || new Set(after).size !== after.length || after.some((id) => !byId.has(id))) {
      return false
    }
    record.items = after.map((id) => byId.get(id)!)
    this.publish(record)
    return true
  }

  setPaused(topicId: string, paused: boolean, options?: { expectedQueueRevision?: number }): boolean {
    const record = this.existingRecord(topicId)
    if (!record) return false
    if (options?.expectedQueueRevision !== undefined && record.queueRevision !== options.expectedQueueRevision) {
      return false
    }
    record.paused = paused
    this.publish(record)
    if (!paused) void this.maybeDrain(topicId)
    return true
  }

  beginEdit(topicId: string, id: string, windowId: WindowId, outgoing?: EditOutgoingInput) {
    const record = this.existingRecord(topicId)
    if (!record) return null

    const item = record.items.find((candidate) => candidate.id === id)
    if (!item || record.sendingIds.has(id) || record.editors.has(id)) return null

    if (outgoing) {
      const outgoingEdit = record.editors.get(outgoing.id)
      if (!outgoingEdit || outgoingEdit.windowId !== windowId) return null
      const outgoingIndex = record.items.findIndex((candidate) => candidate.id === outgoing.id)
      if (outgoingIndex === -1) return null
      if (!hasTrustedRendererPrePublishedParts(outgoing.payload, record.items[outgoingIndex])) return null
      const previousRetentions = record.retentions.get(outgoing.id)
      const nextRetentions = this.acquireFileRetentions(
        collectPrePublishedFileEntryIds(outgoing.payload),
        previousRetentions
      )
      record.items[outgoingIndex] = {
        id: outgoing.id,
        revision: record.items[outgoingIndex].revision + 1,
        ...(record.items[outgoingIndex].userMessageId
          ? { userMessageId: record.items[outgoingIndex].userMessageId }
          : {}),
        draft: outgoing.draft,
        payload: outgoing.payload
      }
      if (nextRetentions.size > 0) record.retentions.set(outgoing.id, nextRetentions)
      else record.retentions.delete(outgoing.id)
      this.releaseDroppedRetentions(previousRetentions, nextRetentions)
      record.editors.delete(outgoing.id)
    }

    record.editors.set(id, { windowId })
    this.publish(record)
    return cloneItem(item)
  }

  releaseEdit(topicId: string, id: string, windowId: WindowId, options: { consume?: boolean } = {}): boolean {
    const record = this.existingRecord(topicId)
    const edit = record?.editors.get(id)
    if (!record || !edit || edit.windowId !== windowId) return false
    if (options.consume) {
      const index = record.items.findIndex((candidate) => candidate.id === id)
      if (index !== -1) record.items.splice(index, 1)
      this.releaseItemRetentions(record, id)
    }
    record.editors.delete(id)
    this.publish(record)
    void this.maybeDrain(topicId)
    return true
  }

  hasQueuedItems(topicId: string): boolean {
    const record = this.existingRecord(topicId)
    return !!record && record.items.length > 0
  }

  hasQueuedItemsForSession(topicId: string): boolean {
    return [...this.queues.keys()].some((key) => key === topicId || key.startsWith(`${topicId}:edit:`))
  }

  listQueuedAgentSessionIds(): string[] {
    const sessionIds = new Set<string>()
    for (const key of this.queues.keys()) {
      const baseTopicId = key.split(':edit:', 1)[0]
      if (isAgentSessionTopic(baseTopicId)) sessionIds.add(extractAgentSessionId(baseTopicId))
    }
    return [...sessionIds]
  }

  async send(topicId: string, id: string, options?: ComposerFollowupSendOptions): Promise<boolean> {
    const record = this.existingRecord(topicId)
    const item = record?.items.find((candidate) => candidate.id === id)
    if (!record || !item || record.sendingIds.has(id) || record.editors.has(id)) return false
    if (options?.expectedRevision !== undefined && item.revision !== options.expectedRevision) return false

    record.sendingIds.add(id)
    this.publish(record)
    let sent = false
    try {
      sent = await this.dispatchItem(record, item, options)
      if (!sent) throw new Error('Follow-up dispatch was blocked')
      application
        .get('CacheService')
        .setShared(COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY(id), { acceptedAt: Date.now() }, 60_000)
      const index = record.items.findIndex((candidate) => candidate.id === id)
      if (index !== -1) record.items.splice(index, 1)
      this.releaseItemRetentions(record, id)
      return true
    } catch (error) {
      logger.warn('Failed to dispatch queued follow-up', { topicId, id, error })
      // Explicit fenced steer rejections leave the item queued without pausing normal auto-drain.
      if (!options?.requireBusy && record.items.some((candidate) => candidate.id === id)) record.paused = true
      return false
    } finally {
      record.sendingIds.delete(id)
      if (this.queues.get(topicId) === record) {
        this.publish(record)
        // A fenced steer can fail right after the turn's terminal 'done' event was skipped while sendingIds was non-empty.
        if (!sent && !record.paused) void this.maybeDrain(topicId)
      }
    }
  }

  private async maybeDrain(topicId: string): Promise<void> {
    const record = this.existingRecord(topicId)
    if (!record || record.paused || record.sendingIds.size > 0) return
    const status = application.get('CacheService').getShared(this.statusKey(record.statusTopicId))
    // Auto-drain the head once the turn settles. `done` carries a fresh `lastCompletedAt`;
    // `error` creates no new timestamp (ChatStreamLifecycle carries forward `prev.lastCompletedAt`,
    // so it must not be gated on it) — otherwise a 429 that fails the live turn starves the
    // queued follow-up forever. `aborted` (user Stop) never auto-drains: the
    // persisted rows stay resendable and the user decides.
    //
    // `error` drains only for composer-owned agent-session streams without pending approvals:
    // multi-model chat topics aggregate `error` even when the user pressed Stop on a still-
    // streaming sibling (computeTopicStatus: any `error` wins unless every exec is `aborted`),
    // so draining chat `error` would send after explicit Stop. An `error` with non-empty
    // `awaitingApprovalAnchors` must not start a new stream either — it would replace the
    // approval snapshot and cause AiService to reject the pending approval response.
    //
    // Belt-and-suspenders: an explicit Stop also sets `abortRequested` on the broadcast
    // snapshot (AiStreamManager.abort), which survives the aggregate recomputation above —
    // including mixed done/aborted folding into `done`. A turn the user explicitly stopped
    // never auto-drains, whatever the aggregate status says; the queued rows stay resendable.
    if (status?.abortRequested) return
    if (status?.status === 'done') {
      if (status.lastCompletedAt == null) return
    } else if (status?.status === 'error') {
      const isAgentStream = isAgentSessionTopic(record.statusTopicId) || isAgentSessionTopic(record.topicId)
      if (!isAgentStream) return
      if ((status.awaitingApprovalAnchors?.length ?? 0) > 0) return
    } else {
      return
    }
    const head = record.items.find((item) => !record.editors.has(item.id))
    if (!head) return
    await this.send(topicId, head.id)
  }

  private async dispatchItem(
    record: QueueRecord,
    item: ComposerFollowupQueueItemWithRevision,
    options?: ComposerFollowupSendOptions
  ): Promise<boolean> {
    const fileParts = await this.buildFileParts(record.topicId, item.payload.attachments ?? [])
    const payload = item.payload
    const request: MainDispatchRequest = {
      trigger: 'submit-message',
      topicId: record.topicId,
      parentAnchorId: payload.chatTarget?.parentAnchorId ?? undefined,
      targetMode: payload.chatTarget?.mode,
      userMessageParts: [...payload.userMessageParts, ...fileParts],
      mentionedModelIds: payload.mentionedModels,
      reasoningEffort: options?.reasoningEffort ?? payload.reasoningEffort,
      serviceTier: options?.serviceTier ?? payload.serviceTier,
      ...((options?.fastMode ?? payload.fastMode) ? { fastMode: true } : {}),
      ...(item.userMessageId ? { userMessageId: item.userMessageId } : {}),
      ...(options?.requireBusy ? { requireBusy: true } : {}),
      ...(options?.requireNativeSteer ? { requireNativeSteer: true } : {}),
      ...(options?.expectedTurnId !== undefined ? { expectedTurnId: options.expectedTurnId } : {}),
      ...(options?.verifyExecution ? { verifyExecution: options.verifyExecution } : {})
    }
    const ack: AiStreamOpenResponse = await application.get('AiStreamManager').dispatch(backgroundListener, request)
    return ack.mode !== 'blocked'
  }

  private async buildFileParts(topicId: string, attachments: ComposerQueuedAttachment[]): Promise<FileUIPart[]> {
    if (!attachments.length) return []
    for (const attachment of attachments) {
      if (!attachment.prePublishedPart && !attachment.path && !bytes(attachment.data)) {
        throw new Error(
          `Cannot send attachment "${attachment.origin_name || attachment.name}": it has no file path or image data`
        )
      }
    }

    const workspacePath = this.agentWorkspacePath(topicId)
    const canonicalWorkspacePath = workspacePath ? tryCanonicalizeFilePath(workspacePath) : undefined
    return Promise.all(
      attachments.map(async (attachment) => {
        if (attachment.prePublishedPart) return attachment.prePublishedPart
        const directFilePath =
          workspacePath && canonicalWorkspacePath && attachment.path && isSameOrInside(attachment.path, workspacePath)
            ? tryCanonicalizeFilePath(attachment.path)
            : undefined
        if (directFilePath) {
          const metadata = await getMetadataByPath(directFilePath)
          if (metadata.kind !== 'file') throw new Error(`Agent workspace reference is not a file: ${attachment.path}`)
          return withCherryMeta(
            {
              type: 'file',
              url: toFileUrl(directFilePath),
              mediaType: metadata.mime,
              filename: attachment.origin_name || attachment.name
            },
            {
              fileTokenSourceId: attachment.fileTokenSourceId,
              ...(attachment.composerFileKind ? { composerFileKind: attachment.composerFileKind } : {}),
              originalPath: attachment.path
            }
          )
        }

        const data = bytes(attachment.data)
        const entry = data
          ? await application.get('FileManager').createInternalEntry({
              source: 'bytes',
              data,
              name: attachment.origin_name || attachment.name,
              ext: attachment.ext.replace(/^\./, '') || null,
              cleanupPolicy: 'delete_when_unreferenced'
            })
          : await application.get('FileManager').createInternalEntry({
              source: 'path',
              path: attachment.path!,
              cleanupPolicy: 'delete_when_unreferenced'
            })
        const fileManager = application.get('FileManager')
        const physicalPath = fileManager.getPhysicalPath(entry.id)
        const metadata = await fileManager.getMetadata(entry.id)
        return withCherryMeta(
          {
            type: 'file',
            mediaType: metadata.kind === 'file' ? metadata.mime : 'application/octet-stream',
            url: toFileUrl(physicalPath),
            filename: attachment.origin_name || attachment.name
          },
          {
            fileEntryId: entry.id,
            fileTokenSourceId: attachment.fileTokenSourceId,
            ...(attachment.composerFileKind ? { composerFileKind: attachment.composerFileKind } : {}),
            ...(attachment.path ? { originalPath: attachment.path } : {})
          }
        )
      })
    )
  }

  private agentWorkspacePath(topicId: string): AbsoluteFilePath | undefined {
    if (!isAgentSessionTopic(topicId)) return undefined
    try {
      const session = agentSessionService.getById(extractAgentSessionId(topicId))
      if (session.workspace.type !== 'user') return undefined
      return AbsoluteFilePathSchema.parse(getSessionWorkingDirectory(session))
    } catch {
      return undefined
    }
  }
}

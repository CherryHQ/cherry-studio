import { randomUUID } from 'node:crypto'

import { application } from '@application'
import { loggerService } from '@logger'
import { AgentImageLimitError, assertRuntimeAgentImageLimit, isManualCompactParts } from '@shared/ai/agentImageLimits'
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
import type { FileUIPart } from '@shared/data/types/message'
import { parseUniqueModelId } from '@shared/data/types/model'
import { withCherryMeta } from '@shared/data/types/uiParts'
import type { WindowId } from '@shared/ipc/types'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { type CanonicalFilePath, canonicalizeFilePath, toFileUrl } from '@shared/utils/file'

import { BaseService, DependsOn, Emitter, type Event, Injectable, Phase, ServicePhase } from '../core/lifecycle'
import { agentService } from '../data/services/AgentService'
import { agentSessionService } from '../data/services/AgentSessionService'
import { modelService } from '../data/services/ModelService'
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

interface EditingFollowup {
  windowId: WindowId
}

interface QueueRecord {
  topicId: string
  statusTopicId: string
  items: ComposerFollowupQueueItem[]
  paused: boolean
  sendingIds: Set<string>
  editors: Map<string, EditingFollowup>
  unsubscribeStatus?: () => void
}

interface EnqueueInput {
  topicId: string
  statusTopicId?: string
  draft: ComposerFollowupDraft
  payload: ComposerQueuedMessagePayload
  consumeEditId?: string
}

interface EditOutgoingInput {
  id: string
  draft: ComposerFollowupDraft
  payload: ComposerQueuedMessagePayload
}

function cloneItem(item: ComposerFollowupQueueItem): ComposerFollowupQueueItem {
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
  }

  private statusKey(topicId: string) {
    return `topic.stream.statuses.${topicId}` as const
  }

  private recordFor(topicId: string, statusTopicId = topicId): QueueRecord {
    let record = this.queues.get(topicId)
    if (record) return record
    record = {
      topicId,
      statusTopicId,
      items: [],
      paused: false,
      sendingIds: new Set(),
      editors: new Map()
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

  private publish(record: QueueRecord): void {
    const cache = application.get('CacheService')
    const key = COMPOSER_FOLLOWUPS_CACHE_KEY(record.topicId)
    if (!record.items.length && !record.editors.size && !record.sendingIds.size) {
      cache.deleteShared(key)
      record.unsubscribeStatus?.()
      this.queues.delete(record.topicId)
      this.notifyDeliveryQueue(record.topicId)
      return
    }
    const snapshot: ComposerFollowupQueueSnapshot = {
      items: record.items.map((item) => ({
        ...cloneItem(item),
        ...(record.sendingIds.has(item.id) ? { sending: true as const } : {}),
        ...(record.editors.has(item.id) ? { editing: true as const } : {})
      })),
      paused: record.paused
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

  enqueue(input: EnqueueInput, windowId?: WindowId): ComposerFollowupQueueItem {
    const existingRecord = this.existingRecord(input.topicId)
    if (input.consumeEditId) {
      const edit = existingRecord?.editors.get(input.consumeEditId)
      if (!edit || edit.windowId !== windowId)
        throw new Error('Cannot consume a follow-up edit owned by another window')
    }
    const record = existingRecord ?? this.recordFor(input.topicId, input.statusTopicId ?? input.topicId)
    const item: ComposerFollowupQueueItem = {
      id: randomUUID(),
      draft: input.draft,
      payload: input.payload
    }
    record.items.push(item)
    if (input.consumeEditId) {
      const consumedIndex = record.items.findIndex((candidate) => candidate.id === input.consumeEditId)
      if (consumedIndex !== -1) record.items.splice(consumedIndex, 1)
      record.editors.delete(input.consumeEditId)
    }
    this.publish(record)
    void this.maybeDrain(record.topicId)
    return cloneItem(item)
  }

  remove(topicId: string, id: string): boolean {
    const record = this.existingRecord(topicId)
    if (!record || record.sendingIds.has(id)) return false
    const index = record.items.findIndex((item) => item.id === id)
    if (index === -1) return false
    record.items.splice(index, 1)
    record.editors.delete(id)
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

  setPaused(topicId: string, paused: boolean): boolean {
    const record = this.existingRecord(topicId)
    if (!record) return false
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
      record.items[outgoingIndex] = {
        id: outgoing.id,
        draft: outgoing.draft,
        payload: outgoing.payload
      }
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

  async send(topicId: string, id: string): Promise<boolean> {
    const record = this.existingRecord(topicId)
    const item = record?.items.find((candidate) => candidate.id === id)
    if (!record || !item || record.sendingIds.has(id) || record.editors.has(id)) return false

    record.sendingIds.add(id)
    this.publish(record)
    let sent = false
    try {
      sent = await this.dispatchItem(record, item)
      if (!sent) throw new Error('Follow-up dispatch was blocked')
      application
        .get('CacheService')
        .setShared(COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY(id), { acceptedAt: Date.now() }, 60_000)
      const index = record.items.findIndex((candidate) => candidate.id === id)
      if (index !== -1) record.items.splice(index, 1)
      return true
    } catch (error) {
      logger.warn('Failed to dispatch queued follow-up', { topicId, id, error })
      const retainedIndex = record.items.findIndex((candidate) => candidate.id === id)
      if (retainedIndex !== -1) {
        record.paused = true
        // Publish the typed limit/count on the retained item (#20030) so the
        // paused queue explains the rejection; other failures clear it.
        const retained = record.items[retainedIndex]
        record.items[retainedIndex] =
          error instanceof AgentImageLimitError
            ? { ...retained, rejection: { limit: error.limit, count: error.count } }
            : { id: retained.id, draft: retained.draft, payload: retained.payload }
      }
      return false
    } finally {
      record.sendingIds.delete(id)
      if (this.queues.get(topicId) === record) this.publish(record)
    }
  }

  private async maybeDrain(topicId: string): Promise<void> {
    const record = this.existingRecord(topicId)
    if (!record || record.paused || record.sendingIds.size > 0) return
    const status = application.get('CacheService').getShared(this.statusKey(record.statusTopicId))
    if (status?.status !== 'done' || status.lastCompletedAt == null) return
    const head = record.items.find((item) => !record.editors.has(item.id))
    if (!head) return
    await this.send(topicId, head.id)
  }

  /**
   * Reject an over-limit queued follow-up before `buildFileParts` creates
   * managed copies (#20030). Attachments are counted from their queued
   * descriptors (filename/ext/path); materialization can still surface a
   * different MIME, so dispatch validation remains authoritative. Fail-open
   * on lookup errors — only the typed limit error propagates.
   */
  private assertItemImageLimit(topicId: string, item: ComposerFollowupQueueItem): void {
    if (!isAgentSessionTopic(topicId)) return
    try {
      const session = agentSessionService.getById(extractAgentSessionId(topicId))
      if (!session.agentId) return
      const agent = agentService.getAgent(session.agentId)
      if (!agent || agent.type === 'local') return
      const candidate = session.model ?? agent.model
      if (!candidate) return
      const { providerId, modelId } = parseUniqueModelId(candidate)
      const model = modelService.getByKey(providerId, modelId)
      const parts = [
        ...item.payload.userMessageParts,
        ...(item.payload.attachments ?? []).map((attachment) => ({
          type: 'file',
          ...(attachment.path ? { url: toFileUrl(attachment.path) } : {}),
          filename: attachment.origin_name || attachment.name,
          name: attachment.origin_name || attachment.name,
          ext: attachment.ext
        }))
      ]
      if (agent.type === 'pi-durable' && isManualCompactParts(parts)) return
      assertRuntimeAgentImageLimit(parts, model, agent.type)
    } catch (error) {
      if (error instanceof AgentImageLimitError) throw error
    }
  }

  private async dispatchItem(record: QueueRecord, item: ComposerFollowupQueueItem): Promise<boolean> {
    this.assertItemImageLimit(record.topicId, item)
    const fileParts = await this.buildFileParts(record.topicId, item.payload.attachments ?? [])
    const payload = item.payload
    const request: MainDispatchRequest = {
      trigger: 'submit-message',
      topicId: record.topicId,
      parentAnchorId: payload.chatTarget?.parentAnchorId ?? undefined,
      targetMode: payload.chatTarget?.mode,
      userMessageParts: [...payload.userMessageParts, ...fileParts],
      mentionedModelIds: payload.mentionedModels,
      reasoningEffort: payload.reasoningEffort,
      serviceTier: payload.serviceTier,
      ...(payload.fastMode ? { fastMode: true } : {})
    }
    const ack: AiStreamOpenResponse = await application.get('AiStreamManager').dispatch(backgroundListener, request)
    return ack.mode !== 'blocked'
  }

  private async buildFileParts(topicId: string, attachments: ComposerQueuedAttachment[]): Promise<FileUIPart[]> {
    if (!attachments.length) return []
    for (const attachment of attachments) {
      if (!attachment.path && !bytes(attachment.data)) {
        throw new Error(
          `Cannot send attachment "${attachment.origin_name || attachment.name}": it has no file path or image data`
        )
      }
    }

    const workspacePath = this.agentWorkspacePath(topicId)
    const canonicalWorkspacePath = workspacePath ? tryCanonicalizeFilePath(workspacePath) : undefined
    return Promise.all(
      attachments.map(async (attachment) => {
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

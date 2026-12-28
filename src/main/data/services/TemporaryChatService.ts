/**
 * TemporaryChatService — in-memory backend for temporary chats.
 *
 * A temporary chat behaves like a regular topic + message conversation but
 * never touches SQLite until the user explicitly persists it. Data lives in
 * Maps on the main process and is discarded on delete, persist, or process
 * exit.
 *
 * Simplifications relative to the persistent topic / message API:
 * - Linear messages (no branching / siblings / activeNodeId).
 * - Messages are append-only (no PATCH / delete-message), except an
 *   approval continuation, which replaces its paused assistant row in
 *   place under the same id.
 * - In-memory lifecycle only (no DB, no FTS5, no pagination).
 */

import { isToolUIPart } from 'ai'
import { eq, isNull } from 'drizzle-orm'
import { v4 as uuidv4, v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { topicTable } from '@data/db/schemas/topic'
import { loggerService } from '@logger'
import type { Disposable } from '@main/core/lifecycle'
import { applyApprovalDecisions, type ApprovalDecision } from '@shared/ai/transport'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { CreateMessageDto } from '@shared/data/api/schemas/messages'
import type { CreateTopicDto } from '@shared/data/api/schemas/topics'
import type { FileEntryId } from '@shared/data/types/file'
import type {
  CherryMessagePart,
  Message,
  MessageRole,
  MessageRuntimeStatsInput,
  MessageStatus
} from '@shared/data/types/message'
import type { Topic } from '@shared/data/types/topic'
import { applyMaxMessagesWindow } from '@shared/utils/contextSettings'

import { aiUsageRecordService, mergeMessageUsageProjection } from './AiUsageRecordService'
import { messageService } from './MessageService'
import { topicService } from './TopicService'
import { isConversationActivityRole } from './utils/activityTime'
import { insertWithOrderKey } from './utils/orderKey'

const logger = loggerService.withContext('TemporaryChatService')

const VALID_ROLES: readonly MessageRole[] = ['user', 'assistant', 'system']
const ACCEPTED_STATUSES: readonly MessageStatus[] = ['success', 'error', 'paused']

/**
 * Internal row types — timestamps stored as millisecond numbers to match the
 * DB's `integer()` column type. Converted to ISO strings at the service
 * boundary so callers see `Topic` / `Message` contract unchanged.
 */
type TemporaryTopicRow = Omit<Topic, 'createdAt' | 'lastActivityAt' | 'updatedAt'> & {
  createdAt: number
  lastActivityAt: number
  updatedAt: number
}

type TemporaryMessageRow = Omit<Message, 'createdAt' | 'updatedAt'> & {
  createdAt: number
  updatedAt: number
}

function rowToTopic(row: TemporaryTopicRow): Topic {
  return {
    ...row,
    lastActivityAt: new Date(row.lastActivityAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString()
  }
}

function rowToMessage(row: TemporaryMessageRow): Message {
  return {
    ...row,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString()
  }
}

export class TemporaryChatService {
  private topics = new Map<string, TemporaryTopicRow>()
  private messages = new Map<string, TemporaryMessageRow[]>()
  private avatarRetentions = new Map<string, Map<FileEntryId, Disposable>>()

  retainAvatar(topicId: string, fileId: FileEntryId | undefined): void {
    if (!fileId) return
    if (!this.topics.has(topicId)) throw DataApiErrorFactory.notFound('TemporaryTopic', topicId)
    let retained = this.avatarRetentions.get(topicId)
    if (!retained) {
      retained = new Map()
      this.avatarRetentions.set(topicId, retained)
    }
    if (!retained.has(fileId)) retained.set(fileId, application.get('FileManager').retainTemporaryEntry(fileId))
  }

  private releaseAvatars(topicId: string): void {
    for (const retention of this.avatarRetentions.get(topicId)?.values() ?? []) retention.dispose()
    this.avatarRetentions.delete(topicId)
  }

  createTopic(dto: CreateTopicDto): Topic {
    const now = Date.now()
    const row: TemporaryTopicRow = {
      id: uuidv4(),
      name: dto.name ?? '',
      isNameManuallyEdited: false,
      assistantId: dto.assistantId,
      activeNodeId: undefined,
      // In-memory store has no real ordering — temp topics are scoped per
      // session and never reordered or paginated like persistent ones.
      orderKey: '',
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now
    }
    this.topics.set(row.id, row)
    this.messages.set(row.id, [])
    logger.info('Created temporary topic', { id: row.id })
    return rowToTopic(row)
  }

  deleteTopic(id: string): void {
    if (!this.topics.has(id)) {
      throw DataApiErrorFactory.notFound('TemporaryTopic', id)
    }
    this.releaseAvatars(id)
    this.topics.delete(id)
    this.messages.delete(id)
    logger.info('Deleted temporary topic', { id })
  }

  appendMessage(topicId: string, dto: CreateMessageDto, messageId?: string): Message {
    return this.appendMessageWithStats(topicId, dto, undefined, messageId)
  }

  appendAssistantMessage(
    topicId: string,
    dto: Omit<CreateMessageDto, 'role'> & { role: 'assistant' },
    runtimeStats: MessageRuntimeStatsInput | undefined,
    messageId: string
  ): Message {
    const projection = aiUsageRecordService.getMessageUsageProjection({ kind: 'chat', id: messageId })
    const stats = mergeMessageUsageProjection(runtimeStats, projection)
    return this.appendMessageWithStats(topicId, dto, stats, messageId)
  }

  private appendMessageWithStats(
    topicId: string,
    dto: CreateMessageDto,
    stats: Message['stats'] | undefined,
    messageId?: string
  ): Message {
    if (!this.topics.has(topicId)) {
      throw DataApiErrorFactory.notFound('TemporaryTopic', topicId)
    }
    this.assertAcceptableAppendDto(dto)

    const now = Date.now()
    const row: TemporaryMessageRow = {
      id: messageId ?? uuidv7(),
      topicId,
      parentId: null,
      role: dto.role,
      data: dto.data,
      searchableText: '',
      // Default 'success' diverges from persistent MessageService.create which
      // defaults to 'pending'. Intentional: pending placeholders are rejected
      // at the temp boundary (see assertAcceptableAppendDto), so callers must
      // only post completed messages — defaulting to 'success' matches that.
      status: dto.status ?? 'success',
      siblingsGroupId: 0,
      modelId: dto.modelId ?? null,
      messageSnapshot: dto.messageSnapshot ?? null,
      stats: stats ?? null,
      createdAt: now,
      updatedAt: now
    }
    // Race: deleteTopic between the topics.has check above and this line
    // would leave .get() returning undefined. Surface as NotFound rather than
    // crashing with TypeError on `.push` of undefined.
    const list = this.messages.get(topicId)
    if (!list) {
      throw DataApiErrorFactory.notFound('TemporaryTopic', topicId)
    }
    // Approval continuation: the resumed stream terminalizes under the same
    // message id as the paused reply. Replace that row in place instead of
    // appending a duplicate — history served to the model (and a later
    // persist) must carry one assistant message, not the paused + final pair.
    if (messageId) {
      const existing = list.find((m) => m.id === messageId)
      if (existing) {
        existing.data = dto.data
        existing.status = dto.status ?? 'success'
        existing.modelId = dto.modelId ?? null
        existing.messageSnapshot = dto.messageSnapshot ?? null
        existing.stats = stats ?? null
        existing.updatedAt = now
        this.retainAvatar(topicId, existing.messageSnapshot?.avatarFileId)
        return rowToMessage(existing)
      }
    }
    this.retainAvatar(topicId, row.messageSnapshot?.avatarFileId)
    list.push(row)
    const topic = this.topics.get(topicId)
    if (topic && isConversationActivityRole(row.role)) {
      topic.lastActivityAt = Math.max(topic.lastActivityAt, now)
      topic.updatedAt = now
    }
    return rowToMessage(row)
  }

  /**
   * Main-process internal API — test whether a topicId is currently managed
   * by this service. Routing helpers (e.g. TemporaryChatContextProvider)
   * use this to decide whether the topic lives in memory; after `persist()`
   * the id survives in SQLite, so routing must fall through to the
   * persistent path when this returns false.
   */
  hasTopic(topicId: string): boolean {
    return this.topics.has(topicId)
  }

  /** Main-process internal API — read-only topic accessor (returns ISO-timestamp Topic). */
  getTopic(topicId: string): Topic | null {
    const row = this.topics.get(topicId)
    return row ? rowToTopic(row) : null
  }

  listMessages(topicId: string, maxMessages: number | null = null): Message[] {
    if (!this.topics.has(topicId)) {
      throw DataApiErrorFactory.notFound('TemporaryTopic', topicId)
    }
    const rows = this.messages.get(topicId) ?? []
    // structuredClone ensures outer mutation cannot affect the store's arrays.
    // oxlint-disable-next-line no-restricted-globals -- Copy only the selected user-aligned window; callers must not mutate stored message rows.
    return structuredClone(applyMaxMessagesWindow(rows, maxMessages)).map(rowToMessage)
  }

  /** Main-process internal API — one message by id (detached copy), or null when the topic/message is absent. */
  getMessage(topicId: string, messageId: string): Message | null {
    const row = this.messages.get(topicId)?.find((m) => m.id === messageId)
    if (!row) return null
    // oxlint-disable-next-line no-restricted-globals -- Detached copy; callers must not mutate the stored row.
    return structuredClone(rowToMessage(row))
  }

  /**
   * Apply tool-approval decisions to a paused assistant reply in place,
   * mirroring `MessageService.applyToolApprovalDecisions` for the
   * in-memory store: only `approval-requested` parts flip, already-settled
   * ids are reported so duplicate clicks cannot dispatch a second
   * continuation. Returns null when the anchor is missing or not an
   * assistant reply (stale click).
   */
  applyToolApprovalDecisions(
    topicId: string,
    messageId: string,
    decisions: readonly ApprovalDecision[]
  ): {
    parts: CherryMessagePart[]
    appliedApprovalIds: string[]
    alreadySettledApprovalIds: string[]
  } | null {
    const row = this.messages.get(topicId)?.find((m) => m.id === messageId)
    if (!row || row.role !== 'assistant') return null
    const parts = row.data.parts ?? []
    const after = applyApprovalDecisions(parts, decisions)
    const requestedIds = new Set(
      parts
        .filter((p) => isToolUIPart(p) && p.state === 'approval-requested')
        .map((p) => (p as { approval?: { id?: string } }).approval?.id)
        .filter((id): id is string => typeof id === 'string')
    )
    const settledIds = new Set(
      parts
        .filter((p) => isToolUIPart(p) && p.state !== 'approval-requested')
        .map((p) => (p as { approval?: { id?: string } }).approval?.id)
        .filter((id): id is string => typeof id === 'string')
    )
    const appliedApprovalIds = decisions.map((d) => d.approvalId).filter((id) => requestedIds.has(id))
    const alreadySettledApprovalIds = decisions.map((d) => d.approvalId).filter((id) => settledIds.has(id))
    if (appliedApprovalIds.length > 0) {
      row.data = { ...row.data, parts: after }
      row.updatedAt = Date.now()
    }
    return { parts: after, appliedApprovalIds, alreadySettledApprovalIds }
  }

  persist(topicId: string): { topicId: string; messageCount: number } {
    // 1. snapshot-and-clear: take the data out of the Maps immediately so that
    // concurrent handlers can't mutate it while the DB transaction is awaiting.
    const topic = this.topics.get(topicId)
    if (!topic) {
      throw DataApiErrorFactory.notFound('TemporaryTopic', topicId)
    }
    const msgs = this.messages.get(topicId) ?? []
    this.topics.delete(topicId)
    this.messages.delete(topicId)

    try {
      const db = application.get('DbService').getDb()
      db.transaction((tx) => {
        // 2. Insert the topic with its original in-memory timestamps. Persisting
        // is storage conversion, not conversation activity.
        //
        // `orderKey` is computed via `insertWithOrderKey` so the new persisted
        // topic lands at the tail of the global live-topic order. The
        // `?? undefined` pattern used for optional fields converts `null` to
        // `undefined` so Drizzle omits the column entirely.
        const assistantId = topic.assistantId ?? undefined
        insertWithOrderKey(
          tx,
          topicTable,
          {
            id: topic.id,
            name: topic.name ?? undefined,
            assistantId,
            lastActivityAt: topic.lastActivityAt,
            createdAt: topic.createdAt,
            updatedAt: topic.updatedAt
          },
          {
            pkColumn: topicTable.id,
            scope: isNull(topicTable.deletedAt)
          }
        )

        // 3. Create the topic's virtual root, then linearize buffered messages under it:
        // the first message hangs off the root, then parentId[i] = msgs[i-1].id.
        const rootId = messageService.createRootMessageTx(tx, topic.id)
        let prevId: string = rootId
        for (const m of msgs) {
          messageService.insertPromotedMessageTx(tx, {
            id: m.id,
            topicId: topic.id,
            parentId: prevId,
            role: m.role,
            data: m.data,
            status: m.status,
            siblingsGroupId: 0,
            modelId: m.modelId ?? undefined,
            messageSnapshot: m.messageSnapshot ?? undefined,
            stats: m.stats ?? undefined,
            createdAt: m.createdAt,
            updatedAt: m.updatedAt
          })
          prevId = m.id
        }

        // 4. Set activeNodeId to the last real message (still the root → no messages, leave null).
        tx.update(topicTable)
          .set({
            activeNodeId: prevId !== rootId ? prevId : null,
            lastActivityAt: topic.lastActivityAt,
            updatedAt: topic.updatedAt
          })
          .where(eq(topicTable.id, topic.id))
          .run()
      })
    } catch (err) {
      // Transaction failed: restore the snapshot so the user can retry.
      this.topics.set(topicId, topic)
      this.messages.set(topicId, msgs)
      throw err
    }

    this.releaseAvatars(topicId)
    topicService.notifyReadModelChange([topicId], 'membership')

    // Promotion never creates or repairs facts. Rebuild the materialized
    // projection from the records that were captured while the chat was
    // temporary.
    for (const m of msgs) {
      if (m.role !== 'assistant') continue
      aiUsageRecordService.refreshMessageProjection({ kind: 'chat', id: m.id })
    }

    logger.info('Persisted temporary topic', { topicId, messageCount: msgs.length })
    return { topicId, messageCount: msgs.length }
  }

  private assertAcceptableAppendDto(dto: CreateMessageDto): void {
    const errors: Record<string, string[]> = {}

    if (dto.parentId != null) {
      errors.parentId = ['parentId is not supported in temporary chats (no branching)']
    }
    if (dto.siblingsGroupId != null && dto.siblingsGroupId !== 0) {
      errors.siblingsGroupId = ['non-zero siblingsGroupId is not supported in temporary chats']
    }
    if (dto.setAsActive != null) {
      errors.setAsActive = ['setAsActive is not supported in temporary chats (no activeNode)']
    }
    if (dto.status === 'pending') {
      errors.status = ['status=pending is not supported; post completed messages only']
    }
    if (dto.role == null || !VALID_ROLES.includes(dto.role)) {
      errors.role = [`role must be one of ${VALID_ROLES.join(', ')}`]
    }
    if (dto.status != null && !ACCEPTED_STATUSES.includes(dto.status) && dto.status !== 'pending') {
      errors.status ??= [`status must be one of ${ACCEPTED_STATUSES.join(', ')}`]
    }

    if (Object.keys(errors).length > 0) {
      throw DataApiErrorFactory.validation(errors)
    }
  }
}

export const temporaryChatService = new TemporaryChatService()

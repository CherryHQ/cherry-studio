/**
 * TemporaryChatService — in-memory backend for temporary chats.
 *
 * A temporary chat behaves like a regular topic + message conversation in memory
 * and never touches SQLite. Data lives in Maps on the main process and is
 * discarded on delete or process exit.
 *
 * Simplifications relative to the persistent topic / message API:
 * - Linear messages (no branching / siblings / activeNodeId).
 * - Messages are immutable once appended (no PATCH / delete-message).
 * - In-memory lifecycle only (no DB, no FTS5, no pagination).
 */

import { v4 as uuidv4, v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { loggerService } from '@logger'
import type { Disposable } from '@main/core/lifecycle'
import {
  type AppendTemporaryMessageInput,
  type CreateTemporaryTopicInput,
  type TemporaryMessage,
  type TemporaryTopic
} from '@shared/ai/temporaryChat'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { FileEntryId } from '@shared/data/types/file'
import type { MessageRole, MessageRuntimeStatsInput, MessageStatus } from '@shared/data/types/message'
import { applyMaxMessagesWindow } from '@shared/utils/contextSettings'

import { mergeMessageUsageProjection } from './AiUsageRecordService'
import { isConversationActivityRole } from './utils/activityTime'

const logger = loggerService.withContext('TemporaryChatService')

const VALID_ROLES: readonly MessageRole[] = ['user', 'assistant', 'system']
const ACCEPTED_STATUSES: readonly MessageStatus[] = ['success', 'error', 'paused']

/**
 * Internal row types — timestamps stored as millisecond numbers. Converted to
 * ISO strings at the service boundary so callers see `TemporaryTopic` /
 * `TemporaryMessage` contracts consistently.
 */
type TemporaryTopicRow = Omit<TemporaryTopic, 'createdAt' | 'lastActivityAt' | 'updatedAt'> & {
  createdAt: number
  lastActivityAt: number
  updatedAt: number
}

type TemporaryMessageRow = Omit<TemporaryMessage, 'createdAt' | 'updatedAt'> & {
  createdAt: number
  updatedAt: number
}

function rowToTopic(row: TemporaryTopicRow): TemporaryTopic {
  return {
    ...row,
    lastActivityAt: new Date(row.lastActivityAt).toISOString(),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString()
  }
}

function rowToMessage(row: TemporaryMessageRow): TemporaryMessage {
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

  createTopic(dto: CreateTemporaryTopicInput): TemporaryTopic {
    const now = Date.now()
    const row: TemporaryTopicRow = {
      id: uuidv4(),
      name: dto.name ?? '',
      ...(dto.agentId !== undefined ? { agentId: dto.agentId } : {}),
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

  appendMessage(topicId: string, dto: AppendTemporaryMessageInput, messageId?: string): TemporaryMessage {
    return this.appendMessageWithStats(topicId, dto, undefined, messageId)
  }

  appendAssistantMessage(
    topicId: string,
    dto: Omit<AppendTemporaryMessageInput, 'role'> & { role: 'assistant' },
    runtimeStats: MessageRuntimeStatsInput | undefined,
    messageId: string
  ): TemporaryMessage {
    // Ephemeral Pi Durable runs with `recordUsage: false`, so no SQLite usage rows exist.
    const stats = mergeMessageUsageProjection(runtimeStats, {})
    return this.appendMessageWithStats(topicId, dto, stats, messageId)
  }

  private appendMessageWithStats(
    topicId: string,
    dto: AppendTemporaryMessageInput,
    stats: TemporaryMessage['stats'] | undefined,
    messageId?: string
  ): TemporaryMessage {
    if (!this.topics.has(topicId)) {
      throw DataApiErrorFactory.notFound('TemporaryTopic', topicId)
    }
    this.assertAcceptableAppendDto(dto)

    const now = Date.now()
    const row: TemporaryMessageRow = {
      id: messageId ?? uuidv7(),
      topicId,
      role: dto.role,
      data: dto.data,
      // Default 'success' diverges from persistent stores that create pending
      // placeholders; temp chats only accept completed messages at append time.
      status: dto.status ?? 'success',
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
   * use this to decide whether the topic lives in memory.
   */
  hasTopic(topicId: string): boolean {
    return this.topics.has(topicId)
  }

  /** Main-process internal API — read-only topic accessor (returns ISO-timestamp TemporaryTopic). */
  getTopic(topicId: string): TemporaryTopic | null {
    const row = this.topics.get(topicId)
    return row ? rowToTopic(row) : null
  }

  listMessages(topicId: string, maxMessages: number | null = null): TemporaryMessage[] {
    if (!this.topics.has(topicId)) {
      throw DataApiErrorFactory.notFound('TemporaryTopic', topicId)
    }
    const rows = this.messages.get(topicId) ?? []
    // structuredClone ensures outer mutation cannot affect the store's arrays.
    // oxlint-disable-next-line no-restricted-globals -- Copy only the selected user-aligned window; callers must not mutate stored message rows.
    return structuredClone(applyMaxMessagesWindow(rows, maxMessages)).map(rowToMessage)
  }

  private assertAcceptableAppendDto(dto: AppendTemporaryMessageInput): void {
    const errors: Record<string, string[]> = {}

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

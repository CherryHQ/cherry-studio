import { createHash } from 'node:crypto'

import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { AiStreamAdmissionError, type MainDispatchRequest, type StreamListener } from '@main/ai/streamManager'
import { AGENT_SESSION_FOLLOWUPS_CACHE_KEY, type AgentSessionFollowup } from '@shared/ai/agentSessionFollowups'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { ComposerFollowupDraft } from '@shared/ai/composerFollowups'
import type { ComposerQueuedAttachment, ComposerQueuedMessagePayload } from '@shared/ai/transport'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentType } from '@shared/data/types/agent'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import { readCherryMeta } from '@shared/data/types/uiParts'

export type AgentFollowupPersistence = 'durable' | 'memory'
export type AgentFollowupState = 'queued' | 'editing' | 'sending'

export type AgentFollowupErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'PAUSE_UNSUPPORTED' | 'TARGET_UNAVAILABLE' | 'FORBIDDEN'

export class AgentFollowupError extends Error {
  constructor(
    readonly code: AgentFollowupErrorCode,
    message: string,
    readonly details?: Record<string, string | number | boolean | null>
  ) {
    super(message)
    this.name = 'AgentFollowupError'
  }
}

export interface AgentFollowupAttachmentView {
  attachmentId: string
  filename: string
  mediaType: string
  byteLength?: string
  sha256?: string
}

export interface AgentFollowupItemView {
  followupId: string
  revision: number
  text: string
  attachments: AgentFollowupAttachmentView[]
  state: AgentFollowupState
}

export interface AgentFollowupQueueView {
  queueRevision: number
  paused: boolean
  persistence: AgentFollowupPersistence
  canPause: boolean
  canSteer: boolean
  items: AgentFollowupItemView[]
}

export interface AgentFollowupSummaryView {
  revision: number
  count: number
  paused: boolean
  persistence: AgentFollowupPersistence
  canPause: boolean
  canSteer: boolean
}

const MAX_WIRE_TEXT_LENGTH = 32_768
const MAX_WIRE_FILENAME_LENGTH = 1024

const EXT_MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.xml': 'application/xml'
}

const headlessFollowupListener: StreamListener = {
  id: 'agent-followup-facade',
  onChunk: () => {},
  onDone: () => {},
  onPaused: () => {},
  onError: () => {},
  isAlive: () => false
}

function clampUnicode(text: string, maxLength: number): string {
  const sliced = text.slice(0, maxLength)
  return (/[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced).toWellFormed()
}

function sanitizeFilename(raw: string | undefined): string {
  const base = (raw ?? '').replace(/.*[\\/]/, '').trim()
  return clampUnicode(base || 'attachment', MAX_WIRE_FILENAME_LENGTH)
}

function shortDigest(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function filePartAttachmentId(part: FileUIPart, index: number): string {
  const meta = readCherryMeta(part)
  if (meta?.fileEntryId) return `file:${meta.fileEntryId}`
  if (meta?.fileTokenSourceId) return `token:${meta.fileTokenSourceId}`
  return `part:${index}:${shortDigest(JSON.stringify({ f: part.filename ?? '', m: part.mediaType ?? '', u: part.url }))}`
}

function projectFilePart(part: FileUIPart, index: number): AgentFollowupAttachmentView {
  const meta = readCherryMeta(part)
  const remote = meta?.remoteAttachment
  return {
    attachmentId: filePartAttachmentId(part, index),
    filename: sanitizeFilename(part.filename),
    mediaType: part.mediaType?.trim().slice(0, 128) || 'application/octet-stream',
    ...(remote ? { byteLength: String(remote.byteLength), sha256: remote.sha256 } : {})
  }
}

function queuedAttachmentId(attachment: ComposerQueuedAttachment, index: number): string {
  return attachment.fileTokenSourceId ? `queued:${attachment.fileTokenSourceId}` : `queued:${index}`
}

function projectQueuedAttachment(attachment: ComposerQueuedAttachment, index: number): AgentFollowupAttachmentView {
  const ext = (attachment.ext || '').toLowerCase()
  const normalizedExt = ext.startsWith('.') ? ext : ext ? `.${ext}` : ''
  const mediaType =
    EXT_MEDIA_TYPES[normalizedExt] ?? (attachment.type === 'image' ? 'image/png' : 'application/octet-stream')
  const byteLength =
    typeof attachment.size === 'number' && Number.isSafeInteger(attachment.size) && attachment.size >= 0
      ? String(attachment.size)
      : undefined
  return {
    attachmentId: queuedAttachmentId(attachment, index),
    filename: sanitizeFilename(attachment.origin_name || attachment.name),
    mediaType,
    ...(byteLength !== undefined ? { byteLength } : {})
  }
}

function extractTextFromParts(parts: readonly CherryMessagePart[]): string {
  const text = parts
    .filter((part): part is Extract<CherryMessagePart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  return clampUnicode(text, MAX_WIRE_TEXT_LENGTH)
}

function extractAttachmentsFromParts(parts: readonly CherryMessagePart[]): AgentFollowupAttachmentView[] {
  const attachments: AgentFollowupAttachmentView[] = []
  let index = 0
  for (const part of parts) {
    if (part.type !== 'file') continue
    attachments.push(projectFilePart(part, index++))
  }
  return attachments
}

function mapDispatchError(error: unknown): never {
  if (error instanceof AgentFollowupError) throw error
  if (error instanceof AgentSessionEditError) {
    throw new AgentFollowupError('CONFLICT', error.message)
  }
  if (error instanceof AiStreamAdmissionError) {
    throw new AgentFollowupError('CONFLICT', error.reason)
  }
  if (isDataApiError(error)) {
    if (error.code === ErrorCode.NOT_FOUND) throw new AgentFollowupError('NOT_FOUND', error.message)
    if (
      error.code === ErrorCode.CONFLICT ||
      error.code === ErrorCode.RESOURCE_LOCKED ||
      error.code === ErrorCode.CONCURRENT_MODIFICATION ||
      error.code === ErrorCode.INVALID_OPERATION ||
      error.code === ErrorCode.BAD_REQUEST ||
      error.code === ErrorCode.VALIDATION_ERROR
    ) {
      throw new AgentFollowupError('CONFLICT', error.message)
    }
    if (error.code === ErrorCode.PERMISSION_DENIED) throw new AgentFollowupError('FORBIDDEN', error.message)
    if (error.code === ErrorCode.SERVICE_UNAVAILABLE || error.code === ErrorCode.TIMEOUT) {
      throw new AgentFollowupError('TARGET_UNAVAILABLE', error.message)
    }
  }
  throw error
}

function parseNonNegativeRevision(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AgentFollowupError('CONFLICT', 'Invalid revision')
  }
  return value
}

/**
 * Main-process domain facade for in-flight session follow-up queues and steering.
 * Keyed strictly by `sessionId`; resolves the owning durable (`pi-durable`) vs in-memory
 * (`ComposerFollowupQueueService`) backend without leaking internal `topicId` or `contextId`.
 */
export class AgentFollowupService {
  private resolveSessionBackend(sessionId: string): {
    topicId: string
    persistence: AgentFollowupPersistence
    agentType: AgentType
  } {
    let session
    try {
      session = agentSessionService.getConversationById(sessionId)
    } catch (error) {
      if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        throw new AgentFollowupError('NOT_FOUND', 'Session not found')
      }
      throw error
    }
    if (!session.agentId) throw new AgentFollowupError('NOT_FOUND', 'Session has no agent')
    const agent = agentService.getAgent(session.agentId)
    if (!agent) throw new AgentFollowupError('NOT_FOUND', 'Agent not found')
    return {
      topicId: buildAgentSessionTopicId(sessionId),
      persistence: agent.type === 'pi-durable' ? 'durable' : 'memory',
      agentType: agent.type
    }
  }

  private readDurableLiveQueue(topicId: string) {
    return application.get('CacheService').getShared(AGENT_SESSION_FOLLOWUPS_CACHE_KEY(topicId))
  }

  private readDurableColdStaged(sessionId: string): AgentSessionFollowup[] {
    const staged = agentSessionMessageService.stagedFollowups(sessionId)
    if (!staged.length) return []
    const items: AgentSessionFollowup[] = []
    for (const { messageId } of staged) {
      try {
        const message = agentSessionMessageService.getSessionMessage(sessionId, messageId)
        if (message.delivery || message.role !== 'user') continue
        items.push({ id: messageId, revision: 0, parts: message.data.parts ?? [] })
      } catch {
        // Staged message disappeared concurrently; omit from snapshot.
      }
    }
    return items
  }

  private runtimeRevision(sessionId: string): number {
    const runtime = application.get('AgentSessionRuntimeService') as {
      getFollowupQueueRevision?: (id: string) => number
    }
    return typeof runtime.getFollowupQueueRevision === 'function' ? runtime.getFollowupQueueRevision(sessionId) : 0
  }

  private canSteer(sessionId: string, persistence: AgentFollowupPersistence, hasActiveExecution: boolean): boolean {
    if (!hasActiveExecution) return false
    if (persistence === 'memory') return true
    const runtime = application.get('AgentSessionRuntimeService') as {
      canSteerFollowups?: (id: string) => boolean
    }
    return typeof runtime.canSteerFollowups === 'function' ? runtime.canSteerFollowups(sessionId) : hasActiveExecution
  }

  private readComposerSnapshot(topicId: string) {
    const queue = application.get('ComposerFollowupQueueService') as {
      getSnapshot?: (id: string) => {
        items: Array<{
          id: string
          revision?: number
          draft: ComposerFollowupDraft
          payload: ComposerQueuedMessagePayload
          editing?: true
          sending?: true
        }>
        paused: boolean
        queueRevision: number
      }
    }
    if (typeof queue.getSnapshot === 'function') return queue.getSnapshot(topicId)
    return { items: [], paused: false, queueRevision: 0 }
  }

  /** Lightweight summary suitable for `sessionSchema.followups` and batch session lists. */
  getSummary(
    sessionId: string,
    options: { agentType?: AgentType; hasActiveExecution: boolean }
  ): AgentFollowupSummaryView | undefined {
    let agentType = options.agentType
    if (!agentType) {
      try {
        const session = agentSessionService.getConversationById(sessionId)
        if (!session.agentId) return undefined
        agentType = agentService.getAgent(session.agentId)?.type
      } catch {
        return undefined
      }
    }
    if (!agentType) return undefined
    const topicId = buildAgentSessionTopicId(sessionId)
    const persistence: AgentFollowupPersistence = agentType === 'pi-durable' ? 'durable' : 'memory'

    if (persistence === 'durable') {
      const live = this.readDurableLiveQueue(topicId)
      const count = live ? live.items.length : agentSessionMessageService.stagedFollowups(sessionId).length
      return {
        revision: this.runtimeRevision(sessionId),
        count,
        paused: live?.paused === true,
        persistence: 'durable',
        canPause: false,
        canSteer: this.canSteer(sessionId, 'durable', options.hasActiveExecution)
      }
    }

    const snapshot = this.readComposerSnapshot(topicId)
    return {
      revision: snapshot.queueRevision,
      count: snapshot.items.length,
      paused: snapshot.paused,
      persistence: 'memory',
      canPause: true,
      canSteer: this.canSteer(sessionId, 'memory', options.hasActiveExecution)
    }
  }

  list(sessionId: string, options: { hasActiveExecution: boolean }): AgentFollowupQueueView {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)

    if (persistence === 'durable') {
      const live = this.readDurableLiveQueue(topicId)
      const source = live ? live.items : this.readDurableColdStaged(sessionId)
      return {
        queueRevision: this.runtimeRevision(sessionId),
        paused: live?.paused === true,
        persistence: 'durable',
        canPause: false,
        canSteer: this.canSteer(sessionId, 'durable', options.hasActiveExecution),
        items: source.map((item) => ({
          followupId: item.id,
          revision: item.revision,
          text: extractTextFromParts(item.parts),
          attachments: extractAttachmentsFromParts(item.parts),
          state: item.editing ? 'editing' : 'queued'
        }))
      }
    }

    const snapshot = this.readComposerSnapshot(topicId)
    return {
      queueRevision: snapshot.queueRevision,
      paused: snapshot.paused,
      persistence: 'memory',
      canPause: true,
      canSteer: this.canSteer(sessionId, 'memory', options.hasActiveExecution),
      items: snapshot.items.map((item) => {
        const partAttachments = extractAttachmentsFromParts(item.payload.userMessageParts)
        const queuedAttachments = (item.payload.attachments ?? []).map(projectQueuedAttachment)
        const text = item.draft.text
          ? clampUnicode(item.draft.text, MAX_WIRE_TEXT_LENGTH)
          : extractTextFromParts(item.payload.userMessageParts)
        return {
          followupId: item.id,
          revision: item.revision ?? 0,
          text,
          attachments: [...partAttachments, ...queuedAttachments],
          state: item.sending ? 'sending' : item.editing ? 'editing' : 'queued'
        }
      })
    }
  }

  async enqueue(
    sessionId: string,
    input: {
      text: string
      attachments?: CherryMessagePart[]
      mode?: 'queue' | 'steer'
      expectedExecutionId?: string
      activeExecutionId?: string
    }
  ): Promise<{ followupId: string; revision: string; mode: 'queue' | 'steer'; executionId?: string }> {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)
    const mode = input.mode ?? 'queue'
    if (input.expectedExecutionId !== undefined && input.activeExecutionId !== input.expectedExecutionId) {
      throw new AgentFollowupError('CONFLICT', 'Execution is no longer active')
    }
    if (mode === 'steer' && !input.activeExecutionId) {
      throw new AgentFollowupError('CONFLICT', 'No active execution to steer')
    }

    const attachments = input.attachments ?? []
    const userMessageParts: CherryMessagePart[] = [
      ...(input.text.trim() ? [{ type: 'text' as const, text: input.text }] : []),
      ...attachments
    ]
    if (!userMessageParts.length) {
      throw new AgentFollowupError('CONFLICT', 'Follow-up must include text or attachments')
    }

    if (mode === 'steer' || persistence === 'durable') {
      const followupId = uuidv7()
      const request: MainDispatchRequest = {
        trigger: 'submit-message',
        topicId,
        userMessageParts,
        userMessageId: followupId,
        requireBusy: true,
        ...(mode === 'queue' ? { followUp: true } : {})
      }
      let ack
      try {
        ack = await application.get('AiStreamManager').dispatch(headlessFollowupListener, request)
      } catch (error) {
        mapDispatchError(error)
      }
      if (ack.mode === 'blocked') {
        throw new AgentFollowupError(
          ack.reason === 'paused' ? 'TARGET_UNAVAILABLE' : 'CONFLICT',
          'Follow-up dispatch was blocked'
        )
      }
      return {
        followupId,
        revision: '0',
        mode,
        ...(input.activeExecutionId ? { executionId: input.activeExecutionId } : {})
      }
    }

    const item = application.get('ComposerFollowupQueueService').enqueue({
      topicId,
      draft: { text: input.text, tokens: [] },
      payload: { text: input.text, userMessageParts }
    })
    return {
      followupId: item.id,
      revision: String(item.revision ?? 0),
      mode: 'queue',
      ...(input.activeExecutionId ? { executionId: input.activeExecutionId } : {})
    }
  }

  async steer(
    sessionId: string,
    input: {
      followupId: string
      expectedRevision: string
      expectedExecutionId: string
      activeExecutionId?: string
    }
  ): Promise<{ followupId: string; executionId: string }> {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)
    const expectedRevision = parseNonNegativeRevision(input.expectedRevision)!
    if (!input.activeExecutionId || input.activeExecutionId !== input.expectedExecutionId) {
      throw new AgentFollowupError('CONFLICT', 'Execution is no longer active')
    }

    if (persistence === 'durable') {
      const live = this.readDurableLiveQueue(topicId)
      const item = live?.items.find((candidate) => candidate.id === input.followupId)
      if (!item) {
        if (
          !live &&
          agentSessionMessageService.stagedFollowups(sessionId).some((s) => s.messageId === input.followupId)
        ) {
          throw new AgentFollowupError('TARGET_UNAVAILABLE', 'Session runtime is not connected')
        }
        throw new AgentFollowupError('NOT_FOUND', 'Follow-up not found')
      }
      if (item.editing) throw new AgentFollowupError('CONFLICT', 'Follow-up is currently being edited')
      if (item.revision !== expectedRevision) throw new AgentFollowupError('CONFLICT', 'Follow-up revision changed')

      const applied = await application
        .get('AgentSessionRuntimeService')
        .changeFollowups(topicId, { type: 'steer', inputId: input.followupId })
      if (!applied) throw new AgentFollowupError('CONFLICT', 'Follow-up could not be steered into the active execution')
      return { followupId: input.followupId, executionId: input.expectedExecutionId }
    }

    const snapshot = this.readComposerSnapshot(topicId)
    const item = snapshot.items.find((candidate) => candidate.id === input.followupId)
    if (!item) throw new AgentFollowupError('NOT_FOUND', 'Follow-up not found')
    if (item.editing || item.sending) {
      throw new AgentFollowupError('CONFLICT', 'Follow-up is currently being edited or sent')
    }
    if ((item.revision ?? 0) !== expectedRevision) {
      throw new AgentFollowupError('CONFLICT', 'Follow-up revision changed')
    }
    const sent = await application
      .get('ComposerFollowupQueueService')
      .send(topicId, input.followupId, { expectedRevision })
    if (!sent) throw new AgentFollowupError('CONFLICT', 'Follow-up could not be steered into the active execution')
    return { followupId: input.followupId, executionId: input.expectedExecutionId }
  }

  async edit(
    sessionId: string,
    input: {
      followupId: string
      expectedRevision: string
      text: string
      retainAttachmentIds?: string[]
      addAttachments?: CherryMessagePart[]
    }
  ): Promise<{ followupId: string; revision: string }> {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)
    const expectedRevision = parseNonNegativeRevision(input.expectedRevision)!
    const added = input.addAttachments ?? []

    if (persistence === 'durable') {
      const live = this.readDurableLiveQueue(topicId)
      const item = live?.items.find((candidate) => candidate.id === input.followupId)
      if (!item) {
        if (
          !live &&
          agentSessionMessageService.stagedFollowups(sessionId).some((s) => s.messageId === input.followupId)
        ) {
          throw new AgentFollowupError('TARGET_UNAVAILABLE', 'Session runtime is not connected')
        }
        throw new AgentFollowupError('NOT_FOUND', 'Follow-up not found')
      }
      if (item.editing) throw new AgentFollowupError('CONFLICT', 'Follow-up is currently being edited')
      if (item.revision !== expectedRevision) throw new AgentFollowupError('CONFLICT', 'Follow-up revision changed')

      const preservedNonTextNonFile = item.parts.filter((part) => part.type !== 'text' && part.type !== 'file')
      const existingFileParts = item.parts
        .filter((part): part is FileUIPart => part.type === 'file')
        .map((part, index) => ({ id: filePartAttachmentId(part, index), part }))
      const retainedFiles = selectRetained(existingFileParts, input.retainAttachmentIds).map((entry) => entry.part)

      const nextParts: CherryMessagePart[] = [
        ...(input.text.trim() ? [{ type: 'text' as const, text: input.text }] : []),
        ...preservedNonTextNonFile,
        ...retainedFiles,
        ...added
      ]
      if (!input.text.trim() && retainedFiles.length === 0 && added.length === 0) {
        throw new AgentFollowupError('CONFLICT', 'Edited follow-up must include text or attachments')
      }

      let outcome: { ok: true } | { ok: false; reason: 'conflict' | 'unavailable' }
      try {
        outcome = await application
          .get('AgentSessionRuntimeService')
          .editFollowupAtomic(sessionId, input.followupId, expectedRevision, nextParts)
      } catch (error) {
        mapDispatchError(error)
      }
      if (!outcome.ok) {
        throw new AgentFollowupError(
          outcome.reason === 'unavailable' ? 'TARGET_UNAVAILABLE' : 'CONFLICT',
          outcome.reason === 'unavailable'
            ? 'Session runtime is not connected'
            : 'Follow-up changed or is currently being edited'
        )
      }
      const latest = this.readDurableLiveQueue(topicId)?.items.find((candidate) => candidate.id === input.followupId)
      return {
        followupId: input.followupId,
        revision: String(latest ? latest.revision : expectedRevision + 1)
      }
    }

    const snapshot = this.readComposerSnapshot(topicId)
    const item = snapshot.items.find((candidate) => candidate.id === input.followupId)
    if (!item) throw new AgentFollowupError('NOT_FOUND', 'Follow-up not found')
    if (item.editing || item.sending) {
      throw new AgentFollowupError('CONFLICT', 'Follow-up is currently being edited or sent')
    }
    if ((item.revision ?? 0) !== expectedRevision) {
      throw new AgentFollowupError('CONFLICT', 'Follow-up revision changed')
    }

    const preservedNonTextNonFile = item.payload.userMessageParts.filter(
      (part) => part.type !== 'text' && part.type !== 'file'
    )
    const existingFileParts = item.payload.userMessageParts
      .filter((part): part is FileUIPart => part.type === 'file')
      .map((part, index) => ({ id: filePartAttachmentId(part, index), kind: 'part' as const, value: part }))
    const existingQueued = (item.payload.attachments ?? []).map((attachment, index) => ({
      id: queuedAttachmentId(attachment, index),
      kind: 'queued' as const,
      value: attachment
    }))
    const retainedAll = selectRetained([...existingFileParts, ...existingQueued], input.retainAttachmentIds)
    const retainedFileParts = retainedAll
      .filter((entry): entry is { id: string; kind: 'part'; value: FileUIPart } => entry.kind === 'part')
      .map((entry) => entry.value)
    const retainedQueued = retainedAll
      .filter(
        (entry): entry is { id: string; kind: 'queued'; value: ComposerQueuedAttachment } => entry.kind === 'queued'
      )
      .map((entry) => entry.value)

    if (!input.text.trim() && retainedFileParts.length === 0 && retainedQueued.length === 0 && added.length === 0) {
      throw new AgentFollowupError('CONFLICT', 'Edited follow-up must include text or attachments')
    }

    const nextUserMessageParts: CherryMessagePart[] = [
      ...(input.text.trim() ? [{ type: 'text' as const, text: input.text }] : []),
      ...preservedNonTextNonFile,
      ...retainedFileParts,
      ...added
    ]
    const nextDraft: ComposerFollowupDraft = { text: input.text, tokens: [] }
    const nextPayload: ComposerQueuedMessagePayload = {
      ...item.payload,
      text: input.text,
      userMessageParts: nextUserMessageParts,
      ...(retainedQueued.length ? { attachments: retainedQueued } : { attachments: undefined })
    }
    const updated = application
      .get('ComposerFollowupQueueService')
      .updateItem(topicId, input.followupId, expectedRevision, nextDraft, nextPayload)
    if (!updated) throw new AgentFollowupError('CONFLICT', 'Follow-up changed or is currently locked')
    return { followupId: updated.id, revision: String(updated.revision) }
  }

  async reorder(
    sessionId: string,
    input: { expectedOrder: string[]; order: string[] }
  ): Promise<{ order: string[]; queueRevision: string }> {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)

    if (persistence === 'durable') {
      const live = this.readDurableLiveQueue(topicId)
      if (!live) {
        if (agentSessionMessageService.stagedFollowups(sessionId).length > 0) {
          throw new AgentFollowupError('TARGET_UNAVAILABLE', 'Session runtime is not connected')
        }
        throw new AgentFollowupError('CONFLICT', 'Queue order changed since it was read')
      }
      const applied = await application.get('AgentSessionRuntimeService').changeFollowups(topicId, {
        type: 'reorder',
        before: input.expectedOrder,
        after: input.order
      })
      if (!applied) throw new AgentFollowupError('CONFLICT', 'Queue order changed since it was read')
      return { order: input.order, queueRevision: String(this.runtimeRevision(sessionId)) }
    }

    const applied = application.get('ComposerFollowupQueueService').reorder(topicId, input.expectedOrder, input.order)
    if (!applied) throw new AgentFollowupError('CONFLICT', 'Queue order changed since it was read')
    return { order: input.order, queueRevision: String(this.readComposerSnapshot(topicId).queueRevision) }
  }

  async withdraw(
    sessionId: string,
    input: { followupId: string; expectedRevision?: string }
  ): Promise<{ followupId: string; withdrawn: true }> {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)
    const expectedRevision = parseNonNegativeRevision(input.expectedRevision)

    if (persistence === 'durable') {
      const live = this.readDurableLiveQueue(topicId)
      const item = live?.items.find((candidate) => candidate.id === input.followupId)
      if (!item) {
        if (
          !live &&
          agentSessionMessageService.stagedFollowups(sessionId).some((s) => s.messageId === input.followupId)
        ) {
          throw new AgentFollowupError('TARGET_UNAVAILABLE', 'Session runtime is not connected')
        }
        throw new AgentFollowupError('NOT_FOUND', 'Follow-up not found')
      }
      if (expectedRevision !== undefined && item.revision !== expectedRevision) {
        throw new AgentFollowupError('CONFLICT', 'Follow-up revision changed')
      }
      const applied = await application
        .get('AgentSessionRuntimeService')
        .changeFollowups(topicId, { type: 'withdraw', inputId: input.followupId })
      if (!applied) throw new AgentFollowupError('CONFLICT', 'Follow-up could not be withdrawn')
      return { followupId: input.followupId, withdrawn: true }
    }

    const snapshot = this.readComposerSnapshot(topicId)
    const item = snapshot.items.find((candidate) => candidate.id === input.followupId)
    if (!item) throw new AgentFollowupError('NOT_FOUND', 'Follow-up not found')
    if (item.sending) throw new AgentFollowupError('CONFLICT', 'Follow-up is currently sending')
    if (expectedRevision !== undefined && (item.revision ?? 0) !== expectedRevision) {
      throw new AgentFollowupError('CONFLICT', 'Follow-up revision changed')
    }
    const removed = application
      .get('ComposerFollowupQueueService')
      .remove(topicId, input.followupId, expectedRevision !== undefined ? { expectedRevision } : undefined)
    if (!removed) throw new AgentFollowupError('CONFLICT', 'Follow-up changed or is currently sending')
    return { followupId: input.followupId, withdrawn: true }
  }

  async setPaused(
    sessionId: string,
    input: { paused: boolean; expectedQueueRevision?: string }
  ): Promise<{ paused: boolean; queueRevision: string }> {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)
    const expectedQueueRevision = parseNonNegativeRevision(input.expectedQueueRevision)

    if (persistence === 'durable') {
      if (input.paused) {
        throw new AgentFollowupError('PAUSE_UNSUPPORTED', 'Pausing is not supported for durable follow-up queues', {
          code: 'PAUSE_UNSUPPORTED'
        })
      }
      const currentRevision = this.runtimeRevision(sessionId)
      if (expectedQueueRevision !== undefined && currentRevision !== expectedQueueRevision) {
        throw new AgentFollowupError('CONFLICT', 'Queue revision changed')
      }
      const live = this.readDurableLiveQueue(topicId)
      if (!live) {
        if (agentSessionMessageService.stagedFollowups(sessionId).length > 0) {
          throw new AgentFollowupError('TARGET_UNAVAILABLE', 'Session runtime is not connected')
        }
        return { paused: false, queueRevision: String(currentRevision) }
      }
      if (!live.paused) return { paused: false, queueRevision: String(currentRevision) }
      const applied = await application.get('AgentSessionRuntimeService').changeFollowups(topicId, { type: 'resume' })
      if (!applied) throw new AgentFollowupError('CONFLICT', 'Failed to resume follow-up queue')
      return { paused: false, queueRevision: String(this.runtimeRevision(sessionId)) }
    }

    const snapshot = this.readComposerSnapshot(topicId)
    if (expectedQueueRevision !== undefined && snapshot.queueRevision !== expectedQueueRevision) {
      throw new AgentFollowupError('CONFLICT', 'Queue revision changed')
    }
    if (!snapshot.items.length) {
      if (input.paused) throw new AgentFollowupError('CONFLICT', 'No queued follow-ups to pause')
      return { paused: false, queueRevision: String(snapshot.queueRevision) }
    }
    const applied = application
      .get('ComposerFollowupQueueService')
      .setPaused(topicId, input.paused, expectedQueueRevision !== undefined ? { expectedQueueRevision } : undefined)
    if (!applied) throw new AgentFollowupError('CONFLICT', 'Queue revision changed')
    return { paused: input.paused, queueRevision: String(this.readComposerSnapshot(topicId).queueRevision) }
  }
}

function selectRetained<T extends { id: string }>(
  existing: readonly T[],
  retainIds: readonly string[] | undefined
): T[] {
  if (retainIds === undefined) return [...existing]
  const byId = new Map(existing.map((entry) => [entry.id, entry]))
  const selected: T[] = []
  for (const id of retainIds) {
    const match = byId.get(id)
    if (!match) throw new AgentFollowupError('CONFLICT', 'Attachment list changed since the follow-up was read')
    selected.push(match)
  }
  return selected
}

export const agentFollowupService = new AgentFollowupService()

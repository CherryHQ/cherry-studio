import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'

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
import { FileEntryIdSchema } from '@shared/data/types/file'
import type { CherryMessagePart, FileUIPart } from '@shared/data/types/message'
import type { ServiceTierSelection } from '@shared/data/types/model'
import { readCherryMeta } from '@shared/data/types/uiParts'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import { FILE_TYPE } from '@shared/types/file'
import { getFileTypeByExt } from '@shared/utils/file'

export type AgentFollowupPersistence = 'durable' | 'memory'
export type AgentFollowupState = 'queued' | 'editing' | 'sending'

export type AgentFollowupErrorCode =
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAUSE_UNSUPPORTED'
  | 'TARGET_UNAVAILABLE'
  | 'FORBIDDEN'
  | 'RESOURCE_EXHAUSTED'

export interface AgentFollowupAttachmentBudget {
  maxFiles: number
  maxBytes: number
}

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
const DEFAULT_MAX_FOLLOWUP_FILES = 8
const DEFAULT_MAX_FOLLOWUP_BYTES = 2 * 1024 ** 3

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
  if (attachment.prePublishedPart) return filePartAttachmentId(attachment.prePublishedPart, index)
  return attachment.fileTokenSourceId ? `queued:${attachment.fileTokenSourceId}` : `queued:${index}`
}

function projectQueuedAttachment(attachment: ComposerQueuedAttachment, index: number): AgentFollowupAttachmentView {
  if (attachment.prePublishedPart) return projectFilePart(attachment.prePublishedPart, index)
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

function extractFileExtension(filename: string, mediaType?: string): string {
  const dot = filename.lastIndexOf('.')
  if (dot > 0 && dot < filename.length - 1) return filename.slice(dot).toLowerCase()
  if (mediaType) {
    const normalized = mediaType.split(';', 1)[0]?.trim().toLowerCase()
    for (const [ext, mime] of Object.entries(EXT_MEDIA_TYPES)) {
      if (mime === normalized) return ext
    }
  }
  return ''
}

function measureFilePartBytes(part: FileUIPart): number {
  const meta = readCherryMeta(part)
  const remoteBytes = meta?.remoteAttachment?.byteLength
  if (typeof remoteBytes === 'number' && Number.isFinite(remoteBytes) && remoteBytes >= 0) return remoteBytes
  if (meta?.fileEntryId) {
    const parsed = FileEntryIdSchema.safeParse(meta.fileEntryId)
    if (parsed.success) {
      try {
        const physicalPath = application.get('FileManager').getPhysicalPath(parsed.data)
        const stats = statSync(physicalPath)
        if (stats.isFile() && Number.isFinite(stats.size) && stats.size >= 0) return stats.size
      } catch {
        // Degrade to 0 when an internal file cannot be stat'd.
      }
    }
  }
  return 0
}

function measureQueuedAttachmentBytes(attachment: ComposerQueuedAttachment): number {
  if (attachment.prePublishedPart) {
    const remoteBytes = readCherryMeta(attachment.prePublishedPart)?.remoteAttachment?.byteLength
    if (typeof remoteBytes === 'number' && Number.isFinite(remoteBytes) && remoteBytes >= 0) return remoteBytes
  }
  if (typeof attachment.size === 'number' && Number.isFinite(attachment.size) && attachment.size >= 0) {
    return attachment.size
  }
  if (attachment.data instanceof Uint8Array) return attachment.data.byteLength
  if (attachment.prePublishedPart) return measureFilePartBytes(attachment.prePublishedPart)
  return 0
}

function assertAttachmentBudget(count: number, totalBytes: number, budget?: AgentFollowupAttachmentBudget): void {
  const maxFiles = budget?.maxFiles ?? DEFAULT_MAX_FOLLOWUP_FILES
  const maxBytes = budget?.maxBytes ?? DEFAULT_MAX_FOLLOWUP_BYTES
  if (count > maxFiles || totalBytes > maxBytes) {
    throw new AgentFollowupError('RESOURCE_EXHAUSTED', 'Attachments exceed the message limit')
  }
}

function buildQueuedAttachmentFromFilePart(part: FileUIPart, index: number): ComposerQueuedAttachment {
  const meta = readCherryMeta(part)
  const filename = sanitizeFilename(part.filename)
  const ext = extractFileExtension(filename, part.mediaType)
  const sourceId =
    meta?.fileTokenSourceId || (meta?.fileEntryId ? `remote-${meta.fileEntryId}` : `remote-${index}-${uuidv7()}`)
  const size = measureFilePartBytes(part)
  const type = part.mediaType?.startsWith('image/') ? FILE_TYPE.IMAGE : getFileTypeByExt(ext)
  return {
    fileTokenSourceId: sourceId,
    previewUrl: part.url,
    name: filename,
    origin_name: filename,
    ext,
    size,
    type,
    prePublishedPart: part
  }
}

function assignUniqueAttachmentIds<T>(entries: readonly { baseId: string; item: T }[]): Array<{ id: string; item: T }> {
  const counts = new Map<string, number>()
  return entries.map(({ baseId, item }) => {
    const seen = (counts.get(baseId) ?? 0) + 1
    counts.set(baseId, seen)
    return { id: seen === 1 ? baseId : `${baseId}#${seen}`, item }
  })
}

function buildFileDraftTokens(
  text: string,
  attachments: readonly ComposerQueuedAttachment[],
  startIndex = 0
): ComposerFollowupDraft['tokens'] {
  return attachments.map((attachment, offset) => {
    const { data: _data, prePublishedPart: _part, ...displayAttachment } = attachment
    return {
      id: `file:${attachment.fileTokenSourceId}`,
      kind: 'file',
      label: attachment.origin_name || attachment.name,
      index: startIndex + offset,
      textOffset: text.length,
      payload: displayAttachment
    }
  })
}

function extractTextFromParts(parts: readonly CherryMessagePart[]): string {
  const text = parts
    .filter((part): part is Extract<CherryMessagePart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  return clampUnicode(text, MAX_WIRE_TEXT_LENGTH)
}

function extractAttachmentsFromParts(parts: readonly CherryMessagePart[]): AgentFollowupAttachmentView[] {
  const entries: Array<{ baseId: string; item: AgentFollowupAttachmentView }> = []
  let index = 0
  for (const part of parts) {
    if (part.type !== 'file') continue
    const view = projectFilePart(part, index++)
    entries.push({ baseId: view.attachmentId, item: view })
  }
  return assignUniqueAttachmentIds(entries).map(({ id, item }) => ({ ...item, attachmentId: id }))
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

  private hasActiveTurn(sessionId: string, topicId: string): boolean {
    const manager = application.get('AiStreamManager') as { hasLiveStream?: (id: string) => boolean }
    if (typeof manager.hasLiveStream === 'function' && manager.hasLiveStream(topicId)) return true
    const runtime = application.get('AgentSessionRuntimeService') as {
      getSessionBusyState?: (id: string, opts: { scope: 'foreground' }) => { busy: boolean }
    }
    return typeof runtime.getSessionBusyState === 'function'
      ? runtime.getSessionBusyState(sessionId, { scope: 'foreground' }).busy
      : false
  }

  private activeSteerableTurnId(sessionId: string): string | undefined {
    const runtime = application.get('AgentSessionRuntimeService') as {
      getActiveSteerableTurnId?: (id: string) => string | undefined
    }
    return typeof runtime.getActiveSteerableTurnId === 'function'
      ? runtime.getActiveSteerableTurnId(sessionId)
      : undefined
  }

  private activeSteerableTurnConfig(sessionId: string):
    | {
        turnId: string
        reasoningEffort: ReasoningEffortOption
        serviceTier: ServiceTierSelection
        fastMode: boolean
      }
    | undefined {
    const runtime = application.get('AgentSessionRuntimeService') as {
      getActiveSteerableTurnConfig?: (id: string) =>
        | {
            turnId: string
            reasoningEffort: ReasoningEffortOption
            serviceTier: ServiceTierSelection
            fastMode: boolean
          }
        | undefined
    }
    return typeof runtime.getActiveSteerableTurnConfig === 'function'
      ? runtime.getActiveSteerableTurnConfig(sessionId)
      : undefined
  }

  private canSteer(sessionId: string, hasActiveExecution: boolean): boolean {
    if (!hasActiveExecution) return false
    const runtime = application.get('AgentSessionRuntimeService') as {
      canSteerFollowups?: (id: string) => boolean
      canAcceptNativeSteer?: (
        id: string,
        candidate: {
          reasoningEffort?: ReasoningEffortOption
          serviceTier?: ServiceTierSelection
          fastMode?: boolean
          knowledgeBaseIds?: readonly string[]
        }
      ) => boolean
    }
    const steerConfig = this.activeSteerableTurnConfig(sessionId)
    if (steerConfig && typeof runtime.canAcceptNativeSteer === 'function') {
      return runtime.canAcceptNativeSteer(sessionId, {
        reasoningEffort: steerConfig.reasoningEffort,
        serviceTier: steerConfig.serviceTier,
        fastMode: steerConfig.fastMode,
        knowledgeBaseIds: []
      })
    }
    return typeof runtime.canSteerFollowups === 'function' ? runtime.canSteerFollowups(sessionId) : false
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

  /** Batch-friendly summary projection that computes cold durable staged counts in one SQLite query. */
  getSummaries(
    entries: ReadonlyArray<{ sessionId: string; agentType?: AgentType; hasActiveExecution: boolean }>
  ): Map<string, AgentFollowupSummaryView> {
    const resolved: Array<{
      sessionId: string
      topicId: string
      persistence: AgentFollowupPersistence
      hasActiveExecution: boolean
      live?: ReturnType<AgentFollowupService['readDurableLiveQueue']>
    }> = []
    const coldDurableSessionIds: string[] = []
    for (const entry of entries) {
      let agentType = entry.agentType
      if (!agentType) {
        try {
          const session = agentSessionService.getConversationById(entry.sessionId)
          if (!session.agentId) continue
          agentType = agentService.getAgent(session.agentId)?.type
        } catch {
          continue
        }
      }
      if (!agentType) continue
      const topicId = buildAgentSessionTopicId(entry.sessionId)
      const persistence: AgentFollowupPersistence = agentType === 'pi-durable' ? 'durable' : 'memory'
      const live = persistence === 'durable' ? this.readDurableLiveQueue(topicId) : undefined
      if (persistence === 'durable' && !live) coldDurableSessionIds.push(entry.sessionId)
      resolved.push({
        sessionId: entry.sessionId,
        topicId,
        persistence,
        hasActiveExecution: entry.hasActiveExecution,
        live
      })
    }

    const coldCounts =
      coldDurableSessionIds.length > 0
        ? agentSessionMessageService.countStagedFollowupsBySessionIds(coldDurableSessionIds)
        : new Map<string, number>()

    const summaries = new Map<string, AgentFollowupSummaryView>()
    for (const entry of resolved) {
      if (entry.persistence === 'durable') {
        summaries.set(entry.sessionId, {
          revision: this.runtimeRevision(entry.sessionId),
          count: entry.live ? entry.live.items.length : (coldCounts.get(entry.sessionId) ?? 0),
          paused: entry.live?.paused === true,
          persistence: 'durable',
          canPause: false,
          canSteer: this.canSteer(entry.sessionId, entry.hasActiveExecution)
        })
      } else {
        const snapshot = this.readComposerSnapshot(entry.topicId)
        summaries.set(entry.sessionId, {
          revision: snapshot.queueRevision,
          count: snapshot.items.length,
          paused: snapshot.paused,
          persistence: 'memory',
          canPause: true,
          canSteer: this.canSteer(entry.sessionId, entry.hasActiveExecution)
        })
      }
    }
    return summaries
  }

  /** Lightweight summary suitable for `sessionSchema.followups` and single-session reads. */
  getSummary(
    sessionId: string,
    options: { agentType?: AgentType; hasActiveExecution: boolean }
  ): AgentFollowupSummaryView | undefined {
    return this.getSummaries([{ sessionId, ...options }]).get(sessionId)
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
        canSteer: this.canSteer(sessionId, options.hasActiveExecution),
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
      canSteer: this.canSteer(sessionId, options.hasActiveExecution),
      items: snapshot.items.map((item) => {
        const partAttachments = item.payload.userMessageParts
          .filter((part): part is FileUIPart => part.type === 'file')
          .map((part, index) => {
            const view = projectFilePart(part, index)
            return { baseId: view.attachmentId, item: view }
          })
        const queuedAttachments = (item.payload.attachments ?? []).map((attachment, index) => {
          const view = projectQueuedAttachment(attachment, index)
          return { baseId: view.attachmentId, item: view }
        })
        const attachments = assignUniqueAttachmentIds([...partAttachments, ...queuedAttachments]).map(
          ({ id, item: view }) => ({ ...view, attachmentId: id })
        )
        const text = item.draft.text
          ? clampUnicode(item.draft.text, MAX_WIRE_TEXT_LENGTH)
          : extractTextFromParts(item.payload.userMessageParts)
        return {
          followupId: item.id,
          revision: item.revision ?? 0,
          text,
          attachments,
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
      verifyExecution?: () => boolean
    }
  ): Promise<{
    followupId: string
    revision: string
    mode: 'queue' | 'steer'
    userMessageId: string
    executionId?: string
  }> {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)
    const mode = input.mode ?? 'queue'
    if (input.expectedExecutionId !== undefined && input.activeExecutionId !== input.expectedExecutionId) {
      throw new AgentFollowupError('CONFLICT', 'Execution is no longer active')
    }
    if (!input.activeExecutionId || !this.hasActiveTurn(sessionId, topicId)) {
      throw new AgentFollowupError(
        'CONFLICT',
        mode === 'steer'
          ? 'No active execution to steer'
          : 'No active execution; use agent.messages.send when the session is idle'
      )
    }
    if (mode === 'steer' && !this.canSteer(sessionId, true)) {
      throw new AgentFollowupError('CONFLICT', 'Active execution does not support steering')
    }

    const attachments = input.attachments ?? []
    const textPart = input.text.trim() ? [{ type: 'text' as const, text: input.text }] : []
    const userMessageParts: CherryMessagePart[] = [...textPart, ...attachments]
    if (!userMessageParts.length) {
      throw new AgentFollowupError('CONFLICT', 'Follow-up must include text or attachments')
    }

    if (mode === 'steer' || persistence === 'durable') {
      const followupId = uuidv7()
      const steerConfig = mode === 'steer' ? this.activeSteerableTurnConfig(sessionId) : undefined
      const expectedTurnId =
        mode === 'steer' ? (steerConfig?.turnId ?? this.activeSteerableTurnId(sessionId)) : undefined
      const request: MainDispatchRequest = {
        trigger: 'submit-message',
        topicId,
        userMessageParts,
        userMessageId: followupId,
        requireBusy: true,
        ...(mode === 'steer' ? { requireNativeSteer: true } : { followUp: true }),
        ...(steerConfig
          ? {
              reasoningEffort: steerConfig.reasoningEffort,
              serviceTier: steerConfig.serviceTier,
              ...(steerConfig.fastMode ? { fastMode: true } : {})
            }
          : {}),
        ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
        ...(input.verifyExecution ? { verifyExecution: input.verifyExecution } : {})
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
        userMessageId: followupId,
        executionId: input.activeExecutionId
      }
    }

    const fileAttachments = attachments.filter((part): part is FileUIPart => part.type === 'file')
    const nonFileAttachments = attachments.filter((part) => part.type !== 'file')
    const queuedAttachments = fileAttachments.map(buildQueuedAttachmentFromFilePart)
    const userMessageId = uuidv7()
    const item = application.get('ComposerFollowupQueueService').enqueue({
      topicId,
      userMessageId,
      draft: { text: input.text, tokens: buildFileDraftTokens(input.text, queuedAttachments) },
      payload: {
        text: input.text,
        userMessageParts: [...textPart, ...nonFileAttachments],
        ...(queuedAttachments.length ? { attachments: queuedAttachments } : {})
      }
    })
    return {
      followupId: item.id,
      revision: String(item.revision ?? 0),
      mode: 'queue',
      userMessageId,
      executionId: input.activeExecutionId
    }
  }

  async steer(
    sessionId: string,
    input: {
      followupId: string
      expectedRevision: string
      expectedExecutionId: string
      activeExecutionId?: string
      verifyExecution?: () => boolean
    }
  ): Promise<{ followupId: string; executionId: string }> {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)
    const expectedRevision = parseNonNegativeRevision(input.expectedRevision)!
    if (!input.activeExecutionId || input.activeExecutionId !== input.expectedExecutionId) {
      throw new AgentFollowupError('CONFLICT', 'Execution is no longer active')
    }
    if (!this.canSteer(sessionId, true)) {
      throw new AgentFollowupError('CONFLICT', 'Active execution does not support steering')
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
      if (input.verifyExecution && !input.verifyExecution()) {
        throw new AgentFollowupError('CONFLICT', 'Execution is no longer active')
      }

      const expectedTurnId = this.activeSteerableTurnId(sessionId)
      const applied = await application
        .get('AgentSessionRuntimeService')
        .changeFollowups(topicId, { type: 'steer', inputId: input.followupId }, undefined, {
          ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
          ...(input.verifyExecution ? { verifyExecution: input.verifyExecution } : {})
        })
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
    const steerConfig = this.activeSteerableTurnConfig(sessionId)
    const expectedTurnId = steerConfig?.turnId ?? this.activeSteerableTurnId(sessionId)
    const sent = await application.get('ComposerFollowupQueueService').send(topicId, input.followupId, {
      expectedRevision,
      requireBusy: true,
      requireNativeSteer: true,
      ...(steerConfig
        ? {
            reasoningEffort: steerConfig.reasoningEffort,
            serviceTier: steerConfig.serviceTier,
            fastMode: steerConfig.fastMode
          }
        : {}),
      ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
      ...(input.verifyExecution ? { verifyExecution: input.verifyExecution } : {})
    })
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
      attachmentBudget?: AgentFollowupAttachmentBudget
    }
  ): Promise<{ followupId: string; revision: string }> {
    const { topicId, persistence } = this.resolveSessionBackend(sessionId)
    const expectedRevision = parseNonNegativeRevision(input.expectedRevision)!
    const added = input.addAttachments ?? []
    const addedFileParts = added.filter((part): part is FileUIPart => part.type === 'file')
    const addedNonFileParts = added.filter((part) => part.type !== 'file')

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
      const existingFileParts = assignUniqueAttachmentIds(
        item.parts
          .filter((part): part is FileUIPart => part.type === 'file')
          .map((part, index) => ({ baseId: filePartAttachmentId(part, index), item: part }))
      ).map(({ id, item: part }) => ({ id, part }))
      const retainedFiles = selectRetained(existingFileParts, input.retainAttachmentIds).map((entry) => entry.part)

      const totalFileCount = retainedFiles.length + addedFileParts.length
      const totalFileBytes =
        retainedFiles.reduce((sum, part) => sum + measureFilePartBytes(part), 0) +
        addedFileParts.reduce((sum, part) => sum + measureFilePartBytes(part), 0)
      assertAttachmentBudget(totalFileCount, totalFileBytes, input.attachmentBudget)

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
    type MemoryAttachmentEntry =
      | { kind: 'part'; value: FileUIPart }
      | { kind: 'queued'; value: ComposerQueuedAttachment }
    const existingFileParts: Array<{ baseId: string; item: MemoryAttachmentEntry }> = item.payload.userMessageParts
      .filter((part): part is FileUIPart => part.type === 'file')
      .map((part, index) => ({
        baseId: filePartAttachmentId(part, index),
        item: { kind: 'part' as const, value: part }
      }))
    const existingQueued: Array<{ baseId: string; item: MemoryAttachmentEntry }> = (item.payload.attachments ?? []).map(
      (attachment, index) => ({
        baseId: queuedAttachmentId(attachment, index),
        item: { kind: 'queued' as const, value: attachment }
      })
    )
    const existingAll = assignUniqueAttachmentIds<MemoryAttachmentEntry>([...existingFileParts, ...existingQueued]).map(
      ({ id, item: entry }) => ({
        id,
        ...entry
      })
    )
    const retainedAll = selectRetained(existingAll, input.retainAttachmentIds)

    const totalFileCount = retainedAll.length + addedFileParts.length
    const totalFileBytes =
      retainedAll.reduce(
        (sum, entry) =>
          sum + (entry.kind === 'part' ? measureFilePartBytes(entry.value) : measureQueuedAttachmentBytes(entry.value)),
        0
      ) + addedFileParts.reduce((sum, part) => sum + measureFilePartBytes(part), 0)
    assertAttachmentBudget(totalFileCount, totalFileBytes, input.attachmentBudget)

    if (!input.text.trim() && retainedAll.length === 0 && added.length === 0) {
      throw new AgentFollowupError('CONFLICT', 'Edited follow-up must include text or attachments')
    }

    const retainedQueuedInOrder = retainedAll.map((entry, index) =>
      entry.kind === 'part' ? buildQueuedAttachmentFromFilePart(entry.value, index) : entry.value
    )
    const addedQueued = addedFileParts.map((part, index) =>
      buildQueuedAttachmentFromFilePart(part, retainedQueuedInOrder.length + index)
    )
    const nextQueued = [...retainedQueuedInOrder, ...addedQueued]

    const nextUserMessageParts: CherryMessagePart[] = [
      ...(input.text.trim() ? [{ type: 'text' as const, text: input.text }] : []),
      ...preservedNonTextNonFile,
      ...addedNonFileParts
    ]
    const preservedNonFileTokens = item.draft.tokens
      .filter((token) => token.kind !== 'file')
      .map((token, index) => ({
        ...token,
        index,
        textOffset: Math.min(Math.max(0, token.textOffset), input.text.length)
      }))
    const nextDraft: ComposerFollowupDraft = {
      text: input.text,
      tokens: [
        ...preservedNonFileTokens,
        ...buildFileDraftTokens(input.text, nextQueued, preservedNonFileTokens.length)
      ]
    }
    const nextPayload: ComposerQueuedMessagePayload = {
      ...item.payload,
      text: input.text,
      userMessageParts: nextUserMessageParts,
      ...(nextQueued.length ? { attachments: nextQueued } : { attachments: undefined })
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

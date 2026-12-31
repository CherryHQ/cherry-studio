import { createHash } from 'node:crypto'
import { type BigIntStats, closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { open, stat } from 'node:fs/promises'

import { getToolName, isToolUIPart } from 'ai'

import { application } from '@application'
import { dshModelAddress } from '@cherrystudio/agent-runtime-deepseek-harness-acp/cli'
import { getCanonicalToolDisplayTitle } from '@cherrystudio/agent-runtime/tools'
import {
  modelOptionSchema,
  modelSummarySchema,
  type RemoteModelDefaultKind,
  type RemoteModelSummary,
  type RemoteSessionControls
} from '@cherrystudio/remote-protocol/agent'
import type {
  AgentInteraction,
  AgentInteractionSummary,
  AgentParams,
  AgentMessage,
  AgentMessageListItem,
  AgentPart,
  AgentSession,
  ContentRef
} from '@cherrystudio/remote-protocol/agent'
import { RemoteRpcError } from '@cherrystudio/remote-transport'
import type { DbOrTx } from '@data/db/types'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { modelService } from '@data/services/ModelService'
import { pinService } from '@data/services/PinService'
import { providerService } from '@data/services/ProviderService'
import { agentFollowupService, type AgentFollowupSummaryView } from '@main/ai/agentSession/AgentFollowupService'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { normalizePermissionMode } from '@shared/ai/agentPermissionMode'
import { isAgentModelSelectable } from '@shared/ai/agentRuntimeCapabilities'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import {
  getLocalAgentLaunchMode,
  getLocalAgentPreset,
  getLocalAgentProtocol,
  getLocalSessionPermission,
  type LocalAgentModelSelection,
  type LocalAgentRuntime,
  type LocalAgentSelection,
  type LocalAgentSessionView
} from '@shared/ai/localAgent'
import { deriveThinkingOptions } from '@shared/ai/reasoning'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentType } from '@shared/data/types/agent'
import { FileEntryIdSchema } from '@shared/data/types/file'
import type { CherryMessagePart } from '@shared/data/types/message'
import {
  type Model,
  type UniqueModelId,
  UniqueModelIdSchema,
  createUniqueModelId,
  parseUniqueModelId
} from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { type CherryFileMeta, readCherryCallMeta, readCherryMeta } from '@shared/data/types/uiParts'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli, DEEPSEEK_HARNESS_GATEWAY_ROUTE } from '@shared/types/codeCli'
import type { SerializedError } from '@shared/types/error'
import { formatGatewayModelId } from '@shared/utils/apiGateway'
import { createCherryCloudModelAccess } from '@shared/utils/cherryCloudModelAvailability'
import { parseDataUrl } from '@shared/utils/dataUrl'

import { DEFAULT_PAGE, pageOf, queryPage } from './agentPagination'
import { toMessageUsage } from './agentUsage'
import {
  applySavedPermissionModeToSelection,
  boundSessionControls,
  mapAgentType,
  mapCherryModelIconFields,
  mapCherryModelOptionMetadata,
  mapLocalConfigOptions,
  mapLocalModelSelectionStatus,
  mapLocalNativeModelIconFields,
  mapLocalNativeModelOptionMetadata,
  mapLocalPermissionControl,
  mapPermissionMode,
  mapReasoningEffort,
  mapServiceTier,
  mapSessionEffortControl
} from './controlMappers'
import { describeInteraction, interactionCommandPolicy } from './interactionProjection'
import { resolveRemoteAgentAvatar } from './localAgentAvatars'
import {
  isLocalAgentGatewayModelEligible,
  isLocalNativeProviderId,
  localNativeProviderId,
  peekCachedLocalNativeModels,
  probeLocalNativeModels,
  supportsLocalAgentGatewayModels,
  type VerifiedLocalNativeModel
} from './localAgentModels'

export { inputDigest } from './interactionProjection'

/** Text above this many UTF-16 units travels as a content reference so live event batches stay under the 16 KiB limit. */
export const INLINE_TEXT_LIMIT = 4096
/** Persisted history reads use agent.parts.list (62,279 B page budget), allowing larger inline text without N+1 content reads. */
export const PERSISTED_INLINE_TEXT_LIMIT = 16_384
export const PERSISTED_INLINE_JSON_BYTES = 32_768

export interface InlineLimit {
  maxChars: number
  maxJsonBytes?: number
}

const DEFAULT_INLINE_LIMIT: InlineLimit = { maxChars: INLINE_TEXT_LIMIT }
const PERSISTED_INLINE_LIMIT: InlineLimit = {
  maxChars: PERSISTED_INLINE_TEXT_LIMIT,
  maxJsonBytes: PERSISTED_INLINE_JSON_BYTES
}
const FILE_HASH_CHUNK_BYTES = 64 * 1024
const SYNC_FILE_HASH_MAX_BYTES = 4 * 1024 * 1024
const MAX_FILE_HASH_CACHE = 256
const managedFileHashCache = new Map<
  string,
  { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint; sha256: string }
>()

interface ResolvedManagedFileRef {
  byteLength: number
  sha256: string
  revision?: string
}

function revisionFromSha256(digest: string): string {
  return BigInt(`0x${digest.slice(0, 16)}`).toString(10)
}

function sameFileStats(
  a: Pick<BigIntStats, 'size' | 'mtimeNs' | 'ctimeNs' | 'ino'>,
  b: Pick<BigIntStats, 'size' | 'mtimeNs' | 'ctimeNs' | 'ino'>
): boolean {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.ino === b.ino
}

function rememberManagedFileHash(
  physicalPath: string,
  entry: { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint; sha256: string }
): void {
  managedFileHashCache.delete(physicalPath)
  managedFileHashCache.set(physicalPath, entry)
  if (managedFileHashCache.size > MAX_FILE_HASH_CACHE) {
    const oldest = managedFileHashCache.keys().next().value
    if (oldest !== undefined) managedFileHashCache.delete(oldest)
  }
}

function resolveManagedFilePath(fileEntryId: string): string | undefined {
  const parsed = FileEntryIdSchema.safeParse(fileEntryId)
  if (!parsed.success) return undefined
  try {
    const physicalPath = application.get('FileManager').getPhysicalPath(parsed.data)
    return typeof physicalPath === 'string' && physicalPath.length > 0 ? physicalPath : undefined
  } catch {
    return undefined
  }
}

async function resolveManagedFileRefAsync(
  meta: CherryFileMeta | undefined
): Promise<ResolvedManagedFileRef | undefined> {
  if (!meta?.fileEntryId) return undefined
  if (meta.remoteAttachment) return meta.remoteAttachment
  const physicalPath = resolveManagedFilePath(meta.fileEntryId)
  if (!physicalPath) return undefined
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const initialStats = await stat(physicalPath, { bigint: true })
    if (!initialStats.isFile()) return undefined
    const cached = managedFileHashCache.get(physicalPath)
    if (cached && sameFileStats(cached, initialStats)) {
      return {
        byteLength: Number(initialStats.size),
        sha256: cached.sha256,
        revision: revisionFromSha256(cached.sha256)
      }
    }
    handle = await open(physicalPath, 'r')
    const stats = await handle.stat({ bigint: true })
    if (!stats.isFile()) return undefined
    const size = Number(stats.size)
    if (!Number.isSafeInteger(size)) return undefined
    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(Math.min(FILE_HASH_CHUNK_BYTES, Math.max(1, size)))
    let position = 0
    while (position < size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position)
      if (bytesRead === 0) break
      hash.update(chunk.subarray(0, bytesRead))
      position += bytesRead
    }
    if (position !== size || !sameFileStats(await handle.stat({ bigint: true }), stats)) return undefined
    const digest = hash.digest('hex')
    rememberManagedFileHash(physicalPath, {
      size: stats.size,
      mtimeNs: stats.mtimeNs,
      ctimeNs: stats.ctimeNs,
      ino: stats.ino,
      sha256: digest
    })
    return { byteLength: size, sha256: digest, revision: revisionFromSha256(digest) }
  } catch {
    return undefined
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // Ignore close errors while degrading unreadable files.
      }
    }
  }
}

async function precomputeManagedFileRefs(parts: CherryMessagePart[]): Promise<Map<string, ResolvedManagedFileRef>> {
  const refs = new Map<string, ResolvedManagedFileRef>()
  for (const part of parts) {
    if (part.type !== 'file') continue
    const meta = readCherryMeta(part)
    if (!meta?.fileEntryId || meta.remoteAttachment || refs.has(meta.fileEntryId)) continue
    const resolved = await resolveManagedFileRefAsync(meta)
    if (resolved) refs.set(meta.fileEntryId, resolved)
  }
  return refs
}

function resolveManagedFileRef(meta: CherryFileMeta | undefined): ResolvedManagedFileRef | undefined {
  if (!meta?.fileEntryId) return undefined
  if (meta.remoteAttachment) return meta.remoteAttachment
  const physicalPath = resolveManagedFilePath(meta.fileEntryId)
  if (!physicalPath) return undefined
  let fd: number | undefined
  try {
    const initialStats = statSync(physicalPath, { bigint: true })
    if (!initialStats.isFile()) return undefined
    const cached = managedFileHashCache.get(physicalPath)
    if (cached && sameFileStats(cached, initialStats)) {
      return {
        byteLength: Number(initialStats.size),
        sha256: cached.sha256,
        revision: revisionFromSha256(cached.sha256)
      }
    }
    // Keep synchronous live-stream projection bounded so large uncached files never stall the main process.
    if (initialStats.size > BigInt(SYNC_FILE_HASH_MAX_BYTES)) return undefined
    fd = openSync(physicalPath, 'r')
    const stats = fstatSync(fd, { bigint: true })
    if (!stats.isFile() || stats.size > BigInt(SYNC_FILE_HASH_MAX_BYTES)) return undefined
    const size = Number(stats.size)
    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(Math.min(FILE_HASH_CHUNK_BYTES, Math.max(1, size)))
    let totalRead = 0
    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      hash.update(chunk.subarray(0, bytesRead))
      totalRead += bytesRead
    }
    if (totalRead !== size || !sameFileStats(fstatSync(fd, { bigint: true }), stats)) return undefined
    const digest = hash.digest('hex')
    rememberManagedFileHash(physicalPath, {
      size: stats.size,
      mtimeNs: stats.mtimeNs,
      ctimeNs: stats.ctimeNs,
      ino: stats.ino,
      sha256: digest
    })
    return { byteLength: size, sha256: digest, revision: revisionFromSha256(digest) }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors while degrading unreadable files.
      }
    }
  }
}

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')
export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
export const revisionOf = (iso: string): string => String(Date.parse(iso))

export type PartContent = { text: string } | { ref: ContentRef }

export function contentOf(
  contentId: string,
  revision: string,
  text: string,
  mediaType = 'text/plain',
  inlineLimit: InlineLimit = DEFAULT_INLINE_LIMIT
): PartContent {
  const fitsChars = text.length <= inlineLimit.maxChars
  const fitsBytes =
    inlineLimit.maxJsonBytes === undefined ||
    Buffer.byteLength(JSON.stringify(text), 'utf8') <= inlineLimit.maxJsonBytes
  if (fitsChars && fitsBytes) return { text }
  const bytes = utf8(text)
  return {
    ref: { contentId, revision, byteLength: String(bytes.length), mediaType, sha256: sha256(bytes) }
  }
}

export function projectInteractionContent(
  messageId: string,
  rawInput: unknown,
  { summary, form, configPreview }: ReturnType<typeof describeInteraction>,
  pins?: Map<string, Uint8Array>,
  includeForm = true
): AgentInteraction {
  const contentId = `${messageId}:approval:${summary.interactionId}`
  const inputText = JSON.stringify(rawInput ?? null)
  const input = contentOf(contentId, summary.revision, inputText)
  if (pins && 'ref' in input) pins.set(`${contentId}:${summary.revision}`, utf8(inputText))
  if (!includeForm || !form) return { ...summary, input }

  const formText = JSON.stringify(form)
  const formContent = contentOf(`${contentId}:form`, summary.revision, formText, 'application/json')
  if ('ref' in formContent) {
    formContent.ref.contentId += `:${formContent.ref.sha256}`
    pins?.set(`${formContent.ref.contentId}:${summary.revision}`, utf8(formText))
  }
  return {
    ...summary,
    input,
    form: 'ref' in formContent ? formContent : form,
    ...(configPreview && JSON.stringify(configPreview).length <= INLINE_TEXT_LIMIT && { configPreview })
  }
}

export function notFound<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND)
      throw new RemoteRpcError('NOT_FOUND', 'Resource not found')
    throw error
  }
}

export function sliceContent(
  bytes: Uint8Array,
  offset: string,
  maxBytes: number
): { offset: string; dataBase64: string; nextOffset: string; eof: boolean; sha256: string } {
  const start = Number(offset)
  if (!Number.isSafeInteger(start) || start < 0 || start > bytes.length)
    throw new RemoteRpcError('NOT_FOUND', 'Offset exceeds content length')
  const slice = bytes.subarray(start, start + maxBytes)
  return {
    offset,
    dataBase64: Buffer.from(slice).toString('base64'),
    nextOffset: String(start + slice.length),
    eof: start + slice.length === bytes.length,
    sha256: sha256(bytes)
  }
}

export function countPendingInteractionsBySessionIds(sessionIds: readonly string[]): Map<string, number> {
  const uniqueIds = [...new Set(sessionIds)]
  const counts = new Map<string, number>()
  if (uniqueIds.length === 0) return counts

  const idsBySession = agentSessionMessageService.listPendingApprovalIdsBySessionIds(uniqueIds)
  const targetSet = new Set(uniqueIds)
  const liveCandidates = toolApprovalRegistry
    .listPending({ excludePresentations: ['application'] })
    .filter((entry) => targetSet.has(entry.sessionId))

  if (liveCandidates.length > 0) {
    const eligible = agentSessionService.listEligibleSessionMetadataByIds(
      liveCandidates.map((entry) => entry.sessionId)
    )
    for (const entry of liveCandidates) {
      if (!eligible.has(entry.sessionId)) continue
      let ids = idsBySession.get(entry.sessionId)
      if (!ids) {
        ids = new Set<string>()
        idsBySession.set(entry.sessionId, ids)
      }
      ids.add(entry.approvalId)
    }
  }

  for (const [sessionId, ids] of idsBySession) {
    if (ids.size > 0) counts.set(sessionId, ids.size)
  }
  return counts
}

export function countPendingInteractionsForSession(sessionId: string): number {
  return countPendingInteractionsBySessionIds([sessionId]).get(sessionId) ?? 0
}

export function mapLinkedSource(linkedSource: AgentSessionEntity['linkedSource']): AgentSession['linkedSource'] {
  if (linkedSource === undefined) return undefined
  switch (linkedSource) {
    case 'scheduled':
      return 'scheduled'
    case 'channel':
      return 'channel'
    default:
      return linkedSource satisfies never
  }
}

function mapWorkspaceKind(type: AgentSessionEntity['workspace']['type']): NonNullable<AgentSession['workspaceKind']> {
  switch (type) {
    case 'system':
      return 'system'
    case 'user':
      return 'registered'
    default:
      return type satisfies never
  }
}

export function historyRevisionOf(session: Pick<AgentSessionEntity, 'id' | 'createdAt'>): string {
  const latest = agentSessionMessageService.getHistoryRevisionTimestamp(session.id)
  return String(Math.max(latest ?? 0, Date.parse(session.createdAt)))
}

export function toSessionSummary(
  session: AgentSessionEntity,
  activeExecutionId?: string,
  options?: {
    includeControls?: boolean
    pendingInteractionCount?: number
    pinned?: boolean
    historyRevision?: string
    agentType?: AgentType
    precomputedFollowups?: AgentFollowupSummaryView
  }
): AgentSession | undefined {
  if (!session.agentId) return undefined
  const historyRevision = options?.historyRevision ?? historyRevisionOf(session)
  const idleRevision = revisionOf(session.updatedAt)
  const pinned = options?.pinned ?? pinService.isPinned('session', session.id)
  const linkedSource = mapLinkedSource(session.linkedSource)
  const resolvedAgentType = options?.agentType ?? agentService.getAgent(session.agentId)?.type
  const followupsSummary =
    session.deletedAt != null
      ? undefined
      : (options?.precomputedFollowups ??
        agentFollowupService.getSummary(session.id, {
          agentType: resolvedAgentType,
          hasActiveExecution: Boolean(activeExecutionId)
        }))
  const controls = options?.includeControls ? projectSessionControls(session) : undefined
  return {
    sessionId: session.id,
    agentId: session.agentId,
    workspaceId: session.workspaceId,
    workspaceKind: mapWorkspaceKind(session.workspace.type),
    title: session.name,
    updatedAt: new Date(session.updatedAt).toISOString(),
    historyRevision,
    ...(activeExecutionId ? { activeExecutionId } : { idleRevision }),
    ...(controls ? { controls } : {}),
    pinned: session.deletedAt != null ? false : pinned,
    completedAt: session.completedAt != null ? new Date(session.completedAt).toISOString() : null,
    ...(linkedSource ? { linkedSource } : {}),
    lastActivityAt: new Date(session.lastActivityAt).toISOString(),
    ...(session.deletedAt != null ? { deletedAt: new Date(session.deletedAt).toISOString() } : {}),
    ...(options?.pendingInteractionCount !== undefined
      ? { pendingInteractionCount: options.pendingInteractionCount }
      : {}),
    ...(followupsSummary
      ? {
          followups: {
            revision: String(followupsSummary.revision),
            count: followupsSummary.count,
            paused: followupsSummary.paused,
            persistence: followupsSummary.persistence,
            canPause: followupsSummary.canPause,
            canSteer: followupsSummary.canSteer
          }
        }
      : {})
  }
}

/** Batch-friendly projection entrypoint for paginated session lists; omits heavy controls and avoids per-row N+1 lookups. */
export function buildSessionSummaries(
  sessions: readonly AgentSessionEntity[],
  resolveActiveExecutionId: (sessionId: string) => string | undefined
): AgentSession[] {
  const sessionIds = sessions.map((session) => session.id)
  const pinnedIds = pinService.getPinnedEntityIds('session', sessionIds)
  const historyRevisions = agentSessionMessageService.getHistoryRevisionTimestamps(sessionIds)
  const pendingCounts = countPendingInteractionsBySessionIds(sessionIds)
  const agentTypes = new Map<string, AgentType | undefined>()
  const activeExecutionIds = new Map<string, string | undefined>()
  const followupBatch: Array<{ sessionId: string; agentType?: AgentType; hasActiveExecution: boolean }> = []
  for (const session of sessions) {
    if (!session.agentId) continue
    if (!agentTypes.has(session.agentId)) {
      agentTypes.set(session.agentId, agentService.getAgent(session.agentId)?.type)
    }
    const activeExecutionId = resolveActiveExecutionId(session.id)
    activeExecutionIds.set(session.id, activeExecutionId)
    if (session.deletedAt == null) {
      followupBatch.push({
        sessionId: session.id,
        agentType: agentTypes.get(session.agentId),
        hasActiveExecution: Boolean(activeExecutionId)
      })
    }
  }
  const followupsBySessionId = agentFollowupService.getSummaries(followupBatch)
  return sessions.flatMap((session) => {
    if (!session.agentId) return []
    const historyRevision = String(Math.max(historyRevisions.get(session.id) ?? 0, Date.parse(session.createdAt)))
    const summary = toSessionSummary(session, activeExecutionIds.get(session.id), {
      pinned: pinnedIds.has(session.id),
      historyRevision,
      pendingInteractionCount: pendingCounts.get(session.id) ?? 0,
      agentType: agentTypes.get(session.agentId),
      precomputedFollowups: followupsBySessionId.get(session.id)
    })
    return summary ? [summary] : []
  })
}

export function getSession(sessionId: string): AgentSessionEntity {
  return notFound(() => agentSessionService.getConversationById(sessionId))
}

export type ProjectedPart = { part: AgentPart; text: string }

export function wireToolName(name: string): string {
  // Native runtimes can use a full command title where the wire expects an opaque ID.
  return (
    name
      .slice(0, 256)
      .replace(/[\uD800-\uDBFF]$/, '')
      .toWellFormed() || 'tool'
  )
}

const WIRE_TOOL_CALL_ID_PREFIX = 'tc-sha256:'

/** Deterministically maps invalid or oversized tool call IDs onto a reserved opaqueId namespace. */
export function wireToolCallId(toolCallId: string): string {
  if (
    toolCallId.length >= 1 &&
    toolCallId.length <= 256 &&
    !toolCallId.startsWith(WIRE_TOOL_CALL_ID_PREFIX) &&
    toolCallId.toWellFormed() === toolCallId
  ) {
    return toolCallId
  }
  return `${WIRE_TOOL_CALL_ID_PREFIX}${sha256(utf8(toolCallId))}`
}

/** Ensures live tool partIds stay within opaqueId's 256-unit limit even with boundary-length IDs. */
export function wireToolPartId(messageId: string, toolCallId: string, suffix: 'in' | 'out'): string {
  const candidate = `${messageId}:tool:${wireToolCallId(toolCallId)}:${suffix}`
  if (candidate.length <= 256 && candidate.toWellFormed() === candidate) return candidate
  const hashed = `${messageId}:tool:${WIRE_TOOL_CALL_ID_PREFIX}${sha256(utf8(toolCallId))}:${suffix}`
  if (hashed.length <= 256 && hashed.toWellFormed() === hashed) return hashed
  return `tool:${sha256(utf8(`${messageId}\0${toolCallId}`))}:${suffix}`
}

function legacyExternalRecord(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const candidate = record.externalTool ?? record.localAcpTool
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    ? (candidate as Record<string, unknown>)
    : undefined
}

function isMobileExternalCanonical(providerMetadata: unknown): boolean {
  const cherry = readCherryCallMeta({ callProviderMetadata: providerMetadata })
  if (!cherry?.canonicalTool) return false
  if (cherry.canonicalTool.kind === 'ask_user_question' || cherry.canonicalTool.kind === 'custom') return false
  if (cherry.canonicalTool.kind === 'generic') return true
  return cherry.transport !== 'claude-agent' && cherry.transport !== 'pi-agent'
}

/** Mobile clients still display `ACP: <caption>` as the generic external tool card heading. */
export function formatRemoteExternalToolName(toolName: string, input: unknown, providerMetadata?: unknown): string {
  const cherry = readCherryCallMeta({ callProviderMetadata: providerMetadata })
  if (cherry?.canonicalTool && isMobileExternalCanonical(providerMetadata)) {
    const title = getCanonicalToolDisplayTitle(cherry.canonicalTool)
    if (title) return `ACP: ${title}`
  }
  const legacy = legacyExternalRecord(input)
  const legacyTitle = typeof legacy?.title === 'string' ? legacy.title.trim() : undefined
  if (legacyTitle) return `ACP: ${legacyTitle}`
  if (toolName.startsWith('ACP: ')) {
    const stripped = toolName.slice(5).trim()
    return stripped ? `ACP: ${stripped}` : toolName
  }
  return toolName
}

/** Mobile clients expect external tool payloads under the legacy `localAcpTool` key. */
export function formatRemoteExternalToolInput(input: unknown, providerMetadata?: unknown): unknown {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>
    if ('externalTool' in record && !('localAcpTool' in record)) {
      const { externalTool, ...rest } = record
      return { ...rest, localAcpTool: externalTool }
    }
    if ('localAcpTool' in record) return input
  }
  if (isMobileExternalCanonical(providerMetadata)) {
    const canonical = readCherryCallMeta({ callProviderMetadata: providerMetadata })?.canonicalTool
    if (canonical) {
      const name =
        canonical.kind === 'generic'
          ? canonical.name
          : canonical.kind === 'custom'
            ? canonical.fallback.name
            : canonical.rawName
      const title = getCanonicalToolDisplayTitle(canonical)
      return {
        localAcpTool: {
          ...(name && { name }),
          ...(title && { title }),
          ...(input !== undefined && { rawInput: input })
        }
      }
    }
  }
  return input ?? null
}

function dataPart(
  partId: string,
  revision: string,
  name: string,
  value: unknown,
  inlineLimit: InlineLimit = DEFAULT_INLINE_LIMIT
): ProjectedPart {
  const text = JSON.stringify(value)
  return {
    part: {
      partId,
      revision,
      kind: 'data',
      name,
      content: contentOf(partId, revision, text, 'text/plain', inlineLimit)
    },
    text
  }
}

/** Persisted parts get index-based IDs; live parts use stream IDs and are tombstoned once history commits. */
export function projectPersistedParts(
  message: AgentSessionMessageEntity,
  resolveFiles = true,
  precomputedFileRefs?: Map<string, ResolvedManagedFileRef>
): ProjectedPart[] {
  return projectMessageParts(
    { id: message.id, parts: message.data.parts ?? [], modelId: message.modelId },
    revisionOf(message.updatedAt),
    PERSISTED_INLINE_LIMIT,
    resolveFiles,
    precomputedFileRefs
  )
}

export function projectMessageParts(
  message: { id: string; parts: CherryMessagePart[]; modelId?: string | null },
  revision: string,
  inlineLimit: InlineLimit = DEFAULT_INLINE_LIMIT,
  resolveFiles = true,
  precomputedFileRefs?: Map<string, ResolvedManagedFileRef>
): ProjectedPart[] {
  return message.parts.flatMap((part, index) =>
    projectMessagePart(
      part,
      `${message.id}:${index}`,
      revision,
      message.modelId,
      inlineLimit,
      resolveFiles,
      precomputedFileRefs
    )
  )
}

function isHiddenRemotePart(part: CherryMessagePart): boolean {
  if (!('providerMetadata' in part) || !part.providerMetadata || typeof part.providerMetadata !== 'object') {
    return false
  }
  const cherry = (part.providerMetadata as { cherry?: unknown }).cherry
  return Boolean(cherry && typeof cherry === 'object' && (cherry as { hidden?: unknown }).hidden === true)
}

function defaultInlineFileName(mediaType: string | undefined): string {
  if (!mediaType) return 'file'
  const [kind, rawSubtype] = mediaType.split('/', 2)
  const subtype = rawSubtype?.split(';', 1)[0]?.replaceAll(/[^a-z0-9.+-]/gi, '')
  if (kind && subtype) return `${kind}.${subtype}`
  return 'file'
}

export function decodeInlineDataUrl(url: string | undefined): Uint8Array | undefined {
  if (!url) return undefined
  const parsed = parseDataUrl(url)
  if (!parsed) return undefined
  if (parsed.isBase64) {
    return new Uint8Array(Buffer.from(parsed.data, 'base64'))
  }
  try {
    return utf8(decodeURIComponent(parsed.data))
  } catch {
    return undefined
  }
}

export function projectMessagePart(
  part: CherryMessagePart,
  partId: string,
  revision: string,
  modelId?: string | null,
  inlineLimit: InlineLimit = DEFAULT_INLINE_LIMIT,
  resolveFiles = true,
  precomputedFileRefs?: Map<string, ResolvedManagedFileRef>
): ProjectedPart[] {
  const projected: ProjectedPart[] = []
  if (isHiddenRemotePart(part)) {
    return projected
  }
  if (part.type === 'text' || part.type === 'reasoning') {
    projected.push({
      part: {
        partId,
        revision,
        kind: part.type,
        content: contentOf(partId, revision, part.text, 'text/plain', inlineLimit),
        state: 'completed'
      },
      text: part.text
    })
  } else if (isToolUIPart(part)) {
    // Older clients display toolName as the card heading.
    const toolName = wireToolName(
      formatRemoteExternalToolName(getToolName(part), part.input, part.callProviderMetadata)
    )
    const toolCallId = wireToolCallId(part.toolCallId)
    const input = JSON.stringify(formatRemoteExternalToolInput(part.input, part.callProviderMetadata))
    projected.push({
      part: {
        partId: `${partId}:in`,
        revision,
        kind: 'tool-input',
        toolName,
        toolCallId,
        content: contentOf(`${partId}:in`, revision, input),
        state: 'completed'
      },
      text: input
    })
    if (part.state === 'output-available' || part.state === 'output-error' || part.state === 'output-denied') {
      const output = JSON.stringify(
        part.state === 'output-available'
          ? (part.output ?? null)
          : part.state === 'output-error'
            ? part.errorText
            : part.approval?.reason?.trim() || 'denied'
      )
      projected.push({
        part: {
          partId: `${partId}:out`,
          revision,
          kind: 'tool-output',
          toolName,
          toolCallId,
          content: contentOf(`${partId}:out`, revision, output),
          state: part.state === 'output-available' ? 'completed' : 'failed'
        },
        text: output
      })
    }
  } else if (part.type === 'data-error') {
    const failure = toExecutionFailure(part.data as SerializedError, modelId ?? undefined)
    projected.push(
      dataPart(
        partId,
        revision,
        'data-error',
        { data: { message: failure.message, executionFailure: failure } },
        inlineLimit
      )
    )
  } else if (part.type === 'file') {
    const meta = readCherryMeta(part)
    const fileRef: ResolvedManagedFileRef | undefined = !resolveFiles
      ? undefined
      : precomputedFileRefs
        ? (meta?.remoteAttachment ?? (meta?.fileEntryId ? precomputedFileRefs.get(meta.fileEntryId) : undefined))
        : resolveManagedFileRef(meta)
    const inlineBytes = !fileRef && part.url ? decodeInlineDataUrl(part.url) : undefined
    if (fileRef) {
      projected.push({
        text: '',
        part: {
          partId,
          revision,
          kind: 'file',
          name: part.filename || 'file',
          ref: {
            contentId: partId,
            revision: fileRef.revision ?? revision,
            byteLength: String(fileRef.byteLength),
            mediaType: part.mediaType,
            sha256: fileRef.sha256
          }
        }
      })
    } else if (inlineBytes) {
      projected.push({
        text: '',
        part: {
          partId,
          revision,
          kind: 'file',
          name: part.filename || defaultInlineFileName(part.mediaType),
          ref: {
            contentId: partId,
            revision,
            byteLength: String(inlineBytes.byteLength),
            mediaType: part.mediaType,
            sha256: sha256(inlineBytes)
          }
        }
      })
    } else
      projected.push(
        dataPart(partId, revision, 'file', { mediaType: part.mediaType, filename: part.filename ?? null }, inlineLimit)
      )
  } else if (part.type !== 'step-start') {
    const { type, ...rest } = part as { type: string }
    projected.push(dataPart(partId, revision, type, rest, inlineLimit))
  }
  return projected
}

/** Prefer the actual producing identity, with the matching immutable display name. */
export function toMessageModel(
  message: Partial<Pick<AgentSessionMessageEntity, 'modelId' | 'messageSnapshot'>>
): AgentMessage['model'] {
  const answered = message.messageSnapshot?.answeredModel
  const snapshot = answered ?? message.messageSnapshot?.model
  const parsedId = UniqueModelIdSchema.safeParse(message.modelId)
  const identity = answered
    ? { modelId: answered.id, providerId: answered.provider }
    : parsedId.success
      ? parseUniqueModelId(parsedId.data)
      : snapshot
        ? { modelId: snapshot.id, providerId: snapshot.provider }
        : undefined
  if (!identity) return undefined
  const name =
    snapshot?.id === identity.modelId && snapshot.provider === identity.providerId
      ? snapshot.name.trim() || identity.modelId
      : identity.modelId
  const result = modelSummarySchema.safeParse({ ...identity, name })
  return result.success ? result.data : undefined
}

function toMessageMetadata(message: AgentSessionMessageEntity) {
  const usage = toMessageUsage(message.stats)
  const model = toMessageModel(message)
  const error = message.data.parts?.find((part) => part.type === 'data-error')
  return {
    messageId: message.id,
    ...(usage ? { usage } : {}),
    ...(model ? { model } : {}),
    revision: revisionOf(message.updatedAt),
    role: message.role,
    status: message.status,
    ...(message.status === 'error'
      ? {
          failure: toExecutionFailure(
            (error?.data as SerializedError) ?? { name: null, message: null, stack: null },
            message.modelId ?? undefined
          )
        }
      : {})
  }
}

export function toMessage(message: AgentSessionMessageEntity): AgentMessage {
  return {
    ...toMessageMetadata(message),
    partIds: projectPersistedParts(message, false).map(({ part }) => part.partId)
  }
}

export function listMessages(
  sessionId: string,
  historyRevision: string,
  cursor?: string,
  limit?: number,
  partsMode?: 'paged'
): { items: AgentMessageListItem[]; nextCursor: string | null; userTurnCount?: number } {
  const session = getSession(sessionId)
  if (historyRevisionOf(session) !== historyRevision)
    throw new RemoteRpcError('REVISION_EXPIRED', 'History revision expired')
  const userTurnCount = cursor ? undefined : notFound(() => agentSessionMessageService.countSessionUserTurns(sessionId))
  const page = queryPage<AgentMessageListItem>((attemptLimit) => {
    const page = notFound(() =>
      agentSessionMessageService.listSessionMessages(sessionId, { cursor, limit: attemptLimit })
    )
    return {
      items: page.items.map((message) =>
        partsMode === 'paged' ? { ...toMessageMetadata(message), partsMode } : toMessage(message)
      ),
      nextCursor: page.nextCursor ?? null
    }
  }, limit)
  return userTurnCount === undefined ? page : { ...page, userTurnCount }
}

export async function listParts(
  sessionId: string,
  messageId: string,
  messageRevision: string,
  cursor?: string,
  limit?: number
): Promise<{ items: AgentPart[]; nextCursor: string | null }> {
  const message = notFound(() => agentSessionMessageService.getSessionMessage(sessionId, messageId))
  if (revisionOf(message.updatedAt) !== messageRevision)
    throw new RemoteRpcError('REVISION_EXPIRED', 'Message revision expired')
  const precomputedFileRefs = await precomputeManagedFileRefs(message.data.parts ?? [])
  return pageOf(
    projectPersistedParts(message, true, precomputedFileRefs).map(({ part }) => part),
    cursor,
    limit
  )
}

export function readPersistedContent(sessionId: string, contentId: string, revision: string): Uint8Array | undefined {
  const [messageId] = contentId.split(':')
  const message = notFound(() => agentSessionMessageService.getSessionMessage(sessionId, messageId))
  const rest = contentId.slice(messageId.length + 1)
  const [indexText] = rest.split(':')
  const index = Number(indexText)
  if (Number.isInteger(index) && index >= 0 && String(index) === indexText) {
    const source = message.data.parts?.[index]
    if (source?.type === 'file' && readCherryMeta(source)?.fileEntryId) return undefined
  }
  if (revisionOf(message.updatedAt) !== revision)
    throw new RemoteRpcError('REVISION_EXPIRED', 'Content revision expired')
  for (const part of message.data.parts ?? []) {
    if (!isToolUIPart(part) || !part.approval?.id) continue
    const inputId = `${message.id}:approval:${part.approval.id}`
    if (contentId === inputId) return utf8(JSON.stringify(part.input ?? null))
    if (!contentId.startsWith(`${inputId}:form:`)) continue
    const form = describePersistedInteraction(message.id, revision, part, part.approval.id).form
    if (!form) return undefined
    const bytes = utf8(JSON.stringify(form))
    return contentId === `${inputId}:form:${sha256(bytes)}` ? bytes : undefined
  }
  if (!Number.isInteger(index) || index < 0 || String(index) !== indexText) return undefined
  const source = message.data.parts?.[index]
  if (!source) return undefined
  if (source.type === 'file' && !readCherryMeta(source)?.fileEntryId) {
    return decodeInlineDataUrl(source.url)
  }
  const projected = projectMessagePart(
    source,
    `${message.id}:${index}`,
    revision,
    message.modelId,
    PERSISTED_INLINE_LIMIT,
    false
  ).find(({ part }) => part.partId === contentId)
  return projected ? utf8(projected.text) : undefined
}

export function describePersistedInteraction(
  messageId: string,
  revision: string,
  part: Extract<CherryMessagePart, { toolCallId: string }>,
  approvalId: string
) {
  const status: AgentInteractionSummary['status'] =
    part.approval?.approved === true
      ? 'approved'
      : part.approval?.approved === false
        ? 'denied'
        : part.state === 'approval-requested'
          ? 'pending'
          : 'expired'
  return describeInteraction(
    {
      interactionId: approvalId,
      revision,
      executionId: messageId,
      toolCallId: wireToolCallId(part.toolCallId),
      status
    },
    getToolName(part),
    part.input,
    interactionCommandPolicy(part),
    part.callProviderMetadata
  )
}

/** Approval cards persisted after a turn ended; their anchor message stands in as the execution. */
export function listPersistedInteractions(sessionId: string, includeForm = true): AgentInteraction[] {
  const messages = notFound(() => agentSessionMessageService.listApprovalMessages(sessionId))
  const interactions: AgentInteraction[] = []
  for (const message of messages) {
    for (const part of message.data.parts ?? []) {
      if (!isToolUIPart(part)) continue
      const approval = part.approval
      if (!approval?.id) continue
      interactions.push(
        projectInteractionContent(
          message.id,
          part.input,
          describePersistedInteraction(message.id, revisionOf(message.updatedAt), part, approval.id),
          undefined,
          includeForm
        )
      )
    }
  }
  return interactions
}

export function effectiveLocalAgentGatewayModelId(runtime: LocalAgentRuntime): UniqueModelId | undefined {
  if (runtime.sourceModelViaGateway && runtime.sourceModelId) {
    return UniqueModelIdSchema.safeParse(runtime.sourceModelId).data
  }
  if (
    !runtime.nativeModel &&
    runtime.presetId === CodeCli.DEEPSEEK_HARNESS &&
    supportsLocalAgentGatewayModels(runtime)
  ) {
    const dshState = application.getExisting?.('PreferenceService')?.get?.('feature.code_cli.configs')?.[
      CodeCli.DEEPSEEK_HARNESS
    ]
    if (dshState?.current === CLI_API_GATEWAY_PROVIDER_ID) {
      return UniqueModelIdSchema.safeParse(dshState.providers?.[CLI_API_GATEWAY_PROVIDER_ID]?.modelId).data
    }
  }
  return undefined
}

function findProviderSafe(providerId: string): Provider | undefined {
  try {
    return providerService.getByProviderId(providerId)
  } catch {
    return undefined
  }
}

export function buildCherryModelSummary(
  uniqueModelId: UniqueModelId,
  fallbackName?: string | null
): RemoteModelSummary | null {
  const identity = parseUniqueModelId(uniqueModelId)
  const model = modelService.findByIdTx(application.get('DbService').getDb(), uniqueModelId)
  const provider = findProviderSafe(identity.providerId)
  const name = wireLabel(model?.name || fallbackName?.trim() || identity.modelId, identity.modelId, 2048)
  const parsed = modelSummarySchema.safeParse({
    ...identity,
    name,
    ...mapCherryModelIconFields(identity, model ?? undefined, provider)
  })
  return parsed.success ? parsed.data : null
}

export function resolveAgentModelSummary(agent: AgentEntity): {
  model: RemoteModelSummary | null
  modelDefaultKind: RemoteModelDefaultKind
} {
  if (agent.type === 'local') {
    const runtime = agent.localRuntime
    if (!runtime?.enabled) return { model: null, modelDefaultKind: 'unconfigured' }
    const gatewayModelId = effectiveLocalAgentGatewayModelId(runtime)
    if (gatewayModelId) {
      return {
        model: buildCherryModelSummary(gatewayModelId),
        modelDefaultKind: 'explicit'
      }
    }
    if (runtime.nativeModel) {
      const parsed = modelSummarySchema.safeParse({
        providerId: localNativeProviderId(runtime.providerId),
        modelId: runtime.nativeModel,
        name: wireLabel(runtime.nativeModel, runtime.nativeModel, 2048),
        ...mapLocalNativeModelIconFields(runtime, runtime.nativeModel)
      })
      return {
        model: parsed.success ? parsed.data : null,
        modelDefaultKind: parsed.success ? 'explicit' : 'native-default'
      }
    }
    return { model: null, modelDefaultKind: 'native-default' }
  }

  if (!agent.model) return { model: null, modelDefaultKind: 'unconfigured' }
  const model = buildCherryModelSummary(agent.model, agent.modelName)
  if (model) return { model, modelDefaultKind: 'explicit' }
  const fallback = toMessageModel({ modelId: agent.model })
  return { model: fallback ?? null, modelDefaultKind: fallback ? 'explicit' : 'unconfigured' }
}

export function resolveLocalPermissionForAgent(
  agent: AgentEntity,
  sessionId?: string
): {
  control: ReturnType<typeof mapLocalPermissionControl>
  selection?: LocalAgentSelection
} {
  const runtime = agent.localRuntime
  const fallbackMode = agent.configuration?.permission_mode
  if (!runtime?.enabled) {
    return { control: mapLocalPermissionControl(undefined, 'unavailable', fallbackMode) }
  }
  if (sessionId) {
    const runtimeService =
      application.getExisting?.('AgentSessionRuntimeService') ?? application.get('AgentSessionRuntimeService')
    const view: LocalAgentSessionView | undefined = runtimeService?.getLocalSessionView?.(sessionId)
    if (view) {
      if (view.info) {
        const selection = getLocalSessionPermission(view.info)
        return {
          control: mapLocalPermissionControl(selection, selection ? 'available' : 'unavailable', fallbackMode),
          selection
        }
      }
      const rawIdleSelection =
        view.idleLaunchPermission ??
        view.idleHostPermission ??
        view.idleMode ??
        (view.permissionUnavailable ? undefined : getLocalAgentLaunchMode(runtime))
      const idleSelection = applySavedPermissionModeToSelection(rawIdleSelection, fallbackMode)
      if (view.connecting) {
        return {
          control: mapLocalPermissionControl(idleSelection, 'connecting', fallbackMode),
          selection: idleSelection
        }
      }
      const status = idleSelection && !view.permissionUnavailable ? 'available' : 'unavailable'
      return {
        control: mapLocalPermissionControl(idleSelection, status, fallbackMode),
        selection: idleSelection
      }
    }
  }
  const launchSelection = applySavedPermissionModeToSelection(getLocalAgentLaunchMode(runtime), fallbackMode)
  return {
    control: mapLocalPermissionControl(launchSelection, launchSelection ? 'available' : 'unavailable', fallbackMode),
    selection: launchSelection
  }
}

function gatewayAddressMatchesUniqueModel(gatewayAddress: string, uniqueModelId: UniqueModelId): boolean {
  const model = modelService.findByIdTx(application.get('DbService').getDb(), uniqueModelId)
  const identity = parseUniqueModelId(uniqueModelId)
  try {
    return formatGatewayModelId(identity.providerId, model?.apiModelId ?? identity.modelId) === gatewayAddress
  } catch {
    return false
  }
}

function resolveDshGatewayModelSummary(
  gatewayAddress: string,
  liveName: string | undefined,
  candidateIds: readonly (UniqueModelId | undefined)[]
): RemoteModelSummary | null {
  for (const candidate of candidateIds) {
    if (candidate && gatewayAddressMatchesUniqueModel(gatewayAddress, candidate)) {
      const summary = buildCherryModelSummary(candidate)
      if (summary) return summary
    }
  }
  const sep = gatewayAddress.indexOf(':')
  if (sep > 0) {
    const providerId = gatewayAddress.slice(0, sep)
    const apiModelId = gatewayAddress.slice(sep + 1)
    const db = application.get('DbService').getDb()
    const directId = createUniqueModelId(providerId, apiModelId)
    const directModel = modelService.findByIdTx(db, directId)
    if (directModel) return buildCherryModelSummary(directModel.id)
    const byApiId = modelService.list({ providerId }).find((item) => item.apiModelId === apiModelId)
    if (byApiId) return buildCherryModelSummary(byApiId.id)
    const parsed = modelSummarySchema.safeParse({
      providerId,
      modelId: apiModelId,
      name: wireLabel(liveName || apiModelId, apiModelId, 2048),
      ...mapCherryModelIconFields({ providerId, modelId: apiModelId }, undefined, findProviderSafe(providerId))
    })
    if (parsed.success) return parsed.data
  }
  for (const candidate of candidateIds) {
    if (!candidate) continue
    const summary = buildCherryModelSummary(candidate)
    if (summary) return summary
  }
  return null
}

export function projectSessionControls(session: AgentSessionEntity): RemoteSessionControls | undefined {
  if (!session.agentId) return undefined
  const agent = agentService.getAgent(session.agentId)
  if (!agent) return undefined

  if (agent.type !== 'local') {
    const effectiveModelId = session.model ?? agent.model
    const effectiveModel = effectiveModelId
      ? modelService.findByIdTx(application.get('DbService').getDb(), effectiveModelId)
      : null
    const model = effectiveModelId ? buildCherryModelSummary(effectiveModelId) : null
    const permissionMode = mapPermissionMode(normalizePermissionMode(agent.configuration?.permission_mode))
    const reasoningEffort = agent.configuration?.reasoning_effort
      ? mapReasoningEffort(agent.configuration.reasoning_effort)
      : undefined
    const serviceTier = agent.configuration?.service_tier ? mapServiceTier(agent.configuration.service_tier) : undefined
    const thinkingOptions = effectiveModel ? deriveThinkingOptions(effectiveModel) : undefined
    const effort =
      effectiveModelId && thinkingOptions?.length
        ? {
            controlId: 'reasoning_effort',
            currentValue: reasoningEffort ?? 'default',
            application: 'next-turn' as const,
            modelId: parseUniqueModelId(effectiveModelId).modelId,
            options: thinkingOptions.slice(0, 32).map((value) => {
              const mapped = mapReasoningEffort(value)
              return { value: mapped, name: mapped }
            })
          }
        : undefined
    return boundSessionControls({
      model,
      modelOverride: Boolean(session.model),
      permissionMode,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(serviceTier ? { serviceTier } : {}),
      ...(effort ? { effort } : {})
    })
  }

  const runtime = agent.localRuntime
  if (!runtime?.enabled) {
    return { model: null, modelOverride: false, localState: 'unavailable' }
  }

  const runtimeService =
    application.getExisting?.('AgentSessionRuntimeService') ?? application.get('AgentSessionRuntimeService')
  let view: LocalAgentSessionView | undefined
  try {
    view = runtimeService?.getLocalSessionView?.(session.id)
  } catch {
    view = undefined
  }

  const connectedRuntime = runtimeService?.getConnectedLocalRuntime?.(session.id)
  const effectiveRuntime = connectedRuntime ?? runtime
  const isManagedDsh = effectiveRuntime.presetId === CodeCli.DEEPSEEK_HARNESS && !effectiveRuntime.env.DSH_HOME
  const localModelOverride = agentSessionService.getLocalModel(session.id)
  const liveActive = view?.info?.activeModel
  const dshGatewayAddress =
    liveActive?.id && isManagedDsh ? dshModelAddress(liveActive.id, DEEPSEEK_HARNESS_GATEWAY_ROUTE) : undefined

  let model: RemoteModelSummary | null = null
  if (dshGatewayAddress !== undefined) {
    model = resolveDshGatewayModelSummary(dshGatewayAddress, liveActive?.name, [
      localModelOverride?.kind === 'cherry' ? localModelOverride.modelId : undefined,
      effectiveLocalAgentGatewayModelId(effectiveRuntime)
    ])
  } else if (localModelOverride?.kind === 'cherry' && (!liveActive?.id || connectedRuntime?.sourceModelViaGateway)) {
    model = buildCherryModelSummary(localModelOverride.modelId)
  } else if (liveActive?.id) {
    const liveMatch = view?.info?.models?.find((item) => item.id === liveActive.id)
    const parsed = modelSummarySchema.safeParse({
      providerId: localNativeProviderId(runtime.providerId),
      modelId: liveActive.id,
      name: wireLabel(liveActive.name || liveMatch?.name || liveActive.id, liveActive.id, 2048),
      ...mapLocalNativeModelIconFields(runtime, liveActive.id, liveMatch)
    })
    model = parsed.success ? parsed.data : null
  } else if (localModelOverride?.kind === 'native') {
    const cachedMatch = view?.cachedInfo?.models?.find((item) => item.id === localModelOverride.modelId)
    const parsed = modelSummarySchema.safeParse({
      providerId: localNativeProviderId(runtime.providerId),
      modelId: localModelOverride.modelId,
      name: wireLabel(cachedMatch?.name || localModelOverride.modelId, localModelOverride.modelId, 2048),
      ...mapLocalNativeModelIconFields(runtime, localModelOverride.modelId, cachedMatch)
    })
    model = parsed.success ? parsed.data : null
  } else {
    model = resolveAgentModelSummary(agent).model
  }

  const localState: RemoteSessionControls['localState'] = view?.info
    ? 'connected'
    : view?.connecting
      ? 'connecting'
      : 'idle'

  const activeInfo = view?.info ?? view?.cachedInfo
  const { control: permissionControl } = resolveLocalPermissionForAgent(agent, session.id)
  const modelSelection = activeInfo?.modelSelection
    ? mapLocalModelSelectionStatus(activeInfo.modelSelection)
    : undefined
  let effort = activeInfo?.thoughtLevel ? mapSessionEffortControl(activeInfo.thoughtLevel) : undefined
  const usesGatewayModel =
    localModelOverride?.kind === 'cherry' ||
    (!localModelOverride && Boolean(effectiveLocalAgentGatewayModelId(effectiveRuntime)))
  if (!effort && !view?.info && !usesGatewayModel) {
    const savedEffort = runtimeService?.getLocalSessionEffortOverride?.(session.id)
    const effectiveNativeModelId =
      localModelOverride?.kind === 'native' ? localModelOverride.modelId : runtime.nativeModel
    if (savedEffort) {
      const protocol = getLocalAgentProtocol(runtime.presetId)
      const binding = agentProviderService.getBinding(agent.id)
      const cachedCatalog = binding ? peekCachedLocalNativeModels(binding) : undefined
      const modelMatches =
        savedEffort.modelId === undefined ||
        effectiveNativeModelId === undefined ||
        savedEffort.modelId === effectiveNativeModelId ||
        Boolean(
          cachedCatalog?.some(
            (item) =>
              (item.id === savedEffort.modelId && item.resolvedModel === effectiveNativeModelId) ||
              (item.resolvedModel === savedEffort.modelId && item.id === effectiveNativeModelId)
          )
        )
      if (modelMatches) {
        const targetModelId = savedEffort.modelId ?? effectiveNativeModelId
        const matchedCatalogModel = targetModelId
          ? cachedCatalog?.find((item) => item.id === targetModelId || item.resolvedModel === targetModelId)
          : undefined
        const rawOptions = matchedCatalogModel?.effort?.options ?? []
        const supportsDefault = protocol === 'claude' || protocol === 'codex'
        const options =
          supportsDefault && rawOptions.length > 0 && !rawOptions.some((o) => o.value === 'default')
            ? [{ value: 'default', name: 'Default' }, ...rawOptions]
            : rawOptions.length > 0
              ? rawOptions
              : [{ value: savedEffort.value, name: savedEffort.value }]
        const fallbackControlId =
          savedEffort.configId ||
          matchedCatalogModel?.effort?.id ||
          (protocol === 'claude' ? 'claude-effort' : protocol === 'codex' ? 'codex-effort' : 'effort')
        effort = mapSessionEffortControl({
          id: fallbackControlId,
          currentValue: savedEffort.value,
          application: protocol === 'claude' ? 'session' : 'next-turn',
          ...(targetModelId ? { modelId: targetModelId } : {}),
          options
        })
      }
    }
  }
  const { configOptions, configOptionsTruncated } = mapLocalConfigOptions(
    view?.info ? view.info.configOptions : view?.cachedInfo?.configOptions?.filter((option) => !option.liveOnly)
  )

  return boundSessionControls({
    model,
    modelOverride: Boolean(localModelOverride),
    ...(modelSelection ? { modelSelection } : {}),
    ...(permissionControl.currentMode ? { permissionMode: permissionControl.currentMode } : {}),
    localState,
    ...(effort ? { effort } : {}),
    ...(configOptions ? { configOptions } : {}),
    ...(configOptionsTruncated ? { configOptionsTruncated } : {})
  })
}

export async function listAgents(cursor?: string, limit?: number) {
  const { agents } = agentService.listAgents()
  const localGatewayModelIds = new Map<string, UniqueModelId>()
  const modelIdsToResolve: UniqueModelId[] = []
  for (const agent of agents) {
    if (agent.type === 'local') {
      if (!agent.localRuntime?.enabled) continue
      const modelId = effectiveLocalAgentGatewayModelId(agent.localRuntime)
      if (modelId) {
        localGatewayModelIds.set(agent.id, modelId)
        modelIdsToResolve.push(modelId)
      }
    } else if (agent.model) {
      modelIdsToResolve.push(agent.model)
    }
  }
  const modelsById = modelService.findByIdsTx(application.get('DbService').getDb(), modelIdsToResolve)
  const providersById = new Map(providerService.list({}).map((provider) => [provider.id, provider]))
  return pageOf(
    await Promise.all(
      agents.map(async (agent) => {
        const emoji = agent.configuration?.avatar?.trim() || '🤖'
        let model: RemoteModelSummary | null = null
        let modelDefaultKind: RemoteModelDefaultKind = 'unconfigured'
        if (agent.type === 'local') {
          const runtime = agent.localRuntime
          if (runtime?.enabled) {
            const gatewayModelId = localGatewayModelIds.get(agent.id)
            if (gatewayModelId) {
              const identity = parseUniqueModelId(gatewayModelId)
              const resolvedModel = modelsById.get(gatewayModelId)
              const gatewayName = resolvedModel?.name?.trim() || identity.modelId
              const summary = modelSummarySchema.safeParse({
                ...identity,
                name: wireLabel(gatewayName, identity.modelId, 2048),
                ...mapCherryModelIconFields(identity, resolvedModel, providersById.get(identity.providerId))
              })
              model = summary.success ? summary.data : null
              modelDefaultKind = model ? 'explicit' : 'native-default'
            } else if (runtime.nativeModel) {
              const summary = modelSummarySchema.safeParse({
                providerId: localNativeProviderId(runtime.providerId),
                modelId: runtime.nativeModel,
                name: wireLabel(runtime.nativeModel, runtime.nativeModel, 2048),
                ...mapLocalNativeModelIconFields(runtime, runtime.nativeModel)
              })
              model = summary.success ? summary.data : null
              modelDefaultKind = model ? 'explicit' : 'native-default'
            } else {
              modelDefaultKind = 'native-default'
            }
          }
        } else if (agent.model) {
          const identity = parseUniqueModelId(agent.model)
          const resolvedModel = modelsById.get(agent.model)
          const named = modelSummarySchema.safeParse({
            ...identity,
            name: wireLabel(agent.modelName?.trim() || resolvedModel?.name || identity.modelId, identity.modelId, 2048),
            ...mapCherryModelIconFields(identity, resolvedModel, providersById.get(identity.providerId))
          })
          model = named.success ? named.data : (toMessageModel({ modelId: agent.model }) ?? null)
          modelDefaultKind = model ? 'explicit' : 'unconfigured'
        }
        const avatar = await resolveRemoteAgentAvatar(agent)
        const permissionMode =
          agent.type !== 'local'
            ? mapPermissionMode(normalizePermissionMode(agent.configuration?.permission_mode))
            : agent.configuration?.permission_mode
              ? mapPermissionMode(agent.configuration.permission_mode)
              : undefined
        return {
          agentId: agent.id,
          name: agent.name,
          emoji: emoji.length <= 64 ? emoji : '🤖',
          model,
          agentType: mapAgentType(agent.type),
          ...(agent.type === 'local' && agent.localRuntime?.presetId ? { presetId: agent.localRuntime.presetId } : {}),
          modelDefaultKind,
          ...(permissionMode ? { permissionMode } : {}),
          ...(avatar && { avatar })
        }
      })
    ),
    cursor,
    limit
  )
}

export function wireLabel(raw: string, fallback: string, maxLength: number): string {
  const sanitize = (value: string) =>
    value
      .slice(0, maxLength)
      .replace(/[\uD800-\uDBFF]$/, '')
      .toWellFormed()
      .trim()
  return sanitize(raw.trim()) || sanitize(fallback)
}

type SelectableModelEntry = {
  id: UniqueModelId
  identity: ReturnType<typeof parseUniqueModelId>
  name: string
  providerName: string
  model: Model
  provider: Provider
}

function enabledProviderContext() {
  const providers = new Map(providerService.list({ enabled: true }).map((provider) => [provider.id, provider]))
  const cloud = createCherryCloudModelAccess(application.get('CherryCloudService').getAccountReceipt().models)
  return { providers, cloud }
}

export function selectableModels(
  agentType: AgentType,
  selected?: { providerId: string; modelId: string }
): SelectableModelEntry[] {
  const { providers, cloud } = enabledProviderContext()
  return modelService.list({ enabled: true, providerId: selected?.providerId }).flatMap((model) => {
    const provider = providers.get(model.providerId)
    if (!provider || !isAgentModelSelectable(agentType, model, provider) || !cloud.isSelectable(model, true)) return []
    const identity = parseUniqueModelId(model.id)
    if (selected && identity.modelId !== selected.modelId) return []
    return [{ id: model.id, identity, name: model.name, providerName: provider.name, model, provider }]
  })
}

export function selectableLocalGatewayModels(
  binding: Pick<LocalAgentRuntime, 'presetId'>,
  selected?: { providerId: string; modelId: string }
): SelectableModelEntry[] {
  const { providers, cloud } = enabledProviderContext()
  return modelService.list({ enabled: true, providerId: selected?.providerId }).flatMap((model) => {
    const provider = providers.get(model.providerId)
    if (!provider || !isLocalAgentGatewayModelEligible(binding, model, provider, cloud)) return []
    const identity = parseUniqueModelId(model.id)
    if (selected && identity.modelId !== selected.modelId) return []
    return [{ id: model.id, identity, name: model.name, providerName: provider.name, model, provider }]
  })
}

export async function listModels({ agentId, cursor, limit, search }: AgentParams<'agent.models.list'>) {
  const agent = agentService.getAgent(agentId)
  if (!agent) throw new RemoteRpcError('NOT_FOUND', 'Agent not found')
  const keywords = search?.toLowerCase().trim().split(/\s+/) ?? []
  let rawOptions: Array<
    Record<string, unknown> & { providerId: string; modelId: string; name: string; providerName: string }
  >

  if (agent.type === 'local') {
    const binding = agentProviderService.getBinding(agentId)
    if (!binding?.enabled) return pageOf([], cursor, limit)
    const probe = await probeLocalNativeModels(binding, { bypassCache: false })
    const nativeProviderId = localNativeProviderId(binding.providerId)
    const nativeProviderName = getLocalAgentPreset(binding.presetId)?.name ?? agent.name
    const nativeOptions = probe.ok
      ? probe.models.map((model) => ({
          providerId: nativeProviderId,
          modelId: model.id,
          name: model.name || model.id,
          providerName: nativeProviderName,
          ...mapLocalNativeModelOptionMetadata(binding, model)
        }))
      : []
    const gatewayOptions = supportsLocalAgentGatewayModels(binding)
      ? selectableLocalGatewayModels(binding).map(({ identity, name, providerName, model, provider }) => ({
          ...identity,
          name,
          providerName,
          ...mapCherryModelOptionMetadata(model, provider)
        }))
      : []
    rawOptions = [...nativeOptions, ...gatewayOptions]
  } else {
    rawOptions = selectableModels(agent.type).map(({ identity, name, providerName, model, provider }) => ({
      ...identity,
      name,
      providerName,
      ...mapCherryModelOptionMetadata(model, provider)
    }))
  }

  const items = rawOptions
    .flatMap(({ providerId, modelId, name, providerName, ...metadata }) => {
      const summary = modelOptionSchema.safeParse({
        ...metadata,
        providerId,
        modelId,
        name: wireLabel(name, modelId, 2048),
        providerName: wireLabel(providerName, providerId, 4096)
      })
      return summary.success ? [summary.data] : []
    })
    .filter((item) => {
      const text = [item.providerId, item.providerName, item.modelId, item.name].join(' ').toLowerCase()
      return keywords.every((keyword) => text.includes(keyword))
    })
  return pageOf(items, cursor, limit)
}

export function listWorkspaces(agentId: string, cursor?: string, limit?: number) {
  if (!agentService.agentExists(agentId)) throw new RemoteRpcError('NOT_FOUND', 'Agent not found')
  return {
    ...pageOf(
      agentWorkspaceService.list().map((workspace) => ({ workspaceId: workspace.id, name: workspace.name })),
      cursor,
      limit
    ),
    systemWorkspace: true
  }
}

export function listSessions(query: AgentParams<'agent.sessions.list'>): {
  items: AgentSessionEntity[]
  nextCursor: string | null
} {
  if (query.inTrash && query.taskId) {
    return { items: [], nextCursor: null }
  }
  const options = {
    agentId: query.agentId,
    workspaceId: query.workspaceId,
    q: query.search,
    inTrash: query.inTrash,
    requireAgent: true,
    cursor: query.cursor,
    limit: query.limit ?? DEFAULT_PAGE
  }
  const page = notFound(() =>
    query.taskId ? agentTaskService.listTaskSessions(query.taskId, options) : agentSessionService.listByCursor(options)
  )
  return {
    items: page.items,
    nextCursor: page.nextCursor ?? null
  }
}

export function createSessionTx(
  tx: DbOrTx,
  sessionId: string,
  input: AgentParams<'agent.sessions.create'>,
  options?: { cloudRefreshFailed?: boolean; verifiedLocalNative?: VerifiedLocalNativeModel }
): void {
  let model: UniqueModelId | undefined
  let localModel: LocalAgentModelSelection | null = null
  const agentType =
    input.model || input.effort ? notFound(() => agentService.getActiveTypeTx(tx, input.agentId)) : undefined
  if (input.effort && agentType !== 'local') {
    throw new RemoteRpcError('CONFLICT', 'Session effort overrides are only supported for local agents')
  }
  if (input.model) {
    const resolvedAgentType = agentType ?? notFound(() => agentService.getActiveTypeTx(tx, input.agentId))
    if (resolvedAgentType === 'local') {
      const txBinding = agentProviderService.getBindingTx(tx, input.agentId)
      if (!txBinding?.enabled) {
        throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
      }
      if (isLocalNativeProviderId(input.model.providerId)) {
        const verified = options?.verifiedLocalNative
        if (
          verified?.status !== 'ok' ||
          verified.providerId !== txBinding.providerId ||
          verified.catalogFingerprint !== txBinding.providerCatalogFingerprint ||
          verified.modelId !== input.model.modelId
        ) {
          throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
        }
        localModel = { kind: 'native', modelId: input.model.modelId }
      } else {
        if (options?.cloudRefreshFailed) {
          throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Cherry Cloud model availability could not be refreshed')
        }
        if (!supportsLocalAgentGatewayModels(txBinding)) {
          throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
        }
        const matched = selectableLocalGatewayModels(txBinding, input.model)[0]
        if (!matched) {
          throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
        }
        localModel = { kind: 'cherry', modelId: matched.id }
      }
    } else {
      if (isLocalNativeProviderId(input.model.providerId)) {
        throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
      }
      if (options?.cloudRefreshFailed) {
        throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Cherry Cloud model availability could not be refreshed')
      }
      model = selectableModels(resolvedAgentType, input.model)[0]?.id
      if (!model) throw new RemoteRpcError('MODEL_UNAVAILABLE', 'Selected session model is no longer available')
    }
  }
  notFound(() =>
    agentSessionService.createTx(
      tx,
      sessionId,
      {
        agentId: input.agentId,
        name: input.title ?? '',
        model,
        workspace:
          'workspace' in input
            ? input.workspace.kind === 'system'
              ? { type: 'system' }
              : { type: 'user', workspaceId: input.workspace.id }
            : { type: 'user', workspaceId: input.workspaceId }
      },
      'conversation',
      Date.now(),
      null,
      localModel
    )
  )
}

export async function readManagedFileContent(
  fileEntryId: string,
  remoteAttachment: { byteLength: number; sha256: string } | undefined,
  params: AgentParams<'agent.content.read'>
) {
  const offset = Number(params.offset)
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RemoteRpcError('NOT_FOUND', 'Invalid file offset')
  const physicalPath = resolveManagedFilePath(fileEntryId)
  if (!physicalPath) throw new RemoteRpcError('NOT_FOUND', 'Attachment is unavailable')
  let handle: Awaited<ReturnType<typeof open>>
  try {
    const initialStats = await stat(physicalPath, { bigint: true })
    if (!initialStats.isFile()) throw new RemoteRpcError('NOT_FOUND', 'Attachment is unavailable')
    handle = await open(physicalPath, 'r')
  } catch (error) {
    if (error instanceof RemoteRpcError) throw error
    throw new RemoteRpcError('NOT_FOUND', 'Attachment is unavailable')
  }
  try {
    const stats = await handle.stat({ bigint: true })
    if (!stats.isFile()) throw new RemoteRpcError('NOT_FOUND', 'Attachment is unavailable')
    let byteLength: number
    let fileSha256: string
    if (remoteAttachment) {
      byteLength = remoteAttachment.byteLength
      fileSha256 = remoteAttachment.sha256
      if (stats.size !== BigInt(byteLength)) throw new RemoteRpcError('NOT_FOUND', 'Attachment is unavailable')
    } else {
      byteLength = Number(stats.size)
      if (!Number.isSafeInteger(byteLength)) throw new RemoteRpcError('NOT_FOUND', 'Attachment is unavailable')
      const cached = managedFileHashCache.get(physicalPath)
      if (cached && sameFileStats(cached, stats)) {
        fileSha256 = cached.sha256
      } else {
        const hash = createHash('sha256')
        const chunk = Buffer.allocUnsafe(Math.min(FILE_HASH_CHUNK_BYTES, Math.max(1, byteLength)))
        let position = 0
        while (position < byteLength) {
          const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, byteLength - position), position)
          if (bytesRead === 0) break
          hash.update(chunk.subarray(0, bytesRead))
          position += bytesRead
        }
        if (position !== byteLength || !sameFileStats(await handle.stat({ bigint: true }), stats))
          throw new RemoteRpcError('REVISION_EXPIRED', 'Attachment revision expired')
        fileSha256 = hash.digest('hex')
        rememberManagedFileHash(physicalPath, {
          size: stats.size,
          mtimeNs: stats.mtimeNs,
          ctimeNs: stats.ctimeNs,
          ino: stats.ino,
          sha256: fileSha256
        })
      }
      if (revisionFromSha256(fileSha256) !== params.revision)
        throw new RemoteRpcError('REVISION_EXPIRED', 'Attachment revision expired')
    }
    if (offset > byteLength) throw new RemoteRpcError('NOT_FOUND', 'Invalid file offset')
    const bytes = Buffer.alloc(Math.min(params.maxBytes, byteLength - offset))
    const { bytesRead } = bytes.length ? await handle.read(bytes, 0, bytes.length, offset) : { bytesRead: 0 }
    if (bytesRead !== bytes.length || !sameFileStats(await handle.stat({ bigint: true }), stats)) {
      throw remoteAttachment
        ? new RemoteRpcError('NOT_FOUND', 'Attachment is unavailable')
        : new RemoteRpcError('REVISION_EXPIRED', 'Attachment revision expired')
    }
    return {
      ...params,
      dataBase64: bytes.toString('base64'),
      nextOffset: String(offset + bytesRead),
      eof: offset + bytesRead === byteLength,
      sha256: fileSha256
    }
  } finally {
    await handle.close()
  }
}

/** Resolve bytes only through a current message reference, never a client-supplied file path. */
export async function readPersistedFileContent(params: AgentParams<'agent.content.read'>) {
  const [messageId] = params.contentId.split(':')
  const index = Number(params.contentId.slice(messageId.length + 1))
  if (`${messageId}:${index}` !== params.contentId) return undefined
  let message: AgentSessionMessageEntity
  try {
    message = agentSessionMessageService.getSessionMessage(params.sessionId, messageId)
  } catch (error) {
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) return undefined
    throw error
  }
  const part = message.data.parts?.[index]
  if (part?.type !== 'file') return undefined
  const meta = readCherryMeta(part)
  if (!meta?.fileEntryId) return undefined
  if (meta.remoteAttachment && revisionOf(message.updatedAt) !== params.revision)
    throw new RemoteRpcError('REVISION_EXPIRED', 'Content revision expired')
  return readManagedFileContent(meta.fileEntryId, meta.remoteAttachment, params)
}

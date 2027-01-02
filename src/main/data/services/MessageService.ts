/**
 * Message Service - handles message CRUD and tree operations
 *
 * Provides business logic for:
 * - Tree visualization queries
 * - Branch message queries with pagination
 * - Message CRUD with tree structure maintenance
 * - Cascade delete and reparenting
 */

import { isDeepStrictEqual } from 'node:util'

import { isToolUIPart } from 'ai'
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, type SQL, sql } from 'drizzle-orm'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { assistantTable } from '@data/db/schemas/assistant'
import { fileEntryTable } from '@data/db/schemas/file'
import { chatMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { type MessageRow, messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userProviderTable } from '@data/db/schemas/userProvider'
import type { DbOrTx } from '@data/db/types'
import { loggerService } from '@logger'
import { projectMessagePartForRenderer } from '@main/utils/messageOutputProjection'
import { buildSearchSnippet } from '@main/utils/searchSnippet'
import { collectToolOutputMediaRefIds } from '@shared/ai/toolMediaRef'
import {
  aiStreamAdmissionReasons,
  applyApprovalDecisions,
  type ApprovalDecision,
  blobRefsOf,
  isPersistedToolOutput
} from '@shared/ai/transport'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type {
  ActiveNodeStrategy,
  CreateMessageDto,
  DeleteMessageResponse,
  UpdateMessageDto
} from '@shared/data/api/schemas/messages'
import type { TopicMessageContentSearchItem } from '@shared/data/api/schemas/search'
import type { CursorPaginationResponse } from '@shared/data/api/types'
import type { chatMessageRoles } from '@shared/data/types/file'
import {
  type AssistantTurnOptions,
  type BranchMessage,
  type BranchMessagesResponse,
  type CherryMessagePart,
  coerceSearchRole,
  type Message,
  type MessageData,
  type MessageRuntimeStatsInput,
  type MessageStats,
  type ModelSnapshot,
  type SiblingsGroup,
  toContentRole,
  TOPIC_MESSAGE_SEARCH_ROLES,
  TREE_OFF_PATH_DEPTH_LIMIT,
  type TreeNode,
  type TreeResponse,
  withAnsweredModel
} from '@shared/data/types/message'
import { createUniqueModelId, isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import {
  CLEAR_CONTEXT_PART_TYPE,
  isBlankUserTurn,
  readCherryMeta,
  withTranslationPart
} from '@shared/data/types/uiParts'

import { aiUsageRecordService, mergeMessageRuntimeStats } from './AiUsageRecordService'
import { getDataService, registerDataService } from './dataServiceRegistry'
import { modelService } from './ModelService'
import { isProviderIdentityAvailable, providerAvailabilityColumns } from './ProviderService'
import { isAssistantActivityTransition, isConversationActivityRole } from './utils/activityTime'
import { withoutDetachedFileParts } from './utils/detachedFileParts'
import { type SearchFetchContext, searchWithCursor } from './utils/ftsSearch'
import { asNumericKey, decodeListCursor, encodeCursor, keysetOrdering } from './utils/keysetCursor'
import { timestampToISO } from './utils/rowMappers'
import { attachTerminalSentinelPart, type TerminalSentinelKey } from './utils/terminalSentinel'

const logger = loggerService.withContext('DataApi:MessageService')
const SQLITE_INARRAY_CHUNK = 500
const SQLITE_INSERT_CHUNK = 100

/**
 * Input for `createUserMessageWithPlaceholders` — one chat turn (user
 * message + assistant placeholder rows).
 *
 * Placeholders have `parentId` and `siblingsGroupId` intentionally omitted:
 * both are derived by the reservation (placeholders always hang off the user
 * message, and share the turn's group).
 *
 * An optional `id` on each placeholder lets callers (notably the AI stream
 * pipeline) pre-generate the UUID on the renderer and thread it through so
 * `useChat.activeResponse` and the DB row agree — eliminating the
 * duplicate-assistant-message bug caused by client/DB id divergence.
 */
export interface AssistantPlaceholder extends Omit<CreateMessageDto, 'parentId' | 'siblingsGroupId' | 'setAsActive'> {
  /** Optional caller-supplied UUID; falls back to the schema default when omitted. */
  id?: string
}

export interface CreateUserMessageWithPlaceholdersInput {
  topicId: string
  userMessage:
    | { mode: 'create'; dto: CreateMessageDto }
    | { mode: 'existing'; id: string }
    | { mode: 'fill-reserved'; id: string; data: MessageData; modelId?: UniqueModelId }
  /** If set, placeholders use this group and existing children with groupId=0 are backfilled. */
  siblingsGroupId?: number
  placeholders: AssistantPlaceholder[]
  /** Keep the topic on its current branch while reserving off-path/live sibling responses. */
  preserveActiveNode?: boolean
}

export interface CreateUserMessageWithPlaceholdersResult {
  userMessage: Message
  /** In the same order as `input.placeholders`. */
  placeholders: Message[]
}

export interface LiveMessageRangeMetadata {
  readonly createdAt: string
  readonly entityJsonBytes: number
  readonly id: string
  readonly topicId: string
}

/**
 * Preview length for tree nodes
 */
const PREVIEW_LENGTH = 50
// Four bytes per code point leave enough complete text to detect overflow even if the last UTF-8 sequence is split.
const PREVIEW_UTF8_BYTE_LIMIT = (PREVIEW_LENGTH + 1) * 4

/**
 * Default pagination limit
 */
const DEFAULT_LIMIT = 20
const MESSAGE_SEARCH_CURSOR_CONFIG = {
  fieldMessage: 'must be a valid search cursor',
  errorMessage: 'Invalid message search cursor'
}

/**
 * Convert database row to Message entity.
 *
 * Expects camelCase keys — only ORM-channel results match.
 * Raw SQL via `db.all(sql\`...\`)` returns snake_case columns and CANNOT be
 * passed here directly. See docs/dev/references/data/database-patterns.md →
 * "Raw SQL Queries & Recursive CTEs" for the recommended CTE-for-IDs +
 * ORM-for-rows pattern used by getBranchMessages, getPathToNode.
 *
 * Also handles JSON columns: ORM returns parsed objects; the parseJson
 * helper covers any legacy code path that still hands in JSON strings.
 */
function rowToMessage(row: MessageRow): Message {
  // Handle JSON strings from raw SQL queries (db.all with sql``)
  // ORM queries (.select().from()) return already-parsed objects
  const parseJson = <T>(value: T | string | null | undefined): T | null => {
    if (value == null) return null
    if (typeof value === 'string') return JSON.parse(value)
    return value
  }

  return {
    id: row.id,
    topicId: row.topicId,
    parentId: row.parentId,
    role: row.role as Message['role'],
    data: parseJson(row.data)!,
    searchableText: row.searchableText,
    status: row.status as Message['status'],
    siblingsGroupId: row.siblingsGroupId,
    modelId: row.modelId ?? null,
    messageSnapshot: parseJson(row.messageSnapshot),
    stats: parseJson(row.stats),
    compactionSummary: row.compactionSummary ?? null,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

function messageEntityJsonBytes(): SQL<number> {
  return sql<number>`length(cast(json_object(
    'id', ${messageTable.id},
    'topicId', ${messageTable.topicId},
    'parentId', ${messageTable.parentId},
    'role', ${messageTable.role},
    'data', json(${messageTable.data}),
    'searchableText', ${messageTable.searchableText},
    'status', ${messageTable.status},
    'siblingsGroupId', ${messageTable.siblingsGroupId},
    'modelId', ${messageTable.modelId},
    'messageSnapshot', json(${messageTable.messageSnapshot}),
    'stats', json(${messageTable.stats}),
    'compactionSummary', ${messageTable.compactionSummary},
    'createdAt', strftime('%Y-%m-%dT%H:%M:%fZ', ${messageTable.createdAt} / 1000.0, 'unixepoch'),
    'updatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', ${messageTable.updatedAt} / 1000.0, 'unixepoch')
  ) as blob))`
}

function completeApprovalWait(
  existing: MessageStats | null | undefined,
  approvalId: string,
  completedAt: number
): MessageStats | undefined {
  const runtimeTiming = existing?.runtimeTiming
  if (!runtimeTiming) return existing ?? undefined

  const spans = runtimeTiming.spans.map((span) =>
    span.kind === 'approval-wait' && span.approvalId === approvalId && span.completedAt === undefined
      ? { ...span, completedAt: Math.max(span.startedAt, completedAt) }
      : span
  )
  if (spans.every((span, index) => span === runtimeTiming.spans[index])) return existing ?? undefined

  return mergeMessageRuntimeStats(existing, {
    runtimeTiming: {
      ...runtimeTiming,
      spans
    }
  })
}

/**
 * Extract preview text from message data
 */
function truncatePreview(text: string): string {
  return text.length > PREVIEW_LENGTH ? text.substring(0, PREVIEW_LENGTH) + '...' : text
}

type TreeMessage = Pick<
  Message,
  'id' | 'parentId' | 'role' | 'status' | 'siblingsGroupId' | 'modelId' | 'createdAt'
> & {
  preview: string
  isContextBoundary: boolean
  isBlankUser: boolean
}

type ChatMessageFileRefEntry = { fileEntryId: string; role: (typeof chatMessageRoles)[number] }

function extractChatMessageFileRefs(
  data: MessageData | null | undefined,
  snapshot: Message['messageSnapshot']
): ChatMessageFileRefEntry[] {
  const refs: ChatMessageFileRefEntry[] = []
  const seen = new Set<string>()
  const add = (fileEntryId: string | undefined, role: ChatMessageFileRefEntry['role']) => {
    if (!fileEntryId) return
    const key = `${role}:${fileEntryId}`
    if (seen.has(key)) return
    seen.add(key)
    refs.push({ fileEntryId, role })
  }
  for (const part of data?.parts ?? []) {
    if (part.type === 'file') {
      add(readCherryMeta(part)?.fileEntryId, 'attachment')
    } else if (isToolUIPart(part) && part.state === 'output-available') {
      if (isPersistedToolOutput(part.output)) {
        for (const blob of blobRefsOf(part.output.$persistedToolOutput)) add(blob.fileEntryId, 'tool_output')
      } else {
        for (const fileEntryId of collectToolOutputMediaRefIds(part.output)) add(fileEntryId, 'tool_output')
      }
    }
  }
  add(snapshot?.avatarFileId, 'author_avatar')
  return refs
}

function selectExistingFileEntryIdsTx(tx: DbOrTx, ids: readonly string[]): Set<string> {
  const existing = new Set<string>()
  for (let i = 0; i < ids.length; i += SQLITE_INARRAY_CHUNK) {
    const chunk = ids.slice(i, i + SQLITE_INARRAY_CHUNK)
    const rows = tx
      .select({ id: fileEntryTable.id })
      .from(fileEntryTable)
      .where(inArray(fileEntryTable.id, chunk))
      .all()
    for (const row of rows) existing.add(row.id)
  }
  return existing
}

function replaceChatMessageFileRefsTx(
  tx: DbOrTx,
  messageId: string,
  data: MessageData,
  snapshot: Message['messageSnapshot']
): void {
  tx.delete(chatMessageFileRefTable).where(eq(chatMessageFileRefTable.sourceId, messageId)).run()

  const refs = extractChatMessageFileRefs(data, snapshot)
  if (refs.length === 0) return

  const existingIds = selectExistingFileEntryIdsTx(
    tx,
    refs.map((r) => r.fileEntryId)
  )
  const now = Date.now()
  const rows: Array<typeof chatMessageFileRefTable.$inferInsert> = []
  for (const { fileEntryId, role } of refs) {
    if (!existingIds.has(fileEntryId)) continue
    rows.push({ fileEntryId, sourceId: messageId, role, createdAt: now, updatedAt: now })
  }

  if (rows.length !== refs.length) {
    logger.warn('Dropped chat message file refs without matching file_entry', {
      messageId,
      dropped: refs.length - rows.length,
      total: refs.length
    })
  }

  for (let i = 0; i < rows.length; i += SQLITE_INSERT_CHUNK) {
    tx.insert(chatMessageFileRefTable)
      .values(rows.slice(i, i + SQLITE_INSERT_CHUNK))
      .run()
  }
}

/**
 * Convert Message to TreeNode
 */
function messageToTreeNode(message: TreeMessage, hasChildren: boolean): TreeNode {
  if (message.parentId === null) {
    // The virtual root is the only parentId-null row and is never a tree node — tree
    // queries descend from its children — so a content tree node always has a parent.
    // The guard narrows `parentId` to a non-null `string` without an assertion; it never fires.
    throw new Error(`messageToTreeNode: message ${message.id} has no parent`)
  }
  return {
    id: message.id,
    parentId: message.parentId,
    // Tree nodes carry content roles only; toContentRole narrows (the root never reaches
    // here — guarded above) and 'system' is surfaced as 'assistant' for display.
    role: message.role === 'system' ? 'assistant' : toContentRole(message.role),
    isContextBoundary: message.isContextBoundary || undefined,
    isAwaitingInput: message.isBlankUser && !hasChildren ? true : undefined,
    preview: message.preview,
    modelId: message.modelId,
    status: message.status,
    createdAt: message.createdAt,
    hasChildren
  }
}

type MessageSearchRow = {
  id: string
  topicId: string
  topicName: string
  topicAssistantId: string | null
  role: string
  topicCreatedAt: number
  topicUpdatedAt: number
  searchableText: string
  createdAt: number
}

type MessageContentSearchInput = {
  q: string
  cursor?: string
  limit?: number
  createdAtFrom?: string
  topicId?: string
}

export class MessageService {
  private getActiveTopicTx(tx: DbOrTx, topicId: string): typeof topicTable.$inferSelect {
    const [topic] = tx
      .select()
      .from(topicTable)
      .where(and(eq(topicTable.id, topicId), isNull(topicTable.deletedAt)))
      .limit(1)
      .all()
    if (!topic) throw DataApiErrorFactory.notFound('Topic', topicId)
    return topic
  }

  private findAddressableMessageRowTx(tx: DbOrTx, id: string): MessageRow | undefined {
    const [result] = tx
      .select({ message: messageTable })
      .from(messageTable)
      .innerJoin(topicTable, eq(messageTable.topicId, topicTable.id))
      .where(and(eq(messageTable.id, id), isNull(messageTable.deletedAt), isNull(topicTable.deletedAt)))
      .limit(1)
      .all()
    return result?.message
  }

  private getAddressableMessageRowTx(tx: DbOrTx, id: string): MessageRow {
    const row = this.findAddressableMessageRowTx(tx, id)
    if (!row) throw DataApiErrorFactory.notFound('Message', id)
    return row
  }

  purgeByTopicIdsTx(tx: DbOrTx, topicIds: string[]): void {
    const uniqueTopicIds = Array.from(new Set(topicIds))
    if (uniqueTopicIds.length === 0) return

    const roots = tx
      .select({ id: messageTable.id, topicId: messageTable.topicId })
      .from(messageTable)
      .where(and(inArray(messageTable.topicId, uniqueTopicIds), isNull(messageTable.parentId)))
      .all()
    for (const root of roots) {
      this.flattenUnderTx(tx, root.id, eq(messageTable.topicId, root.topicId))
    }

    tx.delete(messageTable).where(inArray(messageTable.topicId, uniqueTopicIds)).run()
  }

  /**
   * Re-hang rows the caller is about to delete directly under `parentId`, so the self-FK
   * cascade recurses one level instead of one per message — past SQLITE_MAX_TRIGGER_DEPTH
   * (1000) SQLite aborts the delete with "too many levels of trigger recursion".
   */
  private flattenUnderTx(tx: DbOrTx, parentId: string, scope: SQL): void {
    tx.update(messageTable)
      .set({ parentId })
      .where(and(scope, isNotNull(messageTable.parentId)))
      .run()
  }

  /**
   * Get the topic's whole message tree for the flow canvas
   */
  getTree(topicId: string): TreeResponse {
    const db = application.get('DbService').getDb()
    const topic = this.getActiveTopicTx(db, topicId)
    const activeNodeId = topic.activeNodeId

    // Project only truncated preview + booleans in SQL to avoid reading/JSON.parsing full `data` blobs for the whole topic.
    // Match ECMAScript String.prototype.trim() whitespace characters in SQLite trim().
    const jsWhitespaceSql = sql.raw(
      'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)'
    )
    // SQLite TEXT substr stops at NUL. Slice bytes instead and discard any partial trailing character on decode.
    const previewBytes = (text: SQL) =>
      sql`substr(CAST(trim(${text}, ${jsWhitespaceSql}) AS BLOB), 1, ${PREVIEW_UTF8_BYTE_LIMIT})`
    const rows = db
      .select({
        id: messageTable.id,
        parentId: messageTable.parentId,
        role: messageTable.role,
        status: messageTable.status,
        siblingsGroupId: messageTable.siblingsGroupId,
        modelId: messageTable.modelId,
        createdAt: messageTable.createdAt,
        previewRaw: sql<Buffer | null>`CASE
          WHEN ${messageTable.searchableText} = '' THEN NULL
          WHEN json_extract(${messageTable.data}, '$.parts[0].type') = 'text'
            AND json_type(${messageTable.data}, '$.parts[0].text') = 'text'
            AND trim(json_extract(${messageTable.data}, '$.parts[0].text'), ${jsWhitespaceSql}) != ''
            THEN ${previewBytes(sql`json_extract(${messageTable.data}, '$.parts[0].text')`)}
          ELSE (
            SELECT ${previewBytes(sql`part_text`)}
            FROM (
              SELECT CASE
                WHEN json_extract(value, '$.type') = 'text' AND json_type(value, '$.text') = 'text'
                  THEN json_extract(value, '$.text')
                WHEN json_extract(value, '$.type') IN ('data-code', 'data-translation')
                  AND json_type(value, '$.data.content') = 'text'
                  THEN json_extract(value, '$.data.content')
                WHEN json_extract(value, '$.type') = 'data-compact' THEN
                  CASE
                    WHEN json_type(value, '$.data.content') = 'text' THEN json_extract(value, '$.data.content')
                    WHEN json_type(value, '$.data.compactedContent') = 'text' THEN json_extract(value, '$.data.compactedContent')
                  END
                WHEN json_extract(value, '$.type') = 'data-error' AND json_type(value, '$.data.message') = 'text'
                  THEN json_extract(value, '$.data.message')
              END AS part_text
              FROM json_each(json_extract(${messageTable.data}, '$.parts'))
            )
            WHERE part_text IS NOT NULL AND trim(part_text, ${jsWhitespaceSql}) != ''
            LIMIT 1
          )
        END`.as('preview_raw'),
        isContextBoundary: sql<number>`CASE
          WHEN instr(${messageTable.data}, ${CLEAR_CONTEXT_PART_TYPE}) > 0 THEN EXISTS (
            SELECT 1 FROM json_each(json_extract(${messageTable.data}, '$.parts'))
            WHERE json_extract(value, '$.type') = ${CLEAR_CONTEXT_PART_TYPE}
          )
          ELSE 0
        END`.as('is_context_boundary'),
        partsCount: sql<number>`CASE
          WHEN ${messageTable.role} = 'user' AND ${messageTable.status} = 'success'
            THEN COALESCE(json_array_length(${messageTable.data}, '$.parts'), 0)
          ELSE 1
        END`.as('parts_count')
      })
      .from(messageTable)
      .where(and(eq(messageTable.topicId, topicId), isNull(messageTable.deletedAt)))
      .orderBy(asc(messageTable.createdAt), asc(messageTable.id))
      .all()

    const messagesById = new Map<string, TreeMessage>()
    const childrenMap = new Map<string, string[]>()
    let virtualRootId: string | null = null

    for (const row of rows) {
      // The virtual root (the single parentId-null row) is structural and never rendered;
      // its children — the first-turn messages — are the logical roots of the flow canvas.
      if (row.parentId === null) {
        virtualRootId = row.id
        continue
      }
      const message: TreeMessage = {
        id: row.id,
        parentId: row.parentId,
        role: row.role as Message['role'],
        status: row.status as Message['status'],
        siblingsGroupId: row.siblingsGroupId,
        modelId: row.modelId ?? null,
        createdAt: timestampToISO(row.createdAt),
        preview: row.previewRaw ? truncatePreview(new TextDecoder().decode(row.previewRaw, { stream: true })) : '',
        isContextBoundary: Boolean(row.isContextBoundary),
        isBlankUser: row.role === 'user' && row.status === 'success' && Number(row.partsCount) === 0
      }
      messagesById.set(message.id, message)

      const siblings = childrenMap.get(row.parentId)
      if (siblings) {
        siblings.push(message.id)
      } else {
        childrenMap.set(row.parentId, [message.id])
      }
    }

    const rootIds = virtualRootId ? (childrenMap.get(virtualRootId) ?? []) : []
    if (rootIds.length === 0) {
      return { nodes: [], siblingsGroups: [], activeNodeId: null, rootId: virtualRootId }
    }

    const activePath = new Set<string>()
    let pathNodeId = activeNodeId
    while (pathNodeId && !activePath.has(pathNodeId)) {
      const pathMessage = messagesById.get(pathNodeId)
      if (!pathMessage) break
      activePath.add(pathNodeId)
      pathNodeId = pathMessage.parentId
    }

    const resultNodes: TreeNode[] = []
    const siblingsGroups: SiblingsGroup[] = []
    const visitedGroups = new Set<string>()

    // Explicit stack, not recursion: a linear chat is one tree level per message, deeper
    // than the JS call stack. Children are pushed reversed to keep pre-order output.
    const pending: Array<[nodeId: string, depth: number]> = rootIds.map((id): [string, number] => [id, 0]).reverse()
    while (pending.length > 0) {
      const [nodeId, depth] = pending.pop()!
      const message = messagesById.get(nodeId)
      if (!message) continue
      const isReturned =
        depth < TREE_OFF_PATH_DEPTH_LIMIT ||
        activePath.has(nodeId) ||
        (message.parentId !== null && activePath.has(message.parentId))
      if (!isReturned) continue

      const children = childrenMap.get(nodeId) || []
      const hasChildren = children.length > 0

      // Check if this message is part of a siblings group
      const siblingsGroupId = message.siblingsGroupId ?? 0
      // A grouped message always has a non-null parent (the virtual root for first-turn
      // groups, else a content message); the parentId-null virtual root is never grouped.
      // The `parentId !== null` guard narrows it without a non-null assertion.
      if (siblingsGroupId !== 0 && message.parentId !== null) {
        const groupParentId = message.parentId
        const groupKey = `${groupParentId}-${siblingsGroupId}`
        if (!visitedGroups.has(groupKey)) {
          visitedGroups.add(groupKey)

          // Find all siblings in this group
          const parentChildren = childrenMap.get(groupParentId) || []
          const groupMembers = parentChildren
            .map((id) => messagesById.get(id)!)
            .filter((m) => m && m.siblingsGroupId === siblingsGroupId)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))

          if (groupMembers.length > 1) {
            siblingsGroups.push({
              parentId: groupParentId,
              siblingsGroupId,
              nodes: groupMembers.map((m) => {
                const memberChildren = childrenMap.get(m.id) || []
                const node = messageToTreeNode(m, memberChildren.length > 0)
                // SiblingsGroup carries the parent ID once for all members.
                const { parentId: _parentId, ...rest } = node
                return rest
              })
            })
          } else {
            // Single member, add as regular node
            resultNodes.push(messageToTreeNode(message, hasChildren))
          }
        }
      } else {
        resultNodes.push(messageToTreeNode(message, hasChildren))
      }

      for (let i = children.length - 1; i >= 0; i--) {
        pending.push([children[i], depth + 1])
      }
    }

    return {
      nodes: resultNodes,
      siblingsGroups,
      activeNodeId,
      rootId: virtualRootId
    }
  }

  /**
   * Get branch messages for conversation view
   *
   * Optimized implementation using recursive CTE to fetch only the path
   * from nodeId to root, avoiding loading all messages for large topics.
   * Siblings are batch-queried in a single additional query.
   *
   * Uses "before cursor" pagination semantics:
   * - cursor: Message ID marking the pagination boundary (exclusive)
   * - Returns messages BEFORE the cursor (towards root)
   * - The cursor message itself is NOT included
   * - nextCursor points to the oldest message in current batch
   *
   * Example flow:
   * 1. First request (no cursor) → returns msg80-99, nextCursor=msg80.id
   * 2. Second request (cursor=msg80.id) → returns msg60-79, nextCursor=msg60.id
   */
  getBranchMessages(
    topicId: string,
    options: { nodeId?: string; cursor?: string; limit?: number; includeSiblings?: boolean } = {}
  ): BranchMessagesResponse {
    const db = application.get('DbService').getDb()
    const { cursor, limit = DEFAULT_LIMIT, includeSiblings = true } = options

    // Get topic
    const topic = this.getActiveTopicTx(db, topicId)

    // Authoritative first-turn signal for renderers (pagination-independent): a message is a
    // first turn iff its parentId === this root id. Looked up once, returned in the response.
    const [rootRow] = db
      .select({ id: messageTable.id })
      .from(messageTable)
      .where(and(eq(messageTable.topicId, topicId), isNull(messageTable.parentId), isNull(messageTable.deletedAt)))
      .limit(1)
      .all()
    const rootId = rootRow?.id ?? null

    const nodeId = options.nodeId || topic.activeNodeId

    // Return empty if no active node
    if (!nodeId) {
      return { items: [], nextCursor: undefined, activeNodeId: null, assistantId: topic.assistantId, rootId }
    }

    // Paginate on ids; only the returned page loads full rows.
    let pageIds: string[]
    let nextCursor: string | undefined
    if (cursor) {
      const pathIds = this.getPathIdsToNodeTx(db, nodeId, { topicId })
      const cursorIndex = pathIds.indexOf(cursor)
      if (cursorIndex === -1) {
        throw DataApiErrorFactory.notFound('Message (cursor)', cursor)
      }
      const startIndex = Math.max(0, cursorIndex - limit)
      pageIds = pathIds.slice(startIndex, cursorIndex)
      nextCursor = startIndex > 0 ? pathIds[startIndex] : undefined
    } else {
      // Every refresh reads the newest page, so it walks only `limit + 1` levels, not the whole path.
      const tail = this.getPathTailIdsTx(db, nodeId, topicId, limit)
      pageIds = tail.ids
      nextCursor = tail.hasMore ? tail.ids[0] : undefined
    }

    const paginatedPath = this.getRowsInOrderTx(db, pageIds)

    // Build result with optional siblings
    const result: BranchMessage[] = []

    if (includeSiblings) {
      // Collect unique (parentId, siblingsGroupId) pairs that need siblings.
      const uniqueGroups = new Set<string>()
      const groupsToQuery: Array<{ parentId: string | null; siblingsGroupId: number }> = []
      const groupKeyFor = (parentId: string | null, siblingsGroupId: number) =>
        `${parentId ?? 'root'}-${siblingsGroupId}`

      for (const msg of paginatedPath) {
        if (msg.siblingsGroupId && msg.siblingsGroupId !== 0) {
          const key = groupKeyFor(msg.parentId, msg.siblingsGroupId)
          if (!uniqueGroups.has(key)) {
            uniqueGroups.add(key)
            groupsToQuery.push({ parentId: msg.parentId, siblingsGroupId: msg.siblingsGroupId })
          }
        }
      }

      // Batch query all siblings if needed
      const siblingsMap = new Map<string, Message[]>()

      if (groupsToQuery.length > 0) {
        const nonNullParentIds = [...new Set(groupsToQuery.flatMap((g) => (g.parentId !== null ? [g.parentId] : [])))]
        const hasNullParent = groupsToQuery.some((g) => g.parentId === null)
        const allowedGroupKeys = new Set(groupsToQuery.map((g) => groupKeyFor(g.parentId, g.siblingsGroupId)))

        // Seek via (topic_id, parent_id) index, then filter exact (parent_id, siblings_group_id)
        // in SQL with +parent_id so SQLite skips unrelated group bodies without MULTI-INDEX OR.
        const parentFilter =
          nonNullParentIds.length > 0 && hasNullParent
            ? or(inArray(messageTable.parentId, nonNullParentIds), isNull(messageTable.parentId))
            : nonNullParentIds.length > 0
              ? inArray(messageTable.parentId, nonNullParentIds)
              : isNull(messageTable.parentId)

        const pairFilters = groupsToQuery.map((g) =>
          g.parentId === null
            ? and(sql`+${messageTable.parentId} IS NULL`, eq(messageTable.siblingsGroupId, g.siblingsGroupId))
            : and(sql`+${messageTable.parentId} = ${g.parentId}`, eq(messageTable.siblingsGroupId, g.siblingsGroupId))
        )
        const groupFilter = pairFilters.length === 1 ? pairFilters[0] : or(...pairFilters)

        const siblingsRows = db
          .select()
          .from(messageTable)
          .where(and(eq(messageTable.topicId, topicId), parentFilter, groupFilter, isNull(messageTable.deletedAt)))
          .all()

        for (const row of siblingsRows) {
          const key = groupKeyFor(row.parentId, row.siblingsGroupId ?? 0)
          if (!allowedGroupKeys.has(key)) continue
          if (!siblingsMap.has(key)) siblingsMap.set(key, [])
          siblingsMap.get(key)!.push(rowToMessage(row))
        }
      }

      // Build result with siblings from map
      for (const msg of paginatedPath) {
        const message = rowToMessage(msg)
        let siblingsGroup: Message[] | undefined

        if (msg.siblingsGroupId != null && msg.siblingsGroupId !== 0) {
          const key = groupKeyFor(msg.parentId, msg.siblingsGroupId)
          const group = siblingsMap.get(key)
          if (group && group.length > 1) {
            siblingsGroup = group.filter((m) => m.id !== message.id)
          }
        }

        result.push({ message, siblingsGroup })
      }
    } else {
      // No siblings needed, just map messages
      for (const msg of paginatedPath) {
        result.push({ message: rowToMessage(msg) })
      }
    }

    return {
      items: result,
      nextCursor,
      activeNodeId: topic.activeNodeId,
      assistantId: topic.assistantId,
      rootId
    }
  }

  /**
   * Get a single message by ID
   */
  getById(id: string): Message {
    const db = application.get('DbService').getDb()
    const row = this.getAddressableMessageRowTx(db, id)
    return rowToMessage(row)
  }

  /**
   * Ids of assistant rows still in `pending` — used by the boot reconcile of crash-orphaned turns.
   * Selects only `id` (reconcile just flips them to `error`); backed by `message_status_idx`.
   */
  findPendingAssistantMessageIds(): string[] {
    const db = application.get('DbService').getDb()
    const rows = db
      .select({ id: messageTable.id })
      .from(messageTable)
      .where(
        and(eq(messageTable.role, 'assistant'), eq(messageTable.status, 'pending'), isNull(messageTable.deletedAt))
      )
      .all()
    return rows.map((row) => row.id)
  }

  listLiveCreatedInRangeMetadataPage({
    fromMs,
    toMs,
    topicId,
    cursor: rawCursor,
    limit
  }: {
    fromMs: number
    toMs: number
    topicId?: string
    cursor?: string
    limit: number
  }): CursorPaginationResponse<LiveMessageRangeMetadata> {
    const db = application.get('DbService').getDb()
    const ordering = keysetOrdering(messageTable.createdAt, messageTable.id, { major: 'desc', tie: 'asc' })
    const cursor = decodeListCursor(rawCursor, asNumericKey, 'message-range-metadata')
    const rows = db
      .select({
        createdAt: messageTable.createdAt,
        entityJsonBytes: messageEntityJsonBytes(),
        id: messageTable.id,
        topicId: messageTable.topicId
      })
      .from(messageTable)
      .innerJoin(topicTable, eq(messageTable.topicId, topicTable.id))
      .where(
        and(
          gte(messageTable.createdAt, fromMs),
          lte(messageTable.createdAt, toMs),
          isNull(messageTable.deletedAt),
          isNull(topicTable.deletedAt),
          ne(messageTable.role, 'root'),
          topicId === undefined ? undefined : eq(messageTable.topicId, topicId),
          cursor ? ordering.where(cursor) : undefined
        )
      )
      .orderBy(...ordering.orderBy)
      .limit(limit + 1)
      .all()

    const hasNext = rows.length > limit
    const pageRows = hasNext ? rows.slice(0, limit) : rows
    const tail = pageRows[pageRows.length - 1]
    return {
      items: pageRows.map((row) => ({ ...row, createdAt: timestampToISO(row.createdAt) })),
      nextCursor: hasNext && tail ? encodeCursor(tail.createdAt, tail.id) : undefined
    }
  }

  /**
   * Flip the given rows to `error` in a single write. Paired with
   * {@link findPendingAssistantMessages} for the boot reconcile of crash-orphaned `pending`
   * turns.
   */
  markMessagesError(ids: string[], sentinelKey: TerminalSentinelKey = 'turn.orphaned_by_restart'): void {
    if (ids.length === 0) return
    application.get('DbService').withWriteTx((tx) => {
      const rows = tx
        .select({ id: messageTable.id, data: messageTable.data })
        .from(messageTable)
        .where(inArray(messageTable.id, ids))
        .all()
      for (const row of rows) {
        const nextParts = attachTerminalSentinelPart(row.data?.parts, sentinelKey)
        tx.update(messageTable)
          .set({
            status: 'error',
            data: { ...row.data, parts: nextParts }
          })
          .where(eq(messageTable.id, row.id))
          .run()
      }
    })
  }

  /** Persist the durable compaction summary onto a message row. Serialized via withWriteTx (sync). */
  setCompactionSummary(id: string, summary: string): void {
    application.get('DbService').withWriteTx((tx) => {
      this.getAddressableMessageRowTx(tx, id)
      tx.update(messageTable).set({ compactionSummary: summary }).where(eq(messageTable.id, id)).run()
    })
    logger.info('Set message compactionSummary', { id, length: summary.length })
  }

  search(query: MessageContentSearchInput) {
    const db = application.get('DbService').getDb()
    const topicConditionForMessageAlias = query.topicId ? sql`message.topic_id = ${query.topicId}` : sql`1 = 1`

    return searchWithCursor<MessageSearchRow, TopicMessageContentSearchItem>({
      q: query.q,
      limit: query.limit,
      cursor: query.cursor,
      createdAtFrom: query.createdAtFrom,
      cursorConfig: MESSAGE_SEARCH_CURSOR_CONFIG,
      fetchRows: ({ hasIndexedFts, buildConditions, cursor, createdAtFromMs, chunkSize }: SearchFetchContext) => {
        const createdAtConditionForMessageAlias =
          createdAtFromMs !== undefined ? sql`message.created_at >= ${createdAtFromMs}` : sql`1 = 1`
        const conditions = buildConditions(sql`message.searchable_text`, sql`fts.searchable_text`)
        const ftsJoin = hasIndexedFts ? sql`JOIN message_fts fts ON message.fts_rowid = fts.rowid` : sql``
        // Pin join order when streaming without FTS MATCH so SQLite walks message_created_at_id_idx and early-exits on LIMIT.
        const topicJoin =
          !hasIndexedFts && !query.topicId
            ? sql`CROSS JOIN topic t ON t.id = message.topic_id`
            : sql`JOIN topic t ON t.id = message.topic_id`

        return db.all<MessageSearchRow>(sql`
          SELECT
            message.id,
            message.topic_id AS "topicId",
            t.name AS "topicName",
            t.assistant_id AS "topicAssistantId",
            message.role,
            t.created_at AS "topicCreatedAt",
            t.updated_at AS "topicUpdatedAt",
            message.searchable_text AS "searchableText",
            message.created_at AS "createdAt"
          FROM message
          ${ftsJoin}
          ${topicJoin}
          WHERE message.deleted_at IS NULL
            AND t.deleted_at IS NULL
            AND message.searchable_text != ''
            AND ${topicConditionForMessageAlias}
            AND ${createdAtConditionForMessageAlias}
            AND ${sql.join(conditions, sql` AND `)}
            AND ${
              cursor
                ? sql`(message.created_at < ${cursor.createdAt} OR (message.created_at = ${cursor.createdAt} AND message.id < ${cursor.id}))`
                : sql`1 = 1`
            }
          ORDER BY message.created_at DESC, message.id DESC
          LIMIT ${chunkSize}
        `)
      },
      getRowCursor: (row) => ({ createdAt: Number(row.createdAt), id: row.id }),
      getSearchableText: (row) => row.searchableText,
      buildSnippet: buildSearchSnippet,
      mapRow: (row, { snippet }) => ({
        item: {
          messageId: row.id,
          topicId: row.topicId,
          topicName: row.topicName,
          topicAssistantId: row.topicAssistantId ?? undefined,
          role: coerceSearchRole(row.role, TOPIC_MESSAGE_SEARCH_ROLES),
          topicCreatedAt: timestampToISO(Number(row.topicCreatedAt)),
          topicUpdatedAt: timestampToISO(Number(row.topicUpdatedAt)),
          snippet,
          createdAt: timestampToISO(Number(row.createdAt))
        },
        sort: {
          createdAt: Number(row.createdAt),
          id: row.id
        }
      })
    })
  }

  /** Get all children of a message (messages whose parentId = given id). */
  getChildrenByParentId(parentId: string): Message[] {
    const db = application.get('DbService').getDb()
    const rows = db
      .select({ message: messageTable })
      .from(messageTable)
      .innerJoin(topicTable, eq(messageTable.topicId, topicTable.id))
      .where(and(eq(messageTable.parentId, parentId), isNull(messageTable.deletedAt), isNull(topicTable.deletedAt)))
      .all()
    return rows.map(({ message }) => rowToMessage(message))
  }

  /** Update siblingsGroupId for a single message. */
  updateSiblingsGroupId(id: string, siblingsGroupId: number): void {
    application.get('DbService').withWriteTx((tx) => {
      this.getAddressableMessageRowTx(tx, id)
      tx.update(messageTable).set({ siblingsGroupId }).where(eq(messageTable.id, id)).run()
    })
  }

  insertPromotedMessageTx(tx: DbOrTx, row: typeof messageTable.$inferInsert & { id: string }): void {
    tx.insert(messageTable).values(row).run()
    replaceChatMessageFileRefsTx(tx, row.id, row.data, row.messageSnapshot ?? null)
  }

  /**
   * Create a new sibling of an existing message.
   *
   * Used by edit-and-resend flows where the user wants to branch the
   * conversation rather than overwrite the previous turn. Runs in a single
   * transaction so the source's `siblingsGroupId` backfill (when needed) and
   * the new row's insert are atomic.
   *
   * Behavior:
   * - Allocates a new `siblingsGroupId` (`Date.now()`) only if the source is
   *   still ungrouped (`= 0`); otherwise joins the source's existing group.
   * - The new message inherits the source's `role` and `topicId`, hangs off
   *   the same `parentId`, and always becomes the topic's active node.
   * - Edited user siblings are already complete (`success`); assistant siblings
   *   stay `pending` until their response stream resolves.
   * - First-turn messages hang off the topic's virtual root, so editing / resending
   *   the first user turn creates an ordinary sibling under that root — no special case.
   */
  createSibling(sourceId: string, data: MessageData): Message {
    const message = application.get('DbService').withWriteTx((tx) => {
      const source = this.getAddressableMessageRowTx(tx, sourceId)
      // The virtual root has no siblings — copying its null parentId would insert a second
      // null-parent row and trip message_topic_root_uniq. Reject cleanly (the CHECK +
      // unique index are the structural backstop; this is the friendly API error).
      if (source.role === 'root' || source.parentId === null) {
        throw DataApiErrorFactory.invalidOperation(
          'create sibling of the virtual root',
          'the virtual root has no siblings'
        )
      }

      if (source.role === 'user') {
        this.assertResendTargetsAvailableTx(tx, sourceId, source.topicId)
      }

      let siblingsGroupId = source.siblingsGroupId ?? 0
      if (siblingsGroupId === 0) {
        siblingsGroupId = Date.now()
        tx.update(messageTable).set({ siblingsGroupId }).where(eq(messageTable.id, sourceId)).run()
      }

      const status = source.role === 'user' ? 'success' : 'pending'
      const createdAt = Date.now()
      const [row] = tx
        .insert(messageTable)
        .values({
          topicId: source.topicId,
          parentId: source.parentId,
          role: source.role,
          data,
          status,
          siblingsGroupId,
          createdAt,
          updatedAt: createdAt
        })
        .returning()
        .all()
      replaceChatMessageFileRefsTx(tx, row.id, data, row.messageSnapshot)

      const topicService = getDataService('TopicService')
      topicService.setActiveNodeTx(tx, source.topicId, row.id, { assumeValid: true })
      if (isConversationActivityRole(source.role)) {
        topicService.advanceLastActivityAtTx(tx, source.topicId, createdAt)
      }

      logger.info('Created sibling message', {
        sourceId,
        newId: row.id,
        parentId: source.parentId,
        siblingsGroupId
      })

      return rowToMessage(row)
    })
    if (isConversationActivityRole(message.role)) {
      getDataService('TopicService').notifyReadModelChange([message.topicId], 'projection')
    }
    return message
  }

  /** Check resend targets before changing sibling groups or switching the active branch. */
  private assertResendTargetsAvailableTx(tx: DbOrTx, sourceId: string, topicId: string): void {
    const topic = tx
      .select({ assistantId: topicTable.assistantId, activeNodeId: topicTable.activeNodeId })
      .from(topicTable)
      .where(eq(topicTable.id, topicId))
      .get()
    const replies = tx
      .select({
        id: messageTable.id,
        group: messageTable.siblingsGroupId,
        modelId: messageTable.modelId,
        messageSnapshot: messageTable.messageSnapshot
      })
      .from(messageTable)
      .where(
        and(eq(messageTable.parentId, sourceId), eq(messageTable.role, 'assistant'), isNull(messageTable.deletedAt))
      )
      .all()
    // Match the displayed branch and its sibling group, excluding unrelated reparented replies.
    const path = topic?.activeNodeId ? this.getPathIdsToNodeTx(tx, topic.activeNodeId, { topicId }) : []
    const active = replies.find((reply) => path.includes(reply.id))
    const inheritedModelIds = Array.from(
      new Set(
        replies
          .filter((reply) => reply === active || (active?.group && reply.group === active.group))
          .map((row) => {
            if (isUniqueModelId(row.modelId)) return row.modelId
            const snapshotModel = row.messageSnapshot?.model
            if (snapshotModel?.provider && snapshotModel?.id) {
              return createUniqueModelId(snapshotModel.provider, snapshotModel.id)
            }
            return undefined
          })
          .filter((id): id is UniqueModelId => Boolean(id))
      )
    )
    const hasAssistant = Boolean(topic?.assistantId)
    let targetModelIds: UniqueModelId[]
    if (inheritedModelIds.length > 1 || (!hasAssistant && inheritedModelIds.length === 1)) {
      targetModelIds = inheritedModelIds
    } else if (topic?.assistantId) {
      const assistant = tx
        .select({ modelId: assistantTable.modelId })
        .from(assistantTable)
        .where(eq(assistantTable.id, topic.assistantId))
        .get()
      targetModelIds = assistant?.modelId ? [assistant.modelId as UniqueModelId] : []
    } else {
      const defaultModelId = application.getExisting('PreferenceService')?.get('chat.default_model_id') as
        | UniqueModelId
        | null
        | undefined
      targetModelIds = defaultModelId ? [defaultModelId] : []
    }

    for (const uniqueModelId of targetModelIds) {
      let providerId: string
      try {
        providerId = parseUniqueModelId(uniqueModelId).providerId
      } catch {
        continue
      }
      // Deleting a model clears the message FK, but the snapshot still identifies the resend target.
      const provider = tx
        .select({ ...providerAvailabilityColumns, isEnabled: userProviderTable.isEnabled })
        .from(userProviderTable)
        .where(eq(userProviderTable.providerId, providerId))
        .get()
      if (!provider || !isProviderIdentityAvailable(provider))
        throw DataApiErrorFactory.notFound('Provider', providerId)
      if (!provider.isEnabled) {
        throw DataApiErrorFactory.invalidOperation('create sibling message', aiStreamAdmissionReasons.PROVIDER_DISABLED)
      }
      if (!modelService.findByIdTx(tx, uniqueModelId)) throw DataApiErrorFactory.notFound('Model', uniqueModelId)
    }
  }

  /**
   * Insert the topic's virtual root — the single `parentId = null` row: content-less
   * (`role = 'root'`, empty `data`), never rendered. The dedicated `role = 'root'`
   * makes the row self-identifying, so role-filtered content queries (`role = 'system'`
   * etc.) exclude it for free. Every real message hangs below it, so first-turn messages
   * and their resends are ordinary siblings under a shared parent — no multi-root. Called
   * exactly once per topic by every topic-creation path (create / duplicate / temp-chat
   * persist / v1→v2 migrator); the `message_topic_root_uniq` index enforces single-root.
   * `role = 'root'` and `parentId IS NULL` are equivalent, with this method (and the
   * migrator) as the sole writers of both.
   */
  createRootMessageTx(tx: DbOrTx, topicId: string): string {
    const [row] = tx
      .insert(messageTable)
      .values({ topicId, parentId: null, role: 'root', data: { parts: [] }, status: 'success', siblingsGroupId: 0 })
      .returning({ id: messageTable.id })
      .all()
    return row.id
  }

  /**
   * Return the topic's virtual-root message id. Every topic has exactly one, created
   * eagerly at topic creation, so message-creation paths just read it. Throws if absent
   * — a missing root means a topic-creation path failed to call {@link createRootMessageTx}.
   */
  getRootMessageIdTx(tx: DbOrTx, topicId: string): string {
    const [row] = tx
      .select({ id: messageTable.id })
      .from(messageTable)
      .where(and(eq(messageTable.topicId, topicId), isNull(messageTable.parentId), isNull(messageTable.deletedAt)))
      .limit(1)
      .all()
    if (!row) {
      throw DataApiErrorFactory.invalidOperation('resolve root message', `Topic ${topicId} has no virtual root`)
    }
    return row.id
  }

  /**
   * Create a new message
   *
   * Uses transaction to ensure atomicity of:
   * - Topic existence validation
   * - Parent message validation (if specified)
   * - Message insertion
   * - Topic activeNodeId update
   */
  create(topicId: string, dto: CreateMessageDto): Message {
    const message = application.get('DbService').withWriteTx((tx) => {
      // Step 1: Verify topic exists and fetch its current state.
      // We need the topic to check activeNodeId for parentId auto-resolution.
      const topic = this.getActiveTopicTx(tx, topicId)

      // Step 2: Resolve parentId based on the three possible input states:
      // - undefined: auto-resolve based on topic state
      // - null: explicitly create as root (must validate uniqueness)
      // - string: use provided ID (must validate existence and ownership)
      let resolvedParentId: string | null

      if (dto.parentId === undefined) {
        // Auto-resolve: `activeNodeId` is the authoritative "where we are" marker —
        // append there. An empty topic (no active node) starts its first turn under
        // the virtual root.
        resolvedParentId = topic.activeNodeId ?? this.getRootMessageIdTx(tx, topicId)
      } else if (dto.parentId === null) {
        // First-turn message: hang it off the topic's virtual root (created if absent).
        // First turns and their resends are ordinary siblings under this shared root.
        resolvedParentId = this.getRootMessageIdTx(tx, topicId)
      } else {
        // Explicit parent ID: verify existence and topic membership. Each
        // topic's message tree is self-contained — cross-topic parent refs
        // aren't a supported shape.
        const parent = this.getAddressableMessageRowTx(tx, dto.parentId)
        if (parent.topicId !== topicId) {
          throw DataApiErrorFactory.invalidOperation('create message', 'Parent message does not belong to this topic')
        }
        resolvedParentId = dto.parentId
      }

      // Step 3: Insert the message using the resolved parentId.
      const createdAt = dto.createdAt ? Date.parse(dto.createdAt) : Date.now()
      const [row] = tx
        .insert(messageTable)
        .values({
          topicId,
          parentId: resolvedParentId,
          role: dto.role,
          data: dto.data,
          status: dto.status ?? 'pending',
          siblingsGroupId: dto.siblingsGroupId,
          modelId: dto.modelId ?? null,
          messageSnapshot: dto.messageSnapshot,
          createdAt,
          updatedAt: dto.updatedAt ? Math.max(createdAt, Date.parse(dto.updatedAt)) : createdAt
        })
        .returning()
        .all()
      replaceChatMessageFileRefsTx(tx, row.id, dto.data, row.messageSnapshot)

      const topicService = getDataService('TopicService')

      // Update activeNodeId if setAsActive is not explicitly false
      if (dto.setAsActive !== false) {
        topicService.setActiveNodeTx(tx, topicId, row.id, { assumeValid: true })
      }
      if (isConversationActivityRole(dto.role)) {
        topicService.advanceLastActivityAtTx(tx, topicId, createdAt)
      }

      logger.info('Created message', { id: row.id, topicId, role: dto.role, setAsActive: dto.setAsActive !== false })

      return rowToMessage(row)
    })
    if (isConversationActivityRole(message.role)) {
      getDataService('TopicService').notifyReadModelChange([topicId], 'projection')
    }
    return message
  }

  /**
   * Persist empty branch nodes below an assistant message.
   *
   * A leaf gets two children so the first reservation forms a real branch; an anchor
   * with children gets one. `activate=false` keeps the current streaming path active.
   */
  reserveBranch(anchorId: string, activate: boolean = true): Message {
    const message = application.get('DbService').withWriteTx((tx) => {
      const anchor = this.getAddressableMessageRowTx(tx, anchorId)
      if (anchor.role !== 'assistant') {
        throw DataApiErrorFactory.invalidOperation('reserve branch', 'the branch anchor must be an assistant message')
      }

      const hasChild =
        tx
          .select({ id: messageTable.id })
          .from(messageTable)
          .where(and(eq(messageTable.parentId, anchor.id), isNull(messageTable.deletedAt)))
          .limit(1)
          .get() !== undefined
      const createdAt = Date.now()
      const reservation: typeof messageTable.$inferInsert = {
        topicId: anchor.topicId,
        parentId: anchor.id,
        role: 'user',
        data: { parts: [] },
        status: 'success',
        siblingsGroupId: 0,
        createdAt,
        updatedAt: createdAt
      }

      // A leaf needs two children for the new reservation to form a real branch.
      if (!hasChild) {
        tx.insert(messageTable).values(reservation).run()
      }

      const [row] = tx.insert(messageTable).values(reservation).returning().all()

      const topicService = getDataService('TopicService')

      if (activate) {
        topicService.setActiveNodeTx(tx, anchor.topicId, row.id, { assumeValid: true })
      }
      topicService.advanceLastActivityAtTx(tx, anchor.topicId, createdAt)

      logger.info('Reserved message branch', { anchorId, branchId: row.id, topicId: anchor.topicId, activate })
      return rowToMessage(row)
    })
    getDataService('TopicService').notifyReadModelChange([message.topicId], 'projection')
    return message
  }

  /**
   * Atomically create one chat turn: insert (or resolve) one user message,
   * optionally backfill existing siblings with groupId=0, and insert N assistant
   * placeholders as children, then point topic.activeNodeId at the last placeholder unless
   * `preserveActiveNode` explicitly keeps the user's current branch selected.
   *
   * The whole operation runs in a single DB transaction, so a failure anywhere
   * rolls back everything — callers don't need compensation logic. Designed for
   * the AI Stream setup phase where multi-model / regenerate turns must be
   * written as one unit to avoid orphaned user messages or pending placeholders.
   *
   * User message handling:
   * - `mode: 'create'`: caller supplies a CreateMessageDto; parentId must be null
   *   (for root) or an existing message id in this topic. Auto-resolve is not
   *   supported here — this API is for chat reservation, not general inserts.
   * - `mode: 'existing'`: caller supplies the id of an already-persisted user
   *   message (regenerate scenario).
   * - `mode: 'fill-reserved'`: caller supplies a persisted blank user leaf plus
   *   its first-turn content. The fill and assistant placeholders commit together.
   *
   * Siblings backfill: if `siblingsGroupId` is provided, any existing children
   * of the user message whose `siblingsGroupId = 0` are backfilled to it. This
   * is a no-op when there are no existing children (fresh turn) or when they
   * already belong to a group (inherit case).
   */
  createUserMessageWithPlaceholders(
    input: CreateUserMessageWithPlaceholdersInput
  ): CreateUserMessageWithPlaceholdersResult {
    let activityChanged = false
    const result = application.get('DbService').withWriteTx((tx) => {
      // Validate topic
      this.getActiveTopicTx(tx, input.topicId)
      let latestActivityAt: number | null = null

      // 1. Resolve user message — insert new, or fetch existing
      let userMessage: Message
      if (input.userMessage.mode === 'create') {
        const dto = input.userMessage.dto
        let resolvedParentId: string | null

        if (dto.parentId === undefined || dto.parentId === null) {
          // First-turn message: hang it off the topic's virtual root (created if absent).
          resolvedParentId = this.getRootMessageIdTx(tx, input.topicId)
        } else {
          const parent = this.getAddressableMessageRowTx(tx, dto.parentId)
          if (parent.topicId !== input.topicId) {
            throw DataApiErrorFactory.invalidOperation('create message', 'Parent message does not belong to this topic')
          }
          resolvedParentId = dto.parentId
        }

        const createdAt = Date.now()
        const [row] = tx
          .insert(messageTable)
          .values({
            topicId: input.topicId,
            parentId: resolvedParentId,
            role: dto.role,
            data: dto.data,
            status: dto.status ?? 'pending',
            ...(dto.siblingsGroupId !== undefined ? { siblingsGroupId: dto.siblingsGroupId } : {}),
            modelId: dto.modelId,
            messageSnapshot: dto.messageSnapshot,
            createdAt,
            updatedAt: createdAt
          })
          .returning()
          .all()
        replaceChatMessageFileRefsTx(tx, row.id, dto.data, row.messageSnapshot)
        userMessage = rowToMessage(row)
        if (isConversationActivityRole(dto.role)) latestActivityAt = createdAt
      } else if (input.userMessage.mode === 'existing') {
        const row = this.getAddressableMessageRowTx(tx, input.userMessage.id)
        if (row.topicId !== input.topicId) {
          throw DataApiErrorFactory.invalidOperation(
            'reserve assistant turn',
            'User message does not belong to this topic'
          )
        }
        userMessage = rowToMessage(row)
      } else {
        const row = this.getAddressableMessageRowTx(tx, input.userMessage.id)
        if (row.topicId !== input.topicId) {
          throw DataApiErrorFactory.invalidOperation('fill reserved branch', 'Message does not belong to this topic')
        }

        const existing = rowToMessage(row)
        if ((input.userMessage.data.parts?.length ?? 0) === 0 || !this.isAwaitingInputLeafTx(tx, existing)) {
          throw DataApiErrorFactory.invalidOperation(
            'fill reserved branch',
            'the message is no longer an empty user leaf'
          )
        }

        const activityTimestamp = Date.now()
        const [updatedRow] = tx
          .update(messageTable)
          .set({
            data: input.userMessage.data,
            ...(input.userMessage.modelId ? { modelId: input.userMessage.modelId } : {})
          })
          .where(eq(messageTable.id, row.id))
          .returning()
          .all()
        replaceChatMessageFileRefsTx(tx, row.id, input.userMessage.data, row.messageSnapshot)
        userMessage = rowToMessage(updatedRow)
        latestActivityAt = activityTimestamp
      }

      // 2. Backfill siblings with groupId=0 under the user message
      if (input.siblingsGroupId != null) {
        tx.update(messageTable)
          .set({ siblingsGroupId: input.siblingsGroupId })
          .where(and(eq(messageTable.parentId, userMessage.id), eq(messageTable.siblingsGroupId, 0)))
          .run()
      }

      // 3. Insert placeholders (preserving input order)
      const placeholders: Message[] = []
      for (const p of input.placeholders) {
        const status = p.status ?? 'pending'
        const createdAt = Date.now()
        const [row] = tx
          .insert(messageTable)
          .values({
            ...(p.id && { id: p.id }),
            topicId: input.topicId,
            parentId: userMessage.id,
            role: p.role,
            data: p.data,
            status,
            ...(input.siblingsGroupId !== undefined ? { siblingsGroupId: input.siblingsGroupId } : {}),
            modelId: p.modelId,
            messageSnapshot: p.messageSnapshot,
            createdAt,
            updatedAt: createdAt
          })
          .returning()
          .all()
        replaceChatMessageFileRefsTx(tx, row.id, p.data, row.messageSnapshot)
        placeholders.push(rowToMessage(row))
        if (isConversationActivityRole(p.role)) {
          latestActivityAt = latestActivityAt === null ? createdAt : Math.max(latestActivityAt, createdAt)
        }
      }

      // 4. Point activeNodeId at the new turn unless this is an explicitly non-activating
      // live-group append. Streaming work must not move the user's selected branch.
      const topicService = getDataService('TopicService')
      if (!input.preserveActiveNode) {
        const newActiveNodeId = placeholders.at(-1)?.id ?? userMessage.id
        topicService.setActiveNodeTx(tx, input.topicId, newActiveNodeId, { assumeValid: true })
      }
      if (latestActivityAt !== null) {
        topicService.advanceLastActivityAtTx(tx, input.topicId, latestActivityAt)
        activityChanged = true
      }

      logger.info('Reserved assistant turn', {
        topicId: input.topicId,
        userMessageId: userMessage.id,
        placeholderIds: placeholders.map((p) => p.id),
        siblingsGroupId: input.siblingsGroupId,
        preserveActiveNode: input.preserveActiveNode === true
      })

      return { userMessage, placeholders }
    })
    const changedIds = [result.userMessage.id, ...result.placeholders.map((placeholder) => placeholder.id)]
    notifyDataApiDataChange([
      {
        endpoint: '/topics/:topicId/messages',
        kind: 'membership',
        routeParams: { topicId: input.topicId },
        entityIds: changedIds
      },
      { endpoint: '/topics/:topicId/tree', routeParams: { topicId: input.topicId }, entityIds: changedIds },
      ...(!input.preserveActiveNode
        ? ([
            { endpoint: '/topics', kind: 'projection', entityIds: [input.topicId] },
            { endpoint: '/topics/:id', routeParams: { id: input.topicId }, entityIds: [input.topicId] }
          ] as const)
        : [])
    ])
    if (activityChanged) getDataService('TopicService').notifyReadModelChange([input.topicId], 'projection')
    return result
  }

  private isAwaitingInputLeafTx(tx: DbOrTx, message: Message): boolean {
    if (!isBlankUserTurn({ role: message.role, status: message.status, parts: message.data.parts })) return false

    const child = tx
      .select({ id: messageTable.id })
      .from(messageTable)
      .where(and(eq(messageTable.parentId, message.id), isNull(messageTable.deletedAt)))
      .limit(1)
      .get()
    return child === undefined
  }

  isAwaitingInputLeaf(id: string, topicId: string): boolean {
    const db = application.get('DbService').getDb()
    const row = this.findAddressableMessageRowTx(db, id)
    return row?.topicId === topicId ? this.isAwaitingInputLeafTx(db, rowToMessage(row)) : false
  }

  /** Reconcile an explicitly detached managed attachment through its owning message. */
  detachFileEntryParts(messageId: string, fileEntryId: string): void {
    const topicId = application.get('DbService').withWriteTx((tx) => {
      const existing = tx.select().from(messageTable).where(eq(messageTable.id, messageId)).get()
      if (!existing || existing.role === 'root') return undefined
      const parts = existing.data.parts ?? []
      const kept = withoutDetachedFileParts(parts, [fileEntryId])
      if (kept.length === parts.length) return undefined
      const data = { ...existing.data, parts: kept }
      tx.update(messageTable).set({ data }).where(eq(messageTable.id, messageId)).run()
      replaceChatMessageFileRefsTx(tx, messageId, data, existing.messageSnapshot)
      return existing.topicId
    })
    if (topicId)
      notifyDataApiDataChange([
        { endpoint: '/topics/:topicId/messages', kind: 'projection', routeParams: { topicId }, entityIds: [messageId] }
      ])
  }

  /**
   * Update a message
   *
   * Uses transaction to ensure atomicity of validation and update.
   */
  update(id: string, dto: UpdateMessageDto): Message {
    let activityChanged = false
    const message = application.get('DbService').withWriteTx((tx) => {
      // Get existing message within transaction
      const existingRow = this.getAddressableMessageRowTx(tx, id)

      const existing = rowToMessage(existingRow)

      // Single-root guards (mirror createSibling/delete; the CHECK + unique index are the
      // structural backstop, these give clean errors):
      // - the virtual root cannot be reparented (it would lose its null parent → topic
      //   left rootless);
      // - a content message cannot be moved to parentId=null (it would become a second
      //   null-parent row → unique-index violation).
      if (dto.parentId !== undefined) {
        if (existing.role === 'root') {
          throw DataApiErrorFactory.invalidOperation('move message', 'the virtual root cannot be reparented')
        }
        if (dto.parentId === null) {
          throw DataApiErrorFactory.invalidOperation(
            'move message',
            'a message cannot be reparented to the virtual root slot'
          )
        }
      }

      if (dto.parentId !== undefined && dto.parentId !== existing.parentId && dto.parentId !== null) {
        if (dto.parentId === id) {
          throw DataApiErrorFactory.invalidOperation('move message', 'would create cycle')
        }
        const parent = this.getAddressableMessageRowTx(tx, dto.parentId)
        if (parent.topicId !== existing.topicId) {
          throw DataApiErrorFactory.invalidOperation('move message', 'Parent message does not belong to this topic')
        }
        if (this.getDescendantIdsTx(tx, id).includes(dto.parentId)) {
          throw DataApiErrorFactory.invalidOperation('move message', 'would create cycle')
        }
      }

      // Build update object
      const updates: Partial<typeof messageTable.$inferInsert> = {}

      // PATCH callers send partial data (usually just parts); shallow-merge so
      // omitted keys like main-authoritative turnOptions survive the update.
      if (dto.data !== undefined) {
        updates.data = { ...existing.data, ...dto.data }
        if (dto.data.parts && existing.data.parts) {
          // An edit can echo renderer previews. Match repeated call IDs in order, even if text parts moved.
          const tools = Map.groupBy(existing.data.parts.filter(isToolUIPart), (part) => part.toolCallId)
          updates.data.parts = dto.data.parts.map((part) => {
            if (!isToolUIPart(part)) return part
            const stored = tools.get(part.toolCallId)?.shift()
            if (!stored) return part
            const preview = projectMessagePartForRenderer(stored, existing.topicId, id)
            return preview !== stored && isDeepStrictEqual(part, preview) ? stored : part
          })
        }
      }
      if (dto.translation !== undefined) {
        const data = updates.data ?? existing.data
        updates.data = { ...data, parts: withTranslationPart(data.parts, dto.translation) }
      }
      if (dto.parentId !== undefined) updates.parentId = dto.parentId
      if (dto.siblingsGroupId !== undefined) updates.siblingsGroupId = dto.siblingsGroupId
      let activityTransitionAt: number | null = null
      if (dto.status !== undefined) {
        updates.status = dto.status
        if (
          isAssistantActivityTransition({
            existingStatus: existingRow.status,
            role: existingRow.role,
            status: dto.status
          })
        ) {
          activityTransitionAt = Date.now()
        }
      }

      const [row] = tx.update(messageTable).set(updates).where(eq(messageTable.id, id)).returning().all()
      if (dto.data !== undefined && updates.data !== undefined) {
        replaceChatMessageFileRefsTx(tx, id, updates.data, row.messageSnapshot)
      }
      if (activityTransitionAt !== null) {
        getDataService('TopicService').advanceLastActivityAtTx(tx, existingRow.topicId, activityTransitionAt)
        activityChanged = true
      }

      logger.info('Updated message', { id, changes: Object.keys(dto) })

      return rowToMessage(row)
    })

    if (activityChanged) getDataService('TopicService').notifyReadModelChange([message.topicId], 'projection')
    return message
  }

  /**
   * Internal AI-runtime finalizer. Content/status and runtime stats are
   * message-owned; the merge preserves the existing record-owned usage
   * projection and never accepts usage/cost from this caller.
   */
  finalizeAssistantMessage(
    id: string,
    input: {
      data: MessageData
      status: Extract<Message['status'], 'success' | 'paused' | 'error'>
      runtimeStats?: MessageRuntimeStatsInput
      /** The real model a routed (Cherry Cloud Auto) turn answered on; recorded in the snapshot. */
      answeredModel?: ModelSnapshot
    }
  ): Message {
    let activityTopicId: string | null = null
    application.get('DbService').withWriteTx((tx) => {
      const row = this.getAddressableMessageRowTx(tx, id)
      if (row.role !== 'assistant') {
        throw DataApiErrorFactory.invalidOperation('finalize message', 'only assistant messages can be finalized')
      }

      const stats = mergeMessageRuntimeStats(row.stats, input.runtimeStats)
      const activityTimestamp = isAssistantActivityTransition({
        existingStatus: row.status,
        role: row.role,
        status: input.status
      })
        ? Date.now()
        : null
      const messageSnapshot =
        input.answeredModel && row.messageSnapshot
          ? withAnsweredModel(row.messageSnapshot, input.answeredModel)
          : row.messageSnapshot
      tx.update(messageTable)
        .set({
          data: { ...input.data, modelSelection: row.data?.modelSelection },
          status: input.status,
          stats: stats ?? null,
          ...(messageSnapshot !== row.messageSnapshot && { messageSnapshot })
        })
        .where(eq(messageTable.id, id))
        .run()
      replaceChatMessageFileRefsTx(tx, id, input.data, messageSnapshot)
      if (activityTimestamp !== null) {
        getDataService('TopicService').advanceLastActivityAtTx(tx, row.topicId, activityTimestamp)
        activityTopicId = row.topicId
      }
    })
    if (activityTopicId) getDataService('TopicService').notifyReadModelChange([activityTopicId], 'projection')
    aiUsageRecordService.refreshMessageProjection({ kind: 'chat', id }, { publishDataChange: false })
    const finalized = this.getById(id)
    this.notifyAssistantRow(finalized)
    return finalized
  }

  markAssistantMessageTerminalError(id: string, sentinelKey: TerminalSentinelKey = 'turn.persist_failed'): void {
    const existing = this.getById(id)
    const nextParts = attachTerminalSentinelPart(existing.data?.parts, sentinelKey)
    this.notifyAssistantRow(
      this.update(id, {
        status: 'error',
        data: { ...existing.data, parts: nextParts }
      })
    )
  }

  private notifyAssistantRow({ topicId, id }: Pick<Message, 'topicId' | 'id'>): void {
    notifyDataApiDataChange([
      { endpoint: '/topics/:topicId/messages', kind: 'projection', routeParams: { topicId }, entityIds: [id] },
      { endpoint: '/messages/:id', entityIds: [id] }
    ])
  }

  /**
   * Reset one failed assistant row for an in-place retry.
   *
   * The row identity, parent, sibling group, descendants, and topic active node are deliberately
   * untouched. Usage/cost projection fields stay intact; attempt-local runtime timing and all
   * descendant compaction/context anchors are cleared so later turns cannot reuse context derived
   * from the failed attempt.
   */
  resetAssistantForRetry(id: string, options?: { turnOptions?: AssistantTurnOptions }): Message {
    const { updated, affectedIds, topicId } = application.get('DbService').withWriteTx((tx) => {
      const row = this.getAddressableMessageRowTx(tx, id)
      if (row.role !== 'assistant') {
        throw DataApiErrorFactory.invalidOperation('retry message', 'only assistant messages can be retried')
      }

      const parts = row.data?.parts ?? []
      if (row.status === 'pending' || (row.status !== 'error' && row.status !== 'paused' && parts.length > 0)) {
        throw DataApiErrorFactory.invalidOperation('retry message', 'the assistant message is not failed')
      }

      const stats: MessageStats | null = row.stats ? { ...row.stats } : null
      if (stats) {
        delete stats.runtimeTiming
        delete stats.contextTokens
        delete stats.timeFirstTokenMs
        delete stats.timeCompletionMs
        delete stats.timeThinkingMs
      }
      const turnOptions = options?.turnOptions ?? row.data?.turnOptions
      const data: MessageData = {
        parts: [],
        ...(row.data?.modelSelection ? { modelSelection: row.data.modelSelection } : {}),
        ...(turnOptions ? { turnOptions } : {})
      }
      const descendantIds = this.getDescendantIdsTx(tx, id)
      this.clearContextAnchorsTx(tx, descendantIds)
      const [updated] = tx
        .update(messageTable)
        .set({ data, status: 'pending', stats, compactionSummary: null, updatedAt: row.updatedAt })
        .where(eq(messageTable.id, id))
        .returning()
        .all()
      replaceChatMessageFileRefsTx(tx, id, data, row.messageSnapshot)

      logger.info('Reset assistant message for retry', { id, topicId: row.topicId })
      return {
        updated: rowToMessage(updated),
        affectedIds: [id, ...descendantIds],
        topicId: row.topicId
      }
    })
    notifyDataApiDataChange([
      {
        endpoint: '/topics/:topicId/messages',
        kind: 'projection',
        routeParams: { topicId },
        entityIds: affectedIds
      },
      { endpoint: '/topics/:topicId/tree', routeParams: { topicId }, entityIds: affectedIds },
      { endpoint: '/messages/:id', entityIds: affectedIds }
    ])
    return updated
  }

  /**
   * Provisional `tool_output` file ref written at offload time, before the
   * assistant turn finalizes. Protects a freshly-created
   * `delete_when_unreferenced` blob from the entry-cleanup reaper during turns
   * longer than the 1h create grace; `finalizeAssistantMessage`'s ref replace
   * later converges the set to the final parts. Returns false (no-op) when the
   * message row doesn't exist — a FK violation would not be absorbed by the
   * conflict clause — or when the ref is already present.
   */
  addToolOutputFileRef(messageId: string, fileEntryId: string): boolean {
    return application.get('DbService').withWriteTx((tx) => {
      const row = this.findAddressableMessageRowTx(tx, messageId)
      if (!row) return false
      const now = Date.now()
      const result = tx
        .insert(chatMessageFileRefTable)
        .values({ fileEntryId, sourceId: messageId, role: 'tool_output', createdAt: now, updatedAt: now })
        .onConflictDoNothing()
        .run()
      return result.changes > 0
    })
  }

  /**
   * Atomically apply tool-approval decisions to an anchor message's `parts` within a single write
   * transaction. A multi-tool turn can request several approvals on one assistant row at once;
   * without serialization two concurrent responses read the same stale parts, each writes the whole
   * array back (the later write erasing the earlier decision), and each computes "still pending" from
   * its own stale copy — so a decision is lost and the turn can wait forever. Reading + applying +
   * writing inside one `withWriteTx` serializes them, and the returned committed parts let the caller
   * compute the pending check from authoritative post-commit state.
   *
   * Returns the committed parts + per-decision disposition, or `null` when the anchor row no longer
   * exists (stale click on a deleted message). When no decision targets a present
   * `approval-requested` part (overlay-only — the part isn't persisted yet) the row is left untouched
   * and the still-overlay parts are returned; the caller carries the decision to the continuation,
   * which applies it authoritatively. A decision that targets an already-settled part is reported so
   * stale duplicate clicks don't dispatch another continuation. Every actual write publishes the
   * affected message read model after the transaction commits.
   */
  applyToolApprovalDecisions(
    anchorId: string,
    decisions: ApprovalDecision[]
  ): {
    parts: CherryMessagePart[]
    appliedApprovalIds: string[]
    alreadySettledApprovalIds: string[]
  } | null {
    const completedAt = Date.now()
    const result = application.get('DbService').withWriteTx((tx) => {
      const row = this.findAddressableMessageRowTx(tx, anchorId)
      if (!row) return { response: null, activityTopicId: null }

      const existing = rowToMessage(row)
      const parts = existing.data.parts ?? []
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
      const targetPresent = appliedApprovalIds.length > 0
      if (targetPresent) {
        const stats = appliedApprovalIds.reduce(
          (current, approvalId) => completeApprovalWait(current, approvalId, completedAt),
          existing.stats ?? undefined
        )
        tx.update(messageTable)
          .set({ data: { ...existing.data, parts: after }, stats: stats ?? null })
          .where(eq(messageTable.id, anchorId))
          .run()
        getDataService('TopicService').advanceLastActivityAtTx(tx, row.topicId, completedAt)
      }
      return {
        response: { parts: after, appliedApprovalIds, alreadySettledApprovalIds },
        activityTopicId: targetPresent ? row.topicId : null
      }
    })
    if (result.activityTopicId) {
      getDataService('TopicService').notifyReadModelChange([result.activityTopicId], 'projection')
      notifyDataApiDataChange([
        {
          endpoint: '/topics/:topicId/messages',
          kind: 'projection',
          entityIds: [anchorId]
        }
      ])
    }
    return result.response
  }

  /**
   * Revert previously applied tool-approval decisions back to `approval-requested` when
   * continuation dispatch rejects before starting (e.g. provider disabled in the TOCTOU
   * window after commit), so re-enabling and resubmitting resumes cleanly.
   */
  revertToolApprovalDecisions(anchorId: string, approvalIds: readonly string[]): boolean {
    if (approvalIds.length === 0) return false
    const idSet = new Set(approvalIds)
    const activityTopicId = application.get('DbService').withWriteTx((tx) => {
      const row = this.findAddressableMessageRowTx(tx, anchorId)
      if (!row) return null

      const existing = rowToMessage(row)
      const parts = existing.data.parts ?? []
      let reverted = false
      const nextParts: CherryMessagePart[] = parts.map((part): CherryMessagePart => {
        if (!isToolUIPart(part) || part.state !== 'approval-responded') return part
        const approvalId = part.approval?.id
        if (!approvalId || !idSet.has(approvalId)) return part
        reverted = true
        return { ...part, state: 'approval-requested', approval: { id: approvalId } }
      })
      if (!reverted) return null

      tx.update(messageTable)
        .set({ data: { ...existing.data, parts: nextParts } })
        .where(eq(messageTable.id, anchorId))
        .run()
      return row.topicId
    })
    if (activityTopicId) {
      getDataService('TopicService').notifyReadModelChange([activityTopicId], 'projection')
      notifyDataApiDataChange([
        {
          endpoint: '/topics/:topicId/messages',
          kind: 'projection',
          entityIds: [anchorId]
        }
      ])
      return true
    }
    return false
  }

  /**
   * Delete the complete assistant reply group containing `id`, preserving descendants.
   *
   * Group membership is resolved from the database inside the write transaction so the
   * renderer cannot accidentally omit hidden or newly-created siblings. A zero group id
   * represents an ungrouped reply and therefore deletes only the requested message.
   */
  deleteReplyGroup(id: string): DeleteMessageResponse {
    const result = application.get('DbService').withWriteTx((tx) => {
      const target = this.getAddressableMessageRowTx(tx, id)
      if (!target.parentId || target.role !== 'assistant') {
        throw DataApiErrorFactory.invalidOperation(
          'delete message group',
          'only an assistant reply can identify a reply group'
        )
      }

      const targets =
        target.siblingsGroupId === 0
          ? [target]
          : tx
              .select({
                id: messageTable.id,
                parentId: messageTable.parentId,
                topicId: messageTable.topicId,
                role: messageTable.role,
                status: messageTable.status,
                siblingsGroupId: messageTable.siblingsGroupId
              })
              .from(messageTable)
              .where(
                and(
                  eq(messageTable.parentId, target.parentId),
                  eq(messageTable.topicId, target.topicId),
                  eq(messageTable.role, 'assistant'),
                  eq(messageTable.siblingsGroupId, target.siblingsGroupId),
                  isNull(messageTable.deletedAt)
                )
              )
              .all()

      if (targets.some((message) => message.status === 'pending')) {
        throw DataApiErrorFactory.invalidOperation('delete message group', 'a reply in the group is still generating')
      }

      const targetIds = targets.map((message) => message.id)

      const topic = this.getActiveTopicTx(tx, target.topicId)

      const contextChangedIds = targets.flatMap((message) => this.getDescendantIdsTx(tx, message.id))
      this.clearContextAnchorsTx(tx, contextChangedIds)
      const reparentedIds = this.reparentChildrenTx(tx, targets)
      let newActiveNodeId: string | null | undefined
      const activeNodeRemoved = Boolean(topic.activeNodeId && targetIds.includes(topic.activeNodeId))

      tx.delete(messageTable).where(inArray(messageTable.id, targetIds)).run()

      if (activeNodeRemoved) {
        newActiveNodeId = this.resolveActiveNodeFallbackTx(tx, target.topicId, target.parentId)
      }

      if (newActiveNodeId !== undefined) {
        const topicService = getDataService('TopicService')
        if (newActiveNodeId === null) {
          topicService.clearActiveNodeTx(tx, target.topicId)
        } else {
          topicService.setActiveNodeTx(tx, target.topicId, newActiveNodeId, { assumeValid: true })
        }
      }

      return {
        topicId: target.topicId,
        contextChangedIds,
        deletedIds: targetIds,
        reparentedIds: reparentedIds.length > 0 ? reparentedIds : undefined,
        newActiveNodeId
      }
    })

    const { topicId, contextChangedIds, ...response } = result
    const changedIds = [...new Set([...response.deletedIds, ...(response.reparentedIds ?? []), ...contextChangedIds])]
    notifyDataApiDataChange([
      {
        endpoint: '/topics/:topicId/messages',
        kind: 'membership',
        routeParams: { topicId },
        entityIds: changedIds
      },
      { endpoint: '/topics/:topicId/tree', routeParams: { topicId }, entityIds: changedIds },
      { endpoint: '/messages/:id', entityIds: changedIds },
      ...(response.newActiveNodeId !== undefined
        ? ([
            { endpoint: '/topics', kind: 'projection', entityIds: [topicId] },
            { endpoint: '/topics/:id', routeParams: { id: topicId }, entityIds: [topicId] }
          ] as const)
        : [])
    ])
    logger.info('Deleted assistant reply group with reparenting', {
      count: response.deletedIds.length,
      reparentedCount: response.reparentedIds?.length ?? 0
    })
    return response
  }

  /**
   * Delete a message (hard delete)
   *
   * Supports two modes:
   * - cascade=true: Delete the message and all its descendants
   * - cascade=false: Delete only this message. An active grouped reply hands context
   *   and children to its next sibling (previous at the end); otherwise splice onto the parent.
   *
   * When the deleted message(s) include the topic's activeNodeId, it will be
   * automatically updated based on activeNodeStrategy:
   * - 'parent' (default): Descend from the remaining context reply, or from the parent,
   *   to the newest surviving leaf — null when only the virtual root is left
   * - 'clear': Sets activeNodeId to null
   *
   * All operations are performed within a transaction for consistency.
   *
   * @param id - Message ID to delete
   * @param cascade - If true, delete descendants; if false, reparent children (default: false)
   * @param activeNodeStrategy - Strategy for updating activeNodeId if affected (default: 'parent')
   * @param awaitingInputOnly - Reject unless the target is an awaiting-input user leaf
   * @returns Deletion result including deletedIds, reparentedIds, and newActiveNodeId
   * @throws NOT_FOUND if message doesn't exist
   * @throws INVALID_OPERATION if the target is the topic's virtual root (removable only
   *   via topic deletion; clear-all deletes the root's children instead)
   */
  delete(
    id: string,
    cascade: boolean = false,
    activeNodeStrategy: ActiveNodeStrategy = 'parent',
    awaitingInputOnly: boolean = false
  ): DeleteMessageResponse {
    const result = application.get('DbService').withWriteTx((tx) => {
      const messageRow = this.getAddressableMessageRowTx(tx, id)
      const message = rowToMessage(messageRow)

      const topic = this.getActiveTopicTx(tx, message.topicId)

      // The virtual root is structural — deleting it would orphan first-turn children
      // or leave a rootless topic. It is removable only via topic deletion (FK cascade).
      if (message.role === 'root' || message.parentId === null) {
        throw DataApiErrorFactory.invalidOperation('delete root message', 'the virtual root cannot be deleted')
      }

      if (awaitingInputOnly && !this.isAwaitingInputLeafTx(tx, message)) {
        throw DataApiErrorFactory.invalidOperation(
          'delete awaiting-input message',
          'the message is no longer an empty user leaf'
        )
      }

      const descendantIds = this.getDescendantIdsTx(tx, id)
      let deletedIds: string[]
      let reparentedIds: string[] | undefined
      let newActiveNodeId: string | null | undefined

      // Where the fallback starts descending once the rows are gone.
      let fallbackAnchorId: string | null = message.parentId
      let activeNodeRemoved: boolean

      if (cascade) {
        deletedIds = [id, ...descendantIds]

        // Check if activeNodeId is affected
        activeNodeRemoved = Boolean(topic.activeNodeId && deletedIds.includes(topic.activeNodeId))

        // Flatten the subtree before deleting so very deep chains do not exceed
        // SQLite's trigger-recursion limit when ON DELETE CASCADE fires.
        for (let i = 0; i < descendantIds.length; i += SQLITE_INARRAY_CHUNK) {
          const chunk = descendantIds.slice(i, i + SQLITE_INARRAY_CHUNK)
          this.flattenUnderTx(tx, id, inArray(messageTable.id, chunk))
        }
        tx.delete(messageTable).where(eq(messageTable.id, id)).run()

        logger.info('Cascade deleted messages', { rootId: id, count: deletedIds.length })
      } else {
        // Only the active context reply may hand its continuation to another member.
        // Resolve the successor from persisted membership, including hidden regenerations.
        const isContextReply =
          activeNodeStrategy === 'parent' &&
          message.role === 'assistant' &&
          message.siblingsGroupId !== 0 &&
          topic.activeNodeId !== null &&
          this.getPathIdsToNodeTx(tx, topic.activeNodeId, { topicId: message.topicId }).includes(id)
        const group = isContextReply
          ? tx
              .select({ id: messageTable.id })
              .from(messageTable)
              .where(
                and(
                  // Unary +topic_id pins SQLite to message_parent_id_idx instead of scanning the entire topic.
                  sql`+${messageTable.topicId} = ${message.topicId}`,
                  eq(messageTable.parentId, message.parentId),
                  eq(messageTable.role, 'assistant'),
                  eq(messageTable.siblingsGroupId, message.siblingsGroupId),
                  isNull(messageTable.deletedAt)
                )
              )
              .orderBy(asc(messageTable.createdAt), asc(messageTable.id))
              .all()
          : []
        // Match the displayed chronological order: next, or previous at the end.
        const contextIndex = group.findIndex((member) => member.id === id)
        const successor = contextIndex < 0 ? undefined : (group[contextIndex + 1] ?? group[contextIndex - 1])
        if (successor) fallbackAnchorId = successor.id
        // Every surviving descendant loses an ancestor, even when no sibling inherits the conversation.
        this.clearContextAnchorsTx(tx, descendantIds)
        reparentedIds = this.reparentChildrenTx(tx, [message], successor?.id)

        deletedIds = [id]

        // Check if activeNodeId is affected
        activeNodeRemoved = topic.activeNodeId === id

        tx.delete(messageTable).where(eq(messageTable.id, id)).run()

        logger.info('Deleted message with reparenting', { id, reparentedCount: reparentedIds.length })
      }

      if (activeNodeRemoved) {
        newActiveNodeId =
          activeNodeStrategy === 'clear'
            ? null
            : this.resolveActiveNodeFallbackTx(tx, message.topicId, fallbackAnchorId)
      }

      const topicService = getDataService('TopicService')

      // Update topic.activeNodeId if needed
      if (newActiveNodeId !== undefined) {
        if (newActiveNodeId === null) {
          topicService.clearActiveNodeTx(tx, message.topicId)
        } else {
          topicService.setActiveNodeTx(tx, message.topicId, newActiveNodeId, { assumeValid: true })
        }

        logger.info('Updated topic activeNodeId after message deletion', {
          topicId: message.topicId,
          oldActiveNodeId: topic.activeNodeId,
          newActiveNodeId
        })
      }

      return {
        topicId: message.topicId,
        deletedIds,
        contextChangedIds: cascade ? [] : descendantIds,
        reparentedIds: reparentedIds?.length ? reparentedIds : undefined,
        newActiveNodeId
      }
    })
    const { topicId, contextChangedIds, ...response } = result
    const changedIds = [...new Set([...response.deletedIds, ...(response.reparentedIds ?? []), ...contextChangedIds])]
    notifyDataApiDataChange([
      {
        endpoint: '/topics/:topicId/messages',
        kind: 'membership',
        routeParams: { topicId },
        entityIds: changedIds
      },
      { endpoint: '/topics/:topicId/tree', routeParams: { topicId }, entityIds: changedIds },
      { endpoint: '/messages/:id', entityIds: changedIds },
      ...(response.newActiveNodeId !== undefined
        ? ([
            { endpoint: '/topics', kind: 'projection', entityIds: [topicId] },
            { endpoint: '/topics/:id', routeParams: { id: topicId }, entityIds: [topicId] }
          ] as const)
        : [])
    ])
    return response
  }

  /**
   * Delete one complete path's exclusive suffix, keeping the shared prefix and other paths.
   * Empty reservations go through `delete(id, false, 'parent', true)` instead.
   */
  deleteBranch(selectedId: string, expectedTopicId: string): DeleteMessageResponse {
    const result = application.get('DbService').withWriteTx((tx) => {
      const message = this.getAddressableMessageRowTx(tx, selectedId)
      if (message.topicId !== expectedTopicId) throw DataApiErrorFactory.notFound('Message', selectedId)
      if (message.role === 'root' || message.parentId === null) {
        throw DataApiErrorFactory.invalidOperation('delete root message', 'the virtual root cannot be deleted')
      }

      const leaves = tx.all<{ id: string }>(sql`
        WITH RECURSIVE subtree AS (
          SELECT id FROM message WHERE id = ${selectedId} AND deleted_at IS NULL
          UNION ALL
          SELECT m.id FROM message m INNER JOIN subtree s ON m.parent_id = s.id
          WHERE m.deleted_at IS NULL
        )
        SELECT s.id FROM subtree s
        WHERE NOT EXISTS (
          SELECT 1 FROM message c WHERE c.parent_id = s.id AND c.deleted_at IS NULL
        )
        LIMIT 2
      `)
      if (leaves.length !== 1) {
        throw DataApiErrorFactory.invalidOperation('delete branch', 'select a branch that leads to a single path')
      }

      // Walk ancestors in a single recursive CTE instead of loading full message rows in a JS while loop.
      const ancestors = tx.all<{ id: string; parentId: string | null; childCount: number }>(sql`
        WITH RECURSIVE chain(id, parent_id, depth) AS (
          SELECT id, parent_id, 0 FROM message WHERE id = ${leaves[0].id} AND deleted_at IS NULL
          UNION ALL
          SELECT m.id, m.parent_id, c.depth + 1
          FROM message m
          INNER JOIN chain c ON m.id = c.parent_id
          WHERE m.deleted_at IS NULL
        )
        SELECT
          c.id,
          c.parent_id AS "parentId",
          (SELECT count(*) FROM (SELECT 1 FROM message ch WHERE ch.parent_id = c.id AND ch.deleted_at IS NULL LIMIT 2)) AS "childCount"
        FROM chain c
        ORDER BY c.depth ASC
      `)
      let candidate = ancestors[0]
      for (let i = 1; i < ancestors.length; i++) {
        const parent = ancestors[i]
        if (parent.childCount > 1) break
        if (parent.parentId === null) {
          throw DataApiErrorFactory.invalidOperation(
            'delete branch',
            'the only conversation path cannot be deleted as a branch'
          )
        }
        candidate = parent
      }

      const descendantIds = this.getDescendantIdsTx(tx, candidate.id)
      for (const row of this.getRowsInOrderTx(tx, [candidate.id, ...descendantIds])) {
        if (
          row.status === 'pending' ||
          row.data.parts?.some((part) => isToolUIPart(part) && part.state === 'approval-requested')
        ) {
          throw DataApiErrorFactory.invalidOperation('delete branch', 'a message in this branch is still running')
        }
        if (row.topicId !== expectedTopicId) {
          throw DataApiErrorFactory.invalidOperation('delete branch', 'the branch crosses topic boundaries')
        }
      }

      const topic = this.getActiveTopicTx(tx, expectedTopicId)
      const deletedIds = [candidate.id, ...descendantIds]
      for (let i = 0; i < descendantIds.length; i += SQLITE_INARRAY_CHUNK) {
        const chunk = descendantIds.slice(i, i + SQLITE_INARRAY_CHUNK)
        this.flattenUnderTx(tx, candidate.id, inArray(messageTable.id, chunk))
      }
      tx.delete(messageTable).where(eq(messageTable.id, candidate.id)).run()

      let newActiveNodeId: string | null | undefined
      if (topic.activeNodeId && deletedIds.includes(topic.activeNodeId)) {
        newActiveNodeId = this.resolveActiveNodeFallbackTx(tx, expectedTopicId, candidate.parentId)
        const topicService = getDataService('TopicService')
        if (newActiveNodeId === null) {
          topicService.clearActiveNodeTx(tx, expectedTopicId)
        } else {
          topicService.setActiveNodeTx(tx, expectedTopicId, newActiveNodeId, { assumeValid: true })
        }
      }
      return { deletedIds, newActiveNodeId }
    })

    notifyDataApiDataChange([
      {
        endpoint: '/topics/:topicId/messages',
        kind: 'membership',
        routeParams: { topicId: expectedTopicId },
        entityIds: result.deletedIds
      },
      { endpoint: '/topics/:topicId/tree', routeParams: { topicId: expectedTopicId }, entityIds: result.deletedIds },
      { endpoint: '/messages/:id', entityIds: result.deletedIds },
      ...(result.newActiveNodeId !== undefined
        ? ([
            { endpoint: '/topics', kind: 'projection', entityIds: [expectedTopicId] },
            { endpoint: '/topics/:id', routeParams: { id: expectedTopicId }, entityIds: [expectedTopicId] }
          ] as const)
        : [])
    ])
    logger.info('Deleted conversation branch', {
      selectedId,
      topicId: expectedTopicId,
      count: result.deletedIds.length
    })
    return result
  }

  /** Clear derived context after changing message ancestry or content. */
  private clearContextAnchorsTx(tx: DbOrTx, messageIds: string[]): void {
    for (let offset = 0; offset < messageIds.length; offset += SQLITE_INARRAY_CHUNK) {
      const chunk = messageIds.slice(offset, offset + SQLITE_INARRAY_CHUNK)
      tx.update(messageTable)
        .set({
          stats: sql`CASE
            WHEN ${messageTable.stats} IS NOT NULL AND json_valid(${messageTable.stats}) AND json_extract(${messageTable.stats}, '$.contextTokens') IS NOT NULL
              THEN json_remove(${messageTable.stats}, '$.contextTokens')
            ELSE ${messageTable.stats}
          END`,
          compactionSummary: null,
          updatedAt: messageTable.updatedAt
        })
        .where(inArray(messageTable.id, chunk))
        .run()
    }
  }

  /**
   * Where the conversation lands once its active node is gone: the newest leaf
   * under `anchorId`, the same descent branch navigation performs. Stopping at
   * the anchor would truncate the view while surviving replies hang below it.
   * Null when only the virtual root survives. Call after the rows are deleted.
   */
  private resolveActiveNodeFallbackTx(tx: DbOrTx, topicId: string, anchorId: string | null): string | null {
    if (!anchorId) return null

    const leafId = this.resolveNewestLeafIdTx(tx, topicId, anchorId)
    const [leaf] = tx
      .select({ role: messageTable.role })
      .from(messageTable)
      .where(and(eq(messageTable.id, leafId), isNull(messageTable.deletedAt)))
      .limit(1)
      .all()

    return !leaf || leaf.role === 'root' ? null : leafId
  }

  private reparentChildrenTx(
    tx: DbOrTx,
    targets: Array<Pick<MessageRow, 'id' | 'parentId'>>,
    destinationParentId?: string
  ): string[] {
    const targetIds = targets.map((target) => target.id)
    const newParentId = destinationParentId ?? targets[0]?.parentId ?? null
    const children = tx
      .select({
        id: messageTable.id,
        parentId: messageTable.parentId,
        siblingsGroupId: messageTable.siblingsGroupId
      })
      .from(messageTable)
      .where(and(inArray(messageTable.parentId, targetIds), isNull(messageTable.deletedAt)))
      .all()

    if (children.length === 0) return []

    // siblingsGroupId is relative to the parent. Rebase each moved non-zero group
    // to a fresh id so groups from different deleted replies cannot collide with
    // each other or with an unrelated group already under the destination parent.
    const destRows = newParentId
      ? tx
          .select({ g: messageTable.siblingsGroupId })
          .from(messageTable)
          .where(and(eq(messageTable.parentId, newParentId), isNull(messageTable.deletedAt)))
          .all()
      : []
    let nextGroupId =
      Math.max(0, ...destRows.map((row) => row.g), ...children.map((child) => child.siblingsGroupId)) + 1
    const remap = new Map<string, number>()

    for (const child of children) {
      if (child.siblingsGroupId === 0) continue
      const sourceGroup = `${child.parentId}:${child.siblingsGroupId}`
      if (!remap.has(sourceGroup)) remap.set(sourceGroup, nextGroupId++)
    }

    for (const child of children) {
      const sourceGroup = `${child.parentId}:${child.siblingsGroupId}`
      tx.update(messageTable)
        .set({
          parentId: newParentId,
          siblingsGroupId: child.siblingsGroupId === 0 ? 0 : remap.get(sourceGroup)!
        })
        .where(eq(messageTable.id, child.id))
        .run()
    }

    return children.map((child) => child.id)
  }

  /**
   * Clear all of a topic's content messages, keeping the content-less virtual root.
   *
   * The structural replacement for the old "delete the root row to clear the topic":
   * with the virtual root, first turns (and their resends) are independent children of
   * the root and `delete(root)` is rejected, so there is no single message whose cascade
   * clears the topic. This deletes every non-root row of the topic in one transaction —
   * the self-FK `ON DELETE CASCADE` removes whole subtrees, the root (excluded) survives,
   * so the single-root invariant holds — and clears `activeNodeId`.
   */
  clearTopicMessages(topicId: string): { deletedIds: string[] } {
    const result = application.get('DbService').withWriteTx((tx) => {
      this.getActiveTopicTx(tx, topicId)
      const rootId = this.getRootMessageIdTx(tx, topicId)

      const rows = tx
        .select({ id: messageTable.id })
        .from(messageTable)
        .where(and(eq(messageTable.topicId, topicId), ne(messageTable.id, rootId), isNull(messageTable.deletedAt)))
        .all()
      const deletedIds = rows.map((r) => r.id)

      if (deletedIds.length === 0) return { deletedIds }

      this.flattenUnderTx(tx, rootId, eq(messageTable.topicId, topicId))
      tx.delete(messageTable)
        .where(and(eq(messageTable.topicId, topicId), ne(messageTable.id, rootId)))
        .run()
      getDataService('TopicService').clearActiveNodeTx(tx, topicId)

      logger.info('Cleared topic messages', { topicId, count: deletedIds.length })
      return { deletedIds }
    })

    if (result.deletedIds.length > 0) {
      notifyDataApiDataChange([
        {
          endpoint: '/topics/:topicId/messages',
          kind: 'membership',
          routeParams: { topicId },
          entityIds: result.deletedIds
        },
        { endpoint: '/topics/:topicId/tree', routeParams: { topicId }, entityIds: result.deletedIds },
        { endpoint: '/messages/:id', entityIds: result.deletedIds },
        { endpoint: '/topics', kind: 'projection', entityIds: [topicId] },
        { endpoint: '/topics/:id', routeParams: { id: topicId }, entityIds: [topicId] },
        { endpoint: '/topics/latest' }
      ])
    }

    return result
  }

  /**
   * Get all descendant IDs of a message
   */
  private getDescendantIdsTx(tx: DbOrTx, id: string): string[] {
    // Use recursive query to get all descendants
    const result = tx.all<{ id: string }>(sql`
      WITH RECURSIVE descendants AS (
        SELECT id FROM message WHERE parent_id = ${id} AND deleted_at IS NULL
        UNION ALL
        SELECT m.id FROM message m
        INNER JOIN descendants d ON m.parent_id = d.id
        WHERE m.deleted_at IS NULL
      )
      SELECT id FROM descendants
    `)

    return result.map((r) => r.id)
  }

  /**
   * Get path from root to a node
   *
   * Uses recursive CTE to fetch all ancestors in a single query,
   * avoiding N+1 query problem for deep message trees.
   */
  getPathToNode(nodeId: string, options: { last?: number } = {}): Message[] {
    const db = application.get('DbService').getDb()
    this.getAddressableMessageRowTx(db, nodeId)
    const ids = this.getPathIdsToNodeTx(db, nodeId)
    const tail = options.last === undefined ? ids : ids.slice(Math.max(0, ids.length - options.last))
    return this.getRowsInOrderTx(db, tail).map(rowToMessage)
  }

  /**
   * Transaction-aware root -> node path helper. When `topicId` is provided, the
   * full ancestor walk is scoped to that topic so copy/navigation callers keep
   * the same-topic message-tree invariant.
   */
  getPathRowsToNodeTx(tx: DbOrTx, nodeId: string, options: { topicId?: string } = {}): MessageRow[] {
    return this.getRowsInOrderTx(tx, this.getPathIdsToNodeTx(tx, nodeId, options))
  }

  /** Root -> node path ids, without loading message rows. Same scoping as `getPathRowsToNodeTx`. */
  private getPathIdsToNodeTx(tx: DbOrTx, nodeId: string, options: { topicId?: string } = {}): string[] {
    // Raw CTE rows keep snake_case `parent_id`; they only feed this id walk, never rowToMessage.
    // Rows come back in node → root order.
    const ancestorRows = options.topicId
      ? tx.all<{ id: string; parent_id: string | null }>(sql`
          WITH RECURSIVE ancestors AS (
            SELECT id, parent_id FROM message
            WHERE id = ${nodeId} AND topic_id = ${options.topicId} AND deleted_at IS NULL
            UNION ALL
            SELECT m.id, m.parent_id FROM message m
            INNER JOIN ancestors a ON m.id = a.parent_id
            WHERE m.topic_id = ${options.topicId} AND m.deleted_at IS NULL
          )
          SELECT id, parent_id FROM ancestors
        `)
      : tx.all<{ id: string; parent_id: string | null }>(sql`
          WITH RECURSIVE ancestors AS (
            SELECT id, parent_id FROM message WHERE id = ${nodeId} AND deleted_at IS NULL
            UNION ALL
            SELECT m.id, m.parent_id FROM message m
            INNER JOIN ancestors a ON m.id = a.parent_id
            WHERE m.deleted_at IS NULL
          )
          SELECT id, parent_id FROM ancestors
        `)

    if (ancestorRows.length === 0) {
      throw DataApiErrorFactory.notFound('Message', nodeId)
    }

    // root → node order, with the structural virtual root (the only parentId-null
    // row) dropped: content paths start at the first-turn message, not the
    // content-less root.
    const ids: string[] = []
    for (let i = ancestorRows.length - 1; i >= 0; i--) {
      if (ancestorRows[i].parent_id !== null) ids.push(ancestorRows[i].id)
    }
    return ids
  }

  /** The newest `count` content ids of the topic-scoped root -> node path, oldest first. */
  private getPathTailIdsTx(
    tx: DbOrTx,
    nodeId: string,
    topicId: string,
    count: number
  ): { ids: string[]; hasMore: boolean } {
    // Rows come back in node → root order; one level past `count` tells whether older history exists.
    const ancestorRows = tx.all<{ id: string; parent_id: string | null }>(sql`
      WITH RECURSIVE ancestors(id, parent_id, depth) AS (
        SELECT id, parent_id, 1 FROM message
        WHERE id = ${nodeId} AND topic_id = ${topicId} AND deleted_at IS NULL
        UNION ALL
        SELECT m.id, m.parent_id, a.depth + 1 FROM message m
        INNER JOIN ancestors a ON m.id = a.parent_id
        WHERE m.topic_id = ${topicId} AND m.deleted_at IS NULL AND a.depth <= ${count}
      )
      SELECT id, parent_id FROM ancestors
    `)

    if (ancestorRows.length === 0) {
      throw DataApiErrorFactory.notFound('Message', nodeId)
    }

    const contentIds = ancestorRows.filter((row) => row.parent_id !== null).map((row) => row.id)
    return { ids: contentIds.slice(0, count).reverse(), hasMore: contentIds.length > count }
  }

  /** Full rows for `ids`, returned in `ids` order. */
  private getRowsInOrderTx(tx: DbOrTx, ids: string[]): MessageRow[] {
    const rowsById = new Map<string, MessageRow>()
    for (let offset = 0; offset < ids.length; offset += SQLITE_INARRAY_CHUNK) {
      const chunk = ids.slice(offset, offset + SQLITE_INARRAY_CHUNK)
      // No topic_id predicate: callers pass ids that are already topic-scoped, and adding one
      // makes SQLite scan the topic index once per chunk instead of looking ids up by key.
      for (const row of tx.select().from(messageTable).where(inArray(messageTable.id, chunk)).all()) {
        rowsById.set(row.id, row)
      }
    }
    return ids.flatMap((id) => {
      const row = rowsById.get(id)
      return row ? [row] : []
    })
  }

  /**
   * Copy one contiguous root -> node path into another topic.
   *
   * `rows` must be the ordered chain returned by `getPathRowsToNodeTx`; callers
   * should not pass arbitrary or forked message sets. The copy preserves the
   * renderable message content, context summaries, and message-owned timings, but not usage/cost:
   * those remain projected from records associated with the original message
   * ids. It also intentionally does not copy `traceId`: trace links describe
   * the original conversation run, while the duplicated topic starts without
   * trace linkage.
   */
  copyPathRowsTx(
    tx: DbOrTx,
    rows: MessageRow[],
    options: { topicId: string }
  ): { copiedMessageIds: Map<string, string>; copiedActiveNodeId: string } {
    if (rows.length === 0) {
      throw DataApiErrorFactory.invalidOperation('copy message path', 'Source path is empty')
    }

    // The destination topic's virtual root; the path head (first-turn message, whose
    // source parent is the source's excluded virtual root) reparents onto it.
    const destRootId = this.getRootMessageIdTx(tx, options.topicId)

    const copiedMessageIds = new Map<string, string>()
    let copiedActiveNodeId = ''

    for (const sourceMessage of rows) {
      const copiedStats: MessageStats = {
        ...(sourceMessage.stats?.timeFirstTokenMs !== undefined
          ? { timeFirstTokenMs: sourceMessage.stats.timeFirstTokenMs }
          : {}),
        ...(sourceMessage.stats?.timeCompletionMs !== undefined
          ? { timeCompletionMs: sourceMessage.stats.timeCompletionMs }
          : {}),
        ...(sourceMessage.stats?.timeThinkingMs !== undefined
          ? { timeThinkingMs: sourceMessage.stats.timeThinkingMs }
          : {}),
        ...(sourceMessage.stats?.runtimeTiming ? { runtimeTiming: sourceMessage.stats.runtimeTiming } : {})
      }
      let copiedParentId: string
      if (sourceMessage.parentId && copiedMessageIds.has(sourceMessage.parentId)) {
        copiedParentId = copiedMessageIds.get(sourceMessage.parentId)!
      } else {
        // Head of the path: its source parent is the (excluded) source virtual root,
        // so attach to the destination topic's virtual root.
        copiedParentId = destRootId
      }
      // A copied pending row has no stream owner; make it terminal with an explicit diagnostic.
      const status = sourceMessage.status === 'pending' ? 'error' : sourceMessage.status
      const data =
        sourceMessage.status === 'pending'
          ? {
              ...sourceMessage.data,
              parts: attachTerminalSentinelPart(sourceMessage.data?.parts, 'turn.interrupted')
            }
          : sourceMessage.data
      const createdAt = Date.now()
      const [copiedMessage] = tx
        .insert(messageTable)
        .values({
          topicId: options.topicId,
          parentId: copiedParentId,
          role: sourceMessage.role,
          data,
          status,
          siblingsGroupId: 0,
          modelId: sourceMessage.modelId,
          messageSnapshot: sourceMessage.messageSnapshot,
          compactionSummary: sourceMessage.compactionSummary,
          stats: Object.keys(copiedStats).length > 0 ? copiedStats : null,
          createdAt,
          updatedAt: createdAt
        })
        .returning()
        .all()

      copiedMessageIds.set(sourceMessage.id, copiedMessage.id)
      copiedActiveNodeId = copiedMessage.id
    }

    // File refs are NOT re-derived here: the sole caller (TopicService.duplicate)
    // copies the source rows' refs verbatim by source-id map afterwards
    // (role-preserving, so `tool_output` refs ride along) — deriving them here
    // too would collide on the (entry, source, role) unique index.
    return { copiedMessageIds, copiedActiveNodeId }
  }

  /**
   * Read-only path query for branch-aware UI.
   *
   * Returns the conversation path that passes through `nodeId` and
   * retains the selected active path when it contains that node. Otherwise,
   * descends into its subtree to the newest live leaf, or the node itself
   * when it has no live children.
   *
   * Pure read — does not touch `topic.activeNodeId`. Callers that want to
   * persist a navigation result should follow up with `setActiveNode`.
   */
  getPathThrough(topicId: string, nodeId: string): Message[] {
    const db = application.get('DbService').getDb()
    const topic = this.getActiveTopicTx(db, topicId)

    const [node] = db
      .select()
      .from(messageTable)
      .where(and(eq(messageTable.id, nodeId), eq(messageTable.topicId, topicId), isNull(messageTable.deletedAt)))
      .limit(1)
      .all()
    if (!node) {
      throw DataApiErrorFactory.notFound('Message', nodeId)
    }

    if (topic.activeNodeId) {
      const activePathIds = this.getPathIdsToNodeTx(db, topic.activeNodeId, { topicId })
      if (activePathIds.includes(nodeId)) return this.getRowsInOrderTx(db, activePathIds).map(rowToMessage)
    }

    const pathRows = this.getPathRowsToNodeTx(db, this.resolveNewestLeafIdTx(db, topicId, nodeId), { topicId })
    return pathRows.map(rowToMessage)
  }

  /**
   * Leaf with the greatest `created_at` in `nodeId`'s live subtree, or `nodeId`
   * itself when it has no live children.
   */
  private resolveNewestLeafIdTx(tx: DbOrTx, topicId: string, nodeId: string): string {
    const [leaf] = tx.all<{ id: string }>(sql`
      WITH RECURSIVE subtree AS (
        SELECT id, created_at FROM message
          WHERE id = ${nodeId} AND topic_id = ${topicId} AND deleted_at IS NULL
        UNION ALL
        -- Without ANALYZE stats the planner picks message_topic_created_idx and rescans the topic per row;
        -- unary + on topic_id forces message_parent_id_idx, CROSS JOIN pins subtree as the outer loop.
        SELECT m.id, m.created_at FROM subtree s
          CROSS JOIN message m ON m.parent_id = s.id AND +m.topic_id = ${topicId} AND m.deleted_at IS NULL
      )
      SELECT s.id FROM subtree s
      WHERE NOT EXISTS (
        SELECT 1 FROM message c
        WHERE c.parent_id = s.id AND +c.topic_id = ${topicId} AND c.deleted_at IS NULL
      )
      ORDER BY s.created_at DESC
      LIMIT 1
    `)
    return leaf?.id ?? nodeId
  }
}

export const messageService = new MessageService()

registerDataService('MessageService', messageService)

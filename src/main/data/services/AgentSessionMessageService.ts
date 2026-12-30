import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { isDataUIPart, isToolUIPart } from 'ai'
import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  not,
  notInArray,
  or,
  type SQL,
  sql
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { chunk } from 'es-toolkit'
import { v4 as uuidv4, v7 as uuidv7, validate as isUuid } from 'uuid'

import { application } from '@application'
import { isAcceptedToolPart } from '@cherrystudio/agent-runtime'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import {
  agentSessionTable as sessionTable,
  ordinarySessionPurposeFilter,
  visibleConversationFilter
} from '@data/db/schemas/agentSession'
import {
  type AgentSessionContextRow,
  type AgentSessionContextRuntimeKind,
  agentSessionContextTable,
  isManagedScheduleContext
} from '@data/db/schemas/agentSessionContext'
import {
  type AgentSessionMessageRow,
  agentSessionMessagePartTable as sessionMessagePartsTable,
  type CoordinatorInputOptions,
  agentSessionMessageTable as sessionMessagesTable,
  agentSessionToolOutputTable as sessionToolOutputsTable,
  type InsertAgentSessionMessageRow as InsertSessionMessageRow
} from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { assistantWorkTable, assistantAssignmentTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { defaultHandlersFor, type SqliteErrorHandlers, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import {
  resolveAgentSessionRunHistory,
  type RunEditPlan,
  type RunHistoryRow
} from '@data/services/agentSessionRunHistory'
import {
  agentSessionReadModelEffects,
  agentSessionService,
  type CreateAgentSessionInput
} from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { registerDataService } from '@data/services/dataServiceRegistry'
import { timestampToISO } from '@data/services/utils/rowMappers'
import {
  attachErrorPartIfMissing,
  attachTerminalSentinelPart,
  type TerminalSentinelKey
} from '@data/services/utils/terminalSentinel'
import { loggerService } from '@logger'
import { Emitter } from '@main/core/lifecycle'
import { orderAgentTimelineParts } from '@main/utils/agentTimelineOrder'
import { normalizeStoredMessageParts, normalizeStoredMessagePartsWithIds } from '@main/utils/legacyPartNormalizer'
import { projectMessagePartForRenderer, projectMessagePartsForRenderer } from '@main/utils/messageOutputProjection'
import {
  asMessagePartId,
  MessagePartBody,
  type MessagePartEntry,
  type MessagePartId,
  newMessagePartId
} from '@main/utils/MessagePartBody'
import { buildSearchSnippet } from '@main/utils/searchSnippet'
import {
  hasTaskPlanToolPart,
  type LegacyTaskPlanHistoryItem,
  synthesizeLegacyHistoryTaskPlans
} from '@main/utils/taskPlanProjection'
import {
  extractFtsTokens,
  extractMatchTerms,
  extractShortTerms,
  needsLikeFallback,
  toFtsLikePattern,
  toFtsMatchQuery
} from '@main/utils/trigramFtsQuery'
import { AgentSessionCostSnapshotSchema, type AgentSessionCostSnapshot } from '@shared/ai/agentSessionCost'
import {
  AGENT_SESSION_DELIVERY_RECOVERABLE_STATUSES,
  type AgentSessionDeliveryEnvelope,
  type AgentSessionDeliveryError,
  type AgentSessionDeliveryOutcome,
  type AgentSessionDeliveryReplyPolicy,
  type AgentSessionDeliveryStatus,
  type AgentSessionScheduledRun,
  type DeliveryMessagePart,
  type DeliveryPayload
} from '@shared/ai/agentSessionDelivery'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { LocalAgentTurnUsage } from '@shared/ai/localAgentUsage'
import { NativeInteractionInputSchema } from '@shared/ai/nativeInteraction'
import { getSafeProviderErrorMessage } from '@shared/ai/providerError'
import { collectToolOutputMediaRefIds, hasInlineToolMedia } from '@shared/ai/toolMediaRef'
import {
  applyApprovalDecisions,
  type ApprovalDecision,
  isDeferredToolOutput,
  toolResultValue,
  isPersistedToolOutput
} from '@shared/ai/transport'
import { DataApiErrorFactory, isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type {
  AgentSessionMessageEntity,
  AgentSessionMessageReadQuery,
  CreateAgentSessionMessageDto,
  CreateAgentSessionMessagesDto,
  UpdateAgentSessionMessageDto
} from '@shared/data/api/schemas/agentSessionMessages'
import {
  AGENT_SESSION_MESSAGES_DEFAULT_LIMIT,
  AGENT_SESSION_MESSAGES_MAX_LIMIT
} from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { SessionMessageContentSearchItem } from '@shared/data/api/schemas/search'
import type { CursorPaginationResponse } from '@shared/data/api/types'
import type { MessageProvenance } from '@shared/data/types/conversationImport'
import {
  AGENT_SESSION_MESSAGE_SEARCH_ROLES,
  type CherryUIMessage,
  type MessageStatus,
  type CherryMessagePart,
  coerceSearchRole,
  type MessageRuntimeStatsInput,
  type ModelSnapshot,
  withAnsweredModel
} from '@shared/data/types/message'
import {
  createScheduledRunReportPart,
  readCherryMeta,
  SCHEDULED_RUN_REPORT_PART_TYPE,
  ScheduledRunReportPartDataSchema
} from '@shared/data/types/uiParts'
import type { SerializedError } from '@shared/types/error'

import { agentSessionContextService, type RootProjectionCheckpoint } from './AgentSessionContextService'
import { AgentSessionEditError } from './AgentSessionEditError'
import { RuntimeForkAnchorSchema, type RuntimeForkAnchor, type RuntimeForkCheckpoint } from './agentSessionForkContract'
import { sessionMessageOrdering } from './agentSessionMessageOrder'
import {
  advanceAgentSessionHeadTx,
  advanceAgentSessionPositionTx,
  agentSessionDescendantIds,
  type AgentSessionMessageData,
  type AgentSessionMessageRecord,
  agentSessionPathIds,
  readStoredAgentSessionPath,
  attachAgentSessionMessagePartsTx,
  ensureAgentSessionRootTx,
  getAgentSessionHead,
  getVerifiedBranchEntry,
  hydrateAgentSessionMessageDataTx,
  hydrateAgentSessionMessagePartRefsTx,
  hydrateAgentSessionMessageRowsTx,
  isAncestorOnAgentSessionPath,
  orderAgentSessionPath,
  readAgentSessionAncestry,
  readAgentSessionMessagePartIdsTx,
  readAgentSessionPath,
  readBranchCacheToken,
  recordVerifiedBranchAncestors,
  recordVerifiedPosSuffix,
  replaceAgentSessionMessagePartsTx,
  splitAgentSessionMessageData,
  validateAgentSessionParent,
  walkAgentSessionPathOrderChunk,
  writeAgentSessionMessagePartsTx
} from './agentSessionMessageTree'
import { aiUsageRecordService, mergeMessageRuntimeStats } from './AiUsageRecordService'
import { assertNoOpenAssignmentSessionsTx, changesOpenAssignmentHistoryTx } from './assistantAssignmentAnchors'
import { authorizedMaterialWorkTx, coordinatorResultFilePartsTx, hasMaterialFileRefTx } from './assistantMaterials'
import { assertProjectWorkAllowedTx } from './assistantProjects'
import { assistantPublicationService as publications } from './AssistantPublicationService'
import { assistantWorkService } from './AssistantWorkService'
import { coordinatedDeliverySql, coordinatedMessageSql } from './coordinatedMessageVisibility'
import { presentCodexHistory } from './importedCodexText'
import { presentClaudeHistory, presentImportedTools } from './importedHistoryText'
import {
  inspectSessionProvenance,
  isCodexSetupMessageSql,
  messageProvenanceSql,
  setMessageProvenanceTx,
  deleteMessageProvenanceTx,
  deleteMessageProvenancesTx,
  refreshImportedHistoryMessageCountTx
} from './importedSessionHistory'
import { managedCoordinatorAnchorTx } from './managedScheduleContext'
import { personalAssistantService } from './PersonalAssistantService'
import { isAssistantActivityTransition, isConversationActivityRole } from './utils/activityTime'
import { type SearchFetchContext, searchWithCursor } from './utils/ftsSearch'
import { asNumericKey, decodeListCursor, encodeCursor, keysetOrdering } from './utils/keysetCursor'

export type ExpectedAgent = string | { id: string; updatedAt: string; model: string | null; type: string }

type MessageWriteReferences = Pick<AgentSessionMessageRow, 'sessionId' | 'parentId' | 'modelId' | 'contextId'>

function missingReferenceDetails(sessionId: string, resource: string, id: string) {
  return {
    i18nKey: 'turn.persist_failed',
    detailI18nKey: 'turn.persist_missing_reference',
    detailI18nValues: { resource, id, sessionId }
  }
}

type SessionMessageRow = AgentSessionMessageRow & { provenance?: MessageProvenance | null }

const logger = loggerService.withContext('AgentSessionMessageService')

type SessionMessage = AgentSessionMessageRecord & { provenance?: MessageProvenance | null }
const SQLITE_INARRAY_CHUNK = 500
// A ranked tool search runs synchronously on Main. Cap evidence scanning at 20 pages per requested
// result; raise this only if relevance telemetry shows valid Sessions routinely beyond the ceiling.
const RANKED_SESSION_SEARCH_SCAN_MULTIPLIER = 20
// SQLite's default expression-depth ceiling is 1,000. Keep pure-LIKE fallback comfortably below it.
const RANKED_SESSION_SEARCH_MAX_FALLBACK_TERMS = 128
const LEGACY_INCREMENTAL_TASK_TOOL_NAMES = ['TaskCreate', 'TaskUpdate', 'TaskList'] as const
const LEGACY_INCREMENTAL_TASK_DYNAMIC_NAMES = LEGACY_INCREMENTAL_TASK_TOOL_NAMES.flatMap((name) => [
  name,
  `ACP: ${name}`
])
const LEGACY_INCREMENTAL_TASK_STATIC_TYPES = LEGACY_INCREMENTAL_TASK_DYNAMIC_NAMES.map((name) => `tool-${name}`)

const isIncrementalTaskPlanPart = (part: CherryMessagePart): boolean => hasTaskPlanToolPart([part]).hasIncrementalLedger

function mapRunHistoryRow(row: {
  id: string
  parentId: string | null
  role: string
  status: string
  replyId: string | null
  pos: number | null
  contextId: string | null
  inputContextId: string | null
  nativeInputId: string | null
  hasDelivery: number
  nativePlaced: number | null
  locallyHandled: number | null
  importedHistory: number | null
}): RunHistoryRow {
  return {
    id: row.id,
    parentId: row.parentId,
    role: row.role,
    status: row.status,
    replyId: row.replyId,
    pos: row.pos,
    contextId: row.contextId,
    inputContextId: row.inputContextId,
    nativeInputId: row.nativeInputId,
    delivery: row.hasDelivery ? true : null,
    data: {
      nativePlaced: row.nativePlaced ? true : undefined,
      locallyHandled: row.locallyHandled ? true : undefined,
      importedHistory: row.importedHistory ? true : undefined
    }
  }
}

function runHistoryRowColumns() {
  return {
    id: sessionMessagesTable.id,
    parentId: sessionMessagesTable.parentId,
    role: sessionMessagesTable.role,
    status: sessionMessagesTable.status,
    replyId: sessionMessagesTable.replyId,
    pos: sessionMessagesTable.pos,
    contextId: sessionMessagesTable.contextId,
    inputContextId: sessionMessagesTable.inputContextId,
    nativeInputId: sessionMessagesTable.nativeInputId,
    hasDelivery: sql<number>`CASE WHEN ${sessionMessagesTable.delivery} IS NOT NULL THEN 1 ELSE 0 END`,
    nativePlaced: sql<number | null>`json_extract(${sessionMessagesTable.data}, '$.nativePlaced')`,
    locallyHandled: sql<number | null>`json_extract(${sessionMessagesTable.data}, '$.locallyHandled')`,
    importedHistory: sql<number | null>`json_extract(${sessionMessagesTable.data}, '$.importedHistory')`
  }
}

function isUnplacedRunInputCandidate(row: RunHistoryRow): boolean {
  return (
    row.role === 'user' &&
    row.pos === null &&
    !row.data.nativePlaced &&
    !row.data.locallyHandled &&
    !row.data.importedHistory &&
    (row.inputContextId !== null || row.nativeInputId !== null)
  )
}

function buildRunHistoryCheckpoints(
  ordered: readonly RunHistoryRow[],
  branchContext: AgentSessionContextRow | undefined,
  checkpointEntries: ReadonlyArray<{
    contextId: string
    messageId: string
    checkpoint: unknown
    contextStatus: string
  }>
) {
  const checkpointByPair = new Map<string, unknown>()
  const statusByContext = new Map<string, string>()
  for (const entry of checkpointEntries) {
    checkpointByPair.set(`${entry.contextId}:${entry.messageId}`, entry.checkpoint)
    statusByContext.set(entry.contextId, entry.contextStatus)
  }
  const checkpoints = new Map<string, unknown>()
  const settledCheckpointIds = new Set<string>()
  for (const row of ordered) {
    const branchCp =
      branchContext && statusByContext.get(branchContext.id) === 'active'
        ? checkpointByPair.get(`${branchContext.id}:${row.id}`)
        : undefined
    if (branchCp !== undefined) {
      checkpoints.set(row.id, branchCp)
    } else if (row.contextId) {
      const cp = checkpointByPair.get(`${row.contextId}:${row.id}`)
      if (cp !== undefined) {
        if (statusByContext.get(row.contextId) === 'active') checkpoints.set(row.id, cp)
        else if (statusByContext.get(row.contextId) === 'reclaimable') settledCheckpointIds.add(row.id)
      }
    }
  }
  return { checkpoints, settledCheckpointIds }
}

function compareCreatedIdAsc(a: { createdAt: number; id: string }, b: { createdAt: number; id: string }): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

const MESSAGE_CURSOR_CONFIG = {
  fieldMessage: 'must be a valid message cursor',
  errorMessage: 'Invalid message cursor'
}

export interface AgentSessionMessageRangeMetadata {
  readonly createdAt: string
  readonly entityJsonBytes: number
  readonly id: string
  readonly sessionId: string
}

export interface AgentSessionInlineToolMediaTarget {
  readonly id: string
  readonly sessionId: string
}

export interface AgentSessionInlineToolMediaBatch {
  readonly targets: AgentSessionInlineToolMediaTarget[]
  readonly nextCursor: string | null
  readonly scanned: number
}

function canRepairAfterCrash(nativeKinds: readonly AgentSessionContextRuntimeKind[] = []): SQL {
  const retainedKinds = nativeKinds.length
    ? sql`AND c.runtime_kind NOT IN (${sql.join(
        nativeKinds.map((kind) => sql`${kind}`),
        sql`, `
      )})`
    : sql``
  return sql`NOT EXISTS (
    WITH RECURSIVE linked(context_id) AS (
      SELECT u.input_context_id FROM agent_session_message AS u
      WHERE u.session_id = ${sessionMessagesTable.sessionId} AND u.reply_id = ${sessionMessagesTable.id}
        AND u.input_context_id IS NOT NULL
    ), input_path(id, parent_id, role, context_id) AS (
      SELECT ${sessionMessagesTable.id}, ${sessionMessagesTable.parentId}, ${sessionMessagesTable.role}, ${sessionMessagesTable.inputContextId}
      WHERE NOT EXISTS (SELECT 1 FROM linked)
      UNION
      SELECT p.id, p.parent_id, p.role, p.input_context_id FROM input_path JOIN agent_session_message AS p ON p.id = input_path.parent_id
      WHERE input_path.role != 'user' AND p.session_id = ${sessionMessagesTable.sessionId}
    ), owners(context_id) AS (
      SELECT context_id FROM linked
      UNION ALL SELECT context_id FROM input_path WHERE context_id IS NOT NULL
    )
    SELECT 1 FROM owners JOIN agent_session_context AS c ON c.id = owners.context_id
      WHERE c.session_id = ${sessionMessagesTable.sessionId} ${retainedKinds}
  )`
}

function storedToolOutput(partId?: string): SQL {
  const p = sessionMessagePartsTable
  const t = sessionToolOutputsTable
  const owner = partId
    ? and(eq(p.messageId, t.messageId), eq(p.id, partId))
    : and(
        eq(p.messageId, t.messageId),
        sql`((${t.partId} != '' AND ${p.id} = ${t.partId}) OR (${t.partId} = '' AND json_extract(${p.payload}, '$.toolCallId') = ${t.toolCallId}))`
      )
  return sql`case when exists (
    select 1 from ${p} where ${owner}
      and json_extract(${p.payload}, '$.toolCallId') = ${t.toolCallId}
      and json_extract(${p.payload}, '$.output.archivedProviderMetadata')
  ) then ${t.output} -> '$.output' else ${t.output} end`
}

/** SQL predicate: serialized tool content still carries an inline tool-media block. */
function hasInlineToolMediaSql(column: SQL): SQL {
  return sql`(
    (
      (instr(${column}, '"type":"image"') > 0
        OR instr(${column}, '"type":"audio"') > 0
        OR instr(${column}, '"type":"video"') > 0)
      AND instr(${column}, '"data":"') > 0
    )
    OR (instr(${column}, '"type":"resource"') > 0 AND instr(${column}, '"blob":"') > 0)
  )`
}

function agentSessionMessageEntityJsonBytes(): SQL<number> {
  return sql<number>`length(cast(json_object(
    'id', ${sessionMessagesTable.id},
    'sessionId', ${sessionMessagesTable.sessionId},
    'role', ${sessionMessagesTable.role},
    'data', json_set(
      json_remove(json(${sessionMessagesTable.data}), '$.runtimeAnchor', '$.nativeSessionId', '$.deliveryReplyAnchor', '$.locallyHandled', '$.nativePlaced', '$.paReminder'),
      '$.parts',
      json((
        select json_group_array(json(ordered.payload)) from (
          select payload from agent_session_message_part
          where message_id = ${sessionMessagesTable.id} order by seq
        ) as ordered
      ))
    ),
    'searchableText', ${sessionMessagesTable.searchableText},
    'status', ${sessionMessagesTable.status},
    'modelId', ${sessionMessagesTable.modelId},
    'messageSnapshot', json(${sessionMessagesTable.messageSnapshot}),
    'stats', json(${sessionMessagesTable.stats}),
    'pos', ${sessionMessagesTable.pos},
    'replyId', ${sessionMessagesTable.replyId},
    'delivery', json(case
      when ${sessionMessagesTable.delivery} is not null and ${sessionMessagesTable.deliveryStatus} is not null
      then json_set(
        json(${sessionMessagesTable.delivery}),
        '$.status', ${sessionMessagesTable.deliveryStatus},
        '$.inReplyTo', ${sessionMessagesTable.deliveryInReplyTo},
        '$.turnRef', ${sessionMessagesTable.deliveryTurnRef}
      )
      else null
    end),
    'createdAt', strftime('%Y-%m-%dT%H:%M:%fZ', ${sessionMessagesTable.createdAt} / 1000.0, 'unixepoch'),
    'updatedAt', strftime('%Y-%m-%dT%H:%M:%fZ', ${sessionMessagesTable.updatedAt} / 1000.0, 'unixepoch')
  ) as blob)) + coalesce((
    select sum(
      case json_extract(part.payload, '$.state')
        when 'output-available' then case
          when json_extract(part.payload, '$.output.archivedProviderMetadata') then
            length(cast(json_set(part.payload, '$.output', t.output -> '$.output',
              '$.resultProviderMetadata', t.output -> '$.resultProviderMetadata') as blob)) - length(cast(json(part.payload) as blob))
          else length(cast(json(t.output) as blob)) - length(cast(json_extract(part.payload, '$.output') as blob))
        end
        when 'output-error' then
          length(cast(case
            when json_type(t.output, '$.resultProviderMetadata') is null then
              json_set(json_remove(part.payload, '$.resultProviderMetadata'), '$.errorText', json_extract(t.output, '$.content[0].text'))
            else json_set(part.payload, '$.errorText', json_extract(t.output, '$.content[0].text'),
              '$.resultProviderMetadata', json_extract(t.output, '$.resultProviderMetadata'))
          end as blob)) - length(cast(json(part.payload) as blob))
      end
    )
    from agent_session_tool_output as t
    join agent_session_message_part as part on part.message_id = t.message_id
    where t.message_id = ${sessionMessagesTable.id}
      and (
        (t.part_id != '' and part.id = t.part_id)
        or (t.part_id = '' and json_extract(part.payload, '$.toolCallId') = t.tool_call_id)
      )
  ), 0)`
}

type SessionMessageSearchRow = {
  rowId: string
  sessionId: string
  sessionName: string
  agentId: string | null
  agentName: string | null
  role: string
  searchableText: string
  createdAt: number
}

type SessionMessageContentSearchInput = {
  q: string
  cursor?: string
  limit?: number
  createdAtFrom?: string
  sessionId?: string
}

export type SessionSearchScope = { workspaceId?: string; sessionId?: string; workerHead?: string; eligible?: SQL }

type RankedSessionMessageSearchInput = {
  scope?: SessionSearchScope
  q: string
  limit?: number
  agentId?: string
  addressableOnly?: boolean
}

type HistoryVisibility = 'desktop' | 'external'

function searchVisibilitySql() {
  return and(
    visibleConversationFilter,
    isNull(sessionTable.deletedAt),
    sql`json_extract(sm.data, '$.stagedFollowup') IS NULL`,
    not(coordinatedMessageSql(sql`sm.data`, sql`sm.delivery`, sql`sm.parent_id`, sql`sm.role`))
  )
}

function historyVisibilitySql(visibility: HistoryVisibility | undefined) {
  if (visibility === 'external') return not(coordinatedMessageSql())
  if (visibility === 'desktop')
    return or(
      not(coordinatedMessageSql()),
      and(
        eq(sessionMessagesTable.role, 'user'),
        coordinatedDeliverySql(sessionMessagesTable.delivery),
        isNull(sessionMessagesTable.deliveryInReplyTo)
      )
    )
  return undefined
}

function withoutCoordinatedRouting(entity: AgentSessionMessageEntity, visibility?: HistoryVisibility) {
  if (!visibility || !entity.delivery?.coordinated) return entity
  return { ...entity, delivery: null }
}

type ListSessionMessagesOptions = {
  /** Main-verified branch, independent of which messages the caller may see. */
  branchHead?: string
  visibility?: HistoryVisibility
  cursor?: string
  limit?: number
  messageId?: string
  deferToolOutputs?: boolean
}

type SaveAgentSessionMessageDto = CreateAgentSessionMessageDto & {
  delivery?: AgentSessionDeliveryEnvelope
  deliveryStatus?: AgentSessionDeliveryStatus
  deliveryTurnRef?: string | null
  deliveryInReplyTo?: string | null
  deliverySenderSessionId?: string | null
}

type SaveAgentSessionMessageBaseParams = {
  sessionId: string
  parentId?: string
  contextId?: string
  managedScheduleRunId?: string
  stageFollowup?: true
  coordinatorInput?: CoordinatorInputOptions
  deliveryReplyAnchor?: string
  runtimeAnchor?: unknown
  nativeThreadId?: string
  runtimeStats?: MessageRuntimeStatsInput
  unchangedToolCallIds?: ReadonlySet<string>
  localSessionCost?: AgentSessionCostSnapshot
  localTurnUsage?: LocalAgentTurnUsage
  nativeContextId?: string
  /** The real model a routed (Cherry Cloud Auto) turn answered on; recorded in the saved snapshot. */
  answeredModel?: ModelSnapshot
}

type SaveAgentSessionMessageParams = SaveAgentSessionMessageBaseParams &
  (
    | {
        /** Authoritative part identities and payloads; cannot be combined with `message.data.parts`. */
        partBody: MessagePartBody
        partIds?: never
        positions?: never
        message: Omit<SaveAgentSessionMessageDto, 'data'> & {
          data: Omit<SaveAgentSessionMessageDto['data'], 'parts'> & { parts?: never }
        }
      }
    | {
        partBody?: undefined
        /** Stored part identities parallel to `message.data.parts`; unchanged parts are not rewritten. */
        partIds?: readonly string[]
        positions?: ReadonlyMap<string, number>
        message: SaveAgentSessionMessageDto
      }
  )

function mapSessionMessageSearchRow(row: SessionMessageSearchRow, snippet: string): SessionMessageContentSearchItem {
  return {
    messageId: row.rowId,
    sessionId: row.sessionId,
    sessionName: row.sessionName,
    agentId: row.agentId ?? undefined,
    agentName: row.agentName ?? undefined,
    role: coerceSearchRole(row.role, AGENT_SESSION_MESSAGE_SEARCH_ROLES),
    snippet,
    createdAt: timestampToISO(Number(row.createdAt))
  }
}

export const AGENT_SESSION_DELIVERY_ERROR_CODES = {
  SENDER_FORBIDDEN: 'SENDER_FORBIDDEN',
  SESSION_TOOL_FORBIDDEN: 'SESSION_TOOL_FORBIDDEN',
  TARGET_AGENT_DELETED: 'TARGET_AGENT_DELETED',
  TARGET_SESSION_NOT_FOUND: 'TARGET_SESSION_NOT_FOUND',
  TARGET_SESSION_ORPHANED: 'TARGET_SESSION_ORPHANED',
  TARGET_UNAVAILABLE: 'TARGET_UNAVAILABLE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  TURN_START_INTERRUPTED: 'TURN_START_INTERRUPTED',
  DELIVERY_TURN_DELETED: 'DELIVERY_TURN_DELETED',
  CANCELLED: 'CANCELLED',
  TARGET_SESSION_DELETED: 'TARGET_SESSION_DELETED',
  CALLER_SESSION_DELETED: 'CALLER_SESSION_DELETED'
} as const

export type AgentSessionDeliveryErrorCode =
  (typeof AGENT_SESSION_DELIVERY_ERROR_CODES)[keyof typeof AGENT_SESSION_DELIVERY_ERROR_CODES]

export class AgentSessionDeliveryRoutingError extends Error {
  constructor(
    readonly code: AgentSessionDeliveryErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'AgentSessionDeliveryRoutingError'
  }
}

type SaveAgentSessionMessageOptions = {
  projection?: RootProjectionCheckpoint
} & ({ db: DbOrTx; publishDataChange?: never } | { db?: undefined; publishDataChange?: boolean })

type SavedAgentSessionMessage = {
  managedSchedule?: boolean
  entity: AgentSessionMessageEntity
  dataChange: 'membership' | 'projection'
  activityTimestamp: number | null
}

function isArchivedProviderMetadataEnvelope(
  storedOutput: unknown,
  partPayload?: CherryMessagePart
): storedOutput is { output: unknown; resultProviderMetadata?: unknown } {
  if (
    partPayload !== undefined &&
    isToolUIPart(partPayload) &&
    partPayload.state === 'output-available' &&
    isDeferredToolOutput(partPayload.output) &&
    !partPayload.output.archivedProviderMetadata
  ) {
    return false
  }
  return (
    typeof storedOutput === 'object' &&
    storedOutput !== null &&
    !Array.isArray(storedOutput) &&
    'output' in storedOutput &&
    'resultProviderMetadata' in storedOutput
  )
}

function unwrapArchivedToolOutput(storedOutput: unknown, partPayload?: CherryMessagePart): unknown {
  return isArchivedProviderMetadataEnvelope(storedOutput, partPayload) ? storedOutput.output : storedOutput
}

// A desktop edit may drop attachments, but cannot grant new material to a later revision of this work.
function preservesHandoffTx(tx: DbOrTx, existing: SessionMessage, parts: readonly CherryMessagePart[]): boolean {
  let next = 0
  for (const original of existing.data.parts ?? []) {
    if (!isDeepStrictEqual(original, parts[next])) {
      if (original.type === 'file') continue
      return false
    }
    if (original.type === 'file') {
      const meta = readCherryMeta(original)
      if (!meta?.fileEntryId || !hasMaterialFileRefTx(tx, existing.id, meta.fileEntryId)) return false
      if (meta.workingFileEntryId && !hasMaterialFileRefTx(tx, existing.id, meta.workingFileEntryId)) return false
    }
    next++
  }
  return next === parts.length
}

function replaceAgentSessionMessageFileRefsTx(
  tx: DbOrTx,
  messageId: string,
  data: AgentSessionMessageEntity['data'],
  retainCurrentRefs = false
): void {
  if (!retainCurrentRefs)
    tx.delete(agentSessionMessageFileRefTable).where(eq(agentSessionMessageFileRefTable.sourceId, messageId)).run()

  const stored = tx
    .select({
      snapshot: sessionMessagesTable.messageSnapshot,
      artifacts: sessionMessagesTable.data
    })
    .from(sessionMessagesTable)
    .where(eq(sessionMessagesTable.id, messageId))
    .get()
  const snapshot = stored?.snapshot
  const parts = data.parts ?? []
  const attachmentIds = new Set(
    parts
      .filter((part) => part.type === 'file')
      .flatMap((part) => [readCherryMeta(part)?.fileEntryId, readCherryMeta(part)?.workingFileEntryId])
      .filter((id): id is string => Boolean(id))
  )
  for (const artifact of stored?.artifacts.coordinatorArtifacts ?? []) attachmentIds.add(artifact.fileEntryId)
  const partsByToolCallId = new Map<string, CherryMessagePart>()
  for (const part of parts) {
    if (isToolUIPart(part) && !partsByToolCallId.has(part.toolCallId)) partsByToolCallId.set(part.toolCallId, part)
  }
  const toolOutputRows = tx
    .select({ toolCallId: sessionToolOutputsTable.toolCallId, output: sessionToolOutputsTable.output })
    .from(sessionToolOutputsTable)
    .where(eq(sessionToolOutputsTable.messageId, messageId))
    .all()
  const toolOutputIds = new Set([
    ...parts
      .filter(
        (part): part is Extract<CherryMessagePart, { state: 'output-available' }> =>
          isToolUIPart(part) && part.state === 'output-available'
      )
      .flatMap((part) => collectToolOutputMediaRefIds(part.output)),
    ...toolOutputRows.flatMap((row) =>
      collectToolOutputMediaRefIds(unwrapArchivedToolOutput(row.output, partsByToolCallId.get(row.toolCallId)))
    )
  ])
  const ids = [...new Set([...attachmentIds, ...toolOutputIds])]
  if (snapshot?.avatarFileId && !ids.includes(snapshot.avatarFileId)) ids.push(snapshot.avatarFileId)
  if (ids.length === 0) return

  const existingIds = new Set<string>()
  for (let index = 0; index < ids.length; index += SQLITE_INARRAY_CHUNK) {
    const rows = tx
      .select({ id: fileEntryTable.id })
      .from(fileEntryTable)
      .where(inArray(fileEntryTable.id, ids.slice(index, index + SQLITE_INARRAY_CHUNK)))
      .all()
    rows.forEach((row) => existingIds.add(row.id))
  }

  const now = Date.now()
  const rows = ids
    .filter((fileEntryId) => existingIds.has(fileEntryId))
    .flatMap((fileEntryId) => [
      ...(attachmentIds.has(fileEntryId)
        ? [{ fileEntryId, sourceId: messageId, role: 'attachment' as const, createdAt: now, updatedAt: now }]
        : []),
      ...(toolOutputIds.has(fileEntryId)
        ? [{ fileEntryId, sourceId: messageId, role: 'tool_output' as const, createdAt: now, updatedAt: now }]
        : []),
      ...(fileEntryId === snapshot?.avatarFileId
        ? [{ fileEntryId, sourceId: messageId, role: 'author_avatar' as const, createdAt: now, updatedAt: now }]
        : [])
    ])

  if (retainCurrentRefs && [...attachmentIds].some((id) => !existingIds.has(id))) {
    throw new AgentSessionEditError('attachment_unavailable')
  }
  if (existingIds.size !== ids.length) {
    logger.warn('Dropped agent-session message file refs without matching file_entry', {
      messageId,
      dropped: ids.length - existingIds.size,
      total: ids.length
    })
  }

  for (let index = 0; index < rows.length; index += SQLITE_INARRAY_CHUNK) {
    const insert = tx.insert(agentSessionMessageFileRefTable).values(rows.slice(index, index + SQLITE_INARRAY_CHUNK))
    if (retainCurrentRefs) insert.onConflictDoNothing().run()
    else insert.run()
  }
}

/** Every completion, including a deleted target's reply, keeps the request's privacy boundary. */
function completionEnvelope(
  request: AgentSessionDeliveryEnvelope,
  terminal: Pick<AgentSessionDeliveryEnvelope, 'sourceMessageId' | 'outcome' | 'error' | 'statusAt'>
): AgentSessionDeliveryEnvelope {
  return {
    version: 1,
    ...(request.coordinated && { coordinated: true }),
    sender: request.receiver,
    receiver: request.sender,
    senderSnapshot: request.receiverSnapshot,
    receiverSnapshot: request.senderSnapshot,
    replyPolicy: 'none',
    ...terminal,
    ...(request.coordinated &&
      terminal.error && {
        error:
          terminal.error.code === 'CANCELLED'
            ? { code: 'CANCELLED', message: 'Coordinated work was cancelled.' }
            : { code: 'TARGET_EXECUTION_FAILED', message: 'Coordinated work could not be completed.' }
      })
  }
}

function terminalResultData(
  message: SessionMessage | null,
  outcome: AgentSessionDeliveryOutcome,
  error?: AgentSessionDeliveryError | null
): AgentSessionMessageEntity['data'] {
  const parts = (message?.data.parts ?? []).flatMap((part): CherryMessagePart[] => {
    if (part.type === 'text') return [{ type: 'text', text: part.text }]
    // oxlint-disable-next-line no-restricted-globals -- Fork once: detach this file part and nested metadata before the destination owns it.
    if (part.type === 'file' && readCherryMeta(part)?.fileEntryId) return [structuredClone(part)]
    return []
  })
  if (error?.message) parts.push({ type: 'text', text: error.message })
  if (parts.length > 0) return { parts }

  const text =
    error?.message ??
    (outcome === 'success'
      ? 'Session completed without a text response.'
      : outcome === 'interrupted'
        ? 'Session was interrupted before producing a result.'
        : 'Session failed without a text response.')
  return { parts: [{ type: 'text', text }] }
}

function coordinatedTerminalResultData(
  tx: DbOrTx,
  request: SessionMessage,
  assistant: SessionMessage,
  outcome: AgentSessionDeliveryOutcome
): AgentSessionMessageEntity['data'] {
  if (
    outcome !== 'success' ||
    assistant.status !== 'success' ||
    request.replyId !== assistant.id ||
    !authorizedMaterialWorkTx(tx, request.id)
  )
    return terminalResultData(null, outcome)

  const body = assistant.data.parts ?? []
  const finalStep = body.findLastIndex((part) => isToolUIPart(part) || part.type === 'step-start')
  const text = body
    .slice(finalStep + 1)
    .flatMap((part): CherryMessagePart[] =>
      part.type === 'text' && part.text.trim() ? [{ type: 'text', text: part.text }] : []
    )
  const parts = [...text, ...coordinatorResultFilePartsTx(tx, request.id)]
  return parts.length ? { parts } : terminalResultData(null, outcome)
}

// These facts belong to the original source. Imported and copied messages must not inherit them.
function stripAssistantMetadata(data: AgentSessionMessageRow['data']) {
  delete data.paInput
  delete data.paReminder
  delete data.retiredWorkOutcome
  delete data.paCorrected
  delete data.coordinatorArtifacts
}

function retainAssistantMetadata(data: AgentSessionMessageRow['data'], stored: AgentSessionMessageRow['data']) {
  if (stored.paInput) data.paInput = stored.paInput
  if (stored.paReminder !== undefined) data.paReminder = stored.paReminder
  if (stored.retiredWorkOutcome) data.retiredWorkOutcome = stored.retiredWorkOutcome
  if (stored.paCorrected) data.paCorrected = true
  if (stored.coordinatorArtifacts) data.coordinatorArtifacts = stored.coordinatorArtifacts
}

function publicMessageData(data: AgentSessionMessageData): AgentSessionMessageEntity['data'] {
  const result = { ...data } as Record<string, unknown>
  delete result.runtimeAnchor
  delete result.nativeSessionId
  delete result.runtimeResumeToken
  delete result.runtimeHistoryOnly
  delete result.deliveryReplyAnchor
  delete result.nativePlaced
  delete result.locallyHandled
  delete result.stagedFollowup
  stripAssistantMetadata(result)
  delete result.coordinatorInput
  delete result.managedScheduleRunId
  delete result.coordinatedWork
  delete result.paScheduleWake
  return result
}

type OffloadedToolOutput = {
  toolCallId: string
  partId: string
  serialized: string
}

type AcceptedToolPart = { messageId: string; partId: string; projected: CherryMessagePart; serialized: string }

function archiveKey(toolCallId: string, partId: string): string {
  return `${toolCallId}\0${partId}`
}

function extractMessageToolOutputs(
  sessionId: string,
  messageId: string,
  body: MessagePartBody,
  acceptedParts: WeakMap<object, AcceptedToolPart>,
  unchangedToolCallIds?: ReadonlySet<string>
): {
  storedBody: MessagePartBody
  offloaded: OffloadedToolOutput[]
  retainedArchiveKeys: Set<string>
  hasDeferredInput: boolean
} {
  const retainedArchiveKeys = new Set<string>()
  const offloaded: OffloadedToolOutput[] = []
  let hasDeferredInput = false
  if (!body.size) return { storedBody: body, offloaded, retainedArchiveKeys, hasDeferredInput }

  const topicId = `agent-session:${sessionId}`
  let changed = false
  const storedBody = body.mapParts((part, partId) => {
    if (!isToolUIPart(part) || (part.state !== 'output-available' && part.state !== 'output-error')) return part
    const result = toolResultValue(part)
    if (isDeferredToolOutput(result)) {
      retainedArchiveKeys.add(archiveKey(part.toolCallId, result.$deferredToolResult.partId ?? ''))
      if (!result.$deferredToolResult.partId) retainedArchiveKeys.add(archiveKey(part.toolCallId, partId))
      hasDeferredInput = true
      return part
    }
    if (isPersistedToolOutput(result) && !part.resultProviderMetadata) return part
    const cached = isAcceptedToolPart(part) ? acceptedParts.get(part) : undefined
    const cacheHit = cached?.messageId === messageId && cached?.partId === partId
    let serialized = cacheHit ? cached.serialized : (JSON.stringify(result) ?? 'null')
    const projected = cacheHit
      ? cached.projected
      : projectMessagePartForRenderer(part, topicId, messageId, serialized, partId)
    if (
      projected === part ||
      !isToolUIPart(projected) ||
      (projected.state !== 'output-available' && projected.state !== 'output-error') ||
      !isDeferredToolOutput(toolResultValue(projected))
    )
      return part
    if (
      isPersistedToolOutput(result) &&
      !(
        projected.state === 'output-available' &&
        isDeferredToolOutput(projected.output) &&
        projected.output.archivedProviderMetadata
      )
    )
      return part
    retainedArchiveKeys.add(archiveKey(part.toolCallId, partId))
    if (
      !cacheHit &&
      projected.state === 'output-available' &&
      isDeferredToolOutput(projected.output) &&
      projected.output.archivedProviderMetadata
    ) {
      serialized = JSON.stringify({ output: result ?? null, resultProviderMetadata: part.resultProviderMetadata })
    }
    if (isAcceptedToolPart(part)) acceptedParts.set(part, { messageId, partId, projected, serialized })
    if (!isAcceptedToolPart(part) || !unchangedToolCallIds?.has(part.toolCallId))
      offloaded.push({
        toolCallId: part.toolCallId,
        partId,
        serialized
      })
    changed = true
    return projected
  })

  return {
    storedBody: changed ? storedBody : body,
    offloaded,
    retainedArchiveKeys,
    hasDeferredInput
  }
}

function syncMessageToolOutputsTx(
  tx: DbOrTx,
  sessionId: string,
  messageId: string,
  offloaded: readonly OffloadedToolOutput[],
  retainedArchiveKeys: ReadonlySet<string>,
  hasExistingMessage: boolean,
  timestampMs: number
): void {
  for (const item of offloaded) {
    tx.insert(sessionToolOutputsTable)
      .values({
        messageId,
        toolCallId: item.toolCallId,
        partId: item.partId,
        sessionId,
        output: sql`${item.serialized}`,
        createdAt: timestampMs,
        updatedAt: timestampMs
      })
      .onConflictDoUpdate({
        target: [sessionToolOutputsTable.messageId, sessionToolOutputsTable.toolCallId, sessionToolOutputsTable.partId],
        set: {
          sessionId,
          output: sql`excluded.output`,
          updatedAt: timestampMs
        },
        setWhere: sql`${sessionToolOutputsTable.output} IS NOT excluded.output`
      })
      .run()
  }

  if (!hasExistingMessage) return
  const existingRows = tx
    .select({ toolCallId: sessionToolOutputsTable.toolCallId, partId: sessionToolOutputsTable.partId })
    .from(sessionToolOutputsTable)
    .where(eq(sessionToolOutputsTable.messageId, messageId))
    .all()
  for (const row of existingRows) {
    if (retainedArchiveKeys.has(archiveKey(row.toolCallId, row.partId))) continue
    tx.delete(sessionToolOutputsTable)
      .where(
        and(
          eq(sessionToolOutputsTable.messageId, messageId),
          eq(sessionToolOutputsTable.toolCallId, row.toolCallId),
          eq(sessionToolOutputsTable.partId, row.partId)
        )
      )
      .run()
  }
}

const editVersion: unique symbol = Symbol('agent-session-edit-version')

export class AgentSessionMessageService {
  private readonly branchSelected = new Emitter<{ sessionId: string; head: string }>()
  readonly onBranchSelected = this.branchSelected.event

  private readonly acceptedToolParts = new WeakMap<object, AcceptedToolPart>()

  private extractMessageToolOutputs(
    sessionId: string,
    messageId: string,
    body: MessagePartBody,
    unchangedToolCallIds?: ReadonlySet<string>
  ) {
    return extractMessageToolOutputs(sessionId, messageId, body, this.acceptedToolParts, unchangedToolCallIds)
  }

  saveRunCheckpoint(sessionId: string, runId: string, anchor: RuntimeForkAnchor): void {
    const parsed = RuntimeForkAnchorSchema.parse(anchor)
    const value = JSON.stringify(parsed)
    const changed = application.get('DbService').withWriteTx((tx) => {
      const row = tx
        .select({
          id: sessionMessagesTable.id,
          role: sessionMessagesTable.role,
          status: sessionMessagesTable.status,
          contextId: sessionMessagesTable.contextId
        })
        .from(sessionMessagesTable)
        .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.id, runId)))
        .get()
      if (!row || row.role !== 'assistant' || row.status !== 'success') return false
      const contextId =
        row.contextId ?? agentSessionContextService.resolveBranchContextTx(tx, sessionId, runId).branchContext?.row.id
      if (!contextId) return false
      const existing = agentSessionContextService.readCheckpointTx(tx, contextId, runId)
      if (JSON.stringify(existing) === value) return false
      agentSessionContextService.saveCheckpointTx(tx, contextId, runId, parsed)
      if (!row.contextId) {
        tx.update(sessionMessagesTable)
          .set({ contextId })
          .where(and(eq(sessionMessagesTable.id, runId), isNull(sessionMessagesTable.contextId)))
          .run()
      }
      return true
    })
    if (changed)
      notifyDataApiDataChange([
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'projection',
          routeParams: { sessionId },
          entityIds: [runId]
        }
      ])
  }

  readWorkspaceRelocationHistory(workspaceId: string) {
    return application
      .get('DbService')
      .getDb()
      .select({
        messageId: sessionMessagesTable.id,
        sessionId: sessionTable.id,
        runtime: agentTable.type,
        role: sessionMessagesTable.role,
        status: sessionMessagesTable.status,
        userText: sql<
          string | null
        >`case when ${sessionMessagesTable.role} = 'user' then ${sessionMessagesTable.searchableText} end`,
        contextId: sessionMessagesTable.contextId,
        resumeToken: sql<
          string | null
        >`case when ${agentSessionContextTable.status} = 'active' then ${agentSessionContextTable.nativeThreadId} end`,
        checkpoint: sql<
          string | null
        >`(SELECT json_extract(c.checkpoint, '$.checkpoint') FROM agent_session_context_checkpoint c WHERE c.context_id = ${sessionMessagesTable.contextId} AND c.message_id = ${sessionMessagesTable.id})`
      })
      .from(sessionTable)
      .leftJoin(
        sessionMessagesTable,
        and(eq(sessionTable.id, sessionMessagesTable.sessionId), ne(sessionMessagesTable.role, 'root'))
      )
      .leftJoin(agentSessionContextTable, eq(agentSessionContextTable.id, sessionMessagesTable.contextId))
      .leftJoin(agentTable, eq(agentTable.id, sessionTable.agentId))
      .where(eq(sessionTable.workspaceId, workspaceId))
      .all()
  }

  relocateCheckpointsTx(
    tx: DbOrTx,
    workspaceId: string,
    checkpoints: readonly { messageId: string; checkpoint: RuntimeForkCheckpoint }[]
  ): void {
    for (const { messageId, checkpoint } of checkpoints) {
      const row = tx
        .select({
          id: sessionMessagesTable.id,
          contextId: sessionMessagesTable.contextId
        })
        .from(sessionMessagesTable)
        .innerJoin(sessionTable, eq(sessionTable.id, sessionMessagesTable.sessionId))
        .where(and(eq(sessionMessagesTable.id, messageId), eq(sessionTable.workspaceId, workspaceId)))
        .get()
      if (!row) throw new Error('Session message changed during relocation')
      if (row.contextId) {
        const existing = RuntimeForkAnchorSchema.safeParse(
          agentSessionContextService.readCheckpointTx(tx, row.contextId, messageId)
        )
        if (existing.success) {
          agentSessionContextService.saveCheckpointTx(tx, row.contextId, messageId, {
            ...existing.data,
            checkpoint
          })
        }
      }
    }
  }

  hasContextInput(sessionId: string, contextId: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.inputContextId, contextId)))
        .limit(1)
        .get()
    )
  }

  /** Associate the native input owner with its original reply before any model activation. */
  linkReplyTx(tx: DbOrTx, sessionId: string, inputIds: readonly string[], replyId: string): { id: string }[] {
    if (!inputIds.length) return []
    return tx
      .update(sessionMessagesTable)
      .set({ replyId })
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          inArray(sessionMessagesTable.id, [...inputIds]),
          eq(sessionMessagesTable.role, 'user'),
          or(isNull(sessionMessagesTable.replyId), ne(sessionMessagesTable.replyId, replyId))
        )
      )
      .returning({ id: sessionMessagesTable.id })
      .all()
  }

  /** Records the reply Main opened for each input; a regenerated reply replaces the previous one. */
  linkReply(sessionId: string, inputIds: readonly string[], replyId: string): void {
    const changed = this.linkReplyTx(application.get('DbService').getDb(), sessionId, inputIds, replyId)
    if (changed.length)
      notifyDataApiDataChange([
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'projection',
          routeParams: { sessionId },
          entityIds: changed.map(({ id }) => id)
        }
      ])
  }

  /**
   * The reply Main opened for an input. An input saved before replies were linked falls back to its
   * latest direct reply that no other input claims.
   */
  replyTo(sessionId: string, inputId: string): { id: string; status: string } | undefined {
    const db = application.get('DbService').getDb()
    const reply = { id: sessionMessagesTable.id, status: sessionMessagesTable.status }
    const input = db
      .select({ replyId: sessionMessagesTable.replyId })
      .from(sessionMessagesTable)
      .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.id, inputId)))
      .get()
    if (input?.replyId)
      return db
        .select(reply)
        .from(sessionMessagesTable)
        .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.id, input.replyId)))
        .get()
    const claimed = db
      .select({ id: sessionMessagesTable.replyId })
      .from(sessionMessagesTable)
      .where(and(eq(sessionMessagesTable.sessionId, sessionId), isNotNull(sessionMessagesTable.replyId)))
    return db
      .select(reply)
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.parentId, inputId),
          eq(sessionMessagesTable.role, 'assistant'),
          notInArray(sessionMessagesTable.id, claimed)
        )
      )
      .orderBy(desc(sessionMessagesTable.createdAt), desc(sessionMessagesTable.id))
      .get()
  }

  hasContextModelInput(sessionId: string, contextId: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            eq(sessionMessagesTable.inputContextId, contextId),
            sql`coalesce(json_extract(${sessionMessagesTable.data}, '$.locallyHandled'), 0) = 0`
          )
        )
        .limit(1)
        .get()
    )
  }

  markInputLocallyHandledTx(tx: DbOrTx, sessionId: string, messageId: string, contextId: string): void {
    tx.update(sessionMessagesTable)
      .set({ data: sql`json_set(${sessionMessagesTable.data}, '$.locallyHandled', json('true'))` })
      .where(
        and(
          eq(sessionMessagesTable.id, messageId),
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.inputContextId, contextId),
          sql`coalesce(json_extract(${sessionMessagesTable.data}, '$.locallyHandled'), 0) = 0`
        )
      )
      .run()
  }

  inputBinding(sessionId: string, messageId: string) {
    return application
      .get('DbService')
      .getDb()
      .select({ contextId: sessionMessagesTable.inputContextId, nativeInputId: sessionMessagesTable.nativeInputId })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.id, messageId),
          eq(sessionMessagesTable.role, 'user'),
          isNotNull(sessionMessagesTable.inputContextId)
        )
      )
      .get()
  }

  inputTarget(sessionId: string, inputId: string) {
    return application
      .get('DbService')
      .getDb()
      .select({
        contextId: agentSessionContextTable.id,
        status: agentSessionContextTable.status,
        durableStoreId: agentSessionContextTable.durableStoreId,
        localProviderId: agentSessionContextTable.localProviderId,
        runtimeMeta: agentSessionContextTable.runtimeMeta,
        threadId: agentSessionContextTable.nativeThreadId,
        kind: agentSessionContextTable.runtimeKind,
        nativeInputId: sessionMessagesTable.nativeInputId,
        locallyHandled: sql<number>`coalesce(json_extract(${sessionMessagesTable.data}, '$.locallyHandled'), 0)`
      })
      .from(sessionMessagesTable)
      .innerJoin(
        agentSessionContextTable,
        and(
          eq(agentSessionContextTable.id, sessionMessagesTable.inputContextId),
          eq(agentSessionContextTable.sessionId, sessionMessagesTable.sessionId)
        )
      )
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.id, inputId),
          eq(sessionMessagesTable.role, 'user')
        )
      )
      .get()
  }

  /** Original Run inputs, including a paused reply whose delivery still owns its exact turn. */
  pendingReplyInputs(
    scope: {
      sessionId?: string
      contextId?: string
      runId?: string
      durableOnly?: boolean
      deliveryInputId?: string
    } = {},
    db: DbOrTx = application.get('DbService').getDb()
  ) {
    const deliveryInputId = scope.sessionId && scope.runId ? scope.deliveryInputId : undefined
    return db.all<{
      sessionId: string
      contextId: string
      runId: string
      inputId: string
      durableStoreId: string | null
      threadId: string | null
      nativeInputId: string | null
    }>(sql`
      WITH pending AS MATERIALIZED (
        SELECT run.id, run.session_id, run.parent_id FROM agent_session_message run
        WHERE run.role = 'assistant'
        ${
          deliveryInputId
            ? sql`AND run.status IN ('pending', 'paused')
              AND EXISTS (
                SELECT 1 FROM agent_session_message request
                WHERE request.id = ${deliveryInputId} AND request.session_id = run.session_id
                  AND request.role = 'user' AND request.delivery_status = 'delivering'
                  AND request.delivery_turn_ref = run.id
                  AND (request.reply_id = run.id OR (request.reply_id IS NULL AND request.id = run.parent_id))
              )`
            : sql`AND run.status = 'pending'`
        }
        ${scope.sessionId ? sql`AND run.session_id = ${scope.sessionId}` : sql``}
        ${scope.runId ? sql`AND run.id = ${scope.runId}` : sql``}
      ), inputs AS (
        SELECT r.id AS run_id, u.id FROM pending r CROSS JOIN agent_session_message u
          ON u.session_id = r.session_id AND u.reply_id = r.id
        WHERE u.role = 'user'
        UNION ALL
        SELECT r.id, u.id FROM pending r CROSS JOIN agent_session_message u ON u.id = r.parent_id
        WHERE u.session_id = r.session_id AND u.role = 'user' AND u.reply_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM agent_session_message linked WHERE linked.session_id = r.session_id AND linked.reply_id = r.id)
          AND NOT EXISTS (
            SELECT 1 FROM agent_session_message sibling
            WHERE sibling.session_id = r.session_id AND sibling.parent_id = u.id
              AND sibling.role = 'assistant' AND sibling.id != r.id
              AND NOT EXISTS (
                SELECT 1 FROM agent_session_message owner
                WHERE owner.session_id = r.session_id AND owner.reply_id = sibling.id
              )
          )
      )
      SELECT u.session_id AS sessionId, c.id AS contextId, inputs.run_id AS runId, u.id AS inputId,
             c.durable_store_id AS durableStoreId, c.native_thread_id AS threadId, u.native_input_id AS nativeInputId
      FROM inputs CROSS JOIN agent_session_message u ON u.id = inputs.id
      JOIN agent_session_context c ON c.id = u.input_context_id AND c.session_id = u.session_id
      JOIN agent_session s ON s.id = u.session_id AND s.deleted_at IS NULL
      WHERE coalesce(json_extract(u.data, '$.locallyHandled'), 0) = 0
        AND NOT EXISTS (SELECT 1 FROM agent_session_message unbound WHERE unbound.session_id = u.session_id
          AND unbound.reply_id = inputs.run_id AND unbound.role = 'user' AND unbound.input_context_id IS NULL
          AND coalesce(json_extract(unbound.data, '$.locallyHandled'), 0) = 0)
        ${scope.contextId ? sql`AND c.id = ${scope.contextId}` : sql``}
        ${scope.durableOnly ? sql`AND c.runtime_kind = 'pi-durable'` : sql``}
    `)
  }

  /** Recheck the Run and its inputs under the same write lock that commits its completed body. */
  settleRecoveredReply(
    target: {
      sessionId: string
      runId: string
      contextId: string
      inputIds: readonly string[]
      deliveryInputId?: string
      placedInputIds: readonly string[]
      timeline?: { lastPos: number }
      forkAnchor?: RuntimeForkAnchor
    },
    status: 'success' | 'paused' | 'error',
    sources: readonly { id: string; parts: CherryMessagePart[] }[],
    errorPart?: CherryMessagePart
  ): boolean {
    const { sessionId, runId, contextId, inputIds } = target
    const result = application.get('DbService').withWriteTx((tx) => {
      const current = this.pendingReplyInputs({ sessionId, runId, deliveryInputId: target.deliveryInputId }, tx)
      const ids = new Set(inputIds)
      if (current.length !== ids.size || current.some((row) => row.contextId !== contextId || !ids.has(row.inputId)))
        return
      const placed = target.placedInputIds.filter((id) => ids.has(id))
      if (placed.length)
        tx.update(sessionMessagesTable)
          .set({ data: sql`json_set(${sessionMessagesTable.data}, '$.nativePlaced', json('true'))` })
          .where(and(eq(sessionMessagesTable.sessionId, sessionId), inArray(sessionMessagesTable.id, placed)))
          .run()
      const context = agentSessionContextService.context(contextId)
      const checkpoint = context.projectionState?.root
      const removed = new Set(checkpoint?.removed)
      if (
        sources.some(
          ({ id }) => removed.has(id) || (checkpoint?.sources[id] && checkpoint.sources[id].messageId !== runId)
        )
      )
        return
      const stored = this.getStoredMessageParts(sessionId, runId)
      const retained = new Set<string>()
      const entries: { partId: string; pos: number | null; payload: CherryMessagePart }[] = []
      const positions = new Map<string, number>()
      let lastPos = Math.max(this.lastTimelinePosition(sessionId), target.timeline?.lastPos ?? 0)
      const ranges = { ...checkpoint?.sources }
      const hasSourceMapping = Object.values(ranges).some((range) => range.messageId === runId)
      const storedById = new Map(stored.map((part) => [part.partId, part]))
      const knownTools = new Map(
        stored.flatMap((entry) => (isToolUIPart(entry.payload) ? [[entry.payload.toolCallId, entry] as const] : []))
      )
      const admit = (payload: CherryMessagePart) => {
        const partId = uuidv7()
        positions.set(partId, ++lastPos)
        entries.push({ partId, pos: lastPos, payload })
        return partId
      }
      for (const source of sources) {
        const offset = entries.length
        const previous = ranges[source.id]
        const previousParts =
          previous &&
          ('partIds' in previous
            ? previous.partIds.map((id) => storedById.get(id))
            : stored.slice(previous.offset, previous.offset + previous.count))
        const partIds: string[] = []
        for (const [index, part] of source.parts.entries()) {
          const before = isToolUIPart(part)
            ? knownTools.get(part.toolCallId)
            : hasSourceMapping
              ? previousParts?.[index]
              : stored[offset + index]
          if (before && before.payload.type === part.type && !retained.has(before.partId)) {
            retained.add(before.partId)
            partIds.push(before.partId)
            entries.push({ partId: before.partId, pos: before.pos ?? null, payload: part })
          } else partIds.push(admit(part))
        }
        ranges[source.id] = { messageId: runId, partIds }
      }
      const hasNativeParts = entries.length > 0
      for (const entry of stored) {
        if (retained.has(entry.partId)) continue
        if (hasNativeParts && !isDataUIPart(entry.payload)) return
        entries.push({ ...entry, pos: entry.pos ?? null })
      }
      if (errorPart && !entries.some(({ payload }) => payload.type === 'data-error')) admit(errorPart)
      const ordered = orderAgentTimelineParts(entries, () => stored)
      const saved = this.saveMessageTx(tx, {
        sessionId,
        contextId,
        ...(status === 'success' &&
          target.forkAnchor && {
            runtimeAnchor: target.forkAnchor,
            runtimeResumeToken: context.nativeThreadId ?? undefined
          }),
        partIds: ordered.map(({ partId }) => partId),
        positions,
        message: {
          id: runId,
          role: 'assistant',
          status,
          data: { ...this.getSessionMessage(sessionId, runId).data, parts: ordered.map(({ payload }) => payload) }
        }
      })
      if (sources.length) {
        const incoming = new Set(sources.map((source) => source.id))
        for (const [id, range] of Object.entries(ranges)) {
          if (range.messageId === runId && !incoming.has(id)) {
            delete ranges[id]
            removed.add(id)
          }
        }
        agentSessionContextService.saveRootProjectionTx(tx, sessionId, {
          contextId,
          root: { version: 3, sources: ranges, removed: [...removed] }
        })
      }
      return { saved, lastPos }
    })
    if (!result) return false
    if (target.timeline) target.timeline.lastPos = result.lastPos
    this.publishSavedMessage(sessionId, result.saved, true)
    return true
  }

  readChildMessages(sessionId: string): CherryUIMessage[] {
    const db = application.get('DbService').getDb()
    return readStoredAgentSessionPath(db, sessionId, undefined, true).map((row) => ({
      id: row.id,
      role: row.role as CherryUIMessage['role'],
      metadata: { status: row.status as MessageStatus },
      parts: row.data.parts,
      partIds: row.partIds ?? []
    }))
  }

  readChildPage(sessionId: string, cursor?: string) {
    const db = application.get('DbService').getDb()
    const head = cursor ?? getAgentSessionHead(db, sessionId)
    const items: CherryUIMessage[] = []
    if (!head) return { items }
    const path = db.all<{
      id: string
      parent_id: string | null
      role: CherryUIMessage['role']
      status: MessageStatus
    }>(sql`
      WITH RECURSIVE page(id,parent_id,role,status,n) AS (
        SELECT id,parent_id,role,status,1 FROM agent_session_message WHERE session_id=${sessionId} AND id=${head} AND role!='root'
        UNION ALL SELECT m.id,m.parent_id,m.role,m.status,p.n+1 FROM page p JOIN agent_session_message m ON m.id=p.parent_id
        WHERE m.session_id=${sessionId} AND m.role!='root' AND (p.n<50 OR p.role!='user')
      ) SELECT id,parent_id,role,status FROM page ORDER BY n DESC`)
    const page = new Map(
      path.map((row) => [
        row.id,
        {
          id: row.id,
          role: row.role,
          metadata: { status: row.status },
          parts: [] as CherryMessagePart[],
          partIds: [] as string[]
        }
      ])
    )
    const ids = [...page.keys()]
    const stored = sessionMessagePartsTable
    for (let start = 0; start < ids.length; start += 500) {
      const parts = db
        .select({ id: stored.id, messageId: stored.messageId, payload: stored.payload })
        .from(stored)
        .where(inArray(stored.messageId, ids.slice(start, start + 500)))
        .orderBy(asc(stored.messageId), asc(stored.seq))
        .all()
      for (const part of parts) {
        const message = page.get(part.messageId)!
        message.parts.push(part.payload)
        message.partIds.push(part.id)
      }
    }
    const parent = path[0]?.parent_id
    const nextCursor =
      parent &&
      db
        .select({ role: sessionMessagesTable.role })
        .from(sessionMessagesTable)
        .where(eq(sessionMessagesTable.id, parent))
        .get()?.role !== 'root'
        ? parent
        : undefined
    return { items: [...page.values()], nextCursor }
  }

  lastTimelinePosition(sessionId: string): number {
    const session = application
      .get('DbService')
      .getDb()
      .select({ pos: sessionTable.lastPos })
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get()
    if (!session) throw DataApiErrorFactory.notFound('Session', sessionId)
    return session.pos
  }

  saveInputTimelinePosition(
    sessionId: string,
    messageId: string,
    contextId: string,
    after = 0,
    followupReply?: Pick<CreateAgentSessionMessageDto, 'modelId' | 'messageSnapshot'> & {
      promotion?: { replyId?: string }
    }
  ): number | undefined {
    const result = application.get('DbService').withWriteTx((tx) => {
      const saved = tx
        .update(sessionMessagesTable)
        .set({
          pos: sql`max(${after}, (SELECT last_pos FROM agent_session WHERE id = ${sessionId})) + 1`,
          updatedAt: sessionMessagesTable.updatedAt
        })
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            eq(sessionMessagesTable.id, messageId),
            eq(sessionMessagesTable.role, 'user'),
            eq(sessionMessagesTable.inputContextId, contextId),
            ne(sessionMessagesTable.status, 'paused'),
            isNull(sessionMessagesTable.pos)
          )
        )
        .returning({ pos: sessionMessagesTable.pos })
        .get()
      if (saved?.pos == null) return undefined
      advanceAgentSessionPositionTx(tx, sessionId, saved.pos)
      const published = this.publishStagedFollowupTx(tx, sessionId, messageId, contextId)
      let replyId: string | undefined
      if (followupReply && (published || followupReply.promotion)) {
        const steerReplyId = followupReply.promotion?.replyId
        const steerReply = steerReplyId
          ? tx
              .select({ id: sessionMessagesTable.id })
              .from(sessionMessagesTable)
              .where(
                and(
                  eq(sessionMessagesTable.sessionId, sessionId),
                  eq(sessionMessagesTable.id, steerReplyId),
                  eq(sessionMessagesTable.role, 'assistant')
                )
              )
              .get()
          : undefined
        if (!steerReply) {
          const model = followupReply.modelId
            ? tx
                .select({ id: userModelTable.id })
                .from(userModelTable)
                .where(eq(userModelTable.id, followupReply.modelId))
                .get()
            : undefined
          replyId = this.saveMessageTx(tx, {
            sessionId,
            parentId: messageId,
            message: {
              messageSnapshot: followupReply.messageSnapshot,
              modelId: model?.id,
              role: 'assistant',
              status: 'pending',
              data: { parts: [] }
            }
          }).entity.id
        }
        tx.update(sessionMessagesTable)
          .set({ replyId: steerReply?.id ?? replyId })
          .where(eq(sessionMessagesTable.id, messageId))
          .run()
      }
      return { pos: saved.pos, published, replyId }
    })
    if (result?.published || result?.replyId)
      this.publishDeliveryMutation(
        [messageId, ...(result.replyId ? [result.replyId] : [])].map((id) => ({
          sessionId,
          messageId: id,
          kind: 'membership'
        })),
        [sessionId]
      )
    else if (result)
      notifyDataApiDataChange([
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'projection',
          routeParams: { sessionId },
          entityIds: [messageId]
        }
      ])
    return result?.pos
  }

  private publishStagedFollowupTx(tx: DbOrTx, sessionId: string, messageId: string, contextId?: string): boolean {
    const row = tx
      .select({ parentId: sessionMessagesTable.parentId })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.id, messageId),
          sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') = 1`
        )
      )
      .get()
    if (!row?.parentId) return false
    const parentId = this.branchTip(sessionId, row.parentId, tx, contextId)
    tx.update(sessionMessagesTable)
      .set({ parentId, data: sql`json_remove(${sessionMessagesTable.data}, '$.stagedFollowup')` })
      .where(eq(sessionMessagesTable.id, messageId))
      .run()
    this.releaseNativeFollowupFilesTx(tx, sessionId, messageId)
    advanceAgentSessionHeadTx(tx, sessionId, parentId, messageId)
    agentSessionService.advanceLastActivityAtTx(tx, sessionId, Date.now())
    return true
  }

  publishStagedFollowup(sessionId: string, messageId: string): void {
    const published = application
      .get('DbService')
      .withWriteTx((tx) => this.publishStagedFollowupTx(tx, sessionId, messageId))
    if (published) this.publishDeliveryChange(sessionId, messageId, 'membership')
  }

  isStagedFollowup(sessionId: string, messageId: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            eq(sessionMessagesTable.id, messageId),
            sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') = 1`
          )
        )
        .get()
    )
  }

  removeResentUnsentMessageTx(tx: DbOrTx, sessionId: string, message: { id: string; updatedAt: string }): void {
    const source = tx
      .select({ contextId: sessionMessagesTable.inputContextId })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.id, message.id),
          eq(sessionMessagesTable.role, 'user'),
          eq(sessionMessagesTable.status, 'paused'),
          eq(sessionMessagesTable.updatedAt, Date.parse(message.updatedAt)),
          isNull(sessionMessagesTable.pos),
          isNull(sessionMessagesTable.replyId),
          isNull(sessionMessagesTable.deliveryStatus)
        )
      )
      .get()
    if (!source || (source.contextId && !this.releaseInputBindingTx(tx, sessionId, message.id, source.contextId)))
      throw DataApiErrorFactory.resourceLocked('Message', message.id, 'a changed or already resent input')
    this.deleteSessionMessageTx(tx, sessionId, message.id)
  }

  discardStagedFollowup(sessionId: string, messageId: string, contextId: string): void {
    application.get('DbService').withWriteTx((tx) => {
      const staged = tx
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            eq(sessionMessagesTable.id, messageId),
            eq(sessionMessagesTable.role, 'user'),
            eq(sessionMessagesTable.status, 'success'),
            isNull(sessionMessagesTable.replyId),
            isNull(sessionMessagesTable.deliveryStatus),
            sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') = 1`
          )
        )
        .get()
      if (staged && this.releaseInputBindingTx(tx, sessionId, messageId, contextId))
        this.deleteSessionMessageTx(tx, sessionId, messageId)
    })
  }

  stagedFollowups(sessionId: string) {
    return application
      .get('DbService')
      .getDb()
      .select({
        messageId: sessionMessagesTable.id,
        contextId: sessionMessagesTable.inputContextId
      })
      .from(sessionMessagesTable)
      .innerJoin(sessionTable, eq(sessionTable.id, sessionMessagesTable.sessionId))
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          isNull(sessionTable.deletedAt),
          sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') = 1`
        )
      )
      .orderBy(asc(sessionMessagesTable.createdAt), asc(sessionMessagesTable.id))
      .all()
  }

  stageRestoredFollowups(sessionId: string, contextId: string, messageIds: readonly string[]): void {
    if (!messageIds.length) return
    const changed = application.get('DbService').withWriteTx((tx) => {
      const staged: string[] = []
      for (const id of messageIds) {
        const row = tx
          .update(sessionMessagesTable)
          .set({ data: sql`json_set(${sessionMessagesTable.data}, '$.stagedFollowup', json('true'))` })
          .where(
            and(
              eq(sessionMessagesTable.sessionId, sessionId),
              eq(sessionMessagesTable.id, id),
              eq(sessionMessagesTable.inputContextId, contextId),
              eq(sessionMessagesTable.status, 'success'),
              isNull(sessionMessagesTable.pos),
              isNull(sessionMessagesTable.replyId),
              sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') IS NULL`
            )
          )
          .returning({ parentId: sessionMessagesTable.parentId })
          .get()
        if (!row?.parentId) continue
        tx.update(sessionMessagesTable)
          .set({ parentId: row.parentId, updatedAt: sessionMessagesTable.updatedAt })
          .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.parentId, id)))
          .run()
        advanceAgentSessionHeadTx(tx, sessionId, id, row.parentId)
        staged.push(id)
      }
      return staged
    })
    this.publishDeliveryMutation(changed.map((messageId) => ({ sessionId, messageId, kind: 'membership' })))
  }

  private hasUnsettledWorkTx(tx: DbOrTx, sessionId: string): boolean {
    // 3-arm UNION ALL lets SQLite probe each partial index directly instead of full-scanning the session.
    return (
      tx.all<{ id: string }>(sql`
        SELECT id FROM (
          SELECT id FROM agent_session_message
          WHERE session_id = ${sessionId} AND status = 'pending'
          UNION ALL
          SELECT id FROM agent_session_message
          WHERE session_id = ${sessionId} AND delivery_status IN ('accepted', 'delivering')
          UNION ALL
          SELECT id FROM agent_session_message
          WHERE delivery_sender_session_id = ${sessionId} AND delivery_status IN ('accepted', 'delivering')
        )
        LIMIT 1
      `).length > 0
    )
  }

  hasUnsettledWork(sessionId: string): boolean {
    return this.hasUnsettledWorkTx(application.get('DbService').getDb(), sessionId)
  }

  stampMessageContextTx(tx: DbOrTx, sessionId: string, messageIds: readonly string[], contextId: string): void {
    if (messageIds.length === 0) return
    tx.update(sessionMessagesTable)
      .set({ contextId })
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          inArray(sessionMessagesTable.id, [...messageIds]),
          ne(sessionMessagesTable.role, 'root'),
          isNull(sessionMessagesTable.contextId)
        )
      )
      .run()
  }

  bindInputContextTx(tx: DbOrTx, sessionId: string, messageId: string, contextId: string): SessionMessage {
    this.assertActiveSession(tx, sessionId)
    const row = this.findExistingMessageRow(tx, sessionId, messageId)
    if (!row || row.role !== 'user') throw new Error('Input binding requires a retained user message')
    const context = tx.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.id, contextId)).get()
    if (!context || context.status === 'reclaimable' || context.sessionId !== sessionId)
      throw new Error('Input context is unavailable for this session')
    if (isManagedScheduleContext(context) || row.data.managedScheduleRunId) {
      const marker = context.projectionState?.managedSchedule
      if (
        !row.data.managedScheduleRunId ||
        !row.data.coordinatedWork ||
        row.contextId !== contextId ||
        marker?.v !== 1 ||
        marker.retired !== undefined
      )
        throw DataApiErrorFactory.notFound('Scheduled input')
    }
    let previous: AgentSessionContextRow | undefined
    if (row.inputContextId) {
      previous = tx
        .select()
        .from(agentSessionContextTable)
        .where(eq(agentSessionContextTable.id, row.inputContextId))
        .get()
      if (context.handoffStatus !== 'pending' || previous?.status !== 'reclaimable' || previous?.parentContextId)
        throw new Error('Message already bound; create a new input')
    }
    const stampedContext =
      row.contextId === null
        ? undefined
        : row.contextId === row.inputContextId
          ? previous
          : tx
              .select({ status: agentSessionContextTable.status })
              .from(agentSessionContextTable)
              .where(eq(agentSessionContextTable.id, row.contextId))
              .get()
    const nextContextId = row.contextId === null || stampedContext?.status === 'reclaimable' ? contextId : row.contextId
    tx.update(sessionMessagesTable)
      .set({
        inputContextId: contextId,
        contextId: nextContextId,
        nativeInputId: null,
        data: row.inputContextId
          ? sql`json_remove(${sessionMessagesTable.data}, '$.locallyHandled', '$.paReminder')`
          : undefined
      })
      .where(eq(sessionMessagesTable.id, messageId))
      .run()
    return row
  }

  releaseInputBindingTx(tx: DbOrTx, sessionId: string, messageId: string, contextId: string): boolean {
    const result = tx
      .update(sessionMessagesTable)
      .set({ inputContextId: null })
      .where(
        and(
          eq(sessionMessagesTable.id, messageId),
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.inputContextId, contextId),
          isNull(sessionMessagesTable.nativeInputId),
          sql`json_type(${sessionMessagesTable.data}, '$.paReminder') IS NULL`,
          isNull(sessionMessagesTable.pos),
          sql`coalesce(json_extract(${sessionMessagesTable.data}, '$.locallyHandled'), 0) = 0`
        )
      )
      .run()
    return result.changes > 0
  }

  captureHead(sessionId: string): string {
    return application.get('DbService').withWriteTx((tx) => {
      this.assertActiveSession(tx, sessionId)
      return getAgentSessionHead(tx, sessionId) ?? ensureAgentSessionRootTx(tx, sessionId)
    })
  }

  persistContextBoundary<T>(sessionId: string, parentId: string, bind: (tx: DbOrTx, anchor: string) => T) {
    const { context, saved } = application.get('DbService').withWriteTx((tx) => {
      const head = getAgentSessionHead(tx, sessionId) ?? ensureAgentSessionRootTx(tx, sessionId)
      if (head !== parentId) throw new Error('The selected conversation changed before the context switch')
      const saved = this.saveMessageTx(tx, {
        sessionId,
        parentId,
        message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
      })
      return { context: bind(tx, saved.entity.id), saved }
    })
    this.publishSavedMessage(sessionId, saved, true)
    return { context, anchor: saved.entity.id }
  }

  sharesBranch(sessionId: string, left: string, right: string): boolean {
    const db = application.get('DbService').getDb()
    return (
      left === right ||
      readAgentSessionAncestry(db, sessionId, left).some((row) => row.id === right) ||
      readAgentSessionAncestry(db, sessionId, right).some((row) => row.id === left)
    )
  }

  branchTip(
    sessionId: string,
    messageId: string,
    db: DbOrTx = application.get('DbService').getDb(),
    contextId?: string
  ): string {
    const [leaf] = db.all<{ id: string }>(sql`
      WITH RECURSIVE branch(id, depth) AS (
        SELECT id, 0 FROM agent_session_message WHERE session_id = ${sessionId} AND id = ${messageId}
          AND json_extract(data, '$.stagedFollowup') IS NULL AND json_type(data, '$.managedScheduleRunId') IS NULL
          AND json_extract(delivery, '$.projectEvent.recordOnly') IS NOT 1
        UNION ALL
        SELECT child.id, branch.depth + 1 FROM branch
        JOIN agent_session_message child ON child.id = (
          SELECT id FROM agent_session_message
          WHERE session_id = ${sessionId} AND parent_id = branch.id
            AND json_extract(data, '$.stagedFollowup') IS NULL AND json_type(data, '$.managedScheduleRunId') IS NULL
            AND json_extract(delivery, '$.projectEvent.recordOnly') IS NOT 1
          ${
            contextId
              ? sql`AND (agent_session_message.context_id IS NULL OR agent_session_message.context_id = ${contextId})
          AND NOT EXISTS (
            SELECT 1 FROM agent_session_context c WHERE c.session_id = ${sessionId}
            AND c.handoff_cutoff_message_id = agent_session_message.id AND c.id != ${contextId} AND c.status != 'reclaimable'
          )`
              : sql``
          }
          -- Sort only this parent's children; the session-time index otherwise rescans the session per level.
          ORDER BY +created_at DESC, +id DESC LIMIT 1
        )
      )
      SELECT id FROM branch ORDER BY depth DESC LIMIT 1
    `)
    if (!leaf) throw DataApiErrorFactory.notFound('Message parent', messageId)
    return leaf.id
  }

  private assertMessageTargetTx(tx: DbOrTx, sessionId: string, messageId: string, visibility?: HistoryVisibility) {
    this.assertActiveSession(tx, sessionId)
    if (!visibility) return
    // Only the selected target must be visible. Its branch can include private execution steps.
    const row = tx
      .select({ role: sessionMessagesTable.role })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.id, messageId),
          historyVisibilitySql(visibility)
        )
      )
      .get()
    if (!row || row.role === 'root') throw DataApiErrorFactory.notFound('Message', messageId)
  }

  selectBranch(sessionId: string, messageId: string, visibility?: HistoryVisibility): void {
    const head = application.get('DbService').withWriteTx((tx) => {
      this.assertMessageTargetTx(tx, sessionId, messageId, visibility)
      const head = this.branchTip(sessionId, messageId, tx)
      tx.update(sessionTable).set({ activeNodeId: head }).where(eq(sessionTable.id, sessionId)).run()
      return head
    })
    this.branchSelected.fire({ sessionId, head })
    notifyDataApiDataChange([
      { endpoint: '/agent-sessions/:sessionId/messages', kind: 'membership', routeParams: { sessionId } }
    ])
  }

  readEditSnapshotTx(tx: DbOrTx, sessionId: string, messageId: string) {
    const snapshot = this.readEditVersionTx(tx, sessionId, messageId)
    const byId = new Map(snapshot.rows.map((row) => [row.id, row]))
    const prefixCheckpoints = this.applyForkCheckpointsTx(
      tx,
      sessionId,
      messageId,
      snapshot.plan.prefixIds.map((id) => byId.get(id)!)
    )
    const prefix = prefixCheckpoints.rows
    const previous = prefix.find((row) => row.id === snapshot.plan.resolution.boundary?.id)
    const boundary = previous
      ? {
          id: previous.id,
          role: previous.role,
          status: previous.status,
          contextId: previous.contextId,
          anchor: prefixCheckpoints.checkpoints.get(previous.id) ?? snapshot.plan.resolution.boundary?.anchor
        }
      : snapshot.plan.resolution.boundary
    return {
      session: snapshot.session,
      workspace: snapshot.workspace,
      environment: snapshot.environment,
      user: snapshot.user,
      version: snapshot.version,
      plan: { ...snapshot.plan, [editVersion]: snapshot.version },
      prefix,
      checkpoints: prefixCheckpoints.checkpoints,
      boundary
    }
  }

  private readEditVersionTx(tx: DbOrTx, sessionId: string, messageId: string) {
    this.assertActiveSession(tx, sessionId)
    const source = tx
      .select({
        session: sessionTable,
        workspace: agentWorkspaceTable,
        environment: agentWorkspaceEnvironmentTable
      })
      .from(sessionTable)
      .innerJoin(agentWorkspaceTable, eq(sessionTable.workspaceId, agentWorkspaceTable.id))
      .leftJoin(agentWorkspaceEnvironmentTable, eq(sessionTable.environmentId, agentWorkspaceEnvironmentTable.id))
      .where(eq(sessionTable.id, sessionId))
      .get()!
    const resolution = this.readRunHistoryTx(tx, sessionId).edit(messageId)
    if (resolution.kind !== 'ready')
      throw new AgentSessionEditError(resolution.kind === 'invalid' ? 'invalid_target' : 'checkpoint_unsupported')
    const rows = readAgentSessionPath(tx, sessionId)
    const user = rows.find((row) => row.id === messageId)
    if (!user || user.role !== 'user' || user.delivery || source.session.type !== 'conversation')
      throw new AgentSessionEditError('invalid_target')
    if (
      this.hasUnsettledWorkTx(tx, sessionId) ||
      changesOpenAssignmentHistoryTx(
        tx,
        sessionId,
        [messageId, ...resolution.plan.parentChanges.map((change) => change.messageId)],
        true
      )
    )
      throw new AgentSessionEditError('busy')
    return {
      ...source,
      rows,
      user,
      plan: resolution.plan,
      version: createHash('sha256').update(JSON.stringify({ source, rows })).digest('hex')
    }
  }

  replaceEditBranchTx(
    tx: DbOrTx,
    sessionId: string,
    plan: RunEditPlan & { readonly [editVersion]: string }
  ): AgentSessionContextRow[] {
    const snapshot = this.readEditVersionTx(tx, sessionId, plan.targetInputId)
    if (snapshot.version !== plan[editVersion]) throw new AgentSessionEditError('history_changed')
    const root = ensureAgentSessionRootTx(tx, sessionId)
    for (const change of plan.parentChanges) {
      tx.update(sessionMessagesTable)
        .set({ parentId: change.parentId ?? root })
        .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.id, change.messageId)))
        .run()
    }
    const replaced = and(
      eq(sessionMessagesTable.sessionId, sessionId),
      inArray(sessionMessagesTable.id, agentSessionDescendantIds(sessionId, plan.targetInputId))
    )
    const rows = tx.select({ id: sessionMessagesTable.id }).from(sessionMessagesTable).where(replaced).all()
    agentSessionContextService.removeRootMessagesTx(
      tx,
      sessionId,
      rows.map((row) => row.id)
    )
    tx.update(sessionTable)
      .set({ activeNodeId: plan.retainedHeadId ?? root })
      .where(eq(sessionTable.id, sessionId))
      .run()
    tx.delete(sessionMessagesTable).where(replaced).run()
    deleteMessageProvenancesTx(
      tx,
      sessionId,
      rows.map((row) => row.id)
    )
    if (rows.length) refreshImportedHistoryMessageCountTx(tx, sessionId)
    return agentSessionContextService.markOrphanedSessionContextsReclaimableTx(tx, sessionId)
  }

  hasRuntimeResumeToken(sessionId: string, resumeToken: string, contextId?: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ id: agentSessionContextTable.id })
        .from(agentSessionContextTable)
        .where(
          and(
            eq(agentSessionContextTable.sessionId, sessionId),
            contextId ? eq(agentSessionContextTable.id, contextId) : undefined,
            eq(agentSessionContextTable.status, 'active'),
            sql`json_type(${agentSessionContextTable.projectionState}, '$.managedSchedule') IS NULL`,
            eq(agentSessionContextTable.nativeThreadId, resumeToken)
          )
        )
        .get()
    )
  }

  getNativeSessionId(sessionId: string, messageId?: string): string | undefined {
    const db = application.get('DbService').getDb()
    const head = messageId ?? getAgentSessionHead(db, sessionId)
    if (!head) return undefined
    const resolved = agentSessionContextService.resolveBranchContextTx(db, sessionId, head).branchContext?.row
    return resolved && resolved.status !== 'reclaimable' && resolved.nativeThreadId
      ? resolved.nativeThreadId
      : undefined
  }

  /** Main-only native fork read. API callers must never receive these raw rows. */
  readForkPrefixTx(
    tx: DbOrTx,
    sessionId: string,
    messageId: string,
    excludedIds: readonly string[] = []
  ): Array<SessionMessage & { forkAnchor?: unknown }> | undefined {
    const plan = this.readRunHistoryTx(tx, sessionId, messageId).fork(messageId, excludedIds)
    if (!plan) return undefined
    const rows = chunk([...plan.messageIds], 500).flatMap((ids) =>
      tx
        .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
        .from(sessionMessagesTable)
        .where(and(eq(sessionMessagesTable.sessionId, sessionId), inArray(sessionMessagesTable.id, ids)))
        .all()
    )
    const byId = new Map(rows.map((row) => [row.id, row]))
    const messages = hydrateAgentSessionMessageRowsTx(
      tx,
      attachAgentSessionMessagePartsTx(
        tx,
        plan.messageIds.map((id) => byId.get(id)!),
        true
      )
    )
    return this.applyForkCheckpointsTx(tx, sessionId, messageId, messages).rows
  }

  private fetchRunHistoryRowsByIdsTx(tx: DbOrTx, sessionId: string, ids: readonly string[]): RunHistoryRow[] {
    if (ids.length === 0) return []
    const rows: RunHistoryRow[] = []
    for (let i = 0; i < ids.length; i += SQLITE_INARRAY_CHUNK) {
      const batch = tx
        .select(runHistoryRowColumns())
        .from(sessionMessagesTable)
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            inArray(sessionMessagesTable.id, ids.slice(i, i + SQLITE_INARRAY_CHUNK)),
            sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') IS NULL`
          )
        )
        .all()
      for (const row of batch) rows.push(mapRunHistoryRow(row))
    }
    return rows
  }

  private walkRunHistoryParentsTx(
    tx: DbOrTx,
    sessionId: string,
    startId: string,
    maxNodes: number
  ): { rows: RunHistoryRow[]; reachedEnd: boolean } {
    if (maxNodes <= 0) return { rows: [], reachedEnd: false }
    const raw = tx.all<{
      id: string
      parentId: string | null
      role: string
      status: string
      replyId: string | null
      pos: number | null
      contextId: string | null
      inputContextId: string | null
      nativeInputId: string | null
      hasDelivery: number
      nativePlaced: number | null
      locallyHandled: number | null
      importedHistory: number | null
    }>(sql`
      WITH RECURSIVE walk(
        id,
        parent_id,
        role,
        status,
        reply_id,
        pos,
        context_id,
        input_context_id,
        native_input_id,
        has_delivery,
        native_placed,
        locally_handled,
        imported_history,
        depth
      ) AS (
        SELECT
          id,
          parent_id,
          role,
          status,
          reply_id,
          pos,
          context_id,
          input_context_id,
          native_input_id,
          CASE WHEN delivery IS NOT NULL THEN 1 ELSE 0 END,
          json_extract(data, '$.nativePlaced'),
          json_extract(data, '$.locallyHandled'),
          json_extract(data, '$.importedHistory'),
          0
        FROM agent_session_message
        WHERE session_id = ${sessionId} AND id = ${startId}
          AND json_extract(data, '$.stagedFollowup') IS NULL
        UNION ALL
        SELECT
          m.id,
          m.parent_id,
          m.role,
          m.status,
          m.reply_id,
          m.pos,
          m.context_id,
          m.input_context_id,
          m.native_input_id,
          CASE WHEN m.delivery IS NOT NULL THEN 1 ELSE 0 END,
          json_extract(m.data, '$.nativePlaced'),
          json_extract(m.data, '$.locallyHandled'),
          json_extract(m.data, '$.importedHistory'),
          w.depth + 1
        FROM walk w
        JOIN agent_session_message m ON m.session_id = ${sessionId} AND m.id = w.parent_id
        WHERE w.parent_id IS NOT NULL AND w.depth < ${maxNodes - 1}
      )
      SELECT
        id,
        parent_id AS parentId,
        role,
        status,
        reply_id AS replyId,
        pos,
        context_id AS contextId,
        input_context_id AS inputContextId,
        native_input_id AS nativeInputId,
        has_delivery AS hasDelivery,
        native_placed AS nativePlaced,
        locally_handled AS locallyHandled,
        imported_history AS importedHistory
      FROM walk
    `)
    if (raw.length === 0) return { rows: [], reachedEnd: true }
    const seen = new Set<string>()
    const rows: RunHistoryRow[] = []
    let hitCycle = false
    for (const row of raw) {
      if (seen.has(row.id)) {
        hitCycle = true
        break
      }
      seen.add(row.id)
      rows.push(mapRunHistoryRow(row))
    }
    const last = rows.at(-1)
    const reachedEnd = hitCycle || !last || last.parentId === null || raw.length < maxNodes
    return { rows, reachedEnd }
  }

  /**
   * Resolves fork/edit history boundaries for `messageIds` using a closed local window on the active
   * branch when provably isolated, falling back to full `readRunHistoryTx` for inactive branches or
   * globally reordered timelines.
   */
  readHistoryBoundariesTx(tx: DbOrTx, sessionId: string, messageIds: readonly string[]) {
    if (messageIds.length === 0) return []
    const uniqueIds = [...new Set(messageIds)]
    const activeHead = getAgentSessionHead(tx, sessionId)
    const targetRows = this.fetchRunHistoryRowsByIdsTx(tx, sessionId, uniqueIds)
    if (targetRows.length === 0) return []

    const windowed = activeHead
      ? this.tryReadActiveWindowHistoryBoundariesTx(tx, sessionId, activeHead, targetRows, messageIds)
      : undefined
    if (windowed) return windowed

    const histories = [this.readRunHistoryTx(tx, sessionId)]
    return messageIds.flatMap((id) => {
      for (const history of histories) {
        const resolved = history.inspect(id)
        if (resolved) return [resolved]
      }
      const history = this.readRunHistoryTx(tx, sessionId, id)
      histories.push(history)
      const resolved = history.inspect(id)
      return resolved ? [resolved] : []
    })
  }

  private tryReadActiveWindowHistoryBoundariesTx(
    tx: DbOrTx,
    sessionId: string,
    activeHead: string,
    targetRows: readonly RunHistoryRow[],
    messageIds: readonly string[]
  ) {
    const token = readBranchCacheToken(tx)
    const targetIdSet = new Set(targetRows.map((row) => row.id))
    const windowMap = new Map<string, RunHistoryRow>(targetRows.map((row) => [row.id, row]))

    const findWindowTops = () => {
      const referencedParents = new Set<string>()
      for (const row of windowMap.values()) {
        if (row.parentId && windowMap.has(row.parentId)) referencedParents.add(row.parentId)
      }
      return [...windowMap.values()].filter((row) => !referencedParents.has(row.id))
    }

    // Bridge small parent gaps (e.g. non-adjacent messages in a batch) before locating the window top.
    for (let gapRound = 0; gapRound < 2; gapRound += 1) {
      if (findWindowTops().length <= 1) break
      const missingParents = [
        ...new Set(
          [...windowMap.values()].flatMap((row) => (row.parentId && !windowMap.has(row.parentId) ? [row.parentId] : []))
        )
      ]
      if (missingParents.length === 0) break
      for (const parent of this.fetchRunHistoryRowsByIdsTx(tx, sessionId, missingParents)) {
        windowMap.set(parent.id, parent)
      }
    }

    const initialTops = findWindowTops()
    if (initialTops.length !== 1) return undefined
    let topRow = initialTops[0]

    // Verify the window lies on `activeHead`'s branch (0 queries when already verified by pagination).
    const onActive =
      topRow.id === activeHead
        ? 'ancestor'
        : isAncestorOnAgentSessionPath(tx, sessionId, activeHead, topRow.id, 200, token)
    if (onActive !== 'ancestor') return undefined

    const traceChainFromTop = (): { ordered: RunHistoryRow[]; complete: boolean } => {
      const chain: RunHistoryRow[] = []
      const seen = new Set<string>()
      let cursor: RunHistoryRow | undefined = topRow
      while (cursor && !seen.has(cursor.id)) {
        seen.add(cursor.id)
        chain.push(cursor)
        cursor = cursor.parentId ? windowMap.get(cursor.parentId) : undefined
      }
      return { ordered: chain.reverse(), complete: chain.length === windowMap.size }
    }

    if (!traceChainFromTop().complete) return undefined

    // If the newest row is an unplaced-candidate user row without `replyId`, pull its direct branch
    // child so `legacyInputs` resolution matches the full branch.
    if (topRow.id !== activeHead && isUnplacedRunInputCandidate(topRow) && !topRow.replyId) {
      const children = tx
        .select(runHistoryRowColumns())
        .from(sessionMessagesTable)
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            eq(sessionMessagesTable.parentId, topRow.id),
            sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') IS NULL`
          )
        )
        .all()
        .map(mapRunHistoryRow)
      if (children.length === 1) {
        if (isAncestorOnAgentSessionPath(tx, sessionId, activeHead, children[0].id, 200, token) !== 'ancestor') {
          return undefined
        }
        windowMap.set(children[0].id, children[0])
        topRow = children[0]
      } else if (children.length > 1) {
        const cached = getVerifiedBranchEntry(tx, sessionId, activeHead, token)
        const onBranch = children.filter((child) => cached?.ancestors.has(child.id))
        if (onBranch.length !== 1) return undefined
        windowMap.set(onBranch[0].id, onBranch[0])
        topRow = onBranch[0]
      }
    }

    const queriedReplyOwners = new Set<string>()
    let reachedBranchStart = false
    const MAX_GAP_CONNECT = 64

    for (let round = 0; round < 4; round += 1) {
      let changed = false

      const missingReplyIds = [
        ...new Set(
          [...windowMap.values()].flatMap((row) => (row.replyId && !windowMap.has(row.replyId) ? [row.replyId] : []))
        )
      ]
      if (missingReplyIds.length > 0) {
        for (const row of this.fetchRunHistoryRowsByIdsTx(tx, sessionId, missingReplyIds)) {
          windowMap.set(row.id, row)
          changed = true
        }
      }

      const unqueriedAssistants = [...windowMap.values()]
        .filter((row) => row.role === 'assistant' && !queriedReplyOwners.has(row.id))
        .map((row) => row.id)
      if (unqueriedAssistants.length > 0) {
        for (const id of unqueriedAssistants) queriedReplyOwners.add(id)
        for (let i = 0; i < unqueriedAssistants.length; i += SQLITE_INARRAY_CHUNK) {
          const claimers = tx
            .select(runHistoryRowColumns())
            .from(sessionMessagesTable)
            .where(
              and(
                eq(sessionMessagesTable.sessionId, sessionId),
                inArray(sessionMessagesTable.replyId, unqueriedAssistants.slice(i, i + SQLITE_INARRAY_CHUNK)),
                sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') IS NULL`
              )
            )
            .all()
            .map(mapRunHistoryRow)
          for (const claimer of claimers) {
            if (windowMap.has(claimer.id)) continue
            // Skip claimers belonging to inactive sibling branches.
            if (
              isAncestorOnAgentSessionPath(tx, sessionId, activeHead, claimer.id, MAX_GAP_CONNECT, token) !== 'ancestor'
            ) {
              continue
            }
            windowMap.set(claimer.id, claimer)
            changed = true
          }
        }
      }

      let tops = findWindowTops()
      if (tops.length > 1) {
        for (const candidateTop of tops) {
          if (candidateTop.id === topRow.id) continue
          const walk = this.walkRunHistoryParentsTx(tx, sessionId, candidateTop.id, MAX_GAP_CONNECT)
          let connected = false
          for (const row of walk.rows) {
            if (windowMap.has(row.id) && row.id !== candidateTop.id) {
              connected = true
              break
            }
            windowMap.set(row.id, row)
          }
          if (!connected) return undefined
          changed = true
        }
        tops = findWindowTops()
        if (tops.length !== 1) return undefined
        topRow = tops[0]
      } else if (tops.length === 1 && tops[0].id !== topRow.id) {
        topRow = tops[0]
      }

      const traced = traceChainFromTop()
      if (!traced.complete) {
        const chainIds = new Set(traced.ordered.map((row) => row.id))
        const oldestOnChain = traced.ordered[0]
        if (!oldestOnChain?.parentId) return undefined
        const bridge = this.walkRunHistoryParentsTx(tx, sessionId, oldestOnChain.parentId, MAX_GAP_CONNECT)
        for (const row of bridge.rows) {
          windowMap.set(row.id, row)
          if (!chainIds.has(row.id)) changed = true
          if (traceChainFromTop().complete) break
        }
        if (!traceChainFromTop().complete) return undefined
      }

      const currentOrdered = traceChainFromTop().ordered
      const protectedIds = new Set<string>(targetIdSet)
      const targetReplyIds = new Set<string>()
      for (const row of currentOrdered) {
        if (targetIdSet.has(row.id)) {
          if (row.replyId) targetReplyIds.add(row.replyId)
          if (row.role === 'assistant') targetReplyIds.add(row.id)
        }
      }
      for (const row of currentOrdered) {
        if (targetReplyIds.has(row.id) || (row.replyId && targetReplyIds.has(row.replyId))) {
          protectedIds.add(row.id)
        }
      }
      const firstProtectedIndex = currentOrdered.findIndex((row) => protectedIds.has(row.id))
      const hasPlacedBefore = currentOrdered
        .slice(0, Math.max(0, firstProtectedIndex))
        .some((row) => row.role === 'root' || !isUnplacedRunInputCandidate(row))

      const oldest = currentOrdered[0]
      if (!hasPlacedBefore && !reachedBranchStart && oldest) {
        if (!oldest.parentId || oldest.role === 'root') {
          reachedBranchStart = true
        } else {
          const walk = this.walkRunHistoryParentsTx(tx, sessionId, oldest.parentId, 16)
          if (walk.rows.length === 0) {
            reachedBranchStart = true
          } else {
            let foundPlaced = false
            for (const row of walk.rows) {
              windowMap.set(row.id, row)
              changed = true
              if (row.role === 'root' || !isUnplacedRunInputCandidate(row)) {
                foundPlaced = true
                break
              }
            }
            if (walk.reachedEnd && !foundPlaced) {
              reachedBranchStart = true
            }
          }
        }
      }

      if (!changed) break
      if (round === 3) return undefined
    }

    const finalTrace = traceChainFromTop()
    if (!finalTrace.complete) return undefined
    const orderedWindow = finalTrace.ordered

    // Verify `pos` isolation so global `placed.sort` in `orderAgentSessionRuns` cannot move rows across the window.
    const posRows = orderedWindow.filter((row) => row.pos !== null)
    const cachedBranch = getVerifiedBranchEntry(tx, sessionId, activeHead, token)
    const minPosStrictlyAboveTop: number | undefined =
      topRow.id === activeHead ? Infinity : cachedBranch?.posSuffixMinByBoundary.get(topRow.id)

    if (posRows.length > 0) {
      if (minPosStrictlyAboveTop === undefined) return undefined
      let minWinPos = Infinity
      let maxWinPos = -Infinity
      for (const row of posRows) {
        if (row.pos! < minWinPos) minWinPos = row.pos!
        if (row.pos! > maxWinPos) maxWinPos = row.pos!
      }
      if (maxWinPos >= minPosStrictlyAboveTop) return undefined

      const windowIdSet = new Set(orderedWindow.map((row) => row.id))
      const posRangeFilters = [
        eq(sessionMessagesTable.sessionId, sessionId),
        isNotNull(sessionMessagesTable.pos),
        gte(sessionMessagesTable.pos, minWinPos)
      ]
      if (Number.isFinite(minPosStrictlyAboveTop)) {
        posRangeFilters.push(lt(sessionMessagesTable.pos, minPosStrictlyAboveTop))
      }
      const inRange = tx
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(and(...posRangeFilters))
        .limit(posRows.length + 1)
        .all()
      if (inRange.length > posRows.length || inRange.some((row) => !windowIdSet.has(row.id))) {
        return undefined
      }
    }

    if (minPosStrictlyAboveTop !== undefined) {
      recordVerifiedBranchAncestors(
        tx,
        sessionId,
        activeHead,
        orderedWindow.map((row) => row.id),
        token
      )
      const prefixMax: number[] = new Array(orderedWindow.length)
      let runningMax = -Infinity
      for (let i = 0; i < orderedWindow.length; i += 1) {
        const pos = orderedWindow[i].pos
        if (pos !== null && pos > runningMax) runningMax = pos
        prefixMax[i] = runningMax
      }
      let runningSuffixMin = minPosStrictlyAboveTop
      const recordLimit = Math.min(orderedWindow.length - 1, 4)
      for (let i = orderedWindow.length - 1; i >= 0; i -= 1) {
        if (i <= recordLimit && prefixMax[i] < runningSuffixMin) {
          recordVerifiedPosSuffix(tx, sessionId, activeHead, orderedWindow[i].id, runningSuffixMin, token)
        }
        const pos = orderedWindow[i].pos
        if (pos !== null && pos < runningSuffixMin) runningSuffixMin = pos
      }
    }

    const sessionContextStatuses = tx
      .select({ id: agentSessionContextTable.id, status: agentSessionContextTable.status })
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, sessionId))
      .all()
    const hasActiveContext = sessionContextStatuses.some((ctx) => ctx.status === 'active')
    const branchContext = hasActiveContext
      ? agentSessionContextService.resolveBranchContextTx(tx, sessionId, activeHead).branchContext?.row
      : undefined
    const windowCheckpoints =
      sessionContextStatuses.length > 0
        ? agentSessionContextService.listCheckpointsByMessagesTx(
            tx,
            sessionId,
            orderedWindow.map((row) => row.id)
          )
        : []
    const { checkpoints, settledCheckpointIds } = buildRunHistoryCheckpoints(
      orderedWindow,
      branchContext,
      windowCheckpoints
    )
    const history = resolveAgentSessionRunHistory(orderedWindow, checkpoints, settledCheckpointIds)
    return messageIds.flatMap((id) => {
      const resolved = history.inspect(id)
      return resolved ? [resolved] : []
    })
  }

  readRunHistoryTx(tx: DbOrTx, sessionId: string, messageId?: string) {
    const activeHead = getAgentSessionHead(tx, sessionId)
    // Project only the narrow fields resolveAgentSessionRunHistory inspects (omit searchableText, stats, snapshots, full data/delivery JSON).
    const metadata = (head: string) =>
      tx
        .select(runHistoryRowColumns())
        .from(sessionMessagesTable)
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            inArray(sessionMessagesTable.id, agentSessionPathIds(sessionId, head)),
            sql`json_type(${sessionMessagesTable.data}, '$.managedScheduleRunId') IS NULL`
          )
        )
        .all()
        .map(mapRunHistoryRow)
    let head = activeHead
    let rows = head ? metadata(head) : []
    if (messageId && !rows.some((row) => row.id === messageId)) {
      if (!metadata(messageId).some((row) => row.id === messageId)) return resolveAgentSessionRunHistory([])
      head = this.branchTip(sessionId, messageId, tx)
      rows = metadata(head)
    }
    const ordered = head ? orderAgentSessionPath(rows, head) : []
    const branchContext = head
      ? agentSessionContextService.resolveBranchContextTx(tx, sessionId, head).branchContext?.row
      : undefined
    const sessionCheckpoints = agentSessionContextService.listCheckpointsBySessionTx(tx, sessionId)
    const { checkpoints, settledCheckpointIds } = buildRunHistoryCheckpoints(ordered, branchContext, sessionCheckpoints)
    return resolveAgentSessionRunHistory(ordered, checkpoints, settledCheckpointIds)
  }

  private applyForkCheckpointsTx(
    tx: DbOrTx,
    sessionId: string,
    messageId: string,
    rows: SessionMessage[]
  ): {
    rows: Array<SessionMessage & { forkAnchor?: unknown; checkpointContextId?: string }>
    checkpoints: Map<string, unknown>
  } {
    const branchContext = agentSessionContextService.resolveBranchContextTx(tx, sessionId, messageId).branchContext?.row
    const sessionCheckpoints = agentSessionContextService.listCheckpointsBySessionTx(tx, sessionId)
    const byPair = new Map<string, unknown>()
    const statusByContext = new Map<string, string>()
    for (const entry of sessionCheckpoints) {
      byPair.set(`${entry.contextId}:${entry.messageId}`, entry.checkpoint)
      statusByContext.set(entry.contextId, entry.contextStatus)
    }
    const checkpoints = new Map<string, unknown>()
    const enriched = rows.map((row) => {
      const contextCheckpoint = branchContext ? byPair.get(`${branchContext.id}:${row.id}`) : undefined
      const tableCheckpoint =
        row.contextId && statusByContext.get(row.contextId) !== 'reclaimable'
          ? byPair.get(`${row.contextId}:${row.id}`)
          : undefined
      const checkpointContextId =
        contextCheckpoint !== undefined
          ? branchContext!.id
          : tableCheckpoint !== undefined
            ? (row.contextId ?? undefined)
            : undefined
      const baseRaw = contextCheckpoint ?? tableCheckpoint
      const anchor = RuntimeForkAnchorSchema.safeParse(baseRaw)
      const importedCheckpoint = anchor.data?.checkpoint
      const checkpoint =
        row.data.importedHistory &&
        importedCheckpoint?.runtime === 'pi-durable' &&
        branchContext &&
        importedCheckpoint.backendId === branchContext.durableStoreId &&
        branchContext.nativeThreadId
          ? { ...importedCheckpoint, conversationId: branchContext.nativeThreadId }
          : importedCheckpoint
      if (anchor.success && checkpoint) {
        const resolvedAnchor = { ...anchor.data, checkpoint }
        checkpoints.set(row.id, resolvedAnchor)
        return {
          ...row,
          ...(checkpointContextId ? { checkpointContextId } : {}),
          forkAnchor: resolvedAnchor
        }
      }
      return checkpointContextId && baseRaw !== undefined
        ? (checkpoints.set(row.id, baseRaw), { ...row, checkpointContextId, forkAnchor: baseRaw })
        : row.contextId === null && baseRaw !== undefined
          ? (checkpoints.set(row.id, baseRaw), { ...row, forkAnchor: baseRaw })
          : row
    })
    return { rows: enriched, checkpoints }
  }

  insertImportedMessagesTx(
    tx: DbOrTx,
    sessionId: string,
    rows: readonly Pick<
      SessionMessage,
      'id' | 'parentId' | 'role' | 'data' | 'status' | 'messageSnapshot' | 'createdAt' | 'updatedAt'
    >[],
    activeNodeId: string | null
  ): void {
    const root = ensureAgentSessionRootTx(tx, sessionId)
    for (const row of rows) {
      const incomingBody = MessagePartBody.fromFreshParts(row.data.parts ?? [])
      const { storedBody, offloaded, retainedArchiveKeys } = this.extractMessageToolOutputs(
        sessionId,
        row.id,
        incomingBody
      )
      const { data } = splitAgentSessionMessageData(row.data)
      stripAssistantMetadata(data)
      tx.insert(sessionMessagesTable)
        .values({ ...row, data, sessionId, parentId: row.parentId ?? root })
        .run()
      replaceAgentSessionMessagePartsTx(tx, {
        sessionId,
        messageId: row.id,
        body: storedBody,
        timestampMs: row.updatedAt
      })
      syncMessageToolOutputsTx(tx, sessionId, row.id, offloaded, retainedArchiveKeys, false, row.updatedAt)
      replaceAgentSessionMessageFileRefsTx(tx, row.id, row.data)
    }
    tx.update(sessionTable)
      .set({ activeNodeId: activeNodeId ?? root })
      .where(eq(sessionTable.id, sessionId))
      .run()
  }

  /** Inserts historical facts only, never delivery, billing, queue or approval ownership. */
  insertForkMessagesTx(tx: DbOrTx, sessionId: string, rows: readonly SessionMessage[]): void {
    let parentId = ensureAgentSessionRootTx(tx, sessionId)
    for (const row of rows) {
      const partBody = MessagePartBody.fromParallel(
        row.data.parts ?? [],
        row.partIds,
        new Map(
          (row.partIds ?? []).flatMap((id, index) => {
            const pos = row.partPositions?.[index]
            return pos == null ? [] : [[id, pos] as const]
          })
        ),
        { sessionId, messageId: row.id }
      )
      const { storedBody, offloaded, retainedArchiveKeys } = this.extractMessageToolOutputs(sessionId, row.id, partBody)
      const { data } = splitAgentSessionMessageData(row.data)
      delete data.localSessionCost
      delete data.localTurnUsage
      stripAssistantMetadata(data)
      tx.insert(sessionMessagesTable)
        .values({
          id: row.id,
          parentId,
          sessionId,
          role: row.role,
          pos: row.pos,
          replyId: row.replyId,
          contextId: row.contextId ?? null,
          data,
          status: row.status,
          modelId: row.modelId,
          messageSnapshot: row.messageSnapshot,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt
        })
        .run()
      replaceAgentSessionMessagePartsTx(tx, {
        sessionId,
        messageId: row.id,
        body: storedBody,
        timestampMs: row.updatedAt
      })
      if (row.pos != null) advanceAgentSessionPositionTx(tx, sessionId, row.pos)
      syncMessageToolOutputsTx(tx, sessionId, row.id, offloaded, retainedArchiveKeys, false, row.updatedAt)
      if (row.provenance) setMessageProvenanceTx(tx, sessionId, row.id, row.provenance)
      replaceAgentSessionMessageFileRefsTx(tx, row.id, row.data)
      advanceAgentSessionHeadTx(tx, sessionId, parentId, row.id)
      parentId = row.id
    }
  }

  private invalidateForkPrefixTx(tx: DbOrTx, sessionId: string, messageId: string): void {
    const row = this.findExistingMessageRow(tx, sessionId, messageId)
    if (!row) return
    const descendants = agentSessionDescendantIds(sessionId, messageId)
    const ids = tx
      .select({ id: sessionMessagesTable.id })
      .from(sessionMessagesTable)
      .where(and(eq(sessionMessagesTable.sessionId, sessionId), inArray(sessionMessagesTable.id, descendants)))
      .all()
      .map((item) => item.id)
    if (ids.length) {
      tx.run(sql`
        DELETE FROM agent_session_context_checkpoint
        WHERE message_id IN (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `
        )})
      `)
    }
  }

  search(query: SessionMessageContentSearchInput) {
    const db = application.get('DbService').getDb()
    const messageSessionCondition = query.sessionId ? sql`sm.session_id = ${query.sessionId}` : sql`1 = 1`

    return searchWithCursor<SessionMessageSearchRow, SessionMessageContentSearchItem>({
      q: query.q,
      limit: query.limit,
      cursor: query.cursor,
      createdAtFrom: query.createdAtFrom,
      cursorConfig: MESSAGE_CURSOR_CONFIG,
      fetchRows: ({ hasIndexedFts, buildConditions, cursor, createdAtFromMs, chunkSize }: SearchFetchContext) => {
        const createdAtCondition = createdAtFromMs !== undefined ? sql`sm.created_at >= ${createdAtFromMs}` : sql`1 = 1`
        const conditions = buildConditions(sql`sm.searchable_text`, sql`fts.searchable_text`)
        const ftsJoin = hasIndexedFts ? sql`JOIN agent_session_message_fts fts ON sm.fts_rowid = fts.rowid` : sql``
        // Pin join order when streaming without FTS MATCH so SQLite walks agent_session_message_created_at_id_idx and early-exits.
        const sessionJoin =
          !hasIndexedFts && !query.sessionId
            ? sql`CROSS JOIN agent_session ON agent_session.id = sm.session_id`
            : sql`JOIN agent_session ON agent_session.id = sm.session_id`

        // Reports show only as markers, so search leaves them and their forked copies out.
        return db.all<SessionMessageSearchRow>(sql`
          SELECT
            sm.id AS "rowId",
            sm.searchable_text AS "searchableText",
            sm.session_id AS "sessionId",
            agent_session.name AS "sessionName",
            agent_session.agent_id AS "agentId",
            a.name AS "agentName",
            sm.role,
            sm.created_at AS "createdAt"
          FROM agent_session_message sm
          ${ftsJoin}
          ${sessionJoin}
          LEFT JOIN agent a ON a.id = agent_session.agent_id
          WHERE ${searchVisibilitySql()} AND sm.searchable_text != ''
            AND ${messageSessionCondition}
            AND ${createdAtCondition}
            AND ${sql.join(conditions, sql` AND `)}
            AND ${
              cursor
                ? sql`(sm.created_at < ${cursor.createdAt} OR (sm.created_at = ${cursor.createdAt} AND sm.id < ${cursor.id}))`
                : sql`1 = 1`
            }
          ORDER BY sm.created_at DESC, sm.id DESC
          LIMIT ${chunkSize}
        `)
      },
      getRowCursor: (row) => ({ createdAt: Number(row.createdAt), id: row.rowId }),
      getSearchableText: (row) => row.searchableText,
      buildSnippet: buildSearchSnippet,
      mapRow: (row, { snippet }) => ({
        item: mapSessionMessageSearchRow(row, snippet),
        sort: {
          createdAt: Number(row.createdAt),
          id: row.rowId
        }
      })
    })
  }

  /** BM25-ranked search for the Agent tool; ordinary DataApi search keeps its chronological cursor contract. */
  searchRanked(query: RankedSessionMessageSearchInput): SessionMessageContentSearchItem[] {
    const database = application.get('DbService').getDb()
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 20), 1), 100)
    const { scope } = query
    const visibility =
      scope?.sessionId && scope.workerHead
        ? sql`agent_session.purpose = 'worker' AND agent_session.deleted_at IS NULL AND sm.id IN ${agentSessionPathIds(scope.sessionId, scope.workerHead, { stopAtContextBoundary: true })}`
        : searchVisibilitySql()
    const scopeCondition = and(
      visibility,
      scope?.eligible,
      query.agentId ? eq(sessionTable.agentId, query.agentId) : undefined,
      scope?.sessionId ? eq(sessionTable.id, scope.sessionId) : undefined,
      scope?.workspaceId ? eq(sessionTable.workspaceId, scope.workspaceId) : undefined
    )
    const addressableCondition = query.addressableOnly
      ? sql`agent_session.agent_id IS NOT NULL AND a.id IS NOT NULL AND a.deleted_at IS NULL`
      : sql`1 = 1`
    const matchQuery = toFtsMatchQuery(query.q)
    const snippetTerms = [...extractMatchTerms(query.q), ...extractShortTerms(query.q)]

    const scanLimit = Math.max(limit, 20) * RANKED_SESSION_SEARCH_SCAN_MULTIPLIER
    const fastLimit = Math.min(Math.max(limit * 3, 40), scanLimit)

    const dedupeBySession = (candidates: SessionMessageSearchRow[]): SessionMessageSearchRow[] => {
      const seen = new Set<string>()
      const distinct: SessionMessageSearchRow[] = []
      for (const row of candidates) {
        if (seen.has(row.sessionId)) continue
        seen.add(row.sessionId)
        distinct.push(row)
        if (distinct.length === limit) break
      }
      return distinct
    }

    // Two-stage adaptive dedup: fast bounded fetch first; escalate to single-pass ROW_NUMBER() CTE only if noisy sessions saturate fastLimit.
    const fetchDistinctMatchRows = (shortTerms: string[]): SessionMessageSearchRow[] => {
      if (!matchQuery) return []
      const shortTermConditions = shortTerms.map(
        (term) => sql`sm.searchable_text LIKE ${toFtsLikePattern(term)} ESCAPE '\\'`
      )
      const shortTermSql =
        shortTermConditions.length > 0 ? sql`AND ${sql.join(shortTermConditions, sql` AND `)}` : sql``

      const fastRows = database.all<SessionMessageSearchRow>(sql`
        SELECT
          sm.id AS "rowId",
          sm.searchable_text AS "searchableText",
          sm.session_id AS "sessionId",
          agent_session.name AS "sessionName",
          agent_session.agent_id AS "agentId",
          a.name AS "agentName",
          sm.role,
          sm.created_at AS "createdAt"
        FROM agent_session_message_fts
        JOIN agent_session_message sm ON sm.fts_rowid = agent_session_message_fts.rowid
        JOIN agent_session ON agent_session.id = sm.session_id
        LEFT JOIN agent a ON a.id = agent_session.agent_id
        WHERE ${scopeCondition} AND agent_session_message_fts MATCH ${matchQuery}
          AND ${addressableCondition}
          ${shortTermSql}
        ORDER BY bm25(agent_session_message_fts), sm.created_at DESC, sm.id DESC
        LIMIT ${fastLimit}
      `)
      const fastDistinct = dedupeBySession(fastRows)
      if (fastDistinct.length >= limit || fastRows.length < fastLimit || fastLimit >= scanLimit) {
        return fastDistinct
      }

      return database.all<SessionMessageSearchRow>(sql`
        WITH ranked_candidates AS (
          SELECT
            sm.id AS "rowId",
            sm.searchable_text AS "searchableText",
            sm.session_id AS "sessionId",
            agent_session.name AS "sessionName",
            agent_session.agent_id AS "agentId",
            a.name AS "agentName",
            sm.role,
            sm.created_at AS "createdAt",
            bm25(agent_session_message_fts) AS "rankScore"
          FROM agent_session_message_fts
          JOIN agent_session_message sm ON sm.fts_rowid = agent_session_message_fts.rowid
          JOIN agent_session ON agent_session.id = sm.session_id
          LEFT JOIN agent a ON a.id = agent_session.agent_id
          WHERE ${scopeCondition} AND agent_session_message_fts MATCH ${matchQuery}
            AND ${addressableCondition}
            ${shortTermSql}
          ORDER BY "rankScore", sm.created_at DESC, sm.id DESC
          LIMIT ${scanLimit}
        ),
        deduped AS (
          SELECT
            *,
            ROW_NUMBER() OVER (PARTITION BY "sessionId" ORDER BY "rankScore", "createdAt" DESC, "rowId" DESC) AS rn
          FROM ranked_candidates
        )
        SELECT "rowId", "searchableText", "sessionId", "sessionName", "agentId", "agentName", role, "createdAt"
        FROM deduped
        WHERE rn = 1
        ORDER BY "rankScore", "createdAt" DESC, "rowId" DESC
        LIMIT ${limit}
      `)
    }

    let rows: SessionMessageSearchRow[]
    if (needsLikeFallback(query.q)) {
      const terms = [...new Set(extractFtsTokens(query.q))].slice(0, RANKED_SESSION_SEARCH_MAX_FALLBACK_TERMS)
      if (terms.length === 0) return []
      const conditions = terms.map((term) => sql`sm.searchable_text LIKE ${toFtsLikePattern(term)} ESCAPE '\\'`)
      rows = database.all<SessionMessageSearchRow>(sql`
        WITH ranked_candidates AS (
          SELECT
            sm.id AS "rowId",
            sm.searchable_text AS "searchableText",
            sm.session_id AS "sessionId",
            agent_session.name AS "sessionName",
            agent_session.agent_id AS "agentId",
            a.name AS "agentName",
            sm.role,
            sm.created_at AS "createdAt",
            length(sm.searchable_text) AS "textLen"
          FROM agent_session_message sm
          JOIN agent_session ON agent_session.id = sm.session_id
          LEFT JOIN agent a ON a.id = agent_session.agent_id
          WHERE ${scopeCondition}
            AND ${addressableCondition}
            AND ${sql.join(conditions, sql` AND `)}
          ORDER BY "textLen", sm.created_at DESC, sm.id DESC
          LIMIT ${scanLimit}
        ),
        deduped AS (
          SELECT
            *,
            ROW_NUMBER() OVER (PARTITION BY "sessionId" ORDER BY "textLen", "createdAt" DESC, "rowId" DESC) AS rn
          FROM ranked_candidates
        )
        SELECT "rowId", "searchableText", "sessionId", "sessionName", "agentId", "agentName", role, "createdAt"
        FROM deduped
        WHERE rn = 1
        ORDER BY "textLen", "createdAt" DESC, "rowId" DESC
        LIMIT ${limit}
      `)
      return rows.map((row) =>
        mapSessionMessageSearchRow(row, buildSearchSnippet(row.searchableText, terms, 'substring'))
      )
    }

    const shortTerms = extractShortTerms(query.q)
    rows = fetchDistinctMatchRows(shortTerms)
    if (rows.length === 0 && shortTerms.length > 0) {
      rows = fetchDistinctMatchRows([])
    }
    return rows.map((row) =>
      mapSessionMessageSearchRow(row, buildSearchSnippet(row.searchableText, snippetTerms, 'substring'))
    )
  }

  /**
   * Lightweight existence check used to distinguish an untouched session's
   * initial turn without loading a potentially large message payload.
   */
  hasSessionMessages(sessionId: string, excludingMessageId?: string): boolean {
    return this.hasSessionMessagesTx(application.get('DbService').getDb(), sessionId, excludingMessageId)
  }

  private hasSessionMessagesTx(database: DbOrTx, sessionId: string, excludingMessageId?: string): boolean {
    return (
      database
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            ne(sessionMessagesTable.role, 'root'),
            excludingMessageId ? ne(sessionMessagesTable.id, excludingMessageId) : undefined
          )
        )
        .limit(1)
        .all().length > 0
    )
  }

  hasSessionMessage(sessionId: string, messageId: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.id, messageId)))
        .limit(1)
        .get()
    )
  }

  listLiveCreatedInRangeMetadataPage({
    fromMs,
    toMs,
    sessionId,
    cursor: rawCursor,
    limit
  }: {
    fromMs: number
    toMs: number
    sessionId?: string
    cursor?: string
    limit: number
  }): CursorPaginationResponse<AgentSessionMessageRangeMetadata> {
    const ordering = keysetOrdering(sessionMessagesTable.createdAt, sessionMessagesTable.id, {
      major: 'desc',
      tie: 'asc'
    })
    const cursor = decodeListCursor(rawCursor, asNumericKey, 'agent-session-message-range-metadata')
    const rows = application
      .get('DbService')
      .getDb()
      .select({
        createdAt: sessionMessagesTable.createdAt,
        entityJsonBytes: agentSessionMessageEntityJsonBytes(),
        id: sessionMessagesTable.id,
        sessionId: sessionMessagesTable.sessionId
      })
      .from(sessionMessagesTable)
      .innerJoin(sessionTable, eq(sessionTable.id, sessionMessagesTable.sessionId))
      .where(
        and(
          ne(sessionMessagesTable.role, 'root'),
          gte(sessionMessagesTable.createdAt, fromMs),
          lte(sessionMessagesTable.createdAt, toMs),
          isNull(sessionTable.deletedAt),
          ordinarySessionPurposeFilter,
          historyVisibilitySql('external'),
          sessionId === undefined ? undefined : eq(sessionMessagesTable.sessionId, sessionId),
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
      items: pageRows.map((row) => ({
        ...row,
        createdAt: timestampToISO(row.createdAt)
      })),
      nextCursor: hasNext && tail ? encodeCursor(tail.createdAt, tail.id) : undefined
    }
  }

  /** Active-path message IDs and revisions updated strictly after `updatedAfterMs`, regardless of depth. */
  listUpdatedMessageRevisions(
    sessionId: string,
    updatedAfterMs: number,
    limit = 50,
    visibility?: HistoryVisibility
  ): Array<{ id: string; updatedAt: string }> {
    const database = application.get('DbService').getDb()
    this.assertActiveSession(database, sessionId)
    const head = getAgentSessionHead(database, sessionId)
    if (!head) return []
    const rows = database
      .select({ id: sessionMessagesTable.id, updatedAt: sessionMessagesTable.updatedAt })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          ne(sessionMessagesTable.role, 'root'),
          inArray(sessionMessagesTable.id, agentSessionPathIds(sessionId, head)),
          gt(sessionMessagesTable.updatedAt, updatedAfterMs),
          historyVisibilitySql(visibility)
        )
      )
      .orderBy(desc(sessionMessagesTable.updatedAt))
      .limit(limit)
      .all()
    return rows.map((row) => ({ id: row.id, updatedAt: timestampToISO(row.updatedAt) }))
  }

  countSessionUserTurns(sessionId: string, visibility?: HistoryVisibility): number {
    const database = application.get('DbService').getDb()
    this.assertActiveSession(database, sessionId)
    const head = getAgentSessionHead(database, sessionId)
    if (!head) return 0

    return database
      .select({ total: count() })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.role, 'user'),
          inArray(sessionMessagesTable.id, agentSessionPathIds(sessionId, head)),
          sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') IS NULL`,
          not(isCodexSetupMessageSql()),
          historyVisibilitySql(visibility)
        )
      )
      .get()!.total
  }

  /**
   * Bounded O(limit) page reader for non-imported sessions. Walks only `limit + 2` parent links
   * and verifies via `session_created_id_idx` that no unwalked row can precede the page cutoff;
   * returns `undefined` to fall back to the full recursive CTE if ordering or branching diverges.
   */
  private tryListOrdinaryPageFast(
    database: DbOrTx,
    sessionId: string,
    head: string,
    limit: number,
    ordinaryCursor: { key: number; id: string } | null,
    anchor?: { id: string; createdAt: number },
    visible?: SQL
  ): { pageRows: Array<{ id: string; parentId: string | null; createdAt: number }>; hasNext: boolean } | undefined {
    const token = readBranchCacheToken(database)

    // The bounded walk assumes every row counts toward the page and its lookahead.
    const containsHidden = (ids: Set<string>) =>
      visible &&
      ids.size > 0 &&
      database
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(and(inArray(sessionMessagesTable.id, [...ids]), not(visible)))
        .get()

    if (!ordinaryCursor) {
      const walk = walkAgentSessionPathOrderChunk(database, sessionId, head, limit + 2, true)
      if (walk.rows.length === 0) return { pageRows: [], hasNext: false }
      const walkedIds = new Set(walk.rows.map((row) => row.id))
      if (containsHidden(walkedIds)) return undefined
      const matching = walk.rows
        .filter((row) => row.role !== 'root' && (!anchor || compareCreatedIdAsc(row, anchor) <= 0))
        .sort((a, b) => compareCreatedIdAsc(b, a))

      if (walk.reachedEnd) {
        recordVerifiedBranchAncestors(database, sessionId, head, walkedIds, token)
        return { pageRows: matching.slice(0, limit), hasNext: matching.length > limit }
      }
      if (matching.length <= limit) return undefined

      const pageRows = matching.slice(0, limit)
      const cutoff = pageRows[limit - 1]
      const verifyFilters = [
        eq(sessionMessagesTable.sessionId, sessionId),
        ne(sessionMessagesTable.role, 'root'),
        gte(sessionMessagesTable.createdAt, cutoff.createdAt),
        or(
          gt(sessionMessagesTable.createdAt, cutoff.createdAt),
          and(eq(sessionMessagesTable.createdAt, cutoff.createdAt), gt(sessionMessagesTable.id, cutoff.id))
        )!
      ]
      if (anchor) {
        verifyFilters.push(
          lte(sessionMessagesTable.createdAt, anchor.createdAt),
          or(
            lt(sessionMessagesTable.createdAt, anchor.createdAt),
            and(eq(sessionMessagesTable.createdAt, anchor.createdAt), lte(sessionMessagesTable.id, anchor.id))
          )!
        )
      }
      const higherRows = database
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(and(...verifyFilters))
        .orderBy(desc(sessionMessagesTable.createdAt), desc(sessionMessagesTable.id))
        .limit(walkedIds.size + 1)
        .all()
      if (higherRows.length > walkedIds.size || higherRows.some((row) => !walkedIds.has(row.id))) {
        return undefined
      }
      recordVerifiedBranchAncestors(database, sessionId, head, walkedIds, token)
      return { pageRows, hasNext: true }
    }

    const cursorRow = database
      .select({
        id: sessionMessagesTable.id,
        parentId: sessionMessagesTable.parentId,
        role: sessionMessagesTable.role,
        createdAt: sessionMessagesTable.createdAt
      })
      .from(sessionMessagesTable)
      .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.id, ordinaryCursor.id)))
      .get()
    if (!cursorRow || cursorRow.role === 'root' || cursorRow.createdAt !== ordinaryCursor.key) {
      return undefined
    }

    const ancestry = isAncestorOnAgentSessionPath(database, sessionId, head, cursorRow.id, 2000, token)
    if (ancestry !== 'ancestor') return undefined

    const walk = cursorRow.parentId
      ? walkAgentSessionPathOrderChunk(database, sessionId, cursorRow.parentId, limit + 2, false)
      : { rows: [], reachedEnd: true }
    const walkedIds = new Set(walk.rows.map((row) => row.id))
    if (containsHidden(walkedIds)) return undefined
    const cursorBoundary = { createdAt: ordinaryCursor.key, id: ordinaryCursor.id }
    const matching = walk.rows
      .filter((row) => row.role !== 'root' && compareCreatedIdAsc(row, cursorBoundary) < 0)
      .sort((a, b) => compareCreatedIdAsc(b, a))

    const upperFilters = [
      eq(sessionMessagesTable.sessionId, sessionId),
      ne(sessionMessagesTable.role, 'root'),
      lte(sessionMessagesTable.createdAt, ordinaryCursor.key),
      or(
        lt(sessionMessagesTable.createdAt, ordinaryCursor.key),
        and(eq(sessionMessagesTable.createdAt, ordinaryCursor.key), lt(sessionMessagesTable.id, ordinaryCursor.id))
      )!
    ]

    if (walk.reachedEnd) {
      const belowCursor = database
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(and(...upperFilters))
        .orderBy(desc(sessionMessagesTable.createdAt), desc(sessionMessagesTable.id))
        .limit(walkedIds.size + 1)
        .all()
      if (belowCursor.length > walkedIds.size || belowCursor.some((row) => !walkedIds.has(row.id))) {
        return undefined
      }
      recordVerifiedBranchAncestors(database, sessionId, head, walkedIds, token)
      return { pageRows: matching.slice(0, limit), hasNext: matching.length > limit }
    }
    if (matching.length <= limit) return undefined

    const pageRows = matching.slice(0, limit)
    const cutoff = pageRows[limit - 1]
    const inBand = database
      .select({ id: sessionMessagesTable.id })
      .from(sessionMessagesTable)
      .where(
        and(
          ...upperFilters,
          gte(sessionMessagesTable.createdAt, cutoff.createdAt),
          or(
            gt(sessionMessagesTable.createdAt, cutoff.createdAt),
            and(eq(sessionMessagesTable.createdAt, cutoff.createdAt), gt(sessionMessagesTable.id, cutoff.id))
          )
        )
      )
      .orderBy(desc(sessionMessagesTable.createdAt), desc(sessionMessagesTable.id))
      .limit(walkedIds.size + 1)
      .all()
    if (inBand.length > walkedIds.size || inBand.some((row) => !walkedIds.has(row.id))) {
      return undefined
    }
    recordVerifiedBranchAncestors(database, sessionId, head, walkedIds, token)
    return { pageRows, hasNext: true }
  }

  /**
   * Cursor-paginated message read. Walks newest-first; an absent cursor
   * returns the most recent page, each `nextCursor` walks one page older.
   * WorkBuddy cursors preserve the imported prefix independently of timestamps.
   */
  listSessionMessages(
    sessionId: string,
    options: ListSessionMessagesOptions = {}
  ): CursorPaginationResponse<AgentSessionMessageEntity> {
    const database = application.get('DbService').getDb()

    this.assertActiveSession(database, sessionId)

    const limit = Math.min(options.limit ?? AGENT_SESSION_MESSAGES_DEFAULT_LIMIT, AGENT_SESSION_MESSAGES_MAX_LIMIT)
    const provenanceInfo = inspectSessionProvenance(database, sessionId)
    const ordering = sessionMessageOrdering(database, sessionId, 'desc', provenanceInfo.hasOrdered)
    const ordinaryCursor = !ordering.hasHistory ? ordering.decodeOrdinaryCursor(options.cursor) : null
    const cursor = ordering.hasHistory
      ? ordering.fromCursor(options.cursor)
      : ordinaryCursor
        ? ordering.whereOrdinaryCursor(ordinaryCursor)
        : undefined
    const [anchor] = options.messageId
      ? database
          .select({
            id: sessionMessagesTable.id,
            createdAt: sessionMessagesTable.createdAt,
            ...(provenanceInfo.hasAny ? { provenance: messageProvenanceSql() } : {})
          })
          .from(sessionMessagesTable)
          .where(
            and(
              eq(sessionMessagesTable.sessionId, sessionId),
              eq(sessionMessagesTable.id, options.messageId),
              sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') IS NULL`,
              historyVisibilitySql(options.visibility)
            )
          )
          .limit(1)
          .all()
      : []
    if (!options.cursor && options.messageId && !anchor) {
      logger.warn('Session message anchor not found, falling back to newest page', {
        sessionId,
        messageId: options.messageId
      })
    }

    const head = options.branchHead ?? anchor?.id ?? getAgentSessionHead(database, sessionId)
    if (!head) return { items: [], nextCursor: undefined }

    const visible = historyVisibilitySql(options.visibility)
    const buildPathFilters = () => {
      const result = [
        eq(sessionMessagesTable.sessionId, sessionId),
        ne(sessionMessagesTable.role, 'root'),
        inArray(
          sessionMessagesTable.id,
          agentSessionPathIds(sessionId, head, { stopAtContextBoundary: !!options.branchHead })
        )
      ]
      if (visible) result.push(visible)
      if (cursor) {
        result.push(cursor)
      } else if (anchor) {
        result.push(ordering.whereRow(anchor, true))
      }
      return result
    }

    let pageRows: Array<{
      id: string
      parentId: string | null
      createdAt: number
      provenance?: MessageProvenance | null
    }>
    let hasNext: boolean

    const fastPage =
      !ordering.hasHistory && !options.branchHead
        ? this.tryListOrdinaryPageFast(database, sessionId, head, limit, ordinaryCursor, anchor, visible)
        : undefined
    if (fastPage) {
      pageRows = fastPage.pageRows
      hasNext = fastPage.hasNext
    } else {
      const filters = buildPathFilters()
      const rows = database
        .select({
          id: sessionMessagesTable.id,
          parentId: sessionMessagesTable.parentId,
          createdAt: sessionMessagesTable.createdAt,
          ...(provenanceInfo.hasAny ? { provenance: messageProvenanceSql() } : {})
        })
        .from(sessionMessagesTable)
        .where(and(...filters))
        .orderBy(...ordering.orderBy)
        .limit(limit + 1)
        .all()
      hasNext = rows.length > limit
      pageRows = hasNext ? rows.slice(0, limit) : rows
    }

    const pageRowIds = pageRows.map(({ id }) => id)
    const rowsById = new Map<string, SessionMessageRow>()
    for (let i = 0; i < pageRowIds.length; i += SQLITE_INARRAY_CHUNK) {
      const batch = database
        .select({
          ...getTableColumns(sessionMessagesTable),
          ...(provenanceInfo.hasAny ? { provenance: messageProvenanceSql() } : {})
        })
        .from(sessionMessagesTable)
        .where(inArray(sessionMessagesTable.id, pageRowIds.slice(i, i + SQLITE_INARRAY_CHUNK)))
        .all()
      for (const row of batch) rowsById.set(row.id, row)
    }
    let selectedRows = pageRows.map(({ id }) => rowsById.get(id)!)
    const missingOwnerIds = [
      ...new Set(selectedRows.flatMap((row) => (row.replyId && !rowsById.has(row.replyId) ? [row.replyId] : [])))
    ]
    const pageTail = pageRows.at(-1)
    let owner: { id: string; createdAt: number; provenance?: MessageProvenance | null } | undefined
    if (hasNext && pageTail && missingOwnerIds.length > 0) {
      const ascOrder = sessionMessageOrdering(database, sessionId, 'asc', provenanceInfo.hasOrdered).orderBy
      // Pre-check missing replyId rows by PK so pages whose replies are newer (or off-page) skip the path CTE.
      const candidateOwner = database
        .select({
          id: sessionMessagesTable.id,
          createdAt: sessionMessagesTable.createdAt,
          ...(provenanceInfo.hasAny ? { provenance: messageProvenanceSql() } : {})
        })
        .from(sessionMessagesTable)
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            inArray(sessionMessagesTable.id, missingOwnerIds),
            eq(sessionMessagesTable.role, 'assistant'),
            ordering.whereRow(pageTail),
            ...(cursor ? [cursor] : anchor ? [ordering.whereRow(anchor, true)] : [])
          )
        )
        .orderBy(...ascOrder)
        .limit(1)
        .get()
      if (candidateOwner) {
        const filters = buildPathFilters()
        owner = database
          .select({
            id: sessionMessagesTable.id,
            createdAt: sessionMessagesTable.createdAt,
            ...(provenanceInfo.hasAny ? { provenance: messageProvenanceSql() } : {})
          })
          .from(sessionMessagesTable)
          .where(
            and(
              ...filters,
              inArray(sessionMessagesTable.id, missingOwnerIds),
              eq(sessionMessagesTable.role, 'assistant'),
              ordering.whereRow(pageTail)
            )
          )
          .orderBy(...ascOrder)
          .limit(1)
          .get()
        if (owner) {
          selectedRows = database
            .select({
              ...getTableColumns(sessionMessagesTable),
              ...(provenanceInfo.hasAny ? { provenance: messageProvenanceSql() } : {})
            })
            .from(sessionMessagesTable)
            .where(and(...filters, not(ordering.whereRow(owner))))
            .orderBy(...ordering.orderBy)
            .all()
        }
      }
    }
    const storedRows = attachAgentSessionMessagePartsTx(database, selectedRows, options.deferToolOutputs)
    const tail = selectedRows.at(-1)
    const readPrior =
      head && hasNext && tail
        ? () => this.readPriorTaskPlanHistory(database, sessionId, head, ordering.whereRow(tail), options.visibility)
        : undefined
    const items = this.toHistoryMessages(database, sessionId, storedRows, options.deferToolOutputs, readPrior).map(
      (entity) => withoutCoordinatedRouting(entity, options.visibility)
    )
    const nextCursor = hasNext && tail ? ordering.encode(tail) : undefined

    return { items, nextCursor }
  }

  private readPriorTaskPlanHistory(
    database: DbOrTx,
    sessionId: string,
    pathHead: string,
    olderThan: SQL,
    visibility?: HistoryVisibility
  ): LegacyTaskPlanHistoryItem[] {
    const parts = sessionMessagePartsTable
    const rows = database
      .select({
        messageId: sessionMessagesTable.id,
        partId: parts.id,
        payload: parts.payload
      })
      .from(sessionMessagesTable)
      .innerJoin(parts, eq(parts.messageId, sessionMessagesTable.id))
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.role, 'assistant'),
          inArray(sessionMessagesTable.id, agentSessionPathIds(sessionId, pathHead)),
          olderThan,
          historyVisibilitySql(visibility),
          or(eq(parts.type, 'dynamic-tool'), sql`${parts.type} LIKE 'tool-%'`),
          or(
            and(
              sql`json_extract(${parts.payload}, '$.callProviderMetadata.cherry.canonicalTool.kind') = 'task_control'`,
              sql`json_extract(${parts.payload}, '$.callProviderMetadata.cherry.canonicalTool.action') IN ('create', 'update', 'list')`
            ),
            inArray(sql`json_extract(${parts.payload}, '$.toolName')`, LEGACY_INCREMENTAL_TASK_DYNAMIC_NAMES),
            inArray(parts.type, LEGACY_INCREMENTAL_TASK_STATIC_TYPES)
          )
        )
      )
      .orderBy(...sessionMessageOrdering(database, sessionId, 'asc').orderBy, asc(parts.seq))
      .all()
    if (!rows.length) return []

    const groupedRows: { id: string; data: { parts: CherryMessagePart[] }; partIds: string[] }[] = []
    for (const row of rows) {
      let message = groupedRows.at(-1)
      if (message?.id !== row.messageId) {
        message = { id: row.messageId, data: { parts: [] }, partIds: [] }
        groupedRows.push(message)
      }
      message.data.parts.push(row.payload)
      message.partIds.push(row.partId)
    }
    return groupedRows.map((row) => ({
      id: row.id,
      role: 'assistant',
      parts: normalizeStoredMessageParts(row.data.parts),
      partIds: row.partIds
    }))
  }

  private toHistoryMessages(
    database: DbOrTx,
    sessionId: string,
    storedRows: SessionMessage[],
    deferToolOutputs?: boolean,
    readPrior?: () => readonly LegacyTaskPlanHistoryItem[]
  ): AgentSessionMessageEntity[] {
    const parents = storedRows.flatMap((row) => (row.parentId ? [row.parentId] : []))
    const siblings = parents.length
      ? database
          .select({ id: sessionMessagesTable.id, parentId: sessionMessagesTable.parentId })
          .from(sessionMessagesTable)
          .where(
            and(
              eq(sessionMessagesTable.sessionId, sessionId),
              inArray(sessionMessagesTable.parentId, parents),
              sql`json_type(${sessionMessagesTable.data}, '$.managedScheduleRunId') IS NULL`,
              sql`json_extract(${sessionMessagesTable.delivery}, '$.projectEvent.recordOnly') IS NOT 1`,
              sql`json_extract(${sessionMessagesTable.data}, '$.stagedFollowup') IS NULL`
            )
          )
          // Unary + keeps the planner on parent_idx instead of scanning the session through session_created_id_idx.
          .orderBy(asc(sql`+${sessionMessagesTable.createdAt}`), asc(sql`+${sessionMessagesTable.id}`))
          .all()
      : []
    const siblingsByParent = new Map<string | null, string[]>()
    for (const sibling of siblings) {
      const group = siblingsByParent.get(sibling.parentId)
      if (group) group.push(sibling.id)
      else siblingsByParent.set(sibling.parentId, [sibling.id])
    }
    const hydratedRows = deferToolOutputs ? storedRows : hydrateAgentSessionMessageRowsTx(database, storedRows)
    const prepared = hydratedRows.map((row) => {
      const entity = this.rowToEntity(row)
      let partIds = row.partIds
      let partPositions = row.partPositions
      let parts = entity.data.parts
      if (deferToolOutputs && parts) {
        const normalized = normalizeStoredMessagePartsWithIds(parts, row.partIds, row.partPositions)
        parts = normalized.parts
        partIds = normalized.partIds
        partPositions = normalized.partPositions
      }
      return {
        row,
        entity,
        historyItem: {
          id: entity.id,
          role: entity.role,
          parts,
          partIds,
          partPositions
        }
      }
    })

    const planItems = prepared.map(({ historyItem }) => historyItem)
    // Replay oldest-first without changing the newest-first page returned to the caller.
    synthesizeLegacyHistoryTaskPlans(planItems.toReversed(), readPrior, (messageId, parts, partIds) =>
      hydrateAgentSessionMessagePartRefsTx(database, messageId, parts, partIds, isIncrementalTaskPlanPart)
    )

    return prepared.map(({ row, entity }, index) => {
      const item = planItems[index]
      if (item.parts !== undefined) {
        const parts =
          deferToolOutputs && entity.role === 'assistant'
            ? projectMessagePartsForRenderer(item.parts, buildAgentSessionTopicId(sessionId), entity.id, item.partIds)
            : item.parts
        entity.data = {
          ...entity.data,
          parts
        }
      }
      return {
        ...entity,
        ...(item.partIds && { partIds: item.partIds, partPositions: item.partPositions }),
        siblings: siblingsByParent.get(row.parentId) ?? []
      }
    })
  }

  listApprovalMessages(sessionId: string, visibility?: HistoryVisibility): AgentSessionMessageEntity[] {
    const database = application.get('DbService').getDb()
    this.assertActiveSession(database, sessionId)
    const rows = database
      .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          sql`exists (
        select 1 from agent_session_message_part as part
        where part.message_id = ${sessionMessagesTable.id} and json_extract(part.payload, '$.approval.id') is not null
      )`,
          historyVisibilitySql(visibility)
        )
      )
      .orderBy(...sessionMessageOrdering(application.get('DbService').getDb(), sessionId, 'desc').orderBy)
      .all()
    return hydrateAgentSessionMessageRowsTx(database, attachAgentSessionMessagePartsTx(database, rows)).map((row) =>
      this.rowToEntity(row)
    )
  }

  deleteSessionMessage(sessionId: string, messageId: string, visibility?: HistoryVisibility): void {
    if (!messageId) {
      throw DataApiErrorFactory.validation({ messageId: ['must not be empty'] })
    }
    const result = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          this.assertMessageTargetTx(tx, sessionId, messageId, visibility)
          return this.deleteSessionMessageTx(tx, sessionId, messageId)
        }),
      defaultHandlersFor('Message', messageId)
    )
    if (result.rowsAffected === 0) {
      throw DataApiErrorFactory.notFound('Message', messageId)
    }
    notifyDataApiDataChange([
      { endpoint: '/agent-sessions/:sessionId/messages', kind: 'membership', routeParams: { sessionId } },
      ...(result.hasLocalTurnUsage || result.hasLocalSessionCost
        ? [{ endpoint: '/ai-usage-records/local' as const, kind: 'membership' as const }]
        : []),
      ...(result.hasLocalSessionCost
        ? [{ endpoint: '/agent-sessions/:sessionId/cost' as const, routeParams: { sessionId } }]
        : [])
    ])
  }

  getSessionMessage(
    sessionId: string,
    messageId: string,
    options: AgentSessionMessageReadQuery & { visibility?: HistoryVisibility; branchHead?: string } = {}
  ): AgentSessionMessageEntity {
    const database = application.get('DbService').getDb()
    this.assertActiveSession(database, sessionId)
    const row = this.findExistingMessageRow(
      database,
      sessionId,
      messageId,
      options.deferToolOutputs,
      options.visibility,
      options.branchHead
    )
    if (!row || row.role === 'root') throw DataApiErrorFactory.notFound('Message', messageId)
    if (options.deferToolOutputs) {
      // Imported detail reads project just the requested message, even when the list replays its history.
      const readPrior =
        row.role === 'assistant' && !row.provenance
          ? () =>
              this.readPriorTaskPlanHistory(
                database,
                sessionId,
                row.id,
                sessionMessageOrdering(database, sessionId, 'desc').whereRow(row),
                options.visibility
              )
          : undefined
      return withoutCoordinatedRouting(
        this.toHistoryMessages(database, sessionId, [row], true, readPrior)[0],
        options.visibility
      )
    }
    return withoutCoordinatedRouting(
      this.rowToEntity(hydrateAgentSessionMessageRowsTx(database, [row])[0]),
      options.visibility
    )
  }

  /** Reads compact stored parts by default. Task-plan replay can resolve archived incremental task results. */
  getStoredMessageParts(sessionId: string, messageId: string, options?: { hydrateTaskPlanOutputs?: boolean }) {
    const database = application.get('DbService').getDb()
    this.assertActiveSession(database, sessionId)
    const parts = sessionMessagePartsTable
    const rows = database
      .select({ partId: parts.id, pos: parts.pos, payload: parts.payload })
      .from(sessionMessagesTable)
      .leftJoin(parts, eq(parts.messageId, sessionMessagesTable.id))
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.id, messageId),
          ne(sessionMessagesTable.role, 'root')
        )
      )
      .orderBy(asc(parts.seq))
      .all()
    if (!rows.length) throw DataApiErrorFactory.notFound('Message', messageId)
    const topicId = buildAgentSessionTopicId(sessionId)
    const entries = rows.flatMap(({ partId, pos, payload }) => {
      if (partId === null || payload === null) return []
      const part = this.bindStoredPart(payload, topicId, messageId, partId)
      return [{ partId, ...(pos === null ? {} : { pos }), payload: part }]
    })
    if (!options?.hydrateTaskPlanOutputs || !entries.length) return entries
    const payloads = entries.map((entry) => entry.payload)
    const hydrated = hydrateAgentSessionMessagePartRefsTx(
      database,
      messageId,
      payloads,
      entries.map((entry) => entry.partId),
      isIncrementalTaskPlanPart
    )
    if (hydrated === payloads) return entries
    return entries.map((entry, index) => ({ ...entry, payload: hydrated[index] }))
  }

  getStoredMessagePart(sessionId: string, messageId: string, partId: string): CherryMessagePart | undefined {
    const database = application.get('DbService').getDb()
    const parts = sessionMessagePartsTable
    const row = database
      .select({ payload: parts.payload })
      .from(parts)
      .where(and(eq(parts.id, partId), eq(parts.messageId, messageId), eq(parts.sessionId, sessionId)))
      .get()
    return row ? this.bindStoredPart(row.payload, buildAgentSessionTopicId(sessionId), messageId, partId) : undefined
  }

  findStoredToolOwners(sessionId: string, toolCallId: string) {
    return this.findStoredToolOwnersTx(application.get('DbService').getDb(), sessionId, toolCallId)
  }

  findStoredToolOwnersTx(tx: DbOrTx, sessionId: string, toolCallId: string) {
    const parts = sessionMessagePartsTable
    return tx
      .select({ messageId: parts.messageId })
      .from(parts)
      .where(
        and(
          eq(parts.sessionId, sessionId),
          sql`(${parts.type} = 'dynamic-tool' OR ${parts.type} LIKE 'tool-%')`,
          sql`${parts.payload} ->> '$.toolCallId' = ${toolCallId}`
        )
      )
      .groupBy(parts.messageId)
      .all()
  }

  getStoredMessagePartFacts(sessionId: string, messageId: string) {
    const parts = sessionMessagePartsTable
    const tool = sql`${parts.type} = 'dynamic-tool' OR ${parts.type} LIKE 'tool-%'`
    const task = eq(parts.type, 'data-agent-task-event')
    return application
      .get('DbService')
      .getDb()
      .select({
        partId: parts.id,
        pos: parts.pos,
        type: parts.type,
        toolCallId: sql<string | null>`CASE WHEN ${tool} THEN json_extract(${parts.payload}, '$.toolCallId') END`,
        dataId: sql<
          string | null
        >`CASE WHEN ${parts.type} LIKE 'data-%' THEN json_extract(${parts.payload}, '$.id') END`,
        state: sql<string | null>`CASE WHEN ${tool} THEN json_extract(${parts.payload}, '$.state') END`,
        approvalId: sql<string | null>`CASE WHEN ${tool} THEN json_extract(${parts.payload}, '$.approval.id') END`,
        approved: sql<0 | 1 | null>`CASE WHEN ${tool} THEN json_extract(${parts.payload}, '$.approval.approved') END`,
        approvalReason: sql<
          string | null
        >`CASE WHEN ${tool} THEN json_extract(${parts.payload}, '$.approval.reason') END`,
        taskToolUseId: sql<
          string | null
        >`CASE WHEN ${task} THEN json_extract(${parts.payload}, '$.data.toolUseId') END`,
        taskStatus: sql<string | null>`CASE WHEN ${task} THEN json_extract(${parts.payload}, '$.data.status') END`
      })
      .from(parts)
      .where(and(eq(parts.sessionId, sessionId), eq(parts.messageId, messageId)))
      .orderBy(asc(parts.seq))
      .all()
  }

  private bindStoredPart(
    part: CherryMessagePart,
    topicId: string,
    messageId: string,
    partId: string
  ): CherryMessagePart {
    return isToolUIPart(part) &&
      (part.state === 'output-available' || part.state === 'output-error') &&
      isDeferredToolOutput(toolResultValue(part))
      ? projectMessagePartForRenderer(part, topicId, messageId, undefined, partId)
      : part
  }

  resolveToolResultMessageId(sessionId: string, partId: string, toolCallId: string): string | undefined {
    const part = sessionMessagePartsTable
    return application
      .get('DbService')
      .getDb()
      .select({ messageId: part.messageId })
      .from(part)
      .where(
        and(
          eq(part.id, partId),
          eq(part.sessionId, sessionId),
          sql`json_extract(${part.payload}, '$.toolCallId') = ${toolCallId}`
        )
      )
      .get()?.messageId
  }

  getSessionToolOutputRange(
    sessionId: string,
    messageId: string,
    toolCallId: string,
    cursor: number,
    partId?: string
  ): { bytes: Buffer; hasMore: boolean } | undefined | null {
    const database = application.get('DbService').getDb()
    this.assertActiveSession(database, sessionId)
    const limit = 256 * 1024
    const body = storedToolOutput(partId)
    const row = database
      .select({
        bytes: sql<Buffer>`substr(cast(${body} as blob), ${cursor + 1}, ${limit + 4})`,
        total: sql<number>`length(cast(${body} as blob))`
      })
      .from(sessionToolOutputsTable)
      .where(
        and(
          eq(sessionToolOutputsTable.sessionId, sessionId),
          eq(sessionToolOutputsTable.messageId, messageId),
          eq(sessionToolOutputsTable.toolCallId, toolCallId),
          partId ? sql`${sessionToolOutputsTable.partId} IN (${partId}, '')` : undefined
        )
      )
      .orderBy(desc(sessionToolOutputsTable.partId))
      .limit(1)
      .get()
    if (!row) return undefined
    if (cursor > row.total || (row.bytes.length && (row.bytes[0] & 0xc0) === 0x80)) return null
    return { bytes: row.bytes, hasMore: cursor + row.bytes.length < row.total }
  }

  getSessionToolOutput(
    sessionId: string,
    messageId: string,
    toolCallId: string,
    partId?: string
  ): { found: true; output: unknown } | { found: false } {
    const database = application.get('DbService').getDb()
    this.assertActiveSession(database, sessionId)
    const row = database
      .select({ output: storedToolOutput(partId).mapWith(sessionToolOutputsTable.output) })
      .from(sessionToolOutputsTable)
      .where(
        and(
          eq(sessionToolOutputsTable.messageId, messageId),
          eq(sessionToolOutputsTable.toolCallId, toolCallId),
          partId ? sql`${sessionToolOutputsTable.partId} IN (${partId}, '')` : undefined,
          eq(sessionToolOutputsTable.sessionId, sessionId)
        )
      )
      .orderBy(desc(sessionToolOutputsTable.partId))
      .limit(1)
      .get()
    if (row) return { found: true, output: row.output }
    const message = this.findExistingMessageRow(database, sessionId, messageId, Boolean(partId))
    const parts = message?.data.parts
    const isTerminalTool = (candidate: CherryMessagePart) =>
      isToolUIPart(candidate) &&
      candidate.toolCallId === toolCallId &&
      (candidate.state === 'output-available' || candidate.state === 'output-error')
    const part = partId
      ? (parts?.find((candidate, index) => message?.partIds?.[index] === partId && isTerminalTool(candidate)) ??
        parts?.find(isTerminalTool))
      : parts?.find(isTerminalTool)
    if (!part || !isToolUIPart(part) || (part.state !== 'output-error' && part.state !== 'output-available'))
      return { found: false }
    const output = toolResultValue(part)
    return isDeferredToolOutput(output) ? { found: false } : { found: true, output }
  }

  getSessionCost(sessionId: string): AgentSessionCostSnapshot | null {
    const db = application.get('DbService').getDb()
    this.assertActiveSession(db, sessionId)
    const row = db
      .select({ snapshot: sql<string>`json_extract(${sessionMessagesTable.data}, '$.localSessionCost')` })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          sql`json_valid(${sessionMessagesTable.data}) AND json_type(${sessionMessagesTable.data}, '$.localSessionCost') = 'object'`
        )
      )
      .orderBy(desc(sessionMessagesTable.createdAt), desc(sessionMessagesTable.id))
      .limit(1)
      .get()
    return row ? AgentSessionCostSnapshotSchema.parse(JSON.parse(row.snapshot)) : null
  }

  saveSessionCost(sessionId: string, snapshot: AgentSessionCostSnapshot): void {
    const db = application.get('DbService').getDb()
    const latestMessage = db
      .select({ id: sessionMessagesTable.id })
      .from(sessionMessagesTable)
      .where(and(eq(sessionMessagesTable.sessionId, sessionId), ne(sessionMessagesTable.role, 'root')))
      .orderBy(desc(sessionMessagesTable.createdAt), desc(sessionMessagesTable.id))
      .limit(1)
    const result = db
      .update(sessionMessagesTable)
      .set({
        data: sql`json_set(${sessionMessagesTable.data}, '$.localSessionCost', json(${JSON.stringify(snapshot)}))`
      })
      .where(inArray(sessionMessagesTable.id, latestMessage))
      .run()
    if (result.changes > 0) {
      notifyDataApiDataChange([
        { endpoint: '/ai-usage-records/local', kind: 'membership' },
        { endpoint: '/agent-sessions/:sessionId/cost', routeParams: { sessionId } },
        { endpoint: '/agent-sessions/:sessionId/messages', kind: 'projection', routeParams: { sessionId } }
      ])
    }
  }

  updateSessionMessage(
    sessionId: string,
    messageId: string,
    dto: UpdateAgentSessionMessageDto,
    visibility?: HistoryVisibility
  ): AgentSessionMessageEntity {
    const message = application.get('DbService').withWriteTx((tx) => {
      this.assertActiveSession(tx, sessionId)
      const existing = this.findExistingMessageRow(tx, sessionId, messageId, false, visibility)
      if (!existing || existing.data.managedScheduleRunId) throw DataApiErrorFactory.notFound('Message', messageId)
      if (AGENT_SESSION_DELIVERY_RECOVERABLE_STATUSES.some((status) => status === existing.deliveryStatus))
        throw DataApiErrorFactory.resourceLocked('Message', messageId, 'an in-flight Session delivery')
      if (existing.inputContextId || existing.data.stagedFollowup || existing.role === 'root')
        throw DataApiErrorFactory.resourceLocked('Message', messageId, 'native input binding')
      if (changesOpenAssignmentHistoryTx(tx, sessionId, [messageId]))
        throw DataApiErrorFactory.resourceLocked('Message', messageId, 'an open project assignment')

      const updatedAt = Date.now()
      // PATCH callers send partial data (usually just parts); shallow-merge so
      // omitted keys like main-authoritative turnOptions survive the update.
      const mergedData: AgentSessionMessageData = publicMessageData({ ...existing.data, ...dto.data })
      if (
        visibility === 'desktop' &&
        existing.delivery?.coordinated &&
        !preservesHandoffTx(tx, existing, mergedData.parts ?? [])
      )
        throw DataApiErrorFactory.resourceLocked('Message', messageId, 'coordinated delivery content')
      delete mergedData.localTurnUsage
      if (existing.data.localTurnUsage) mergedData.localTurnUsage = existing.data.localTurnUsage
      delete mergedData.localSessionCost
      if (existing.data.localSessionCost) mergedData.localSessionCost = existing.data.localSessionCost
      retainAssistantMetadata(mergedData, existing.data)
      if (existing.data.deliveryReplyAnchor) mergedData.deliveryReplyAnchor = existing.data.deliveryReplyAnchor
      if (existing.data.coordinatedWork) mergedData.coordinatedWork = true
      this.invalidateForkPrefixTx(tx, sessionId, messageId)
      const incomingBody = MessagePartBody.fromFreshParts(mergedData.parts ?? [])
      const { storedBody, offloaded, retainedArchiveKeys, hasDeferredInput } = this.extractMessageToolOutputs(
        sessionId,
        messageId,
        incomingBody
      )
      const stored = splitAgentSessionMessageData(mergedData)
      const [updated] = tx
        .update(sessionMessagesTable)
        .set({ data: stored.data, updatedAt })
        .where(and(eq(sessionMessagesTable.id, messageId), eq(sessionMessagesTable.sessionId, sessionId)))
        .returning()
        .all()
      replaceAgentSessionMessagePartsTx(tx, { sessionId, messageId, body: storedBody, timestampMs: updatedAt })
      syncMessageToolOutputsTx(tx, sessionId, messageId, offloaded, retainedArchiveKeys, true, updatedAt)
      replaceAgentSessionMessageFileRefsTx(tx, messageId, mergedData)
      agentSessionService.touchUpdatedAtTx(tx, sessionId, updatedAt)
      return this.rowToEntity({
        ...updated,
        provenance: existing.provenance,
        data: hasDeferredInput
          ? hydrateAgentSessionMessageDataTx(tx, messageId, mergedData, incomingBody.partIds())
          : mergedData
      })
    })
    notifyDataApiDataChange([
      { endpoint: '/agent-sessions/:sessionId/messages', kind: 'projection', routeParams: { sessionId } }
    ])
    agentSessionService.notifySessionUpdated(sessionId)
    return withoutCoordinatedRouting(message, visibility)
  }

  deleteSessionMessageTx(
    tx: DbOrTx,
    sessionId: string,
    messageId: string
  ): { rowsAffected: number; hasLocalTurnUsage?: boolean; hasLocalSessionCost?: boolean } {
    const existing = tx
      .select({
        role: sessionMessagesTable.role,
        parentId: sessionMessagesTable.parentId,
        inputContextId: sessionMessagesTable.inputContextId,
        deliveryStatus: sessionMessagesTable.deliveryStatus,
        coordinated: coordinatedDeliverySql(sessionMessagesTable.delivery),
        managedSchedule: sql<string | null>`json_type(${sessionMessagesTable.data}, '$.managedScheduleRunId')`,
        localTurnUsageType: sql<string | null>`json_type(${sessionMessagesTable.data}, '$.localTurnUsage')`,
        localSessionCostType: sql<string | null>`json_type(${sessionMessagesTable.data}, '$.localSessionCost')`
      })
      .from(sessionMessagesTable)
      .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.id, messageId)))
      .get()
    if (AGENT_SESSION_DELIVERY_RECOVERABLE_STATUSES.some((status) => status === existing?.deliveryStatus)) {
      throw DataApiErrorFactory.resourceLocked('Message', messageId, 'an in-flight Session delivery')
    }
    if (existing?.managedSchedule) throw DataApiErrorFactory.notFound('Message', messageId)
    if (existing?.role === 'root')
      throw DataApiErrorFactory.resourceLocked('Message', messageId, 'the conversation root')
    const ownsPendingReply = tx
      .select({ id: sessionMessagesTable.id })
      .from(sessionMessagesTable)
      .where(
        and(
          sql`json_extract(${sessionMessagesTable.data}, '$.deliveryReplyAnchor') = ${messageId}`,
          inArray(sessionMessagesTable.deliveryStatus, ['accepted', 'delivering'])
        )
      )
      .limit(1)
      .get()
    if (existing?.inputContextId || ownsPendingReply) {
      throw DataApiErrorFactory.resourceLocked('Message', messageId, 'native input binding')
    }
    if (existing && changesOpenAssignmentHistoryTx(tx, sessionId, [messageId], true))
      throw DataApiErrorFactory.resourceLocked('Message', messageId, 'an open project assignment')
    this.invalidateForkPrefixTx(tx, sessionId, messageId)
    if (existing) {
      agentSessionContextService.removeRootMessagesTx(tx, sessionId, [messageId])
      tx.update(sessionMessagesTable)
        .set({
          parentId: existing.parentId,
          // A reply may inherit its privacy solely from the handoff being removed.
          data: existing.coordinated
            ? sql`CASE WHEN ${sessionMessagesTable.role} = 'assistant'
                THEN json_set(${sessionMessagesTable.data}, '$.coordinatedWork', json('true'))
                ELSE ${sessionMessagesTable.data} END`
            : undefined
        })
        .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.parentId, messageId)))
        .run()
      tx.update(sessionTable)
        .set({ activeNodeId: existing.parentId })
        .where(and(eq(sessionTable.id, sessionId), eq(sessionTable.activeNodeId, messageId)))
        .run()
    }
    const result = tx
      .delete(sessionMessagesTable)
      .where(and(eq(sessionMessagesTable.id, messageId), eq(sessionMessagesTable.sessionId, sessionId)))
      .run()
    if (result.changes) {
      deleteMessageProvenanceTx(tx, sessionId, messageId)
      refreshImportedHistoryMessageCountTx(tx, sessionId)
    }
    return {
      rowsAffected: result.changes,
      hasLocalTurnUsage: existing?.localTurnUsageType === 'object',
      hasLocalSessionCost: existing?.localSessionCostType === 'object'
    }
  }

  /** Legacy orphans plus native agent types whose caller owns restart terminalization. */
  findCrashOrphanedAssistantMessages(nativeKinds: readonly AgentSessionContextRuntimeKind[] = []): Array<{
    id: string
    sessionId: string
    data: AgentSessionMessageEntity['data']
  }> {
    const database = application.get('DbService').getDb()
    const rows = database
      .select({
        id: sessionMessagesTable.id,
        sessionId: sessionMessagesTable.sessionId,
        data: sessionMessagesTable.data
      })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.role, 'assistant'),
          // OR over a correlated EXISTS forces a full message scan; this UNION lets each arm hit its index.
          sql<boolean>`${sessionMessagesTable.id} in (
            select id from agent_session_message where role = 'assistant' and status = 'pending'
            union
            select part.message_id from agent_session_message_part as part
            where json_extract(part.payload, '$.state') = 'approval-requested'
          )`,
          canRepairAfterCrash(nativeKinds),
          sql`json_type(${sessionMessagesTable.data}, '$.managedScheduleRunId') IS NULL`,
          sql`NOT EXISTS (
            SELECT 1 FROM agent_session_message AS delivery_message
            WHERE delivery_message.delivery_status = 'delivering'
              AND delivery_message.delivery_turn_ref = ${sessionMessagesTable.id}
          )`,
          sql`NOT EXISTS (
            SELECT 1 FROM agent_task_run AS scheduled
            WHERE scheduled.assistant_message_id = ${sessionMessagesTable.id}
              AND scheduled.target_session_id = ${sessionMessagesTable.sessionId}
              AND scheduled.status = 'running' AND scheduled.plan_revision IS NOT NULL
          )`,
          sql`NOT EXISTS (
            SELECT 1 FROM agent_session_message AS awareness_input
            JOIN agent_task_run AS awareness_run ON awareness_run.owner_awareness_input_id = awareness_input.id
            WHERE awareness_input.session_id = ${sessionMessagesTable.sessionId}
              AND awareness_input.reply_id = ${sessionMessagesTable.id}
              AND awareness_input.data ->> '$.paScheduleWake' = awareness_run.id
              AND awareness_run.plan_revision IS NOT NULL
          )`
        )
      )
      .all()
    return hydrateAgentSessionMessageRowsTx(database, attachAgentSessionMessagePartsTx(database, rows))
  }

  /**
   * Boot reconcile of crash-orphaned `pending` rows: resolve each row to `error` (with the
   * caller's terminalized `data`) and discard only legacy resume tokens, atomically.
   * A crashed turn leaves the external CLI session in an untrusted state — resuming it can replay
   * a runaway execution (#18281) — so the next connection must start without a token.
   */
  resolveCrashOrphanedMessages(
    messages: Array<{ id: string; data: AgentSessionMessageEntity['data'] }>,
    sessionIds: string[] = [],
    sentinelKey: TerminalSentinelKey = 'turn.orphaned_by_restart'
  ): void {
    if (messages.length === 0) return
    const reclaimed = application.get('DbService').withWriteTx((tx) => {
      const updatedAt = Date.now()
      const legacyCrashedSessionIds = new Set<string>()
      for (const message of messages) {
        const [existing] = attachAgentSessionMessagePartsTx(
          tx,
          tx
            .select({
              id: sessionMessagesTable.id,
              sessionId: sessionMessagesTable.sessionId,
              contextId: sessionMessagesTable.contextId,
              data: sessionMessagesTable.data
            })
            .from(sessionMessagesTable)
            .where(and(eq(sessionMessagesTable.id, message.id), eq(sessionMessagesTable.role, 'assistant')))
            .all()
        )
        if (!existing) continue
        if (existing.contextId) {
          // Only a crashed turn already bound to an active legacy context (no input_context_id)
          // leaves external CLI state untrusted (#18281); pre-start placeholders must not invalidate
          // clean migrated or forked active contexts.
          const isUntrustedLegacyContext = tx
            .select({ id: agentSessionContextTable.id })
            .from(agentSessionContextTable)
            .where(
              and(
                eq(agentSessionContextTable.id, existing.contextId),
                eq(agentSessionContextTable.sessionId, existing.sessionId),
                eq(agentSessionContextTable.status, 'active'),
                sql`NOT EXISTS (
                  SELECT 1 FROM agent_session_message AS m
                  WHERE m.session_id = ${agentSessionContextTable.sessionId}
                    AND m.input_context_id = ${agentSessionContextTable.id}
                )`
              )
            )
            .limit(1)
            .get()
          if (isUntrustedLegacyContext) legacyCrashedSessionIds.add(existing.sessionId)
        }
        const incomingParts = attachTerminalSentinelPart(message.data.parts, sentinelKey)
        const incomingBody = MessagePartBody.fromFreshParts(incomingParts)
        const { storedBody, offloaded, retainedArchiveKeys } = this.extractMessageToolOutputs(
          existing.sessionId,
          message.id,
          incomingBody
        )
        const stored = splitAgentSessionMessageData(message.data)
        stripAssistantMetadata(stored.data)
        stored.data.coordinatedWork = existing.data.coordinatedWork
        stored.data.managedScheduleRunId = existing.data.managedScheduleRunId
        tx.update(sessionMessagesTable)
          .set({ status: 'error', data: stored.data, updatedAt })
          .where(and(eq(sessionMessagesTable.id, message.id), eq(sessionMessagesTable.role, 'assistant')))
          .run()
        replaceAgentSessionMessagePartsTx(tx, {
          sessionId: existing.sessionId,
          messageId: message.id,
          body: storedBody,
          timestampMs: updatedAt
        })
        syncMessageToolOutputsTx(tx, existing.sessionId, message.id, offloaded, retainedArchiveKeys, true, updatedAt)
      }
      const discardSessionIds = [...new Set(sessionIds)].filter((id) => legacyCrashedSessionIds.has(id))
      if (discardSessionIds.length === 0) return []
      const updatedContexts: AgentSessionContextRow[] = []
      for (const idChunk of chunk(discardSessionIds, SQLITE_INARRAY_CHUNK)) {
        updatedContexts.push(
          ...tx
            .update(agentSessionContextTable)
            .set({
              status: 'reclaimable',
              handoffStatus: 'none',
              handoffCutoffMessageId: null,
              updatedAt
            })
            .where(
              and(
                inArray(agentSessionContextTable.sessionId, idChunk),
                ne(agentSessionContextTable.status, 'reclaimable'),
                sql`json_type(${agentSessionContextTable.projectionState}, '$.managedSchedule') IS NULL`,
                sql`NOT EXISTS (
                  SELECT 1 FROM agent_session_message AS m
                  WHERE m.session_id = ${agentSessionContextTable.sessionId}
                    AND m.input_context_id = ${agentSessionContextTable.id}
                )`
              )
            )
            .returning()
            .all()
        )
      }
      return updatedContexts
    })
    if (reclaimed.length > 0) agentSessionContextService.notifyReclaimable(reclaimed)
  }

  /** Best-effort terminalization after a live assistant persistence failure. */
  markAssistantMessageTerminalError(
    sessionId: string,
    messageId: string,
    reason: TerminalSentinelKey | SerializedError = 'turn.persist_failed'
  ): void {
    const changed = application.get('DbService').withWriteTx((tx) => {
      const [existing] = attachAgentSessionMessagePartsTx(
        tx,
        tx
          .select({
            id: sessionMessagesTable.id,
            sessionId: sessionMessagesTable.sessionId,
            data: sessionMessagesTable.data
          })
          .from(sessionMessagesTable)
          .where(
            and(
              eq(sessionMessagesTable.sessionId, sessionId),
              eq(sessionMessagesTable.id, messageId),
              eq(sessionMessagesTable.role, 'assistant'),
              eq(sessionMessagesTable.status, 'pending')
            )
          )
          .all(),
        true
      )
      if (!existing) return 0
      const updatedAt = Date.now()
      const result = tx
        .update(sessionMessagesTable)
        .set({ status: 'error', updatedAt })
        .where(
          and(
            eq(sessionMessagesTable.sessionId, sessionId),
            eq(sessionMessagesTable.id, messageId),
            eq(sessionMessagesTable.role, 'assistant'),
            eq(sessionMessagesTable.status, 'pending')
          )
        )
        .run()
      if (result.changes > 0) {
        const nextParts = attachErrorPartIfMissing(existing.data.parts, reason)
        if (nextParts.length !== existing.data.parts.length) {
          const entries: MessagePartEntry[] = existing.data.parts.map((payload, index) => [
            asMessagePartId(existing.partIds![index]),
            { payload, pos: existing.partPositions?.[index] ?? null }
          ])
          entries.push([newMessagePartId(), { payload: nextParts.at(-1)!, pos: null }])
          replaceAgentSessionMessagePartsTx(tx, {
            sessionId,
            messageId,
            body: MessagePartBody.fromEntries(entries, { sessionId, messageId }),
            timestampMs: updatedAt
          })
        }
      }
      return result.changes
    })
    if (changed > 0) this.publishDeliveryChange(sessionId, messageId, 'projection')
  }

  protectNativeFollowupFiles(
    sessionId: string,
    contextId: string,
    messageId: string,
    parts: CherryMessagePart[]
  ): boolean {
    return application.get('DbService').withWriteTx((tx) => {
      const row = this.findExistingMessageRow(tx, sessionId, messageId)
      if (row?.role !== 'user' || row.inputContextId !== contextId || row.delivery || !row.data.stagedFollowup)
        return false
      // Keep new files reachable if the native commit succeeds before desktop projection.
      replaceAgentSessionMessageFileRefsTx(tx, messageId, { parts }, true)
      return true
    })
  }

  releaseNativeFollowupFiles(sessionId: string, messageId: string): void {
    application.get('DbService').withWriteTx((tx) => this.releaseNativeFollowupFilesTx(tx, sessionId, messageId))
  }

  private releaseNativeFollowupFilesTx(tx: DbOrTx, sessionId: string, messageId: string): void {
    const row = this.findExistingMessageRow(tx, sessionId, messageId)
    if (row) replaceAgentSessionMessageFileRefsTx(tx, messageId, row.data)
  }

  applyNativeFollowupEdit(
    sessionId: string,
    contextId: string,
    messageId: string,
    edit: CherryMessagePart[] | Extract<CherryMessagePart, { type: 'text' }>
  ): void {
    const changed = application.get('DbService').withWriteTx((tx) => {
      const row = this.findExistingMessageRow(tx, sessionId, messageId, true)
      if (
        row?.role !== 'user' ||
        row.inputContextId !== contextId ||
        row.delivery ||
        row.status !== 'success' ||
        row.pos != null ||
        row.replyId
      )
        return false
      const previous = row.data.parts
      const previousIds = row.partIds!
      let parts: CherryMessagePart[]
      let partIds: string[]
      if (Array.isArray(edit)) {
        parts = edit
        const idsByPart = new Map<string, string[]>()
        previous.forEach((part, index) => {
          const key = JSON.stringify(part)
          const ids = idsByPart.get(key) ?? []
          ids.push(previousIds[index])
          idsByPart.set(key, ids)
        })
        partIds = parts.map((part) => idsByPart.get(JSON.stringify(part))?.shift() ?? uuidv7())
      } else {
        const index = previous.findIndex((part) => part.type === 'text')
        if (index < 0) return false
        parts = previous.map((part, i) => (i === index ? edit : part))
        partIds = previousIds
      }
      if (JSON.stringify(previous) === JSON.stringify(parts)) return false
      const updatedAt = Date.now()
      this.invalidateForkPrefixTx(tx, sessionId, messageId)
      tx.update(sessionMessagesTable).set({ updatedAt }).where(eq(sessionMessagesTable.id, messageId)).run()
      const body = MessagePartBody.fromParallel(parts, partIds, undefined, { sessionId, messageId })
      replaceAgentSessionMessagePartsTx(tx, { sessionId, messageId, body, timestampMs: updatedAt })
      replaceAgentSessionMessageFileRefsTx(tx, messageId, { parts })
      return true
    })
    if (changed) this.publishDeliveryChange(sessionId, messageId, 'projection')
  }

  /** A `paused` user message is one the runtime withdrew before the agent received it. */
  markUserMessageUnsentTx(
    tx: DbOrTx,
    sessionId: string,
    messageId: string,
    contextId?: string | null
  ): 'membership' | 'projection' | undefined {
    const changed = tx
      .update(sessionMessagesTable)
      .set({ status: 'paused', updatedAt: Date.now() })
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.id, messageId),
          eq(sessionMessagesTable.role, 'user'),
          eq(sessionMessagesTable.status, 'success'),
          contextId
            ? and(
                eq(sessionMessagesTable.inputContextId, contextId),
                isNull(sessionMessagesTable.replyId),
                isNull(sessionMessagesTable.deliveryStatus)
              )
            : contextId === null
              ? isNull(sessionMessagesTable.inputContextId)
              : undefined
        )
      )
      .run()
    if (!changed.changes) return
    return this.publishStagedFollowupTx(tx, sessionId, messageId, contextId ?? undefined) ? 'membership' : 'projection'
  }

  notifyUnsentMessageChange(sessionId: string, messageId: string, change: 'membership' | 'projection'): void {
    this.publishDeliveryChange(sessionId, messageId, change)
    notifyDataApiDataChange([{ endpoint: '/pa/conversation' }])
  }

  markUserMessageUnsent(sessionId: string, messageId: string, contextId?: string | null): void {
    const change = application
      .get('DbService')
      .withWriteTx((tx) => this.markUserMessageUnsentTx(tx, sessionId, messageId, contextId))
    if (change) this.notifyUnsentMessageChange(sessionId, messageId, change)
  }

  private rowToEntity(
    row: Omit<SessionMessageRow, 'data'> & {
      data: AgentSessionMessageData
      partIds?: string[]
      partPositions?: (number | null)[]
    }
  ): AgentSessionMessageEntity {
    const role =
      row.role === 'user' && row.provenance?.source === 'codex' && row.provenance.isSetup ? 'system' : row.role
    const formatted =
      row.provenance?.source === 'claude-code'
        ? presentClaudeHistory(row.data)
        : row.provenance?.source === 'codex'
          ? presentCodexHistory(row.data, role)
          : row.data
    const presented = row.provenance
      ? presentImportedTools(row.provenance.source, row.id, role, formatted, row.status)
      : { role, data: formatted }
    return {
      id: row.id,
      sessionId: row.sessionId,
      ...(row.partIds && { partIds: row.partIds, partPositions: row.partPositions }),
      role: presented.role as AgentSessionMessageEntity['role'],
      data: publicMessageData(presented.data),
      ...(row.provenance ? { provenance: row.provenance } : {}),
      searchableText: row.searchableText,
      status: row.status as AgentSessionMessageEntity['status'],
      modelId: row.modelId,
      messageSnapshot: row.messageSnapshot,
      stats: row.stats,
      pos: row.pos,
      replyId: row.replyId,
      delivery:
        row.delivery && row.deliveryStatus
          ? {
              ...row.delivery,
              status: row.deliveryStatus,
              inReplyTo: row.deliveryInReplyTo,
              turnRef: row.deliveryTurnRef
            }
          : null,
      createdAt: timestampToISO(row.createdAt),
      updatedAt: timestampToISO(row.updatedAt)
    }
  }

  getLastRuntimeResumeToken(sessionId: string, messageId?: string): string | null {
    const db = application.get('DbService').getDb()
    const head = messageId ?? getAgentSessionHead(db, sessionId)
    if (!head) return null
    const branchContext = agentSessionContextService.resolveBranchContextTx(db, sessionId, head).branchContext?.row
    return branchContext && branchContext.status === 'active' ? branchContext.nativeThreadId : null
  }

  /**
   * Every native thread identity still claimed by a non-reclaimable context —
   * the keep-set for the agent orphan sweep (zero reads of message.runtime_resume_token).
   * Trashed sessions retain `active`/`pending` contexts until purge cascade-deletes them,
   * while superseded cross-harness contexts transition to `reclaimable` so autoGC can reclaim them.
   */
  listAllRuntimeResumeTokens(): Set<string> {
    return agentSessionContextService.listActiveNativeThreadIds()
  }

  listRuntimeResumeTokensBySession(sessionIds: readonly string[]): Map<string, Set<string>> {
    const tokensBySession = new Map<string, Set<string>>()
    if (sessionIds.length === 0) return tokensBySession
    const db = application.get('DbService').getDb()
    const owners = [
      ...new Map(
        chunk([...sessionIds], SQLITE_INARRAY_CHUNK)
          .flatMap((idChunk) =>
            db
              .select({ id: sessionTable.id, owner: sessionTable.ownerSessionId })
              .from(sessionTable)
              .where(or(inArray(sessionTable.id, idChunk), inArray(sessionTable.ownerSessionId, idChunk)))
              .all()
          )
          .map((row) => [row.id, row] as const)
      ).values()
    ]
    if (!owners.length) return tokensBySession
    const requested = new Set(sessionIds)
    const destinations = new Map(
      owners.map(({ id, owner }) => [id, [id, owner].filter((key): key is string => !!key && requested.has(key))])
    )
    const collect = (sessionId: string, token: string | null) => {
      if (!token) return
      for (const owner of destinations.get(sessionId) ?? []) {
        const tokens = tokensBySession.get(owner) ?? new Set<string>()
        tokens.add(token)
        tokensBySession.set(owner, tokens)
      }
    }
    for (const idChunk of chunk(
      owners.map(({ id }) => id),
      SQLITE_INARRAY_CHUNK
    )) {
      const bindings = db
        .select({
          sessionId: agentSessionContextTable.sessionId,
          nativeThreadId: agentSessionContextTable.nativeThreadId
        })
        .from(agentSessionContextTable)
        .where(
          and(
            inArray(agentSessionContextTable.sessionId, idChunk),
            inArray(agentSessionContextTable.status, ['pending', 'active'])
          )
        )
        .all()
      for (const binding of bindings) {
        collect(binding.sessionId, binding.nativeThreadId)
      }
    }
    return tokensBySession
  }

  // ── Persistence methods ──────────────────────────────────────────

  private assertActiveSession(db: DbOrTx, sessionId: string): void {
    const [session] = db
      .select({ id: sessionTable.id })
      .from(sessionTable)
      .where(and(eq(sessionTable.id, sessionId), isNull(sessionTable.deletedAt)))
      .limit(1)
      .all()
    if (!session) throw DataApiErrorFactory.notFound('Session', sessionId)
  }

  private findExistingMessageRow(
    db: DbOrTx,
    sessionId: string,
    messageId: string,
    includePartIds = false,
    visibility?: HistoryVisibility,
    branchHead?: string
  ): SessionMessage | null {
    const rows = db
      .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.id, messageId),
          branchHead
            ? inArray(
                sessionMessagesTable.id,
                agentSessionPathIds(sessionId, branchHead, { stopAtContextBoundary: true })
              )
            : undefined,
          historyVisibilitySql(visibility)
        )
      )
      .limit(1)
      .all()

    return attachAgentSessionMessagePartsTx(db, rows, includePartIds)[0] ?? null
  }

  private withParts(db: DbOrTx, row: SessionMessageRow): SessionMessage {
    return attachAgentSessionMessagePartsTx(db, [row])[0]
  }

  private resolveExistingModelIdTx(
    db: DbOrTx,
    modelId: string | null | undefined,
    target: { sessionId: string; messageId: string }
  ): string | null {
    if (modelId == null) return null
    if (db.select({ id: userModelTable.id }).from(userModelTable).where(eq(userModelTable.id, modelId)).get())
      return modelId
    logger.warn('Clearing dangling modelId while saving agent session message', { ...target, modelId })
    return null
  }

  private resolveExistingContextIdTx(
    db: DbOrTx,
    sessionId: string,
    contextId: string | null,
    messageId: string
  ): string | null {
    if (contextId == null) return null
    const context = db
      .select({ id: agentSessionContextTable.id })
      .from(agentSessionContextTable)
      .where(and(eq(agentSessionContextTable.id, contextId), eq(agentSessionContextTable.sessionId, sessionId)))
      .get()
    if (context) return context.id
    logger.warn('Clearing dangling contextId while saving agent session message', { sessionId, messageId, contextId })
    return null
  }

  private buildForeignKeyReferenceErrorTx(
    db: DbOrTx,
    messageId: string,
    { sessionId, parentId, modelId, contextId }: MessageWriteReferences
  ) {
    const missing = (resource: string, id: string) =>
      Object.assign(
        DataApiErrorFactory.dataInconsistent(
          'AgentSessionMessage',
          `Cannot save message '${messageId}' in session '${sessionId}': referenced ${resource} '${id}' not found`
        ),
        missingReferenceDetails(sessionId, resource, id)
      )
    if (!db.select({ id: sessionTable.id }).from(sessionTable).where(eq(sessionTable.id, sessionId)).get())
      return missing('Session', sessionId)
    if (
      parentId != null &&
      !db
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.id, parentId)))
        .get()
    )
      return missing('Message parent', parentId)
    if (
      modelId != null &&
      !db.select({ id: userModelTable.id }).from(userModelTable).where(eq(userModelTable.id, modelId)).get()
    )
      return missing('Model', modelId)
    if (
      contextId != null &&
      !db
        .select({ id: agentSessionContextTable.id })
        .from(agentSessionContextTable)
        .where(eq(agentSessionContextTable.id, contextId))
        .get()
    )
      return missing('Agent session context', contextId)
    return missing('Referenced record', 'unknown')
  }

  private messageWriteSqliteHandlers(db: DbOrTx, messageId: string, refs: MessageWriteReferences) {
    return {
      ...defaultHandlersFor('Message', messageId),
      foreignKey: () => this.buildForeignKeyReferenceErrorTx(db, messageId, refs)
    } satisfies SqliteErrorHandlers
  }

  private upsertMessage(
    db: DbOrTx,
    params: SaveAgentSessionMessageParams,
    timestampMs = Date.now()
  ): SavedAgentSessionMessage {
    const { sessionId, runtimeStats, message } = params
    const messageId = message.id ?? uuidv7()
    const status = message.status ?? 'success'

    if (!message.role) {
      throw DataApiErrorFactory.validation({ role: ['is required'] }, 'Message payload missing role')
    }

    if (!isUuid(messageId)) {
      throw DataApiErrorFactory.validation({ id: ['must be a UUID'] }, 'Agent session message id must be a UUID')
    }

    const existingRow = this.findExistingMessageRow(db, sessionId, messageId)
    const data: AgentSessionMessageData = publicMessageData(message.data)
    delete data.localTurnUsage
    if (params.localTurnUsage ?? existingRow?.data.localTurnUsage)
      data.localTurnUsage = params.localTurnUsage ?? existingRow?.data.localTurnUsage
    delete data.localSessionCost
    const sessionCost = params.localSessionCost ?? existingRow?.data.localSessionCost
    if (sessionCost) data.localSessionCost = sessionCost
    if (params.coordinatorInput) data.coordinatorInput = params.coordinatorInput
    if (params.deliveryReplyAnchor) data.deliveryReplyAnchor = params.deliveryReplyAnchor
    if (message.delivery?.coordinated || existingRow?.data.coordinatedWork) data.coordinatedWork = true

    const managedScheduleRunId = existingRow?.data.managedScheduleRunId ?? params.managedScheduleRunId
    if (managedScheduleRunId) {
      data.coordinatedWork = true
      data.managedScheduleRunId = managedScheduleRunId
    }
    const resolvedContextId =
      existingRow?.contextId ??
      this.resolveExistingContextIdTx(
        db,
        sessionId,
        (message.role as string) === 'root' ? null : (params.contextId ?? params.nativeContextId ?? null),
        messageId
      )

    // A stream can retain a model ID after ON DELETE SET NULL has cleared the placeholder.
    const modelId =
      existingRow && (message.modelId === undefined || message.modelId === existingRow.modelId)
        ? existingRow.modelId
        : this.resolveExistingModelIdTx(db, message.modelId, { sessionId, messageId })

    if (
      managedScheduleRunId &&
      (!resolvedContextId ||
        (params.nativeContextId && params.nativeContextId !== resolvedContextId) ||
        (params.contextId && params.contextId !== resolvedContextId))
    )
      throw DataApiErrorFactory.notFound('Scheduled reply')
    const incomingBody =
      params.partBody ??
      MessagePartBody.fromParallel(data.parts ?? [], params.partIds, params.positions, { sessionId, messageId })
    data.parts = [...incomingBody.parts()]

    if (existingRow) {
      if (existingRow.data.deliveryReplyAnchor) data.deliveryReplyAnchor = existingRow.data.deliveryReplyAnchor
      if (existingRow.data.nativePlaced) data.nativePlaced = true
      if (existingRow.data.locallyHandled) data.locallyHandled = true
      if (existingRow.data.stagedFollowup) data.stagedFollowup = true
      retainAssistantMetadata(data, existingRow.data)
      if (existingRow.data.coordinatorInput) data.coordinatorInput = existingRow.data.coordinatorInput
      const { storedBody, offloaded, retainedArchiveKeys, hasDeferredInput } = this.extractMessageToolOutputs(
        sessionId,
        messageId,
        incomingBody,
        params.unchangedToolCallIds
      )
      const storedParts = [...storedBody.parts()]
      if (
        existingRow.inputContextId &&
        (JSON.stringify(existingRow.data.parts) !== JSON.stringify(storedParts) || message.role !== existingRow.role)
      ) {
        throw DataApiErrorFactory.resourceLocked('Message', messageId, 'native input binding')
      }
      const updatedAtMs = timestampMs
      const savedSnapshot =
        message.messageSnapshot === undefined ? existingRow.messageSnapshot : message.messageSnapshot
      const messageSnapshot =
        params.answeredModel && savedSnapshot ? withAnsweredModel(savedSnapshot, params.answeredModel) : savedSnapshot
      const stats = mergeMessageRuntimeStats(existingRow.stats, runtimeStats) ?? null
      const delivery = message.delivery === undefined ? existingRow.delivery : message.delivery
      const deliveryStatus = message.deliveryStatus === undefined ? existingRow.deliveryStatus : message.deliveryStatus
      const deliveryTurnRef =
        message.deliveryTurnRef === undefined ? existingRow.deliveryTurnRef : message.deliveryTurnRef
      const deliveryInReplyTo =
        message.deliveryInReplyTo === undefined ? existingRow.deliveryInReplyTo : message.deliveryInReplyTo
      const deliverySenderSessionId =
        message.deliverySenderSessionId === undefined
          ? existingRow.deliverySenderSessionId
          : message.deliverySenderSessionId
      const activityTimestamp = isAssistantActivityTransition({
        existingStatus: existingRow.status,
        role: message.role,
        status
      })
        ? timestampMs
        : null

      const stored = splitAgentSessionMessageData({ ...data, parts: storedParts })
      withSqliteErrors(
        () =>
          db
            .update(sessionMessagesTable)
            .set({
              role: message.role,
              status,
              ...(existingRow.contextId === null && resolvedContextId ? { contextId: resolvedContextId } : {}),
              data: stored.data,
              modelId,
              messageSnapshot,
              stats,
              delivery,
              deliveryStatus,
              deliveryTurnRef,
              deliveryInReplyTo,
              deliverySenderSessionId,
              updatedAt: updatedAtMs
            })
            .where(eq(sessionMessagesTable.id, existingRow.id))
            .run(),
        this.messageWriteSqliteHandlers(db, messageId, {
          sessionId,
          parentId: existingRow.parentId,
          modelId,
          contextId: resolvedContextId
        })
      )
      if (resolvedContextId && params.runtimeAnchor !== undefined) {
        if (existingRow.contextId && params.contextId && existingRow.contextId !== params.contextId) {
          logger.warn('Assistant context mismatch while persisting checkpoint', {
            sessionId,
            messageId: existingRow.id,
            existingContextId: existingRow.contextId,
            runtimeContextId: params.contextId
          })
        }
        agentSessionContextService.saveCheckpointTx(db, resolvedContextId, existingRow.id, params.runtimeAnchor)
      }
      replaceAgentSessionMessagePartsTx(db, {
        sessionId,
        messageId: existingRow.id,
        body: storedBody,
        timestampMs: updatedAtMs
      })
      syncMessageToolOutputsTx(db, sessionId, existingRow.id, offloaded, retainedArchiveKeys, true, updatedAtMs)
      replaceAgentSessionMessageFileRefsTx(db, existingRow.id, data)

      return {
        entity: this.rowToEntity({
          ...existingRow,
          contextId: existingRow.contextId ?? resolvedContextId,
          role: message.role,
          status,
          data: hasDeferredInput
            ? hydrateAgentSessionMessageDataTx(db, existingRow.id, data, incomingBody.partIds())
            : data,
          searchableText: existingRow.searchableText,
          modelId,
          messageSnapshot,
          stats,
          delivery,
          deliveryStatus,
          deliveryTurnRef,
          deliveryInReplyTo,
          deliverySenderSessionId,
          updatedAt: updatedAtMs
        }),
        dataChange: 'projection',
        managedSchedule: !!managedScheduleRunId,
        activityTimestamp: managedScheduleRunId ? null : activityTimestamp
      }
    }

    let parentId: string
    try {
      // Check the session first even when the caller supplies a parent.
      const head = getAgentSessionHead(db, sessionId)
      parentId = params.parentId ?? head ?? ensureAgentSessionRootTx(db, sessionId)
      validateAgentSessionParent(
        db,
        sessionId,
        parentId,
        managedScheduleRunId ? (resolvedContextId ?? undefined) : undefined
      )
    } catch (error) {
      if (isDataApiResourceNotFoundError(error, 'Session') || isDataApiResourceNotFoundError(error, 'Message parent')) {
        const { resource, id } = error.details ?? {}
        if (resource && id) Object.assign(error, missingReferenceDetails(sessionId, resource, id))
      }
      throw error
    }
    const { storedBody, offloaded, retainedArchiveKeys, hasDeferredInput } = this.extractMessageToolOutputs(
      sessionId,
      messageId,
      incomingBody
    )
    const stored = splitAgentSessionMessageData({ ...data, parts: [...storedBody.parts()] })
    const insertData: InsertSessionMessageRow = {
      parentId,
      id: messageId,
      sessionId,
      role: message.role,
      contextId: resolvedContextId,
      status,
      data: params.stageFollowup ? { ...stored.data, stagedFollowup: true } : stored.data,
      modelId,
      messageSnapshot: message.messageSnapshot,
      stats: mergeMessageRuntimeStats(undefined, runtimeStats) ?? null,
      delivery: message.delivery,
      deliveryStatus: message.deliveryStatus,
      deliveryTurnRef: message.deliveryTurnRef,
      deliveryInReplyTo: message.deliveryInReplyTo,
      deliverySenderSessionId: message.deliverySenderSessionId,
      createdAt: timestampMs,
      updatedAt: timestampMs
    }

    const [saved] = withSqliteErrors(
      () => db.insert(sessionMessagesTable).values(insertData).returning().all(),
      this.messageWriteSqliteHandlers(db, messageId, { sessionId, parentId, modelId, contextId: resolvedContextId })
    )
    if (resolvedContextId && params.runtimeAnchor !== undefined) {
      agentSessionContextService.saveCheckpointTx(db, resolvedContextId, saved.id, params.runtimeAnchor)
    }
    replaceAgentSessionMessagePartsTx(db, {
      sessionId,
      messageId: saved.id,
      body: storedBody,
      timestampMs
    })
    syncMessageToolOutputsTx(db, sessionId, saved.id, offloaded, retainedArchiveKeys, false, timestampMs)
    replaceAgentSessionMessageFileRefsTx(db, saved.id, data)
    const onBranch = !params.stageFollowup && !managedScheduleRunId && !saved.delivery?.projectEvent?.recordOnly
    if (onBranch) advanceAgentSessionHeadTx(db, sessionId, parentId, saved.id)
    return {
      entity: this.rowToEntity({
        ...saved,
        data: hasDeferredInput ? hydrateAgentSessionMessageDataTx(db, saved.id, data, incomingBody.partIds()) : data
      }),
      dataChange: 'membership',
      managedSchedule: !!managedScheduleRunId,
      activityTimestamp: onBranch && isConversationActivityRole(message.role) ? timestampMs : null
    }
  }

  private saveMessageTx(
    db: DbOrTx,
    params: SaveAgentSessionMessageParams,
    timestampMs = Date.now()
  ): SavedAgentSessionMessage & { supersededContexts?: readonly AgentSessionContextRow[] } {
    const result = this.upsertMessage(db, params, timestampMs)
    let supersededContexts: readonly AgentSessionContextRow[] | undefined
    if (params.nativeContextId && params.nativeThreadId) {
      supersededContexts = agentSessionContextService.confirmBranchTx(
        db,
        params.nativeContextId,
        params.sessionId,
        result.entity.id,
        params.nativeThreadId
      ).superseded
    }
    if (!result.managedSchedule && !result.entity.delivery?.projectEvent?.recordOnly)
      agentSessionService.touchUpdatedAtTx(db, params.sessionId, timestampMs)
    if (result.activityTimestamp !== null) {
      agentSessionService.advanceLastActivityAtTx(db, params.sessionId, result.activityTimestamp)
    }
    return { ...result, ...(supersededContexts?.length ? { supersededContexts } : {}) }
  }

  saveMessage(
    params: SaveAgentSessionMessageParams,
    options: SaveAgentSessionMessageOptions = {}
  ): AgentSessionMessageEntity {
    const { db, publishDataChange } = options
    const timestampMs = Date.now()
    const persist = (tx: DbOrTx) => {
      const saved = this.saveMessageTx(tx, params, timestampMs)
      if (options.projection) agentSessionContextService.saveRootProjectionTx(tx, params.sessionId, options.projection)
      return saved
    }
    if (db) return persist(db).entity
    const result = application.get('DbService').withWriteTx(persist)
    if (result.supersededContexts?.length) agentSessionContextService.notifyReclaimable(result.supersededContexts)
    if (!params.stageFollowup) this.publishSavedMessage(params.sessionId, result, publishDataChange)
    return result.entity
  }

  private publishSavedMessage(sessionId: string, result: SavedAgentSessionMessage, publishDataChange?: boolean): void {
    if (result.entity.role === 'assistant') {
      aiUsageRecordService.refreshMessageProjection(
        { kind: 'agent-session', id: result.entity.id },
        { publishDataChange: !publishDataChange }
      )
    }
    if (result.managedSchedule) return
    if (result.activityTimestamp !== null && !publishDataChange) {
      agentSessionService.notifyReadModelChange([sessionId], 'projection')
    }
    if (publishDataChange) {
      notifyDataApiDataChange([
        ...(result.entity.data.localTurnUsage || result.entity.data.localSessionCost
          ? [{ endpoint: '/ai-usage-records/local' as const, kind: 'membership' as const }]
          : []),
        ...(result.entity.data.localSessionCost
          ? [{ endpoint: '/agent-sessions/:sessionId/cost' as const, routeParams: { sessionId } }]
          : []),
        ...agentSessionReadModelEffects(result.activityTimestamp !== null ? [sessionId] : [], 'projection'),
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: result.dataChange,
          routeParams: { sessionId: sessionId },
          entityIds: [result.entity.id]
        },
        { endpoint: '/agent-sessions/:sessionId/messages/:messageId', entityIds: [result.entity.id] }
      ])
    }
    agentSessionService.notifySessionUpdated(sessionId)
  }

  importMessagesTx(
    tx: DbOrTx,
    sessionId: string,
    rows: readonly (Omit<InsertSessionMessageRow, 'sessionId' | 'data'> & {
      id: string
      updatedAt: number
      data: AgentSessionMessageData
      provenance: MessageProvenance
    })[]
  ): void {
    if (this.hasSessionMessages(sessionId)) throw new Error('session_not_empty')
    let parentId = ensureAgentSessionRootTx(tx, sessionId)
    for (const { provenance, ...row } of rows) {
      const { data, parts } = splitAgentSessionMessageData(row.data)
      stripAssistantMetadata(data)
      tx.insert(sessionMessagesTable)
        .values({ ...row, data, sessionId, parentId })
        .run()
      replaceAgentSessionMessagePartsTx(tx, { sessionId, messageId: row.id, parts, timestampMs: row.updatedAt })
      setMessageProvenanceTx(tx, sessionId, row.id, provenance)
      advanceAgentSessionHeadTx(tx, sessionId, parentId, row.id)
      parentId = row.id
    }
  }

  /** Reconciles a child archive's proven source order without editing a product conversation branch. */
  orderChildArchiveTx(tx: DbOrTx, sessionId: string, order: readonly string[], removed: readonly string[] = []): void {
    const session = tx.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()
    if (!session?.ownerSessionId) throw new Error('Only owned child archives can reconcile message order')
    const rows = tx
      .select({ id: sessionMessagesTable.id, parentId: sessionMessagesTable.parentId, role: sessionMessagesTable.role })
      .from(sessionMessagesTable)
      .where(eq(sessionMessagesTable.sessionId, sessionId))
      .all()
    const byId = new Map(rows.filter((row) => row.role !== 'root').map((row) => [row.id, row]))
    const priorPath = new Set(
      readAgentSessionAncestry(tx, sessionId, session.activeNodeId ?? ensureAgentSessionRootTx(tx, sessionId)).map(
        (row) => row.id
      )
    )
    const ordered = new Set(order)
    const removedIds = new Set(removed)
    if (
      ordered.size !== order.length ||
      order.some((id) => !byId.has(id)) ||
      [...priorPath].some((id) => byId.has(id) && !ordered.has(id) && !removedIds.has(id))
    )
      throw new Error('Child archive order must retain messages without explicit removal')
    let parentId = ensureAgentSessionRootTx(tx, sessionId)
    for (const id of order) {
      if (byId.get(id)!.parentId !== parentId)
        tx.update(sessionMessagesTable).set({ parentId }).where(eq(sessionMessagesTable.id, id)).run()
      parentId = id
    }
    tx.update(sessionTable).set({ activeNodeId: parentId }).where(eq(sessionTable.id, sessionId)).run()
  }

  saveMessagesTx(
    tx: DbOrTx,
    params: CreateAgentSessionMessagesDto & {
      parentId?: string
      contextId?: string
      managedScheduleRunId?: string
      unchangedToolCallIds?: ReadonlyMap<string, ReadonlySet<string>>
      partIdsByMessage?: ReadonlyMap<string, readonly string[]>
    },
    expectedAgent?: string | { id: string; updatedAt: string; model: string | null; type: string }
  ): AgentSessionMessageEntity[] {
    const { sessionId, messages } = params
    this.assertExpectedAgentTx(tx, sessionId, expectedAgent)
    const timestampMs = Date.now()
    let parentId = params.parentId
    if (params.managedScheduleRunId) {
      const context = params.contextId ? agentSessionContextService.contextTx(tx, params.contextId) : undefined
      const marker = context?.projectionState?.managedSchedule
      if (
        !context ||
        context.sessionId !== sessionId ||
        context.status === 'reclaimable' ||
        marker?.v !== 1 ||
        marker.retired !== undefined ||
        !parentId ||
        messages.length !== 2 ||
        messages[0].role !== 'user' ||
        messages[1].role !== 'assistant'
      )
        throw DataApiErrorFactory.notFound('Scheduled input')
    }
    const saved = messages.map((message, index) => {
      const result = this.upsertMessage(
        tx,
        {
          sessionId,
          contextId: params.contextId,
          managedScheduleRunId: params.managedScheduleRunId,
          message,
          parentId,
          unchangedToolCallIds: message.id ? params.unchangedToolCallIds?.get(message.id) : undefined,
          partIds: message.id ? params.partIdsByMessage?.get(message.id) : undefined
        },
        timestampMs
      )
      if (index < messages.length - 1)
        parentId = params.managedScheduleRunId ? result.entity.id : this.branchTip(sessionId, result.entity.id, tx)
      return result
    })
    const activityTimestamp = saved.reduce<number | null>(
      (latest, result) =>
        result.activityTimestamp === null
          ? latest
          : latest === null
            ? result.activityTimestamp
            : Math.max(latest, result.activityTimestamp),
      null
    )
    if (!params.managedScheduleRunId) agentSessionService.touchUpdatedAtTx(tx, sessionId, timestampMs)
    if (activityTimestamp !== null) {
      agentSessionService.advanceLastActivityAtTx(tx, sessionId, activityTimestamp)
    }
    return saved.map((result) => result.entity)
  }

  private normalizeDeliveryParts(input: DeliveryPayload): DeliveryMessagePart[] {
    if ('parts' in input && input.parts !== undefined) {
      if (!Array.isArray(input.parts) || input.parts.length === 0) {
        throw DataApiErrorFactory.validation({ parts: ['must not be empty'] })
      }
      return input.parts.map((part) => {
        if (!part || typeof part !== 'object') {
          throw DataApiErrorFactory.validation({ parts: ['invalid delivery part'] })
        }
        if (part.type === 'text') {
          const text = typeof part.text === 'string' ? part.text.trim() : ''
          if (!text) throw DataApiErrorFactory.validation({ parts: ['text part must not be empty'] })
          return { ...part, text }
        }
        if (part.type === 'file') {
          if (
            typeof part.url !== 'string' ||
            part.url.trim().length === 0 ||
            typeof part.mediaType !== 'string' ||
            part.mediaType.trim().length === 0
          ) {
            throw DataApiErrorFactory.validation({ parts: ['file part requires url and mediaType'] })
          }
          return part
        }
        if (part.type === SCHEDULED_RUN_REPORT_PART_TYPE) {
          const parsed = ScheduledRunReportPartDataSchema.safeParse(part.data)
          const report = parsed.success ? parsed.data.report.trim() : ''
          if (!parsed.success || !report) {
            throw DataApiErrorFactory.validation({ parts: ['invalid scheduled run report part'] })
          }
          return createScheduledRunReportPart({ ...parsed.data, report })
        }
        throw DataApiErrorFactory.validation({
          parts: [`unsupported delivery part type: ${String((part as { type?: unknown }).type)}`]
        })
      })
    }

    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (!content) throw DataApiErrorFactory.validation({ content: ['must not be empty'] })
    return [{ type: 'text', text: content }]
  }

  /**
   * Persist one cross-session user message and its trusted sender/receiver envelope atomically.
   * The caller supplies only its runtime-bound identity; both addresses are re-read in this
   * transaction so a stale or forged tool context cannot impersonate another Session.
   */
  acceptSessionDelivery(
    input: {
      senderAgentId: string
      senderSessionId: string
      senderMessageId?: string
      receiverSessionId: string
      replyPolicy?: AgentSessionDeliveryReplyPolicy
      wakeupKind?: 'mcp-task' | 'mcp-events'
      autoApproveHeadlessTools?: boolean
      readonlyEventTurn?: boolean
      permissionModeOverride?: AgentSessionDeliveryEnvelope['permissionModeOverride']
      beforePersist?: (tx: DbOrTx) => void
      onPersist?: (tx: DbOrTx, message: AgentSessionMessageEntity) => void
      scheduledRun?: AgentSessionScheduledRun
    } & DeliveryPayload
  ): AgentSessionMessageEntity {
    const parts = this.normalizeDeliveryParts(input)

    const { msg, created } = application.get('DbService').withWriteTx((tx) => {
      if (input.scheduledRun) {
        const existing = agentTaskRunService.getReportDeliveryTx(tx, input.scheduledRun.runId)
        if (existing?.reportSessionId && existing.reportMessageId) {
          const existingRow = this.findExistingMessageRow(tx, existing.reportSessionId, existing.reportMessageId)
          if (existingRow) {
            return { msg: this.rowToEntity(existingRow), created: false }
          }
        }
      }
      input.beforePersist?.(tx)
      if (input.scheduledRun) {
        this.assertScheduledReportReceiverTx(
          tx,
          input.receiverSessionId,
          input.senderAgentId,
          input.scheduledRun.taskId
        )
      }
      const msg = this.acceptSessionDeliveryTx(tx, { ...input, parts })
      input.onPersist?.(tx, msg)
      return { msg, created: true }
    })

    if (created) {
      this.publishDeliveryMutation(
        [{ sessionId: msg.sessionId, messageId: msg.id, kind: 'membership' }],
        [msg.sessionId]
      )
      if (input.scheduledRun) {
        agentTaskRunService.notifyRunChange(input.scheduledRun.taskId, input.scheduledRun.runId, 'projection')
      }
    }
    return msg
  }

  /**
   * A run captured its conversation before it started; the conversation may since have moved to
   * another Agent or been unbound from the task, so its report may go there only while the binding still holds.
   */
  private assertScheduledReportReceiverTx(tx: DbOrTx, sessionId: string, agentId: string, taskId: string): void {
    const [receiver] = tx
      .select({ agentId: sessionTable.agentId })
      .from(sessionTable)
      .where(and(eq(sessionTable.id, sessionId), isNull(sessionTable.deletedAt)))
      .limit(1)
      .all()
    if (receiver && (receiver.agentId !== agentId || !agentTaskConversationService.isBoundTx(tx, taskId, sessionId))) {
      throw new AgentSessionDeliveryRoutingError(
        AGENT_SESSION_DELIVERY_ERROR_CODES.TARGET_UNAVAILABLE,
        `Target Session is no longer bound to task ${taskId}: ${sessionId}`
      )
    }
  }

  /** Atomically create a Session and persist its first durable delivery. */
  createSessionWithDelivery(
    input: {
      delegation?: true
      senderAgentId: string
      senderSessionId: string
      senderMessageId?: string
      targetAgentId?: string
      sessionName: string
      workspace: CreateAgentSessionInput['workspace']
      environmentId?: string | null
      replyPolicy?: AgentSessionDeliveryReplyPolicy
      scheduledRun?: AgentSessionScheduledRun
    } & DeliveryPayload
  ): { session: AgentSessionEntity; message: AgentSessionMessageEntity } {
    const parts = this.normalizeDeliveryParts(input)

    const requestedSessionId = uuidv4()
    const persisted = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          if (input.scheduledRun) {
            const existing = agentTaskRunService.getReportDeliveryTx(tx, input.scheduledRun.runId)
            if (existing?.reportSessionId && existing.reportMessageId) {
              const [existingSession] = tx
                .select({ id: sessionTable.id })
                .from(sessionTable)
                .where(and(eq(sessionTable.id, existing.reportSessionId), isNull(sessionTable.deletedAt)))
                .limit(1)
                .all()
              const existingRow = existingSession
                ? this.findExistingMessageRow(tx, existing.reportSessionId, existing.reportMessageId)
                : undefined
              if (existingRow) {
                return { sessionId: existing.reportSessionId, message: this.rowToEntity(existingRow), created: false }
              }
            }
          }
          agentSessionService.createTx(
            tx,
            requestedSessionId,
            {
              agentId: input.targetAgentId ?? input.senderAgentId,
              name: input.sessionName,
              workspace: input.workspace
            },
            'conversation',
            Date.now(),
            null,
            null,
            input.environmentId ?? null
          )
          const message = this.acceptSessionDeliveryTx(tx, {
            senderAgentId: input.senderAgentId,
            senderSessionId: input.senderSessionId,
            senderMessageId: input.senderMessageId,
            receiverSessionId: requestedSessionId,
            parts,
            replyPolicy: input.replyPolicy ?? 'completion',
            ...(input.delegation ? { delegation: true as const } : {}),
            ...(input.scheduledRun ? { scheduledRun: input.scheduledRun } : {})
          })
          return { sessionId: requestedSessionId, message, created: true }
        }),
      {
        ...defaultHandlersFor('Session', requestedSessionId),
        foreignKey: () => DataApiErrorFactory.notFound('Agent or Workspace')
      }
    )

    const session = agentSessionService.getById(persisted.sessionId)
    if (persisted.created) {
      notifyDataApiDataChange([
        { endpoint: '/agent-sessions', kind: 'membership', entityIds: [persisted.sessionId] },
        ...(input.workspace.type === 'system'
          ? [{ endpoint: '/agent-workspaces' as const, kind: 'membership' as const, entityIds: [session.workspaceId] }]
          : []),
        { endpoint: '/agent-sessions/:sessionId/messages', kind: 'membership', entityIds: [persisted.message.id] }
      ])
      if (input.scheduledRun) {
        agentTaskRunService.notifyRunChange(input.scheduledRun.taskId, input.scheduledRun.runId, 'projection')
      }
    }
    return { session, message: persisted.message }
  }

  /** Main has already checked the exact coordinator and recipient in this transaction. */
  acceptCoordinatorDeliveryTx(
    tx: DbOrTx,
    input: {
      senderAgentId: string
      senderSessionId: string
      senderMessageId: string
      receiverSessionId: string
      receiverPurpose: 'worker' | 'ordinary'
      checkoutIdentity?: string
      parentId?: string
      permissionModeOverride?: AgentPermissionMode
    } & DeliveryPayload
  ) {
    return this.acceptSessionDeliveryTx(
      tx,
      {
        senderAgentId: input.senderAgentId,
        senderSessionId: input.senderSessionId,
        senderMessageId: input.senderMessageId,
        receiverSessionId: input.receiverSessionId,
        replyPolicy: 'completion',
        parts: this.normalizeDeliveryParts(input),
        ...(input.permissionModeOverride ? { permissionModeOverride: input.permissionModeOverride } : {})
      },
      { purpose: input.receiverPurpose, parentId: input.parentId, checkoutIdentity: input.checkoutIdentity }
    )
  }

  consumeCoveredSiblingReceiptTx(
    tx: DbOrTx,
    sessionId: string,
    receiptId: string,
    assistantMessageId: string
  ): boolean {
    const m = sessionMessagesTable
    return (
      tx
        .update(m)
        .set({
          deliveryStatus: 'consumed',
          replyId: assistantMessageId,
          deliveryTurnRef: null,
          delivery: sql`json_set(${m.delivery}, '$.statusAt', ${new Date().toISOString()})`
        })
        .where(
          and(
            eq(m.id, receiptId),
            eq(m.sessionId, sessionId),
            eq(m.deliveryStatus, 'accepted'),
            isNotNull(m.deliveryInReplyTo),
            coordinatedDeliverySql(m.delivery)
          )
        )
        .run().changes === 1
    )
  }

  coordinatorReceiptParentTx(
    tx: DbOrTx,
    sessionId: string,
    anchorId: string,
    deliveryId: string,
    peerSessionId: string
  ) {
    const route = managedCoordinatorAnchorTx(tx, sessionId, anchorId, { kind: 'receipt', deliveryId, peerSessionId })
    return route?.parentId ?? this.branchTip(sessionId, anchorId, tx)
  }

  /** The final notice publishes the same coordinator projections after this transaction commits. */
  retirePendingProjectProgressTx(tx: DbOrTx, sessionId: string, senderSessionId: string, startId: string): void {
    const m = sessionMessagesTable
    tx.update(m)
      .set({
        deliveryStatus: 'consumed',
        delivery: sql`json_set(${m.delivery}, '$.statusAt', ${new Date().toISOString()})`
      })
      .where(
        and(
          eq(m.sessionId, sessionId),
          eq(m.deliverySenderSessionId, senderSessionId),
          eq(m.deliveryStatus, 'accepted'),
          isNull(m.deliveryInReplyTo),
          coordinatedDeliverySql(m.delivery),
          sql`json_extract(${m.delivery}, '$.projectEvent.kind') = 'progress'`,
          sql`json_extract(${m.delivery}, '$.projectEvent.startId') = ${startId}`
        )
      )
      .run()
  }

  /** Fixed coordinators share private notices. The caller owns assignment authorization. */
  acceptCoordinatorNoticeTx(
    tx: DbOrTx,
    input: {
      senderAgentId: string
      senderSessionId: string
      senderMessageId: string
      receiverSessionId: string
      parentId?: string
      inReplyTo?: string
      projectEvent?: AgentSessionDeliveryEnvelope['projectEvent']
    } & DeliveryPayload
  ): AgentSessionMessageEntity {
    const { senderAgentId, senderSessionId, senderMessageId, receiverSessionId, parentId, inReplyTo, projectEvent } =
      input
    const sender = personalAssistantService.getCoordinatorBindingTx(tx, senderSessionId)
    const receiver = personalAssistantService.getCoordinatorBindingTx(tx, receiverSessionId)
    const fromGlobal = sender?.workspaceId === undefined
    if (
      !sender ||
      !receiver ||
      sender.agentId !== senderAgentId ||
      fromGlobal === (receiver.workspaceId === undefined) ||
      (!fromGlobal && !parentId) ||
      (fromGlobal && projectEvent && projectEvent.kind !== 'review')
    ) {
      throw new AgentSessionDeliveryRoutingError(
        AGENT_SESSION_DELIVERY_ERROR_CODES.SENDER_FORBIDDEN,
        'The fixed coordinator route is unavailable'
      )
    }

    if ((projectEvent?.kind === 'final' ? projectEvent.startId : undefined) !== inReplyTo) {
      throw DataApiErrorFactory.validation({ inReplyTo: ['must identify the start of the final reply'] })
    }
    if (inReplyTo !== undefined) {
      const start = this.findExistingMessageRow(tx, senderSessionId, inReplyTo)
      const envelope = start?.delivery
      if (
        !start ||
        start.role !== 'user' ||
        start.status !== 'success' ||
        !start.deliveryStatus ||
        start.deliveryInReplyTo !== null ||
        start.deliverySenderSessionId !== receiverSessionId ||
        !envelope?.coordinated ||
        envelope.projectEvent !== undefined ||
        envelope.delegation !== undefined ||
        envelope.scheduledRun !== undefined ||
        envelope.wakeupKind !== undefined ||
        envelope.autoApproveHeadlessTools !== undefined ||
        envelope.readonlyEventTurn !== undefined ||
        envelope.permissionModeOverride !== undefined ||
        envelope.replyPolicy !== 'none' ||
        envelope.sourceMessageId !== null ||
        envelope.sender.sessionId !== receiverSessionId ||
        envelope.sender.agentId !== receiver.agentId ||
        envelope.receiver.sessionId !== senderSessionId ||
        envelope.receiver.agentId !== senderAgentId ||
        !parentId ||
        !start.data.deliveryReplyAnchor ||
        !readAgentSessionAncestry(tx, receiverSessionId, parentId).some(
          (row) => row.id === start.data.deliveryReplyAnchor
        )
      ) {
        throw DataApiErrorFactory.notFound('Delivery', inReplyTo)
      }
    }

    const parts = this.normalizeDeliveryParts(input)
    if (parts.some((part) => part.type === SCHEDULED_RUN_REPORT_PART_TYPE)) {
      throw DataApiErrorFactory.validation({ parts: ['invalid coordinator notice part'] })
    }
    return this.acceptSessionDeliveryTx(
      tx,
      { senderAgentId, senderSessionId, senderMessageId, receiverSessionId, replyPolicy: 'none', parts },
      {
        purpose: 'coordinator',
        parentId,
        inReplyTo,
        ...(projectEvent && {
          projectEvent: {
            kind: projectEvent.kind,
            startId: projectEvent.startId,
            sourceId: projectEvent.sourceId,
            fingerprint: projectEvent.fingerprint,
            ...(projectEvent.kind === 'progress' && projectEvent.recordOnly && { recordOnly: true as const })
          }
        })
      }
    )
  }

  private acceptSessionDeliveryTx(
    tx: DbOrTx,
    input: {
      delegation?: true
      senderAgentId: string
      senderSessionId: string
      senderMessageId?: string
      receiverSessionId: string
      parts: DeliveryMessagePart[]
      replyPolicy?: AgentSessionDeliveryReplyPolicy
      wakeupKind?: 'mcp-task' | 'mcp-events'
      autoApproveHeadlessTools?: boolean
      readonlyEventTurn?: boolean
      permissionModeOverride?: AgentSessionDeliveryEnvelope['permissionModeOverride']
      scheduledRun?: AgentSessionScheduledRun
    },
    coordinator?: { parentId?: string } & (
      | { purpose: 'worker' | 'ordinary'; checkoutIdentity?: string }
      | { purpose: 'coordinator'; inReplyTo?: string; projectEvent?: AgentSessionDeliveryEnvelope['projectEvent'] }
    )
  ): AgentSessionMessageEntity {
    const [sender] = tx
      .select({ agentId: sessionTable.agentId, agentName: agentTable.name, sessionName: sessionTable.name })
      .from(sessionTable)
      .leftJoin(agentTable, and(eq(sessionTable.agentId, agentTable.id), isNull(agentTable.deletedAt)))
      .where(
        and(
          eq(sessionTable.id, input.senderSessionId),
          coordinator ? eq(sessionTable.purpose, 'coordinator') : ordinarySessionPurposeFilter,
          isNull(sessionTable.deletedAt)
        )
      )
      .limit(1)
      .all()
    if (!sender || sender.agentId !== input.senderAgentId || sender.agentName === null) {
      throw new AgentSessionDeliveryRoutingError(
        AGENT_SESSION_DELIVERY_ERROR_CODES.SENDER_FORBIDDEN,
        'The active runtime no longer owns the sender Session'
      )
    }

    const [receiverSession] = tx
      .select({ agentId: sessionTable.agentId, sessionName: sessionTable.name, workspaceId: sessionTable.workspaceId })
      .from(sessionTable)
      .where(
        and(
          eq(sessionTable.id, input.receiverSessionId),
          coordinator ? eq(sessionTable.purpose, coordinator.purpose) : ordinarySessionPurposeFilter,
          isNull(sessionTable.deletedAt)
        )
      )
      .limit(1)
      .all()
    if (!receiverSession) {
      throw new AgentSessionDeliveryRoutingError(
        AGENT_SESSION_DELIVERY_ERROR_CODES.TARGET_SESSION_NOT_FOUND,
        `Target Session not found: ${input.receiverSessionId}`
      )
    }
    if (!receiverSession.agentId) {
      throw new AgentSessionDeliveryRoutingError(
        AGENT_SESSION_DELIVERY_ERROR_CODES.TARGET_SESSION_ORPHANED,
        `Target Session has no Agent: ${input.receiverSessionId}`
      )
    }
    const [receiverAgent] = tx
      .select({ name: agentTable.name })
      .from(agentTable)
      .where(and(eq(agentTable.id, receiverSession.agentId), isNull(agentTable.deletedAt)))
      .limit(1)
      .all()
    if (!receiverAgent) {
      throw new AgentSessionDeliveryRoutingError(
        AGENT_SESSION_DELIVERY_ERROR_CODES.TARGET_AGENT_DELETED,
        `Target Agent is deleted: ${receiverSession.agentId}`
      )
    }

    const id = uuidv7()
    const statusAt = new Date().toISOString()
    const senderIdentity = {
      agentId: input.senderAgentId,
      sessionId: input.senderSessionId
    }
    const notice = coordinator?.purpose === 'coordinator' ? coordinator : undefined
    const delivery: AgentSessionDeliveryEnvelope = {
      version: 1,
      ...(coordinator && { coordinated: true as const }),
      ...(coordinator &&
        coordinator.purpose !== 'coordinator' &&
        coordinator.checkoutIdentity && { checkoutIdentity: coordinator.checkoutIdentity }),
      ...(notice?.projectEvent && { projectEvent: notice.projectEvent }),
      ...(input.delegation ? { delegation: true } : {}),
      ...(input.scheduledRun ? { scheduledRun: input.scheduledRun } : {}),
      sender: senderIdentity,
      receiver: {
        agentId: receiverSession.agentId,
        sessionId: input.receiverSessionId
      },
      senderSnapshot: {
        agentName: sender.agentName,
        sessionName: sender.sessionName
      },
      receiverSnapshot: {
        agentName: receiverAgent.name,
        sessionName: receiverSession.sessionName
      },
      replyPolicy: input.replyPolicy ?? 'none',
      sourceMessageId: null,
      outcome: null,
      error: null,
      statusAt,
      ...(input.wakeupKind ? { wakeupKind: input.wakeupKind } : {}),
      ...(input.autoApproveHeadlessTools !== undefined
        ? { autoApproveHeadlessTools: input.autoApproveHeadlessTools }
        : {}),
      ...(input.readonlyEventTurn !== undefined ? { readonlyEventTurn: input.readonlyEventTurn } : {}),
      ...(input.permissionModeOverride ? { permissionModeOverride: input.permissionModeOverride } : {})
    }

    const replyAnchor =
      input.senderMessageId ??
      getAgentSessionHead(tx, input.senderSessionId) ??
      ensureAgentSessionRootTx(tx, input.senderSessionId)
    const event = notice?.projectEvent
    const privateSource =
      coordinator &&
      managedCoordinatorAnchorTx(
        tx,
        input.senderSessionId,
        replyAnchor,
        event?.kind === 'review'
          ? { kind: 'review', deliveryId: event.startId, peerSessionId: input.receiverSessionId }
          : { kind: 'dispatch', workspaceId: receiverSession.workspaceId, purpose: coordinator.purpose }
      )
    if (privateSource) {
      const owner = personalAssistantService.getCoordinatorBindingTx(tx, input.senderSessionId)
      if (owner?.agentId !== input.senderAgentId || (event && event.kind !== 'review'))
        throw DataApiErrorFactory.notFound('Coordinator')
      if (notice) {
        const project = personalAssistantService.getCoordinatorBindingTx(tx, input.receiverSessionId)
        if (owner.workspaceId || !project?.workspaceId) throw DataApiErrorFactory.notFound('Project coordinator')
        assertProjectWorkAllowedTx(tx, project.workspaceId)
      } else {
        const target = assistantWorkService.resolveTargetTx(tx, input.senderSessionId, input.receiverSessionId)
        if (
          target.purpose !== 'worker' ||
          target.configuration.builtin_role !== BUILTIN_AGENT_ROLE.ASSISTANT ||
          target.environmentId ||
          (owner.workspaceId && owner.workspaceId !== target.workspaceId) ||
          this.hasSessionMessagesTx(tx, input.receiverSessionId)
        )
          throw DataApiErrorFactory.notFound('Scheduled worker')
        assertProjectWorkAllowedTx(tx, target.workspaceId)
      }
    }
    validateAgentSessionParent(tx, input.senderSessionId, replyAnchor, privateSource?.contextId)
    const scheduled =
      event && event.kind !== 'review' && coordinator?.parentId
        ? managedCoordinatorAnchorTx(tx, input.receiverSessionId, coordinator.parentId, {
            kind: 'receipt',
            deliveryId: event.startId,
            peerSessionId: input.senderSessionId
          })
        : undefined
    const saved = this.saveMessageTx(tx, {
      sessionId: input.receiverSessionId,
      deliveryReplyAnchor: replyAnchor,
      parentId: coordinator?.parentId,
      ...scheduled,
      message: {
        id,
        role: 'user',
        status: 'success',
        data: { parts: input.parts },
        delivery,
        // A recorded update has no pending turn for idle or restart recovery to claim.
        deliveryStatus: scheduled || event?.recordOnly ? 'consumed' : 'accepted',
        deliveryInReplyTo: notice?.inReplyTo ?? null,
        deliverySenderSessionId: senderIdentity.sessionId
      }
    }).entity
    if (input.scheduledRun) {
      agentTaskRunService.recordReportAcceptedTx(tx, input.scheduledRun.runId, {
        sessionId: saved.sessionId,
        messageId: saved.id
      })
      agentTaskConversationService.linkTx(tx, input.scheduledRun.taskId, saved.sessionId)
    }
    return saved
  }

  /**
   * A delivery that carries a task run's report settles the run's report state with it. A relay the
   * user stopped or the app interrupted counts as relayed, because the report reached the conversation.
   */
  private settleScheduledRunReportTx(
    tx: DbOrTx,
    delivery: AgentSessionDeliveryEnvelope,
    outcome: AgentSessionDeliveryOutcome
  ): AgentSessionScheduledRun | null {
    if (!delivery.scheduledRun) return null
    agentTaskRunService.recordReportOutcomeTx(
      tx,
      delivery.scheduledRun.runId,
      outcome === 'failed' ? 'relay-failed' : 'relayed'
    )
    return delivery.scheduledRun
  }

  /** On restart a staged Follow-up still belongs to its original parent, outside the visible path. */
  prepareCoordinatorReplayTx(tx: DbOrTx, sessionId: string, inputId: string): void {
    if (!this.getPendingCoordinatorInputTx(tx, sessionId, inputId))
      throw DataApiErrorFactory.resourceLocked('Message', inputId, 'a changed input')
    this.publishStagedFollowupTx(tx, sessionId, inputId)
  }

  /** Keep a verified terminal submission bound to Pi without holding the next coordinator turn. */
  confirmCoordinatorInputTx(
    tx: DbOrTx,
    sessionId: string,
    inputId: string,
    contextId: string,
    nativeInputId: string
  ): void {
    const owner = this.getCoordinatorInputOwnerTx(tx, sessionId)
    if (!nativeInputId || owner?.id !== inputId || owner.contextId !== contextId)
      throw DataApiErrorFactory.resourceLocked('Message', inputId, 'a changed input binding')
    const m = sessionMessagesTable
    tx.update(m)
      .set({ nativeInputId, data: sql`json_remove(${m.data}, '$.coordinatorInput')` })
      .where(and(eq(m.sessionId, sessionId), eq(m.id, inputId), eq(m.inputContextId, contextId)))
      .run()
  }

  /** Link a queued coordinator input atomically with creation of its reply placeholder. */
  claimCoordinatorInputTx(tx: DbOrTx, sessionId: string, inputId: string, replyId: string): void {
    if (!this.getPendingCoordinatorInputTx(tx, sessionId, inputId))
      throw DataApiErrorFactory.resourceLocked('Message', inputId, 'an existing claimant')
    const m = sessionMessagesTable
    tx.update(m)
      .set({ replyId, data: sql`json_remove(${m.data}, '$.coordinatorInput')` })
      .where(and(eq(m.sessionId, sessionId), eq(m.id, inputId)))
      .run()
  }

  /** A native binding, including a submission without a receipt, keeps ownership in Pi. */
  getPendingCoordinatorInput(sessionId: string, inputId?: string) {
    return this.getPendingCoordinatorInputTx(application.get('DbService').getDb(), sessionId, inputId)
  }

  /** Resolve just the retained native window. Only inputs without a first request need a write. */
  resolveInputReminders(
    sessionId: string,
    contextId: string,
    inputIds: readonly string[],
    render: (tx: DbOrTx, inputId: string) => string
  ): Map<string, string> {
    const reminders = new Map<string, string>()
    if (!inputIds.length) return reminders
    const db = application.get('DbService')
    const m = sessionMessagesTable
    const bound = and(eq(m.sessionId, sessionId), eq(m.inputContextId, contextId), eq(m.role, 'user'))
    const reminder = sql<string | null>`${m.data} ->> '$.paReminder'`
    const rows = db
      .getDb()
      .select({ id: m.id, reminder })
      .from(m)
      .where(and(bound, sql`${m.id} IN (SELECT value FROM json_each(${JSON.stringify(inputIds)}))`))
      .all()
    const pending: string[] = []
    for (const row of rows) {
      if (row.reminder === null) pending.push(row.id)
      else reminders.set(row.id, row.reminder)
    }
    if (pending.length)
      db.withWriteTx((tx) => {
        for (const id of pending) {
          const facts = render(tx, id)
          const stored = tx
            .update(m)
            .set({ data: sql`json_insert(${m.data}, '$.paReminder', ${facts})`, updatedAt: m.updatedAt })
            .where(and(bound, eq(m.id, id)))
            .returning({ reminder })
            .get()
          if (stored?.reminder != null) reminders.set(id, stored.reminder)
        }
      })
    return reminders
  }

  recordAssistantInputTx(
    tx: DbOrTx,
    sessionId: string,
    id: string,
    input: NonNullable<AgentSessionMessageRow['data']['paInput']>
  ): boolean {
    const m = sessionMessagesTable
    return (
      tx
        .update(m)
        .set({ data: sql`json_set(${m.data}, '$.paInput', json(${JSON.stringify(input)}))`, updatedAt: m.updatedAt })
        .where(
          and(
            eq(m.sessionId, sessionId),
            eq(m.id, id),
            eq(m.role, 'user'),
            sql`json_type(${m.data}, '$.paInput') IS NULL`
          )
        )
        .run().changes === 1
    )
  }

  claimAssistantCorrectionTx(tx: DbOrTx, sessionId: string, id: string): boolean {
    const m = sessionMessagesTable
    return (
      tx
        .update(m)
        .set({ data: sql`json_set(${m.data}, '$.paCorrected', json('true'))`, updatedAt: m.updatedAt })
        .where(
          and(
            eq(m.sessionId, sessionId),
            eq(m.id, id),
            eq(m.role, 'user'),
            sql`json_type(${m.data}, '$.paCorrected') IS NULL`
          )
        )
        .run().changes === 1
    )
  }

  getPendingCoordinatorInputTx(tx: DbOrTx, sessionId: string, inputId?: string) {
    const owner = this.getCoordinatorInputOwnerTx(tx, sessionId, inputId)
    return owner?.contextId === null ? owner : undefined
  }

  getCoordinatorInputOwner(sessionId: string) {
    return this.getCoordinatorInputOwnerTx(application.get('DbService').getDb(), sessionId)
  }

  /** Select the earliest retained user input before deciding whether Main or Pi still owns it. */
  getCoordinatorInputOwnerTx(tx: DbOrTx, sessionId: string, inputId?: string) {
    const m = sessionMessagesTable
    const head = getAgentSessionHead(tx, sessionId)
    if (!head) return undefined
    const row = tx
      .select({ id: m.id, contextId: m.inputContextId, data: m.data, updatedAt: m.updatedAt, createdAt: m.createdAt })
      .from(m)
      .where(
        and(
          eq(m.sessionId, sessionId),
          inputId ? eq(m.id, inputId) : undefined,
          eq(m.role, 'user'),
          eq(m.status, 'success'),
          isNull(m.deliveryStatus),
          isNull(m.nativeInputId),
          isNull(m.replyId),
          isNull(m.pos),
          sql`json_type(${m.data}, '$.coordinatorInput') = 'object'`,
          inArray(
            sql`case when json_extract(${m.data},'$.stagedFollowup')=1 then ${m.parentId} else ${m.id} end`,
            agentSessionPathIds(sessionId, head)
          ),
          sql`json_extract(${m.data}, '$.locallyHandled') IS NOT 1`,
          sql`json_extract(${m.data}, '$.nativePlaced') IS NOT 1`
        )
      )
      .orderBy(m.createdAt, m.id)
      .limit(1)
      .get()
    if (row?.data.coordinatorInput)
      return {
        id: row.id,
        contextId: row.contextId,
        options: row.data.coordinatorInput,
        updatedAt: row.updatedAt,
        createdAt: row.createdAt
      }
    return undefined
  }

  listRecoverableSessionDeliveries(sessionId?: string): AgentSessionMessageEntity[] {
    const db = application.get('DbService').getDb()
    const filters = [inArray(sessionMessagesTable.deliveryStatus, [...AGENT_SESSION_DELIVERY_RECOVERABLE_STATUSES])]
    if (sessionId) filters.push(eq(sessionMessagesTable.sessionId, sessionId))
    const rows = db
      .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
      .from(sessionMessagesTable)
      .where(and(...filters))
      .orderBy(sessionMessagesTable.createdAt, sessionMessagesTable.id)
      .all()
    return attachAgentSessionMessagePartsTx(db, rows).map((row) => this.rowToEntity(row))
  }

  listAcceptedSessionDeliveries(sessionId?: string): AgentSessionMessageEntity[] {
    return this.listAcceptedSessionDeliveriesTx(application.get('DbService').getDb(), sessionId)
  }

  listAcceptedSessionDeliveriesTx(tx: DbOrTx, sessionId?: string): AgentSessionMessageEntity[] {
    const filters = [eq(sessionMessagesTable.deliveryStatus, 'accepted')]
    if (sessionId) filters.push(eq(sessionMessagesTable.sessionId, sessionId))
    const rows = tx
      .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
      .from(sessionMessagesTable)
      .where(and(...filters))
      .orderBy(sessionMessagesTable.createdAt, sessionMessagesTable.id)
      .all()
    return attachAgentSessionMessagePartsTx(tx, rows).map((row) => this.rowToEntity(row))
  }

  findDeliveringSessionDeliveryByTurnRef(turnRef: string): AgentSessionMessageEntity | null {
    const row = application
      .get('DbService')
      .getDb()
      .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
      .from(sessionMessagesTable)
      .where(
        and(eq(sessionMessagesTable.deliveryStatus, 'delivering'), eq(sessionMessagesTable.deliveryTurnRef, turnRef))
      )
      .limit(1)
      .get()
    return row ? this.rowToEntity(this.withParts(application.get('DbService').getDb(), row)) : null
  }

  publishDeliveryChanges(messages: readonly AgentSessionMessageEntity[]): void {
    this.publishDeliveryMutation(
      messages.map((message) => ({
        sessionId: message.sessionId,
        messageId: message.id,
        kind: 'membership' as const
      })),
      messages.map((message) => message.sessionId)
    )
    const seenRunIds = new Set<string>()
    for (const message of messages) {
      const scheduledRun = message.delivery?.scheduledRun
      if (!scheduledRun || seenRunIds.has(scheduledRun.runId)) continue
      seenRunIds.add(scheduledRun.runId)
      agentTaskRunService.notifyRunChange(scheduledRun.taskId, scheduledRun.runId, 'projection')
    }
  }

  /** Publish a delivery claim's existing request projection and new assistant placeholder. */
  publishDispatchChanges(sessionId: string, messages: readonly AgentSessionMessageEntity[]): void {
    if (messages.length === 0) return
    this.publishDeliveryMutation(
      messages.map((message, index) => ({
        sessionId,
        messageId: message.id,
        kind: index === 0 ? ('projection' as const) : ('membership' as const)
      })),
      [sessionId]
    )
  }

  publishDeliveryProjections(sessionId: string, messageIds: readonly string[]): void {
    if (messageIds.length === 0) return
    this.publishDeliveryMutation(
      messageIds.map((messageId) => ({
        sessionId,
        messageId,
        kind: 'projection' as const
      }))
    )
  }

  listSessionDeliveries(
    input:
      | string
      | {
          sessionId: string
          direction?: 'incoming' | 'outgoing'
          ordinaryOnly?: boolean
          requestId?: string
          status?: AgentSessionDeliveryStatus
          limit?: number
        },
    legacyLimit?: number
  ): AgentSessionMessageEntity[] {
    const query = typeof input === 'string' ? { sessionId: input, limit: legacyLimit } : input
    const filters = [isNotNull(sessionMessagesTable.delivery)]
    if (query.ordinaryOnly) filters.push(sql`json_extract(${sessionMessagesTable.delivery}, '$.coordinated') IS NULL`)
    if (query.requestId) {
      filters.push(
        or(eq(sessionMessagesTable.id, query.requestId), eq(sessionMessagesTable.deliveryInReplyTo, query.requestId))!
      )
    }
    if (query.status) filters.push(eq(sessionMessagesTable.deliveryStatus, query.status))
    if (query.requestId) {
      filters.push(
        or(
          eq(sessionMessagesTable.sessionId, query.sessionId),
          eq(sessionMessagesTable.deliverySenderSessionId, query.sessionId)
        )!
      )
    } else if (query.direction === 'outgoing') {
      filters.push(eq(sessionMessagesTable.deliverySenderSessionId, query.sessionId))
    } else {
      filters.push(eq(sessionMessagesTable.sessionId, query.sessionId))
    }

    const db = application.get('DbService').getDb()
    const rows = db
      .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
      .from(sessionMessagesTable)
      .where(and(...filters))
      .orderBy(desc(sessionMessagesTable.createdAt), desc(sessionMessagesTable.id))
      .limit(Math.min(Math.max(query.limit ?? 20, 1), 100))
      .all()
    return attachAgentSessionMessagePartsTx(db, rows).map((row) => this.rowToEntity(row))
  }

  transitionSessionDelivery(
    sessionId: string,
    messageId: string,
    status: AgentSessionDeliveryStatus,
    options: {
      expected?: AgentSessionDeliveryStatus[]
      turnRef?: string | null
      outcome?: AgentSessionDeliveryOutcome | null
      error?: AgentSessionDeliveryError | null
    } = {}
  ): AgentSessionMessageEntity | null {
    const updated = application.get('DbService').withWriteTx((tx) => {
      const existing = this.findExistingMessageRow(tx, sessionId, messageId)
      if (!existing?.delivery || !existing.deliveryStatus) return null
      if (options.expected && !options.expected.includes(existing.deliveryStatus)) return null
      if (existing.deliveryStatus === 'consumed' || existing.deliveryStatus === 'failed') {
        return this.rowToEntity(existing)
      }

      const delivery: AgentSessionDeliveryEnvelope = {
        ...existing.delivery,
        ...(options.outcome !== undefined ? { outcome: options.outcome } : {}),
        ...(options.error !== undefined ? { error: options.error } : {}),
        statusAt: new Date().toISOString()
      }
      const [row] = tx
        .update(sessionMessagesTable)
        .set({
          delivery,
          deliveryStatus: status,
          deliveryTurnRef: status === 'delivering' ? (options.turnRef ?? existing.deliveryTurnRef) : null
        })
        .where(
          and(
            eq(sessionMessagesTable.id, messageId),
            eq(sessionMessagesTable.sessionId, sessionId),
            ...(options.expected ? [inArray(sessionMessagesTable.deliveryStatus, options.expected)] : [])
          )
        )
        .returning()
        .all()
      return row ? this.rowToEntity(this.withParts(tx, row)) : null
    })
    if (updated) this.publishDeliveryChange(sessionId, messageId, 'projection')
    return updated
  }

  markApprovalUnavailableTx(tx: DbOrTx, deliveryId: string, turnRef: string): boolean {
    const m = sessionMessagesTable
    return (
      tx
        .update(m)
        .set({ delivery: sql`json_set(${m.delivery}, '$.approvalUnavailable', json('true'))` })
        .where(
          and(
            eq(m.id, deliveryId),
            eq(m.deliveryTurnRef, turnRef),
            eq(m.deliveryStatus, 'delivering'),
            coordinatedDeliverySql(m.delivery),
            sql`json_extract(${m.delivery}, '$.approvalUnavailable') IS NULL`
          )
        )
        .run().changes > 0
    )
  }

  claimSessionDeliveryTx(
    tx: DbOrTx,
    sessionId: string,
    messageId: string,
    turnRef: string
  ): AgentSessionMessageEntity | null {
    const existing = this.findExistingMessageRow(tx, sessionId, messageId)
    if (!existing?.delivery || existing.deliveryStatus !== 'accepted') return null
    const delivery = { ...existing.delivery, statusAt: new Date().toISOString() }
    const row = tx
      .update(sessionMessagesTable)
      .set({ delivery, deliveryStatus: 'delivering', deliveryTurnRef: turnRef })
      .where(
        and(
          eq(sessionMessagesTable.id, messageId),
          eq(sessionMessagesTable.sessionId, sessionId),
          eq(sessionMessagesTable.deliveryStatus, 'accepted')
        )
      )
      .returning()
      .get()
    if (row && existing.delivery.coordinated)
      tx.update(sessionMessagesTable)
        .set({ data: sql`json_set(${sessionMessagesTable.data}, '$.coordinatedWork', json('true'))` })
        .where(and(eq(sessionMessagesTable.sessionId, sessionId), eq(sessionMessagesTable.id, turnRef)))
        .run()
    return row ? this.rowToEntity(this.withParts(tx, row)) : null
  }

  private saveCompletionTx(
    tx: DbOrTx,
    request: Pick<SessionMessageRow, 'id' | 'data' | 'delivery'>,
    message: SaveAgentSessionMessageDto
  ) {
    const delivery = request.delivery
    const anchor = request.data.deliveryReplyAnchor
    if (!delivery || (delivery.coordinated && !anchor)) throw DataApiErrorFactory.notFound('Delivery', request.id)
    const sessionId = delivery.sender.sessionId
    const route =
      delivery.coordinated && anchor
        ? managedCoordinatorAnchorTx(tx, sessionId, anchor, {
            kind: 'receipt',
            deliveryId: request.id,
            peerSessionId: delivery.receiver.sessionId
          })
        : undefined
    return this.saveMessageTx(tx, {
      sessionId,
      ...(route ?? { parentId: anchor ? this.branchTip(sessionId, anchor, tx) : undefined }),
      message: { ...message, deliveryStatus: route ? 'consumed' : 'accepted' }
    })
  }

  finalizeSessionDelivery(input: {
    requestSessionId: string
    requestMessageId: string
    assistantMessageId: string
    outcome: AgentSessionDeliveryOutcome
  }): AgentSessionMessageEntity | null {
    const finalized = application.get('DbService').withWriteTx((tx) => {
      const request = this.findExistingMessageRow(tx, input.requestSessionId, input.requestMessageId)
      if (!request?.delivery || !request.deliveryStatus) return { requestId: null, result: null, scheduledRun: null }

      if (request.deliveryStatus !== 'delivering' || request.deliveryTurnRef !== input.assistantMessageId) {
        return { requestId: null, result: null, scheduledRun: null }
      }

      let error = request.delivery.delegation ? request.delivery.error : null
      const outcome = error?.code === 'TIMEOUT' ? 'failed' : input.outcome

      const existingResult =
        request.delivery.replyPolicy === 'completion'
          ? tx
              .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
              .from(sessionMessagesTable)
              .where(eq(sessionMessagesTable.deliveryInReplyTo, request.id))
              .limit(1)
              .get()
          : undefined
      if (existingResult) {
        tx.update(sessionMessagesTable)
          .set({
            deliveryStatus: 'consumed',
            deliveryTurnRef: null,
            delivery: { ...request.delivery, outcome, error, statusAt: new Date().toISOString() }
          })
          .where(eq(sessionMessagesTable.id, request.id))
          .run()
        const scheduledRun = this.settleScheduledRunReportTx(tx, request.delivery, outcome)
        return {
          requestId: request.id,
          result:
            existingResult.deliveryStatus === 'accepted' ? this.rowToEntity(this.withParts(tx, existingResult)) : null,
          scheduledRun
        }
      }

      const assistant = this.findExistingMessageRow(tx, input.requestSessionId, input.assistantMessageId)
      if (!assistant || assistant.role !== 'assistant' || assistant.status === 'pending') {
        return { requestId: null, result: null, scheduledRun: null }
      }

      if (!error && outcome === 'failed') {
        const failure = assistant.data.parts?.findLast((part) => part.type === 'data-error')
        const message = failure?.type === 'data-error' ? getSafeProviderErrorMessage(failure.data) : ''
        if (message) error = { code: 'TARGET_EXECUTION_FAILED', message }
      }

      let result: AgentSessionMessageEntity | null = null
      if (request.delivery.replyPolicy === 'completion') {
        const callerExists = tx
          .select({ id: sessionTable.id })
          .from(sessionTable)
          .where(and(eq(sessionTable.id, request.delivery.sender.sessionId), isNull(sessionTable.deletedAt)))
          .limit(1)
          .all()[0]
        if (!callerExists) {
          tx.update(sessionMessagesTable)
            .set({
              deliveryStatus: 'failed',
              deliveryTurnRef: null,
              delivery: {
                ...request.delivery,
                outcome: 'failed',
                error: { code: 'CALLER_SESSION_DELETED', message: 'Caller Session was deleted' },
                statusAt: new Date().toISOString()
              }
            })
            .where(eq(sessionMessagesTable.id, request.id))
            .run()
          return { requestId: request.id, result: null, scheduledRun: null }
        }
        const resultEnvelope: AgentSessionDeliveryEnvelope = completionEnvelope(request.delivery, {
          sourceMessageId: assistant.id,
          outcome,
          error,
          statusAt: new Date().toISOString()
        })
        result = this.saveCompletionTx(tx, request, {
          id: uuidv7(),
          role: 'user',
          status: 'success',
          data: request.delivery.coordinated
            ? coordinatedTerminalResultData(tx, request, assistant, outcome)
            : terminalResultData(assistant, outcome, error ?? undefined),
          delivery: resultEnvelope,
          deliveryInReplyTo: request.id,
          deliverySenderSessionId: request.delivery.receiver.sessionId
        }).entity
      }

      tx.update(sessionMessagesTable)
        .set({
          deliveryStatus: 'consumed',
          deliveryTurnRef: null,
          delivery: { ...request.delivery, outcome, error, statusAt: new Date().toISOString() }
        })
        .where(eq(sessionMessagesTable.id, request.id))
        .run()
      const scheduledRun = this.settleScheduledRunReportTx(tx, request.delivery, outcome)
      return { requestId: request.id, result, scheduledRun }
    })

    this.publishDeliveryMutation(
      [
        ...(finalized.requestId
          ? [{ sessionId: input.requestSessionId, messageId: finalized.requestId, kind: 'projection' as const }]
          : []),
        ...(finalized.result
          ? [{ sessionId: finalized.result.sessionId, messageId: finalized.result.id, kind: 'membership' as const }]
          : [])
      ],
      finalized.result ? [finalized.result.sessionId] : []
    )
    if (finalized.scheduledRun) {
      agentTaskRunService.notifyRunChange(finalized.scheduledRun.taskId, finalized.scheduledRun.runId, 'projection')
    }
    return finalized.result
  }

  failSessionDelivery(
    message: AgentSessionMessageEntity,
    error: AgentSessionDeliveryError
  ): AgentSessionMessageEntity | null {
    const failed = application.get('DbService').withWriteTx((tx) => {
      const request = this.findExistingMessageRow(tx, message.sessionId, message.id)
      if (!request?.delivery || !request.deliveryStatus) return { requestId: null, result: null, scheduledRun: null }
      if (
        request.delivery.coordinated &&
        (request.deliveryStatus !== message.delivery?.status ||
          request.deliveryTurnRef !== message.delivery.turnRef ||
          (request.deliveryStatus !== 'accepted' && request.deliveryStatus !== 'delivering'))
      )
        return { requestId: null, result: null, scheduledRun: null }
      const now = new Date().toISOString()
      let result: AgentSessionMessageEntity | null = null
      if (request.delivery.replyPolicy === 'completion') {
        const callerExists = tx
          .select({ id: sessionTable.id })
          .from(sessionTable)
          .where(and(eq(sessionTable.id, request.delivery.sender.sessionId), isNull(sessionTable.deletedAt)))
          .limit(1)
          .all()[0]
        const existingResult = tx
          .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
          .from(sessionMessagesTable)
          .where(eq(sessionMessagesTable.deliveryInReplyTo, request.id))
          .limit(1)
          .get()
        result = !callerExists
          ? null
          : existingResult
            ? existingResult.deliveryStatus === 'accepted'
              ? this.rowToEntity(this.withParts(tx, existingResult))
              : null
            : this.saveCompletionTx(tx, request, {
                id: uuidv7(),
                role: 'user',
                status: 'success',
                data: request.delivery.coordinated
                  ? terminalResultData(null, error.code === 'CANCELLED' ? 'interrupted' : 'failed')
                  : terminalResultData(null, 'failed', error),
                delivery: completionEnvelope(request.delivery, {
                  sourceMessageId: null,
                  outcome: 'failed',
                  error,
                  statusAt: now
                }),
                deliveryInReplyTo: request.id,
                deliverySenderSessionId: request.delivery.receiver.sessionId
              }).entity
      }
      tx.update(sessionMessagesTable)
        .set({
          deliveryStatus: 'failed',
          deliveryTurnRef: null,
          delivery: { ...request.delivery, outcome: 'failed', error, statusAt: now }
        })
        .where(eq(sessionMessagesTable.id, request.id))
        .run()
      const scheduledRun = this.settleScheduledRunReportTx(tx, request.delivery, 'failed')
      return { requestId: request.id, result, scheduledRun }
    })
    this.publishDeliveryMutation(
      [
        ...(failed.requestId
          ? [{ sessionId: message.sessionId, messageId: failed.requestId, kind: 'projection' as const }]
          : []),
        ...(failed.result
          ? [{ sessionId: failed.result.sessionId, messageId: failed.result.id, kind: 'membership' as const }]
          : [])
      ],
      failed.result ? [failed.result.sessionId] : []
    )
    if (failed.scheduledRun) {
      agentTaskRunService.notifyRunChange(failed.scheduledRun.taskId, failed.scheduledRun.runId, 'projection')
    }
    return failed.result
  }

  /** A receipt can outlive its worker. Preserve the execution outcome, not the later outcome of reading the receipt. */
  retireWorkspaceReceiptsTx(tx: DbOrTx, workspaceId: string): void {
    const global = personalAssistantService.getGlobalBindingTx(tx, 'empty')
    if (!global) return
    const receipt = sessionMessagesTable
    const request = alias(sessionMessagesTable, 'retiring_request')
    const rows = tx
      .select({
        id: receipt.id,
        status: receipt.deliveryStatus,
        result: receipt.delivery,
        original: request.delivery,
        assignment: assistantAssignmentTable.outcome,
        finalId: assistantAssignmentTable.finalDeliveryId
      })
      .from(assistantWorkTable)
      .innerJoin(
        request,
        and(eq(request.id, assistantWorkTable.deliveryId), eq(request.sessionId, assistantWorkTable.sessionId))
      )
      .innerJoin(
        receipt,
        and(
          eq(receipt.deliveryInReplyTo, request.id),
          eq(receipt.deliverySenderSessionId, request.sessionId),
          eq(receipt.sessionId, assistantWorkTable.ownerSessionId),
          coordinatedDeliverySql(receipt.delivery)
        )
      )
      .leftJoin(assistantAssignmentTable, eq(assistantAssignmentTable.deliveryId, request.id))
      .where(
        and(
          eq(assistantWorkTable.workspaceId, workspaceId),
          eq(assistantWorkTable.ownerSessionId, global.mainSessionId)
        )
      )
      .all()

    for (const { id, status, result, original, assignment, finalId } of rows) {
      if (status === 'delivering')
        throw DataApiErrorFactory.resourceLocked('Workspace', workspaceId, 'a coordinator processing a result')
      if (
        !original?.coordinated ||
        original.sender.sessionId !== global.mainSessionId ||
        result?.receiver.sessionId !== global.mainSessionId ||
        result.sender.sessionId !== original.receiver.sessionId ||
        (result.projectEvent && finalId !== id)
      )
        continue
      const outcome =
        assignment ??
        (original.error?.code === 'EXTERNAL_OUTCOME_UNKNOWN'
          ? null
          : original.error?.code === 'CANCELLED'
            ? 'interrupted'
            : original.outcome)
      tx.update(receipt)
        .set({
          ...(status === 'accepted' && { deliveryStatus: 'consumed' as const }),
          data: sql`json_set(${receipt.data}, '$.retiredWorkOutcome', ${outcome ?? null})`
        })
        .where(eq(receipt.id, id))
        .run()
    }
  }

  prepareSessionDeletionTx(tx: DbOrTx, sessionIds: readonly string[]): AgentSessionMessageEntity[] {
    const deleting = [...new Set(sessionIds)]
    if (deleting.length === 0) return []
    assertNoOpenAssignmentSessionsTx(tx, deleting)
    const requests = chunk(deleting, SQLITE_INARRAY_CHUNK).flatMap((idChunk) =>
      tx
        .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
        .from(sessionMessagesTable)
        .where(
          and(
            inArray(sessionMessagesTable.sessionId, idChunk),
            inArray(sessionMessagesTable.deliveryStatus, ['accepted', 'delivering'])
          )
        )
        .all()
    )
    const results: AgentSessionMessageEntity[] = []
    const now = new Date().toISOString()
    const error = { code: 'TARGET_SESSION_DELETED', message: 'Target Session was deleted' }
    for (const request of requests) {
      if (!request.delivery) continue
      // The report's conversation is going away, so its relay can never finish.
      this.settleScheduledRunReportTx(tx, request.delivery, 'failed')
      tx.update(sessionMessagesTable)
        .set({
          deliveryStatus: 'failed',
          deliveryTurnRef: null,
          delivery: { ...request.delivery, outcome: 'interrupted', error, statusAt: now }
        })
        .where(
          and(
            eq(sessionMessagesTable.id, request.id),
            inArray(sessionMessagesTable.deliveryStatus, ['accepted', 'delivering'])
          )
        )
        .run()

      if (request.delivery.replyPolicy !== 'completion' || deleting.includes(request.delivery.sender.sessionId))
        continue
      const existingResult = tx
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(eq(sessionMessagesTable.deliveryInReplyTo, request.id))
        .limit(1)
        .all()[0]
      if (existingResult) continue
      const callerExists = tx
        .select({ id: sessionTable.id })
        .from(sessionTable)
        .where(and(eq(sessionTable.id, request.delivery.sender.sessionId), isNull(sessionTable.deletedAt)))
        .limit(1)
        .all()[0]
      if (!callerExists) continue
      results.push(
        this.saveCompletionTx(tx, request, {
          id: uuidv7(),
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Target Session was deleted before completing the request.' }] },
          delivery: completionEnvelope(request.delivery, {
            sourceMessageId: null,
            outcome: 'failed',
            error,
            statusAt: now
          }),
          deliveryInReplyTo: request.id,
          deliverySenderSessionId: request.delivery.receiver.sessionId
        }).entity
      )
    }
    return results
  }

  /** Fail active requests before their target Agent is removed while the Session rows are retained. */
  prepareRetainedSessionAgentDeletionTx(tx: DbOrTx, sessionIds: readonly string[]): AgentSessionMessageEntity[] {
    const affected = new Set(sessionIds)
    if (affected.size === 0) return []
    assertNoOpenAssignmentSessionsTx(tx, sessionIds)
    const requests = tx
      .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
      .from(sessionMessagesTable)
      .where(
        and(
          inArray(sessionMessagesTable.sessionId, [...affected]),
          inArray(sessionMessagesTable.deliveryStatus, ['accepted', 'delivering'])
        )
      )
      .all()
    const changes: AgentSessionMessageEntity[] = []
    const now = new Date().toISOString()
    const error = { code: AGENT_SESSION_DELIVERY_ERROR_CODES.TARGET_AGENT_DELETED, message: 'Target Agent was deleted' }
    for (const request of requests) {
      if (!request.delivery) continue
      // Without its Agent the report's relay can never finish.
      this.settleScheduledRunReportTx(tx, request.delivery, 'failed')
      const failedRequest = tx
        .update(sessionMessagesTable)
        .set({
          deliveryStatus: 'failed',
          deliveryTurnRef: null,
          delivery: { ...request.delivery, outcome: 'interrupted', error, statusAt: now }
        })
        .where(
          and(
            eq(sessionMessagesTable.id, request.id),
            inArray(sessionMessagesTable.deliveryStatus, ['accepted', 'delivering'])
          )
        )
        .returning()
        .get()
      if (failedRequest) changes.push(this.rowToEntity(this.withParts(tx, failedRequest)))

      if (request.delivery.replyPolicy !== 'completion' || affected.has(request.delivery.sender.sessionId)) continue
      const existingResult = tx
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(eq(sessionMessagesTable.deliveryInReplyTo, request.id))
        .limit(1)
        .get()
      if (existingResult) continue
      const callerExists = tx
        .select({ id: sessionTable.id })
        .from(sessionTable)
        .where(and(eq(sessionTable.id, request.delivery.sender.sessionId), isNull(sessionTable.deletedAt)))
        .limit(1)
        .get()
      if (!callerExists) continue
      changes.push(
        this.saveCompletionTx(tx, request, {
          id: uuidv7(),
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Target Agent was deleted before completing the request.' }] },
          delivery: completionEnvelope(request.delivery, {
            sourceMessageId: null,
            outcome: 'interrupted',
            error,
            statusAt: now
          }),
          deliveryInReplyTo: request.id,
          deliverySenderSessionId: request.delivery.receiver.sessionId
        }).entity
      )
    }
    return changes
  }

  private publishDeliveryChange(sessionId: string, messageId: string, kind: 'membership' | 'projection'): void {
    this.publishDeliveryMutation([{ sessionId, messageId, kind }])
  }

  private publishDeliveryMutation(
    changes: readonly {
      sessionId: string
      messageId: string
      kind: 'membership' | 'projection'
    }[],
    activitySessionIds: readonly string[] = []
  ): void {
    if (changes.length === 0 && activitySessionIds.length === 0) return
    const db = application.get('DbService').getDb()
    const rows = chunk(
      changes.map((c) => c.messageId),
      SQLITE_INARRAY_CHUNK
    ).flatMap((ids) =>
      db
        .select({
          id: sessionMessagesTable.id,
          role: sessionMessagesTable.role,
          sessionId: sessionTable.id,
          ordinary: ordinarySessionPurposeFilter,
          coordinated: coordinatedMessageSql()
        })
        .from(sessionMessagesTable)
        .innerJoin(sessionTable, eq(sessionMessagesTable.sessionId, sessionTable.id))
        .where(inArray(sessionMessagesTable.id, ids))
        .all()
    )
    const hiddenSessions = new Set(rows.filter((r) => !r.ordinary).map((r) => r.sessionId))
    const internalRows = new Set(rows.filter((r) => r.coordinated && r.role !== 'user').map((r) => r.id))
    const managed = hiddenSessions.size > 0 || rows.some((r) => r.coordinated)
    notifyDataApiDataChange([
      ...(managed ? publications.effects() : []),
      ...agentSessionReadModelEffects(
        activitySessionIds.filter((id) => !hiddenSessions.has(id)),
        'projection'
      ),
      ...changes
        .filter((c) => !hiddenSessions.has(c.sessionId) && !internalRows.has(c.messageId))
        .map(({ sessionId, messageId, kind }) => ({
          endpoint: '/agent-sessions/:sessionId/messages' as const,
          kind,
          routeParams: { sessionId },
          entityIds: [messageId]
        }))
    ])
    for (const sessionId of new Set([...activitySessionIds, ...changes.map(({ sessionId }) => sessionId)])) {
      if (!hiddenSessions.has(sessionId)) agentSessionService.notifySessionUpdated(sessionId)
    }
  }

  /** Reject ownership changes before any message row is written in this transaction. */
  private assertExpectedAgentTx(db: DbOrTx, sessionId: string, expectedAgent: ExpectedAgent | undefined): void {
    if (!expectedAgent) return
    const expectedAgentId = typeof expectedAgent === 'string' ? expectedAgent : expectedAgent.id
    const [session] = db
      .select({
        agentId: sessionTable.agentId,
        agentUpdatedAt: agentTable.updatedAt,
        agentModel: agentTable.model,
        agentType: agentTable.type
      })
      .from(sessionTable)
      .leftJoin(agentTable, eq(sessionTable.agentId, agentTable.id))
      .where(eq(sessionTable.id, sessionId))
      .limit(1)
      .all()
    if (!session || session.agentId !== expectedAgentId) {
      throw DataApiErrorFactory.notFound('Session', sessionId)
    }
    if (
      typeof expectedAgent !== 'string' &&
      (!session.agentUpdatedAt ||
        new Date(session.agentUpdatedAt).toISOString() !== expectedAgent.updatedAt ||
        session.agentModel !== expectedAgent.model ||
        (session.agentType === 'cherry-claw' ? 'claude-code' : session.agentType) !== expectedAgent.type)
    ) {
      throw DataApiErrorFactory.concurrentModification('Agent', expectedAgent.id)
    }
  }

  replaceMessageParts(
    sessionId: string,
    messageId: string,
    parts: MessagePartBody | AgentSessionMessageEntity['data']['parts'],
    projection?: RootProjectionCheckpoint
  ): AgentSessionMessageEntity {
    const saved = application.get('DbService').withWriteTx((tx) => {
      const existingRow = this.findExistingMessageRow(tx, sessionId, messageId)
      if (!existingRow) throw DataApiErrorFactory.notFound('Message', messageId)

      const updatedAt = Date.now()
      const incomingBody = MessagePartBody.isInstance(parts) ? parts : MessagePartBody.fromFreshParts(parts ?? [])
      const incomingParts = incomingBody.parts()
      const storedIds = projection ? readAgentSessionMessagePartIdsTx(tx, messageId) : undefined
      const retained = projection
        ? (existingRow.data.parts ?? []).flatMap((part, index) => {
            const storedId = storedIds?.[index]
            const partId = storedId ? asMessagePartId(storedId) : newMessagePartId()
            return isDataUIPart(part) &&
              (!storedId || !incomingBody.has(asMessagePartId(storedId))) &&
              !incomingParts.some(
                (native) => isDataUIPart(native) && native.type === part.type && native.id === part.id
              )
              ? ([[partId, { payload: part, pos: null }]] as const)
              : []
          })
        : []
      const mergedBody = projection ? incomingBody.appendIfAbsent(retained) : incomingBody
      const data = {
        ...existingRow.data,
        parts: projection || parts !== undefined ? [...mergedBody.parts()] : undefined
      }
      const { storedBody, offloaded, retainedArchiveKeys, hasDeferredInput } = this.extractMessageToolOutputs(
        sessionId,
        messageId,
        mergedBody
      )
      const stored = splitAgentSessionMessageData({ ...existingRow.data, parts: [...storedBody.parts()] })
      const [updated] = tx
        .update(sessionMessagesTable)
        .set({ data: stored.data, updatedAt })
        .where(and(eq(sessionMessagesTable.id, messageId), eq(sessionMessagesTable.sessionId, sessionId)))
        .returning()
        .all()
      replaceAgentSessionMessagePartsTx(tx, {
        sessionId,
        messageId,
        body: storedBody,
        timestampMs: updatedAt
      })
      syncMessageToolOutputsTx(tx, sessionId, messageId, offloaded, retainedArchiveKeys, true, updatedAt)
      replaceAgentSessionMessageFileRefsTx(tx, messageId, data)
      if (projection) agentSessionContextService.saveRootProjectionTx(tx, sessionId, projection)
      agentSessionService.touchUpdatedAtTx(tx, sessionId, updatedAt)
      return this.rowToEntity({
        ...updated,
        provenance: existingRow.provenance,
        data: hasDeferredInput ? hydrateAgentSessionMessageDataTx(tx, messageId, data, mergedBody.partIds()) : data
      })
    })

    notifyDataApiDataChange([
      {
        endpoint: '/agent-sessions/:sessionId/messages',
        kind: 'projection',
        routeParams: { sessionId },
        entityIds: [messageId]
      }
    ])
    agentSessionService.notifySessionUpdated(sessionId)
    return saved
  }

  /**
   * Saves parts that completed while their reply is still pending. An admission position can
   * insert one completed part without rebuilding the reply order in the runtime.
   * Returns false when the reply no longer accepts part saves (deleted or already settled).
   */
  saveCompletedMessageParts(
    sessionId: string,
    messageId: string,
    input: {
      order: Parameters<typeof writeAgentSessionMessagePartsTx>[1]['order']
      parts: ReadonlyMap<string, CherryMessagePart>
      positions?: ReadonlyMap<string, number>
    }
  ): boolean {
    const saved = application.get('DbService').withWriteTx((tx) => {
      const row = tx
        .select({ status: sessionMessagesTable.status })
        .from(sessionMessagesTable)
        .where(and(eq(sessionMessagesTable.id, messageId), eq(sessionMessagesTable.sessionId, sessionId)))
        .get()
      if (row?.status !== 'pending') return false
      const body = MessagePartBody.fromEntries(
        [...input.parts.entries()].map(([id, part]) => [
          id as MessagePartId,
          { payload: part, pos: input.positions?.get(id) ?? null }
        ])
      )
      const { storedBody, offloaded, retainedArchiveKeys } = this.extractMessageToolOutputs(sessionId, messageId, body)
      const timestampMs = Date.now()
      writeAgentSessionMessagePartsTx(tx, {
        sessionId,
        messageId,
        order: input.order,
        positions: input.positions,
        parts: storedBody.toPartsMap(),
        timestampMs
      })
      syncMessageToolOutputsTx(tx, sessionId, messageId, offloaded, retainedArchiveKeys, false, timestampMs)
      const refToolCallId = sql<string>`coalesce(json_extract(${sessionMessagePartsTable.payload}, '$.output.$deferredToolResult.toolCallId'), json_extract(${sessionMessagePartsTable.payload}, '$.resultProviderMetadata.cherry.deferredToolOutput.$deferredToolResult.toolCallId'))`
      const refPartId = sql<string>`coalesce(json_extract(${sessionMessagePartsTable.payload}, '$.output.$deferredToolResult.partId'), json_extract(${sessionMessagePartsTable.payload}, '$.resultProviderMetadata.cherry.deferredToolOutput.$deferredToolResult.partId'), '')`
      const retainedKeys = new Set<string>()
      for (const ref of tx
        .select({ toolCallId: refToolCallId, partId: refPartId })
        .from(sessionMessagePartsTable)
        .where(
          and(
            eq(sessionMessagePartsTable.messageId, messageId),
            sql`(${sessionMessagePartsTable.type} = 'dynamic-tool' OR ${sessionMessagePartsTable.type} LIKE 'tool-%')`,
            isNotNull(refToolCallId)
          )
        )
        .all()) {
        retainedKeys.add(archiveKey(ref.toolCallId, ref.partId))
      }
      for (const storedRow of tx
        .select({ toolCallId: sessionToolOutputsTable.toolCallId, partId: sessionToolOutputsTable.partId })
        .from(sessionToolOutputsTable)
        .where(eq(sessionToolOutputsTable.messageId, messageId))
        .all()) {
        if (retainedKeys.has(archiveKey(storedRow.toolCallId, storedRow.partId))) continue
        tx.delete(sessionToolOutputsTable)
          .where(
            and(
              eq(sessionToolOutputsTable.messageId, messageId),
              eq(sessionToolOutputsTable.toolCallId, storedRow.toolCallId),
              eq(sessionToolOutputsTable.partId, storedRow.partId)
            )
          )
          .run()
      }
      if (body.parts().some((part) => part.type === 'file'))
        replaceAgentSessionMessageFileRefsTx(tx, messageId, this.findExistingMessageRow(tx, sessionId, messageId)!.data)
      return true
    })
    if (saved) publications.notifyCommittedParts(input.parts.values())
    return saved
  }

  /**
   * Atomically settle one persisted agent-session approval card. The SDK callback is resolved only
   * after this returns true, so a displayed question cannot resume its agent while remaining stuck
   * as `approval-requested` in history.
   */
  applyToolApprovalDecision(
    sessionId: string,
    messageId: string,
    decision: ApprovalDecision,
    delivery: 'live' | 'undelivered'
  ): boolean {
    const applied = application.get('DbService').withWriteTx((tx) => {
      const existingRow = this.findExistingMessageRow(tx, sessionId, messageId)
      if (!existingRow) return false
      return this.applyToolApprovalDecisionOnRowTx(tx, sessionId, existingRow, decision, delivery)
    })

    if (applied) this.notifyToolApprovalChange(sessionId, messageId)
    return applied
  }

  /**
   * Settle a persisted `approval-requested` card identified only by `(sessionId, approvalId)`
   * (for example, when a permission-mode switch resolves a parked approval without a UI click).
   */
  applyPendingToolApprovalDecision(sessionId: string, decision: ApprovalDecision): boolean {
    const appliedMessageId = application.get('DbService').withWriteTx((tx) => {
      const parkedRow = this.findPendingApprovalMessageRowTx(tx, sessionId, decision.approvalId)
      if (!parkedRow) return null
      return this.applyToolApprovalDecisionOnRowTx(tx, sessionId, parkedRow, decision, 'live') ? parkedRow.id : null
    })

    if (!appliedMessageId) return false
    this.notifyToolApprovalChange(sessionId, appliedMessageId)
    return true
  }

  /**
   * Terminalize a persisted approval card whose live request went away without a user decision. The
   * row keeps its status and role — it is a settled interaction record, not a live turn — and only
   * the parked part becomes terminal, so the card stops reading as answerable.
   *
   * Returns `false` when nothing is parked on that approval: already answered, or already retired.
   */
  retireAbandonedApproval(sessionId: string, approvalId: string, errorText: string): boolean {
    const retired = application.get('DbService').withWriteTx((tx) => {
      const parkedRow = this.findPendingApprovalMessageRowTx(tx, sessionId, approvalId)
      if (!parkedRow) return null

      const parked = this.rowToEntity(parkedRow)
      const updatedAt = Date.now()
      // The part keeps every field it was parked with; only its state leaves the approval machine.
      const parts = (parked.data.parts ?? []).map((part): CherryMessagePart => {
        const parkedApprovalId = (part as { approval?: { id?: string } }).approval?.id
        if (!isToolUIPart(part) || part.state !== 'approval-requested' || parkedApprovalId !== approvalId) {
          return part
        }
        return { ...part, state: 'output-error', errorText } as unknown as CherryMessagePart
      })
      tx.update(sessionMessagesTable).set({ updatedAt }).where(eq(sessionMessagesTable.id, parked.id)).run()
      replaceAgentSessionMessagePartsTx(tx, {
        sessionId,
        messageId: parked.id,
        body: MessagePartBody.fromParallel(parts, readAgentSessionMessagePartIdsTx(tx, parked.id), undefined, {
          sessionId,
          messageId: parked.id
        }),
        timestampMs: updatedAt
      })
      agentSessionService.touchUpdatedAtTx(tx, sessionId, updatedAt)
      return parked.id
    })

    if (!retired) return false
    this.notifyToolApprovalChange(sessionId, retired)
    return true
  }

  private findPendingApprovalMessageRowTx(tx: DbOrTx, sessionId: string, approvalId: string) {
    const [parkedRow] = tx
      .select({ ...getTableColumns(sessionMessagesTable), provenance: messageProvenanceSql() })
      .from(sessionMessagesTable)
      .where(
        and(
          eq(sessionMessagesTable.sessionId, sessionId),
          sql<boolean>`exists (
            select 1 from agent_session_message_part as part
            where part.message_id = ${sessionMessagesTable.id} and json_extract(part.payload, '$.state') = 'approval-requested'
              and json_extract(part.payload, '$.approval.id') = ${approvalId}
          )`
        )
      )
      .limit(1)
      .all()
    return parkedRow ? this.withParts(tx, parkedRow) : null
  }

  private applyToolApprovalDecisionOnRowTx(
    tx: DbOrTx,
    sessionId: string,
    existingRow: ReturnType<AgentSessionMessageService['withParts']>,
    decision: ApprovalDecision,
    delivery: 'live' | 'undelivered'
  ): boolean {
    const existing = this.rowToEntity(existingRow)
    const parts = (existing.data.parts ?? []).map((part): CherryMessagePart => {
      if (
        !isToolUIPart(part) ||
        part.state !== 'output-error' ||
        part.approval?.id !== decision.approvalId ||
        part.approval.approved !== undefined
      )
        return part
      return { ...part, errorText: undefined, state: 'approval-requested', approval: { id: decision.approvalId } }
    })
    const hasPendingApproval = parts.some(
      (part) =>
        isToolUIPart(part) &&
        part.state === 'approval-requested' &&
        part.approval.id === decision.approvalId &&
        (delivery === 'live' || !NativeInteractionInputSchema.safeParse(part.input).success)
    )
    if (!hasPendingApproval) return false

    const updatedAt = Date.now()
    const nextParts = applyApprovalDecisions(parts, [decision])
    tx.update(sessionMessagesTable)
      .set({ updatedAt })
      .where(and(eq(sessionMessagesTable.id, existing.id), eq(sessionMessagesTable.sessionId, sessionId)))
      .run()
    replaceAgentSessionMessagePartsTx(tx, {
      sessionId,
      messageId: existing.id,
      body: MessagePartBody.fromParallel(nextParts, readAgentSessionMessagePartIdsTx(tx, existing.id), undefined, {
        sessionId,
        messageId: existing.id
      }),
      timestampMs: updatedAt
    })
    agentSessionService.touchUpdatedAtTx(tx, sessionId, updatedAt)
    agentSessionService.advanceLastActivityAtTx(tx, sessionId, updatedAt)
    return true
  }

  countAllMessages(): number {
    const db = application.get('DbService').getDb()
    return db.select({ total: count() }).from(sessionMessagesTable).get()!.total
  }

  /**
   * Scans one id-ordered page of persisted messages and returns those whose tool output
   * still holds inline media. `nextCursor` advances over scanned messages even when they
   * are not candidates, so callers can resume without a full-table scan in one query.
   */
  listInlineToolMediaMessageBatch(afterId: string | null, limit: number): AgentSessionInlineToolMediaBatch {
    const db = application.get('DbService').getDb()
    const rows = db.all<{ id: string; sessionId: string; hasInlineMedia: number }>(sql`
      SELECT
        m.id AS id,
        m.session_id AS "sessionId",
        (
          EXISTS (
            SELECT 1 FROM agent_session_tool_output t
            WHERE t.message_id = m.id AND ${hasInlineToolMediaSql(sql`t.output`)}
          )
          OR EXISTS (
            SELECT 1 FROM agent_session_message_part p
            WHERE p.message_id = m.id
              AND (p.type = 'dynamic-tool' OR p.type LIKE 'tool-%')
              AND ${hasInlineToolMediaSql(sql`p.payload`)}
          )
        ) AS "hasInlineMedia"
      FROM agent_session_message m
      WHERE m.id > ${afterId ?? ''}
      ORDER BY m.id
      LIMIT ${limit}
    `)
    const targets = rows.filter((row) => Boolean(row.hasInlineMedia)).map(({ id, sessionId }) => ({ id, sessionId }))
    const last = rows[rows.length - 1]
    return {
      targets,
      nextCursor: rows.length === limit && last ? last.id : null,
      scanned: rows.length
    }
  }

  /** Returns inline or archived tool outputs still holding inline media for post-save externalization. */
  getToolOutputsForExternalization(
    sessionId: string,
    messageId: string
  ): Array<{ partId: string; toolCallId: string; output: unknown; input: unknown }> {
    const db = application.get('DbService').getDb()
    const messageRow = db
      .select({ id: sessionMessagesTable.id })
      .from(sessionMessagesTable)
      .where(and(eq(sessionMessagesTable.id, messageId), eq(sessionMessagesTable.sessionId, sessionId)))
      .get()
    if (!messageRow) return []

    const partRows = db
      .select({ id: sessionMessagePartsTable.id, payload: sessionMessagePartsTable.payload })
      .from(sessionMessagePartsTable)
      .where(eq(sessionMessagePartsTable.messageId, messageId))
      .all()
    const archivedRows = db
      .select({
        partId: sessionToolOutputsTable.partId,
        toolCallId: sessionToolOutputsTable.toolCallId,
        output: sessionToolOutputsTable.output
      })
      .from(sessionToolOutputsTable)
      .where(eq(sessionToolOutputsTable.messageId, messageId))
      .all()

    const partsById = new Map(partRows.map((row) => [row.id, row.payload]))
    const partsByToolCallId = new Map<string, CherryMessagePart>()
    for (const row of partRows) {
      if (isToolUIPart(row.payload) && !partsByToolCallId.has(row.payload.toolCallId)) {
        partsByToolCallId.set(row.payload.toolCallId, row.payload)
      }
    }

    const targets: Array<{ partId: string; toolCallId: string; output: unknown; input: unknown }> = []
    const seenKeys = new Set<string>()

    for (const row of archivedRows) {
      const partPayload = partsById.get(row.partId) ?? partsByToolCallId.get(row.toolCallId)
      const output = unwrapArchivedToolOutput(row.output, partPayload)
      seenKeys.add(archiveKey(row.toolCallId, row.partId))
      if (isPersistedToolOutput(output) || isDeferredToolOutput(output) || !hasInlineToolMedia(output)) continue
      targets.push({
        partId: row.partId,
        toolCallId: row.toolCallId,
        output,
        input: partPayload && isToolUIPart(partPayload) ? partPayload.input : undefined
      })
    }

    for (const row of partRows) {
      const part = row.payload
      if (!isToolUIPart(part) || part.state !== 'output-available') continue
      if (isDeferredToolOutput(part.output) || isPersistedToolOutput(part.output)) continue
      if (seenKeys.has(archiveKey(part.toolCallId, row.id)) || seenKeys.has(archiveKey(part.toolCallId, ''))) continue
      if (!hasInlineToolMedia(part.output)) continue
      targets.push({
        partId: row.id,
        toolCallId: part.toolCallId,
        output: part.output,
        input: part.input
      })
    }

    return targets
  }

  /** Replaces inline tool outputs (in parts or offloaded rows) with image_ref markers and syncs file refs. */
  replaceToolOutputMedia(
    sessionId: string,
    messageId: string,
    replacements: ReadonlyArray<{ partId: string; toolCallId: string; output: unknown }>
  ): boolean {
    if (replacements.length === 0) return false
    return application.get('DbService').withWriteTx((tx) => {
      const messageRow = tx
        .select({ id: sessionMessagesTable.id })
        .from(sessionMessagesTable)
        .where(and(eq(sessionMessagesTable.id, messageId), eq(sessionMessagesTable.sessionId, sessionId)))
        .get()
      if (!messageRow) return false

      const now = Date.now()
      let updated = false
      for (const { partId, toolCallId, output } of replacements) {
        const archived = tx
          .select({ output: sessionToolOutputsTable.output })
          .from(sessionToolOutputsTable)
          .where(
            and(
              eq(sessionToolOutputsTable.messageId, messageId),
              eq(sessionToolOutputsTable.toolCallId, toolCallId),
              eq(sessionToolOutputsTable.partId, partId)
            )
          )
          .get()
        const partRow = tx
          .select({ payload: sessionMessagePartsTable.payload })
          .from(sessionMessagePartsTable)
          .where(and(eq(sessionMessagePartsTable.messageId, messageId), eq(sessionMessagePartsTable.id, partId)))
          .get()

        if (archived) {
          const preserveArchivedMeta =
            partRow !== undefined &&
            isToolUIPart(partRow.payload) &&
            partRow.payload.state === 'output-available' &&
            isDeferredToolOutput(partRow.payload.output) &&
            Boolean(partRow.payload.output.archivedProviderMetadata)
          const existingArchived = archived.output
          const nextStored =
            preserveArchivedMeta &&
            typeof existingArchived === 'object' &&
            existingArchived !== null &&
            !Array.isArray(existingArchived) &&
            'resultProviderMetadata' in existingArchived
              ? { output, resultProviderMetadata: (existingArchived as Record<string, unknown>).resultProviderMetadata }
              : output
          tx.update(sessionToolOutputsTable)
            .set({ output: nextStored, updatedAt: now })
            .where(
              and(
                eq(sessionToolOutputsTable.messageId, messageId),
                eq(sessionToolOutputsTable.toolCallId, toolCallId),
                eq(sessionToolOutputsTable.partId, partId)
              )
            )
            .run()
          updated = true
          continue
        }

        if (
          partRow &&
          isToolUIPart(partRow.payload) &&
          partRow.payload.toolCallId === toolCallId &&
          partRow.payload.state === 'output-available' &&
          !isDeferredToolOutput(partRow.payload.output) &&
          !isPersistedToolOutput(partRow.payload.output)
        ) {
          tx.update(sessionMessagePartsTable)
            .set({ payload: { ...partRow.payload, output }, updatedAt: now })
            .where(and(eq(sessionMessagePartsTable.messageId, messageId), eq(sessionMessagePartsTable.id, partId)))
            .run()
          updated = true
        }
      }

      if (!updated) return false
      const currentParts = tx
        .select({ payload: sessionMessagePartsTable.payload })
        .from(sessionMessagePartsTable)
        .where(eq(sessionMessagePartsTable.messageId, messageId))
        .orderBy(asc(sessionMessagePartsTable.seq))
        .all()
        .map((row) => row.payload)
      replaceAgentSessionMessageFileRefsTx(tx, messageId, { parts: currentParts }, false)
      return true
    })
  }

  private notifyToolApprovalChange(sessionId: string, messageId: string): void {
    agentSessionService.notifyReadModelChange([sessionId], 'projection')
    notifyDataApiDataChange([
      {
        endpoint: '/agent-sessions/:sessionId/messages',
        kind: 'projection',
        routeParams: { sessionId },
        entityIds: [messageId]
      }
    ])
    agentSessionService.notifySessionUpdated(sessionId)
  }
}

export const agentSessionMessageService = new AgentSessionMessageService()
registerDataService('AgentSessionMessageService', agentSessionMessageService)

import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { access as accessAsync, lstat as lstatAsync, readdir as readdirAsync } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  sql
} from 'drizzle-orm'
import { chunk } from 'es-toolkit'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable as agentsTable } from '@data/db/schemas/agent'
import { agentChannelSessionTable } from '@data/db/schemas/agentChannel'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import {
  type AgentSessionRow as SessionRow,
  type AgentSessionType,
  agentSessionTable as sessionsTable
} from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { type AgentWorkspaceRow, agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import {
  type AgentWorkspaceEnvironmentRow,
  agentWorkspaceEnvironmentTable
} from '@data/db/schemas/agentWorkspaceEnvironment'
import { artifactTable } from '@data/db/schemas/artifact'
import { pinTable } from '@data/db/schemas/pin'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import {
  agentWorkspaceEnvironmentService,
  rowToAgentWorkspaceEnvironment
} from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService, rowToAgentWorkspace } from '@data/services/AgentWorkspaceService'
import { getDataService } from '@data/services/dataServiceRegistry'
import { groupService } from '@data/services/GroupService'
import { modelService } from '@data/services/ModelService'
import { pinService } from '@data/services/PinService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { providerService } from '@data/services/ProviderService'
import { nullsToUndefined, timestampToISO } from '@data/services/utils/rowMappers'
import { loggerService } from '@logger'
import { Emitter, type Event } from '@main/core/lifecycle'
import { getAppLanguage } from '@main/i18n'
import { isDirectoryAccessible, isDirectoryAccessibleAsync, withProbeTimeout } from '@main/utils/isDirectoryAccessible'
import { parseJsonSortKey, selectNamePage } from '@main/utils/listOrdering'
import { buildSearchSnippet } from '@main/utils/searchSnippet'
import {
  type PersistedAgentSessionContextUsage,
  PersistedAgentSessionContextUsageSchema
} from '@shared/ai/agentSessionContextUsage'
import { type LocalAgentModelSelection, LocalAgentModelSelectionSchema } from '@shared/ai/localAgent'
import { isPiCompatibleModel } from '@shared/ai/piModelCompatibility'
import { DataApiError, DataApiErrorFactory } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type {
  AgentSessionEntity,
  CreateAgentSessionDto,
  DeleteAgentSessionsResult,
  LatestAgentSessionQuery,
  ListAgentSessionsQuery,
  MoveAgentSessionDto,
  ReusableAgentSessionPlaceholdersResponse,
  ReuseOrCreateAgentSessionDto,
  UpdateAgentSessionDto
} from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { EntitySearchItem } from '@shared/data/api/schemas/search'
import type { CursorPaginationResponse, DataApiDataChangeEffect } from '@shared/data/api/types'
import type { AgentSessionImportMetadata } from '@shared/data/types/conversationImport'
import { isUniqueModelId, parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'
import { sanitizeConversationTitle } from '@shared/utils/conversationTitle'
import { createNameComparator } from '@shared/utils/nameOrdering'

import { ensureAgentSessionRootTx, touchAgentSessionHistoryRevisionTx } from './agentSessionMessageTree'
import { evictAgentWorkbenchTabGroups } from './agentWorkbenchTabGroupsStore'
import {
  deleteImportedHistoryTx,
  findImportedSessionTx,
  importedMetadataSql,
  setImportedMetadataTx
} from './importedSessionHistory'
import { decodeListCursor, keysetOrdering } from './utils/keysetCursor'
import { applyMoves, insertWithOrderKey } from './utils/orderKey'
import {
  decodePinnedListCursor,
  encodeEntityCursor,
  encodeEntitySectionStart,
  encodePinCursor
} from './utils/pinnedListCursor'

const logger = loggerService.withContext('AgentSessionService')

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const SQLITE_INARRAY_CHUNK = 500
const conversationFilter = eq(sessionsTable.type, 'conversation')
// MAX is NULL without links and 0 when every link is unbound, so a bound conversation keeps its own source:
// creating a task from a conversation binds it, and Work hides the scheduled source by default.
const linkedSourceSql = sql<'scheduled' | 'channel' | null>`CASE
  WHEN (SELECT MAX(${agentTaskConversationTable.isBound}) FROM ${agentTaskConversationTable} WHERE ${agentTaskConversationTable.sessionId} = ${sessionsTable.id}) = 0 THEN 'scheduled'
  WHEN EXISTS (SELECT 1 FROM ${agentChannelSessionTable} WHERE ${agentChannelSessionTable.sessionId} = ${sessionsTable.id}) THEN 'channel'
END`
type SessionEntitySearchItem = Extract<EntitySearchItem, { type: 'session' }>
// agentId is main-only: reassignment must go through AgentLifecycleService, which settles the live runtime first.
type AgentSessionPatch = Omit<UpdateAgentSessionDto, 'completed'> & {
  agentId?: string
  completed?: boolean
  completedAt?: number | null
}
/** Main-only: `shared` puts a task run session in a workspace another session owns, without a copy. */
export type CreateAgentSessionInput = Omit<CreateAgentSessionDto, 'workspace'> & {
  workspace: AgentSessionWorkspaceSource | { type: 'shared'; workspaceId: string }
}
export type SessionMetadataSearchMatch = {
  field: 'name' | 'description'
  snippet: string
}

export type SessionMetadataSearchResult = {
  item: SessionEntitySearchItem
  matches: SessionMetadataSearchMatch[]
}

export type AddressableAgentSession = {
  agentId: string
  agentName: string
  sessionId: string
  sessionName: string
}

export type EligibleAgentSessionMetadata = {
  sessionId: string
  agentId: string
  name: string
  updatedAt: number
}

export interface AgentSessionCatalogChangedEvent {
  readonly kind: 'membership' | 'projection'
  readonly sessionIds: readonly string[]
}

function publishTaskReadModelChanges(taskIds: readonly string[]): void {
  if (taskIds.length === 0) return
  // Resolve lazily because AgentTaskService reads the Session-owned relation.
  getDataService('AgentTaskService').notifyReadModelChange(taskIds)
}

const { contextUsage: _omittedListContextUsage, ...sessionListColumns } = getTableColumns(sessionsTable)

type JoinedSessionRow = {
  session: Omit<SessionRow, 'contextUsage'> & { contextUsage?: SessionRow['contextUsage'] }
  linkedSource?: AgentSessionEntity['linkedSource'] | null
  importMetadata?: AgentSessionImportMetadata | null
  workspace: AgentWorkspaceRow
  environment?: AgentWorkspaceEnvironmentRow | null
}

/**
 * Caller-supplied hook run inside the trash transaction with the root sessions
 * whose system workspace needs a background archive. Lets the lifecycle layer
 * enqueue jobs atomically without this data service owning the side effect.
 */
export type ArchivedSystemWorkspacesHook = (tx: DbOrTx, sessionIds: string[]) => void

export type AgentSessionDeletionOutcome = {
  deletedIds: string[]
  taskScheduleIds: string[]
  deliveryResults: AgentSessionMessageEntity[]
  touchedRunReports?: boolean
}

export type AgentSessionBatchDeletionOutcome = AgentSessionDeletionOutcome & {
  purgedSystemWorkspacePaths: string[]
  deletedAt?: number
}

/** What deleting sessions did to the system workspaces they referenced. */
type SystemWorkspaceRelease = {
  /** Paths of system workspaces whose last referencing session was deleted. */
  purgedSystemWorkspacePaths: string[]
  /** One archived root session per workspace a deleted live session had kept unpacked. */
  releasedArchivedSessionIds: string[]
}

export type ReuseOrCreateAgentSessionOutcome = ReusableAgentSessionPlaceholdersResponse & {
  deliveryResults: AgentSessionMessageEntity[]
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripUndefined) as T
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, stripUndefined(entry)])
    ) as T
  }
  return value
}

function parsePersistedContextUsage(raw: unknown): PersistedAgentSessionContextUsage | null {
  if (raw == null) return null
  const parsed = PersistedAgentSessionContextUsageSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

function rowToSession(row: JoinedSessionRow, options?: { includeContextUsage?: boolean }): AgentSessionEntity {
  const clean = nullsToUndefined(row.session)
  return {
    id: clean.id,
    // agentId is legitimately nullable (orphans only via cascade) — preserve T | null.
    agentId: row.session.agentId,
    groupId: row.session.groupId ?? null,
    model: (row.session.model ?? null) as UniqueModelId | null,
    name: clean.name,
    isNameManuallyEdited: clean.isNameManuallyEdited,
    description: clean.description,
    workspaceId: clean.workspaceId,
    workspace: rowToAgentWorkspace(row.workspace),
    ...(row.session.environmentId != null ? { environmentId: row.session.environmentId } : {}),
    ...(row.environment ? { environment: rowToAgentWorkspaceEnvironment(row.environment) } : {}),
    ...(options?.includeContextUsage ? { contextUsage: parsePersistedContextUsage(row.session.contextUsage) } : {}),
    traceId: clean.traceId,
    ...(row.linkedSource && { linkedSource: row.linkedSource }),
    ...(row.importMetadata ? { importMetadata: row.importMetadata } : {}),
    orderKey: clean.orderKey,
    lastActivityAt: timestampToISO(row.session.lastActivityAt),
    completedAt: row.session.completedAt != null ? timestampToISO(row.session.completedAt) : null,
    createdAt: timestampToISO(row.session.createdAt),
    updatedAt: timestampToISO(row.session.updatedAt),
    deletedAt: row.session.deletedAt != null ? timestampToISO(row.session.deletedAt) : undefined
  }
}

function validateSessionGroupTx(tx: Pick<DbOrTx, 'select'>, groupId: string | null | undefined): void {
  if (groupId == null) return

  const group = groupService.findByIdTx(tx, groupId)
  if (!group) {
    const message = `Session group not found: ${groupId}`
    throw DataApiErrorFactory.validation({ groupId: [message] }, message)
  }

  if (group.entityType !== 'session') {
    const message = `Session group must have entityType 'session': ${groupId}`
    throw DataApiErrorFactory.validation({ groupId: [message] }, message)
  }
}

function buildSearchPredicate(search: string | undefined): SQL | undefined {
  const trimmed = search?.trim()
  if (!trimmed) return undefined

  const pattern = `%${trimmed.replace(/[\\%_]/g, '\\$&')}%`
  const nameMatch = sql`${sessionsTable.name} LIKE ${pattern} ESCAPE '\\'`
  const descriptionMatch = sql`${sessionsTable.description} LIKE ${pattern} ESCAPE '\\'`

  return or(nameMatch, descriptionMatch)
}

export function agentSessionReadModelEffects(
  sessionIds: readonly string[],
  kind: 'membership' | 'projection'
): DataApiDataChangeEffect[] {
  if (sessionIds.length === 0) return []
  const entityIds = [...new Set(sessionIds)]
  const db = application.get('DbService').getDb()
  const backgroundIds = new Set(
    chunk(entityIds, SQLITE_INARRAY_CHUNK).flatMap((idChunk) =>
      db
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(and(inArray(sessionsTable.id, idChunk), eq(sessionsTable.type, 'background')))
        .all()
        .map((row) => row.id)
    )
  )
  const conversationIds = entityIds.filter((id) => !backgroundIds.has(id))
  if (conversationIds.length === 0) return [{ endpoint: '/agent-sessions/:sessionId', entityIds }]
  return [
    { endpoint: '/agent-sessions', kind, entityIds: conversationIds },
    { endpoint: '/agent-sessions', kind: 'order', dimension: 'lastActivityAt', entityIds: conversationIds },
    { endpoint: '/agent-sessions/:sessionId', entityIds },
    { endpoint: '/agent-sessions/latest' }
  ]
}

// Pi needs a resolvable, gateway-routable chat model; stale or subscription-only overrides cannot run.
function isPiServableUniqueModel(uniqueModelId: string): boolean {
  try {
    if (!isUniqueModelId(uniqueModelId)) return false
    const { providerId, modelId } = parseUniqueModelId(uniqueModelId)
    return isPiCompatibleModel(providerService.getByProviderId(providerId), modelService.getByKey(providerId, modelId))
  } catch {
    return false
  }
}

/** Folder probe results for a recovery rebind, computed before the write transaction. */
export interface AgentWorkspaceRecoveryPreflight {
  expectedWorkspaceId: string
  currentAccessible: boolean
  targetAccessible: boolean
  /** Set when the conversation's native history cannot be continued from the replacement folder. */
  historyProblem?: string
}

const MANAGED_CLAUDE_ROOT_TAIL = '/Agents/.claude'

/** A saved managed Claude config dir from any machine: its absolute prefix differs, its tail does not. */
function isManagedClaudeConfigDir(dir: string): boolean {
  return dir.replace(/\\/g, '/').replace(/\/+$/, '').endsWith(MANAGED_CLAUDE_ROOT_TAIL)
}

/** Claude Code's history recovery, registered by the AI layer: data/ must not import ai/. */
export type ClaudeWorkspaceRecovery = (input: {
  configDir: string
  targetCwd: string
  sourceCwd: string
  nativeThreadId: string
}) => Promise<void>

let claudeWorkspaceRecovery: ClaudeWorkspaceRecovery | undefined

export function registerClaudeWorkspaceRecovery(recovery: ClaudeWorkspaceRecovery): void {
  claudeWorkspaceRecovery = recovery
}

type NativeHistoryProbe =
  | {
      kind: 'claude-code'
      configDir: string
      foreignConfigDir: boolean
      /** A managed-root branch from another profile path; its history may have been restored under ours. */
      relocatable: boolean
      managedRoot: string
      nativeThreadId: string | null
    }
  | { kind: 'pi-durable'; storePath: string }

export class AgentSessionService {
  createChildArchiveTx(tx: DbOrTx, ownerSessionId: string, name: string): string {
    const owner = tx.select().from(sessionsTable).where(eq(sessionsTable.id, ownerSessionId)).get()
    if (!owner || owner.deletedAt) throw new Error('Child archive owner is unavailable')
    const id = uuidv4()
    const createdAt = Date.now()
    this.insertTx(tx, {
      id,
      ownerSessionId,
      type: 'background',
      name,
      workspaceId: owner.workspaceId,
      environmentId: owner.environmentId,
      agentId: owner.agentId,
      createdAt,
      updatedAt: createdAt
    })
    ensureAgentSessionRootTx(tx, id, createdAt)
    return id
  }

  assertIndependentSession(id: string): void {
    const row = application
      .get('DbService')
      .getDb()
      .select({ owner: sessionsTable.ownerSessionId })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, id))
      .get()
    if (row?.owner) throw new Error('Child execution must be accessed through its native owner')
  }
  private readonly sessionUpdated = new Emitter<{ sessionId: string; messagesChanged?: boolean }>()
  readonly onSessionUpdated: Event<{ sessionId: string; messagesChanged?: boolean }> = this.sessionUpdated.event
  private readonly catalogChanged = new Emitter<AgentSessionCatalogChangedEvent>()
  readonly onCatalogChanged: Event<AgentSessionCatalogChangedEvent> = this.catalogChanged.event
  private readonly sessionsDeleted = new Emitter<{ sessionIds: readonly string[]; permanent: boolean }>()
  readonly onSessionsDeleted: Event<{ sessionIds: readonly string[]; permanent: boolean }> = this.sessionsDeleted.event

  private emitCatalogChanged(effects: readonly DataApiDataChangeEffect[], kind: 'membership' | 'projection'): void {
    const conversationEffect = effects.find((effect) => effect.endpoint === '/agent-sessions' && effect.kind === kind)
    if (conversationEffect?.entityIds?.length) {
      this.catalogChanged.fire({ kind, sessionIds: conversationEffect.entityIds })
    }
  }

  notifyCatalogChanged(sessionIds: readonly string[], kind: 'membership' | 'projection'): void {
    const effects = agentSessionReadModelEffects(sessionIds, kind)
    this.emitCatalogChanged(effects, kind)
  }

  notifySessionsDeleted(sessionIds: readonly string[], permanent: boolean): void {
    if (sessionIds.length === 0) return
    this.sessionsDeleted.fire({ sessionIds: [...new Set(sessionIds)], permanent })
  }

  notifyModelUpdated(sessionId: string): void {
    notifyDataApiDataChange([
      ...agentSessionReadModelEffects([sessionId], 'projection'),
      { endpoint: '/agent-sessions/:sessionId/context-usage', routeParams: { sessionId } }
    ])
    this.sessionUpdated.fire({ sessionId })
  }

  notifySessionUpdated(sessionId: string, messagesChanged = true): void {
    this.sessionUpdated.fire({ sessionId, messagesChanged })
  }

  notifyEnvironmentUpdated(sessionId: string): void {
    this.notifyReadModelChange([sessionId], 'projection')
    this.sessionUpdated.fire({ sessionId })
  }

  notifyReadModelChange(
    sessionIds: readonly string[],
    kind: 'membership' | 'projection',
    restoredAgentId?: string | null,
    options?: { touchedRunReports?: boolean }
  ): void {
    const effects = agentSessionReadModelEffects(sessionIds, kind)
    if (effects.length === 0) return
    if (kind === 'membership') effects.push({ endpoint: '/agent-workspaces', kind: 'membership' })
    // Physical deletion clears ON DELETE SET NULL before post-commit reads, so callers pass pre-delete evidence.
    if (kind === 'membership' && (options?.touchedRunReports || this.linkedToRuns(sessionIds))) {
      effects.push(
        { endpoint: '/agent-task-runs', kind: 'projection' },
        { endpoint: '/agents/:agentId/tasks/:taskId/logs', kind: 'projection' }
      )
    }
    if (restoredAgentId) {
      effects.push({
        endpoint: '/agents/:agentId/artifacts',
        kind: 'membership',
        routeParams: { agentId: restoredAgentId }
      })
    }
    notifyDataApiDataChange(effects)
    this.emitCatalogChanged(effects, kind)
  }

  private linkedToRuns(sessionIds: readonly string[]): boolean {
    return this.linkedToRunsTx(application.get('DbService').getDb(), sessionIds)
  }

  private linkedToRunsTx(tx: DbOrTx, sessionIds: readonly string[]): boolean {
    return chunk([...sessionIds], SQLITE_INARRAY_CHUNK).some(
      (idChunk) =>
        tx
          .select({ id: agentTaskRunTable.id })
          .from(agentTaskRunTable)
          .where(
            or(inArray(agentTaskRunTable.reportSessionId, idChunk), inArray(agentTaskRunTable.runSessionId, idChunk))
          )
          .limit(1)
          .get() !== undefined
    )
  }

  notifyPurged(sessionIds: readonly string[], options?: { touchedRunReports?: boolean }): void {
    if (sessionIds.length === 0) return
    this.notifyReadModelChange(sessionIds, 'membership', undefined, options)
    evictAgentWorkbenchTabGroups(sessionIds)
    notifyDataApiDataChange([
      { endpoint: '/agent-sessions/:sessionId/messages', kind: 'membership' },
      { endpoint: '/agent-sessions/:sessionId/messages/:messageId' },
      { endpoint: '/ai-usage-records/local', kind: 'membership' },
      ...sessionIds.map((sessionId) => ({
        endpoint: '/agent-sessions/:sessionId/cost' as const,
        routeParams: { sessionId }
      })),
      ...sessionIds.map((sessionId) => ({
        endpoint: '/agent-sessions/:sessionId/context-usage' as const,
        routeParams: { sessionId }
      })),
      ...sessionIds.map((sessionId) => ({
        endpoint: '/agent-sessions/:sessionId/stats' as const,
        routeParams: { sessionId }
      }))
    ])
    this.notifySessionsDeleted(sessionIds, true)
  }

  listAddressableByCursor(query: {
    agentId?: string
    cursor?: string
    limit?: number
  }): CursorPaginationResponse<AddressableAgentSession> {
    const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), 100)
    const filters = [conversationFilter, isNull(agentsTable.deletedAt), isNull(sessionsTable.deletedAt)]
    if (query.agentId) filters.push(eq(sessionsTable.agentId, query.agentId))
    if (query.cursor) filters.push(gt(sessionsTable.id, query.cursor))
    const rows = application
      .get('DbService')
      .getDb()
      .select({
        agentId: agentsTable.id,
        agentName: agentsTable.name,
        sessionId: sessionsTable.id,
        sessionName: sessionsTable.name
      })
      .from(sessionsTable)
      .innerJoin(agentsTable, eq(sessionsTable.agentId, agentsTable.id))
      .where(and(...filters))
      .orderBy(asc(sessionsTable.id))
      .limit(limit + 1)
      .all()
    const hasNext = rows.length > limit
    const items = hasNext ? rows.slice(0, limit) : rows
    return { items, nextCursor: hasNext ? items.at(-1)?.sessionId : undefined }
  }

  search(query: { q: string; limit: number; updatedAtFrom?: number; agentId?: string }): SessionEntitySearchItem[] {
    return this.searchWithMetadataEvidence(query).map((result) => result.item)
  }

  searchWithMetadataEvidence(query: {
    q: string
    limit: number
    updatedAtFrom?: number
    agentId?: string
    addressableOnly?: boolean
  }): SessionMetadataSearchResult[] {
    const db = application.get('DbService').getDb()
    const limit = Math.min(query.limit, MAX_LIMIT)
    const filters: SQL[] = [conversationFilter, isNull(sessionsTable.deletedAt)]
    const search = buildSearchPredicate(query.q)
    if (search) filters.push(search)
    if (query.agentId) filters.push(eq(sessionsTable.agentId, query.agentId))
    if (query.addressableOnly) filters.push(isNotNull(agentsTable.id))
    if (query.updatedAtFrom !== undefined) {
      filters.push(gte(sessionsTable.updatedAt, query.updatedAtFrom))
    }

    const rows = db
      .select({
        id: sessionsTable.id,
        agentId: sessionsTable.agentId,
        agentName: agentsTable.name,
        name: sessionsTable.name,
        description: sessionsTable.description,
        lastActivityAt: sessionsTable.lastActivityAt
      })
      .from(sessionsTable)
      .leftJoin(agentsTable, and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt)))
      .where(filters.length > 0 ? and(...filters) : undefined)
      .orderBy(desc(sessionsTable.lastActivityAt), asc(sessionsTable.id))
      .limit(limit)
      .all()

    const searchTerm = query.q.trim()
    const normalizedQuery = searchTerm.toLocaleLowerCase()
    return rows.map((row) => {
      const matches: SessionMetadataSearchMatch[] = []
      if (searchTerm && row.name.toLocaleLowerCase().includes(normalizedQuery)) {
        matches.push({ field: 'name', snippet: buildSearchSnippet(row.name, [searchTerm], 'substring') })
      }
      if (searchTerm && row.description?.toLocaleLowerCase().includes(normalizedQuery)) {
        matches.push({
          field: 'description',
          snippet: buildSearchSnippet(row.description, [searchTerm], 'substring')
        })
      }
      return {
        item: {
          type: 'session',
          id: row.id,
          title: row.name,
          subtitle: row.agentName ?? undefined,
          lastActivityAt: timestampToISO(row.lastActivityAt),
          target: { sessionId: row.id, agentId: row.agentId }
        },
        matches
      }
    })
  }

  create(
    dto: CreateAgentSessionInput,
    type: AgentSessionType = 'conversation',
    taskId: string | null = null
  ): AgentSessionEntity {
    const id = uuidv4()
    withSqliteErrors(
      () => application.get('DbService').withWriteTx((tx) => this.createTx(tx, id, dto, type, Date.now(), taskId)),
      {
        ...defaultHandlersFor('Session', id),
        foreignKey: () => DataApiErrorFactory.notFound('Agent or Workspace')
      }
    )
    this.notifyReadModelChange([id], 'membership')
    return this.getById(id)
  }

  /**
   * DB-only create primitive for caller-owned transaction composition.
   * The caller supplies the reserved id and owns the outer commit boundary.
   */
  createTx(
    tx: DbOrTx,
    id: string,
    dto: CreateAgentSessionInput,
    type: AgentSessionType = 'conversation',
    createdAt = Date.now(),
    taskId: string | null = null,
    localModel: LocalAgentModelSelection | null = null,
    environmentId: string | null = null
  ): void {
    this.assertAgentExistsTx(tx, dto.agentId)
    if (dto.model !== undefined && dto.model !== null && !isUniqueModelId(dto.model)) {
      throw DataApiErrorFactory.invalidOperation('create session', `unknown model: ${dto.model}`)
    }
    const [owner] = tx.select({ type: agentsTable.type }).from(agentsTable).where(eq(agentsTable.id, dto.agentId)).all()
    if (owner?.type === 'local' && !agentProviderService.isEnabledTx(tx, dto.agentId))
      throw DataApiErrorFactory.invalidOperation('create session', 'Local agent is disabled')
    if (owner?.type === 'local' && dto.model != null) {
      throw DataApiErrorFactory.invalidOperation(
        'create session',
        'Local agent sessions do not accept a provider model override'
      )
    }
    if (localModel != null) {
      if (owner?.type !== 'local') {
        throw DataApiErrorFactory.invalidOperation(
          'create session',
          'Only local agent sessions accept a local model override'
        )
      }
      const parsed = LocalAgentModelSelectionSchema.safeParse(localModel)
      if (!parsed.success || parsed.data.kind === 'native-default') {
        throw DataApiErrorFactory.invalidOperation('create session', 'Invalid local session model override')
      }
    }

    let workspaceId: string
    switch (dto.workspace.type) {
      case AGENT_WORKSPACE_TYPE.USER: {
        const workspace = agentWorkspaceService.getByIdTx(tx, dto.workspace.workspaceId, { includeSystem: true })
        if (workspace.type !== AGENT_WORKSPACE_TYPE.USER) {
          throw DataApiErrorFactory.invalidOperation(
            'create session',
            'workspace source must reference a user workspace'
          )
        }
        workspaceId = workspace.id
        break
      }
      case AGENT_WORKSPACE_TYPE.SYSTEM: {
        workspaceId = agentWorkspaceService.createSystemWorkspaceForSessionTx(tx, { sessionId: id, createdAt }).id
        break
      }
      case 'shared': {
        workspaceId = agentWorkspaceService.getByIdTx(tx, dto.workspace.workspaceId, { includeSystem: true }).id
        break
      }
      default: {
        const exhaustive: never = dto.workspace
        throw DataApiErrorFactory.invalidOperation(
          'create session',
          `unsupported workspace source: ${String(exhaustive)}`
        )
      }
    }

    if (environmentId != null) {
      agentWorkspaceEnvironmentService.assertBindableTx(tx, environmentId, workspaceId, 'create session')
    }

    this.insertTx(tx, {
      id,
      type,
      agentId: dto.agentId,
      name: dto.name,
      description: dto.description,
      model: dto.model,
      ...(localModel ? { localModel } : {}),
      taskId,
      workspaceId,
      environmentId,
      createdAt,
      updatedAt: createdAt
    })
    ensureAgentSessionRootTx(tx, id, createdAt)
  }

  findImportedTx(tx: DbOrTx, source: string, originalSessionId: string) {
    return findImportedSessionTx(tx, source, originalSessionId)
  }

  setImportMetadataTx(tx: DbOrTx, id: string, metadata: AgentSessionImportMetadata, lastActivityAt: number): void {
    setImportedMetadataTx(tx, id, metadata)
    tx.update(sessionsTable).set({ lastActivityAt, updatedAt: lastActivityAt }).where(eq(sessionsTable.id, id)).run()
  }

  finishHistoryImportTx(tx: DbOrTx, sessionId: string, updatedAt: number): void {
    tx.update(sessionsTable)
      .set({ isNameManuallyEdited: true, updatedAt, lastActivityAt: updatedAt })
      .where(eq(sessionsTable.id, sessionId))
      .run()
    touchAgentSessionHistoryRevisionTx(tx, sessionId, { timestampMs: updatedAt, minOnly: true })
  }

  /** Bump metadata modification time from a foreign service's transaction. */
  touchUpdatedAtTx(tx: DbOrTx, sessionId: string, timestampMs: number): void {
    tx.update(sessionsTable).set({ updatedAt: timestampMs }).where(eq(sessionsTable.id, sessionId)).run()
  }

  /** Monotonically advance a session's activity time within the caller's write transaction. */
  advanceLastActivityAtTx(tx: DbOrTx, sessionId: string, timestamp: number): void {
    const updated = tx
      .update(sessionsTable)
      .set({
        lastActivityAt: sql`max(${sessionsTable.lastActivityAt}, ${timestamp})`,
        updatedAt: sql`max(${sessionsTable.updatedAt}, ${timestamp})`,
        // Reopen only when activity strictly advances past both lastActivityAt and completedAt.
        completedAt: sql`case when ${timestamp} > ${sessionsTable.lastActivityAt} and (${sessionsTable.completedAt} is null or ${timestamp} > ${sessionsTable.completedAt}) then null else ${sessionsTable.completedAt} end`
      })
      .where(and(eq(sessionsTable.id, sessionId), isNull(sessionsTable.deletedAt)))
      .returning({ id: sessionsTable.id })
      .all()
    if (updated.length !== 1) throw DataApiErrorFactory.notFound('Session', sessionId)
  }

  private assertAgentExistsTx(tx: DbOrTx, agentId: string): void {
    const [agent] = tx
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(and(eq(agentsTable.id, agentId), isNull(agentsTable.deletedAt)))
      .limit(1)
      .all()
    if (!agent) throw DataApiErrorFactory.notFound('Agent', agentId)
  }

  /** Batch-check that every id is a live conversation session (not missing, trashed, or background). */
  assertConversationsAvailable(ids: readonly string[]): void {
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return
    const db = application.get('DbService').getDb()
    const found = new Set<string>()
    for (let i = 0; i < uniqueIds.length; i += SQLITE_INARRAY_CHUNK) {
      const chunk = uniqueIds.slice(i, i + SQLITE_INARRAY_CHUNK)
      const rows = db
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(and(inArray(sessionsTable.id, chunk), conversationFilter, isNull(sessionsTable.deletedAt)))
        .all()
      for (const row of rows) found.add(row.id)
    }
    for (const id of ids) {
      if (!found.has(id)) {
        throw DataApiErrorFactory.notFound('Session', id)
      }
    }
  }

  getConversationById(id: string): AgentSessionEntity {
    return this.readById(id, conversationFilter)
  }

  getById(id: string, options?: { includeTaskReuse: boolean }) {
    return this.readById(id, undefined, options?.includeTaskReuse)
  }

  /** Read `{ id -> agentId }` for active or trashed sessions (used for permanent-delete cleanup). */
  listAgentIdsBySessionIds(ids: readonly string[]): Map<string, string> {
    if (ids.length === 0) return new Map()
    const rows = application
      .get('DbService')
      .getDb()
      .select({ id: sessionsTable.id, agentId: sessionsTable.agentId })
      .from(sessionsTable)
      .where(inArray(sessionsTable.id, [...ids]))
      .all()
    const map = new Map<string, string>()
    for (const row of rows) {
      if (row.agentId) map.set(row.id, row.agentId)
    }
    return map
  }

  getLocalModel(sessionId: string): LocalAgentModelSelection | undefined {
    return this.getLocalModelTx(application.get('DbService').getDb(), sessionId)
  }

  setLocalModel(sessionId: string, localModel: LocalAgentModelSelection | null): void {
    const validated = localModel != null ? LocalAgentModelSelectionSchema.parse(localModel) : null
    const stored = validated && validated.kind !== 'native-default' ? validated : null
    const result = application
      .get('DbService')
      .getDb()
      .update(sessionsTable)
      .set({ localModel: stored, updatedAt: Date.now() })
      .where(and(eq(sessionsTable.id, sessionId), isNull(sessionsTable.deletedAt)))
      .run()
    if (result.changes > 0) this.notifyModelUpdated(sessionId)
  }

  getLocalModelTx(tx: Pick<DbOrTx, 'select'>, sessionId: string): LocalAgentModelSelection | undefined {
    const row = tx
      .select({ localModel: sessionsTable.localModel })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.id, sessionId), isNull(sessionsTable.deletedAt)))
      .get()
    if (!row?.localModel) return undefined
    const parsed = LocalAgentModelSelectionSchema.safeParse(row.localModel)
    return parsed.success && parsed.data.kind !== 'native-default' ? parsed.data : undefined
  }

  updateLocalModel(sessionId: string, localModel: LocalAgentModelSelection | null): AgentSessionEntity {
    withSqliteErrors(
      () => application.get('DbService').withWriteTx((tx) => this.updateLocalModelTx(tx, sessionId, localModel)),
      defaultHandlersFor('Session', sessionId)
    )
    this.notifyModelUpdated(sessionId)
    return this.getConversationById(sessionId)
  }

  updateLocalModelTx(tx: DbOrTx, sessionId: string, localModel: LocalAgentModelSelection | null): void {
    const [current] = tx
      .select({ agentId: sessionsTable.agentId })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.id, sessionId), conversationFilter, isNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()
    if (!current) throw DataApiErrorFactory.notFound('Session', sessionId)
    if (!current.agentId) {
      throw DataApiErrorFactory.invalidOperation('update local model', 'Session has no active agent')
    }
    const [owner] = tx
      .select({ type: agentsTable.type })
      .from(agentsTable)
      .where(and(eq(agentsTable.id, current.agentId), isNull(agentsTable.deletedAt)))
      .limit(1)
      .all()
    if (!owner || owner.type !== 'local') {
      throw DataApiErrorFactory.invalidOperation(
        'update local model',
        'Only local agent sessions accept a local model override'
      )
    }
    if (!agentProviderService.isEnabledTx(tx, current.agentId)) {
      throw DataApiErrorFactory.invalidOperation('update local model', 'Local agent is disabled')
    }
    if (localModel !== null) {
      const parsed = LocalAgentModelSelectionSchema.safeParse(localModel)
      if (!parsed.success || parsed.data.kind === 'native-default') {
        throw DataApiErrorFactory.invalidOperation('update local model', 'Invalid local session model override')
      }
    }
    tx.update(sessionsTable)
      .set({ localModel, updatedAt: sessionsTable.updatedAt })
      .where(and(eq(sessionsTable.id, sessionId), conversationFilter, isNull(sessionsTable.deletedAt)))
      .run()
  }

  clearLocalModelsForAgentTx(tx: DbOrTx, agentId: string, kind?: 'cherry' | 'native'): string[] {
    return tx
      .update(sessionsTable)
      .set({ localModel: null, contextUsage: null, updatedAt: sessionsTable.updatedAt })
      .where(
        and(
          eq(sessionsTable.agentId, agentId),
          isNotNull(sessionsTable.localModel),
          ...(kind
            ? [
                sql`json_valid(${sessionsTable.localModel})`,
                sql`json_extract(${sessionsTable.localModel}, '$.kind') = ${kind}`
              ]
            : [])
        )
      )
      .returning({ id: sessionsTable.id })
      .all()
      .map((row) => row.id)
  }

  clearContextUsageForAgentDefaultFollowersTx(tx: DbOrTx, agentId: string): string[] {
    return tx
      .update(sessionsTable)
      .set({ contextUsage: null, updatedAt: sessionsTable.updatedAt })
      .where(
        and(
          eq(sessionsTable.agentId, agentId),
          isNull(sessionsTable.deletedAt),
          isNull(sessionsTable.model),
          isNotNull(sessionsTable.contextUsage)
        )
      )
      .returning({ id: sessionsTable.id })
      .all()
      .map((row) => row.id)
  }

  isOrdinaryConversation(id: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(and(eq(sessionsTable.id, id), conversationFilter, isNull(sessionsTable.deletedAt)))
        .get()
    )
  }

  isOneOffTaskSession(id: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(and(eq(sessionsTable.id, id), isNotNull(sessionsTable.taskId), eq(sessionsTable.type, 'background')))
        .get()
    )
  }

  private readById(id: string, scope?: SQL, includeTaskReuse = false) {
    const db = application.get('DbService').getDb()
    const [row] = db
      .select({
        session: sessionsTable,
        linkedSource: linkedSourceSql,
        importMetadata: importedMetadataSql(sessionsTable.id),
        workspace: agentWorkspaceTable,
        environment: agentWorkspaceEnvironmentTable
      })
      .from(sessionsTable)
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .leftJoin(agentWorkspaceEnvironmentTable, eq(sessionsTable.environmentId, agentWorkspaceEnvironmentTable.id))
      .where(and(eq(sessionsTable.id, id), scope, isNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()
    if (!row) throw DataApiErrorFactory.notFound('Session', id)
    return {
      ...rowToSession(row, { includeContextUsage: true }),
      ...(includeTaskReuse && agentTaskConversationService.isBoundByAnyTask(id) && { isTaskReuseTarget: true })
    }
  }

  /** Read the task's run sessions, including those whose jobs were collected. */
  listTaskSessionIds(taskScheduleId: string): string[] {
    return application
      .get('DbService')
      .getDb()
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(eq(sessionsTable.taskId, taskScheduleId))
      .all()
      .map((row) => row.id)
  }

  getByTaskScheduleId(taskScheduleId: string): AgentSessionEntity | null {
    return this.getByTaskScheduleIdTx(application.get('DbService').getDb(), taskScheduleId)
  }

  getByTaskScheduleIdTx(tx: DbOrTx, taskScheduleId: string): AgentSessionEntity | null {
    const [row] = tx
      .select({
        session: sessionsTable,
        importMetadata: importedMetadataSql(sessionsTable.id),
        workspace: agentWorkspaceTable,
        environment: agentWorkspaceEnvironmentTable
      })
      .from(sessionsTable)
      .innerJoin(
        agentTaskConversationTable,
        and(
          eq(agentTaskConversationTable.sessionId, sessionsTable.id),
          eq(agentTaskConversationTable.taskId, taskScheduleId),
          eq(agentTaskConversationTable.isBound, true)
        )
      )
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .leftJoin(agentWorkspaceEnvironmentTable, eq(sessionsTable.environmentId, agentWorkspaceEnvironmentTable.id))
      .innerJoin(agentsTable, and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt)))
      .where(isNull(sessionsTable.deletedAt))
      .limit(1)
      .all()
    return row ? rowToSession(row) : null
  }

  getAllBoundTaskSessionIds(): Map<string, string> {
    const rows = application
      .get('DbService')
      .getDb()
      .select({ taskScheduleId: agentTaskConversationTable.taskId, sessionId: sessionsTable.id })
      .from(agentTaskConversationTable)
      .innerJoin(sessionsTable, eq(sessionsTable.id, agentTaskConversationTable.sessionId))
      .innerJoin(agentsTable, and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt)))
      .where(and(eq(agentTaskConversationTable.isBound, true), isNull(sessionsTable.deletedAt)))
      .all()
    return new Map(rows.map((row) => [row.taskScheduleId, row.sessionId] as const))
  }

  /** Batch relation read for task list projections. */
  getTaskSessionIdsByScheduleIds(taskScheduleIds: readonly string[]): Map<string, string> {
    return this.getTaskSessionIdsByScheduleIdsTx(application.get('DbService').getDb(), taskScheduleIds)
  }

  getTaskSessionIdsByScheduleIdsTx(tx: DbOrTx, taskScheduleIds: readonly string[]): Map<string, string> {
    if (taskScheduleIds.length === 0) return new Map()
    const rows = tx
      .select({ taskScheduleId: agentTaskConversationTable.taskId, sessionId: sessionsTable.id })
      .from(agentTaskConversationTable)
      .innerJoin(sessionsTable, eq(sessionsTable.id, agentTaskConversationTable.sessionId))
      .innerJoin(agentsTable, and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt)))
      .where(
        and(
          inArray(agentTaskConversationTable.taskId, [...new Set(taskScheduleIds)]),
          eq(agentTaskConversationTable.isBound, true),
          isNull(sessionsTable.deletedAt)
        )
      )
      .all()
    return new Map(rows.map((row) => [row.taskScheduleId, row.sessionId] as const))
  }

  /**
   * What a task needs to know before binding a live session as its conversation:
   * owner, kind and the workspace a task would share with it.
   */
  getTaskBindingFactsTx(
    tx: DbOrTx,
    sessionId: string
  ): {
    agentId: string | null
    type: 'conversation' | 'background'
    workspace: AgentSessionWorkspaceSource
  } | null {
    const [row] = tx
      .select({
        agentId: sessionsTable.agentId,
        type: sessionsTable.type,
        workspaceId: sessionsTable.workspaceId,
        workspaceType: agentWorkspaceTable.type
      })
      .from(sessionsTable)
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .where(and(eq(sessionsTable.id, sessionId), isNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()
    if (!row) return null
    return {
      agentId: row.agentId,
      type: row.type,
      workspace:
        row.workspaceType === AGENT_WORKSPACE_TYPE.USER
          ? { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: row.workspaceId }
          : { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    }
  }

  /**
   * Bind a live conversation to a task schedule that has no bound conversation. Other tasks may
   * bind the same conversation. The task command owner validates schedule type/configuration;
   * this table owner validates session ownership.
   */
  bindTaskScheduleTx(
    tx: DbOrTx,
    params: { sessionId: string; taskScheduleId: string; expectedAgentId: string }
  ): boolean {
    const [session] = tx
      .select({ agentId: sessionsTable.agentId, type: sessionsTable.type })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.id, params.sessionId), isNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()
    if (!session) throw DataApiErrorFactory.notFound('Session', params.sessionId)
    if (session.agentId !== params.expectedAgentId || session.type !== 'conversation') return false
    if (this.getTaskSessionIdsByScheduleIdsTx(tx, [params.taskScheduleId]).size > 0) return false
    agentTaskConversationService.bindTx(tx, params.taskScheduleId, params.sessionId)
    return true
  }

  /** Unbind the task's bound conversation, which stays linked to the task and listed. */
  clearTaskScheduleTx(tx: DbOrTx, taskScheduleId: string): boolean {
    return agentTaskConversationService.unbindTaskTx(tx, taskScheduleId)
  }

  /** Prepare session-owned changes before the caller deletes an agent row. */
  prepareForAgentDeletionTx(
    tx: DbOrTx,
    agentId: string,
    options: { deleteSessions: boolean; onArchivedSystemWorkspacesTx?: ArchivedSystemWorkspacesHook }
  ): {
    sessionIds: string[]
    purgedSessionIds: string[]
    retainedSessionIds: string[]
    taskScheduleIds: string[]
    changeKind: 'membership' | 'projection'
    deliveryResults: AgentSessionMessageEntity[]
    purgedSystemWorkspacePaths: string[]
    touchedRunReports: boolean
  } {
    const sessionIds = tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(eq(sessionsTable.agentId, agentId))
      .all()
      .map((session) => session.id)
    const taskScheduleIds = this.getTaskScheduleIdsForSessionIdsTx(tx, sessionIds)

    if (options.deleteSessions) {
      const deliveryResults: AgentSessionMessageEntity[] = []
      const purgedSystemWorkspacePaths: string[] = []
      const runReportImpact = { touched: false }
      const deletedIds = this.deleteByAgentIdTx(tx, agentId, {
        validateAgent: false,
        deliveryResults,
        purgedSystemWorkspacePaths,
        onArchivedSystemWorkspacesTx: options.onArchivedSystemWorkspacesTx,
        runReportImpact
      })
      return {
        sessionIds: deletedIds,
        purgedSessionIds: deletedIds,
        retainedSessionIds: [],
        taskScheduleIds,
        changeKind: 'membership',
        deliveryResults,
        purgedSystemWorkspacePaths,
        touchedRunReports: runReportImpact.touched
      }
    }

    // Retaining conversations never retains invisible root background sessions (e.g. task run sessions);
    // deleting the agent clears their schedules/audits, so leaving them alive would leak workspaces.
    const backgroundRows = tx
      .select({
        session: sessionsTable,
        importMetadata: importedMetadataSql(sessionsTable.id),
        workspace: agentWorkspaceTable
      })
      .from(sessionsTable)
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .where(
        and(
          eq(sessionsTable.agentId, agentId),
          eq(sessionsTable.type, 'background'),
          isNull(sessionsTable.ownerSessionId)
        )
      )
      .all()
    const purgedBackground =
      backgroundRows.length > 0
        ? this.cascadeDeleteSessionRowsTx(tx, backgroundRows)
        : {
            deletedIds: [],
            taskScheduleIds: [],
            deliveryResults: [],
            purgedSystemWorkspacePaths: [],
            releasedArchivedSessionIds: [],
            touchedRunReports: false
          }
    if (purgedBackground.releasedArchivedSessionIds.length > 0) {
      options.onArchivedSystemWorkspacesTx?.(tx, purgedBackground.releasedArchivedSessionIds)
    }

    const purgedSet = new Set(purgedBackground.deletedIds)
    const retainedSessionIds = sessionIds.filter((id) => !purgedSet.has(id))
    agentTaskConversationService.unbindSessionsTx(tx, retainedSessionIds)
    const retainedDeliveryResults =
      retainedSessionIds.length > 0
        ? getDataService('AgentSessionMessageService').prepareRetainedSessionAgentDeletionTx(tx, retainedSessionIds)
        : []
    return {
      sessionIds: Array.from(new Set([...sessionIds, ...purgedBackground.deletedIds])),
      purgedSessionIds: purgedBackground.deletedIds,
      retainedSessionIds,
      taskScheduleIds: Array.from(new Set([...taskScheduleIds, ...purgedBackground.taskScheduleIds])),
      changeKind: 'projection',
      purgedSystemWorkspacePaths: purgedBackground.purgedSystemWorkspacePaths,
      deliveryResults: [...purgedBackground.deliveryResults, ...retainedDeliveryResults],
      touchedRunReports: Boolean(purgedBackground.touchedRunReports)
    }
  }

  /**
   * The single most-recently-active session, or `null` when there are none.
   *
   * First-entry restore resumes the last-touched session. It cannot read the
   * regular first page of `listByCursor` for this: that pages pinned-first then
   * by `orderKey ASC` (creation/manual order, newest-created first), so a
   * recently-active session is not guaranteed to be on it. This
   * `lastActivityAt DESC LIMIT 1` proves global latest independent of the rail's ordering.
   *
   * An optional `agentId` narrows the scan to one agent's sessions — used by
   * per-agent sidebar entries to resume that agent's last conversation.
   */
  getLatestActive(query: LatestAgentSessionQuery = {}): AgentSessionEntity | null {
    const db = application.get('DbService').getDb()
    const ownerFilter =
      query.agentId === 'unlinked'
        ? or(isNull(sessionsTable.agentId), isNull(agentsTable.id))
        : query.agentId
          ? eq(agentsTable.id, query.agentId)
          : undefined
    const [row] = db
      .select({
        session: sessionsTable,
        importMetadata: importedMetadataSql(sessionsTable.id),
        workspace: agentWorkspaceTable,
        environment: agentWorkspaceEnvironmentTable
      })
      .from(sessionsTable)
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .leftJoin(agentWorkspaceEnvironmentTable, eq(sessionsTable.environmentId, agentWorkspaceEnvironmentTable.id))
      .leftJoin(agentsTable, and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt)))
      .where(and(conversationFilter, isNull(sessionsTable.deletedAt), ownerFilter))
      .orderBy(desc(sessionsTable.lastActivityAt), asc(sessionsTable.id))
      .limit(1)
      .all()
    return row ? rowToSession(row) : null
  }

  /** Reuse or create one exact empty placeholder under a serialized write transaction. */
  reuseOrCreatePlaceholderWithImpact(dto: ReuseOrCreateAgentSessionDto): ReuseOrCreateAgentSessionOutcome {
    const reservedId = uuidv4()
    const result = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          this.assertAgentExistsTx(tx, dto.agentId)

          const workspaceFilter = (() => {
            if (dto.workspace.type === AGENT_WORKSPACE_TYPE.SYSTEM) {
              return eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.SYSTEM)
            }

            const workspace = agentWorkspaceService.getByIdTx(tx, dto.workspace.workspaceId, { includeSystem: true })
            if (workspace.type !== AGENT_WORKSPACE_TYPE.USER) {
              throw DataApiErrorFactory.invalidOperation(
                'reuse or create session',
                'workspace source must reference a user workspace'
              )
            }
            return and(
              eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.USER),
              eq(sessionsTable.workspaceId, workspace.id),
              isNull(sessionsTable.environmentId)
            )
          })()

          const [reusable] = tx
            .select({
              session: sessionsTable,
              workspace: agentWorkspaceTable
            })
            .from(sessionsTable)
            .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
            .where(
              and(
                conversationFilter,
                eq(sessionsTable.agentId, dto.agentId),
                isNull(sessionsTable.deletedAt),
                workspaceFilter,
                dto.excludeSessionId ? notInArray(sessionsTable.id, [dto.excludeSessionId]) : undefined,
                isNull(sessionsTable.model),
                isNull(sessionsTable.localModel),
                isNull(sessionsTable.completedAt),
                eq(sessionsTable.isNameManuallyEdited, false),
                sql`trim(${sessionsTable.name}) = ''`,
                sql`NOT EXISTS (
                  SELECT 1
                  FROM ${agentSessionMessageTable}
                  WHERE ${agentSessionMessageTable.sessionId} = ${sessionsTable.id}
                    AND ${agentSessionMessageTable.role} != 'root'
                )`
              )
            )
            .orderBy(desc(sessionsTable.updatedAt), asc(sessionsTable.id))
            .limit(1)
            .all()
          if (reusable) {
            const now = Date.now()
            this.advanceLastActivityAtTx(tx, reusable.session.id, now)
            const updatedSession = tx
              .select({
                session: sessionsTable,
                importMetadata: importedMetadataSql(sessionsTable.id),
                workspace: agentWorkspaceTable,
                environment: agentWorkspaceEnvironmentTable
              })
              .from(sessionsTable)
              .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
              .leftJoin(
                agentWorkspaceEnvironmentTable,
                eq(sessionsTable.environmentId, agentWorkspaceEnvironmentTable.id)
              )
              .where(eq(sessionsTable.id, reusable.session.id))
              .limit(1)
              .all()
            if (!updatedSession.length) throw DataApiErrorFactory.notFound('Session', reusable.session.id)
            return { session: rowToSession(updatedSession[0]), created: false }
          }

          this.createTx(tx, reservedId, {
            agentId: dto.agentId,
            name: '',
            workspace: dto.workspace
          })
          const [created] = tx
            .select({
              session: sessionsTable,
              importMetadata: importedMetadataSql(sessionsTable.id),
              workspace: agentWorkspaceTable,
              environment: agentWorkspaceEnvironmentTable
            })
            .from(sessionsTable)
            .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
            .leftJoin(
              agentWorkspaceEnvironmentTable,
              eq(sessionsTable.environmentId, agentWorkspaceEnvironmentTable.id)
            )
            .where(eq(sessionsTable.id, reservedId))
            .limit(1)
            .all()
          if (!created) throw DataApiErrorFactory.notFound('Session', reservedId)

          return { session: rowToSession(created), created: true }
        }),
      {
        ...defaultHandlersFor('Session', reservedId),
        foreignKey: () => DataApiErrorFactory.notFound('Agent or Workspace')
      }
    )

    this.notifyReadModelChange([result.session.id], result.created ? 'membership' : 'projection')
    return {
      session: result.session,
      created: result.created,
      deletedDuplicateSessionIds: [],
      deliveryResults: []
    }
  }

  ensureTraceId(sessionId: string): string {
    return application.get('DbService').withWriteTx((tx) => this.ensureTraceIdTx(tx, sessionId))
  }

  ensureTraceIdTx(tx: DbOrTx, sessionId: string): string {
    const [row] = tx
      .select({ traceId: sessionsTable.traceId })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.id, sessionId), isNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()

    if (!row) throw DataApiErrorFactory.notFound('Session', sessionId)
    if (row.traceId) return row.traceId

    const traceId = randomBytes(16).toString('hex')
    tx.update(sessionsTable)
      .set({ traceId, updatedAt: sessionsTable.updatedAt })
      .where(eq(sessionsTable.id, sessionId))
      .run()
    return traceId
  }

  /**
   * Two-section page mirroring `TopicService.listByCursor`: pinned sessions
   * first (via the shared `pin` table, ordered by `pin.orderKey`) then unpinned
   * by the selected sort key and `id ASC` (default: manual `orderKey ASC`). A partial
   * pin page spills into the unpinned section to fill `limit`. Pins float a
   * session to the top independent of its own `orderKey`, so both rails share
   * one pagination contract; sorting is applied before reading each page.
   */
  listByCursor(
    query: ListAgentSessionsQuery & { taskId?: string; q?: string; requireAgent?: boolean }
  ): CursorPaginationResponse<AgentSessionEntity> {
    const db = application.get('DbService').getDb()
    const limit = Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT)
    const cursor = decodePinnedListCursor(query.cursor, 'agent-session')
    const sortBy = query.sortBy ?? 'orderKey'
    const direction = query.sortOrder ?? (sortBy === 'orderKey' ? 'asc' : 'desc')
    const ordering = keysetOrdering(sessionsTable[sortBy], sessionsTable.id, { major: direction, tie: 'asc' })
    const boundary =
      cursor.section === 'entity' && cursor.orderKey !== null
        ? sortBy === 'orderKey'
          ? { key: cursor.orderKey, id: cursor.id }
          : decodeListCursor(
              `${cursor.orderKey}:${cursor.id}`,
              (key) => parseJsonSortKey(key, sortBy === 'name' ? 'string' : 'number'),
              'agent-session'
            )
        : null
    const agentFilter = query.agentId ? eq(sessionsTable.agentId, query.agentId) : undefined
    const workspaceFilter = query.workspaceId ? eq(sessionsTable.workspaceId, query.workspaceId) : undefined
    const idFilter = query.ids ? inArray(sessionsTable.id, query.ids) : undefined
    const searchFilter = buildSearchPredicate(query.q)
    const requireAgentFilter = query.requireAgent ? isNotNull(sessionsTable.agentId) : undefined
    const taskIdFilter = query.taskId
      ? inArray(sessionsTable.id, agentTaskConversationService.linkedSessionIdsQuery(db, query.taskId))
      : undefined
    const inTrash = query.inTrash === true
    const activeAgentFilter = !inTrash && query.agentId ? isNotNull(agentsTable.id) : undefined

    const items: Array<{ session: AgentSessionEntity; pinOrderKey?: string }> = []

    if (!inTrash && cursor.section === 'pin') {
      const pinAfter = cursor.orderKey
        ? or(
            gt(pinTable.orderKey, cursor.orderKey),
            and(eq(pinTable.orderKey, cursor.orderKey), gt(sessionsTable.id, cursor.id))
          )
        : undefined
      const pinRows = db
        .select({
          session: sessionListColumns,
          linkedSource: linkedSourceSql,
          importMetadata: importedMetadataSql(sessionsTable.id),
          workspace: agentWorkspaceTable,
          environment: agentWorkspaceEnvironmentTable,
          pinOrderKey: pinTable.orderKey
        })
        .from(sessionsTable)
        .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
        .leftJoin(agentWorkspaceEnvironmentTable, eq(sessionsTable.environmentId, agentWorkspaceEnvironmentTable.id))
        .leftJoin(agentsTable, and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt)))
        .innerJoin(pinTable, and(eq(pinTable.entityType, 'session'), eq(pinTable.entityId, sessionsTable.id)))
        .where(
          and(
            conversationFilter,
            taskIdFilter,
            agentFilter,
            workspaceFilter,
            idFilter,
            searchFilter,
            requireAgentFilter,
            activeAgentFilter,
            isNull(sessionsTable.deletedAt),
            pinAfter
          )
        )
        .orderBy(asc(pinTable.orderKey), asc(sessionsTable.id))
        .limit(limit + 1)
        .all()

      // Stale pin cursor (anchor unpinned/deleted between requests) → 0 rows for
      // a non-empty `cursor.orderKey`. Hand back an entity-section-start cursor so
      // the next call advances cleanly instead of restarting the pin section.
      if (pinRows.length === 0 && cursor.orderKey !== '') {
        return { items: [], nextCursor: encodeEntitySectionStart() }
      }

      const hasMoreInPin = pinRows.length > limit
      for (const row of pinRows.slice(0, limit)) {
        items.push({ session: rowToSession(row), pinOrderKey: row.pinOrderKey })
      }

      if (hasMoreInPin) {
        const last = items[items.length - 1]
        return {
          items: items.map((i) => i.session),
          nextCursor: encodePinCursor(last.pinOrderKey ?? '', last.session.id)
        }
      }

      if (items.length >= limit) {
        return { items: items.map((i) => i.session), nextCursor: encodeEntitySectionStart() }
      }
    }

    // The id tiebreak keeps equal sort keys distinct across pages.
    const remaining = limit - items.length
    const pinnedSubquery = db.select({ id: pinTable.entityId }).from(pinTable).where(eq(pinTable.entityType, 'session'))

    const sessionFilter = and(
      conversationFilter,
      taskIdFilter,
      agentFilter,
      workspaceFilter,
      idFilter,
      searchFilter,
      requireAgentFilter,
      activeAgentFilter,
      inTrash ? isNotNull(sessionsTable.deletedAt) : isNull(sessionsTable.deletedAt),
      !inTrash ? notInArray(sessionsTable.id, pinnedSubquery) : undefined
    )
    const compareNames =
      sortBy === 'name' ? createNameComparator(query.sortLocale ?? getAppLanguage(), direction) : undefined
    const namePage = compareNames
      ? selectNamePage({
          names: db
            .select({ id: sessionsTable.id, name: sessionsTable.name })
            .from(sessionsTable)
            .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
            .leftJoin(agentsTable, and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt)))
            .where(sessionFilter)
            .all(),
          after: boundary && typeof boundary.key === 'string' ? { name: boundary.key, id: boundary.id } : undefined,
          compare: compareNames,
          limit: remaining + 1
        })
      : undefined
    const sessionRows = db
      .select({
        session: sessionListColumns,
        linkedSource: linkedSourceSql,
        importMetadata: importedMetadataSql(sessionsTable.id),
        workspace: agentWorkspaceTable,
        environment: agentWorkspaceEnvironmentTable
      })
      .from(sessionsTable)
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .leftJoin(agentWorkspaceEnvironmentTable, eq(sessionsTable.environmentId, agentWorkspaceEnvironmentTable.id))
      .leftJoin(agentsTable, and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt)))
      .where(
        and(
          sessionFilter,
          namePage
            ? inArray(
                sessionsTable.id,
                namePage.map((row) => row.id)
              )
            : boundary
              ? ordering.where(boundary)
              : undefined
        )
      )
      .orderBy(...ordering.orderBy)
      .limit(remaining + 1)
      .all()

    if (compareNames) sessionRows.sort((a, b) => compareNames(a.session, b.session))

    const hasMoreInSession = sessionRows.length > remaining
    for (const row of sessionRows.slice(0, remaining)) {
      items.push({ session: rowToSession(row) })
    }

    let nextCursor: string | undefined
    if (hasMoreInSession) {
      const last = sessionRows[remaining - 1]
      nextCursor = encodeEntityCursor(
        sortBy === 'orderKey' ? last.session.orderKey : encodeURIComponent(JSON.stringify(last.session[sortBy])),
        last.session.id
      )
    }

    return { items: items.map((i) => i.session), nextCursor }
  }

  updateGeneratedName(id: string, title: string): boolean {
    const name = sanitizeConversationTitle(title)
    if (!name) return false
    const result = application
      .get('DbService')
      .getDb()
      .update(sessionsTable)
      .set({ name, updatedAt: Date.now() })
      .where(
        and(
          eq(sessionsTable.id, id),
          isNull(sessionsTable.deletedAt),
          eq(sessionsTable.isNameManuallyEdited, false),
          sql`${sessionsTable.name} != ${name}`
        )
      )
      .run()
    if (!result.changes) return false
    this.notifyReadModelChange([id], 'projection')
    notifyDataApiDataChange([{ endpoint: '/ai-usage-records/local', kind: 'projection' }])
    this.sessionUpdated.fire({ sessionId: id })
    return true
  }

  clearGeneratedName(id: string): boolean {
    const result = application
      .get('DbService')
      .getDb()
      .update(sessionsTable)
      .set({ name: '', updatedAt: Date.now() })
      .where(
        and(
          eq(sessionsTable.id, id),
          isNull(sessionsTable.deletedAt),
          eq(sessionsTable.isNameManuallyEdited, false),
          sql`${sessionsTable.name} != ''`
        )
      )
      .run()
    if (!result.changes) return false
    this.notifyReadModelChange([id], 'projection')
    notifyDataApiDataChange([{ endpoint: '/ai-usage-records/local', kind: 'projection' }])
    this.sessionUpdated.fire({ sessionId: id })
    return true
  }

  advanceLastActivityAt(id: string, timestampMs: number): boolean {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) return false
    try {
      application.get('DbService').withWriteTx((tx) => this.advanceLastActivityAtTx(tx, id, timestampMs))
    } catch {
      return false
    }
    this.notifyReadModelChange([id], 'projection')
    this.sessionUpdated.fire({ sessionId: id })
    return true
  }

  update(id: string, dto: AgentSessionPatch): AgentSessionEntity {
    const patch: AgentSessionPatch = {}
    if (dto.name !== undefined) {
      patch.name = dto.name
      // Name-only patches are user/manual renames. Auto-namers must opt out explicitly.
      patch.isNameManuallyEdited = dto.isNameManuallyEdited ?? true
    } else if (dto.isNameManuallyEdited !== undefined) {
      // Keep flag-only patches for repair/migration paths that need to adjust metadata.
      patch.isNameManuallyEdited = dto.isNameManuallyEdited
    }
    if (dto.description !== undefined) patch.description = dto.description
    if (dto.agentId !== undefined) patch.agentId = dto.agentId
    if (dto.groupId !== undefined) patch.groupId = dto.groupId
    if (dto.model !== undefined) patch.model = dto.model
    if (dto.completedAt !== undefined) {
      patch.completedAt = dto.completedAt
    } else if (dto.completed !== undefined) {
      patch.completedAt = dto.completed ? Date.now() : null
    }
    if (Object.keys(patch).length === 0) return this.getById(id)

    const result = withSqliteErrors(
      () => application.get('DbService').withWriteTx((tx) => this.updateTx(tx, id, patch)),
      defaultHandlersFor('Session', id)
    )
    if (!result.row) throw DataApiErrorFactory.notFound('Session', id)
    publishTaskReadModelChanges(result.clearedTaskScheduleIds)
    for (const channelId of result.deactivatedChannelIds) {
      agentChannelService.notifyReadModelChange(channelId, 'projection')
    }
    const effects = agentSessionReadModelEffects([id], 'projection')
    if (result.artifactOwnershipChanged) effects.push({ endpoint: '/agents/:agentId/artifacts', kind: 'membership' })
    if (dto.name !== undefined) effects.push({ endpoint: '/ai-usage-records/local', kind: 'projection' })
    if (result.contextUsageCleared) {
      effects.push({ endpoint: '/agent-sessions/:sessionId/context-usage', routeParams: { sessionId: id } })
    }
    notifyDataApiDataChange(effects)
    this.emitCatalogChanged(effects, 'projection')
    this.sessionUpdated.fire({ sessionId: id })
    return this.getById(id)
  }

  /**
   * Atomically update conversation metadata (rename, completion, pin) in one transaction.
   * Preserves `updatedAt` so metadata-only edits do not bump remote history revisions,
   * and preserves existing `completedAt` on repeated completion requests.
   */
  updateMetadata(
    sessionId: string,
    dto: { name?: string; isNameManuallyEdited?: boolean; completed?: boolean; pinned?: boolean }
  ): AgentSessionEntity {
    const hasMetadataIntent =
      dto.name !== undefined ||
      dto.isNameManuallyEdited !== undefined ||
      dto.completed !== undefined ||
      dto.pinned !== undefined
    if (!hasMetadataIntent) return this.getConversationById(sessionId)

    const outcome = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          const [conversation] = tx
            .select({
              id: sessionsTable.id,
              name: sessionsTable.name,
              isNameManuallyEdited: sessionsTable.isNameManuallyEdited,
              completedAt: sessionsTable.completedAt
            })
            .from(sessionsTable)
            .where(and(eq(sessionsTable.id, sessionId), conversationFilter, isNull(sessionsTable.deletedAt)))
            .limit(1)
            .all()
          if (!conversation) throw DataApiErrorFactory.notFound('Session', sessionId)

          const sessionPatch: AgentSessionPatch = {}
          if (dto.name !== undefined) {
            const nextManual = dto.isNameManuallyEdited ?? true
            if (dto.name !== conversation.name || nextManual !== conversation.isNameManuallyEdited) {
              sessionPatch.name = dto.name
              sessionPatch.isNameManuallyEdited = nextManual
            }
          } else if (
            dto.isNameManuallyEdited !== undefined &&
            dto.isNameManuallyEdited !== conversation.isNameManuallyEdited
          ) {
            sessionPatch.isNameManuallyEdited = dto.isNameManuallyEdited
          }
          if (dto.completed === true && conversation.completedAt === null) {
            sessionPatch.completedAt = Date.now()
          } else if (dto.completed === false && conversation.completedAt !== null) {
            sessionPatch.completedAt = null
          }

          const wroteSession = Object.keys(sessionPatch).length > 0
          if (wroteSession) {
            const updated = this.updateTx(tx, sessionId, sessionPatch, { preserveUpdatedAt: true })
            if (!updated.row) throw DataApiErrorFactory.notFound('Session', sessionId)
          }

          let changedPin: { pin: ReturnType<typeof pinService.pin>; pinned: boolean } | undefined
          if (dto.pinned === true) {
            const pinResult = pinService.pinTx(tx, { entityType: 'session', entityId: sessionId })
            if (pinResult.created) changedPin = { pin: pinResult.pin, pinned: true }
          } else if (dto.pinned === false) {
            const removed = pinService.unpinByEntityTx(tx, 'session', sessionId)
            if (removed) changedPin = { pin: removed, pinned: false }
          }

          return { wroteSession, changedPin }
        }),
      defaultHandlersFor('Session', sessionId)
    )

    if (outcome.wroteSession) {
      const effects = agentSessionReadModelEffects([sessionId], 'projection')
      if (dto.name !== undefined) effects.push({ endpoint: '/ai-usage-records/local', kind: 'projection' })
      notifyDataApiDataChange(effects)
    }
    if (outcome.changedPin) {
      pinService.notifyPinChange(outcome.changedPin.pin, outcome.changedPin.pinned)
    }
    if (outcome.wroteSession || outcome.changedPin) {
      this.sessionUpdated.fire({ sessionId, messagesChanged: false })
    }
    return this.getConversationById(sessionId)
  }

  setSessionPinned(sessionId: string, pinned: boolean): AgentSessionEntity {
    return this.updateMetadata(sessionId, { pinned })
  }

  getDeletedAt(id: string): string | undefined {
    const [row] = application
      .get('DbService')
      .getDb()
      .select({ deletedAt: sessionsTable.deletedAt })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.id, id), isNotNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()
    return row?.deletedAt != null ? timestampToISO(row.deletedAt) : undefined
  }

  /** Validate that `id` is a trashed conversation owned by a live, non-trashed Agent. */
  assertRestorableConversation(id: string): void {
    const [row] = application
      .get('DbService')
      .getDb()
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .innerJoin(agentsTable, and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt)))
      .where(and(eq(sessionsTable.id, id), conversationFilter, isNotNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()
    if (!row) throw DataApiErrorFactory.notFound('Session', id)
  }

  updateTx(
    tx: DbOrTx,
    id: string,
    patch: AgentSessionPatch,
    options?: { preserveUpdatedAt?: boolean }
  ): {
    row: SessionRow | undefined
    clearedTaskScheduleIds: string[]
    deactivatedChannelIds: string[]
    artifactOwnershipChanged: boolean
    contextUsageCleared: boolean
  } {
    const [current] = tx
      .select({
        agentId: sessionsTable.agentId,
        ownerSessionId: sessionsTable.ownerSessionId,
        model: sessionsTable.model,
        hasContextUsage: sql<number>`CASE WHEN ${sessionsTable.contextUsage} IS NOT NULL THEN 1 ELSE 0 END`
      })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.id, id), isNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()
    if (!current) {
      return {
        row: undefined,
        clearedTaskScheduleIds: [],
        deactivatedChannelIds: [],
        artifactOwnershipChanged: false,
        contextUsageCleared: false
      }
    }
    if (patch.agentId !== undefined) this.assertAgentExistsTx(tx, patch.agentId)
    if (patch.groupId !== undefined) validateSessionGroupTx(tx, patch.groupId)
    if (patch.model !== undefined && patch.model !== null) {
      if (!isUniqueModelId(patch.model)) {
        throw DataApiErrorFactory.invalidOperation('update session', `unknown model: ${patch.model}`)
      }
      const effectiveAgentId = patch.agentId ?? current.agentId
      if (effectiveAgentId) {
        const [effectiveOwner] = tx
          .select({ type: agentsTable.type })
          .from(agentsTable)
          .where(eq(agentsTable.id, effectiveAgentId))
          .all()
        if (effectiveOwner?.type === 'local') {
          throw DataApiErrorFactory.invalidOperation(
            'update session',
            'Local agent sessions do not accept a provider model override'
          )
        }
      }
    }

    const previousAgentId = current.agentId
    const reassigned = patch.agentId !== undefined && patch.agentId !== previousAgentId
    if (reassigned && current.ownerSessionId !== null) {
      throw DataApiErrorFactory.invalidOperation('change agent', 'Child archive sessions cannot change agent directly')
    }
    if (reassigned) {
      const owners = tx
        .select({ id: agentsTable.id, type: agentsTable.type })
        .from(agentsTable)
        .where(
          inArray(
            agentsTable.id,
            [previousAgentId, patch.agentId].filter((value): value is string => typeof value === 'string')
          )
        )
        .all()
      const target = owners.find((owner) => owner.id === patch.agentId)
      if (target?.type === 'local' && !agentProviderService.isEnabledTx(tx, target.id)) {
        throw DataApiErrorFactory.invalidOperation('change agent', 'Local agent is disabled')
      }
      if (patch.model === undefined && current.model != null) {
        // A cross-runtime reassignment may make the override unservable, so clear it atomically;
        // same-runtime reassignment keeps the override.
        const typeOf = new Map(owners.map((row) => [row.id, row.type]))
        if (previousAgentId != null) {
          if (typeOf.get(previousAgentId) !== typeOf.get(patch.agentId as string)) {
            patch.model = null
          }
        } else if (
          typeOf.get(patch.agentId as string) === 'local' ||
          (typeOf.get(patch.agentId as string) === 'pi-durable' && !isPiServableUniqueModel(current.model))
        ) {
          // A deleted parent leaves no runtime type to compare; discard an override the new agent
          // cannot serve so the session can use its default.
          patch.model = null
        }
      }
    }
    // The previous Agent's tasks can no longer run in it; their links stay as history.
    const clearedTaskScheduleIds = reassigned ? this.getTaskScheduleIdsForSessionIdsTx(tx, [id]) : []
    if (reassigned) agentTaskConversationService.unbindSessionsTx(tx, [id])
    const preserveUpdatedAt =
      options?.preserveUpdatedAt ||
      (Object.keys(patch).length === 1 &&
        (Object.prototype.hasOwnProperty.call(patch, 'completedAt') ||
          Object.prototype.hasOwnProperty.call(patch, 'model')))
    const modelChanged = patch.model !== undefined && patch.model !== current.model
    const clearContextUsage = reassigned || modelChanged
    const contextUsageCleared = clearContextUsage && current.hasContextUsage === 1
    const [row] = tx
      .update(sessionsTable)
      .set({
        ...patch,
        ...(reassigned ? { localModel: null } : {}),
        ...(clearContextUsage ? { contextUsage: null } : {}),
        // Keep metadata, completion, and model-only edits from bumping updatedAt ahead of newer placeholders or remote history revisions.
        ...(!reassigned && preserveUpdatedAt ? { updatedAt: sessionsTable.updatedAt } : {})
      })
      .where(and(eq(sessionsTable.id, id), isNull(sessionsTable.deletedAt)))
      .returning()
      .all()
    let artifactOwnershipChanged = false
    let deactivatedChannelIds: string[] = []
    if (reassigned) {
      deactivatedChannelIds = agentChannelService.deactivateSessionTx(tx, id)
      tx.update(sessionsTable).set({ agentId: patch.agentId }).where(eq(sessionsTable.ownerSessionId, id)).run()
      const result = tx
        .update(artifactTable)
        .set({ agentId: patch.agentId })
        .where(
          inArray(
            artifactTable.sessionId,
            tx
              .select({ id: sessionsTable.id })
              .from(sessionsTable)
              .where(or(eq(sessionsTable.id, id), eq(sessionsTable.ownerSessionId, id)))
          )
        )
        .run()
      artifactOwnershipChanged = result.changes > 0
    }
    return { row, clearedTaskScheduleIds, deactivatedChannelIds, artifactOwnershipChanged, contextUsageCleared }
  }

  getContextUsage(
    sessionId: string,
    options?: { allowBackground?: boolean }
  ): PersistedAgentSessionContextUsage | null {
    const row = application
      .get('DbService')
      .getDb()
      .select({ contextUsage: sessionsTable.contextUsage })
      .from(sessionsTable)
      .where(
        and(
          eq(sessionsTable.id, sessionId),
          isNull(sessionsTable.deletedAt),
          options?.allowBackground ? undefined : conversationFilter
        )
      )
      .limit(1)
      .get()
    if (!row) throw DataApiErrorFactory.notFound('Session', sessionId)
    return parsePersistedContextUsage(row.contextUsage)
  }

  saveContextUsage(
    sessionId: string,
    snapshot: PersistedAgentSessionContextUsage | null,
    options?: { childToolCallId?: string }
  ): void {
    // Strip explicit undefined properties (e.g. Pi resource source: undefined) so deduplication
    // matches the JSON representation SQLite deserializes back.
    const next = snapshot === null ? null : stripUndefined(PersistedAgentSessionContextUsageSchema.parse(snapshot))
    const outcome = application.get('DbService').withWriteTx((tx) => {
      const existing = tx
        .select({
          contextUsage: sessionsTable.contextUsage,
          type: sessionsTable.type,
          ownerSessionId: sessionsTable.ownerSessionId
        })
        .from(sessionsTable)
        .where(and(eq(sessionsTable.id, sessionId), isNull(sessionsTable.deletedAt)))
        .limit(1)
        .get()
      if (!existing) return null
      if (isDeepStrictEqual(existing.contextUsage ?? null, next)) return null
      // Passive context-usage persistence must not bump updatedAt or reorder sessions.
      const result = tx
        .update(sessionsTable)
        .set({ contextUsage: next, updatedAt: sessionsTable.updatedAt })
        .where(and(eq(sessionsTable.id, sessionId), isNull(sessionsTable.deletedAt)))
        .run()
      return result.changes > 0 ? { type: existing.type, ownerSessionId: existing.ownerSessionId } : null
    })
    if (!outcome) return
    if (outcome.type === 'conversation') {
      notifyDataApiDataChange([
        { endpoint: '/agent-sessions/:sessionId', entityIds: [sessionId] },
        { endpoint: '/agent-sessions/:sessionId/context-usage', routeParams: { sessionId } }
      ])
    } else if (outcome.ownerSessionId && options?.childToolCallId) {
      notifyDataApiDataChange([
        {
          endpoint: '/agent-sessions/:sessionId/children/:toolCallId/context-usage',
          routeParams: { sessionId: outcome.ownerSessionId, toolCallId: options.childToolCallId }
        }
      ])
    }
  }

  /**
   * Probe the folders a recovery rebind needs, outside any write transaction, and hand the result to
   * {@link setWorkspace}. A started session may only rebind when the folder it is bound to is gone, so
   * the answer has to be known before the change is attempted.
   */
  async prepareWorkspaceRecovery(
    id: string,
    source: AgentSessionWorkspaceSource
  ): Promise<AgentWorkspaceRecoveryPreflight> {
    const db = application.get('DbService').getDb()
    const current = this.getJoinedSessionRowTx(db, id)
    const expectedWorkspaceId = current.session.workspaceId
    const applies =
      source.type === AGENT_WORKSPACE_TYPE.USER &&
      current.workspace.type === AGENT_WORKSPACE_TYPE.USER &&
      this.sessionHasMessages(db, id)
    if (!applies) return { expectedWorkspaceId, currentAccessible: true, targetAccessible: true }
    const target = agentWorkspaceService.getRowByIdTx(db, source.workspaceId)
    if (await isDirectoryAccessibleAsync(current.workspace.path)) {
      return { expectedWorkspaceId, currentAccessible: true, targetAccessible: true }
    }
    const targetInitiallyAccessible =
      target.id === expectedWorkspaceId || (await isDirectoryAccessibleAsync(target.path))
    if (!targetInitiallyAccessible) {
      return { expectedWorkspaceId, currentAccessible: false, targetAccessible: false }
    }
    let historyProblem: string | undefined
    for (const probe of this.listNativeHistoryProbes(id)) {
      historyProblem = this.describeHistoryProblem(probe, await this.probeHistoryAsync(probe))
      if (historyProblem) break
      if (probe.kind === 'claude-code' && probe.nativeThreadId) {
        try {
          if (!claudeWorkspaceRecovery) throw new Error('Claude workspace recovery is not registered')
          await claudeWorkspaceRecovery({
            configDir: probe.foreignConfigDir ? probe.managedRoot : probe.configDir,
            targetCwd: target.path,
            sourceCwd: current.workspace.path,
            nativeThreadId: probe.nativeThreadId
          })
        } catch {
          historyProblem =
            "this conversation's Claude Code history cannot be reopened from the replacement workspace; the original binding is unchanged"
          break
        }
      }
    }
    // Recheck both folders after the native-history work. These are best-effort filesystem
    // observations, not a lock against a drive being detached right after the check.
    return {
      expectedWorkspaceId,
      currentAccessible: await isDirectoryAccessibleAsync(current.workspace.path),
      // Do not carry a successful target probe across a potentially stalled original-folder check.
      targetAccessible: target.id === expectedWorkspaceId || (await isDirectoryAccessibleAsync(target.path)),
      historyProblem
    }
  }

  /**
   * Probe the folders and native history a recovery rebind needs without blocking the main thread,
   * then apply the change with their results.
   */
  async setWorkspaceRecovering(id: string, source: AgentSessionWorkspaceSource): Promise<AgentSessionEntity> {
    return this.setWorkspace(id, source, await this.prepareWorkspaceRecovery(id, source))
  }

  private sessionHasMessages(db: DbOrTx, sessionId: string): boolean {
    const row = db
      .select({ id: agentSessionMessageTable.id })
      .from(agentSessionMessageTable)
      .where(and(eq(agentSessionMessageTable.sessionId, sessionId), sql`${agentSessionMessageTable.role} != 'root'`))
      .limit(1)
      .all()
    return row.length > 0
  }

  assertWorkspaceChangeAllowed(id: string): void {
    this.assertSessionHasNoMessagesTx(application.get('DbService').getDb(), id)
  }

  /**
   * Replace a session's workspace. A session with messages may change its workspace only when the
   * folder it is bound to is inaccessible, so a migrated or moved Agent can be re-pointed at a folder
   * that exists. The lifecycle service coordinates runtime admission before this transaction.
   */
  setWorkspace(
    id: string,
    source: AgentSessionWorkspaceSource,
    preflight?: AgentWorkspaceRecoveryPreflight
  ): AgentSessionEntity {
    withSqliteErrors(
      () => {
        const db = application.get('DbService').getDb()
        const current = this.getJoinedSessionRowTx(db, id)
        if (preflight && preflight.expectedWorkspaceId !== current.session.workspaceId) {
          throw DataApiErrorFactory.invalidOperation(
            'update session workspace',
            'the conversation workspace changed while recovery was being checked; try again'
          )
        }
        // An empty chat is free to switch, so its folders are never probed.
        const lockApplies =
          source.type === AGENT_WORKSPACE_TYPE.USER &&
          current.workspace.type === AGENT_WORKSPACE_TYPE.USER &&
          this.sessionHasMessages(db, id)
        const inaccessibleWorkspaceId =
          lockApplies && !(preflight ? preflight.currentAccessible : isDirectoryAccessible(current.workspace.path))
            ? current.workspace.id
            : undefined
        if (inaccessibleWorkspaceId) {
          // Recovery must land on a usable folder and on history this profile can still continue;
          // both were probed before the transaction.
          if (source.type !== AGENT_WORKSPACE_TYPE.USER) {
            throw DataApiErrorFactory.invalidOperation('update session workspace', 'recovery requires a user workspace')
          }
          const target = agentWorkspaceService.getRowByIdTx(db, source.workspaceId)
          const targetAccessible =
            target.id === current.session.workspaceId
              ? true
              : preflight
                ? preflight.targetAccessible
                : isDirectoryAccessible(target.path)
          if (!targetAccessible) {
            throw DataApiErrorFactory.invalidOperation(
              'update session workspace',
              'the replacement workspace folder is not accessible'
            )
          }
          const historyProblem =
            preflight?.historyProblem ??
            this.findNativeHistoryProblem(this.listNativeHistoryProbes(id), (probe) => this.probeHistorySync(probe))
          if (historyProblem) {
            throw DataApiErrorFactory.invalidOperation('update session workspace', historyProblem)
          }
          if (
            !preflight &&
            this.listNativeHistoryProbes(id).some((probe) => probe.kind === 'claude-code' && probe.nativeThreadId)
          ) {
            throw DataApiErrorFactory.invalidOperation(
              'update session workspace',
              'Claude history recovery requires asynchronous native verification'
            )
          }
        }
        application.get('DbService').withWriteTx((tx) => this.setWorkspaceTx(tx, id, source, inaccessibleWorkspaceId))
      },
      defaultHandlersFor('Session', id)
    )
    const effects = agentSessionReadModelEffects([id], 'projection')
    notifyDataApiDataChange([...effects, { endpoint: '/agent-workspaces', kind: 'membership' }])
    this.emitCatalogChanged(effects, 'projection')
    this.sessionUpdated.fire({ sessionId: id })
    return this.getById(id)
  }

  setWorkspaceTx(tx: DbOrTx, id: string, source: AgentSessionWorkspaceSource, inaccessibleWorkspaceId?: string): void {
    const current = this.getJoinedSessionRowTx(tx, id)
    // The workspace binding is locked the moment a session has any message, except when the folder it
    // is bound to is the one recovery proved inaccessible and the target is a user workspace.
    const recovering =
      Boolean(inaccessibleWorkspaceId) &&
      current.session.workspaceId === inaccessibleWorkspaceId &&
      source.type === AGENT_WORKSPACE_TYPE.USER
    if (!recovering) this.assertSessionHasNoMessagesTx(tx, id)
    if (recovering) this.rebindRestoredClaudeHistoryTx(tx, id)

    if (source.type === AGENT_WORKSPACE_TYPE.USER) {
      const workspace = agentWorkspaceService.getRowByIdTx(tx, source.workspaceId)
      if (workspace.id === current.session.workspaceId) return
      // Repoint first, then drop the old system workspace so the session FK never dangles.
      tx.update(sessionsTable)
        .set({ workspaceId: workspace.id, environmentId: null })
        .where(eq(sessionsTable.id, id))
        .run()
      this.moveChildArchivesTx(tx, id, current.session.workspaceId, workspace.id)
      // Another session may still work in the old system workspace.
      if (current.workspace.type === AGENT_WORKSPACE_TYPE.SYSTEM) {
        this.deleteSystemWorkspaceIfUnreferencedTx(tx, current.session.workspaceId)
      }
      return
    }

    // Target is a system workspace; an existing system workspace is already correct.
    if (current.workspace.type === AGENT_WORKSPACE_TYPE.SYSTEM) return
    const workspace = agentWorkspaceService.createSystemWorkspaceForSessionTx(tx, {
      sessionId: id,
      createdAt: current.session.createdAt
    })
    tx.update(sessionsTable)
      .set({ workspaceId: workspace.id, environmentId: null })
      .where(eq(sessionsTable.id, id))
      .run()
    this.moveChildArchivesTx(tx, id, current.session.workspaceId, workspace.id)
  }

  assertEmptySession(id: string): void {
    const db = application.get('DbService').getDb()
    this.getJoinedSessionRowTx(db, id)
    this.assertSessionHasNoMessagesTx(db, id)
  }

  setEnvironment(id: string, environmentId: string | null): AgentSessionEntity {
    withSqliteErrors(
      () => application.get('DbService').withWriteTx((tx) => this.setEnvironmentTx(tx, id, environmentId)),
      defaultHandlersFor('Session', id)
    )
    this.notifyEnvironmentUpdated(id)
    return this.getById(id)
  }

  setEnvironmentTx(tx: DbOrTx, id: string, environmentId: string | null): void {
    const current = this.getJoinedSessionRowTx(tx, id)
    this.assertSessionHasNoMessagesTx(tx, id)
    if (environmentId === null) {
      if (current.session.environmentId === null) return
      tx.update(sessionsTable).set({ environmentId: null }).where(eq(sessionsTable.id, id)).run()
      return
    }
    if (current.workspace.type !== AGENT_WORKSPACE_TYPE.USER) {
      throw DataApiErrorFactory.invalidOperation(
        'update session environment',
        'workspace environment requires a user workspace'
      )
    }
    const environment = agentWorkspaceEnvironmentService.assertBindableTx(
      tx,
      environmentId,
      current.session.workspaceId,
      'update session environment'
    )
    if (current.session.environmentId === environment.id) return
    tx.update(sessionsTable).set({ environmentId: environment.id }).where(eq(sessionsTable.id, id)).run()
  }

  /**
   * Config directories this profile's Claude Code runtime can run a branch under: the managed root
   * used for API-key providers, the user's own Claude config used for the login provider, and an
   * explicit override. A branch saved under none of them belongs to another data directory.
   */
  private effectiveClaudeConfigDirs(): Set<string> {
    const home = application.getPath('sys.home')
    const dirs = [
      process.env.CLAUDE_CONFIG_DIR,
      application.getPath('feature.agents.claude.root'),
      application.getPath('external.claude.config'),
      home ? path.join(home, '.claude') : undefined
    ]
    return new Set(dirs.filter((dir): dir is string => Boolean(dir)).map((dir) => path.resolve(dir)))
  }

  /** Native history the conversation's contexts need in order to continue after a rebind. */
  private listNativeHistoryProbes(sessionId: string): NativeHistoryProbe[] {
    const configDirs = this.effectiveClaudeConfigDirs()
    const managedRoot = application.getPath('feature.agents.claude.root')
    const db = application.get('DbService').getDb()
    return db
      .select({
        contextId: agentSessionContextTable.id,
        runtimeKind: agentSessionContextTable.runtimeKind,
        nativeThreadId: agentSessionContextTable.nativeThreadId,
        runtimeMeta: agentSessionContextTable.runtimeMeta,
        status: agentSessionContextTable.status,
        durableFileName: agentDurableStoreTable.fileName
      })
      .from(agentSessionContextTable)
      .leftJoin(agentDurableStoreTable, eq(agentSessionContextTable.durableStoreId, agentDurableStoreTable.id))
      .where(eq(agentSessionContextTable.sessionId, sessionId))
      .all()
      .flatMap((row): NativeHistoryProbe[] => {
        if (row.runtimeKind === 'claude-code') {
          const configDir = row.runtimeMeta?.configDir
          if (!configDir) return []
          if (row.status === 'pending') {
            const input = db
              .select({ id: agentSessionMessageTable.id })
              .from(agentSessionMessageTable)
              .where(
                and(
                  eq(agentSessionMessageTable.sessionId, sessionId),
                  eq(agentSessionMessageTable.inputContextId, row.contextId)
                )
              )
              .limit(1)
              .get()
            if (!input) {
              // No transcript exists yet, but the reserved branch still needs a backend this
              // profile can run. Only managed roots can be remapped safely.
              if (!configDirs.has(path.resolve(configDir)) && !isManagedClaudeConfigDir(configDir)) {
                return [
                  {
                    kind: 'claude-code',
                    configDir,
                    foreignConfigDir: true,
                    relocatable: false,
                    managedRoot,
                    nativeThreadId: null
                  }
                ]
              }
              return []
            }
          }
          return [
            {
              kind: 'claude-code',
              configDir,
              foreignConfigDir: !configDirs.has(path.resolve(configDir)),
              relocatable: isManagedClaudeConfigDir(configDir),
              managedRoot,
              nativeThreadId: row.nativeThreadId
            }
          ]
        }
        if (row.runtimeKind === 'pi-durable') {
          if (!row.durableFileName) return []
          // A durable store is opened for a bound branch and for a pending one that already has input.
          const input = db
            .select({ id: agentSessionMessageTable.id })
            .from(agentSessionMessageTable)
            .where(
              and(
                eq(agentSessionMessageTable.sessionId, sessionId),
                eq(agentSessionMessageTable.inputContextId, row.contextId)
              )
            )
            .limit(1)
            .get()
          if (row.status !== 'active' && !input) return []
          // A slim backup can carry the binding without its native store; the next turn would fail
          // to open it, so recovery must refuse instead of clearing the warning.
          return [
            { kind: 'pi-durable', storePath: application.getPath('feature.agents.durable.stores', row.durableFileName) }
          ]
        }
        return []
      })
  }

  private probeHistorySync(probe: NativeHistoryProbe): boolean {
    if (probe.kind === 'claude-code') {
      if (!probe.foreignConfigDir) return true
      if (!probe.relocatable || !probe.nativeThreadId) return false
      try {
        const projects = path.join(probe.managedRoot, 'projects')
        return readdirSync(projects).some((dir) =>
          existsSync(path.join(projects, dir, `${probe.nativeThreadId}.jsonl`))
        )
      } catch {
        return false
      }
    }
    try {
      return lstatSync(probe.storePath).isFile()
    } catch {
      return false
    }
  }

  private async probeHistoryAsync(probe: NativeHistoryProbe): Promise<boolean> {
    if (probe.kind === 'claude-code') {
      if (!probe.foreignConfigDir) return true
      if (!probe.relocatable || !probe.nativeThreadId) return false
      try {
        const projects = path.join(probe.managedRoot, 'projects')
        const dirs = await withProbeTimeout(readdirAsync(projects))
        for (const dir of dirs) {
          try {
            await withProbeTimeout(accessAsync(path.join(projects, dir, `${probe.nativeThreadId}.jsonl`)))
            return true
          } catch {
            // try the next project directory
          }
        }
        return false
      } catch {
        return false
      }
    }
    try {
      return (await withProbeTimeout(lstatAsync(probe.storePath))).isFile()
    } catch {
      return false
    }
  }

  private describeHistoryProblem(probe: NativeHistoryProbe, reachable: boolean): string | undefined {
    if (reachable) return undefined
    return probe.kind === 'claude-code'
      ? "this conversation's Claude Code history belongs to another data directory and cannot be continued here; start a new conversation or restore the original data directory"
      : "this conversation's Pi history store is missing from this data directory and cannot be continued here; start a new conversation or restore the original data directory"
  }

  /**
   * Native history lives outside the workspace. After a restore into a different profile the runtime
   * rejects the branch on the next turn (Claude: its config directory differs from the effective one;
   * Pi: its store is absent), so rebinding the folder would only clear the warning. Fail with a reason
   * instead, leaving the binding and recovery state in place.
   */
  private findNativeHistoryProblem(
    probes: NativeHistoryProbe[],
    probe: (probe: NativeHistoryProbe) => boolean
  ): string | undefined {
    for (const item of probes) {
      const problem = this.describeHistoryProblem(item, probe(item))
      if (problem) return problem
    }
    return undefined
  }

  /**
   * A full backup carries the managed Claude history under this profile's own data directory while the
   * saved context still names the source machine's path. Recovery already verified the restored
   * transcript, so point the conversation's Claude branches, and their fork checkpoints, at this
   * profile's managed root.
   */
  private rebindRestoredClaudeHistoryTx(tx: DbOrTx, sessionId: string): void {
    const configDirs = this.effectiveClaudeConfigDirs()
    const managedRoot = application.getPath('feature.agents.claude.root')
    const rows = tx
      .select({
        contextId: agentSessionContextTable.id,
        runtimeKind: agentSessionContextTable.runtimeKind,
        runtimeMeta: agentSessionContextTable.runtimeMeta
      })
      .from(agentSessionContextTable)
      .where(eq(agentSessionContextTable.sessionId, sessionId))
      .all()
    for (const { contextId, runtimeKind, runtimeMeta } of rows) {
      if (runtimeKind !== 'claude-code') continue
      const configDir = runtimeMeta?.configDir
      if (!configDir) continue
      if (configDirs.has(path.resolve(configDir)) || !isManagedClaudeConfigDir(configDir)) continue
      tx.update(agentSessionContextTable)
        .set({ runtimeMeta: { ...runtimeMeta, configDir: managedRoot } })
        .where(eq(agentSessionContextTable.id, contextId))
        .run()
      // Fork checkpoints are adapter-owned addresses too; keeping the old profile path would break
      // forks from replies made before the restore even though the context was rebound.
      const checkpoints = agentSessionContextService.listCheckpointsForContextTx(tx, contextId)
      for (const [messageId, checkpoint] of checkpoints) {
        if (!checkpoint || typeof checkpoint !== 'object') continue
        const value = checkpoint as { runtime?: unknown; configDir?: unknown }
        if (value.runtime !== 'claude-code' || value.configDir !== configDir) continue
        agentSessionContextService.saveCheckpointTx(tx, contextId, messageId, { ...value, configDir: managedRoot })
      }
    }
  }

  /** Subagent archives share their owner's workspace, so a deletion of the old one must not reach them. */
  private moveChildArchivesTx(tx: DbOrTx, ownerId: string, fromWorkspaceId: string, toWorkspaceId: string): void {
    tx.update(sessionsTable)
      .set({ workspaceId: toWorkspaceId })
      .where(and(eq(sessionsTable.ownerSessionId, ownerId), eq(sessionsTable.workspaceId, fromWorkspaceId)))
      .run()
  }

  private getJoinedSessionRowTx(tx: DbOrTx, id: string): JoinedSessionRow {
    const [row] = tx
      .select({
        session: sessionsTable,
        importMetadata: importedMetadataSql(sessionsTable.id),
        workspace: agentWorkspaceTable,
        environment: agentWorkspaceEnvironmentTable
      })
      .from(sessionsTable)
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .leftJoin(agentWorkspaceEnvironmentTable, eq(sessionsTable.environmentId, agentWorkspaceEnvironmentTable.id))
      .where(and(eq(sessionsTable.id, id), isNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()
    if (!row) throw DataApiErrorFactory.notFound('Session', id)
    return row
  }

  private assertSessionHasNoMessagesTx(tx: DbOrTx, sessionId: string): void {
    const [message] = tx
      .select({ id: agentSessionMessageTable.id })
      .from(agentSessionMessageTable)
      .where(and(eq(agentSessionMessageTable.sessionId, sessionId), sql`${agentSessionMessageTable.role} != 'root'`))
      .limit(1)
      .all()
    if (message) {
      throw DataApiErrorFactory.invalidOperation(
        'update session workspace',
        'workspace cannot be changed after messages are sent'
      )
    }
  }

  private insertTx(
    tx: DbOrTx,
    values: {
      type: AgentSessionType
      id: string
      agentId: string | null
      ownerSessionId?: string
      taskId?: string | null
      name: string
      description?: string
      model?: UniqueModelId | null
      workspaceId: string
      environmentId?: string | null
      createdAt: number
      updatedAt: number
    }
  ): void {
    insertWithOrderKey(
      tx,
      sessionsTable,
      { ...values, lastActivityAt: values.createdAt },
      {
        pkColumn: sessionsTable.id,
        position: 'first'
      }
    )
  }

  delete(id: string, options: { permanent?: boolean } = {}): void {
    this.deleteWithImpact(id, options)
  }

  deleteWithImpact(id: string, options: { permanent?: boolean } = {}): AgentSessionDeletionOutcome {
    if (options.permanent !== true) {
      const { trashedIds, taskScheduleIds, deliveryResults } = application
        .get('DbService')
        .withWriteTx((tx) => this.trashByIdsTx(tx, [id], { requireAll: true }))
      publishTaskReadModelChanges(taskScheduleIds)
      getDataService('AgentSessionMessageService').publishDeliveryChanges(deliveryResults)
      this.notifyReadModelChange(trashedIds, 'membership')
      if (trashedIds.length > 0) {
        pinService.notifyPurged()
        this.notifySessionsDeleted(trashedIds, false)
      }
      return { deletedIds: trashedIds, taskScheduleIds, deliveryResults }
    }

    const result = application.get('DbService').withWriteTx((tx) => {
      const [row] = tx
        .select({
          session: sessionsTable,
          importMetadata: importedMetadataSql(sessionsTable.id),
          workspace: agentWorkspaceTable
        })
        .from(sessionsTable)
        .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
        .where(and(eq(sessionsTable.id, id), isNotNull(sessionsTable.deletedAt)))
        .limit(1)
        .all()
      if (!row) throw DataApiErrorFactory.notFound('Session', id)
      return this.cascadeDeleteSessionRowsTx(tx, [row])
    })
    publishTaskReadModelChanges(result.taskScheduleIds)
    getDataService('AgentSessionMessageService').publishDeliveryChanges(result.deliveryResults)
    this.notifyReadModelChange(result.deletedIds, 'membership', undefined, {
      touchedRunReports: result.touchedRunReports
    })
    if (result.deletedIds.length > 0) {
      evictAgentWorkbenchTabGroups(result.deletedIds)
      pinService.notifyPurged()
      this.notifySessionsDeleted(result.deletedIds, true)
    }
    return result
  }

  deleteTx(tx: DbOrTx, id: string): string[] {
    const [row] = tx
      .select({
        session: sessionsTable,
        importMetadata: importedMetadataSql(sessionsTable.id),
        workspace: agentWorkspaceTable
      })
      .from(sessionsTable)
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .where(eq(sessionsTable.id, id))
      .limit(1)
      .all()
    if (!row) throw DataApiErrorFactory.notFound('Session', id)

    return this.cascadeDeleteSessionRowsTx(tx, [row]).taskScheduleIds
  }

  deleteByIds(ids: string[], options: { permanent?: boolean } = {}): DeleteAgentSessionsResult {
    const result = this.deleteByIdsWithImpact(ids, options)
    return { deletedIds: result.deletedIds }
  }

  deleteByIdsWithImpact(
    ids: string[],
    options: {
      permanent?: boolean
      targetState?: 'active' | 'trashed'
      onArchivedSystemWorkspacesTx?: ArchivedSystemWorkspacesHook
    } = {}
  ): AgentSessionBatchDeletionOutcome {
    const uniqueIds = Array.from(new Set(ids))
    if (uniqueIds.length === 0) {
      return { deletedIds: [], taskScheduleIds: [], deliveryResults: [], purgedSystemWorkspacePaths: [] }
    }

    const result: AgentSessionBatchDeletionOutcome = application.get('DbService').withWriteTx((tx) => {
      if (options.permanent !== true) {
        const { trashedIds, taskScheduleIds, deliveryResults, deletedAt } = this.trashByIdsTx(tx, uniqueIds, {
          onArchivedSystemWorkspacesTx: options.onArchivedSystemWorkspacesTx
        })
        return { deletedIds: trashedIds, taskScheduleIds, deliveryResults, purgedSystemWorkspacePaths: [], deletedAt }
      }

      const rows = chunk(uniqueIds, SQLITE_INARRAY_CHUNK).flatMap((idChunk) =>
        tx
          .select({
            session: sessionsTable,
            importMetadata: importedMetadataSql(sessionsTable.id),
            workspace: agentWorkspaceTable
          })
          .from(sessionsTable)
          .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
          .where(
            and(
              inArray(sessionsTable.id, idChunk),
              options.targetState === 'active' ? isNull(sessionsTable.deletedAt) : isNotNull(sessionsTable.deletedAt)
            )
          )
          .all()
      )

      if (options.targetState === 'active' && rows.length > 0) {
        const pinnedIds = chunk(
          rows.map((row) => row.session.id),
          SQLITE_INARRAY_CHUNK
        )
          .flatMap((idChunk) =>
            tx
              .select({ entityId: pinTable.entityId })
              .from(pinTable)
              .where(and(eq(pinTable.entityType, 'session'), inArray(pinTable.entityId, idChunk)))
              .all()
          )
          .map((row) => row.entityId)
          .sort()
        if (pinnedIds.length > 0) {
          throw DataApiErrorFactory.invalidOperation('delete pinned session', pinnedIds.join(','))
        }
      }

      const { releasedArchivedSessionIds, ...outcome } = this.cascadeDeleteSessionRowsTx(tx, rows)
      if (releasedArchivedSessionIds.length > 0) options.onArchivedSystemWorkspacesTx?.(tx, releasedArchivedSessionIds)
      return outcome
    })

    publishTaskReadModelChanges(result.taskScheduleIds)
    getDataService('AgentSessionMessageService').publishDeliveryChanges(result.deliveryResults)
    this.notifyReadModelChange(result.deletedIds, 'membership', undefined, {
      touchedRunReports: result.touchedRunReports
    })
    if (result.deletedIds.length > 0) {
      if (options.permanent === true) evictAgentWorkbenchTabGroups(result.deletedIds)
      pinService.notifyPurged()
      this.notifySessionsDeleted(result.deletedIds, options.permanent === true)
    }
    logger.info(options.permanent === true ? 'Permanently deleted sessions' : 'Moved sessions to Recycle Bin', {
      count: result.deletedIds.length
    })
    return result
  }

  /** Move sessions to the Recycle Bin, detach bound tasks, and fail pending deliveries. */
  trashByIdsTx(
    tx: DbOrTx,
    ids: string[],
    options: {
      requireAll?: boolean
      deletedAt?: number
      onArchivedSystemWorkspacesTx?: ArchivedSystemWorkspacesHook
    } = {}
  ): {
    trashedIds: string[]
    taskScheduleIds: string[]
    deliveryResults: AgentSessionMessageEntity[]
    deletedAt?: number
  } {
    const children = chunk(ids, SQLITE_INARRAY_CHUNK).flatMap((idChunk) =>
      tx
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(inArray(sessionsTable.ownerSessionId, idChunk))
        .all()
    )
    const uniqueIds = Array.from(new Set([...ids, ...children.map((row) => row.id)]))
    if (uniqueIds.length === 0) return { trashedIds: [], taskScheduleIds: [], deliveryResults: [] }

    const rows = chunk(uniqueIds, SQLITE_INARRAY_CHUNK).flatMap((idChunk) =>
      tx
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(and(inArray(sessionsTable.id, idChunk), isNull(sessionsTable.deletedAt)))
        .all()
    )
    const trashedIds = rows.map((row) => row.id)
    if (options.requireAll && trashedIds.length !== uniqueIds.length) {
      const foundIds = new Set(trashedIds)
      const missingId = uniqueIds.find((candidate) => !foundIds.has(candidate)) ?? uniqueIds[0]
      throw DataApiErrorFactory.notFound('Session', missingId)
    }
    if (trashedIds.length === 0) return { trashedIds, taskScheduleIds: [], deliveryResults: [] }

    const deliveryResults = getDataService('AgentSessionMessageService').prepareSessionDeletionTx(tx, trashedIds)
    const taskScheduleIds = this.getTaskScheduleIdsForSessionIdsTx(tx, trashedIds)
    // Restoring an archived conversation does not restore a binding; its task links stay.
    agentTaskConversationService.unbindSessionsTx(tx, trashedIds)
    // One timestamp for every chunk: restoreTrashedWithAgentTx matches deletedAt exactly.
    const deletedAt = options.deletedAt ?? Date.now()
    for (const idChunk of chunk(trashedIds, SQLITE_INARRAY_CHUNK)) {
      tx.update(sessionsTable).set({ deletedAt }).where(inArray(sessionsTable.id, idChunk)).run()
    }
    pinService.purgeForEntitiesTx(tx, 'session', trashedIds)
    if (options.onArchivedSystemWorkspacesTx) {
      const archivedRoots = chunk(trashedIds, SQLITE_INARRAY_CHUNK).flatMap((idChunk) =>
        tx
          .select({ id: sessionsTable.id, workspaceId: sessionsTable.workspaceId })
          .from(sessionsTable)
          .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
          .where(
            and(
              inArray(sessionsTable.id, idChunk),
              isNull(sessionsTable.ownerSessionId),
              eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.SYSTEM)
            )
          )
          .all()
      )
      // A workspace a live session still references stays unpacked; a shared one is packed once.
      const references = this.listWorkspaceRootReferencesTx(
        tx,
        archivedRoots.map((row) => row.workspaceId)
      )
      const archivedSystemWorkspaceSessionIds = [...references.values()].flatMap((roots) =>
        roots.some((root) => root.deletedAt === null) ? [] : [roots[0].id]
      )
      if (archivedSystemWorkspaceSessionIds.length > 0) {
        options.onArchivedSystemWorkspacesTx(tx, archivedSystemWorkspaceSessionIds)
      }
    }
    return { trashedIds, taskScheduleIds, deliveryResults, deletedAt }
  }

  trashByAgentIdTx(
    tx: DbOrTx,
    agentId: string,
    options: {
      validateAgent?: boolean
      deletedAt?: number
      sessionTypes?: readonly AgentSessionType[]
      onArchivedSystemWorkspacesTx?: ArchivedSystemWorkspacesHook
    } = {}
  ): { trashedIds: string[]; taskScheduleIds: string[]; deliveryResults: AgentSessionMessageEntity[] } {
    if (options.validateAgent ?? true) this.assertAgentExistsTx(tx, agentId)
    const ids = tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(
        and(
          eq(sessionsTable.agentId, agentId),
          isNull(sessionsTable.deletedAt),
          options.sessionTypes?.length ? inArray(sessionsTable.type, [...options.sessionTypes]) : undefined
        )
      )
      .all()
      .map((row) => row.id)
    return this.trashByIdsTx(tx, ids, {
      deletedAt: options.deletedAt,
      onArchivedSystemWorkspacesTx: options.onArchivedSystemWorkspacesTx
    })
  }

  /**
   * Restore the sessions trashed together with their agent inside the caller's
   * transaction: `trashByAgentIdTx` stamps them with the agent's own `deletedAt`,
   * so that timestamp scopes the operation. Individually archived sessions carry
   * a different one and stay in the Recycle Bin.
   */
  restoreTrashedWithAgentTx(tx: DbOrTx, agentId: string, trashedAt: number): string[] {
    return tx
      .update(sessionsTable)
      .set({ deletedAt: null })
      .where(and(eq(sessionsTable.agentId, agentId), eq(sessionsTable.deletedAt, trashedAt)))
      .returning({ id: sessionsTable.id })
      .all()
      .map((row) => row.id)
  }

  restore(id: string, options?: { requireActiveAgent?: boolean }): AgentSessionEntity {
    const row = application.get('DbService').withWriteTx((tx) => {
      const baseQuery = tx.select({ id: sessionsTable.id, agentId: sessionsTable.agentId }).from(sessionsTable)
      const [target] = (
        options?.requireActiveAgent
          ? baseQuery.innerJoin(
              agentsTable,
              and(eq(sessionsTable.agentId, agentsTable.id), isNull(agentsTable.deletedAt))
            )
          : baseQuery
      )
        .where(and(eq(sessionsTable.id, id), conversationFilter, isNotNull(sessionsTable.deletedAt)))
        .limit(1)
        .all()
      if (!target) throw DataApiErrorFactory.notFound('Session', id)

      tx.update(sessionsTable)
        .set({ deletedAt: null })
        .where(
          and(or(eq(sessionsTable.id, id), eq(sessionsTable.ownerSessionId, id)), isNotNull(sessionsTable.deletedAt))
        )
        .run()
      return target
    })

    this.notifyReadModelChange([id], 'membership', row.agentId)
    logger.info('Restored session', { id })
    return this.getById(id)
  }

  listExpiredTrashIds(cutoffMs: number, limit: number): string[] {
    return application
      .get('DbService')
      .getDb()
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .where(and(isNotNull(sessionsTable.deletedAt), lt(sessionsTable.deletedAt, cutoffMs)))
      .limit(limit)
      .all()
      .map((row) => row.id)
  }

  isExpiredTrash(id: string, cutoffMs: number): boolean {
    return (
      application
        .get('DbService')
        .getDb()
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
        .where(and(eq(sessionsTable.id, id), isNotNull(sessionsTable.deletedAt), lt(sessionsTable.deletedAt, cutoffMs)))
        .limit(1)
        .all().length > 0
    )
  }

  /**
   * @param out.purgedSystemWorkspacePaths receives the paths of system workspaces
   *   whose last referencing session was purged.
   */
  purgeExpiredByIdsTx(
    tx: DbOrTx,
    ids: readonly string[],
    cutoffMs: number,
    out: { purgedSystemWorkspacePaths?: string[]; touchedRunReports?: boolean } = {}
  ): string[] {
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return []

    const rows = chunk(uniqueIds, SQLITE_INARRAY_CHUNK).flatMap((idChunk) =>
      tx
        .select({
          session: sessionsTable,
          importMetadata: importedMetadataSql(sessionsTable.id),
          workspace: agentWorkspaceTable
        })
        .from(sessionsTable)
        .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
        .where(
          and(
            inArray(sessionsTable.id, idChunk),
            isNotNull(sessionsTable.deletedAt),
            lt(sessionsTable.deletedAt, cutoffMs)
          )
        )
        .all()
    )
    if (rows.length === 0) return []

    const purgedIds = rows.map((row) => row.session.id)
    const descendantIds = this.collectDescendantSessionIdsTx(tx, purgedIds)
    const allPurgedIds = Array.from(new Set([...purgedIds, ...descendantIds]))
    if (this.linkedToRunsTx(tx, allPurgedIds)) out.touchedRunReports = true
    for (const idChunk of chunk(purgedIds, SQLITE_INARRAY_CHUNK)) {
      tx.delete(sessionsTable).where(inArray(sessionsTable.id, idChunk)).run()
    }
    deleteImportedHistoryTx(tx, allPurgedIds)
    pinService.purgeForEntitiesTx(tx, 'session', allPurgedIds)
    pluginStorageService.purgeForEntitiesTx(tx, 'session', allPurgedIds)
    const { purgedSystemWorkspacePaths } = this.releaseSystemWorkspacesTx(tx, rows)
    out.purgedSystemWorkspacePaths?.push(...purgedSystemWorkspacePaths)
    return allPurgedIds
  }

  deleteWorkspaceCascade(workspaceId: string): DeleteAgentSessionsResult {
    const result = this.deleteWorkspaceCascadeWithImpact(workspaceId)
    return { deletedIds: result.deletedIds }
  }

  deleteWorkspaceCascadeWithImpact(workspaceId: string): AgentSessionDeletionOutcome {
    const result = application.get('DbService').withWriteTx((tx) => {
      agentWorkspaceService.getRowByIdTx(tx, workspaceId)
      const channelReferences = agentChannelService.resetWorkspaceReferencesTx(tx, workspaceId)
      const taskReferences = getDataService('AgentTaskService').resetWorkspaceReferencesTx(tx, workspaceId)
      const taskScheduleIds = this.getTaskScheduleIdsForWorkspaceTx(tx, workspaceId)
      const sessionIds = tx
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(eq(sessionsTable.workspaceId, workspaceId))
        .all()
        .map((session) => session.id)
      const deliveryResults = getDataService('AgentSessionMessageService').prepareSessionDeletionTx(tx, sessionIds)
      const touchedRunReports = this.linkedToRunsTx(tx, sessionIds)
      const deletedIds = this.deleteByWorkspaceTx(tx, workspaceId)
      agentWorkspaceService.deleteByIdTx(tx, workspaceId)
      return { deletedIds, taskScheduleIds, channelReferences, taskReferences, deliveryResults, touchedRunReports }
    })
    publishTaskReadModelChanges([...result.taskScheduleIds, ...result.taskReferences.map((task) => task.id)])
    this.notifyReadModelChange(result.deletedIds, 'membership', undefined, {
      touchedRunReports: result.touchedRunReports
    })
    if (result.deletedIds.length > 0) {
      evictAgentWorkbenchTabGroups(result.deletedIds)
      this.notifySessionsDeleted(result.deletedIds, true)
    }
    pinService.notifyPurged()
    logger.info('Deleted user workspace', {
      workspaceId,
      deletedSessionCount: result.deletedIds.length,
      resetChannelCount: result.channelReferences.length,
      resetTaskCount: result.taskReferences.length
    })
    getDataService('AgentSessionMessageService').publishDeliveryChanges(result.deliveryResults)
    return {
      deletedIds: result.deletedIds,
      taskScheduleIds: result.taskScheduleIds,
      deliveryResults: result.deliveryResults
    }
  }

  deleteByWorkspaceTx(tx: DbOrTx, workspaceId: string): string[] {
    const workspaceSessionIds = tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(eq(sessionsTable.workspaceId, workspaceId))
      .all()
      .map((session) => session.id)
    if (workspaceSessionIds.length === 0) return []

    // Collect pre-delete session IDs and descendants before DELETE because FK cascades can omit child rows from RETURNING.
    const descendantIds = this.collectDescendantSessionIdsTx(tx, workspaceSessionIds)
    const allSessionIds = Array.from(new Set([...workspaceSessionIds, ...descendantIds]))
    tx.delete(sessionsTable).where(eq(sessionsTable.workspaceId, workspaceId)).run()
    deleteImportedHistoryTx(tx, allSessionIds)
    pinService.purgeForEntitiesTx(tx, 'session', allSessionIds)
    pluginStorageService.purgeForEntitiesTx(tx, 'session', allSessionIds)
    return allSessionIds
  }

  deleteByAgentId(agentId: string, options: { permanent?: boolean } = {}): DeleteAgentSessionsResult {
    const result = this.deleteByAgentIdWithImpact(agentId, options)
    return { deletedIds: result.deletedIds }
  }

  /** Session type filtering applies only to trash moves; permanent deletion always includes all types. */
  deleteByAgentIdWithImpact(
    agentId: string,
    options: {
      permanent?: boolean
      sessionTypes?: readonly AgentSessionType[]
      onArchivedSystemWorkspacesTx?: ArchivedSystemWorkspacesHook
    } = {}
  ): AgentSessionDeletionOutcome {
    const deliveryResults: AgentSessionMessageEntity[] = []
    const result = application.get('DbService').withWriteTx((tx) => {
      if (options.permanent !== true) {
        const trashed = this.trashByAgentIdTx(tx, agentId, {
          sessionTypes: options.sessionTypes,
          onArchivedSystemWorkspacesTx: options.onArchivedSystemWorkspacesTx
        })
        deliveryResults.push(...trashed.deliveryResults)
        return { deletedIds: trashed.trashedIds, taskScheduleIds: trashed.taskScheduleIds, deliveryResults }
      }
      const taskScheduleIds = this.getTaskScheduleIdsForAgentTx(tx, agentId)
      const runReportImpact = { touched: false }
      const deletedIds = this.deleteByAgentIdTx(tx, agentId, { deliveryResults, runReportImpact })
      return { deletedIds, taskScheduleIds, deliveryResults, touchedRunReports: runReportImpact.touched }
    })

    publishTaskReadModelChanges(result.taskScheduleIds)
    getDataService('AgentSessionMessageService').publishDeliveryChanges(result.deliveryResults)
    this.notifyReadModelChange(result.deletedIds, 'membership', undefined, {
      touchedRunReports: result.touchedRunReports
    })
    if (result.deletedIds.length > 0) {
      if (options.permanent === true) evictAgentWorkbenchTabGroups(result.deletedIds)
      pinService.notifyPurged()
      this.notifySessionsDeleted(result.deletedIds, options.permanent === true)
    }
    logger.info(
      options.permanent === true ? 'Permanently deleted agent sessions' : 'Moved agent sessions to Recycle Bin',
      {
        agentId,
        count: result.deletedIds.length
      }
    )
    return result
  }

  deleteByAgentIdTx(
    tx: DbOrTx,
    agentId: string,
    options: {
      validateAgent?: boolean
      deliveryResults?: AgentSessionMessageEntity[]
      purgedSystemWorkspacePaths?: string[]
      onArchivedSystemWorkspacesTx?: ArchivedSystemWorkspacesHook
      runReportImpact?: { touched: boolean }
    } = {}
  ): string[] {
    if (options.validateAgent ?? true) {
      const [agent] = tx
        .select({ id: agentsTable.id })
        .from(agentsTable)
        .where(and(eq(agentsTable.id, agentId), isNull(agentsTable.deletedAt)))
        .limit(1)
        .all()
      if (!agent) throw DataApiErrorFactory.notFound('Agent', agentId)
    }

    const rows = tx
      .select({
        session: sessionsTable,
        importMetadata: importedMetadataSql(sessionsTable.id),
        workspace: agentWorkspaceTable
      })
      .from(sessionsTable)
      .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
      .where(eq(sessionsTable.agentId, agentId))
      .all()

    const result = this.cascadeDeleteSessionRowsTx(tx, rows)
    if (result.releasedArchivedSessionIds.length > 0) {
      options.onArchivedSystemWorkspacesTx?.(tx, result.releasedArchivedSessionIds)
    }
    if (result.touchedRunReports && options.runReportImpact) options.runReportImpact.touched = true
    options.deliveryResults?.push(...result.deliveryResults)
    options.purgedSystemWorkspacePaths?.push(...result.purgedSystemWorkspacePaths)
    return result.deletedIds
  }

  listIdsByAgentTx(tx: DbOrTx, agentId: string): string[] {
    return tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(eq(sessionsTable.agentId, agentId))
      .orderBy(asc(sessionsTable.id))
      .all()
      .map((row) => row.id)
  }

  listIdsByAgent(agentId: string): string[] {
    return this.listIdsByAgentTx(application.get('DbService').getDb(), agentId)
  }

  getAgentIdsByIds(ids: readonly string[]): Map<string, string> {
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length === 0) return new Map()
    const db = application.get('DbService').getDb()
    const result = new Map<string, string>()
    for (let i = 0; i < uniqueIds.length; i += SQLITE_INARRAY_CHUNK) {
      const chunk = uniqueIds.slice(i, i + SQLITE_INARRAY_CHUNK)
      for (const row of db
        .select({ id: sessionsTable.id, agentId: sessionsTable.agentId })
        .from(sessionsTable)
        .where(inArray(sessionsTable.id, chunk))
        .all()) {
        if (row.agentId) result.set(row.id, row.agentId)
      }
    }
    return result
  }

  /**
   * Root sessions on a system workspace. `sharedWithLiveSession` is true when
   * another live root session references the same workspace, which must then
   * stay unpacked whatever this session's own state.
   */
  listSystemWorkspaceSessions(ids?: readonly string[]) {
    if (ids?.length === 0) return []
    const db = application.get('DbService').getDb()
    const select = (idChunk?: string[]) =>
      db
        .select({
          id: sessionsTable.id,
          workspaceId: sessionsTable.workspaceId,
          path: agentWorkspaceTable.path,
          deletedAt: sessionsTable.deletedAt,
          agentDeletedAt: agentsTable.deletedAt
        })
        .from(sessionsTable)
        .innerJoin(agentWorkspaceTable, eq(sessionsTable.workspaceId, agentWorkspaceTable.id))
        .leftJoin(agentsTable, eq(sessionsTable.agentId, agentsTable.id))
        .where(
          and(
            eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.SYSTEM),
            isNull(sessionsTable.ownerSessionId),
            idChunk ? inArray(sessionsTable.id, idChunk) : undefined
          )
        )
        .all()
    const rows = ids ? chunk([...ids], SQLITE_INARRAY_CHUNK).flatMap(select) : select()
    const references = this.listWorkspaceRootReferencesTx(
      db,
      rows.map((row) => row.workspaceId)
    )
    return rows.map(({ workspaceId, ...row }) => ({
      ...row,
      sharedWithLiveSession: (references.get(workspaceId) ?? []).some(
        (reference) => reference.id !== row.id && reference.deletedAt === null
      )
    }))
  }

  listIdsByWorkspace(workspaceId: string): string[] {
    return application
      .get('DbService')
      .getDb()
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(eq(sessionsTable.workspaceId, workspaceId))
      .orderBy(asc(sessionsTable.id))
      .all()
      .map((row) => row.id)
  }

  listIdsTrashedWithAgent(agentId: string): string[] {
    return application
      .get('DbService')
      .getDb()
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .innerJoin(agentsTable, eq(sessionsTable.agentId, agentsTable.id))
      .where(and(eq(sessionsTable.agentId, agentId), eq(sessionsTable.deletedAt, agentsTable.deletedAt)))
      .all()
      .map((row) => row.id)
  }

  listActiveIdsByAgent(agentId: string, options: { sessionTypes?: readonly AgentSessionType[] } = {}): string[] {
    return application
      .get('DbService')
      .getDb()
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(
        and(
          eq(sessionsTable.agentId, agentId),
          isNull(sessionsTable.deletedAt),
          options.sessionTypes?.length ? inArray(sessionsTable.type, [...options.sessionTypes]) : undefined
        )
      )
      .orderBy(asc(sessionsTable.id))
      .all()
      .map((row) => row.id)
  }

  private cascadeDeleteSessionRowsTx(
    tx: DbOrTx,
    rows: JoinedSessionRow[]
  ): AgentSessionDeletionOutcome & SystemWorkspaceRelease {
    const sessionIds = rows.map((row) => row.session.id)
    const deliveryResults = getDataService('AgentSessionMessageService').prepareSessionDeletionTx(tx, sessionIds)
    const taskScheduleIds = this.getTaskScheduleIdsForSessionIdsTx(tx, sessionIds)
    // Background run session deletion emits its own scoped notifyRunChange in deleteRunSession.
    const conversationIds = rows.filter((row) => row.session.type === 'conversation').map((row) => row.session.id)
    const touchedRunReports = this.linkedToRunsTx(tx, conversationIds)
    // Deleting a root deletes the child archives it owns; the workspace itself waits for its last reference.
    const deletedIds = this.deleteByIdsTx(tx, sessionIds)
    return {
      deletedIds,
      taskScheduleIds,
      deliveryResults,
      touchedRunReports,
      ...this.releaseSystemWorkspacesTx(tx, rows)
    }
  }

  /**
   * After `rows` were deleted, delete each root's system workspace that no
   * session references any more. A workspace another session still references
   * stays; if every remaining reference is archived and a deleted live session
   * had kept it unpacked, one archived root is returned for packing.
   */
  private releaseSystemWorkspacesTx(
    tx: DbOrTx,
    rows: ReadonlyArray<Pick<JoinedSessionRow, 'session' | 'workspace'>>
  ): SystemWorkspaceRelease {
    const held = new Map<string, { path: string; keptLive: boolean }>()
    for (const row of rows) {
      if (row.session.ownerSessionId !== null || row.workspace.type !== AGENT_WORKSPACE_TYPE.SYSTEM) continue
      const current = held.get(row.workspace.id)
      held.set(row.workspace.id, {
        path: row.workspace.path,
        keptLive: (current?.keptLive ?? false) || row.session.deletedAt === null
      })
    }
    const remaining = this.listWorkspaceRootReferencesTx(tx, [...held.keys()])
    const release: SystemWorkspaceRelease = { purgedSystemWorkspacePaths: [], releasedArchivedSessionIds: [] }
    for (const [workspaceId, { path, keptLive }] of held) {
      const references = remaining.get(workspaceId) ?? []
      if (references.length === 0 && this.deleteSystemWorkspaceIfUnreferencedTx(tx, workspaceId)) {
        release.purgedSystemWorkspacePaths.push(path)
      } else if (keptLive && references.length > 0 && references.every((reference) => reference.deletedAt !== null)) {
        release.releasedArchivedSessionIds.push(references[0].id)
      }
    }
    return release
  }

  /** Root sessions referencing each workspace, ordered by id. Child archives follow their root. */
  private listWorkspaceRootReferencesTx(
    tx: DbOrTx,
    workspaceIds: readonly string[]
  ): Map<string, Array<{ id: string; deletedAt: number | null }>> {
    const references = new Map<string, Array<{ id: string; deletedAt: number | null }>>()
    for (const idChunk of chunk([...new Set(workspaceIds)], SQLITE_INARRAY_CHUNK)) {
      const rows = tx
        .select({ id: sessionsTable.id, workspaceId: sessionsTable.workspaceId, deletedAt: sessionsTable.deletedAt })
        .from(sessionsTable)
        .where(and(inArray(sessionsTable.workspaceId, idChunk), isNull(sessionsTable.ownerSessionId)))
        .orderBy(asc(sessionsTable.id))
        .all()
      for (const row of rows) {
        const list = references.get(row.workspaceId) ?? []
        list.push({ id: row.id, deletedAt: row.deletedAt })
        references.set(row.workspaceId, list)
      }
    }
    return references
  }

  /**
   * The workspace row cascades to every session on it, so it goes only once no
   * session references it. Channels and tasks never reference a system workspace.
   */
  private deleteSystemWorkspaceIfUnreferencedTx(tx: DbOrTx, workspaceId: string): boolean {
    const [session] = tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(eq(sessionsTable.workspaceId, workspaceId))
      .limit(1)
      .all()
    if (session) return false
    agentWorkspaceService.deleteByIdTx(tx, workspaceId)
    return true
  }

  /** Tasks whose read models show these sessions: owners of run sessions and tasks linked to conversations. */
  private getTaskScheduleIdsForSessionIdsTx(tx: DbOrTx, sessionIds: readonly string[]): string[] {
    const runTaskIds = chunk([...new Set(sessionIds)], SQLITE_INARRAY_CHUNK)
      .flatMap((idChunk) =>
        tx
          .select({ taskScheduleId: sessionsTable.taskId })
          .from(sessionsTable)
          .where(and(inArray(sessionsTable.id, idChunk), isNotNull(sessionsTable.taskId)))
          .all()
      )
      .flatMap((row) => (row.taskScheduleId ? [row.taskScheduleId] : []))
    return [...new Set([...runTaskIds, ...agentTaskConversationService.listTaskIdsForSessionsTx(tx, sessionIds)])]
  }

  private getTaskScheduleIdsForWorkspaceTx(tx: DbOrTx, workspaceId: string): string[] {
    const sessionIds = tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(eq(sessionsTable.workspaceId, workspaceId))
      .all()
      .map((row) => row.id)
    return this.getTaskScheduleIdsForSessionIdsTx(tx, sessionIds)
  }

  getTaskScheduleIdsForAgentTx(tx: DbOrTx, agentId: string): string[] {
    const sessionIds = tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(eq(sessionsTable.agentId, agentId))
      .all()
      .map((row) => row.id)
    return this.getTaskScheduleIdsForSessionIdsTx(tx, sessionIds)
  }

  private collectDescendantSessionIdsTx(tx: DbOrTx, seedIds: readonly string[]): string[] {
    const rootSet = new Set(seedIds)
    const descendants = new Set<string>()
    let frontier = Array.from(rootSet)
    while (frontier.length > 0) {
      const nextFrontier: string[] = []
      for (const idChunk of chunk(frontier, SQLITE_INARRAY_CHUNK)) {
        const children = tx
          .select({ id: sessionsTable.id })
          .from(sessionsTable)
          .where(inArray(sessionsTable.ownerSessionId, idChunk))
          .all()
        for (const child of children) {
          if (!rootSet.has(child.id) && !descendants.has(child.id)) {
            descendants.add(child.id)
            nextFrontier.push(child.id)
          }
        }
      }
      frontier = nextFrontier
    }
    return Array.from(descendants)
  }

  private deleteByIdsTx(tx: DbOrTx, ids: string[]): string[] {
    const uniqueIds = Array.from(new Set(ids))
    if (uniqueIds.length === 0) return []

    // Collect pre-delete session IDs and descendants because SQLite FK cascades can delete children before RETURNING runs.
    const existingRootIds = chunk(uniqueIds, SQLITE_INARRAY_CHUNK).flatMap((idChunk) =>
      tx
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(inArray(sessionsTable.id, idChunk))
        .all()
        .map((row) => row.id)
    )
    if (existingRootIds.length === 0) return []

    const descendantIds = this.collectDescendantSessionIdsTx(tx, existingRootIds)
    const allDeletedIds = Array.from(new Set([...existingRootIds, ...descendantIds]))

    for (const idChunk of chunk(existingRootIds, SQLITE_INARRAY_CHUNK)) {
      tx.delete(sessionsTable).where(inArray(sessionsTable.id, idChunk)).run()
    }
    deleteImportedHistoryTx(tx, allDeletedIds)

    pinService.purgeForEntitiesTx(tx, 'session', allDeletedIds)
    pluginStorageService.purgeForEntitiesTx(tx, 'session', allDeletedIds)
    return allDeletedIds
  }

  /** Atomically update a session's custom group and/or global order. */
  move(id: string, dto: MoveAgentSessionDto): AgentSessionEntity {
    application.get('DbService').withWriteTx((tx) => {
      const [target] = tx
        .select({ id: sessionsTable.id })
        .from(sessionsTable)
        .where(and(eq(sessionsTable.id, id), isNull(sessionsTable.deletedAt)))
        .limit(1)
        .all()
      if (!target) throw DataApiErrorFactory.notFound('Session', id)

      if (dto.groupId !== undefined) {
        validateSessionGroupTx(tx, dto.groupId)
      }

      if ('before' in dto.order || 'after' in dto.order) {
        const anchorId = 'before' in dto.order ? dto.order.before : dto.order.after
        if (anchorId === id) {
          const message = 'move: anchor session must differ from the moved session'
          throw DataApiErrorFactory.validation({ order: [message] }, message)
        }

        const [anchor] = tx
          .select({ groupId: sessionsTable.groupId })
          .from(sessionsTable)
          .where(and(eq(sessionsTable.id, anchorId), isNull(sessionsTable.deletedAt)))
          .limit(1)
          .all()
        if (!anchor) throw DataApiErrorFactory.notFound('Session', anchorId)
        if (typeof dto.groupId === 'string' && anchor.groupId !== dto.groupId) {
          const message = 'move: anchor session must belong to the target group'
          throw DataApiErrorFactory.validation({ order: [message] }, message)
        }
        if (dto.groupId === null && anchor.groupId !== null) {
          const message = 'move: anchor session must not belong to a custom group'
          throw DataApiErrorFactory.validation({ order: [message] }, message)
        }
      }

      if (dto.groupId !== undefined) {
        tx.update(sessionsTable).set({ groupId: dto.groupId }).where(eq(sessionsTable.id, id)).run()
      }

      try {
        applyMoves(tx, sessionsTable, [{ id, anchor: dto.order }], {
          pkColumn: sessionsTable.id,
          scope: isNull(sessionsTable.deletedAt)
        })
      } catch (error) {
        if (error instanceof DataApiError) throw error
        if (
          error instanceof Error &&
          error.name === 'Error' &&
          !('code' in error) &&
          /^(?:invalid (?:integer part of )?order key|trailing zero$|cannot (?:in|de)crement any more$|[^\n]+ >= [^\n]+$)/.test(
            error.message
          )
        ) {
          throw DataApiErrorFactory.dataInconsistent('Session', error.message)
        }
        throw error
      }
    })

    const effects = agentSessionReadModelEffects([id], 'projection')
    notifyDataApiDataChange(effects)
    this.emitCatalogChanged(effects, 'projection')
    this.sessionUpdated.fire({ sessionId: id })
    return this.getById(id)
  }

  reorder(id: string, anchor: OrderRequest): void {
    application.get('DbService').withWriteTx((tx) => this.reorderTx(tx, id, anchor))
    this.catalogChanged.fire({ kind: 'projection', sessionIds: [id] })
    this.sessionUpdated.fire({ sessionId: id })
  }

  reorderTx(tx: DbOrTx, id: string, anchor: OrderRequest): void {
    const [target] = tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.id, id), isNull(sessionsTable.deletedAt)))
      .limit(1)
      .all()
    if (!target) throw DataApiErrorFactory.notFound('Session', id)

    applyMoves(tx, sessionsTable, [{ id, anchor }], {
      pkColumn: sessionsTable.id,
      scope: isNull(sessionsTable.deletedAt)
    })
  }

  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    application.get('DbService').withWriteTx((tx) => this.reorderBatchTx(tx, moves))
    const ids = [...new Set(moves.map((move) => move.id))]
    this.catalogChanged.fire({ kind: 'projection', sessionIds: ids })
    for (const id of ids) this.sessionUpdated.fire({ sessionId: id })
  }

  /** Batch-read metadata for live conversation sessions whose owning agent is active. */
  listEligibleSessionMetadataByIds(
    sessionIds: readonly string[],
    agentId?: string
  ): Map<string, EligibleAgentSessionMetadata> {
    const uniqueIds = [...new Set(sessionIds)]
    const result = new Map<string, EligibleAgentSessionMetadata>()
    if (uniqueIds.length === 0) return result
    const db = application.get('DbService').getDb()
    for (const idChunk of chunk(uniqueIds, SQLITE_INARRAY_CHUNK)) {
      const filters: SQL[] = [
        inArray(sessionsTable.id, idChunk),
        conversationFilter,
        isNull(sessionsTable.deletedAt),
        isNotNull(sessionsTable.agentId)
      ]
      if (agentId) filters.push(eq(sessionsTable.agentId, agentId))
      const rows = db
        .select({
          sessionId: sessionsTable.id,
          agentId: agentsTable.id,
          name: sessionsTable.name,
          updatedAt: sessionsTable.updatedAt
        })
        .from(sessionsTable)
        .innerJoin(agentsTable, and(eq(agentsTable.id, sessionsTable.agentId), isNull(agentsTable.deletedAt)))
        .where(and(...filters))
        .all()
      for (const row of rows) result.set(row.sessionId, row)
    }
    return result
  }

  reorderBatchTx(tx: DbOrTx, moves: Array<{ id: string; anchor: OrderRequest }>): void {
    applyMoves(tx, sessionsTable, moves, { pkColumn: sessionsTable.id, scope: isNull(sessionsTable.deletedAt) })
  }
}

export const agentSessionService = new AgentSessionService()

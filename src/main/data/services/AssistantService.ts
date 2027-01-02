/**
 * Assistant Service - handles assistant CRUD operations
 *
 * Provides business logic for:
 * - Assistant CRUD operations
 * - Listing with optional filters
 */

import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, type SQL, sql } from 'drizzle-orm'

import { application } from '@application'
import type { DataApiCallContext } from '@data/api'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { assistantTable } from '@data/db/schemas/assistant'
import { assistantKnowledgeBaseTable, assistantMcpServerTable } from '@data/db/schemas/assistantRelations'
import { assistantAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import { messageTable } from '@data/db/schemas/message'
import { pinTable } from '@data/db/schemas/pin'
import { topicTable } from '@data/db/schemas/topic'
import type { DbOrTx, DbType } from '@data/db/types'
import { loggerService } from '@logger'
import { Emitter } from '@main/core/lifecycle'
import { resolveReasoningEffortForModel } from '@shared/ai/reasoning'
import { DataApiError, DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type {
  AssistantStats,
  CreateAssistantDto,
  DuplicateAssistantDto,
  ImportAssistantDto,
  ListAssistantsQuery,
  UpdateAssistantDto
} from '@shared/data/api/schemas/assistants'
import type { EntitySearchItem } from '@shared/data/api/schemas/search'
import { type Assistant, DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import type { FileEntryId } from '@shared/data/types/file'
import type { UniqueModelId } from '@shared/data/types/model'

import { aiUsageRecordService } from './AiUsageRecordService'
import { registerDataService } from './dataServiceRegistry'
import { groupService } from './GroupService'
import { modelService } from './ModelService'
import { pinService } from './PinService'
import { pluginStorageService } from './PluginStorageService'
import { promptService } from './PromptService'
import { topicService } from './TopicService'
import { applyMoves, insertWithOrderKey } from './utils/orderKey'
import { nullsToUndefined, timestampToISO } from './utils/rowMappers'
import { clearSingleFileRefTx, insertSingleFileRefTx } from './utils/singleFileRef'

const logger = loggerService.withContext('DataApi:AssistantService')

type McpArmingDelta = {
  assistantId: string
  beforeIds: string[]
  afterIds: string[]
  addedIds: string[]
  removedIds: string[]
}

type AssistantRow = typeof assistantTable.$inferSelect

type AssistantRelationIds = Pick<Assistant, 'mcpServerIds' | 'knowledgeBaseIds'>
type AssistantEntitySearchItem = Extract<EntitySearchItem, { type: 'assistant' }>
type AssistantRowWithModelName = {
  assistant: AssistantRow
  modelName: string | null
}

function createEmptyRelations(): AssistantRelationIds {
  return {
    mcpServerIds: [],
    knowledgeBaseIds: []
  }
}

function rowToAssistant(
  row: AssistantRow,
  relations: AssistantRelationIds = createEmptyRelations(),
  modelName: string | null = null,
  avatarFileId?: FileEntryId
): Assistant {
  const clean = nullsToUndefined(row)
  return {
    ...clean,
    ...(avatarFileId ? { avatarFileId, avatarSrc: application.get('FileManager').getUrl(avatarFileId) } : {}),
    // Preserve the T | null contract: `modelId` is legitimately nullable (R3 exception).
    modelId: row.modelId as UniqueModelId | null,
    groupId: row.groupId,
    mcpServerIds: relations.mcpServerIds,
    knowledgeBaseIds: relations.knowledgeBaseIds,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt),
    deletedAt: row.deletedAt != null ? timestampToISO(row.deletedAt) : undefined,
    modelName
  }
}

function buildSearchPredicate(q: string | undefined): SQL | undefined {
  const trimmed = q?.trim()
  if (!trimmed) return undefined

  const pattern = `%${trimmed.replace(/[\\%_]/g, '\\$&')}%`
  const nameMatch = sql`${assistantTable.name} LIKE ${pattern} ESCAPE '\\'`
  const descMatch = sql`${assistantTable.description} LIKE ${pattern} ESCAPE '\\'`

  return or(nameMatch, descMatch)
}

function rethrowAssistantOrderError(error: unknown): never {
  if (error instanceof DataApiError && error.code === ErrorCode.NOT_FOUND && error.details?.resource === 'assistant') {
    throw DataApiErrorFactory.notFound('Assistant', error.details.id)
  }

  throw error
}

const RECENT_TOPIC_LIMIT = 5
const STATS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export class AssistantDataService {
  private readonly changed = new Emitter<readonly string[]>()
  readonly onChanged = this.changed.event

  notifyReadModelChange(assistantIds: readonly string[], kind: 'membership' | 'projection'): void {
    if (assistantIds.length === 0) return
    const entityIds = [...new Set(assistantIds)]
    this.changed.fire(entityIds)
    notifyDataApiDataChange([
      { endpoint: '/assistants', kind, entityIds },
      { endpoint: '/assistants/:id', entityIds }
    ])
  }

  private get db() {
    return application.get('DbService').getDb()
  }

  /**
   * Rebinds every active assistant on one of `fromModelIds` to `modelId` in one transaction, with the same model
   * check and reasoning-effort normalization as {@link update}. Returns the IDs it moved.
   */
  moveActiveToModel(fromModelIds: readonly string[], modelId: string): string[] {
    const ids = application.get('DbService').withWriteTx((tx) => {
      const rows = tx
        .select({ id: assistantTable.id, settings: assistantTable.settings })
        .from(assistantTable)
        .where(and(inArray(assistantTable.modelId, [...fromModelIds]), isNull(assistantTable.deletedAt)))
        .all()
      if (rows.length === 0) return []
      if (!modelService.existsByIdTx(tx, modelId)) {
        throw DataApiErrorFactory.validation(
          { modelId: [`Model '${modelId}' is unavailable in this edition or not registered in user_model`] },
          `Assistant modelId '${modelId}' is unavailable in this edition or not registered — add the model first or pass null`
        )
      }
      const model = modelService.findByIdTx(tx, modelId)
      for (const { id, settings } of rows) {
        const reasoningEffort = model
          ? (resolveReasoningEffortForModel(model, settings.reasoning_effort) ?? 'default')
          : settings.reasoning_effort
        tx.update(assistantTable)
          .set({
            modelId,
            ...(reasoningEffort !== settings.reasoning_effort && {
              settings: { ...settings, reasoning_effort: reasoningEffort }
            })
          })
          .where(eq(assistantTable.id, id))
          .run()
      }
      return rows.map((row) => row.id)
    })
    if (ids.length > 0) logger.info('Moved assistants to another model', { count: ids.length, modelId })
    this.notifyReadModelChange(ids, 'projection')
    return ids
  }

  /** Clear only the deleted override so restored assistants also inherit the global compression model. */
  clearCompressionModelOverridesTx(tx: Pick<DbType, 'update'>, modelIds: readonly string[]): string[] {
    return tx
      .update(assistantTable)
      .set({ settings: sql`json_set(${assistantTable.settings}, '$.contextSettings.compress.modelId', null)` })
      .where(
        sql`json_valid(${assistantTable.settings}) AND json_extract(${assistantTable.settings}, '$.contextSettings.compress.modelId')
          IN (SELECT value FROM json_each(${JSON.stringify(modelIds)}))`
      )
      .returning({ id: assistantTable.id })
      .all()
      .map((row) => row.id)
  }

  assertActive(id: string): void {
    this.assertActiveTx(this.db, id)
  }

  assertActiveTx(tx: DbOrTx, id: string): void {
    const row = tx
      .select({ id: assistantTable.id })
      .from(assistantTable)
      .where(and(eq(assistantTable.id, id), isNull(assistantTable.deletedAt)))
      .get()
    if (!row) throw DataApiErrorFactory.notFound('Assistant', id)
  }

  setAvatarSlotTx(tx: DbOrTx, assistantId: string, fileId: FileEntryId): void {
    this.assertActiveTx(tx, assistantId)
    this.clearAvatarSlotTx(tx, assistantId)
    insertSingleFileRefTx(tx, assistantAvatarFileRefTable, assistantId, fileId)
  }

  clearAvatarSlotTx(tx: DbOrTx, assistantId: string): void {
    clearSingleFileRefTx(tx, assistantAvatarFileRefTable, assistantId)
    tx.update(assistantTable).set({ updatedAt: Date.now() }).where(eq(assistantTable.id, assistantId)).run()
  }

  setAvatarEmojiTx(tx: DbOrTx, assistantId: string, emoji: string): void {
    this.assertActiveTx(tx, assistantId)
    tx.update(assistantTable).set({ emoji }).where(eq(assistantTable.id, assistantId)).run()
    this.clearAvatarSlotTx(tx, assistantId)
  }

  private getAvatarIds(assistantIds: string[], db: DbOrTx = this.db): Map<string, FileEntryId> {
    if (assistantIds.length === 0) return new Map()
    const rows = db
      .select()
      .from(assistantAvatarFileRefTable)
      .where(inArray(assistantAvatarFileRefTable.sourceId, assistantIds))
      .all()
    return new Map(rows.map((row) => [row.sourceId, row.fileEntryId]))
  }

  private getModelNameById(db: Pick<DbType, 'select'>, modelId: string | null): string | null {
    if (!modelId) return null
    return modelService.getNamesByUniqueIdsTx(db, [modelId]).get(modelId) ?? null
  }

  private getActiveRowWithModelNameById(id: string, db: Pick<DbType, 'select'> = this.db): AssistantRowWithModelName {
    const [row] = db
      .select()
      .from(assistantTable)
      .where(and(eq(assistantTable.id, id), isNull(assistantTable.deletedAt)))
      .limit(1)
      .all()

    if (!row) {
      throw DataApiErrorFactory.notFound('Assistant', id)
    }

    return {
      assistant: row,
      modelName: this.getModelNameById(db, row.modelId)
    }
  }

  /**
   * Resolve the effective `modelId` for a create request.
   * v2 transition: this replaces the legacy pattern where the renderer
   * looked up Redux `state.llm.defaultModel` and pushed a UniqueModelId
   * that was not guaranteed to exist in `user_model`.
   */
  private resolveCreateModelId(tx: Pick<DbType, 'select'>, dtoModelId: string | null | undefined): string | null {
    if (dtoModelId !== undefined) {
      if (dtoModelId && !modelService.existsByIdTx(tx, dtoModelId)) {
        throw DataApiErrorFactory.validation(
          { modelId: [`Model '${dtoModelId}' is unavailable in this edition or not registered in user_model`] },
          `Assistant modelId '${dtoModelId}' is unavailable in this edition or not registered — add the model first or pass null`
        )
      }
      return dtoModelId
    }
    const preferred = application.get('PreferenceService').get('chat.default_model_id') ?? null
    if (!preferred) return null

    if (!modelService.existsByIdTx(tx, preferred)) {
      logger.warn('chat.default_model_id is stale; creating assistant without a bound model', {
        preferred
      })
      return null
    }
    return preferred
  }

  private validateAssistantGroupTx(tx: Pick<DbType, 'select'>, groupId: string | null | undefined): void {
    if (groupId == null) return

    const group = groupService.findByIdTx(tx, groupId)

    if (!group) {
      throw DataApiErrorFactory.validation({
        groupId: [`Assistant group not found: ${groupId}`]
      })
    }

    if (group.entityType !== 'assistant') {
      throw DataApiErrorFactory.validation({
        groupId: [`Assistant group must have entityType 'assistant': ${groupId}`]
      })
    }
  }

  private getRelationIdsByAssistantIds(
    assistantIds: string[],
    db: Pick<DbType, 'select'> = this.db
  ): Map<string, AssistantRelationIds> {
    const relationMap = new Map<string, AssistantRelationIds>()

    if (assistantIds.length === 0) {
      return relationMap
    }

    for (const assistantId of assistantIds) {
      relationMap.set(assistantId, createEmptyRelations())
    }

    const mcpServerRows = db
      .select({ assistantId: assistantMcpServerTable.assistantId, mcpServerId: assistantMcpServerTable.mcpServerId })
      .from(assistantMcpServerTable)
      .where(inArray(assistantMcpServerTable.assistantId, assistantIds))
      .orderBy(asc(assistantMcpServerTable.assistantId), asc(assistantMcpServerTable.createdAt))
      .all()
    const knowledgeBaseRows = db
      .select({
        assistantId: assistantKnowledgeBaseTable.assistantId,
        knowledgeBaseId: assistantKnowledgeBaseTable.knowledgeBaseId
      })
      .from(assistantKnowledgeBaseTable)
      .where(inArray(assistantKnowledgeBaseTable.assistantId, assistantIds))
      .orderBy(asc(assistantKnowledgeBaseTable.assistantId), asc(assistantKnowledgeBaseTable.createdAt))
      .all()

    for (const row of mcpServerRows) {
      relationMap.get(row.assistantId)?.mcpServerIds.push(row.mcpServerId)
    }
    for (const row of knowledgeBaseRows) {
      relationMap.get(row.assistantId)?.knowledgeBaseIds.push(row.knowledgeBaseId)
    }

    return relationMap
  }

  /**
   * Get an assistant by ID.
   * @param options.includeDeleted - If true, also returns soft-deleted assistants (for historical display)
   */
  getById(id: string, options?: { includeDeleted?: boolean }): Assistant {
    const conditions = [eq(assistantTable.id, id)]
    if (!options?.includeDeleted) {
      conditions.push(isNull(assistantTable.deletedAt))
    }
    const [row] = this.db
      .select()
      .from(assistantTable)
      .where(and(...conditions))
      .limit(1)
      .all()
    if (!row) {
      throw DataApiErrorFactory.notFound('Assistant', id)
    }
    const relations = this.getRelationIdsByAssistantIds([id])
    return rowToAssistant(
      row,
      relations.get(id),
      this.getModelNameById(this.db, row.modelId),
      this.getAvatarIds([id]).get(id)
    )
  }

  /** Usage overview of one live Assistant, counting only its own live topics and their messages. */
  getStats(id: string, now = Date.now()): AssistantStats {
    this.getById(id)
    const ownTopics = and(eq(topicTable.assistantId, id), isNull(topicTable.deletedAt))
    // Every topic holds one structural `root` row; only real messages count.
    const liveMessages = and(isNull(messageTable.deletedAt), ne(messageTable.role, 'root'))
    const [topics] = this.db.select({ count: count() }).from(topicTable).where(ownTopics).all()
    const [messages] = this.db
      .select({ count: count() })
      .from(messageTable)
      .innerJoin(topicTable, eq(messageTable.topicId, topicTable.id))
      .where(and(ownTopics, liveMessages))
      .all()
    const recentRows = this.db
      .select({ id: topicTable.id, name: topicTable.name, lastActivityAt: topicTable.lastActivityAt })
      .from(topicTable)
      .where(ownTopics)
      .orderBy(desc(topicTable.lastActivityAt), asc(topicTable.id))
      .limit(RECENT_TOPIC_LIMIT)
      .all()
    const messageCounts = new Map(
      recentRows.length
        ? this.db
            .select({ topicId: messageTable.topicId, count: count() })
            .from(messageTable)
            .where(
              and(
                inArray(
                  messageTable.topicId,
                  recentRows.map((row) => row.id)
                ),
                liveMessages
              )
            )
            .groupBy(messageTable.topicId)
            .all()
            .map((row) => [row.topicId, row.count])
        : []
    )

    return {
      topicCount: topics.count,
      messageCount: messages.count,
      recentTokens: aiUsageRecordService.totalTokens(
        { from: now - STATS_WINDOW_MS, to: now },
        { type: 'assistant', id }
      ),
      recentTopics: recentRows.map((row) => ({
        id: row.id,
        name: row.name,
        lastActivityAt: timestampToISO(row.lastActivityAt),
        messageCount: messageCounts.get(row.id) ?? 0
      }))
    }
  }

  search(query: { q: string; limit: number; updatedAtFrom?: number }): AssistantEntitySearchItem[] {
    const conditions: SQL[] = [isNull(assistantTable.deletedAt)]
    const searchClause = buildSearchPredicate(query.q)
    if (searchClause) conditions.push(searchClause)
    if (query.updatedAtFrom !== undefined) {
      conditions.push(gte(assistantTable.updatedAt, query.updatedAtFrom))
    }

    const rows = this.db
      .select({
        id: assistantTable.id,
        name: assistantTable.name,
        description: assistantTable.description,
        emoji: assistantTable.emoji,
        updatedAt: assistantTable.updatedAt
      })
      .from(assistantTable)
      .where(and(...conditions))
      .orderBy(desc(assistantTable.updatedAt), asc(assistantTable.id))
      .limit(query.limit)
      .all()

    return rows.map((row) => ({
      type: 'assistant',
      id: row.id,
      title: row.name,
      subtitle: row.description || undefined,
      emoji: row.emoji,
      updatedAt: timestampToISO(row.updatedAt),
      target: { assistantId: row.id }
    }))
  }

  /**
   * List assistants with optional filters.
   *
   * Filter composition:
   * - `id` / `search` / `groupId` AND together (group-scoped text search).
   * - `search` runs LIKE %kw% against `name` OR `description` (case-insensitive
   *   for ASCII, byte-wise substring for CJK — both expected by the UI).
   *   SQLite LIKE wildcards (`%`/`_`) in the raw input are escaped.
   * - `groupId` matches the assistant's single optional group directly.
   *
   * `page` and `limit` are filled by the schema default — no runtime fallback.
   */
  list(query: ListAssistantsQuery): { items: Assistant[]; total: number; page: number } {
    const { page, limit } = query
    const offset = (page - 1) * limit

    const conditions: SQL[] = [
      query.inTrash === true ? isNotNull(assistantTable.deletedAt) : isNull(assistantTable.deletedAt)
    ]
    if (query.ids) conditions.push(inArray(assistantTable.id, query.ids))
    if (query.id !== undefined) {
      conditions.push(eq(assistantTable.id, query.id))
    }
    if (query.search) {
      const pattern = `%${query.search.replace(/[\\%_]/g, '\\$&')}%`
      // `\` escape clause so literal %/_ typed by the user don't act as wildcards.
      const nameMatch = sql`${assistantTable.name} LIKE ${pattern} ESCAPE '\\'`
      const descMatch = sql`${assistantTable.description} LIKE ${pattern} ESCAPE '\\'`
      const searchClause = or(nameMatch, descMatch)
      if (searchClause) conditions.push(searchClause)
    }
    if (query.updatedAtFrom !== undefined) {
      conditions.push(gte(assistantTable.updatedAt, Date.parse(query.updatedAtFrom)))
    }
    if (query.groupId !== undefined) {
      conditions.push(eq(assistantTable.groupId, query.groupId))
    }

    const whereClause = and(...conditions)
    const sortBy = query.sortBy ?? 'orderKey'
    const sortOrder = query.sortOrder ?? (sortBy === 'orderKey' || sortBy === 'name' ? 'asc' : 'desc')
    const orderFn = sortOrder === 'asc' ? asc : desc
    const sortByToColumn = {
      createdAt: assistantTable.createdAt,
      updatedAt: assistantTable.updatedAt,
      name: assistantTable.name,
      orderKey: assistantTable.orderKey
    } as const
    const sortColumn = sortByToColumn[sortBy] ?? assistantTable.orderKey
    const orderByClauses =
      sortBy === 'updatedAt'
        ? [orderFn(sortColumn), asc(assistantTable.id)]
        : [
            sql`CASE WHEN ${pinTable.orderKey} IS NULL THEN 1 ELSE 0 END`,
            asc(pinTable.orderKey),
            orderFn(sortColumn),
            asc(assistantTable.createdAt)
          ]

    // Pin-aware ordering is the default library view: pinned rows first by
    // pin.orderKey, then the requested secondary sort. Freshness queries
    // (`sortBy=updatedAt`) deliberately bypass pins so incremental consumers get
    // strict timestamp ordering.
    const rows = this.db
      .select({ assistant: assistantTable, pinOrderKey: pinTable.orderKey })
      .from(assistantTable)
      .leftJoin(pinTable, and(eq(pinTable.entityType, 'assistant'), eq(pinTable.entityId, assistantTable.id)))
      .where(whereClause)
      .orderBy(...orderByClauses)
      .limit(limit)
      .offset(offset)
      .all()
    const [{ count }] = this.db
      .select({ count: sql<number>`count(*)` })
      .from(assistantTable)
      .where(whereClause)
      .all()

    const assistantIds = rows.map((row) => row.assistant.id)
    const relations = this.getRelationIdsByAssistantIds(assistantIds)
    const modelNames = modelService.getNamesByUniqueIdsTx(
      this.db,
      rows.map((row) => row.assistant.modelId)
    )
    const avatars = this.getAvatarIds(assistantIds)
    const items = rows.map((row) =>
      rowToAssistant(
        row.assistant,
        relations.get(row.assistant.id),
        row.assistant.modelId ? (modelNames.get(row.assistant.modelId) ?? null) : null,
        avatars.get(row.assistant.id)
      )
    )

    return {
      items,
      total: Number(count),
      page
    }
  }

  /**
   * Insert an assistant and its relations inside a caller-owned transaction.
   */
  private createTx(
    tx: DbOrTx,
    dto: CreateAssistantDto,
    position: 'first' | 'last' = 'last'
  ): AssistantRowWithModelName & { mcpArmingDelta: McpArmingDelta | undefined } {
    // Resolve modelId: explicit values strictly validated; omission falls
    // back to `chat.default_model_id` preference (stale → null with a
    // logger.warn).
    const modelId = this.resolveCreateModelId(tx, dto.modelId)
    this.validateAssistantGroupTx(tx, dto.groupId)

    // Split relation fields from columns. Service owns emoji/settings
    // defaults; prompt/description stay omitted when undefined so DB DEFAULTs apply.
    // orderKey is omitted — `insertWithOrderKey` computes the next fractional
    // key from the existing max and injects it before the DB write.
    const { mcpServerIds, knowledgeBaseIds, ...columnDto } = dto
    const insertValues = {
      ...columnDto,
      modelId,
      emoji: dto.emoji ?? '🌟',
      settings: dto.settings ?? DEFAULT_ASSISTANT_SETTINGS
    } satisfies Omit<typeof assistantTable.$inferInsert, 'orderKey'>

    const inserted = insertWithOrderKey(tx, assistantTable, insertValues, {
      pkColumn: assistantTable.id,
      scope: isNull(assistantTable.deletedAt),
      position
    }) as AssistantRow

    const mcpArmingDelta = this.syncRelationsTx(tx, inserted.id, { mcpServerIds, knowledgeBaseIds })

    return { ...this.getActiveRowWithModelNameById(inserted.id, tx), mcpArmingDelta }
  }

  /**
   * Create a new assistant.
   *
   * `mcpServerIds` and `knowledgeBaseIds` land inside the same
   * transaction as the insert — one failed binding rolls the assistant row
   * back so callers never observe a half-written record.
   * @param options.position where the new row lands in the list order; defaults to the end
   */
  create(
    dto: CreateAssistantDto,
    context?: DataApiCallContext,
    options: { position?: 'first' | 'last' } = {}
  ): Assistant {
    this.validateName(dto.name)

    const {
      assistant: row,
      modelName,
      mcpArmingDelta
    } = application.get('DbService').withWriteTx((tx) => this.createTx(tx, dto, options.position))

    this.emitMcpArmingChange(mcpArmingDelta, 'create', context)
    logger.info('Created assistant', { id: row.id, name: row.name })

    return rowToAssistant(
      row,
      {
        mcpServerIds: [...new Set(dto.mcpServerIds ?? [])],
        knowledgeBaseIds: [...new Set(dto.knowledgeBaseIds ?? [])]
      },
      modelName
    )
  }

  duplicate(id: string, dto: DuplicateAssistantDto, context?: DataApiCallContext): Assistant {
    this.validateName(dto.name)

    const {
      assistant: row,
      modelName,
      mcpArmingDelta,
      relations,
      clonedPromptIds
    } = application.get('DbService').withWriteTx((tx) => {
      const { assistant: source } = this.getActiveRowWithModelNameById(id, tx)
      const relations = this.getRelationIdsByAssistantIds([id], tx).get(id) ?? createEmptyRelations()
      const created = this.createTx(tx, {
        name: dto.name,
        prompt: source.prompt,
        emoji: source.emoji,
        description: source.description,
        settings: source.settings,
        modelId: source.modelId as UniqueModelId | null,
        groupId: source.groupId,
        ...relations
      })
      const avatarFileId = this.getAvatarIds([id], tx).get(id)
      if (avatarFileId) this.setAvatarSlotTx(tx, created.assistant.id, avatarFileId)
      const clonedPromptIds = promptService.cloneBindingsForTargetTx(
        tx,
        { type: 'assistant', id },
        { type: 'assistant', id: created.assistant.id }
      )
      return { ...created, relations, clonedPromptIds }
    })

    this.emitMcpArmingChange(mcpArmingDelta, 'duplicate', context)
    logger.info('Duplicated assistant', { id: row.id, sourceId: id })
    if (clonedPromptIds.length > 0) promptService.notifyTargetBindingsChanged()
    return rowToAssistant(row, relations, modelName, this.getAvatarIds([row.id]).get(row.id))
  }

  /**
   * Import one legacy assistant. Exact-name group resolution/creation and the
   * assistant insert share one immediate write transaction, preventing stale
   * renderer snapshots or concurrent imports from creating duplicate groups.
   */
  createFromImport(dto: ImportAssistantDto): Assistant {
    this.validateName(dto.name)
    const { groupName, regularPhrases = [], ...assistantDto } = dto

    const {
      assistant: row,
      modelName,
      importedPromptIds
    } = application.get('DbService').withWriteTx((tx) => {
      const group = groupName ? groupService.findOrCreateByNameTx(tx, 'assistant', groupName) : null
      const created = this.createTx(tx, {
        ...assistantDto,
        ...(group ? { groupId: group.id } : {})
      })
      const importedPromptIds = promptService.createRestrictedForTargetTx(
        tx,
        { type: 'assistant', id: created.assistant.id },
        regularPhrases
      )
      return { ...created, importedPromptIds }
    })

    logger.info('Imported assistant', { id: row.id, name: row.name })
    if (importedPromptIds.length > 0) promptService.notifyTargetBindingsChanged()

    return rowToAssistant(row, createEmptyRelations(), modelName)
  }

  /**
   * Update an existing assistant.
   *
   * Column writes and junction-table syncs (mcpServer / knowledgeBase) all
   * run under one transaction so save-time failures cannot leave the entity
   * desynced from its bindings.
   *
   * **Soft-delete TOCTOU guard**: every write inside the transaction is gated
   * by `isNull(deletedAt)`. If another window soft-deleted the assistant
   * between the entry `getById` and the transaction, we throw `NOT_FOUND` and
   * roll back — the client can never observe a "saved successfully" response
   * on an already-deleted row.
   */
  update(id: string, dto: UpdateAssistantDto, context?: DataApiCallContext): Assistant {
    const current = this.getById(id)

    if (dto.name !== undefined) {
      this.validateName(dto.name)
    }

    // Strip relation fields — these are synced to junction tables, not assistant columns
    const { mcpServerIds, knowledgeBaseIds, settings: settingsPatch, ...columnFields } = dto
    const updates = Object.fromEntries(Object.entries(columnFields).filter(([, v]) => v !== undefined)) as Partial<
      typeof assistantTable.$inferInsert
    >
    if (settingsPatch !== undefined) {
      updates.settings = { ...current.settings, ...settingsPatch }
    }
    const hasColumnUpdates = Object.keys(updates).length > 0
    const hasRelationUpdates = mcpServerIds !== undefined || knowledgeBaseIds !== undefined

    if (!hasColumnUpdates && !hasRelationUpdates) {
      return current
    }

    const nextRelations: AssistantRelationIds = {
      mcpServerIds: [...new Set(mcpServerIds ?? current.mcpServerIds)],
      knowledgeBaseIds: [...new Set(knowledgeBaseIds ?? current.knowledgeBaseIds)]
    }

    const aliveFilter = and(eq(assistantTable.id, id), isNull(assistantTable.deletedAt))

    const { row, modelName, mcpArmingDelta } = application.get('DbService').withWriteTx((tx) => {
      // Pre-validate the new FK target before any write — same reasoning as
      // in `create`. Skipped when the caller is unbinding (null) or leaving
      // the existing modelId untouched (undefined/empty).
      if (dto.modelId && !modelService.existsByIdTx(tx, dto.modelId)) {
        throw DataApiErrorFactory.validation(
          { modelId: [`Model '${dto.modelId}' is unavailable in this edition or not registered in user_model`] },
          `Assistant modelId '${dto.modelId}' is unavailable in this edition or not registered — add the model first or pass null`
        )
      }
      if (dto.groupId !== undefined) {
        this.validateAssistantGroupTx(tx, dto.groupId)
      }
      if (dto.modelId && dto.modelId !== current.modelId) {
        const model = modelService.findByIdTx(tx, dto.modelId)
        const settings = updates.settings ?? current.settings
        if (model) {
          const reasoningEffort = resolveReasoningEffortForModel(model, settings.reasoning_effort) ?? 'default'
          if (reasoningEffort !== settings.reasoning_effort) {
            updates.settings = { ...settings, reasoning_effort: reasoningEffort }
          }
        }
      }

      let next: AssistantRow
      if (hasColumnUpdates) {
        const [updated] = tx.update(assistantTable).set(updates).where(aliveFilter).returning().all()
        if (!updated) {
          throw DataApiErrorFactory.notFound('Assistant', id)
        }
        next = updated
      } else {
        // Relation-only edits still need the same liveness guard,
        // otherwise a concurrent soft-delete would let us write junction rows
        // against a deleted assistant.
        const [existing] = tx.select().from(assistantTable).where(aliveFilter).limit(1).all()
        if (!existing) {
          throw DataApiErrorFactory.notFound('Assistant', id)
        }
        next = existing
      }

      if (dto.emoji !== undefined) this.clearAvatarSlotTx(tx, id)

      // Sync junction table rows if relation fields are provided
      const mcpArmingDelta = this.syncRelationsTx(tx, id, { mcpServerIds, knowledgeBaseIds })

      const nextModelName =
        dto.modelId !== undefined && dto.modelId !== current.modelId
          ? this.getModelNameById(tx, next.modelId)
          : current.modelName

      return { row: next, modelName: nextModelName, mcpArmingDelta }
    })

    this.emitMcpArmingChange(mcpArmingDelta, 'update', context)

    const changes = Object.keys(dto)
    if (dto.mcpServerIds !== undefined) {
      logger.info('Updated assistant', {
        id,
        changes,
        source: context?.source ?? 'unknown',
        actor: context?.actor ?? { kind: 'unknown' },
        operationId: context?.operationId ?? null,
        requestId: context?.requestId ?? null,
        retryAttempt: context?.retryAttempt ?? null,
        requestedMcpServerIdCount: dto.mcpServerIds.length,
        requestedMcpServerIds: dto.mcpServerIds.map((id) => (id.length > 64 ? id.slice(0, 64) : id)).slice(0, 20),
        ...(dto.mcpServerIds.length > 20 ? { requestedMcpServerIdsTruncated: true } : {})
      })
    } else {
      logger.info('Updated assistant', { id, changes })
    }
    this.notifyReadModelChange([id], 'projection')

    return rowToAssistant(row, nextRelations, modelName, this.getAvatarIds([id]).get(id))
  }

  private emitMcpArmingChange(
    delta: McpArmingDelta | undefined,
    reason: 'create' | 'duplicate' | 'update',
    context?: DataApiCallContext
  ): void {
    if (delta && delta.addedIds.length + delta.removedIds.length > 0) {
      logger.info('MCP arming changed', {
        event: 'assistant.mcp-arming.changed',
        ...delta,
        beforeIds: delta.beforeIds.map((id) => (id.length > 64 ? id.slice(0, 64) : id)).slice(0, 20),
        beforeIdsCount: delta.beforeIds.length,
        ...(delta.beforeIds.length > 20 ? { beforeIdsTruncated: true } : {}),
        afterIds: delta.afterIds.map((id) => (id.length > 64 ? id.slice(0, 64) : id)).slice(0, 20),
        afterIdsCount: delta.afterIds.length,
        ...(delta.afterIds.length > 20 ? { afterIdsTruncated: true } : {}),
        addedIds: delta.addedIds.map((id) => (id.length > 64 ? id.slice(0, 64) : id)).slice(0, 20),
        addedIdsCount: delta.addedIds.length,
        ...(delta.addedIds.length > 20 ? { addedIdsTruncated: true } : {}),
        removedIds: delta.removedIds.map((id) => (id.length > 64 ? id.slice(0, 64) : id)).slice(0, 20),
        removedIdsCount: delta.removedIds.length,
        ...(delta.removedIds.length > 20 ? { removedIdsTruncated: true } : {}),
        reason,
        source: context?.source ?? 'unknown',
        actor: context?.actor ?? { kind: 'unknown' },
        operationId: context?.operationId ?? null,
        requestId: context?.requestId ?? null
      })
    }
  }

  /** Move a single assistant within the active (non-deleted) assistant list. */
  reorder(id: string, anchor: OrderRequest): void {
    try {
      application.get('DbService').withWriteTx((tx) => {
        applyMoves(tx, assistantTable, [{ id, anchor }], {
          pkColumn: assistantTable.id,
          scope: isNull(assistantTable.deletedAt)
        })
      })
    } catch (error) {
      rethrowAssistantOrderError(error)
    }
  }

  /** Apply multiple assistant moves atomically within the active assistant list. */
  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return

    try {
      application.get('DbService').withWriteTx((tx) => {
        applyMoves(tx, assistantTable, moves, {
          pkColumn: assistantTable.id,
          scope: isNull(assistantTable.deletedAt)
        })
      })
    } catch (error) {
      rethrowAssistantOrderError(error)
    }
  }

  /** Archive by default; active permanent deletion must explicitly select the active state. */
  delete(
    id: string,
    options: { deleteTopics?: boolean; permanent?: boolean; targetState?: 'active' | 'trashed' } = {}
  ): { deleted: boolean; deletedTopicIds?: string[] } {
    const shouldDeleteTopics =
      options.deleteTopics === true && (options.permanent !== true || options.targetState === 'active')
    const { deleted, deletedTopicIds, projectedTopicIds } = application.get('DbService').withWriteTx((tx) => {
      const predicate =
        options.permanent === true && options.targetState !== 'active'
          ? and(eq(assistantTable.id, id), isNotNull(assistantTable.deletedAt))
          : and(eq(assistantTable.id, id), isNull(assistantTable.deletedAt))
      const [existing] = tx.select({ id: assistantTable.id }).from(assistantTable).where(predicate).limit(1).all()
      if (!existing) throw DataApiErrorFactory.notFound('Assistant', id)

      if (options.permanent === true) {
        const deletedTopicIds = shouldDeleteTopics
          ? topicService.deleteByAssistantIdTx(tx, id, { validateAssistant: false, permanent: true })
          : undefined
        const projectedTopicIds = topicService.listIdsByAssistantTx(tx, id)
        return {
          deleted: this.permanentlyDeleteTx(tx, id),
          deletedTopicIds,
          projectedTopicIds
        }
      }

      const deletedAt = Date.now()
      const deletedTopicIds = shouldDeleteTopics
        ? topicService.deleteByAssistantIdTx(tx, id, { validateAssistant: false, deletedAt })
        : undefined

      return {
        deleted: this.deleteTx(tx, id, { deletedAt }),
        deletedTopicIds,
        projectedTopicIds: undefined
      }
    })

    if (!deleted) {
      throw DataApiErrorFactory.notFound('Assistant', id)
    }
    if (options.permanent === true) {
      topicService.notifyReadModelChange(projectedTopicIds ?? [], 'projection')
    }
    topicService.notifyReadModelChange(deletedTopicIds ?? [], 'membership', { deleted: true })
    this.notifyReadModelChange([id], 'membership')
    pinService.notifyPurged()

    logger.info(options.permanent === true ? 'Permanently deleted assistant' : 'Moved assistant to Recycle Bin', {
      id,
      deleteTopics: shouldDeleteTopics
    })
    promptService.notifyTargetBindingsChanged()
    return { deleted, deletedTopicIds }
  }

  deleteTx(tx: DbOrTx, id: string, options: { deletedAt?: number } = {}): boolean {
    const [row] = tx
      .update(assistantTable)
      .set({
        deletedAt: options.deletedAt ?? Date.now(),
        groupId: null
      })
      .where(and(eq(assistantTable.id, id), isNull(assistantTable.deletedAt)))
      .returning({ id: assistantTable.id })
      .all()

    if (!row) return false

    pinService.purgeForEntityTx(tx, 'assistant', id)
    promptService.purgeForTargetTx(tx, 'assistant', id)

    return true
  }

  private permanentlyDeleteTx(tx: DbOrTx, id: string): boolean {
    const [row] = tx.delete(assistantTable).where(eq(assistantTable.id, id)).returning({ id: assistantTable.id }).all()
    if (!row) return false
    pinService.purgeForEntityTx(tx, 'assistant', id)
    pluginStorageService.purgeForEntityTx(tx, 'assistant', id)
    promptService.purgeForTargetTx(tx, 'assistant', id)
    return true
  }

  /** Restore one trashed assistant. Related topics remain independently restorable. */
  restore(id: string): Assistant {
    const [row] = application
      .get('DbService')
      .getDb()
      .update(assistantTable)
      .set({ deletedAt: null })
      .where(and(eq(assistantTable.id, id), isNotNull(assistantTable.deletedAt)))
      .returning()
      .all()
    if (!row) throw DataApiErrorFactory.notFound('Assistant', id)

    this.notifyReadModelChange([id], 'membership')
    logger.info('Restored assistant', { id })
    const relations = this.getRelationIdsByAssistantIds([id])
    return rowToAssistant(
      row,
      relations.get(id),
      this.getModelNameById(this.db, row.modelId),
      this.getAvatarIds([id]).get(id)
    )
  }

  /** Hard-delete trashed assistants older than the retention cutoff. */
  purgeExpiredTx(tx: DbOrTx, cutoffMs: number, limit: number): string[] {
    const rows = tx
      .select({ id: assistantTable.id })
      .from(assistantTable)
      .where(and(isNotNull(assistantTable.deletedAt), lt(assistantTable.deletedAt, cutoffMs)))
      .limit(limit)
      .all()
    const ids = rows.map((row) => row.id)
    if (ids.length === 0) return ids

    pinService.purgeForEntitiesTx(tx, 'assistant', ids)
    pluginStorageService.purgeForEntitiesTx(tx, 'assistant', ids)
    // Rows moved to the Recycle Bin before this release were soft-deleted without a binding purge.
    promptService.purgeForTargetsTx(tx, 'assistant', ids)
    tx.delete(assistantTable).where(inArray(assistantTable.id, ids)).run()
    return ids
  }

  /**
   * Sync junction table rows for an assistant.
   * If an array is provided, it replaces all existing rows (delete + insert).
   * If undefined, the existing rows are left unchanged.
   * Runs within the caller's transaction for atomicity.
   */
  private syncRelationsTx(
    tx: Pick<DbType, 'delete' | 'insert' | 'select'>,
    assistantId: string,
    dto: { mcpServerIds?: string[]; knowledgeBaseIds?: string[] }
  ): McpArmingDelta | undefined {
    let mcpArmingDelta: McpArmingDelta | undefined
    if (dto.mcpServerIds !== undefined) {
      const existing = tx
        .select({ mcpServerId: assistantMcpServerTable.mcpServerId })
        .from(assistantMcpServerTable)
        .where(eq(assistantMcpServerTable.assistantId, assistantId))
        .all()
      const existingIds = new Set(existing.map((r) => r.mcpServerId))
      const desiredIds = new Set(dto.mcpServerIds)

      const removeIds = existing.filter((r) => !desiredIds.has(r.mcpServerId)).map((r) => r.mcpServerId)
      const toAdd = [...desiredIds].filter((id) => !existingIds.has(id))

      if (removeIds.length + toAdd.length > 0) {
        mcpArmingDelta = {
          assistantId,
          beforeIds: [...existingIds].sort(),
          afterIds: [...desiredIds].sort(),
          addedIds: [...toAdd].sort(),
          removedIds: [...removeIds].sort()
        }
      }

      if (removeIds.length > 0) {
        tx.delete(assistantMcpServerTable)
          .where(
            and(
              eq(assistantMcpServerTable.assistantId, assistantId),
              inArray(assistantMcpServerTable.mcpServerId, removeIds)
            )
          )
          .run()
      }
      if (toAdd.length > 0) {
        tx.insert(assistantMcpServerTable)
          .values(toAdd.map((mcpServerId) => ({ assistantId, mcpServerId })))
          .run()
      }
    }

    if (dto.knowledgeBaseIds !== undefined) {
      const existing = tx
        .select({ knowledgeBaseId: assistantKnowledgeBaseTable.knowledgeBaseId })
        .from(assistantKnowledgeBaseTable)
        .where(eq(assistantKnowledgeBaseTable.assistantId, assistantId))
        .all()
      const existingIds = new Set(existing.map((r) => r.knowledgeBaseId))
      const desiredIds = new Set(dto.knowledgeBaseIds)

      const removeIds = existing.filter((r) => !desiredIds.has(r.knowledgeBaseId)).map((r) => r.knowledgeBaseId)
      const toAdd = [...desiredIds].filter((id) => !existingIds.has(id))

      if (removeIds.length > 0) {
        tx.delete(assistantKnowledgeBaseTable)
          .where(
            and(
              eq(assistantKnowledgeBaseTable.assistantId, assistantId),
              inArray(assistantKnowledgeBaseTable.knowledgeBaseId, removeIds)
            )
          )
          .run()
      }
      if (toAdd.length > 0) {
        tx.insert(assistantKnowledgeBaseTable)
          .values(toAdd.map((knowledgeBaseId) => ({ assistantId, knowledgeBaseId })))
          .run()
      }
    }
    return mcpArmingDelta
  }

  private validateName(name: string): void {
    if (!name?.trim()) {
      throw DataApiErrorFactory.validation({ name: ['Name is required'] })
    }
  }
}

export const assistantDataService = new AssistantDataService()
registerDataService('AssistantService', assistantDataService)

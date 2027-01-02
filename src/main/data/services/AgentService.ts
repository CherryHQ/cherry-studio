import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, or, type SQL, sql } from 'drizzle-orm'
import { isEqual } from 'es-toolkit/compat'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { type AgentRow, agentTable as agentsTable, type InsertAgentRow } from '@data/db/schemas/agent'
import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentKnowledgeBaseTable, agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { agentAvatarFileRefTable } from '@data/db/schemas/fileRelations'
import { jobTable } from '@data/db/schemas/job'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { pinTable } from '@data/db/schemas/pin'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import {
  cancelPendingDefinitionImport,
  discardPendingPromptBindingImports,
  definitionCollisionToken,
  enqueueSyncRecord,
  getSyncDefinitionLocalId,
  getSyncDefinitionWireId,
  getSyncModelLocalId,
  getSyncModelWireId,
  isSyncEntityTracked,
  type PreferenceSyncState,
  readPreferenceSyncState,
  type SyncAgent,
  syncAgent,
  writePreferenceSyncState
} from '@data/preferenceSyncState'
import { agentChannelService } from '@data/services/AgentChannelService'
import {
  agentProviderService,
  type LocalAgentBindingPatch,
  type LocalAgentProviderPrecondition
} from '@data/services/AgentProviderService'
import { type ArchivedSystemWorkspacesHook, agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService } from '@data/services/AgentTaskService'
import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import type { BuiltinAgentDefaults } from '@data/services/builtinAgentDefaults'
import { getDataService } from '@data/services/dataServiceRegistry'
import { modelService } from '@data/services/ModelService'
import { pinService } from '@data/services/PinService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { promptService } from '@data/services/PromptService'
import { applyMoves, insertWithOrderKey } from '@data/services/utils/orderKey'
import { nullsToUndefined, timestampToISO } from '@data/services/utils/rowMappers'
import { clearSingleFileRefTx, insertSingleFileRefTx } from '@data/services/utils/singleFileRef'
import { loggerService } from '@logger'
import { Emitter, type Event } from '@main/core/lifecycle'
import { t } from '@main/i18n'
import { isAgentModelSelectable } from '@shared/ai/agentRuntimeCapabilities'
import { BUILTIN_AGENT_ROLE, type BuiltinAgentRole, CHERRY_SUPPORT_AGENT_ID } from '@shared/ai/builtinAgent'
import { type LocalAgentLaunchSettings, type LocalAgentRuntime } from '@shared/ai/localAgent'
import { supportsManagedDeepSeekHarnessGateway } from '@shared/ai/localAgentModel'
import { resolveReasoningEffortForModel } from '@shared/ai/reasoning'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import { type AgentChannelDraft, isQrLoginChannel } from '@shared/data/api/schemas/agentChannels'
import {
  AGENT_MUTABLE_FIELDS,
  type AgentBase,
  type AgentConfiguration,
  type AgentEntity,
  type AgentStats,
  type CreateLocalAgentBindingDto,
  sanitizeAgentConfiguration,
  type UpdateAgentDto
} from '@shared/data/api/schemas/agents'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { EntitySearchItem } from '@shared/data/api/schemas/search'
import type { DataApiDataChangeEffect, ListOptions } from '@shared/data/api/types'
import type { AgentType } from '@shared/data/types/agent'
import { supportsHistoryImport } from '@shared/data/types/conversationImport'
import type { FileEntryId } from '@shared/data/types/file'
import type { UniqueModelId } from '@shared/data/types/model'
import type {
  DefinitionSyncReview,
  DefinitionSyncReviewChanges,
  DefinitionSyncReviewVersion
} from '@shared/ipc/schemas/definitionSyncReview'
import { isGatewayRoutableModel } from '@shared/utils/model'

const logger = loggerService.withContext('AgentService')

export interface AgentUpdatedEvent {
  agentId: string
  updates: UpdateAgentDto
  agent: AgentEntity
  taskScheduleIds?: string[]
}

export interface AgentCatalogChangedEvent {
  readonly kind: 'membership' | 'projection'
  readonly agentIds: readonly string[]
}

export interface AgentPurgeImpact {
  readonly purgedIds: readonly string[]
  readonly affectedSessionIds: readonly string[]
  readonly affectedChannelIds: readonly string[]
}

export type AgentLifecycleState = 'active' | 'trashed' | 'missing'

type AgentEntitySearchItem = Extract<EntitySearchItem, { type: 'agent' }>
type AgentRelationField = 'mcps' | 'knowledgeBaseIds'
type AgentCreateInput = Omit<AgentBase, 'model'> & {
  model: UniqueModelId | null
  type: AgentType
  skillIds?: string[]
  channels?: AgentChannelDraft[]
  localRuntime?: CreateLocalAgentBindingDto & { encryptedEnv?: string | null }
}

interface EnsureBuiltinAgentInput extends BuiltinAgentDefaults {
  builtinRole: BuiltinAgentRole
  preferredModelId: UniqueModelId | null
}

export interface EnsureBuiltinAgentResult {
  agent: AgentEntity
  created: boolean
}

/** Restoring this built-in Agent would leave its role with two active Agents. */
export class BuiltinAgentAlreadyActiveError extends Error {
  constructor(readonly activeAgentId: string) {
    super(`Another Agent with this built-in role is already active: ${activeAgentId}`)
    this.name = 'BuiltinAgentAlreadyActiveError'
  }
}

function getAgentDescription(id: string, description: string, configuration: unknown): string {
  if (description) return description
  if (typeof configuration === 'object' && configuration !== null) {
    const builtinRole = (configuration as { builtin_role?: unknown }).builtin_role
    if (builtinRole === BUILTIN_AGENT_ROLE.ASSISTANT) {
      return t('agent.builtin.cherry_assistant.description')
    }
    if (id === CHERRY_SUPPORT_AGENT_ID && builtinRole === BUILTIN_AGENT_ROLE.SUPPORT) {
      return t('agent.builtin.cherry_support.description')
    }
    if (builtinRole === BUILTIN_AGENT_ROLE.DOCTOR) {
      return t('agent.builtin.cherry_doctor.description')
    }
  }
  return ''
}

/** The doctor Agent only ever runs inside the System Doctor; it has no place in the Agents page. */
const notDoctorAgent: SQL = sql`coalesce(json_extract(${agentsTable.configuration}, '$.builtin_role'), '') <> ${BUILTIN_AGENT_ROLE.DOCTOR}`

/** Support also requires its reserved ID, so a legacy marker on another Agent never matches. */
function builtinRolePredicate(builtinRole: string): SQL {
  const roleMatch = sql`json_extract(${agentsTable.configuration}, '$.builtin_role') = ${builtinRole}`
  return builtinRole === BUILTIN_AGENT_ROLE.SUPPORT
    ? and(eq(agentsTable.id, CHERRY_SUPPORT_AGENT_ID), roleMatch)!
    : roleMatch
}

function buildAgentSearchPredicate(search: string): SQL {
  const pattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`
  const nameMatch = sql`${agentsTable.name} LIKE ${pattern} ESCAPE '\\'`
  const descriptionMatch = sql`${agentsTable.description} LIKE ${pattern} ESCAPE '\\'`
  // The builtin description is an i18n-owned fallback when the database value is blank, so include
  // its localized main-process fallback in SQL rather than limiting search to a renderer page.
  const assistantDescriptionMatch = sql`${agentsTable.description} = '' AND json_extract(${agentsTable.configuration}, '$.builtin_role') = ${BUILTIN_AGENT_ROLE.ASSISTANT} AND ${t('agent.builtin.cherry_assistant.description')} LIKE ${pattern} ESCAPE '\\'`
  const supportDescriptionMatch = sql`${agentsTable.id} = ${CHERRY_SUPPORT_AGENT_ID} AND ${agentsTable.description} = '' AND json_extract(${agentsTable.configuration}, '$.builtin_role') = ${BUILTIN_AGENT_ROLE.SUPPORT} AND ${t('agent.builtin.cherry_support.description')} LIKE ${pattern} ESCAPE '\\'`
  const doctorDescriptionMatch = sql`${agentsTable.description} = '' AND json_extract(${agentsTable.configuration}, '$.builtin_role') = ${BUILTIN_AGENT_ROLE.DOCTOR} AND ${t('agent.builtin.cherry_doctor.description')} LIKE ${pattern} ESCAPE '\\'`
  return or(nameMatch, descriptionMatch, assistantDescriptionMatch, supportDescriptionMatch, doctorDescriptionMatch)!
}

/**
 * `builtin_role` is a capability identity, not user data. Support additionally requires its
 * reserved ID, so historical configuration cannot grant an ordinary Agent system capabilities.
 * Only internal seeding (`createAgentTx`) may write the role; public DataApi cannot forge it.
 */
function getBuiltinRole(configuration: unknown): unknown {
  if (!configuration || typeof configuration !== 'object') return undefined
  return (configuration as { builtin_role?: unknown }).builtin_role
}

function removeUntrustedSupportRole(id: string, configuration: unknown): Record<string, unknown> {
  const next =
    configuration && typeof configuration === 'object' && !Array.isArray(configuration)
      ? { ...(configuration as Record<string, unknown>) }
      : {}
  if (id === CHERRY_SUPPORT_AGENT_ID || getBuiltinRole(configuration) !== BUILTIN_AGENT_ROLE.SUPPORT) {
    return next
  }
  delete next.builtin_role
  return next
}

/**
 * Apply the public first-level configuration PATCH to the persisted JSON.
 *
 * `prompt_overrides` merges per block; other objects replace as a whole.
 * `builtin_role` remains owned by Main and is validated separately.
 */
function applyAgentConfigurationPatch(
  persisted: unknown,
  patch: UpdateAgentDto['configuration']
): Record<string, unknown> {
  const next =
    persisted && typeof persisted === 'object' && !Array.isArray(persisted)
      ? { ...(persisted as Record<string, unknown>) }
      : {}

  for (const [key, value] of Object.entries(patch ?? {})) {
    if (key === 'builtin_role' || key === 'localRuntime' || key === 'local_profile') continue
    if (key === 'prompt_overrides' && value !== undefined) {
      const overrides = { ...(next.prompt_overrides as Record<string, string> | undefined) }
      for (const [block, text] of Object.entries(value as Record<string, string | null>)) {
        if (text === null) delete overrides[block]
        else overrides[block] = text
      }
      if (Object.keys(overrides).length) next.prompt_overrides = overrides
      else delete next.prompt_overrides
    } else if (value === undefined) {
      delete next[key]
    } else {
      next[key] = value
    }
  }

  return next
}

function parseConfiguration(raw: unknown, agentId: string): AgentConfiguration | undefined {
  const { data, invalidKeys } = sanitizeAgentConfiguration(raw)
  if (invalidKeys.length > 0) {
    logger.warn('Agent configuration drift detected; dropping invalid keys', { invalidKeys })
  }
  if (agentId !== CHERRY_SUPPORT_AGENT_ID && data?.builtin_role === BUILTIN_AGENT_ROLE.SUPPORT) {
    delete data.builtin_role
  }
  return data
}

function getAgentAvatar(configuration: unknown): string | undefined {
  if (!configuration || typeof configuration !== 'object') return undefined
  const avatar = (configuration as { avatar?: unknown }).avatar
  return typeof avatar === 'string' ? avatar : undefined
}

function rowToAgent(
  row: AgentRow,
  modelName: string | null = null,
  mcps: string[],
  knowledgeBaseIds: string[],
  avatarFileId?: FileEntryId,
  localRuntime?: LocalAgentRuntime
): AgentEntity {
  const clean = nullsToUndefined(row)
  return {
    ...clean,
    ...(avatarFileId ? { avatarFileId, avatarSrc: application.get('FileManager').getUrl(avatarFileId) } : {}),
    mcps,
    knowledgeBaseIds,
    type: (row.type === 'cherry-claw' ? 'claude-code' : row.type) as AgentType,
    model: (clean.model ?? null) as UniqueModelId | null,
    planModel: clean.planModel as UniqueModelId | undefined,
    smallModel: clean.smallModel as UniqueModelId | undefined,
    configuration: parseConfiguration(row.configuration, row.id),
    ...(localRuntime && { localRuntime }),
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt),
    deletedAt: row.deletedAt != null ? timestampToISO(row.deletedAt) : undefined,
    modelName
  }
}

/**
 * Fetch mcps for a set of agent IDs from the junction table.
 * Returns a Map<agentId, string[]>.
 * Accepts both a database instance and a transaction (DbOrTx).
 */
function fetchMcpsForAgents(tx: DbOrTx, agentIds: string[]): Map<string, string[]> {
  if (agentIds.length === 0) return new Map()
  const rows = tx
    .select({ agentId: agentMcpServerTable.agentId, mcpServerId: agentMcpServerTable.mcpServerId })
    .from(agentMcpServerTable)
    .where(inArray(agentMcpServerTable.agentId, agentIds))
    .orderBy(asc(agentMcpServerTable.agentId), asc(agentMcpServerTable.createdAt))
    .all()
  const map = new Map<string, string[]>()
  for (const row of rows) {
    const list = map.get(row.agentId)
    if (list) {
      list.push(row.mcpServerId)
    } else {
      map.set(row.agentId, [row.mcpServerId])
    }
  }
  return map
}

/**
 * Fetch knowledgeBaseIds for a set of agent IDs from the junction table.
 * Returns a Map<agentId, string[]> with deterministic reads; callers treat the IDs as a set.
 * Accepts both a database instance and a transaction (DbOrTx).
 */
function fetchKnowledgeBasesForAgents(tx: DbOrTx, agentIds: string[]): Map<string, string[]> {
  if (agentIds.length === 0) return new Map()
  const rows = tx
    .select({ agentId: agentKnowledgeBaseTable.agentId, knowledgeBaseId: agentKnowledgeBaseTable.knowledgeBaseId })
    .from(agentKnowledgeBaseTable)
    .where(inArray(agentKnowledgeBaseTable.agentId, agentIds))
    .orderBy(
      asc(agentKnowledgeBaseTable.agentId),
      asc(agentKnowledgeBaseTable.createdAt),
      asc(agentKnowledgeBaseTable.knowledgeBaseId)
    )
    .all()
  const map = new Map<string, string[]>()
  for (const row of rows) {
    const list = map.get(row.agentId)
    if (list) {
      list.push(row.knowledgeBaseId)
    } else {
      map.set(row.agentId, [row.knowledgeBaseId])
    }
  }
  return map
}

const STATS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

type AgentUpdatePrecondition = {
  updatedAt: string
  mcpServerIds: readonly string[]
  knowledgeBaseIds: readonly string[]
  skillIds: readonly string[]
  reasoningEffort?: string
}

function sameIds(current: readonly string[], expected: readonly string[]): boolean {
  return current.length === expected.length && current.every((id) => expected.includes(id))
}

export class AgentService {
  private readonly _onAgentUpdated = new Emitter<AgentUpdatedEvent>()
  readonly onAgentUpdated: Event<AgentUpdatedEvent> = this._onAgentUpdated.event
  private readonly _onCatalogChanged = new Emitter<AgentCatalogChangedEvent>()
  readonly onCatalogChanged: Event<AgentCatalogChangedEvent> = this._onCatalogChanged.event
  private syncBinding?: string

  bindAgentSync(binding: string): () => void {
    if (this.syncBinding) throw new Error('Agent sync is already bound')
    this.syncBinding = binding
    return () => {
      this.syncBinding = undefined
    }
  }

  getAgentSyncReview(id: string): DefinitionSyncReview | null {
    if (!this.syncBinding) return null
    const db = application.get('DbService').getDb()
    const agent = db.select().from(agentsTable).where(eq(agentsTable.id, id)).get()
    return agent ? this.getAgentSyncReviewTx(db, agent) : null
  }

  private getAgentSyncReviewTx(tx: DbOrTx, agent: AgentRow): DefinitionSyncReview | null {
    if (!this.syncBinding || agent.deletedAt !== null || getBuiltinRole(agent.configuration) !== undefined) return null
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const wireId = getSyncDefinitionWireId(state, 'agent', agent.id)
    if (!wireId) return null
    const key = `agent/${wireId}` as const
    const definition = state.agentDefinitions[key]
    const revision = state.revisions[key]
    if (!definition || !revision) return null
    if (definition.status === 'blocked')
      return {
        revision,
        updatedAt: agent.updatedAt,
        identityConflict: {
          local: { name: agent.name, instructions: agent.instructions },
          remote: { name: definition.value.name, instructions: definition.value.instructions },
          keepBothToken: definitionCollisionToken(state, key, agent.updatedAt)
        }
      }
    if (definition.status !== 'linked' || state.conflicts[key] || definition.value.type !== agent.type) return null

    const { instructions, model, type } = definition.value
    let reviewModel: { id: NonNullable<typeof model>; available: boolean } | undefined
    const localModelId = model ? getSyncModelLocalId(state, model) : null
    if (model && localModelId && localModelId !== agent.model) {
      const configured = modelService.getConfiguredSyncModelTx(tx, model, state)
      reviewModel = {
        id: localModelId,
        available: Boolean(configured && isAgentModelSelectable(type, configured.model, configured.provider))
      }
    }
    if (instructions === agent.instructions && !reviewModel) return null
    return {
      revision,
      updatedAt: agent.updatedAt,
      instructions: instructions !== agent.instructions ? instructions : undefined,
      model: reviewModel
    }
  }

  keepBothAgentDefinitionsTx(tx: DbOrTx, state: PreferenceSyncState, id: string, token: string): string {
    const key = `agent/${id}` as const
    const definition = state.agentDefinitions[key]
    const row = tx
      .select()
      .from(agentsTable)
      .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))
      .get()
    const currentToken = row && definitionCollisionToken(state, key, row.updatedAt)
    if (
      !row ||
      !currentToken ||
      currentToken !== token ||
      definition?.status !== 'blocked' ||
      id === CHERRY_SUPPORT_AGENT_ID ||
      getBuiltinRole(row.configuration) !== undefined
    )
      throw DataApiErrorFactory.conflict('The reviewed agent definition has changed', 'Agent')

    const { name, description, type } = definition.value
    const localId = uuidv4()
    this.createAgentTx(tx, localId, { id: localId, type, name, description, instructions: '' }, 'first')
    state.definitionAliases[key] = localId
    definition.status = 'linked'
    return localId
  }

  applyAgentSyncReview(
    id: string,
    version: DefinitionSyncReviewVersion,
    changes: DefinitionSyncReviewChanges
  ): AgentEntity | null {
    return this.updateAgent(id, changes, { expectedSyncReview: version })
  }

  private enqueueAgentSyncTx(tx: DbOrTx, row: AgentRow, updates?: Partial<AgentRow>): void {
    if (
      !this.syncBinding ||
      (row.type !== 'claude-code' && row.type !== 'pi-durable') ||
      row.id === CHERRY_SUPPORT_AGENT_ID ||
      getBuiltinRole(row.configuration) !== undefined
    )
      return
    const state = readPreferenceSyncState(tx, this.syncBinding)
    const wireId = getSyncDefinitionWireId(state, 'agent', row.id)
    if (!wireId) return
    const key = `agent/${wireId}` as const
    const previous = state.agentDefinitions[key]
    if (updates ? !isSyncEntityTracked(previous?.status) : previous !== undefined) return

    // A local edit to the title must not replace a definition waiting for local review.
    const base = previous?.value ?? row
    const selectedModel = updates ? updates.model : row.model
    const model = selectedModel
      ? (getSyncModelWireId(state, selectedModel) ?? previous?.value.model ?? null)
      : selectedModel
    const parsed = syncAgent.safeParse({
      key,
      value: {
        type: base.type,
        name: updates?.name ?? base.name,
        description: updates?.description ?? base.description,
        instructions: updates?.instructions ?? base.instructions,
        model: model === undefined ? base.model : model
      }
    })
    if (!parsed.success || (previous && isEqual(parsed.data.value, previous.value))) return
    state.agentDefinitions[key] = { status: previous?.status ?? 'linked', value: parsed.data.value }
    enqueueSyncRecord(state, parsed.data)
    writePreferenceSyncState(tx, state)
  }

  listAgentImportCandidatesTx(tx: DbOrTx, state: PreferenceSyncState): SyncAgent[] {
    return tx
      .select()
      .from(agentsTable)
      .where(and(isNull(agentsTable.deletedAt), inArray(agentsTable.type, ['claude-code', 'pi-durable'])))
      .all()
      .flatMap(({ id, type, name, description, instructions, model, configuration }) => {
        const wireId = getSyncDefinitionWireId(state, 'agent', id)
        if (!wireId || wireId !== id) return []
        const key = `agent/${id}` as const
        if (
          id === CHERRY_SUPPORT_AGENT_ID ||
          state.agentDefinitions[key] ||
          state.revisions[key] ||
          getBuiltinRole(configuration) !== undefined
        )
          return []
        const parsed = syncAgent.safeParse({
          key,
          value: {
            type,
            name,
            description,
            instructions,
            model: model ? (getSyncModelWireId(state, model) ?? null) : null
          }
        })
        return parsed.success ? [parsed.data] : []
      })
  }

  applyAgentSyncTx(tx: DbOrTx, state: PreferenceSyncState, { key, value }: SyncAgent): string | undefined {
    const wireId = key.slice('agent/'.length)
    const id = getSyncDefinitionLocalId(state, 'agent', wireId)
    const existing = tx.select().from(agentsTable).where(eq(agentsTable.id, id)).get()
    const previous = state.agentDefinitions[key]
    if (
      id === CHERRY_SUPPORT_AGENT_ID ||
      wireId === CHERRY_SUPPORT_AGENT_ID ||
      (existing &&
        (previous?.status !== 'linked' ||
          getSyncDefinitionWireId(state, 'agent', id) !== wireId ||
          existing.type !== value.type ||
          getBuiltinRole(existing.configuration) !== undefined))
    ) {
      state.agentDefinitions[key] = { status: 'blocked', value }
      return
    }
    state.agentDefinitions[key] = { status: previous?.status ?? 'linked', value }
    const { name, description, type } = value
    // A synced definition cannot change the live prompt or grant local execution resources.
    if (!existing) {
      if (previous) return
      this.createAgentTx(tx, id, { id, type, name, description, instructions: '' }, 'first')
    } else {
      if (existing.deletedAt !== null) return
      if (existing.name !== name || existing.description !== description) {
        this.updateAgentTx(tx, id, { name, description, updatedAt: Math.max(Date.now(), existing.updatedAt + 1) })
      }
    }
    return id
  }

  getActiveTypeTx(tx: DbOrTx, agentId: string): AgentType {
    const row = tx
      .select({ type: agentsTable.type })
      .from(agentsTable)
      .where(and(eq(agentsTable.id, agentId), isNull(agentsTable.deletedAt)))
      .get()
    if (!row) throw DataApiErrorFactory.notFound('Agent', agentId)
    return (row.type === 'cherry-claw' ? 'claude-code' : row.type) as AgentType
  }

  assertActiveTx(tx: DbOrTx, agentId: string): void {
    this.getActiveTypeTx(tx, agentId)
  }

  clearAvatarSlotTx(tx: DbOrTx, agentId: string): void {
    clearSingleFileRefTx(tx, agentAvatarFileRefTable, agentId)
    tx.update(agentsTable).set({ updatedAt: Date.now() }).where(eq(agentsTable.id, agentId)).run()
  }

  setAvatarSlotTx(tx: DbOrTx, agentId: string, fileId: FileEntryId): void {
    this.assertActiveTx(tx, agentId)
    this.clearAvatarSlotTx(tx, agentId)
    insertSingleFileRefTx(tx, agentAvatarFileRefTable, agentId, fileId)
  }

  setAvatarEmojiTx(tx: DbOrTx, agentId: string, emoji: string): void {
    this.assertActiveTx(tx, agentId)
    const row = tx
      .select({ configuration: agentsTable.configuration })
      .from(agentsTable)
      .where(eq(agentsTable.id, agentId))
      .get()!
    tx.update(agentsTable)
      .set({ configuration: { ...row.configuration, avatar: emoji } })
      .where(eq(agentsTable.id, agentId))
      .run()
    this.clearAvatarSlotTx(tx, agentId)
  }

  private avatarIds(tx: DbOrTx, ids: string[]): Map<string, FileEntryId> {
    if (!ids.length) return new Map()
    return new Map(
      tx
        .select({ id: agentAvatarFileRefTable.sourceId, fileId: agentAvatarFileRefTable.fileEntryId })
        .from(agentAvatarFileRefTable)
        .where(inArray(agentAvatarFileRefTable.sourceId, ids))
        .all()
        .map((row) => [row.id, row.fileId])
    )
  }

  notifyReadModelChange(agentIds: readonly string[], kind: 'membership' | 'projection'): void {
    if (agentIds.length === 0) return
    const entityIds = [...new Set(agentIds)]
    notifyDataApiDataChange([
      { endpoint: '/agents', kind, entityIds },
      { endpoint: '/agents/:agentId', entityIds }
    ])
    this._onCatalogChanged.fire({ kind, agentIds: entityIds })
  }

  /** Publish the post-commit effects of a retention purge. */
  notifyPurged(impact: AgentPurgeImpact): void {
    if (impact.purgedIds.length === 0) return
    const entityIds = [...new Set(impact.purgedIds)]
    this.notifyReadModelChange(entityIds, 'membership')
    // Prompt bindings deliberately survive trashing and disappear only at retention purge.
    promptService.notifyTargetBindingsChanged()
    agentSessionService.notifyReadModelChange(impact.affectedSessionIds, 'projection')
    if (impact.affectedSessionIds.length > 0) {
      agentSessionService.notifySessionsDeleted(impact.affectedSessionIds, false)
    }
    if (impact.affectedChannelIds.length > 0) {
      const affectedChannelIds = [...new Set(impact.affectedChannelIds)]
      notifyDataApiDataChange([
        { endpoint: '/agent-channels', kind: 'projection', entityIds: affectedChannelIds },
        { endpoint: '/agent-channels/:channelId', entityIds: affectedChannelIds }
      ])
    }
  }

  /**
   * Create primitive for main-process command orchestration. The caller owns
   * non-data side effects and supplies the already-reserved id.
   */
  createAgentWithId(id: string, req: AgentCreateInput, avatarFileId?: FileEntryId): AgentEntity {
    // Reserved capability identity — see getBuiltinRole. Seeding writes via createAgentTx.
    if (getBuiltinRole(req.configuration) !== undefined) {
      throw DataApiErrorFactory.invalidOperation(
        'create agent',
        'configuration.builtin_role is reserved for system agents'
      )
    }
    if (
      req.configuration &&
      Object.prototype.hasOwnProperty.call(req.configuration, 'local_profile') &&
      !(req.type === 'local' && req.configuration.local_profile === true)
    ) {
      throw DataApiErrorFactory.invalidOperation(
        'create agent',
        'configuration.local_profile is only valid as true on local agents'
      )
    }
    const isCustomLocal = req.type === 'local' && req.configuration?.local_profile === true
    const patchedConfiguration = applyAgentConfigurationPatch(undefined, req.configuration)
    const configuration = isCustomLocal ? { ...patchedConfiguration, local_profile: true } : patchedConfiguration
    if (req.type === 'local') {
      if (isCustomLocal && !req.localRuntime?.providerId) {
        throw DataApiErrorFactory.invalidOperation(
          'create local agent',
          'Custom local agents require a providerId and cannot bind generic models'
        )
      }
      if (
        !req.localRuntime ||
        req.planModel ||
        req.smallModel ||
        req.configuration?.scheduler_enabled ||
        req.model !== null
      ) {
        throw DataApiErrorFactory.invalidOperation(
          'create local agent',
          'Local agents own their model and cannot bind generic models'
        )
      }
    } else if (!req.model || req.localRuntime)
      throw DataApiErrorFactory.invalidOperation('create agent', 'A provider model is required')
    const mcps = req.mcps ?? []
    const knowledgeBaseIds = req.knowledgeBaseIds ?? []
    const globalSkillService = getDataService('AgentGlobalSkillService')
    const skillIds = Array.from(new Set(req.skillIds ?? []))

    // Omit undefined fields so DB defaults apply; instructions is required and has no DB default.
    // `insertWithOrderKey` computes the omitted orderKey for the requested position.
    const insertData: Omit<InsertAgentRow, 'orderKey'> = {
      id,
      type: req.type,
      name: req.name || 'New Agent',
      description: req.description,
      instructions: req.instructions ?? '',
      model: req.model,
      planModel: req.planModel,
      smallModel: req.smallModel,
      disabledTools: req.disabledTools,
      configuration
    }

    this.assertSkillsExist(skillIds)
    this.assertKnowledgeBasesExistTx(application.get('DbService').getDb(), knowledgeBaseIds)

    const row = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          getDataService('AgentGlobalSkillService').assertSkillsExistTx(tx, skillIds, 'create agent')
          this.assertKnowledgeBasesExistTx(tx, knowledgeBaseIds)
          const result = this.createAgentTx(tx, id, insertData, 'first')
          if (!result) return null
          const binding =
            req.localRuntime &&
            agentProviderService.setBindingWithCascadeTx(tx, id, req.localRuntime, undefined, { isCustomLocal })
          // Recreating a purged preset can reconnect profiles that still reference its provider.
          const cascadedAgentIds = binding?.cascadedAgentIds ?? []
          if (req.localRuntime) {
            agentProviderService.reconcileDeepSeekHarnessGatewayTx(tx, [id, ...cascadedAgentIds])
          }
          const taskScheduleIds = this.syncLocalSchedulesTx(tx, cascadedAgentIds)
          // Insert junction rows for MCP associations
          if (mcps.length > 0) {
            tx.insert(agentMcpServerTable)
              .values(mcps.map((mcpId) => ({ agentId: id, mcpServerId: mcpId })))
              .run()
          }
          // Insert junction rows for knowledge base associations
          if (knowledgeBaseIds.length > 0) {
            tx.insert(agentKnowledgeBaseTable)
              .values(knowledgeBaseIds.map((knowledgeBaseId) => ({ agentId: id, knowledgeBaseId })))
              .run()
          }
          // Enable the selected global skills for the new agent. DB-only: workspace
          // symlinks don't exist yet (no session/workspace at create time) and get
          // reconciled later by SkillService when a workspace appears.
          for (const skillId of skillIds) {
            globalSkillService.upsertJoinTx(tx, id, skillId, true)
          }
          if (avatarFileId) this.setAvatarSlotTx(tx, id, avatarFileId)
          // A rejected channel throws here and rolls back the Agent with it.
          const channelIds = (req.channels ?? []).map(
            (channel) =>
              agentChannelService.createChannelTx(tx, {
                ...channel,
                agentId: id,
                workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM },
                // QR login needs the Agent to exist, so it runs after create.
                isActive: isQrLoginChannel(channel) ? false : channel.isActive
              }).id
          )
          this.enqueueAgentSyncTx(tx, result.agent)
          return { ...result, channelIds, localRuntime: binding?.runtime, cascadedAgentIds, taskScheduleIds }
        }),
      defaultHandlersFor('Agent', id)
    )
    if (!row) {
      throw DataApiErrorFactory.invalidOperation('create agent', 'insert succeeded but select returned no row')
    }

    const agent = rowToAgent(row.agent, row.modelName || null, mcps, knowledgeBaseIds, avatarFileId, row.localRuntime)
    const effects: DataApiDataChangeEffect[] = [{ endpoint: '/agents', kind: 'membership', entityIds: [id] }]
    if (row.channelIds.length) {
      effects.push(
        { endpoint: '/agent-workspaces', kind: 'membership' },
        { endpoint: '/agent-channels', kind: 'membership', entityIds: row.channelIds }
      )
      for (const channelId of row.channelIds) {
        effects.push({ endpoint: '/agent-channels/:channelId', routeParams: { channelId }, entityIds: [channelId] })
      }
    }
    notifyDataApiDataChange(effects)
    this._onCatalogChanged.fire({ kind: 'membership', agentIds: [id] })
    if (row.cascadedAgentIds.length > 0) {
      this.notifyReadModelChange(row.cascadedAgentIds, 'projection')
      this.notifyAgentUpdate(
        agent,
        { localRuntime: { enabled: row.localRuntime?.enabled } },
        row.cascadedAgentIds,
        row.taskScheduleIds
      )
    }
    return agent
  }

  createAgentTx(
    tx: DbOrTx,
    id: string,
    insertData: Omit<InsertAgentRow, 'orderKey'>,
    position: 'first' | 'last' = 'last'
  ): { agent: AgentRow; modelName: string | null } | null {
    if (getBuiltinRole(insertData.configuration) === BUILTIN_AGENT_ROLE.SUPPORT && id !== CHERRY_SUPPORT_AGENT_ID) {
      throw DataApiErrorFactory.invalidOperation(
        'create built-in Agent',
        'Cherry Support must use its reserved system identity'
      )
    }
    insertWithOrderKey(tx, agentsTable, insertData, { pkColumn: agentsTable.id, position })
    const [agent] = tx.select().from(agentsTable).where(eq(agentsTable.id, id)).limit(1).all()
    if (!agent) return null
    const modelName = agent.model
      ? (modelService.getNamesByUniqueIdsTx(tx, [agent.model]).get(agent.model) ?? null)
      : null
    return { agent, modelName }
  }

  /**
   * Find a built-in Agent by its server-owned capability identity.
   *
   * Seeders use `includeDeleted` so a prior user deletion remains durable, while
   * session commands and add back look only for an active row.
   */
  findBuiltinAgentByRoleTx(
    tx: DbOrTx,
    builtinRole: string,
    options: { includeDeleted?: boolean } = {}
  ): AgentRow | null {
    const roleCondition = builtinRolePredicate(builtinRole)
    const [agent] = tx
      .select()
      .from(agentsTable)
      .where(options.includeDeleted ? roleCondition : and(isNull(agentsTable.deletedAt), roleCondition))
      .limit(1)
      .all()
    return agent ?? null
  }

  findLatestArchivedBuiltinAgentIdTx(tx: DbOrTx, builtinRole: BuiltinAgentRole): string | null {
    const [agent] = tx
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(and(isNotNull(agentsTable.deletedAt), builtinRolePredicate(builtinRole)))
      .orderBy(desc(agentsTable.deletedAt), asc(agentsTable.id))
      .limit(1)
      .all()
    return agent?.id ?? null
  }

  /** Refuse to activate Agent `id` while another Agent with its built-in role is active. */
  assertBuiltinRoleAvailableTx(tx: DbOrTx, id: string): void {
    const [row] = tx
      .select({ configuration: agentsTable.configuration })
      .from(agentsTable)
      .where(eq(agentsTable.id, id))
      .limit(1)
      .all()
    const role = row && getBuiltinRole(removeUntrustedSupportRole(id, row.configuration))
    if (typeof role !== 'string') return
    const active = this.findBuiltinAgentByRoleTx(tx, role)
    if (active && active.id !== id) throw new BuiltinAgentAlreadyActiveError(active.id)
  }

  createBuiltinAgentTx(
    tx: DbOrTx,
    input: BuiltinAgentDefaults & { builtinRole: BuiltinAgentRole },
    model: AgentRow['model']
  ): { agent: AgentRow; modelName: string | null } {
    const agentId = input.builtinRole === BUILTIN_AGENT_ROLE.SUPPORT ? CHERRY_SUPPORT_AGENT_ID : uuidv4()
    const created = this.createAgentTx(tx, agentId, {
      id: agentId,
      type: input.type,
      name: input.name.trim() || 'Built-in Agent',
      description: '',
      instructions: '',
      model,
      disabledTools: input.disabledTools && [...input.disabledTools],
      configuration: { ...input.configuration, builtin_role: input.builtinRole }
    })
    if (!created) {
      throw DataApiErrorFactory.invalidOperation('create built-in Agent', 'insert succeeded but select returned no row')
    }
    return created
  }

  /** Remove legacy Support markers from non-system IDs without changing other Agent data. */
  clearUntrustedBuiltinSupportRolesTx(tx: DbOrTx): void {
    const rows = tx
      .select({ id: agentsTable.id, configuration: agentsTable.configuration })
      .from(agentsTable)
      .where(
        and(
          ne(agentsTable.id, CHERRY_SUPPORT_AGENT_ID),
          sql`json_extract(${agentsTable.configuration}, '$.builtin_role') = ${BUILTIN_AGENT_ROLE.SUPPORT}`
        )
      )
      .all()
    for (const row of rows) {
      tx.update(agentsTable)
        .set({ configuration: removeUntrustedSupportRole(row.id, row.configuration) })
        .where(eq(agentsTable.id, row.id))
        .run()
    }
  }

  /** Claim the reserved Support ID without replacing user-owned fields or relations. */
  claimBuiltinSupportIdentityTx(tx: DbOrTx): AgentRow | null {
    const [existing] = tx.select().from(agentsTable).where(eq(agentsTable.id, CHERRY_SUPPORT_AGENT_ID)).limit(1).all()
    if (!existing) return null

    if (getBuiltinRole(existing.configuration) === BUILTIN_AGENT_ROLE.SUPPORT) {
      return existing
    }
    const configuration =
      existing.configuration && typeof existing.configuration === 'object' && !Array.isArray(existing.configuration)
        ? { ...existing.configuration, builtin_role: BUILTIN_AGENT_ROLE.SUPPORT }
        : { builtin_role: BUILTIN_AGENT_ROLE.SUPPORT }
    tx.update(agentsTable).set({ configuration }).where(eq(agentsTable.id, CHERRY_SUPPORT_AGENT_ID)).run()

    const [claimed] = tx.select().from(agentsTable).where(eq(agentsTable.id, CHERRY_SUPPORT_AGENT_ID)).limit(1).all()
    return claimed ?? null
  }

  /**
   * Return the active built-in Agent or create one inside the caller's transaction.
   *
   * It ignores an archived row, so only a caller that has ruled one out may use it
   * for an Agent that users can delete.
   *
   * The reserved role is injected here, inside the table-owning service, so no
   * renderer or generic Agent create path can forge the built-in identity. The
   * read-before-write transaction makes repeated or concurrent ensure commands
   * converge on one active system Agent.
   */
  ensureBuiltinAgentTx(tx: DbOrTx, input: EnsureBuiltinAgentInput): EnsureBuiltinAgentResult {
    const existing = this.findBuiltinAgentByRoleTx(tx, input.builtinRole)

    if (existing) {
      const mcps = fetchMcpsForAgents(tx, [existing.id]).get(existing.id) ?? []
      const knowledgeBaseIds = fetchKnowledgeBasesForAgents(tx, [existing.id]).get(existing.id) ?? []
      const modelName = existing.model
        ? (modelService.getNamesByUniqueIdsTx(tx, [existing.model]).get(existing.model) ?? null)
        : null
      return {
        agent: rowToAgent(
          existing,
          modelName,
          mcps,
          knowledgeBaseIds,
          this.avatarIds(tx, [existing.id]).get(existing.id)
        ),
        created: false
      }
    }

    const preferredModel = input.preferredModelId ? modelService.findByIdTx(tx, input.preferredModelId) : null
    const model = preferredModel && isGatewayRoutableModel(preferredModel) ? input.preferredModelId : null
    const created = this.createBuiltinAgentTx(tx, input, model)

    return {
      agent: rowToAgent(created.agent, created.modelName, [], []),
      created: true
    }
  }

  /** Publish an Agent creation only after the caller-owned transaction commits. */
  emitAgentCreated(agent: AgentEntity): void {
    notifyDataApiDataChange([{ endpoint: '/agents', kind: 'membership', entityIds: [agent.id] }])
    this._onCatalogChanged.fire({ kind: 'membership', agentIds: [agent.id] })
  }

  /** Return the active built-in Agent or create one from trusted package defaults. */
  ensureBuiltinAgent(input: EnsureBuiltinAgentInput): AgentEntity {
    const result = application.get('DbService').withWriteTx((tx) => this.ensureBuiltinAgentTx(tx, input))

    if (result.created) {
      this.emitAgentCreated(result.agent)
    }
    return result.agent
  }

  private findAgentRow(id: string, options: { includeDeleted?: boolean } = {}): AgentRow | undefined {
    const database = application.get('DbService').getDb()
    const whereClause = options.includeDeleted
      ? eq(agentsTable.id, id)
      : and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt))

    const result = database.select().from(agentsTable).where(whereClause).limit(1).all()

    return result[0]
  }

  /** The Agent's name, including an Agent in the Recycle Bin; null when the row is gone. */
  getNameIncludingDeletedTx(tx: DbOrTx, id: string): string | null {
    const [row] = tx.select({ name: agentsTable.name }).from(agentsTable).where(eq(agentsTable.id, id)).limit(1).all()
    return row?.name ?? null
  }

  getImportTargetTx(tx: DbOrTx, id: string) {
    const row = tx
      .select()
      .from(agentsTable)
      .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))
      .get()
    if (!row || !supportsHistoryImport(row.type)) throw new Error('target_changed')
    return row
  }

  /** Usage overview of one live Agent; null when it does not exist. */
  getStats(id: string, now = Date.now()): AgentStats | null {
    const database = application.get('DbService').getDb()
    if (!this.agentExists(id)) return null
    const since = now - STATS_WINDOW_MS
    const [sessions] = database
      .select({ count: count() })
      .from(agentSessionTable)
      .where(
        and(
          eq(agentSessionTable.agentId, id),
          eq(agentSessionTable.type, 'conversation'),
          isNull(agentSessionTable.deletedAt)
        )
      )
      .all()
    const [taskRuns] = database
      .select({ count: count() })
      .from(jobTable)
      .where(
        and(
          eq(jobTable.type, 'agent.task'),
          sql`json_extract(${jobTable.input}, '$.agentId') = ${id}`,
          gte(jobTable.startedAt, since),
          lte(jobTable.startedAt, now)
        )
      )
      .all()

    return {
      sessionCount: sessions.count,
      recentTaskRunCount: taskRuns.count,
      recentTokens: aiUsageRecordService.totalTokens({ from: since, to: now }, { type: 'agent', id })
    }
  }

  getAgent(id: string): AgentEntity | null {
    const database = application.get('DbService').getDb()
    const [agent] = database
      .select()
      .from(agentsTable)
      .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))
      .limit(1)
      .all()
    if (!agent) return null
    const mcpsMap = fetchMcpsForAgents(database, [id])
    const knowledgeBasesMap = fetchKnowledgeBasesForAgents(database, [id])
    const modelName = agent.model
      ? (modelService.getNamesByUniqueIdsTx(database, [agent.model]).get(agent.model) ?? null)
      : null
    return rowToAgent(
      agent,
      modelName,
      mcpsMap.get(id) ?? [],
      knowledgeBasesMap.get(id) ?? [],
      this.avatarIds(database, [id]).get(id),
      agent.type === 'local' ? agentProviderService.getProjectionsTx(database, [id]).get(id) : undefined
    )
  }

  listAgents(options: ListOptions & { ids?: string[]; builtinRole?: BuiltinAgentRole; inTrash?: boolean } = {}): {
    agents: AgentEntity[]
    total: number
  } {
    const database = application.get('DbService').getDb()

    // AND-compose deletedAt-null + optional server-side search. The localized builtin
    // fallback is part of the predicate, so pagination and full-library search stay authoritative.
    const conditions: SQL[] = [
      options.inTrash === true ? isNotNull(agentsTable.deletedAt) : isNull(agentsTable.deletedAt),
      notDoctorAgent
    ]
    if (options.ids) conditions.push(inArray(agentsTable.id, options.ids))
    if (options.builtinRole) conditions.push(builtinRolePredicate(options.builtinRole))
    if (options.search) {
      conditions.push(buildAgentSearchPredicate(options.search))
    }
    const whereClause = and(...conditions)

    const totalResult = database.select({ count: count() }).from(agentsTable).where(whereClause).all()

    const sortBy = options.sortBy ?? 'orderKey'
    const sortOrder = options.sortOrder ?? (sortBy === 'orderKey' ? 'asc' : 'desc')

    const sortByToColumn: Record<
      string,
      | typeof agentsTable.createdAt
      | typeof agentsTable.name
      | typeof agentsTable.updatedAt
      | typeof agentsTable.orderKey
    > = {
      createdAt: agentsTable.createdAt,
      updatedAt: agentsTable.updatedAt,
      name: agentsTable.name,
      orderKey: agentsTable.orderKey
    }
    const sortField = sortByToColumn[sortBy] ?? agentsTable.createdAt
    const orderFn = sortOrder === 'asc' ? asc : desc
    const orderByClauses =
      sortBy === 'updatedAt'
        ? [orderFn(sortField), orderFn(agentsTable.id)]
        : [
            sql`CASE WHEN ${pinTable.orderKey} IS NULL THEN 1 ELSE 0 END`,
            asc(pinTable.orderKey),
            orderFn(sortField),
            orderFn(agentsTable.id)
          ]

    // Pin-aware ordering (skipped for sortBy=updatedAt): LEFT JOIN with the
    // pin table, push pinned rows to the top (sorted by pin.orderKey ASC),
    // then unpinned rows by the caller-specified sortBy/sortOrder. Default
    // ordering follows agent.orderKey so resource-list group reorders persist
    // across reloads.
    const baseQuery = database
      .select({ agent: agentsTable, pinOrderKey: pinTable.orderKey })
      .from(agentsTable)
      .leftJoin(pinTable, and(eq(pinTable.entityType, 'agent'), eq(pinTable.entityId, agentsTable.id)))
      .where(whereClause)
      .orderBy(...orderByClauses)

    const result =
      options.limit !== undefined
        ? options.offset !== undefined
          ? baseQuery.limit(options.limit).offset(options.offset).all()
          : baseQuery.limit(options.limit).all()
        : baseQuery.all()

    // Batch-fetch mcps + knowledge bases for all returned agents
    const agentIds = result.map((row) => row.agent.id)
    const mcpsMap = fetchMcpsForAgents(database, agentIds)
    const knowledgeBasesMap = fetchKnowledgeBasesForAgents(database, agentIds)
    const modelNames = modelService.getNamesByUniqueIdsTx(
      database,
      result.map((row) => row.agent.model)
    )

    const avatarIds = this.avatarIds(database, agentIds)
    const localRuntimes = agentProviderService.getProjectionsTx(
      database,
      result.filter(({ agent }) => agent.type === 'local').map(({ agent }) => agent.id)
    )
    const agents = result.map((row) =>
      rowToAgent(
        row.agent,
        row.agent.model ? (modelNames.get(row.agent.model) ?? null) : null,
        mcpsMap.get(row.agent.id) ?? [],
        knowledgeBasesMap.get(row.agent.id) ?? [],
        avatarIds.get(row.agent.id),
        localRuntimes.get(row.agent.id)
      )
    )

    return { agents, total: totalResult[0].count }
  }

  search(options: { q: string; limit: number; updatedAtFrom?: number }): AgentEntitySearchItem[] {
    const database = application.get('DbService').getDb()
    const conditions: SQL[] = [isNull(agentsTable.deletedAt), notDoctorAgent, buildAgentSearchPredicate(options.q)]
    if (options.updatedAtFrom !== undefined) {
      conditions.push(gte(agentsTable.updatedAt, options.updatedAtFrom))
    }

    const rows = database
      .select({
        id: agentsTable.id,
        name: agentsTable.name,
        description: agentsTable.description,
        configuration: agentsTable.configuration,
        updatedAt: agentsTable.updatedAt
      })
      .from(agentsTable)
      .where(and(...conditions))
      .orderBy(desc(agentsTable.updatedAt), asc(agentsTable.id))
      .limit(options.limit)
      .all()

    return rows.map((row) => ({
      type: 'agent',
      id: row.id,
      title: row.name,
      subtitle: getAgentDescription(row.id, row.description, row.configuration) || undefined,
      emoji: getAgentAvatar(row.configuration),
      updatedAt: timestampToISO(row.updatedAt),
      target: { agentId: row.id }
    }))
  }

  /** `replaceAvatarImage` drops an uploaded avatar in the same transaction, so a new emoji is what shows. */
  updateAgent(
    id: string,
    updates: UpdateAgentDto,
    {
      replaceAvatarImage = false,
      expected,
      expectedSyncReview,
      localAccount,
      encryptedLocalEnv,
      expectedLocalProvider
    }: {
      replaceAvatarImage?: boolean
      expected?: AgentUpdatePrecondition
      expectedSyncReview?: DefinitionSyncReviewVersion
      localAccount?: LocalAgentBindingPatch['account']
      encryptedLocalEnv?: string | null
      expectedLocalProvider?: LocalAgentProviderPrecondition
    } = {}
  ): AgentEntity | null {
    // Preserve the existing not-found precedence before validating related IDs.
    // The authoritative configuration read still happens inside the write tx.
    if (!this.agentExists(id)) return null

    // Handle mcps + knowledgeBaseIds separately — they live in junction tables, not the agent row.
    const newMcps = updates.mcps
    const newKnowledgeBaseIds = updates.knowledgeBaseIds
    const newSkillUpdates = updates.skillUpdates
    const updatesLocalBinding =
      updates.localRuntime !== undefined ||
      localAccount !== undefined ||
      encryptedLocalEnv !== undefined ||
      expectedLocalProvider !== undefined

    if (newSkillUpdates !== undefined) {
      this.assertSkillsExist(newSkillUpdates.map((update) => update.skillId))
    }
    if (newKnowledgeBaseIds !== undefined) {
      this.assertKnowledgeBasesExistTx(application.get('DbService').getDb(), newKnowledgeBaseIds)
    }

    const {
      taskScheduleIds,
      clearedLocalModelSessionIds,
      clearedDefaultModelContextSessionIds,
      cascadedLocalAgentIds
    } = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          const [current] = tx
            .select()
            .from(agentsTable)
            .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))
            .limit(1)
            .all()
          if (!current) throw DataApiErrorFactory.notFound('Agent', id)
          if (expectedSyncReview) {
            const review = this.getAgentSyncReviewTx(tx, current)
            if (
              !review ||
              'identityConflict' in review ||
              review.revision !== expectedSyncReview.revision ||
              review.updatedAt !== expectedSyncReview.updatedAt ||
              (updates.instructions !== undefined && updates.instructions !== review.instructions) ||
              (updates.model !== undefined && (!review.model?.available || updates.model !== review.model.id))
            ) {
              throw DataApiErrorFactory.invalidOperation(
                'apply synced agent definition',
                'The reviewed definition or local settings changed'
              )
            }
          }
          const currentIsCustomLocal = current.configuration?.local_profile === true
          if (
            updates.configuration &&
            Object.prototype.hasOwnProperty.call(updates.configuration, 'local_profile') &&
            updates.configuration.local_profile !== (currentIsCustomLocal ? true : undefined)
          ) {
            throw DataApiErrorFactory.invalidOperation(
              'update agent',
              'configuration.local_profile cannot be changed after creation'
            )
          }
          let changedLocalEnabled: boolean | undefined
          let clearedLocalModelSessionIds: string[] = []
          let cascadedLocalAgentIds: string[] = []
          if (current.type === 'local') {
            const isCustomLocal = currentIsCustomLocal
            if (updates.planModel || updates.smallModel || updates.configuration?.scheduler_enabled || updates.model) {
              throw DataApiErrorFactory.invalidOperation(
                'update local agent',
                isCustomLocal
                  ? 'Custom local agents cannot bind generic models or clear local_profile'
                  : 'Local agents own their model and resources'
              )
            }
            if (isCustomLocal && (localAccount !== undefined || encryptedLocalEnv !== undefined)) {
              throw DataApiErrorFactory.invalidOperation(
                'update local agent',
                'Custom local agents cannot modify shared provider credentials'
              )
            }
            if (updatesLocalBinding) {
              const previous = agentProviderService.getProjectionsTx(tx, [id]).get(id)
              const { runtime: next, cascadedAgentIds } = agentProviderService.setBindingWithCascadeTx(
                tx,
                id,
                { ...updates.localRuntime, account: localAccount, encryptedEnv: encryptedLocalEnv },
                expectedLocalProvider,
                { isCustomLocal }
              )
              cascadedLocalAgentIds = cascadedAgentIds
              if (next.enabled !== previous?.enabled) changedLocalEnabled = next.enabled
              if (previous) {
                const targetAgentIds = [id, ...cascadedAgentIds]
                const lostDshGateway =
                  supportsManagedDeepSeekHarnessGateway(previous) && !supportsManagedDeepSeekHarnessGateway(next)
                if (
                  previous.presetId !== next.presetId ||
                  previous.executableOverride !== next.executableOverride ||
                  (lostDshGateway && previous.providerId !== next.providerId)
                ) {
                  clearedLocalModelSessionIds = targetAgentIds.flatMap((targetId) =>
                    agentSessionService.clearLocalModelsForAgentTx(tx, targetId)
                  )
                } else if (lostDshGateway) {
                  clearedLocalModelSessionIds = targetAgentIds.flatMap((targetId) =>
                    agentSessionService.clearLocalModelsForAgentTx(tx, targetId, 'cherry')
                  )
                } else if (previous.providerId !== next.providerId) {
                  clearedLocalModelSessionIds = targetAgentIds.flatMap((targetId) =>
                    agentSessionService.clearLocalModelsForAgentTx(tx, targetId, 'native')
                  )
                }
              }
            }
          } else if (updatesLocalBinding) {
            throw DataApiErrorFactory.invalidOperation('update agent', 'Only local agents can bind a local provider')
          }
          if (expected) {
            const skills = getDataService('AgentGlobalSkillService')
              .list({ agentId: id })
              .filter((skill) => skill.isEnabled)
            if (
              timestampToISO(current.updatedAt) !== expected.updatedAt ||
              !sameIds(fetchMcpsForAgents(tx, [id]).get(id) ?? [], expected.mcpServerIds) ||
              !sameIds(fetchKnowledgeBasesForAgents(tx, [id]).get(id) ?? [], expected.knowledgeBaseIds) ||
              !sameIds(
                skills.map((skill) => skill.id),
                expected.skillIds
              )
            ) {
              throw DataApiErrorFactory.invalidOperation('update agent', 'Agent changed after configuration approval')
            }
          }

          const updateData: Partial<AgentRow> = {
            updatedAt: Math.max(Date.now(), current.updatedAt + 1)
          }

          // Several mutable fields map to NOT NULL columns with DB defaults
          // (description, instructions, disabledTools, configuration). Writing
          // literal NULL when the DTO omits a field would violate the constraint.
          // Configuration is handled separately as a JSON PATCH.
          for (const field of Object.keys(AGENT_MUTABLE_FIELDS)) {
            if (field === 'mcps' || field === 'knowledgeBaseIds' || field === 'configuration') continue
            if (!Object.prototype.hasOwnProperty.call(updates, field)) continue
            const value = updates[field as keyof typeof updates]
            if (value === undefined) continue
            ;(updateData as Record<string, unknown>)[field] = value
          }

          const configurationPatch = updates.configuration
          const modelChanged = updates.model !== undefined && updates.model !== current.model
          const reasoningEffortPatched =
            configurationPatch !== undefined &&
            Object.prototype.hasOwnProperty.call(configurationPatch, 'reasoning_effort')
          const reasoningEffortRemoved = reasoningEffortPatched && configurationPatch?.reasoning_effort === undefined

          if (configurationPatch !== undefined || modelChanged) {
            const persistedConfiguration = removeUntrustedSupportRole(current.id, current.configuration)
            const existingRole = getBuiltinRole(persistedConfiguration)
            const incomingRole = getBuiltinRole(configurationPatch)
            if (incomingRole !== undefined && incomingRole !== existingRole) {
              throw DataApiErrorFactory.invalidOperation(
                'update agent',
                'configuration.builtin_role is reserved for system agents'
              )
            }

            const nextConfiguration = applyAgentConfigurationPatch(persistedConfiguration, configurationPatch)
            // Normalize a reasoning-effort patch against the model the caller is actually steering: with a session-level model override the agent's own model is unchanged, and validating against it would drop an effort the session's effective model supports (cherry-pr-review inv_98911732422a84bf).
            const effectiveModelId =
              updates.reasoningValidationModelId ?? (updates.model !== undefined ? updates.model : current.model)
            if (!reasoningEffortRemoved && effectiveModelId && (modelChanged || reasoningEffortPatched)) {
              const nextModel = modelService.findByIdTx(tx, effectiveModelId)
              if (nextModel) {
                const currentEffort = parseConfiguration(nextConfiguration, current.id)?.reasoning_effort ?? 'default'
                nextConfiguration.reasoning_effort =
                  resolveReasoningEffortForModel(nextModel, currentEffort) ?? 'default'
              }
            }
            if (
              expected?.reasoningEffort !== undefined &&
              nextConfiguration.reasoning_effort !== expected.reasoningEffort
            ) {
              throw DataApiErrorFactory.invalidOperation('update agent', 'Model changed after configuration approval')
            }
            updateData.configuration = nextConfiguration
          }

          if (newKnowledgeBaseIds !== undefined) {
            this.assertKnowledgeBasesExistTx(tx, newKnowledgeBaseIds)
          }
          this.updateAgentTx(tx, id, updateData)
          if (current.type === 'local' && (updatesLocalBinding || configurationPatch !== undefined)) {
            const { ineligibleAgentIds } = agentProviderService.reconcileDeepSeekHarnessGatewayTx(tx, [
              id,
              ...cascadedLocalAgentIds
            ])
            for (const targetId of ineligibleAgentIds) {
              const cleared = agentSessionService.clearLocalModelsForAgentTx(tx, targetId, 'cherry')
              if (cleared.length > 0) {
                clearedLocalModelSessionIds = [...new Set([...clearedLocalModelSessionIds, ...cleared])]
              }
            }
          }
          const clearedDefaultModelContextSessionIds = modelChanged
            ? agentSessionService.clearContextUsageForAgentDefaultFollowersTx(tx, id)
            : []
          if (updates.modelSessionId) {
            if (!updates.model) {
              throw DataApiErrorFactory.invalidOperation('update agent', 'A conversation model is required')
            }
            const session = agentSessionService.getConversationById(updates.modelSessionId)
            if (session.agentId !== id) {
              throw DataApiErrorFactory.invalidOperation('update agent', 'Conversation belongs to another agent')
            }
            agentSessionService.updateTx(tx, session.id, { model: updates.model })
          }
          // Replace MCP associations if provided
          if (newMcps !== undefined) {
            tx.delete(agentMcpServerTable).where(eq(agentMcpServerTable.agentId, id)).run()
            if (newMcps.length > 0) {
              tx.insert(agentMcpServerTable)
                .values(newMcps.map((mcpId) => ({ agentId: id, mcpServerId: mcpId })))
                .run()
            }
          }
          // Replace knowledge base associations if provided
          if (newKnowledgeBaseIds !== undefined) {
            tx.delete(agentKnowledgeBaseTable).where(eq(agentKnowledgeBaseTable.agentId, id)).run()
            if (newKnowledgeBaseIds.length > 0) {
              tx.insert(agentKnowledgeBaseTable)
                .values(newKnowledgeBaseIds.map((knowledgeBaseId) => ({ agentId: id, knowledgeBaseId })))
                .run()
            }
          }
          if (newSkillUpdates !== undefined) {
            getDataService('AgentGlobalSkillService').applyJoinUpdatesByAgentTx(tx, id, newSkillUpdates)
          }
          if (replaceAvatarImage) this.clearAvatarSlotTx(tx, id)
          const taskScheduleIds =
            changedLocalEnabled !== undefined ? this.syncLocalSchedulesTx(tx, [id, ...cascadedLocalAgentIds]) : []
          this.enqueueAgentSyncTx(tx, current, updateData)
          return {
            taskScheduleIds,
            clearedLocalModelSessionIds,
            clearedDefaultModelContextSessionIds,
            cascadedLocalAgentIds
          }
        }),
      defaultHandlersFor('Agent', id)
    )

    if (updates.modelSessionId) agentSessionService.notifyModelUpdated(updates.modelSessionId)
    const clearedContextSessionIds = [
      ...new Set([...clearedLocalModelSessionIds, ...clearedDefaultModelContextSessionIds])
    ]
    if (clearedLocalModelSessionIds.length > 0) {
      agentSessionService.notifyReadModelChange(clearedLocalModelSessionIds, 'projection')
    }
    if (clearedContextSessionIds.length > 0) {
      notifyDataApiDataChange([
        { endpoint: '/agent-sessions/:sessionId', entityIds: clearedContextSessionIds },
        ...clearedContextSessionIds.map((sessionId) => ({
          endpoint: '/agent-sessions/:sessionId/context-usage' as const,
          routeParams: { sessionId }
        }))
      ])
    }
    const updated = this.getAgent(id)
    if (updated) {
      this.notifyReadModelChange([id, ...cascadedLocalAgentIds], 'projection')
      this.notifyAgentUpdate(updated, updates, cascadedLocalAgentIds, taskScheduleIds)
    }
    return updated
  }

  private syncLocalSchedulesTx(tx: DbOrTx, agentIds: string[]): string[] {
    const now = Date.now()
    return agentIds.flatMap((id) => {
      const active = agentTaskService.getTaskOwnerStateTx(tx, id) === 'active'
      return agentTaskService.setOwnerStateTx(tx, id, active ? 'active' : 'trashed', now).scheduleIds
    })
  }

  notifyLocalCascadeUpdated(cascadedAgentIds: readonly string[], _enabled: boolean): void {
    for (const siblingId of cascadedAgentIds) {
      const sibling = this.getAgent(siblingId)
      if (sibling) {
        this._onAgentUpdated.fire({
          agentId: siblingId,
          updates: { localRuntime: { enabled: sibling.localRuntime?.enabled } },
          agent: sibling
        })
      }
    }
  }

  private notifyAgentUpdate(
    updated: AgentEntity,
    updates: UpdateAgentDto,
    cascadedLocalAgentIds: string[],
    taskScheduleIds: string[]
  ): void {
    if (taskScheduleIds.length > 0) agentTaskService.notifyReadModelChange(taskScheduleIds, 'membership')
    this._onAgentUpdated.fire({
      agentId: updated.id,
      updates,
      agent: updated,
      ...(taskScheduleIds.length > 0 ? { taskScheduleIds } : {})
    })
    for (const siblingId of cascadedLocalAgentIds) {
      const sibling = this.getAgent(siblingId)
      if (sibling) {
        this._onAgentUpdated.fire({
          agentId: siblingId,
          updates: { localRuntime: { enabled: sibling.localRuntime?.enabled } },
          agent: sibling
        })
      }
    }
  }

  updateAgentTx(tx: DbOrTx, id: string, updateData: Partial<AgentRow>): void {
    tx.update(agentsTable).set(updateData).where(eq(agentsTable.id, id)).run()
  }

  deleteAgent(id: string, options: { deleteSessions?: boolean; permanent?: boolean } = {}) {
    const impact = application.get('DbService').withWriteTx((tx) => this.deleteAgentStateTx(tx, id, options))
    this.notifyDeleted(id, impact)
    return {
      deleted: impact.deleted,
      ...(impact.deletedSessionIds ? { deletedSessionIds: impact.deletedSessionIds } : {})
    }
  }

  deleteAgentStateTx(
    tx: DbOrTx,
    id: string,
    options: {
      deleteSessions?: boolean
      permanent?: boolean
      targetState?: 'active' | 'trashed'
      cascadeCustomAcpOrphans?: boolean
      onArchivedSystemWorkspacesTx?: ArchivedSystemWorkspacesHook
    } = {}
  ): {
    deleted: boolean
    permanent?: boolean
    cascadedAgentIds?: string[]
    cascadedSessionIds?: string[]
    cascadedPurgedIds?: string[]
    deletedSessionIds: string[] | undefined
    purgedSessionIds?: string[]
    retainedSessionIds?: string[]
    affectedSessionIds: string[]
    affectedChannelIds: string[]
    taskScheduleIds: string[]
    changeKind: 'membership' | 'projection'
    deliveryResults: ReturnType<typeof agentSessionService.prepareForAgentDeletionTx>['deliveryResults']
    purgedSystemWorkspacePaths: string[]
    touchedRunReports?: boolean
  } {
    const permanent = options.permanent === true
    const deleteSessions = options.deleteSessions === true && (!permanent || options.targetState === 'active')
    const affectedChannelIds = permanent
      ? tx
          .select({ id: agentChannelTable.id })
          .from(agentChannelTable)
          .where(eq(agentChannelTable.agentId, id))
          .all()
          .map((row) => row.id)
      : []
    const result = (() => {
      const [agent] = tx
        .select({ id: agentsTable.id, type: agentsTable.type, configuration: agentsTable.configuration })
        .from(agentsTable)
        .where(
          permanent && options.targetState !== 'active'
            ? and(eq(agentsTable.id, id), isNotNull(agentsTable.deletedAt))
            : and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt))
        )
        .limit(1)
        .all()
      if (!agent) {
        return {
          rowsAffected: 0,
          sessionImpact: undefined,
          cascadedAgentIds: [] as string[],
          cascadedSessionIds: [] as string[],
          cascadedPurgedIds: [] as string[],
          extraChannelIds: [] as string[],
          extraSessionIds: [] as string[],
          extraRetainedSessionIds: [] as string[],
          extraTaskScheduleIds: [] as string[],
          extraDeliveryResults: [] as ReturnType<
            typeof agentSessionService.prepareForAgentDeletionTx
          >['deliveryResults'],
          extraTouchedRunReports: false
        }
      }

      const baseBinding =
        agent.type === 'local' && agent.configuration?.local_profile !== true
          ? agentProviderService.getProjectionTx(tx, id)
          : undefined

      if (this.syncBinding) {
        const state = readPreferenceSyncState(tx, this.syncBinding)
        const canceled = cancelPendingDefinitionImport(state, 'agent', id)
        if (
          discardPendingPromptBindingImports(
            state,
            ({ targetType, targetId }) => targetType === 'agent' && targetId === id
          ) ||
          canceled
        )
          writePreferenceSyncState(tx, state)
      }

      if (permanent) {
        const now = Date.now()
        const cascadedPurgedIds: string[] = []
        const extraChannelIds: string[] = []
        const extraSessionIds: string[] = []
        const extraPurgedSessionIds: string[] = []
        const extraPurgedSystemWorkspacePaths: string[] = []
        const extraRetainedSessionIds: string[] = []
        const extraTaskScheduleIds: string[] = []
        const extraDeliveryResults: ReturnType<
          typeof agentSessionService.prepareForAgentDeletionTx
        >['deliveryResults'] = []
        let extraTouchedRunReports = false
        if (baseBinding) {
          const isPreset = agentProviderService.isPresetProviderTx(tx, baseBinding.providerId)
          if (!options.cascadeCustomAcpOrphans) {
            const blockingProfiles = isPreset
              ? agentProviderService.listActiveCustomProfileIdsByProviderTx(tx, baseBinding.providerId, id)
              : agentProviderService.listSiblingAgentIdsByProviderTx(tx, baseBinding.providerId, id)
            if (blockingProfiles.length > 0) {
              throw DataApiErrorFactory.invalidOperation(
                'delete agent',
                isPreset
                  ? 'Cannot permanently delete a local runtime while active custom profiles still use it'
                  : 'Cannot permanently delete a custom local runtime while custom profiles (including archived profiles) still reference it'
              )
            }
          }
          if (options.cascadeCustomAcpOrphans && !isPreset) {
            const orphanIds = agentProviderService.listSiblingAgentIdsByProviderTx(tx, baseBinding.providerId, id)
            for (const orphanId of orphanIds) {
              const orphanChannels = tx
                .select({ id: agentChannelTable.id })
                .from(agentChannelTable)
                .where(eq(agentChannelTable.agentId, orphanId))
                .all()
                .map((row) => row.id)
              extraChannelIds.push(...orphanChannels)
              const orphanImpact = agentSessionService.prepareForAgentDeletionTx(tx, orphanId, {
                deleteSessions: false,
                onArchivedSystemWorkspacesTx: options.onArchivedSystemWorkspacesTx
              })
              extraSessionIds.push(...orphanImpact.sessionIds)
              extraPurgedSessionIds.push(...orphanImpact.purgedSessionIds)
              extraPurgedSystemWorkspacePaths.push(...orphanImpact.purgedSystemWorkspacePaths)
              extraRetainedSessionIds.push(...orphanImpact.retainedSessionIds)
              extraTaskScheduleIds.push(...orphanImpact.taskScheduleIds)
              extraDeliveryResults.push(...orphanImpact.deliveryResults)
              if (orphanImpact.touchedRunReports) extraTouchedRunReports = true
              const deletedOrphan = this.deleteAgentTx(tx, orphanId)
              if (deletedOrphan.rowsAffected > 0) {
                cascadedPurgedIds.push(orphanId)
                extraTaskScheduleIds.push(...agentTaskService.setOwnerStateTx(tx, orphanId, 'missing', now).scheduleIds)
              }
            }
          }
        }
        const sessionImpact = agentSessionService.prepareForAgentDeletionTx(tx, id, {
          deleteSessions,
          onArchivedSystemWorkspacesTx: options.onArchivedSystemWorkspacesTx
        })
        return {
          ...this.deleteAgentTx(tx, id),
          cascadedAgentIds: [] as string[],
          cascadedSessionIds: [] as string[],
          cascadedPurgedIds,
          extraChannelIds,
          extraSessionIds,
          extraPurgedSessionIds,
          extraPurgedSystemWorkspacePaths,
          extraRetainedSessionIds,
          extraTaskScheduleIds,
          extraDeliveryResults,
          extraTouchedRunReports,
          sessionImpact: {
            ...sessionImpact,
            deletedSessionIds: deleteSessions ? sessionImpact.sessionIds : []
          }
        }
      }

      const trashedAt = Date.now()
      const cascadedAgentIds = baseBinding
        ? agentProviderService.listSiblingAgentIdsByProviderTx(tx, baseBinding.providerId, id)
        : []
      const cascadedSessionIds = cascadedAgentIds.flatMap((siblingId) =>
        agentSessionService.listIdsByAgentTx(tx, siblingId)
      )
      const sessionIds = agentSessionService.listIdsByAgentTx(tx, id)
      const trashed =
        options.deleteSessions === true
          ? agentSessionService.trashByAgentIdTx(tx, id, {
              validateAgent: false,
              deletedAt: trashedAt,
              onArchivedSystemWorkspacesTx: options.onArchivedSystemWorkspacesTx
            })
          : {
              trashedIds: [],
              taskScheduleIds: [],
              // Sessions outlive the trashed agent, but deliveries targeting
              // them can no longer complete — interrupt them like a hard delete.
              deliveryResults: getDataService('AgentSessionMessageService').prepareRetainedSessionAgentDeletionTx(
                tx,
                sessionIds
              )
            }
      const result = tx
        .update(agentsTable)
        .set({ deletedAt: trashedAt })
        .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))
        .run()
      const cascadedScheduleIds = cascadedAgentIds.flatMap(
        (siblingId) => agentTaskService.setOwnerStateTx(tx, siblingId, 'trashed', trashedAt).scheduleIds
      )
      pinService.purgeForEntityTx(tx, 'agent', id)
      return {
        rowsAffected: result.changes,
        cascadedAgentIds,
        cascadedSessionIds,
        cascadedPurgedIds: [] as string[],
        extraChannelIds: [] as string[],
        extraSessionIds: [] as string[],
        extraPurgedSessionIds: [] as string[],
        extraPurgedSystemWorkspacePaths: [] as string[],
        extraRetainedSessionIds: [] as string[],
        extraTaskScheduleIds: [] as string[],
        extraDeliveryResults: [] as ReturnType<typeof agentSessionService.prepareForAgentDeletionTx>['deliveryResults'],
        extraTouchedRunReports: false,
        sessionImpact: {
          sessionIds,
          deletedSessionIds: trashed.trashedIds,
          taskScheduleIds: [...trashed.taskScheduleIds, ...cascadedScheduleIds],
          changeKind: trashed.trashedIds.length > 0 ? ('membership' as const) : ('projection' as const),
          deliveryResults: trashed.deliveryResults
        }
      }
    })()
    const baseRetainedIds =
      result.sessionImpact && 'retainedSessionIds' in result.sessionImpact
        ? result.sessionImpact.retainedSessionIds
        : deleteSessions
          ? []
          : (result.sessionImpact?.sessionIds ?? [])
    return {
      deleted: result.rowsAffected > 0,
      permanent,
      cascadedAgentIds: result.cascadedAgentIds,
      cascadedSessionIds: result.cascadedSessionIds,
      cascadedPurgedIds: result.cascadedPurgedIds,
      deletedSessionIds:
        deleteSessions && result.sessionImpact && 'deletedSessionIds' in result.sessionImpact
          ? result.sessionImpact.deletedSessionIds
          : undefined,
      purgedSessionIds: [
        ...new Set([
          ...(result.sessionImpact && 'purgedSessionIds' in result.sessionImpact
            ? (result.sessionImpact.purgedSessionIds ?? [])
            : []),
          ...(result.extraPurgedSessionIds ?? [])
        ])
      ],
      retainedSessionIds: [...new Set([...baseRetainedIds, ...result.extraRetainedSessionIds])],
      affectedSessionIds: [...new Set([...(result.sessionImpact?.sessionIds ?? []), ...result.extraSessionIds])],
      affectedChannelIds: [...new Set([...affectedChannelIds, ...result.extraChannelIds])],
      taskScheduleIds: [...new Set([...(result.sessionImpact?.taskScheduleIds ?? []), ...result.extraTaskScheduleIds])],
      changeKind: result.sessionImpact?.changeKind ?? 'projection',
      deliveryResults: [...(result.sessionImpact?.deliveryResults ?? []), ...result.extraDeliveryResults],
      purgedSystemWorkspacePaths: [
        ...new Set([
          ...(result.sessionImpact && 'purgedSystemWorkspacePaths' in result.sessionImpact
            ? (result.sessionImpact.purgedSystemWorkspacePaths ?? [])
            : []),
          ...(result.extraPurgedSystemWorkspacePaths ?? [])
        ])
      ],
      touchedRunReports:
        (result.sessionImpact && 'touchedRunReports' in result.sessionImpact
          ? result.sessionImpact.touchedRunReports
          : false) || result.extraTouchedRunReports
    }
  }

  notifyDeleted(id: string, impact: ReturnType<AgentService['deleteAgentStateTx']>): void {
    if (!impact.deleted) return
    agentTaskService.notifyReadModelChange(impact.taskScheduleIds)
    getDataService('AgentSessionMessageService').publishDeliveryChanges(impact.deliveryResults)
    agentSessionService.notifyReadModelChange(impact.affectedSessionIds, impact.changeKind, undefined, {
      touchedRunReports: impact.touchedRunReports
    })
    if (impact.affectedChannelIds.length > 0)
      notifyDataApiDataChange([
        { endpoint: '/agent-channels', kind: 'projection', entityIds: impact.affectedChannelIds },
        { endpoint: '/agent-channels/:channelId', entityIds: impact.affectedChannelIds }
      ])
    this.notifyReadModelChange([id], 'membership')
    if (impact.cascadedPurgedIds && impact.cascadedPurgedIds.length > 0) {
      this.notifyReadModelChange(impact.cascadedPurgedIds, 'membership')
    }
    if (impact.cascadedAgentIds && impact.cascadedAgentIds.length > 0) {
      this.notifyReadModelChange(impact.cascadedAgentIds, 'projection')
      this.notifyLocalCascadeUpdated(impact.cascadedAgentIds, false)
    }
    promptService.notifyTargetBindingsChanged()
    pinService.notifyPurged()
    const purgedIds = impact.purgedSessionIds ?? []
    if (purgedIds.length > 0) {
      agentSessionService.notifySessionsDeleted(purgedIds, true)
    }
    const purgedSet = new Set(purgedIds)
    const trashedIds = (impact.deletedSessionIds ?? []).filter((sessionId) => !purgedSet.has(sessionId))
    if (trashedIds.length > 0) {
      agentSessionService.notifySessionsDeleted(trashedIds, false)
    }
    // Permanent agent deletion orphans retained conversations (agentId -> null), removing them from Remote Access.
    const retainedIds = impact.retainedSessionIds ?? []
    if (impact.permanent && retainedIds.length > 0) {
      agentSessionService.notifySessionsDeleted(retainedIds, false)
    }
  }

  deleteAgentTx(tx: DbOrTx, id: string): { rowsAffected: number } {
    pinService.purgeForEntityTx(tx, 'agent', id)
    pluginStorageService.purgeForEntityTx(tx, 'agent', id)
    promptService.purgeForTargetTx(tx, 'agent', id)
    const result = tx.delete(agentsTable).where(eq(agentsTable.id, id)).run()
    if (result.changes) agentProviderService.pruneUnreferencedTx(tx)
    return { rowsAffected: result.changes }
  }

  /**
   * Restore a trashed agent together with the sessions trashed by the same
   * operation. Sessions archived on their own stay independently restorable.
   *
   * @throws BuiltinAgentAlreadyActiveError when another Agent holds the same built-in role.
   */
  restoreAgent(id: string): AgentEntity {
    const { agent, restoredSessionIds, cascadedAgentIds, cascadedScheduleIds } = application
      .get('DbService')
      .withWriteTx((tx) => this.restoreAgentTx(tx, id))
    agentSessionService.notifyReadModelChange(restoredSessionIds, 'membership')
    if (cascadedScheduleIds && cascadedScheduleIds.length > 0) {
      agentTaskService.notifyReadModelChange(cascadedScheduleIds, 'membership')
    }
    this.notifyReadModelChange([id], 'membership')
    if (cascadedAgentIds && cascadedAgentIds.length > 0) {
      this.notifyReadModelChange(cascadedAgentIds, 'projection')
      this.notifyLocalCascadeUpdated(cascadedAgentIds, agent.type !== 'local' || Boolean(agent.localRuntime?.enabled))
    }
    return agent
  }

  restoreAgentTx(
    tx: DbOrTx,
    id: string,
    launchSettings?: LocalAgentLaunchSettings & { encryptedEnv?: string | null }
  ): {
    agent: AgentEntity
    restoredSessionIds: string[]
    cascadedAgentIds?: string[]
    cascadedScheduleIds?: string[]
  } {
    const [target] = tx
      .select({
        deletedAt: agentsTable.deletedAt,
        type: agentsTable.type,
        configuration: agentsTable.configuration,
        updatedAt: agentsTable.updatedAt
      })
      .from(agentsTable)
      .where(and(eq(agentsTable.id, id), isNotNull(agentsTable.deletedAt)))
      .limit(1)
      .all()
    if (!target || target.deletedAt === null) throw DataApiErrorFactory.notFound('Agent', id)
    this.assertBuiltinRoleAvailableTx(tx, id)

    if (target.type === 'local' && target.configuration?.local_profile === true) {
      const runtime = agentProviderService.getProjectionTx(tx, id)
      if (
        runtime &&
        !agentProviderService.isPresetProviderTx(tx, runtime.providerId) &&
        !agentProviderService.hasAnyBaseAgentByProviderTx(tx, runtime.providerId)
      ) {
        throw DataApiErrorFactory.invalidOperation(
          'restore agent',
          'Cannot restore this custom local profile because its base runtime no longer exists'
        )
      }
    }

    const restoreData: Partial<AgentRow> = { deletedAt: null }
    if (launchSettings) {
      const runtime = agentProviderService.getProjectionsTx(tx, [id]).get(id)
      if (
        target.type !== 'local' ||
        target.configuration?.local_profile === true ||
        !runtime ||
        runtime.presetId !== undefined
      ) {
        throw DataApiErrorFactory.invalidOperation('restore agent', 'Only custom ACP launch settings can be changed')
      }
      agentProviderService.setBindingWithCascadeTx(tx, id, { ...launchSettings, enabled: true })
      restoreData.updatedAt = Math.max(Date.now(), target.updatedAt + 1)
    }
    const restoredSessionIds = agentSessionService.restoreTrashedWithAgentTx(tx, id, target.deletedAt)

    const [row] = tx
      .update(agentsTable)
      .set(restoreData)
      .where(and(eq(agentsTable.id, id), isNotNull(agentsTable.deletedAt)))
      .returning()
      .all()
    if (!row) throw DataApiErrorFactory.notFound('Agent', id)
    const database = tx
    const localProjection =
      row.type === 'local' ? agentProviderService.getProjectionsTx(database, [id]).get(id) : undefined
    const cascadedAgentIds =
      row.type === 'local' && row.configuration?.local_profile !== true && localProjection
        ? agentProviderService.listSiblingAgentIdsByProviderTx(database, localProjection.providerId, id)
        : []
    const cascadedScheduleIds = this.syncLocalSchedulesTx(database, cascadedAgentIds)
    const modelName = row.model
      ? (modelService.getNamesByUniqueIdsTx(database, [row.model]).get(row.model) ?? null)
      : null
    const agent = rowToAgent(
      row,
      modelName,
      fetchMcpsForAgents(database, [id]).get(id) ?? [],
      fetchKnowledgeBasesForAgents(database, [id]).get(id) ?? [],
      this.avatarIds(database, [id]).get(id),
      localProjection
    )
    logger.info('Restored agent', { id })
    return { agent, restoredSessionIds, cascadedAgentIds, cascadedScheduleIds }
  }

  purgeExpiredTx(tx: DbOrTx, cutoffMs: number, limit: number): AgentPurgeImpact {
    const rows = tx
      .select({
        id: agentsTable.id,
        type: agentsTable.type,
        configuration: agentsTable.configuration
      })
      .from(agentsTable)
      .where(and(isNotNull(agentsTable.deletedAt), lt(agentsTable.deletedAt, cutoffMs)))
      .limit(limit)
      .all()
    const expiredIds = rows.map((row) => row.id)
    if (expiredIds.length === 0) return { purgedIds: [], affectedSessionIds: [], affectedChannelIds: [] }

    // D3: When purging a non-recreatable custom ACP Base, cascade-delete orphaned sibling profiles.
    const orphanProfileIds: string[] = []
    for (const row of rows) {
      if (row.type !== 'local' || row.configuration?.local_profile === true) continue
      const binding = agentProviderService.getProjectionTx(tx, row.id)
      if (!binding || agentProviderService.isPresetProviderTx(tx, binding.providerId)) continue
      orphanProfileIds.push(...agentProviderService.listSiblingAgentIdsByProviderTx(tx, binding.providerId, row.id))
    }
    const purgedIds = [...new Set([...expiredIds, ...orphanProfileIds])]

    const affectedSessionIds = tx
      .select({ id: agentSessionTable.id })
      .from(agentSessionTable)
      .where(inArray(agentSessionTable.agentId, purgedIds))
      .orderBy(asc(agentSessionTable.id))
      .all()
      .map((row) => row.id)
    const affectedChannelIds = tx
      .select({ id: agentChannelTable.id })
      .from(agentChannelTable)
      .where(inArray(agentChannelTable.agentId, purgedIds))
      .orderBy(asc(agentChannelTable.id))
      .all()
      .map((row) => row.id)

    for (const id of purgedIds) this.deleteAgentTx(tx, id)
    return { purgedIds, affectedSessionIds, affectedChannelIds }
  }

  agentExists(id: string): boolean {
    const [row] = application
      .get('DbService')
      .getDb()
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))
      .limit(1)
      .all()
    return row !== undefined
  }

  /**
   * Refuse to archive or delete an active Agent whose built-in role is not deletable. An archived
   * one passes, or a Cherry Doctor that is already in the archive could never expire.
   */
  assertDeletable(id: string): void {
    const role = getBuiltinRole(this.findAgentRow(id)?.configuration)
    if (
      role === undefined ||
      role === null ||
      role === BUILTIN_AGENT_ROLE.ASSISTANT ||
      role === BUILTIN_AGENT_ROLE.SUPPORT
    ) {
      return
    }
    throw DataApiErrorFactory.invalidOperation('delete agent', `Built-in role ${String(role)} cannot be deleted`)
  }

  getLifecycleState(id: string): AgentLifecycleState {
    const row = this.findAgentRow(id, { includeDeleted: true })
    if (!row) return 'missing'
    return row.deletedAt == null ? 'active' : 'trashed'
  }

  /** Resolve the base agent and any sibling custom profiles affected by a delete or cascading retention purge. */
  listCascadeAgentIdsForDeletion(
    agentId: string,
    options: { permanent: boolean; cascadeCustomAcpOrphans?: boolean }
  ): string[] {
    const db = application.get('DbService').getDb()
    const row = this.findAgentRow(agentId, { includeDeleted: true })
    if (!row || row.type !== 'local' || row.configuration?.local_profile === true) return [agentId]
    const binding = agentProviderService.getProjectionTx(db, agentId)
    if (!binding) return [agentId]
    if (options.permanent) {
      if (!options.cascadeCustomAcpOrphans || agentProviderService.isPresetProviderTx(db, binding.providerId)) {
        return [agentId]
      }
    }
    const siblings = agentProviderService.listSiblingAgentIdsByProviderTx(db, binding.providerId, agentId)
    return [...new Set([agentId, ...siblings])]
  }

  listExpiredTrashIds(cutoffMs: number, limit: number, options?: { skipProtectedBases?: boolean }): string[] {
    const db = application.get('DbService').getDb()
    const rows = db
      .select({
        id: agentsTable.id,
        type: agentsTable.type,
        configuration: agentsTable.configuration
      })
      .from(agentsTable)
      .where(and(isNotNull(agentsTable.deletedAt), lt(agentsTable.deletedAt, cutoffMs)))
      .orderBy(
        sql`CASE WHEN coalesce(json_extract(${agentsTable.configuration}, '$.local_profile'), 0) = 1 THEN 0 ELSE 1 END`,
        asc(agentsTable.deletedAt),
        asc(agentsTable.id)
      )
      .all()

    const eligible: string[] = []
    const eligibleSet = new Set<string>()
    for (const row of rows) {
      if (options?.skipProtectedBases && row.type === 'local' && row.configuration?.local_profile !== true) {
        const binding = agentProviderService.getProjectionTx(db, row.id)
        if (binding) {
          const isPreset = agentProviderService.isPresetProviderTx(db, binding.providerId)
          const blocking = isPreset
            ? agentProviderService.listActiveCustomProfileIdsByProviderTx(db, binding.providerId, row.id)
            : agentProviderService.listSiblingAgentIdsByProviderTx(db, binding.providerId, row.id)
          if (blocking.some((dependentId) => !eligibleSet.has(dependentId))) continue
        }
      }
      eligible.push(row.id)
      eligibleSet.add(row.id)
      if (eligible.length >= limit) break
    }
    return eligible
  }

  isExpiredTrash(id: string, cutoffMs: number): boolean {
    const row = this.findAgentRow(id, { includeDeleted: true })
    return row?.deletedAt != null && row.deletedAt < cutoffMs
  }

  /**
   * Move a single agent to a new position in the ordered list. Agents share a
   * single global scope, so no scope predicate is passed to `applyMoves`.
   */
  reorder(id: string, anchor: OrderRequest): void {
    application.get('DbService').withWriteTx((tx) => this.reorderTx(tx, id, anchor))
    this._onCatalogChanged.fire({ kind: 'projection', agentIds: [id] })
    logger.info('Reordered agent', { id })
  }

  reorderTx(tx: DbOrTx, id: string, anchor: OrderRequest): void {
    const [target] = tx
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(and(eq(agentsTable.id, id), isNull(agentsTable.deletedAt)))
      .limit(1)
      .all()
    if (!target) throw DataApiErrorFactory.notFound('Agent', id)

    applyMoves(tx, agentsTable, [{ id, anchor }], { pkColumn: agentsTable.id })
  }

  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    application.get('DbService').withWriteTx((tx) => this.reorderBatchTx(tx, moves))
    this._onCatalogChanged.fire({ kind: 'projection', agentIds: [...new Set(moves.map((move) => move.id))] })
  }

  reorderBatchTx(tx: DbOrTx, moves: Array<{ id: string; anchor: OrderRequest }>): void {
    const ids = moves.map((m) => m.id)
    const targets = tx
      .select({ id: agentsTable.id })
      .from(agentsTable)
      .where(and(inArray(agentsTable.id, ids), isNull(agentsTable.deletedAt)))
      .all()
    if (targets.length !== ids.length) {
      const found = new Set(targets.map((t) => t.id))
      const missing = ids.find((id) => !found.has(id)) ?? ids[0]
      throw DataApiErrorFactory.notFound('Agent', missing)
    }

    applyMoves(tx, agentsTable, moves, { pkColumn: agentsTable.id })
  }

  /**
   * Fire onAgentUpdated for each agent ID, re-fetching the agent from DB so subscribers get the
   * current entity state and an update payload naming the relation that changed.
   */
  emitAgentUpdatedForIds(agentIds: string[], relation: AgentRelationField): void {
    if (agentIds.length === 0) return
    const database = application.get('DbService').getDb()
    const rows = database
      .select()
      .from(agentsTable)
      .where(and(inArray(agentsTable.id, agentIds), isNull(agentsTable.deletedAt)))
      .all()
    const mcpsMap = fetchMcpsForAgents(database, agentIds)
    const knowledgeBasesMap = fetchKnowledgeBasesForAgents(database, agentIds)
    const modelNames = modelService.getNamesByUniqueIdsTx(
      database,
      rows.map((row) => row.model)
    )
    const avatarIds = this.avatarIds(database, agentIds)
    const localRuntimes = agentProviderService.getProjectionsTx(
      database,
      rows.filter((row) => row.type === 'local').map((row) => row.id)
    )
    for (const row of rows) {
      const agent = rowToAgent(
        row,
        row.model ? (modelNames.get(row.model) ?? null) : null,
        mcpsMap.get(row.id) ?? [],
        knowledgeBasesMap.get(row.id) ?? [],
        avatarIds.get(row.id),
        localRuntimes.get(row.id)
      )
      const updates: UpdateAgentDto =
        relation === 'mcps' ? { mcps: agent.mcps } : { knowledgeBaseIds: agent.knowledgeBaseIds ?? [] }
      this._onAgentUpdated.fire({ agentId: agent.id, updates, agent })
    }
  }

  private assertSkillsExist(skillIds: readonly string[]): void {
    const uniqueIds = [...new Set(skillIds)]
    if (uniqueIds.length === 0) return
    if (uniqueIds.length === 1) {
      if (!getDataService('AgentGlobalSkillService').getById(uniqueIds[0])) {
        throw DataApiErrorFactory.notFound('Skill', uniqueIds[0])
      }
      return
    }

    const existing = application
      .get('DbService')
      .getDb()
      .select({ id: agentGlobalSkillTable.id })
      .from(agentGlobalSkillTable)
      .where(inArray(agentGlobalSkillTable.id, uniqueIds))
      .all()
    const existingIds = new Set(existing.map((row) => row.id))
    const missingId = uniqueIds.find((id) => !existingIds.has(id))
    if (missingId) throw DataApiErrorFactory.notFound('Skill', missingId)
  }

  private assertKnowledgeBasesExistTx(tx: DbOrTx, knowledgeBaseIds: readonly string[]): void {
    const uniqueIds = [...new Set(knowledgeBaseIds)]
    if (uniqueIds.length === 0) return

    const existing = tx
      .select({ id: knowledgeBaseTable.id })
      .from(knowledgeBaseTable)
      .where(inArray(knowledgeBaseTable.id, uniqueIds))
      .all()
    const existingIds = new Set(existing.map((row) => row.id))
    const missingId = uniqueIds.find((id) => !existingIds.has(id))
    if (missingId) throw DataApiErrorFactory.notFound('KnowledgeBase', missingId)
  }

  /**
   * Transactional variant for use within an outer tx (e.g. McpServerService.delete()).
   * Queries which agents reference the given MCP server, then explicitly deletes
   * the junction rows. The subsequent MCP server DELETE will cascade-delete the
   * same rows again (no-op on empty set). Returns affected agent IDs so the
   * caller can emit onAgentUpdated events after commit.
   */
  removeMcpFromAllAgentsTx(tx: DbOrTx, mcpServerId: string): string[] {
    // Find which agents reference this MCP server before deleting
    const referenced = tx
      .select({ agentId: agentMcpServerTable.agentId })
      .from(agentMcpServerTable)
      .where(eq(agentMcpServerTable.mcpServerId, mcpServerId))
      .all()
    const affectedIds = [...new Set(referenced.map((r) => r.agentId))]

    // Delete junction rows explicitly so we can identify affected agent IDs
    // before the cascade from MCP server DELETE removes them.
    tx.delete(agentMcpServerTable).where(eq(agentMcpServerTable.mcpServerId, mcpServerId)).run()

    return affectedIds
  }

  /** Remove one knowledge base binding from every agent and return the affected agent IDs. */
  removeKnowledgeBaseFromAllAgentsTx(tx: DbOrTx, knowledgeBaseId: string): string[] {
    const referenced = tx
      .select({ agentId: agentKnowledgeBaseTable.agentId })
      .from(agentKnowledgeBaseTable)
      .where(eq(agentKnowledgeBaseTable.knowledgeBaseId, knowledgeBaseId))
      .all()
    const affectedIds = [...new Set(referenced.map((row) => row.agentId))]

    tx.delete(agentKnowledgeBaseTable).where(eq(agentKnowledgeBaseTable.knowledgeBaseId, knowledgeBaseId)).run()

    return affectedIds
  }
}

export const agentService = new AgentService()

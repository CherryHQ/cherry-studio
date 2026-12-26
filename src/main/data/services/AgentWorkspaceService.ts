import path from 'path'

import { and, asc, count, desc, eq, exists, ne, notExists, or, sql } from 'drizzle-orm'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable as sessionsTable, ordinarySessionPurposeFilter } from '@data/db/schemas/agentSession'
import { type AgentWorkspaceRow, agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable } from '@data/db/schemas/job'
import { assistantProjectTable } from '@data/db/schemas/personalAssistant'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { artifactService } from '@data/services/ArtifactService'
import { getDataService } from '@data/services/dataServiceRegistry'
import { pinService } from '@data/services/PinService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { applyMoves, insertWithOrderKey } from '@data/services/utils/orderKey'
import { timestampToISO } from '@data/services/utils/rowMappers'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentWorkspaceEntity,
  type AgentWorkspaceReferenceItem,
  type AgentWorkspaceReferenceList,
  type AgentWorkspaceReferences,
  AgentWorkspaceTypeSchema,
  type UpdateAgentWorkspaceDto
} from '@shared/data/api/schemas/agentWorkspaces'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'

import { advanceProjectRevisionTx } from './assistantAssignments'
import { findProjectTx } from './assistantProjects'

type AgentWorkspaceLookupOptions = { includeSystem?: boolean }
export type FindOrCreateAgentWorkspaceResult = { workspace: AgentWorkspaceEntity; created: boolean }
const AGENT_WORKSPACE_REFERENCE_PREVIEW_LIMIT = 21

function buildReferenceList(items: AgentWorkspaceReferenceItem[], total = items.length): AgentWorkspaceReferenceList {
  return { items: items.slice(0, AGENT_WORKSPACE_REFERENCE_PREVIEW_LIMIT), total }
}

export function rowToAgentWorkspace(row: AgentWorkspaceRow): AgentWorkspaceEntity {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    icon: row.icon ?? null,
    type: AgentWorkspaceTypeSchema.parse(row.type),
    orderKey: row.orderKey,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

function defaultWorkspaceName(workspacePath: string): string {
  return path.basename(workspacePath) || workspacePath
}

function normalizeWorkspaceName(rawName: string): string {
  const trimmed = rawName.trim()
  if (!trimmed) {
    throw DataApiErrorFactory.validation({ name: ['Workspace name is required'] })
  }
  return trimmed
}

export class AgentWorkspaceService {
  private readonly deletingWorkspaceIds = new Set<string>()

  assertNotDeleting(id: string): void {
    if (this.deletingWorkspaceIds.has(id)) {
      throw DataApiErrorFactory.resourceLocked('Workspace', id, 'workspace deletion')
    }
  }

  async withWorkspaceDeletion<T>(id: string, run: () => Promise<T>): Promise<T> {
    const db = application.get('DbService').getDb()
    this.getRowByIdTx(db, id)
    this.assertNotDeleting(id)
    this.deletingWorkspaceIds.add(id)
    try {
      return await run()
    } finally {
      this.deletingWorkspaceIds.delete(id)
    }
  }

  assertWorkspaceNotProjectTx(tx: DbOrTx, id: string): void {
    if (this.hasAssistantProjectTx(tx, id)) {
      throw DataApiErrorFactory.resourceLocked('Workspace', id, 'a Personal Assistant project')
    }
  }

  private hasAssistantProjectTx(tx: DbOrTx, id: string): boolean {
    return !!tx
      .select({ id: assistantProjectTable.workspaceId })
      .from(assistantProjectTable)
      .where(eq(assistantProjectTable.workspaceId, id))
      .get()
  }
  relocateSystemWorkspaceTx(tx: DbOrTx, id: string, oldPath: string, newPath: string): void {
    const result = tx
      .update(agentWorkspaceTable)
      .set({ path: newPath, updatedAt: agentWorkspaceTable.updatedAt })
      .where(
        and(
          eq(agentWorkspaceTable.id, id),
          eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.SYSTEM),
          eq(agentWorkspaceTable.path, oldPath)
        )
      )
      .run()
    if (result.changes !== 1) throw new Error('System workspace changed during relocation')
    artifactService.rebaseWorkspaceArtifactsTx(tx, id, oldPath)
  }

  listStorageClaims(): { path: string; type: string }[] {
    return application
      .get('DbService')
      .getDb()
      .select({ path: agentWorkspaceTable.path, type: agentWorkspaceTable.type })
      .from(agentWorkspaceTable)
      .all()
  }

  buildSystemWorkspacePath(systemWorkspacesRoot: string, sessionId: string, createdAt: number): string {
    if (!sessionId || sessionId === '.' || sessionId === '..' || /[\\/]/.test(sessionId)) {
      throw new Error(`Invalid agent session id for system workspace: ${sessionId}`)
    }
    const date = new Date(createdAt)
    const year = String(date.getUTCFullYear()).padStart(4, '0')
    const month = String(date.getUTCMonth() + 1).padStart(2, '0')
    const day = String(date.getUTCDate()).padStart(2, '0')
    return path.join(systemWorkspacesRoot, `${year}-${month}-${day}`, sessionId)
  }

  private normalizeWorkspacePath(rawPath: string): string {
    const trimmed = rawPath.trim()
    if (!trimmed) {
      throw DataApiErrorFactory.validation({ path: ['Workspace path is required'] })
    }
    if (!path.isAbsolute(trimmed)) {
      throw DataApiErrorFactory.validation({ path: ['Workspace path must be absolute'] })
    }
    const normalized = path.normalize(trimmed)
    const root = path.parse(normalized).root
    let end = normalized.length
    while (end > root.length && /[\\/]/.test(normalized[end - 1])) end -= 1
    return normalized.slice(0, end)
  }

  list(options: AgentWorkspaceLookupOptions = {}): AgentWorkspaceEntity[] {
    const db = application.get('DbService').getDb()
    const rows = db
      .select()
      .from(agentWorkspaceTable)
      .where(
        options.includeSystem
          ? undefined
          : and(
              eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.USER),
              or(
                notExists(
                  db
                    .select({ id: sessionsTable.id })
                    .from(sessionsTable)
                    .where(
                      and(eq(sessionsTable.workspaceId, agentWorkspaceTable.id), eq(sessionsTable.type, 'background'))
                    )
                ),
                exists(
                  db
                    .select({ id: sessionsTable.id })
                    .from(sessionsTable)
                    .where(
                      and(eq(sessionsTable.workspaceId, agentWorkspaceTable.id), ne(sessionsTable.type, 'background'))
                    )
                ),
                exists(
                  db
                    .select({ id: agentChannelTable.id })
                    .from(agentChannelTable)
                    .where(
                      and(
                        sql`json_extract(${agentChannelTable.workspace}, '$.type') = 'user'`,
                        sql`json_extract(${agentChannelTable.workspace}, '$.workspaceId') = ${agentWorkspaceTable.id}`
                      )
                    )
                ),
                exists(
                  db
                    .select({ id: jobScheduleTable.id })
                    .from(jobScheduleTable)
                    .where(
                      and(
                        eq(jobScheduleTable.type, 'agent.task'),
                        sql`json_extract(${jobScheduleTable.jobInputTemplate}, '$.workspace.type') = 'user'`,
                        sql`json_extract(${jobScheduleTable.jobInputTemplate}, '$.workspace.workspaceId') = ${agentWorkspaceTable.id}`
                      )
                    )
                )
              )
            )
      )
      .orderBy(asc(agentWorkspaceTable.orderKey), asc(agentWorkspaceTable.id))
      .all()
    return rows.map(rowToAgentWorkspace)
  }

  getById(id: string, options: AgentWorkspaceLookupOptions = {}): AgentWorkspaceEntity {
    const db = application.get('DbService').getDb()
    const row = this.getRowByIdTx(db, id, options)
    return rowToAgentWorkspace(row)
  }

  getByIdTx(tx: DbOrTx, id: string, options: AgentWorkspaceLookupOptions = {}): AgentWorkspaceEntity {
    const row = this.getRowByIdTx(tx, id, options)
    return rowToAgentWorkspace(row)
  }

  getRowForSessionTx(tx: DbOrTx, id: string, options: AgentWorkspaceLookupOptions = {}) {
    this.assertNotDeleting(id)
    return this.getRowByIdTx(tx, id, options)
  }

  getRowByIdTx(tx: DbOrTx, id: string, options: AgentWorkspaceLookupOptions = {}): AgentWorkspaceRow {
    const predicate = options.includeSystem
      ? eq(agentWorkspaceTable.id, id)
      : and(eq(agentWorkspaceTable.id, id), eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.USER))
    const [row] = tx.select().from(agentWorkspaceTable).where(predicate).limit(1).all()
    if (!row) throw DataApiErrorFactory.notFound('Workspace', id)
    return row
  }

  getReferences(id: string): AgentWorkspaceReferences {
    const db = application.get('DbService').getDb()
    this.getRowByIdTx(db, id)

    const [{ total: sessionTotal }] = db
      .select({ total: count() })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.workspaceId, id), ordinarySessionPurposeFilter))
      .all()
    const sessions = db
      .select({ id: sessionsTable.id, name: sessionsTable.name })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.workspaceId, id), ordinarySessionPurposeFilter))
      .orderBy(desc(sessionsTable.lastActivityAt), asc(sessionsTable.id))
      .limit(AGENT_WORKSPACE_REFERENCE_PREVIEW_LIMIT)
      .all()
    const channels = agentChannelService.listWorkspaceReferencesTx(db, id)
    const tasks = getDataService('AgentTaskService').listWorkspaceReferencesTx(db, id)

    return {
      sessions: buildReferenceList(sessions, sessionTotal),
      channels: buildReferenceList(channels),
      tasks: buildReferenceList(tasks)
    }
  }

  findOrCreateByPath(rawPath: string, options: { name?: string; icon?: string | null } = {}): AgentWorkspaceEntity {
    return this.findOrCreateByPathResult(rawPath, options).workspace
  }

  findOrCreateByPathResult(
    rawPath: string,
    options: { name?: string; icon?: string | null } = {}
  ): FindOrCreateAgentWorkspaceResult {
    const workspacePath = this.normalizeWorkspacePath(rawPath)
    const result = withSqliteErrors(
      () =>
        application
          .get('DbService')
          .withWriteTx((tx) => this.findOrCreateRowByNormalizedPathTx(tx, workspacePath, options)),
      {
        ...defaultHandlersFor('Workspace', workspacePath),
        unique: () => DataApiErrorFactory.conflict(`Workspace path '${workspacePath}' already exists`, 'Workspace')
      }
    )
    if (result.created)
      notifyDataApiDataChange([{ endpoint: '/agent-workspaces', kind: 'membership', entityIds: [result.row.id] }])
    return { workspace: rowToAgentWorkspace(result.row), created: result.created }
  }

  findOrCreateByPathTx(
    tx: DbOrTx,
    rawPath: string,
    options: { name?: string; icon?: string | null } = {}
  ): AgentWorkspaceEntity {
    const workspacePath = this.normalizeWorkspacePath(rawPath)
    const result = withSqliteErrors(() => this.findOrCreateRowByNormalizedPathTx(tx, workspacePath, options), {
      ...defaultHandlersFor('Workspace', workspacePath),
      unique: () => DataApiErrorFactory.conflict(`Workspace path '${workspacePath}' already exists`, 'Workspace')
    })
    return rowToAgentWorkspace(result.row)
  }

  createManagedProjectWorkspaceTx(tx: DbOrTx, rawPath: string, options: { name: string }): AgentWorkspaceEntity {
    const workspacePath = this.normalizeWorkspacePath(rawPath)
    const result = this.findOrCreateRowByNormalizedPathTx(tx, workspacePath, options)
    if (!result.created) {
      throw DataApiErrorFactory.conflict(`Workspace path '${workspacePath}' already exists`, 'Workspace')
    }
    return rowToAgentWorkspace(result.row)
  }

  private findOrCreateRowByNormalizedPathTx(
    tx: DbOrTx,
    workspacePath: string,
    options: { name?: string; icon?: string | null } = {}
  ): { row: AgentWorkspaceRow; created: boolean } {
    const [existing] = tx
      .select()
      .from(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.path, workspacePath))
      .limit(1)
      .all()
    if (existing) {
      // Idempotent find branch: POST/find-or-create never renames an existing workspace.
      // Callers that want to rename must use PATCH /agent-workspaces/:workspaceId.
      if (AgentWorkspaceTypeSchema.parse(existing.type) === AGENT_WORKSPACE_TYPE.USER) {
        return { row: existing, created: false }
      }
      throw DataApiErrorFactory.conflict(`Workspace path '${workspacePath}' already exists`, 'Workspace')
    }

    const id = uuidv4()
    const name = options.name?.trim() || defaultWorkspaceName(workspacePath)
    const icon = options.icon ?? null
    const row = insertWithOrderKey(
      tx,
      agentWorkspaceTable,
      { id, name, path: workspacePath, icon, type: AGENT_WORKSPACE_TYPE.USER },
      { pkColumn: agentWorkspaceTable.id, position: 'first' }
    ) as AgentWorkspaceRow
    return { row, created: true }
  }

  createSystemWorkspaceForSessionTx(tx: DbOrTx, input: { sessionId: string; createdAt: number }): AgentWorkspaceEntity {
    const workspacePath = this.normalizeWorkspacePath(
      this.buildSystemWorkspacePath(
        application.getPath('feature.agents.system_workspaces'),
        input.sessionId,
        input.createdAt
      )
    )
    const row = withSqliteErrors(
      () =>
        insertWithOrderKey(
          tx,
          agentWorkspaceTable,
          {
            id: uuidv4(),
            name: defaultWorkspaceName(workspacePath),
            path: workspacePath,
            type: AGENT_WORKSPACE_TYPE.SYSTEM
          },
          { pkColumn: agentWorkspaceTable.id, position: 'first' }
        ) as AgentWorkspaceRow,
      {
        ...defaultHandlersFor('Workspace', workspacePath),
        unique: () =>
          DataApiErrorFactory.conflict(`System workspace already exists for session ${input.sessionId}`, 'Workspace')
      }
    )
    return rowToAgentWorkspace(row)
  }

  update(id: string, dto: UpdateAgentWorkspaceDto): AgentWorkspaceEntity {
    const { workspace, effects } = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          const result = this.updateTx(tx, id, dto)
          const project = result.renamed ? findProjectTx(tx, id) : undefined
          if (project) {
            advanceProjectRevisionTx(tx, project)
            result.effects.push(
              { endpoint: '/pa/scopes', kind: 'projection', entityIds: [id] },
              { endpoint: '/pa/schedules', kind: 'projection' }
            )
          }
          return result
        }),
      defaultHandlersFor('Workspace', id)
    )
    notifyDataApiDataChange(effects)
    return workspace
  }

  updateTx(tx: DbOrTx, id: string, dto: UpdateAgentWorkspaceDto) {
    this.assertNotDeleting(id)
    const patch: { name?: string; icon?: string | null } = {}
    if (dto.name !== undefined) patch.name = normalizeWorkspaceName(dto.name)
    if (dto.icon !== undefined) patch.icon = dto.icon
    if (Object.keys(patch).length === 0) {
      throw DataApiErrorFactory.validation({ name: ['At least one workspace field must be provided'] })
    }
    const previous = this.getRowByIdTx(tx, id)
    const updated = tx
      .update(agentWorkspaceTable)
      .set(patch)
      .where(and(eq(agentWorkspaceTable.id, id), eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.USER)))
      .returning()
      .get()
    if (!updated) throw DataApiErrorFactory.notFound('Workspace', id)
    const affectedSessionIds = tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.workspaceId, id), ordinarySessionPurposeFilter))
      .all()
      .map((session) => session.id)
    const effects: DataApiDataChangeEffect[] = [
      { endpoint: '/agent-workspaces', kind: 'projection', entityIds: [id] },
      { endpoint: '/agent-workspaces/:workspaceId', entityIds: [id] },
      {
        endpoint: '/agent-sessions',
        kind: 'projection',
        ...(affectedSessionIds.length > 0 ? { entityIds: affectedSessionIds } : {})
      },
      ...(affectedSessionIds.length > 0
        ? [{ endpoint: '/agent-sessions/:sessionId' as const, entityIds: affectedSessionIds }]
        : [])
    ]
    return { workspace: rowToAgentWorkspace(updated), renamed: previous.name !== updated.name, effects }
  }

  deleteByIdTx(tx: DbOrTx, id: string): void {
    this.assertWorkspaceNotProjectTx(tx, id)
    const [row] = tx
      .delete(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.id, id))
      .returning({ id: agentWorkspaceTable.id })
      .all()
    if (!row) throw DataApiErrorFactory.notFound('Workspace', id)
    pinService.purgeForEntityTx(tx, 'workspace', id)
    pluginStorageService.purgeForEntityTx(tx, 'workspace', id)
  }

  reorder(id: string, anchor: OrderRequest): void {
    application.get('DbService').withWriteTx((tx) => this.reorderTx(tx, id, anchor))
    notifyDataApiDataChange([{ endpoint: '/pa/scopes', kind: 'order', dimension: 'orderKey' }])
  }

  reorderTx(tx: DbOrTx, id: string, anchor: OrderRequest): void {
    this.assertUserWorkspaceExistsTx(tx, id)
    this.assertUserAnchorExistsTx(tx, anchor)
    applyMoves(tx, agentWorkspaceTable, [{ id, anchor }], { pkColumn: agentWorkspaceTable.id })
  }

  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    application.get('DbService').withWriteTx((tx) => this.reorderBatchTx(tx, moves))
    notifyDataApiDataChange([{ endpoint: '/pa/scopes', kind: 'order', dimension: 'orderKey' }])
  }

  reorderBatchTx(tx: DbOrTx, moves: Array<{ id: string; anchor: OrderRequest }>): void {
    for (const move of moves) {
      this.assertUserWorkspaceExistsTx(tx, move.id)
      this.assertUserAnchorExistsTx(tx, move.anchor)
    }
    applyMoves(tx, agentWorkspaceTable, moves, { pkColumn: agentWorkspaceTable.id })
  }

  private assertUserWorkspaceExistsTx(tx: DbOrTx, id: string): void {
    const [target] = tx
      .select({ id: agentWorkspaceTable.id })
      .from(agentWorkspaceTable)
      .where(and(eq(agentWorkspaceTable.id, id), eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.USER)))
      .limit(1)
      .all()
    if (!target) throw DataApiErrorFactory.notFound('Workspace', id)
  }

  private assertUserAnchorExistsTx(tx: DbOrTx, anchor: OrderRequest): void {
    const anchorId = 'before' in anchor ? anchor.before : 'after' in anchor ? anchor.after : undefined
    if (!anchorId) return
    this.assertUserWorkspaceExistsTx(tx, anchorId)
  }
}

export const agentWorkspaceService = new AgentWorkspaceService()

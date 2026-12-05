import path from 'path'

import { and, asc, count, desc, eq, exists, inArray, ne, notExists, or, sql } from 'drizzle-orm'
import { chunk } from 'es-toolkit'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentChannelTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable as sessionsTable } from '@data/db/schemas/agentSession'
import { type AgentWorkspaceRow, agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable } from '@data/db/schemas/job'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { artifactService } from '@data/services/ArtifactService'
import { getDataService } from '@data/services/dataServiceRegistry'
import { pinService } from '@data/services/PinService'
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

const SQLITE_INARRAY_CHUNK = 500

export class AgentWorkspaceService {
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
      .where(eq(sessionsTable.workspaceId, id))
      .all()
    const sessions = db
      .select({ id: sessionsTable.id, name: sessionsTable.name })
      .from(sessionsTable)
      .where(eq(sessionsTable.workspaceId, id))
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

  findOrCreateByPath(rawPath: string, options: { name?: string } = {}): AgentWorkspaceEntity {
    return this.findOrCreateByPathResult(rawPath, options).workspace
  }

  findOrCreateByPathResult(rawPath: string, options: { name?: string } = {}): FindOrCreateAgentWorkspaceResult {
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

  findOrCreateByPathTx(tx: DbOrTx, rawPath: string, options: { name?: string } = {}): AgentWorkspaceEntity {
    const workspacePath = this.normalizeWorkspacePath(rawPath)
    const result = withSqliteErrors(() => this.findOrCreateRowByNormalizedPathTx(tx, workspacePath, options), {
      ...defaultHandlersFor('Workspace', workspacePath),
      unique: () => DataApiErrorFactory.conflict(`Workspace path '${workspacePath}' already exists`, 'Workspace')
    })
    return rowToAgentWorkspace(result.row)
  }

  private findOrCreateRowByNormalizedPathTx(
    tx: DbOrTx,
    workspacePath: string,
    options: { name?: string } = {}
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
    const row = insertWithOrderKey(
      tx,
      agentWorkspaceTable,
      { id, name, path: workspacePath, type: AGENT_WORKSPACE_TYPE.USER },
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

  /**
   * System workspace rows registered for the given sessions, matched by each
   * session's deterministic path. Sessions without a registered row are omitted.
   */
  findSystemWorkspacesForSessionsTx(
    tx: DbOrTx,
    sessions: ReadonlyArray<{ sessionId: string; createdAt: number }>
  ): Array<{ sessionId: string; workspace: AgentWorkspaceEntity }> {
    const sessionByPath = new Map(
      sessions.map((session) => [
        this.normalizeWorkspacePath(
          this.buildSystemWorkspacePath(
            application.getPath('feature.agents.system_workspaces'),
            session.sessionId,
            session.createdAt
          )
        ),
        session.sessionId
      ])
    )
    if (sessionByPath.size === 0) return []
    return chunk([...sessionByPath.keys()], SQLITE_INARRAY_CHUNK).flatMap((pathChunk) =>
      tx
        .select()
        .from(agentWorkspaceTable)
        .where(
          and(eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.SYSTEM), inArray(agentWorkspaceTable.path, pathChunk))
        )
        .all()
        .flatMap((row) => {
          const sessionId = sessionByPath.get(row.path)
          return sessionId ? [{ sessionId, workspace: rowToAgentWorkspace(row) }] : []
        })
    )
  }

  /**
   * Find the system workspace row that belongs to a session by its
   * deterministic path, or undefined when it was already deleted. Used when a
   * session with messages switches back to a system workspace: the row kept
   * from the earlier user-workspace switch is reused instead of conflicting
   * on the unique path.
   */
  findSystemWorkspaceForSessionTx(
    tx: DbOrTx,
    input: { sessionId: string; createdAt: number }
  ): AgentWorkspaceEntity | undefined {
    const workspacePath = this.normalizeWorkspacePath(
      this.buildSystemWorkspacePath(
        application.getPath('feature.agents.system_workspaces'),
        input.sessionId,
        input.createdAt
      )
    )
    const [row] = tx
      .select()
      .from(agentWorkspaceTable)
      .where(
        and(eq(agentWorkspaceTable.path, workspacePath), eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.SYSTEM))
      )
      .limit(1)
      .all()
    return row ? rowToAgentWorkspace(row) : undefined
  }

  update(id: string, dto: UpdateAgentWorkspaceDto): AgentWorkspaceEntity {
    const row = withSqliteErrors(
      () =>
        application.get('DbService').withWriteTx((tx) => {
          this.getRowByIdTx(tx, id)
          const [updated] = tx
            .update(agentWorkspaceTable)
            .set({ name: normalizeWorkspaceName(dto.name) })
            .where(and(eq(agentWorkspaceTable.id, id), eq(agentWorkspaceTable.type, AGENT_WORKSPACE_TYPE.USER)))
            .returning()
            .all()
          return updated
        }),
      defaultHandlersFor('Workspace', id)
    )
    if (!row) throw DataApiErrorFactory.notFound('Workspace', id)
    return rowToAgentWorkspace(row)
  }

  deleteByIdTx(tx: DbOrTx, id: string): void {
    const [row] = tx
      .delete(agentWorkspaceTable)
      .where(eq(agentWorkspaceTable.id, id))
      .returning({ id: agentWorkspaceTable.id })
      .all()
    if (!row) throw DataApiErrorFactory.notFound('Workspace', id)
    pinService.purgeForEntityTx(tx, 'workspace', id)
  }

  /**
   * Delete a workspace row only while nothing references it: sessions (whose
   * FK cascades on delete), channels, and task schedules all keep the row
   * alive. A referenced — or already missing — row is left in place.
   *
   * Used by cleanup paths (e.g. agent deletion dropping an auto-provisioned
   * heartbeat workspace) where the row may have been reused by, or shared
   * with, user data: deleting a referenced row would cascade unrelated
   * sessions and leave dangling template references.
   *
   * @param expectedPath Only delete when the row still points at this owned directory.
   * @returns Whether the row was deleted.
   */
  deleteIfUnreferencedTx(tx: DbOrTx, id: string, expectedPath?: string): boolean {
    const [row] = tx
      .select({ id: agentWorkspaceTable.id })
      .from(agentWorkspaceTable)
      .where(
        and(
          eq(agentWorkspaceTable.id, id),
          expectedPath === undefined ? undefined : eq(agentWorkspaceTable.path, expectedPath)
        )
      )
      .limit(1)
      .all()
    if (!row) return false

    const [session] = tx
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(eq(sessionsTable.workspaceId, id))
      .limit(1)
      .all()
    if (session) return false
    if (agentChannelService.listWorkspaceReferencesTx(tx, id).length > 0) return false
    if (getDataService('AgentTaskService').listWorkspaceReferencesTx(tx, id).length > 0) return false

    this.deleteByIdTx(tx, id)
    return true
  }

  reorder(id: string, anchor: OrderRequest): void {
    application.get('DbService').withWriteTx((tx) => this.reorderTx(tx, id, anchor))
  }

  reorderTx(tx: DbOrTx, id: string, anchor: OrderRequest): void {
    this.assertUserWorkspaceExistsTx(tx, id)
    this.assertUserAnchorExistsTx(tx, anchor)
    applyMoves(tx, agentWorkspaceTable, [{ id, anchor }], { pkColumn: agentWorkspaceTable.id })
  }

  reorderBatch(moves: Array<{ id: string; anchor: OrderRequest }>): void {
    if (moves.length === 0) return
    application.get('DbService').withWriteTx((tx) => this.reorderBatchTx(tx, moves))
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

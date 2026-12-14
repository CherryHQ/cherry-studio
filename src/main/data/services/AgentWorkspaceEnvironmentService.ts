import path from 'path'

import { and, asc, desc, eq, isNull, notExists } from 'drizzle-orm'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { agentSessionTable as sessionsTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import {
  type AgentWorkspaceEnvironmentRow,
  agentWorkspaceEnvironmentTable
} from '@data/db/schemas/agentWorkspaceEnvironment'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { timestampToISO } from '@data/services/utils/rowMappers'
import { createPathContainmentCheck } from '@main/utils/file'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AgentWorkspaceEnvironmentEntity } from '@shared/data/api/schemas/agentWorkspaceEnvironments'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

export function rowToAgentWorkspaceEnvironment(row: AgentWorkspaceEnvironmentRow): AgentWorkspaceEnvironmentEntity {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    path: row.path,
    pluginId: row.pluginId,
    provisionerId: row.provisionerId,
    releasedAt: row.releasedAt != null ? timestampToISO(row.releasedAt) : null,
    createdAt: timestampToISO(row.createdAt),
    updatedAt: timestampToISO(row.updatedAt)
  }
}

function normalizeEnvironmentPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw DataApiErrorFactory.validation({ path: ['Workspace environment path is required'] })
  }
  if (!path.isAbsolute(trimmed)) {
    throw DataApiErrorFactory.validation({ path: ['Workspace environment path must be absolute'] })
  }
  const normalized = path.normalize(trimmed)
  const root = path.parse(normalized).root
  let end = normalized.length
  while (end > root.length && /[\\/]/.test(normalized[end - 1])) end -= 1
  return normalized.slice(0, end)
}

function defaultEnvironmentName(envPath: string): string {
  return path.basename(envPath) || envPath
}

export class AgentWorkspaceEnvironmentService {
  private readonly releasingIds = new Set<string>()

  acquireReleaseReservation(id: string): (() => void) | null {
    if (this.releasingIds.has(id)) return null
    this.releasingIds.add(id)
    let released = false
    return () => {
      if (released) return
      released = true
      this.releasingIds.delete(id)
    }
  }

  isReleasing(id: string): boolean {
    return this.releasingIds.has(id)
  }

  /** Verifies within an active write transaction that an environment exists, is active, and belongs to `workspaceId`. */
  assertBindableTx(tx: DbOrTx, id: string, workspaceId: string, operation: string): AgentWorkspaceEnvironmentEntity {
    const environment = this.getByIdTx(tx, id)
    if (environment.releasedAt !== null) {
      throw DataApiErrorFactory.invalidOperation(operation, 'workspace environment has already been released')
    }
    if (this.releasingIds.has(id)) {
      throw DataApiErrorFactory.invalidOperation(operation, 'workspace environment is being released')
    }
    if (environment.workspaceId !== workspaceId) {
      throw DataApiErrorFactory.invalidOperation(operation, 'workspace environment does not belong to target workspace')
    }
    return environment
  }
  createTx(
    tx: DbOrTx,
    input: {
      readonly workspaceId: string
      readonly path: string
      readonly name?: string
      readonly pluginId: string
      readonly provisionerId: string
      readonly provisionerStateJson?: string | null
    }
  ): AgentWorkspaceEnvironmentEntity {
    const parent = agentWorkspaceService.getByIdTx(tx, input.workspaceId, { includeSystem: true })
    if (parent.type !== AGENT_WORKSPACE_TYPE.USER) {
      throw DataApiErrorFactory.invalidOperation(
        'create workspace environment',
        'environment workspace must be a user workspace'
      )
    }
    const normalizedPath = normalizeEnvironmentPath(input.path)
    const name = input.name?.trim() || defaultEnvironmentName(normalizedPath)
    const pluginId = input.pluginId.trim()
    const provisionerId = input.provisionerId.trim()
    if (!pluginId || !provisionerId) {
      throw DataApiErrorFactory.validation({ pluginId: ['Plugin and provisioner ids are required'] })
    }
    const id = uuidv4()
    const now = Date.now()
    const [row] = withSqliteErrors(
      () =>
        tx
          .insert(agentWorkspaceEnvironmentTable)
          .values({
            id,
            workspaceId: parent.id,
            name,
            path: normalizedPath,
            pluginId,
            provisionerId,
            provisionerStateJson: input.provisionerStateJson ?? null,
            releasedAt: null,
            createdAt: now,
            updatedAt: now
          })
          .returning()
          .all(),
      defaultHandlersFor('WorkspaceEnvironment', normalizedPath)
    )
    return rowToAgentWorkspaceEnvironment(row)
  }

  getById(id: string): AgentWorkspaceEnvironmentEntity {
    return this.getByIdTx(application.get('DbService').getDb(), id)
  }

  getByIdTx(tx: DbOrTx, id: string): AgentWorkspaceEnvironmentEntity {
    const [row] = tx
      .select()
      .from(agentWorkspaceEnvironmentTable)
      .where(eq(agentWorkspaceEnvironmentTable.id, id))
      .limit(1)
      .all()
    if (!row) throw DataApiErrorFactory.notFound('WorkspaceEnvironment', id)
    return rowToAgentWorkspaceEnvironment(row)
  }

  /** Host-owned opaque provisioner state stored alongside the environment record. */
  getProvisionerState(id: string): unknown {
    const [row] = application
      .get('DbService')
      .getDb()
      .select({ provisionerStateJson: agentWorkspaceEnvironmentTable.provisionerStateJson })
      .from(agentWorkspaceEnvironmentTable)
      .where(eq(agentWorkspaceEnvironmentTable.id, id))
      .limit(1)
      .all()
    if (!row?.provisionerStateJson) return undefined
    try {
      return JSON.parse(row.provisionerStateJson) as unknown
    } catch {
      return undefined
    }
  }

  /** Unreleased environments created under `workspaceId`, newest first. */
  listActiveByWorkspace(workspaceId: string): AgentWorkspaceEnvironmentEntity[] {
    return application
      .get('DbService')
      .getDb()
      .select()
      .from(agentWorkspaceEnvironmentTable)
      .where(
        and(
          eq(agentWorkspaceEnvironmentTable.workspaceId, workspaceId),
          isNull(agentWorkspaceEnvironmentTable.releasedAt)
        )
      )
      .orderBy(desc(agentWorkspaceEnvironmentTable.createdAt), asc(agentWorkspaceEnvironmentTable.id))
      .all()
      .map(rowToAgentWorkspaceEnvironment)
  }

  /** Unreleased environments provisioned by `pluginId`. */
  listActiveByPlugin(pluginId: string): AgentWorkspaceEnvironmentEntity[] {
    return application
      .get('DbService')
      .getDb()
      .select()
      .from(agentWorkspaceEnvironmentTable)
      .where(
        and(eq(agentWorkspaceEnvironmentTable.pluginId, pluginId), isNull(agentWorkspaceEnvironmentTable.releasedAt))
      )
      .orderBy(asc(agentWorkspaceEnvironmentTable.createdAt), asc(agentWorkspaceEnvironmentTable.id))
      .all()
      .map(rowToAgentWorkspaceEnvironment)
  }

  /** All environments provisioned by `pluginId`, including `keepFiles`-released rows. */
  listAllByPlugin(pluginId: string): AgentWorkspaceEnvironmentEntity[] {
    return application
      .get('DbService')
      .getDb()
      .select()
      .from(agentWorkspaceEnvironmentTable)
      .where(eq(agentWorkspaceEnvironmentTable.pluginId, pluginId))
      .orderBy(asc(agentWorkspaceEnvironmentTable.createdAt), asc(agentWorkspaceEnvironmentTable.id))
      .all()
      .map(rowToAgentWorkspaceEnvironment)
  }

  /** Paths of all unreleased environments across workspaces. */
  listActivePaths(): string[] {
    return application
      .get('DbService')
      .getDb()
      .select({ path: agentWorkspaceEnvironmentTable.path })
      .from(agentWorkspaceEnvironmentTable)
      .where(isNull(agentWorkspaceEnvironmentTable.releasedAt))
      .all()
      .map((row) => row.path)
  }

  /** True when an existing `agent_workspace` row equals or sits inside `targetPath` (canonical, segment-aware). */
  isClaimedByWorkspace(targetPath: string): boolean {
    const workspaces = application
      .get('DbService')
      .getDb()
      .select({ path: agentWorkspaceTable.path })
      .from(agentWorkspaceTable)
      .all()
    if (workspaces.length === 0) return false
    const contains = createPathContainmentCheck([targetPath], new Map())
    return workspaces.some((row) => contains(row.path))
  }

  /** Unreleased environments with no bound session rows (neither active nor trashed) and no ordinary workspace claim. */
  listUnreferenced(): AgentWorkspaceEnvironmentEntity[] {
    const db = application.get('DbService').getDb()
    const rows = db
      .select()
      .from(agentWorkspaceEnvironmentTable)
      .where(
        and(
          isNull(agentWorkspaceEnvironmentTable.releasedAt),
          notExists(
            db
              .select({ id: sessionsTable.id })
              .from(sessionsTable)
              .where(eq(sessionsTable.environmentId, agentWorkspaceEnvironmentTable.id))
          ),
          notExists(
            db
              .select({ id: agentWorkspaceTable.id })
              .from(agentWorkspaceTable)
              .where(eq(agentWorkspaceTable.path, agentWorkspaceEnvironmentTable.path))
          )
        )
      )
      .orderBy(asc(agentWorkspaceEnvironmentTable.createdAt), asc(agentWorkspaceEnvironmentTable.id))
      .all()
    if (rows.length === 0) return []
    const workspacePaths = db
      .select({ path: agentWorkspaceTable.path })
      .from(agentWorkspaceTable)
      .all()
      .map((row) => row.path)
    return rows
      .filter((row) => {
        if (workspacePaths.length === 0) return true
        const contains = createPathContainmentCheck([row.path], new Map())
        return !workspacePaths.some((wsPath) => contains(wsPath))
      })
      .map(rowToAgentWorkspaceEnvironment)
  }

  listSessionUsage(environmentId: string): Array<{ id: string; trashed: boolean }> {
    return application
      .get('DbService')
      .getDb()
      .select({ id: sessionsTable.id, deletedAt: sessionsTable.deletedAt })
      .from(sessionsTable)
      .where(eq(sessionsTable.environmentId, environmentId))
      .all()
      .map((row) => ({ id: row.id, trashed: row.deletedAt !== null }))
  }

  markReleasedTx(tx: DbOrTx, id: string, releasedAt = Date.now()): boolean {
    const result = tx
      .update(agentWorkspaceEnvironmentTable)
      .set({ releasedAt, provisionerStateJson: null, updatedAt: releasedAt })
      .where(and(eq(agentWorkspaceEnvironmentTable.id, id), isNull(agentWorkspaceEnvironmentTable.releasedAt)))
      .run()
    return result.changes > 0
  }

  deleteById(id: string): boolean {
    return application.get('DbService').withWriteTx((tx) => this.deleteByIdTx(tx, id))
  }

  deleteByIdTx(tx: DbOrTx, id: string): boolean {
    const result = tx.delete(agentWorkspaceEnvironmentTable).where(eq(agentWorkspaceEnvironmentTable.id, id)).run()
    if (result.changes > 0) {
      pluginStorageService.purgeForEntityTx(tx, 'workspace_environment', id)
    }
    return result.changes > 0
  }
}

export const agentWorkspaceEnvironmentService = new AgentWorkspaceEnvironmentService()

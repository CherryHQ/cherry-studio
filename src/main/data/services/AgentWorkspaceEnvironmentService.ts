import path from 'path'

import { and, asc, desc, eq, inArray, isNotNull, isNull, notExists } from 'drizzle-orm'
import { v4 as uuidv4 } from 'uuid'

import { application } from '@application'
import { agentSessionTable as sessionsTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import {
  type AgentWorkspaceEnvironmentRow,
  agentWorkspaceEnvironmentTable
} from '@data/db/schemas/agentWorkspaceEnvironment'
import { pluginTable } from '@data/db/schemas/plugin'
import { defaultHandlersFor, withSqliteErrors } from '@data/db/sqliteErrors'
import type { DbOrTx } from '@data/db/types'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { timestampToISO } from '@data/services/utils/rowMappers'
import { nearestExistingRealPathSync } from '@main/utils/file'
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

export function normalizeEnvironmentPath(rawPath: string): string {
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

export interface SafePathVariants {
  readonly resolved: string
  readonly variants: readonly string[]
  readonly canonical: boolean
}

export interface AgentWorkspaceEnvironmentBoundSession {
  readonly id: string
  readonly name: string
  readonly trashed: boolean
}

export interface AgentWorkspaceEnvironmentDetail extends AgentWorkspaceEnvironmentEntity {
  readonly workspaceName: string | null
  readonly workspacePath: string | null
  readonly boundSessions: AgentWorkspaceEnvironmentBoundSession[]
}

/** Resolves path variants while isolating per-path permission errors such as EACCES. */
export function resolvePathVariantsSafe(rawPath: string): SafePathVariants {
  const resolved = path.resolve(rawPath)
  try {
    const real = nearestExistingRealPathSync(resolved)
    return {
      resolved,
      variants: real === resolved ? [resolved] : [resolved, real],
      canonical: true
    }
  } catch {
    return { resolved, variants: [resolved], canonical: false }
  }
}

export function isSegmentContained(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export function containsResolvedPath(container: SafePathVariants, candidate: SafePathVariants): boolean {
  return container.variants.some((p) => candidate.variants.some((c) => isSegmentContained(p, c)))
}

export class AgentWorkspaceEnvironmentService {
  private readonly releasingIds = new Set<string>()

  // Pending fork journals live outside SQLite. Apply the same ownership checks as migration 0068 on recovery.
  resolveRollbackOwner({ pluginId, provisionerId }: Pick<AgentWorkspaceEnvironmentRow, 'pluginId' | 'provisionerId'>) {
    if (pluginId !== 'builtin.vcs' || provisionerId !== 'worktree') return { pluginId, provisionerId }
    const owners = application
      .get('DbService')
      .getDb()
      .select({ id: pluginTable.id, source: pluginTable.source })
      .from(pluginTable)
      .where(inArray(pluginTable.id, [pluginId, 'cherry.git']))
      .all()
    const compatible = owners.every(({ id, source }) => source === (id === pluginId ? 'builtin' : 'official'))
    return { pluginId: compatible ? 'cherry.git' : pluginId, provisionerId }
  }

  hasTrackedPath(directory: string): boolean {
    return Boolean(
      application
        .get('DbService')
        .getDb()
        .select({ id: agentWorkspaceEnvironmentTable.id })
        .from(agentWorkspaceEnvironmentTable)
        .where(eq(agentWorkspaceEnvironmentTable.path, normalizeEnvironmentPath(directory)))
        .get()
    )
  }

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

  /** Storage guards need path identity, including released rows that may still have files. */
  listStoragePaths() {
    const { id, path, releasedAt } = agentWorkspaceEnvironmentTable
    return application
      .get('DbService')
      .getDb()
      .select({ id, path, releasedAt })
      .from(agentWorkspaceEnvironmentTable)
      .all()
  }

  /** Unreleased environments across all workspaces with parent workspace metadata and bound sessions. */
  listAllActiveWithDetails(): AgentWorkspaceEnvironmentDetail[] {
    const db = application.get('DbService').getDb()
    const rows = db
      .select({
        environment: agentWorkspaceEnvironmentTable,
        workspaceName: agentWorkspaceTable.name,
        workspacePath: agentWorkspaceTable.path
      })
      .from(agentWorkspaceEnvironmentTable)
      .leftJoin(agentWorkspaceTable, eq(agentWorkspaceEnvironmentTable.workspaceId, agentWorkspaceTable.id))
      .where(isNull(agentWorkspaceEnvironmentTable.releasedAt))
      .orderBy(desc(agentWorkspaceEnvironmentTable.updatedAt), asc(agentWorkspaceEnvironmentTable.id))
      .all()
    if (rows.length === 0) return []

    const envIds = rows.map((row) => row.environment.id)
    const sessionRows = db
      .select({
        id: sessionsTable.id,
        name: sessionsTable.name,
        environmentId: sessionsTable.environmentId,
        deletedAt: sessionsTable.deletedAt
      })
      .from(sessionsTable)
      .where(inArray(sessionsTable.environmentId, envIds))
      .all()

    const sessionsByEnv = new Map<string, AgentWorkspaceEnvironmentBoundSession[]>()
    for (const session of sessionRows) {
      if (!session.environmentId) continue
      const list = sessionsByEnv.get(session.environmentId) ?? []
      list.push({ id: session.id, name: session.name, trashed: session.deletedAt !== null })
      sessionsByEnv.set(session.environmentId, list)
    }

    return rows.map(({ environment, workspaceName, workspacePath }) => ({
      ...rowToAgentWorkspaceEnvironment(environment),
      workspaceName: workspaceName ?? null,
      workspacePath: workspacePath ?? null,
      boundSessions: sessionsByEnv.get(environment.id) ?? []
    }))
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
    const target = resolvePathVariantsSafe(targetPath)
    // Conservatively treat inaccessible environment paths as potentially claimed rather than deleting them.
    if (!target.canonical) return true
    const workspaces = application
      .get('DbService')
      .getDb()
      .select({ path: agentWorkspaceTable.path })
      .from(agentWorkspaceTable)
      .all()
    if (workspaces.length === 0) return false
    return workspaces.some((row) => containsResolvedPath(target, resolvePathVariantsSafe(row.path)))
  }

  /** Maps each session ID in `sessionIds` to its bound `environmentId` when present. */
  listEnvironmentIdsBySessions(sessionIds: readonly string[]): Map<string, string> {
    if (sessionIds.length === 0) return new Map()
    const rows = application
      .get('DbService')
      .getDb()
      .select({ id: sessionsTable.id, environmentId: sessionsTable.environmentId })
      .from(sessionsTable)
      .where(and(inArray(sessionsTable.id, [...sessionIds]), isNotNull(sessionsTable.environmentId)))
      .all()
    const result = new Map<string, string>()
    for (const row of rows) {
      if (row.environmentId !== null) result.set(row.id, row.environmentId)
    }
    return result
  }

  /** Unreleased environments with no bound session rows (neither active nor trashed) and no ordinary workspace claim. */
  listUnreferenced(environmentIds?: readonly string[]): AgentWorkspaceEnvironmentEntity[] {
    const scopeIds = environmentIds ? [...new Set(environmentIds)] : undefined
    if (scopeIds && scopeIds.length === 0) return []
    const db = application.get('DbService').getDb()
    const rows = db
      .select()
      .from(agentWorkspaceEnvironmentTable)
      .where(
        and(
          ...(scopeIds ? [inArray(agentWorkspaceEnvironmentTable.id, scopeIds)] : []),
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
    const workspaceVariants = db
      .select({ path: agentWorkspaceTable.path })
      .from(agentWorkspaceTable)
      .all()
      .map((row) => resolvePathVariantsSafe(row.path))
    return rows
      .filter((row) => {
        const envVariants = resolvePathVariantsSafe(row.path)
        if (!envVariants.canonical) return false
        return !workspaceVariants.some((ws) => containsResolvedPath(envVariants, ws))
      })
      .map(rowToAgentWorkspaceEnvironment)
  }

  listSessionUsage(environmentId: string): Array<{ id: string; ownerSessionId: string | null; trashed: boolean }> {
    return application
      .get('DbService')
      .getDb()
      .select({
        id: sessionsTable.id,
        ownerSessionId: sessionsTable.ownerSessionId,
        deletedAt: sessionsTable.deletedAt
      })
      .from(sessionsTable)
      .where(eq(sessionsTable.environmentId, environmentId))
      .all()
      .map((row) => ({ id: row.id, ownerSessionId: row.ownerSessionId, trashed: row.deletedAt !== null }))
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

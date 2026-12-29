import { mkdtemp, rm, stat } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

import { application } from '@application'
import { type DomainEvent, domainEventBus } from '@data/db/domainEvents'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { installDataApiDomainEventProjector } from '@data/domainEventProjector'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { ErrorCode } from '@shared/data/api/errors'

const SYSTEM_WORKSPACE_CREATED_AT = Date.parse('2026-07-27T10:00:00Z')

// The data-service layer is synchronous under better-sqlite3: failing calls
// throw inline instead of rejecting a promise. Capture the thrown error so we
// can assert on its shape.
function captureError(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('Expected the call to throw, but it returned normally')
}

describe('AgentWorkspaceService', () => {
  const dbh = setupTestDatabase()
  const tempRoots: string[] = []

  beforeEach(() => {
    notifyDataApiDataChangeMock.mockClear()
    domainEventBus.clearForTests()
    installDataApiDomainEventProjector()
  })

  afterEach(async () => {
    domainEventBus.clearForTests()
    vi.restoreAllMocks()
    await Promise.all(tempRoots.splice(0).map((tempRoot) => rm(tempRoot, { recursive: true, force: true })))
  })

  function workspacePath(...segments: string[]) {
    return path.join('/tmp', 'cherry-workspace-service', ...segments)
  }

  async function findOrCreateWorkspace(rawPath: string, options: { name?: string; icon?: string | null } = {}) {
    return dbh.db.transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, rawPath, options))
  }

  it('owns the system workspace path policy', () => {
    const root = workspacePath('system')

    expect(agentWorkspaceService.buildSystemWorkspacePath(root, 'session-1', SYSTEM_WORKSPACE_CREATED_AT)).toBe(
      path.join(root, '2026-07-27', 'session-1')
    )
    expect(() =>
      agentWorkspaceService.buildSystemWorkspacePath(root, '../session-1', SYSTEM_WORKSPACE_CREATED_AT)
    ).toThrow(/invalid agent session id/i)
  })

  it('normalizes paths and dedupes rows by path', async () => {
    const rawPath = `${workspacePath('project', '..', 'project')}${path.sep}`
    const normalizedPath = workspacePath('project')

    const first = await findOrCreateWorkspace(rawPath)
    const second = await findOrCreateWorkspace(normalizedPath)

    expect(second.id).toBe(first.id)
    expect(first).toMatchObject({
      name: 'project',
      path: normalizedPath,
      type: 'user'
    })

    const rows = await dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.path, normalizedPath))
    expect(rows).toHaveLength(1)
  })

  it('keeps the existing name on find-or-create path hits', async () => {
    const rawPath = workspacePath('idempotent')
    const first = await findOrCreateWorkspace(rawPath, { name: 'Original' })
    const second = await findOrCreateWorkspace(rawPath, { name: 'Ignored Rename' })

    expect(second).toMatchObject({
      id: first.id,
      name: 'Original',
      path: first.path
    })

    const rows = await dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.path, first.path))
    expect(rows).toHaveLength(1)
    expect(rows[0].name).toBe('Original')
  })

  it('hides system workspaces from the default list and get APIs', async () => {
    const userWorkspace = await findOrCreateWorkspace(workspacePath('user-project'))
    const systemWorkspace = dbh.db.transaction((tx) =>
      agentWorkspaceService.createSystemWorkspaceForSessionTx(tx, {
        sessionId: 'system-hidden-session',
        createdAt: SYSTEM_WORKSPACE_CREATED_AT
      })
    )

    expect(captureError(() => agentWorkspaceService.getById(systemWorkspace.id))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    expect(agentWorkspaceService.getById(systemWorkspace.id, { includeSystem: true })).toMatchObject({
      id: systemWorkspace.id,
      type: 'system'
    })
    expect(agentWorkspaceService.list().map((workspace) => workspace.id)).toEqual([userWorkspace.id])
  })

  it('does not return a system workspace from findOrCreateByPath', async () => {
    const systemWorkspace = dbh.db.transaction((tx) =>
      agentWorkspaceService.createSystemWorkspaceForSessionTx(tx, {
        sessionId: 'system-path-session',
        createdAt: SYSTEM_WORKSPACE_CREATED_AT
      })
    )

    expect(captureError(() => agentWorkspaceService.findOrCreateByPath(systemWorkspace.path))).toMatchObject({
      code: ErrorCode.CONFLICT
    })
  })

  it('rejects relative workspace paths', async () => {
    await expect(findOrCreateWorkspace('relative/project')).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR
    })
  })

  it('throws not found for missing workspaces', async () => {
    expect(captureError(() => agentWorkspaceService.getById('missing-workspace'))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
  })

  it('returns database workspace data without consulting the backing directory', async () => {
    const workspace = await findOrCreateWorkspace(workspacePath('db-only'))

    expect(agentWorkspaceService.getById(workspace.id)).toMatchObject({
      id: workspace.id,
      path: workspace.path
    })
  })

  it('rejects updates to hidden system workspaces without mutating the row', async () => {
    const systemWorkspace = dbh.db.transaction((tx) =>
      agentWorkspaceService.createSystemWorkspaceForSessionTx(tx, {
        sessionId: 'system-update-session',
        createdAt: SYSTEM_WORKSPACE_CREATED_AT
      })
    )

    expect(captureError(() => agentWorkspaceService.update(systemWorkspace.id, { name: 'Renamed' }))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })

    expect(agentWorkspaceService.getById(systemWorkspace.id, { includeSystem: true })).toMatchObject({
      id: systemWorkspace.id,
      name: systemWorkspace.name,
      type: 'system'
    })
  })

  it('creates system workspace rows without creating the backing directory', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cherry-system-workspace-'))
    tempRoots.push(root)
    vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      if (key === 'feature.agents.system_workspaces') {
        return filename ? path.join(root, 'Agents', 'system', filename) : path.join(root, 'Agents', 'system')
      }
      return filename ? path.join('/mock', key, filename) : path.join('/mock', key)
    })

    const workspace = dbh.db.transaction((tx) =>
      agentWorkspaceService.createSystemWorkspaceForSessionTx(tx, {
        sessionId: 'session-system',
        createdAt: SYSTEM_WORKSPACE_CREATED_AT
      })
    )

    expect(workspace).toMatchObject({
      type: 'system'
    })
    await expect(stat(workspace.path)).rejects.toThrow()
  })

  it('translates findOrCreateByPathTx unique races to conflict errors', async () => {
    const workspacePathValue = workspacePath('race')
    await findOrCreateWorkspace(workspacePathValue)

    // better-sqlite3 query builders execute synchronously via `.all()`, so the
    // racing tx stub resolves both the existing-row check and the boundary-key
    // lookup to an empty result set, forcing the code path into the real insert
    // below (which hits the UNIQUE constraint on the already-created row).
    const emptyResult = { all: () => [] }
    const limitable = { limit: () => emptyResult }
    const afterWhere = { ...limitable, ...emptyResult, orderBy: () => limitable }
    const racingTx = {
      select: () => ({
        from: () => ({
          where: () => afterWhere,
          orderBy: () => limitable,
          limit: () => emptyResult
        })
      }),
      insert: dbh.db.insert.bind(dbh.db)
    }

    // findOrCreateByPathTx is synchronous under better-sqlite3; the translated
    // unique violation is thrown inline rather than as a rejected promise.
    try {
      agentWorkspaceService.findOrCreateByPathTx(racingTx as never, workspacePathValue)
      throw new Error('expected findOrCreateByPathTx to throw a conflict error')
    } catch (error) {
      expect(error).toMatchObject({ code: ErrorCode.CONFLICT })
    }
  })

  it('rejects findOrCreateByPathTx when the existing path belongs to a system workspace', async () => {
    const workspace = dbh.db.transaction((tx) =>
      agentWorkspaceService.createSystemWorkspaceForSessionTx(tx, {
        sessionId: 'session-system-collision',
        createdAt: SYSTEM_WORKSPACE_CREATED_AT
      })
    )

    // better-sqlite3 transactions run synchronously, so the conflict thrown by
    // findOrCreateByPathTx propagates out of db.transaction() inline.
    try {
      dbh.db.transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, workspace.path))
      throw new Error('expected findOrCreateByPathTx to throw a conflict error')
    } catch (error) {
      expect(error).toMatchObject({ code: ErrorCode.CONFLICT })
    }
  })

  it('rejects workspace rows whose type violates the database CHECK constraint', async () => {
    const invalidPath = workspacePath('invalid-type')

    await expect(
      dbh.db.insert(agentWorkspaceTable).values({
        id: 'workspace-invalid-type',
        name: 'Invalid Type',
        path: invalidPath,
        type: 'invalid' as never,
        orderKey: 'a0'
      })
    ).rejects.toThrow(/CHECK constraint failed/)

    const rows = await dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.path, invalidPath))
    expect(rows).toHaveLength(0)
  })

  it('reorders workspaces with single and batch moves', async () => {
    const first = await findOrCreateWorkspace(workspacePath('first'))
    const second = await findOrCreateWorkspace(workspacePath('second'))
    const third = await findOrCreateWorkspace(workspacePath('third'))

    agentWorkspaceService.reorder(first.id, { position: 'first' })
    let workspaces = agentWorkspaceService.list()
    expect(workspaces.map((workspace) => workspace.id)).toEqual([first.id, third.id, second.id])

    agentWorkspaceService.reorderBatch([
      { id: second.id, anchor: { before: first.id } },
      { id: third.id, anchor: { position: 'last' } }
    ])
    workspaces = agentWorkspaceService.list()
    expect(workspaces.map((workspace) => workspace.id)).toEqual([second.id, first.id, third.id])
  })

  it('does not reorder hidden system workspaces as user workspace targets or anchors', async () => {
    const first = await findOrCreateWorkspace(workspacePath('first'))
    const second = await findOrCreateWorkspace(workspacePath('second'))
    const systemWorkspace = dbh.db.transaction((tx) =>
      agentWorkspaceService.createSystemWorkspaceForSessionTx(tx, {
        sessionId: 'system-anchor-session',
        createdAt: SYSTEM_WORKSPACE_CREATED_AT
      })
    )

    expect(captureError(() => agentWorkspaceService.reorder(first.id, { before: systemWorkspace.id }))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    expect(
      captureError(() => agentWorkspaceService.reorderBatch([{ id: systemWorkspace.id, anchor: { before: first.id } }]))
    ).toMatchObject({ code: ErrorCode.NOT_FOUND })

    const workspaces = agentWorkspaceService.list()
    expect(workspaces.map((workspace) => workspace.id)).toEqual([second.id, first.id])
  })

  it('persists optional icons on create and preserves them on idempotent lookups', async () => {
    const withIcon = await findOrCreateWorkspace(workspacePath('with-icon'), {
      name: 'Rocket Repo',
      icon: 'lucide:rocket'
    })
    expect(withIcon.icon).toBe('lucide:rocket')

    const duplicate = await findOrCreateWorkspace(workspacePath('with-icon'), {
      name: 'Ignored',
      icon: 'emoji:📦'
    })
    expect(duplicate.id).toBe(withIcon.id)
    expect(duplicate.name).toBe('Rocket Repo')
    expect(duplicate.icon).toBe('lucide:rocket')

    const withoutIcon = await findOrCreateWorkspace(workspacePath('without-icon'))
    expect(withoutIcon.icon).toBeNull()
  })

  it('updates workspace name and icon independently, clears icon, and notifies referencing sessions', async () => {
    const created = await findOrCreateWorkspace(workspacePath('update-icon'), {
      name: 'Initial',
      icon: 'lucide:folder'
    })
    await dbh.db.insert(agentSessionTable).values({
      id: 'session-workspace-sync',
      name: 'Workspace Session',
      workspaceId: created.id,
      orderKey: 'a0'
    })

    const iconUpdated = agentWorkspaceService.update(created.id, { icon: 'emoji:🧪' })
    expect(iconUpdated.name).toBe('Initial')
    expect(iconUpdated.icon).toBe('emoji:🧪')
    expect(notifyDataApiDataChangeMock).toHaveBeenLastCalledWith([
      { endpoint: '/agent-workspaces', kind: 'projection', entityIds: [created.id] },
      { endpoint: '/agent-workspaces/:workspaceId', entityIds: [created.id] },
      { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['session-workspace-sync'] },
      { endpoint: '/agent-sessions/:sessionId', entityIds: ['session-workspace-sync'] }
    ])

    const renamedOnly = agentWorkspaceService.update(created.id, { name: 'Renamed' })
    expect(renamedOnly.name).toBe('Renamed')
    expect(renamedOnly.icon).toBe('emoji:🧪')

    const clearedIcon = agentWorkspaceService.update(created.id, { icon: null })
    expect(clearedIcon.name).toBe('Renamed')
    expect(clearedIcon.icon).toBeNull()
  })

  it('publishes post-commit domain events for create, update, and reorder, and stays silent on no-ops or errors', async () => {
    const events: DomainEvent[] = []
    domainEventBus.subscribe((event) => events.push(event))

    const first = agentWorkspaceService.findOrCreateByPathResult(workspacePath('event-first'), { name: 'First' })
    expect(first.created).toBe(true)
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
    expect(events).toEqual([{ type: 'workspace.created', workspaceId: first.workspace.id }])

    // Idempotent find hit emits neither a domain event nor a DataApi broadcast.
    events.length = 0
    notifyDataApiDataChangeMock.mockClear()
    const existing = agentWorkspaceService.findOrCreateByPathResult(workspacePath('event-first'), { name: 'Ignored' })
    expect(existing.created).toBe(false)
    expect(events).toEqual([])
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()

    // Update emits workspace.updated with affected session IDs.
    const second = agentWorkspaceService.findOrCreateByPathResult(workspacePath('event-second')).workspace
    await dbh.db.insert(agentSessionTable).values({
      id: 'session-domain-event',
      name: 'Domain Event Session',
      workspaceId: first.workspace.id,
      orderKey: 'a0'
    })
    events.length = 0
    agentWorkspaceService.update(first.workspace.id, { name: 'First Renamed' })
    expect(events).toEqual([
      {
        type: 'workspace.updated',
        workspaceId: first.workspace.id,
        affectedSessionIds: ['session-domain-event']
      }
    ])

    // Reorder and reorderBatch emit workspace.reordered; empty batch is silent.
    events.length = 0
    agentWorkspaceService.reorder(first.workspace.id, { position: 'first' })
    agentWorkspaceService.reorderBatch([{ id: second.id, anchor: { before: first.workspace.id } }])
    agentWorkspaceService.reorderBatch([])
    expect(events).toEqual([
      { type: 'workspace.reordered', workspaceIds: [first.workspace.id] },
      { type: 'workspace.reordered', workspaceIds: [second.id] }
    ])

    // Failed mutations roll back without emitting domain events.
    events.length = 0
    expect(captureError(() => agentWorkspaceService.update('missing-ws', { name: 'Nope' }))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    expect(captureError(() => agentWorkspaceService.reorder('missing-ws', { position: 'first' }))).toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    expect(events).toEqual([])
  })
})

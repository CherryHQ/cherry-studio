import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { personalAssistantHandlers as handlers } from '@data/api/handlers/personalAssistant'
import { applyMigrations } from '@data/db/applyMigrations'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { ErrorCode } from '@shared/data/api/errors'

import { createManagedProject } from '../coordinatorProjects'

describe('project scopes', () => {
  const dbh = setupTestDatabase({ wal: true })
  let root: string
  const getPath = vi.mocked(application.getPath)
  const original = getPath.getMockImplementation()!
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'pa-projects-'))
    BaseService.resetInstances()
    const storage = new AgentWorkspaceStorageService()
    MockApplicationUtils.setService('AgentWorkspaceStorageService', storage)
    getPath.mockImplementation((key, file) => {
      if (key === 'feature.personal_assistant.project_workspaces') return path.join(root, 'projects')
      if (key === 'feature.agents.builtin') return path.resolve('resources/builtin-agents')
      return original(key, file)
    })
  })
  afterEach(async () => {
    getPath.mockImplementation(original)
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    await rm(root, { recursive: true, force: true })
  })

  it('enables one existing workspace across windows and keeps project decisions lazy', async () => {
    const folder = path.join(root, 'customer')
    await mkdir(folder)
    await writeFile(path.join(folder, 'report.md'), 'keep')
    const workspace = workspaces.findOrCreateByPath(folder)
    const body = { workspaceId: workspace.id }
    const open = () => handlers['/pa/projects'].POST({ body })
    const [a, b] = await Promise.all([open(), open()])
    expect(a).toEqual(b)
    expect(a).toMatchObject({
      name: 'customer',
      workspaceId: workspace.id,
      revision: 1,
      state: 'active',
      binding: 'unbound',
      managed: false
    })
    expect(await handlers['/pa/scopes'].GET({})).toEqual([a])
    const edit = (patch: {
      expectedRevision: number
      name?: string
      instructions?: string
      state?: 'active' | 'archived' | 'paused'
    }) => handlers['/pa/projects/:workspaceId'].PUT({ params: body, body: patch })
    const archived = await edit({
      expectedRevision: 1,
      name: '客户资料',
      instructions: 'Only use signed reports.',
      state: 'archived'
    })
    expect(archived).toMatchObject({
      name: '客户资料',
      instructions: 'Only use signed reports.',
      state: 'archived',
      revision: 2
    })
    await expect(open()).resolves.toEqual(archived)
    await expect(edit({ expectedRevision: 1, name: 'Stale' })).rejects.toMatchObject({ code: ErrorCode.CONFLICT })
    expect(workspaces.getById(workspace.id).name).toBe('客户资料')
    await expect(edit({ expectedRevision: 2, state: 'active' })).resolves.toMatchObject({
      state: 'active',
      revision: 3
    })
    expect(await readFile(path.join(folder, 'report.md'), 'utf8')).toBe('keep')
    expect(dbh.db.select().from(agentTable).all()).toEqual([])
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual([])
  })

  it('advances the project revision only for a real name change from Workspace settings', async () => {
    const { workspaceId } = createManagedProject({ name: 'Report', operationKey: randomUUID() })
    workspaces.update(workspaceId, { icon: 'lucide:rocket' })
    workspaces.update(workspaceId, { name: 'Report', icon: null })
    await expect(handlers['/pa/scopes'].GET({})).resolves.toMatchObject([{ name: 'Report', revision: 1 }])
    workspaces.update(workspaceId, { name: 'Latest', icon: 'lucide:rocket' })
    await expect(handlers['/pa/scopes'].GET({})).resolves.toMatchObject([{ name: 'Latest', revision: 2 }])
    pa.updateProject(workspaceId, { name: 'Revised', expectedRevision: 2 })
    expect(workspaces.getById(workspaceId)).toMatchObject({ name: 'Revised', icon: 'lucide:rocket' })
    await expect(handlers['/pa/scopes'].GET({})).resolves.toMatchObject([{ name: 'Revised', revision: 3 }])
  })

  it('replays a named creation by operation key after renaming and permits another project with the same name', async () => {
    const operationKey = randomUUID()
    const request = { name: 'A/../../Reports', operationKey }
    const created = createManagedProject(request)
    const original = workspaces.getById(created.workspaceId)
    expect(path.dirname(original.path)).toBe(path.join(root, 'projects'))
    expect(path.basename(original.path)).not.toContain('Reports')
    await writeFile(path.join(original.path, 'report.md'), 'keep')
    const updated = pa.updateProject(created.workspaceId, { name: 'Reports', expectedRevision: 1, state: 'paused' })
    expect(createManagedProject(request)).toEqual(updated)
    expect(() => createManagedProject({ ...request, name: 'Other' })).toThrow(
      expect.objectContaining({ code: ErrorCode.CONFLICT })
    )
    const other = createManagedProject({ name: 'Reports', operationKey: randomUUID() })
    expect(other.workspaceId).not.toBe(created.workspaceId)
    expect(await readdir(path.join(root, 'projects'))).toHaveLength(2)
    expect(await readFile(path.join(original.path, 'report.md'), 'utf8')).toBe('keep')
    expect(await handlers['/pa/scopes'].GET({})).toHaveLength(2)
    expect(Object.keys(other).sort()).toEqual([
      'binding',
      'instructions',
      'managed',
      'name',
      'revision',
      'state',
      'workspaceId'
    ])
  })

  it('rejects a transient directory and refuses to accept paths or identities as project configuration', async () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'temporary', name: 'Temporary', path: root, type: 'system', orderKey: 'a1' })
      .run()
    await expect(handlers['/pa/projects'].POST({ body: { workspaceId: 'temporary' } })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND
    })
    for (const body of [
      { name: 'Missing key' },
      { workspaceId: 'temporary', agentId: 'untrusted' },
      { name: 'Fake', operationKey: randomUUID(), path: root }
    ]) {
      await expect(handlers['/pa/projects'].POST({ body: body as never })).rejects.toThrow()
    }
    expect(await handlers['/pa/scopes'].GET({})).toEqual([])
    expect(await readdir(root)).toEqual([])
  })

  it('rolls back the workspace and removes only the reserved empty directory on a failed insert', async () => {
    const request = { name: 'Retry', operationKey: randomUUID() }
    dbh.sqlite.exec(
      "CREATE TEMP TRIGGER fail_project BEFORE INSERT ON assistant_project BEGIN SELECT RAISE(ABORT, 'project write failed'); END;"
    )
    try {
      expect(() => createManagedProject(request)).toThrow()
      expect(workspaces.list()).toEqual([])
      expect(await readdir(path.join(root, 'projects'))).toEqual([])
    } finally {
      dbh.sqlite.exec('DROP TRIGGER fail_project')
    }
    expect(createManagedProject(request)).toMatchObject({ managed: true, revision: 1 })
  })
})

describe('migration of previously registered workspaces', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0067_pa_projects' })
  it('leaves populated workspaces ordinary until enabled and does not adopt their sessions', () => {
    dbh.sqlite.exec(`
     INSERT INTO agent_workspace (id,name,type,path,order_key,created_at,updated_at) VALUES('legacy','Old','user','/old','a0',1,1);
     INSERT INTO agent_session(id,workspace_id,name,order_key,last_activity_at,created_at,updated_at) VALUES ('kept','legacy','Ordinary','a0',1,1,1)
    `)
    applyMigrations(dbh.db, path.resolve('migrations/sqlite-drizzle'))
    expect(pa.listProjects()).toEqual([])
    expect(pa.enableProject({ workspaceId: 'legacy' })).toMatchObject({
      name: 'Old',
      state: 'active',
      revision: 1,
      binding: 'unbound'
    })
    expect(pa.getPurpose('kept')).toBe('ordinary')
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
    expect(() =>
      dbh.sqlite.exec("UPDATE assistant_project SET main_session_id='kept' WHERE workspace_id='legacy'")
    ).toThrow()
    expect(() => dbh.sqlite.exec("DELETE FROM agent_workspace WHERE id='legacy'")).toThrow()
    expect(pa.resolveProject('legacy').binding).toBe('unbound')
    expect(pa.getPurpose('kept')).toBe('ordinary')
  })
})

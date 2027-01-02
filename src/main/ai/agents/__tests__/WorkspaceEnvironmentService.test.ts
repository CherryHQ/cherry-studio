import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { defineServerPlugin, type ServerPluginContext } from '@cherrystudio/plugin-sdk/server'
import {
  type AgentWorkspaceProvisioner,
  agentWorkspaceProvisionerToken,
  type WorkspaceEnvironmentReleaseRisk
} from '@cherrystudio/plugin-sdk/server/agent'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginEntityStateTable } from '@data/db/schemas/pluginStorage'
import '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { BaseService } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { IpcErrorCode } from '@shared/ipc/errors/IpcError'

import { AgentLifecycleService } from '../AgentLifecycleService'
import { AgentWorkspaceStorageService } from '../AgentWorkspaceStorageService'
import {
  WorkspaceEnvironmentErrorCode,
  WorkspaceEnvironmentService,
  workspaceEnvironmentService
} from '../WorkspaceEnvironmentService'

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

describe('WorkspaceEnvironmentService', () => {
  const dbh = setupTestDatabase()
  let registry: PluginRegistryService
  let service: WorkspaceEnvironmentService
  let provisioner: AgentWorkspaceProvisioner<{ label: string }, { source: string }>
  let risks: WorkspaceEnvironmentReleaseRisk[]
  let workspaceId: string

  let agentWorkspaceStorageService: AgentWorkspaceStorageService
  beforeEach(async () => {
    BaseService.resetInstances()
    agentWorkspaceStorageService = new AgentWorkspaceStorageService()
    MockApplicationUtils.setService('AgentWorkspaceStorageService', agentWorkspaceStorageService)
    registry = new PluginRegistryService()
    service = new WorkspaceEnvironmentService()
    risks = []
    MockApplicationUtils.setService('PluginRegistryService', registry)

    provisioner = {
      id: 'copy',
      labelKey: 'copy.label',
      optionsSchema: z.object({ label: z.string().min(1) }),
      stateSchema: z.object({ source: z.string() }),
      isApplicable: vi.fn(async () => true),
      provision: vi.fn(async ({ parentPath, options, onProgress }) => {
        onProgress({ stageKey: 'copy.stage' })
        return {
          path: `${parentPath}-${options.label}`,
          name: options.label,
          state: { source: parentPath },
          entityWrites: [
            { target: 'created-session' as const, namespace: 'binding', key: 'branch', value: options.label }
          ]
        }
      }),
      rollback: vi.fn(async () => {}),
      inspectRelease: vi.fn(async () => ({ risks, options: [{ id: 'keep', labelKey: 'k', defaultChecked: true }] })),
      release: vi.fn(async () => {})
    }
    dbh.db
      .insert(pluginTable)
      .values({ id: 'fixture.copy', source: 'local', enabled: true })
      .onConflictDoNothing()
      .run()
    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.copy',
        setup: (ctx) => void ctx.registerProvider(agentWorkspaceProvisionerToken, provisioner)
      })
    )

    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-1', type: 'claude-code', name: 'Agent', instructions: '', model: null, orderKey: 'a0' })
      .run()
    workspaceId = dbh.db.transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, '/tmp/env-parent')).id
  })

  afterEach(() => {
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
  })

  async function registerCaller() {
    let api!: ServerPluginContext['api']
    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.caller',
        setup(ctx) {
          api = ctx.api
        }
      })
    )
    return api
  }

  it('runs trusted server commands without a window and revokes the captured client on disable', async () => {
    const dispatchCommand = vi.fn().mockResolvedValue({ mode: 'blocked' })
    const abortAndDrain = vi.fn()
    MockApplicationUtils.setService('AiStreamManager', { dispatchCommand, abortAndDrain })
    const api = await registerCaller()
    expect(await api.agent.sessions.get('missing')).toBeNull()
    await expect(api.workspace.register('relative')).rejects.toThrow()
    const dir = mkdtempSync(path.join(tmpdir(), 'server-workspace-'))
    try {
      const workspace = await api.workspace.register(dir, 'Registered')
      expect(workspace.name).toBe('Registered')
      expect(await api.workspace.list()).toContainEqual(workspace)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    expect(api).not.toHaveProperty('files')
    expect(api.agent.sessions).not.toHaveProperty('open')
    expect(api.agent.sessions).not.toHaveProperty('requestDeletion')
    expect(await api.agent.list()).toContainEqual(expect.objectContaining({ id: 'agent-1' }))
    expect(await api.workspace.list()).toContainEqual(expect.objectContaining({ id: workspaceId }))
    const session = await api.agent.sessions.create({ agentId: 'agent-1', workspaceId, name: 'Review' })
    expect(await api.agent.sessions.get(session.id)).toEqual(session)
    expect(await api.agent.turns.submit(session.id, 'Review', [{ id: 'file', content: 'selected text' }])).toBe(false)
    expect(dispatchCommand).toHaveBeenCalledWith({
      trigger: 'submit-message',
      topicId: 'agent-session:' + session.id,
      headless: true,
      userMessageParts: [
        { type: 'text', text: 'Review' },
        { type: 'text', text: expect.stringContaining('selected text') }
      ]
    })
    await api.agent.turns.cancel(session.id)
    expect(abortAndDrain).toHaveBeenCalledWith('agent-session:' + session.id, 'user-requested')
    const submit = api.agent.turns.submit
    await registry.deactivatePlugin('fixture.caller')
    await expect(submit(session.id, 'late')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    expect(dispatchCommand).toHaveBeenCalledTimes(1)
  })

  it('delivers server provisioning progress directly to the requesting plugin', async () => {
    const api = await registerCaller()
    const onProgress = vi.fn()
    const created = await api.agent.sessions.create(
      {
        agentId: 'agent-1',
        workspaceId,
        name: 'Review',
        provisioner: { pluginId: 'fixture.copy', provisionerId: 'copy', options: { label: 'branch' } }
      },
      { onProgress }
    )
    expect(onProgress).toHaveBeenCalledWith({ stageKey: 'copy.stage' })
    expect(created.workspacePath).toBe('/tmp/env-parent-branch')
  })

  it('rolls back provisioning when the calling server plugin is disabled', async () => {
    const api = await registerCaller()
    const gate = Promise.withResolvers<void>()
    vi.mocked(provisioner.provision).mockImplementationOnce(async () => {
      await gate.promise
      return { path: '/tmp/env-parent-cancelled', name: 'cancelled', state: { source: '/tmp/env-parent' } }
    })
    const pending = api.agent.sessions.create({
      agentId: 'agent-1',
      workspaceId,
      name: 'Review',
      provisioner: { pluginId: 'fixture.copy', provisionerId: 'copy', options: { label: 'branch' } }
    })
    await vi.waitFor(() => expect(provisioner.provision).toHaveBeenCalled())
    await registry.deactivatePlugin('fixture.caller')
    gate.resolve()
    await expect(pending).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
    expect(provisioner.rollback).toHaveBeenCalledOnce()
    expect(envRows()).toHaveLength(0)
  })

  function create(overrides: Partial<Parameters<WorkspaceEnvironmentService['createSession']>[0]> = {}) {
    return service.createSession({
      operationId: 'op-1',
      agentId: 'agent-1',
      name: 'Session',
      workspaceId,
      pluginId: 'fixture.copy',
      provisionerId: 'copy',
      options: { label: 'feature' },
      ...overrides
    })
  }

  function envRows() {
    return dbh.db.select().from(agentWorkspaceEnvironmentTable).all()
  }

  function provisionerState(environmentId: string) {
    return agentWorkspaceEnvironmentService.getProvisionerState(environmentId)
  }

  // Catches partial commits across environment, session, provisioner state, and plugin entityWrites.
  it('commits the environment, its session on the parent workspace, provisioner state, and plugin writes atomically', async () => {
    const session = await create()

    const [env] = envRows()
    expect(env).toMatchObject({
      workspaceId,
      name: 'feature',
      path: '/tmp/env-parent-feature',
      pluginId: 'fixture.copy',
      provisionerId: 'copy',
      releasedAt: null
    })
    expect(session.workspaceId).toBe(workspaceId)
    expect(session.workspace.type).toBe('user')
    expect(session.environmentId).toBe(env.id)
    expect(session.environment?.path).toBe('/tmp/env-parent-feature')
    expect(getSessionWorkingDirectory(session)).toBe('/tmp/env-parent-feature')
    expect(provisionerState(env.id)).toEqual({ source: '/tmp/env-parent' })
    expect(pluginStorageService.getEntity('fixture.copy', 'session', session.id, 'binding', 'branch')?.value).toBe(
      'feature'
    )
  })

  // Catches orphan directories or partial DB rows when cancellation happens mid-provision.
  it('rolls back and leaves no rows when cancelled during provision', async () => {
    let resolveProvision!: (value: { path: string; name: string; state: { source: string } }) => void
    vi.mocked(provisioner.provision).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProvision = resolve
        })
    )

    const pending = create({ operationId: 'op-cancel' })
    await vi.waitFor(() => expect(resolveProvision).toBeDefined())
    expect(service.cancel('op-cancel')).toBe(true)
    resolveProvision({ path: '/tmp/env-parent-cancelled', name: 'cancelled', state: { source: '/tmp/env-parent' } })

    await expect(pending).rejects.toMatchObject({ code: WorkspaceEnvironmentErrorCode.CANCELLED })
    expect(provisioner.rollback).toHaveBeenCalledWith(
      { path: '/tmp/env-parent-cancelled', state: { source: '/tmp/env-parent' } },
      expect.anything()
    )
    expect(envRows()).toEqual([])
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual([])
    expect(dbh.db.select().from(pluginEntityStateTable).all()).toEqual([])
  })

  it('surfaces failed cleanup when binding the new environment fails', async () => {
    vi.mocked(provisioner.rollback).mockRejectedValueOnce(new Error('busy'))
    await expect(create({ agentId: 'missing-agent' })).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.ROLLBACK_FAILED
    })
    expect(envRows()).toEqual([])
  })

  // Catches leaked directories when the commit transaction fails (e.g. missing agent).
  it('rolls back the provisioned directory if the commit transaction throws', async () => {
    await expect(create({ agentId: 'missing-agent' })).rejects.toThrow()
    expect(provisioner.rollback).toHaveBeenCalledOnce()
    expect(envRows()).toEqual([])
  })

  // Catches unsafe release of environments referenced by active or trashed (restorable) sessions, or unconfirmed risks.
  it('enforces zero remaining session references, risk confirmation, and state deletion on release', async () => {
    const session = await create()
    const envId = session.environmentId!

    await expect(service.release(envId, { keepFiles: false, force: false, options: {} })).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.IN_USE
    })

    // A trashed (restorable) session still holds a reference and must block release.
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, session.id)).run()
    await expect(service.release(envId, { keepFiles: false, force: false, options: {} })).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.IN_USE
    })

    // Once permanently deleted, release proceeds subject to risk confirmation.
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()

    risks = [{ messageKey: 'dirty' }]
    await expect(service.release(envId, { keepFiles: false, force: false, options: {} })).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.RELEASE_RISKS
    })

    await service.release(envId, { keepFiles: false, force: true, options: { keep: false } })
    expect(provisioner.release).toHaveBeenCalledWith(
      { path: '/tmp/env-parent-feature', state: { source: '/tmp/env-parent' }, force: true, options: { keep: false } },
      expect.anything()
    )
    expect(envRows()[0].releasedAt).not.toBeNull()
    expect(provisionerState(envId)).toBeUndefined()
  })

  // Catches keepFiles failing when the provisioning plugin is disabled.
  it('supports keepFiles release while the provisioning plugin is disabled', async () => {
    const session = await create()
    const envId = session.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    await registry.deactivatePlugin('fixture.copy')

    expect(await service.inspectRelease(envId)).toMatchObject({ available: false, inUse: false })
    await expect(service.release(envId, { keepFiles: false, force: true, options: {} })).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND
    })
    await service.release(envId, { keepFiles: true, force: false, options: {} })

    expect(provisioner.release).not.toHaveBeenCalled()
    expect(envRows()[0].releasedAt).not.toBeNull()
    expect(provisionerState(envId)).toBeUndefined()
  })

  // Catches excludeSessionId counting the session being permanently deleted as blocking release.
  it('excludes the session being deleted from inUse checks and detects sibling active sessions', async () => {
    const first = await create()
    const envId = first.environmentId!
    expect(await service.inspectRelease(envId)).toMatchObject({ inUse: true })
    expect(await service.inspectRelease(envId, first.id)).toMatchObject({ inUse: false })

    const second = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Sibling',
      workspace: { type: 'user', workspaceId }
    })
    service.setSessionEnvironment(second.id, envId)
    expect(await service.inspectRelease(envId, first.id)).toMatchObject({ inUse: true })
  })

  // Catches bulk purge auto-releasing risky environments or missing risk-free unreferenced ones.
  it('releases only unreferenced environments whose provisioner reports no risks', async () => {
    const clean = await create({ operationId: 'op-clean', options: { label: 'clean' } })
    const risky = await create({ operationId: 'op-risky', options: { label: 'risky' } })
    const cleanEnvId = clean.environmentId!
    const riskyEnvId = risky.environmentId!

    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, clean.id)).run()
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, risky.id)).run()

    vi.mocked(provisioner.inspectRelease).mockImplementation(async ({ path }) => ({
      risks: path.endsWith('-risky') ? [{ messageKey: 'dirty' }] : [],
      options: [{ id: 'keep', labelKey: 'k', defaultChecked: true }]
    }))

    await service.releaseUnreferenced()

    const byId = new Map(envRows().map((row) => [row.id, row]))
    expect(byId.get(cleanEnvId)?.releasedAt).not.toBeNull()
    expect(byId.get(riskyEnvId)?.releasedAt).toBeNull()
  })

  // Catches listing released environments or environments belonging to a different workspace.
  it('lists only unreleased environments belonging to the requested workspace', async () => {
    const otherWorkspaceId = dbh.db.transaction(
      (tx) => agentWorkspaceService.findOrCreateByPathTx(tx, '/tmp/other-parent').id
    )
    const active = await create({ operationId: 'op-a', options: { label: 'alpha' } })
    const released = await create({ operationId: 'op-b', options: { label: 'beta' } })
    await create({ operationId: 'op-other', workspaceId: otherWorkspaceId, options: { label: 'gamma' } })

    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, released.id)).run()
    await service.release(released.environmentId!, { keepFiles: true, force: false, options: {} })

    const result = service.listByWorkspace(workspaceId)
    expect(result.workspacePath).toBe('/tmp/env-parent')
    expect(result.environments.map((env) => env.id)).toEqual([active.environmentId])
  })

  // Catches creating a duplicate session when binding an existing empty session in-place.
  it('binds an existing empty session in-place without changing its workspaceId or creating a second session', async () => {
    const empty = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Empty',
      workspace: { type: 'user', workspaceId }
    })

    const bound = await create({ sessionId: empty.id, options: { label: 'inline' } })

    expect(bound.id).toBe(empty.id)
    expect(bound.workspaceId).toBe(workspaceId)
    expect(bound.workspace.type).toBe('user')
    expect(bound.environment?.path).toBe('/tmp/env-parent-inline')
    expect(getSessionWorkingDirectory(bound)).toBe('/tmp/env-parent-inline')
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(1)
    expect(pluginStorageService.getEntity('fixture.copy', 'session', empty.id, 'binding', 'branch')?.value).toBe(
      'inline'
    )
  })

  // Catches binding an environment to a session that received a message mid-provision.
  it('rolls back and rejects when a target session receives a message before commit', async () => {
    const target = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Race',
      workspace: { type: 'user', workspaceId }
    })
    vi.mocked(provisioner.provision).mockImplementationOnce(async ({ parentPath }) => {
      dbh.db.transaction((tx) => {
        const rootId = ensureAgentSessionRootTx(tx, target.id)
        tx.insert(agentSessionMessageTable)
          .values({ id: 'msg-1', sessionId: target.id, role: 'user', parentId: rootId, status: 'success', data: {} })
          .run()
      })
      return { path: `${parentPath}-race`, name: 'race', state: { source: parentPath } }
    })

    await expect(create({ sessionId: target.id, options: { label: 'race' } })).rejects.toThrow()
    expect(provisioner.rollback).toHaveBeenCalled()
    expect(envRows()).toEqual([])
  })

  // Catches environment switching mutating workspaceId, deleting the environment, or leaking across workspace changes.
  it('switches an empty session between working copy and environment and clears environment on workspace change', async () => {
    const initial = await create({ options: { label: 'reusable' } })
    const envId = initial.environmentId!
    const empty = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Switchable',
      workspace: { type: 'user', workspaceId }
    })

    const bound = service.setSessionEnvironment(empty.id, envId)
    expect(bound.workspaceId).toBe(workspaceId)
    expect(bound.environmentId).toBe(envId)

    const back = service.setSessionEnvironment(empty.id, null)
    expect(back.workspaceId).toBe(workspaceId)
    expect(back.environmentId).toBeUndefined()
    expect(back.environment).toBeUndefined()
    expect(envRows()[0].releasedAt).toBeNull()

    // Rebind, then change workspace: environmentId must clear automatically.
    service.setSessionEnvironment(empty.id, envId)
    const otherWsId = dbh.db.transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, '/tmp/other-ws').id)
    const moved = agentSessionService.setWorkspace(empty.id, { type: 'user', workspaceId: otherWsId })
    expect(moved.workspaceId).toBe(otherWsId)
    expect(moved.environmentId).toBeUndefined()
  })

  // Catches ordinary placeholder reuse accidentally picking an empty session bound to a worktree environment.
  it('does not reuse an environment-bound empty session for ordinary workspace placeholder requests', async () => {
    const envSession = await create({ name: '', options: { label: 'isolated' } })

    const reused = agentSessionService.reuseOrCreatePlaceholderWithImpact({
      agentId: 'agent-1',
      workspace: { type: 'user', workspaceId }
    })

    expect(reused.created).toBe(true)
    expect(reused.session.id).not.toBe(envSession.id)
    expect(reused.session.environmentId).toBeUndefined()
  })

  // Catches plugin Clear Data wiping host-owned provisioner state needed to inspect or release active environments.
  it('keeps provisioner state intact for inspect and release after purging plugin storage', async () => {
    const session = await create()
    const envId = session.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()

    pluginStorageService.purgeForPlugin('fixture.copy')

    expect(pluginStorageService.getEntity('fixture.copy', 'session', session.id, 'binding', 'branch')).toBeUndefined()
    expect(await service.inspectRelease(envId)).toMatchObject({ available: true, inUse: false })

    await service.release(envId, { keepFiles: false, force: false, options: {} })
    expect(provisioner.release).toHaveBeenCalledWith(
      { path: '/tmp/env-parent-feature', state: { source: '/tmp/env-parent' }, force: false, options: {} },
      expect.anything()
    )
    expect(envRows()[0].releasedAt).not.toBeNull()
    expect(provisionerState(envId)).toBeUndefined()
  })

  // Catches releaseUnreferenced or explicit release deleting a directory also claimed by an ordinary workspace.
  it('protects directories claimed by an ordinary agent_workspace from sweep and non-keepFiles release', async () => {
    const sharedDir = mkdtempSync(path.join(tmpdir(), 'cherry-shared-env-ws-'))
    try {
      // Register ordinary workspace first at the same directory (matching symlink/canonical paths too).
      agentWorkspaceService.findOrCreateByPath(sharedDir)
      vi.mocked(provisioner.provision).mockResolvedValueOnce({
        path: sharedDir,
        name: 'shared',
        state: { source: '/tmp/env-parent' }
      })
      const session = await create({ operationId: 'op-shared', options: { label: 'shared' } })
      const envId = session.environmentId!
      dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()

      expect(agentWorkspaceEnvironmentService.listUnreferenced()).toEqual([])
      expect(await service.inspectRelease(envId)).toMatchObject({ available: true, inUse: true })

      await service.releaseUnreferenced()
      expect(provisioner.release).not.toHaveBeenCalled()
      expect(envRows().find((row) => row.id === envId)?.releasedAt).toBeNull()

      await expect(service.release(envId, { keepFiles: false, force: true, options: {} })).rejects.toMatchObject({
        code: WorkspaceEnvironmentErrorCode.IN_USE
      })
      expect(provisioner.release).not.toHaveBeenCalled()
      expect(envRows().find((row) => row.id === envId)?.releasedAt).toBeNull()

      // keepFiles release stops tracking the environment without touching the shared directory.
      await service.release(envId, { keepFiles: true, force: false, options: {} })
      expect(envRows().find((row) => row.id === envId)?.releasedAt).not.toBeNull()
    } finally {
      rmSync(sharedDir, { recursive: true, force: true })
    }
  })

  // Catches registering an active environment path or descendant as an ordinary workspace while unreleased, and catches resolving active-environment paths inside withWriteTx.
  it('prevents registering an unreleased environment path or descendant outside withWriteTx while allowing unrelated paths', async () => {
    const session = await create({ operationId: 'op-block-ws', options: { label: 'isolated' } })
    const envId = session.environmentId!
    const envPath = session.environment!.path
    const nestedPath = path.join(envPath, 'packages', 'app')
    const unrelatedPath = path.join('/tmp', `unrelated-ws-${Date.now()}`)

    expect(() => agentWorkspaceStorageService.registerWorkspace(envPath)).toThrow(/active workspace environment/)
    expect(() => agentWorkspaceStorageService.registerWorkspace(nestedPath)).toThrow(/active workspace environment/)

    // Keep the environment active while registering an unrelated path so the active-path check actually executes.
    const dbService = application.get('DbService')
    const prevWithWriteTx = vi.mocked(dbService.withWriteTx).getMockImplementation()!
    let inWriteTx = false
    let realpathCallsTotal = 0
    let realpathCallsInsideTx = 0
    vi.mocked(dbService.withWriteTx).mockImplementation((fn) =>
      prevWithWriteTx((tx) => {
        inWriteTx = true
        try {
          return fn(tx)
        } finally {
          inWriteTx = false
        }
      })
    )
    const originalNativeRealpath = realpathSync.native
    const realpathSpy = vi.spyOn(realpathSync, 'native').mockImplementation((...args) => {
      realpathCallsTotal += 1
      if (inWriteTx) realpathCallsInsideTx += 1
      return originalNativeRealpath(...args)
    })
    try {
      expect(agentWorkspaceStorageService.registerWorkspace(unrelatedPath).path).toBe(unrelatedPath)
      expect(realpathCallsTotal).toBeGreaterThan(0)
      expect(realpathCallsInsideTx).toBe(0)
    } finally {
      realpathSpy.mockRestore()
      vi.mocked(dbService.withWriteTx).mockImplementation(prevWithWriteTx)
    }

    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    await service.release(envId, { keepFiles: true, force: false, options: {} })
    expect(agentWorkspaceStorageService.registerWorkspace(envPath).path).toBe(envPath)
  })

  // Catches releaseUnreferenced or explicit release deleting an environment that contains a nested ordinary workspace.
  it('protects environments containing a nested ordinary agent_workspace from sweep and non-keepFiles release', async () => {
    const envRoot = mkdtempSync(path.join(tmpdir(), 'cherry-nested-env-ws-'))
    const nestedWorkspaceDir = path.join(envRoot, 'packages', 'app')
    mkdirSync(nestedWorkspaceDir, { recursive: true })
    try {
      vi.mocked(provisioner.provision).mockResolvedValueOnce({
        path: envRoot,
        name: 'monorepo',
        state: { source: '/tmp/env-parent' }
      })
      const session = await create({ operationId: 'op-nested-ws', options: { label: 'monorepo' } })
      const envId = session.environmentId!
      agentWorkspaceService.findOrCreateByPath(nestedWorkspaceDir)
      dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()

      expect(agentWorkspaceEnvironmentService.listUnreferenced()).toEqual([])
      expect(await service.inspectRelease(envId)).toMatchObject({ available: true, inUse: true })

      await service.releaseUnreferenced()
      expect(provisioner.release).not.toHaveBeenCalled()
      expect(envRows().find((row) => row.id === envId)?.releasedAt).toBeNull()

      await expect(service.release(envId, { keepFiles: false, force: true, options: {} })).rejects.toMatchObject({
        code: WorkspaceEnvironmentErrorCode.IN_USE
      })
      expect(provisioner.release).not.toHaveBeenCalled()
      expect(envRows().find((row) => row.id === envId)?.releasedAt).toBeNull()

      await service.release(envId, { keepFiles: true, force: false, options: {} })
      expect(envRows().find((row) => row.id === envId)?.releasedAt).not.toBeNull()
    } finally {
      rmSync(envRoot, { recursive: true, force: true })
    }
  })

  // Catches concurrent session binding, competing release, or nested workspace registration slipping in during async release.
  it('blocks session binding, competing release, and workspace registration while release is in flight', async () => {
    const session = await create({ operationId: 'op-release-lock', options: { label: 'locking' } })
    const envId = session.environmentId!
    const envPath = session.environment!.path
    const otherSession = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Empty session',
      workspace: { type: 'user', workspaceId }
    })
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()

    let resolveRelease!: () => void
    let releaseEntered!: () => void
    const enteredPromise = new Promise<void>((resolve) => {
      releaseEntered = resolve
    })
    vi.mocked(provisioner.release).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseEntered()
          resolveRelease = resolve
        })
    )

    const pendingRelease = service.release(envId, { keepFiles: false, force: false, options: {} })
    await enteredPromise

    expect(await service.inspectRelease(envId)).toMatchObject({ inUse: true })
    expect(() => service.setSessionEnvironment(otherSession.id, envId)).toThrow(/being released/)
    await expect(service.release(envId, { keepFiles: false, force: false, options: {} })).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.IN_USE
    })
    expect(() => agentWorkspaceStorageService.registerWorkspace(path.join(envPath, 'sub'))).toThrow()
    expect(provisioner.release).toHaveBeenCalledTimes(1)

    resolveRelease()
    await pendingRelease
    expect(envRows().find((row) => row.id === envId)?.releasedAt).not.toBeNull()
    expect(provisioner.release).toHaveBeenCalledTimes(1)
  })

  // Catches parent workspace deletion leaving clean environments orphaned on disk instead of sweeping risk-free entries.
  it('sweeps clean unreferenced environments after deleting their parent workspace while preserving risky ones', async () => {
    MockApplicationUtils.setService('AiStreamManager', {
      withDispatchLock: (_id: string, operation: () => Promise<unknown>) => operation(),
      abortAndDrain: vi.fn(async () => {}),
      hasUnsettledTopicWork: () => false
    })
    MockApplicationUtils.setService('AgentSessionDeliveryService', {
      drainSessionQueues: vi.fn(async () => {}),
      kick: vi.fn()
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      cancelSessionForks: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
      closeSessionForArchive: vi.fn(async () => {}),
      recoverSessionForks: vi.fn(async () => {}),
      getSessionBusyState: vi.fn(() => ({ busy: false })),
      isSessionBusyForArchive: vi.fn(() => false)
    })

    const cleanSession = await create({ operationId: 'op-ws-del-clean', options: { label: 'clean' } })
    const riskySession = await create({ operationId: 'op-ws-del-risky', options: { label: 'risky' } })
    const cleanEnvId = cleanSession.environmentId!
    const riskyEnvId = riskySession.environmentId!
    const cleanPath = cleanSession.environment!.path
    const riskyPath = riskySession.environment!.path

    vi.mocked(provisioner.inspectRelease).mockImplementation(async ({ path: envPath }) => ({
      risks: envPath === riskyPath ? [{ messageKey: 'dirty' }] : [],
      options: []
    }))

    const sweepSpy = vi.spyOn(workspaceEnvironmentService, 'releaseUnreferenced')
    const lifecycle = new AgentLifecycleService()
    await lifecycle._doInit()
    try {
      await lifecycle.deleteWorkspace(workspaceId)
      expect(sweepSpy).toHaveBeenCalledTimes(1)
      await sweepSpy.mock.results[0]?.value

      expect(provisioner.release).toHaveBeenCalledTimes(1)
      expect(provisioner.release).toHaveBeenCalledWith(expect.objectContaining({ path: cleanPath }), expect.anything())
      const cleanRow = envRows().find((row) => row.id === cleanEnvId)
      const riskyRow = envRows().find((row) => row.id === riskyEnvId)
      expect(cleanRow?.releasedAt).not.toBeNull()
      expect(riskyRow?.releasedAt).toBeNull()
      expect(riskyRow?.workspaceId).toBeNull()
    } finally {
      await lifecycle._doStop()
    }
  })

  // Catches an unrelated workspace deletion's sweep prematurely removing another workspace's environment before its Keep Files choice arrives.
  it('scopes workspace-deletion sweeps so an unrelated workspace deletion cannot drop another session Keep Files choice', async () => {
    MockApplicationUtils.setService('AiStreamManager', {
      withDispatchLock: (_id: string, operation: () => Promise<unknown>) => operation(),
      abortAndDrain: vi.fn(async () => {}),
      hasUnsettledTopicWork: () => false
    })
    MockApplicationUtils.setService('AgentSessionDeliveryService', {
      drainSessionQueues: vi.fn(async () => {}),
      kick: vi.fn()
    })
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      cancelSessionForks: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
      closeSessionForArchive: vi.fn(async () => {}),
      recoverSessionForks: vi.fn(async () => {}),
      getSessionBusyState: vi.fn(() => ({ busy: false })),
      isSessionBusyForArchive: vi.fn(() => false)
    })

    const otherWorkspaceId = dbh.db.transaction((tx) =>
      agentWorkspaceService.findOrCreateByPathTx(tx, '/tmp/env-other')
    ).id
    const keepSession = await create({ operationId: 'op-keep-race', options: { label: 'keep-me' } })
    const otherSession = await create({
      operationId: 'op-other-ws',
      workspaceId: otherWorkspaceId,
      options: { label: 'other-clean' }
    })
    const keepEnvId = keepSession.environmentId!
    const otherEnvId = otherSession.environmentId!
    const otherEnvPath = otherSession.environment!.path

    // Simulate permanent session deletion completing before the dialog sends release({ keepFiles: true }).
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, keepSession.id)).run()

    const sweepSpy = vi.spyOn(workspaceEnvironmentService, 'releaseUnreferenced')
    const lifecycle = new AgentLifecycleService()
    await lifecycle._doInit()
    try {
      await lifecycle.deleteWorkspace(otherWorkspaceId)
      expect(sweepSpy).toHaveBeenCalledTimes(1)
      await sweepSpy.mock.results[0]?.value

      expect(provisioner.release).toHaveBeenCalledTimes(1)
      expect(provisioner.release).toHaveBeenCalledWith(
        expect.objectContaining({ path: otherEnvPath }),
        expect.anything()
      )
      expect(envRows().find((row) => row.id === otherEnvId)?.releasedAt).not.toBeNull()
      expect(envRows().find((row) => row.id === keepEnvId)?.releasedAt).toBeNull()

      await workspaceEnvironmentService.release(keepEnvId, { keepFiles: true, force: false, options: {} })
      expect(provisioner.release).toHaveBeenCalledTimes(1)
      expect(envRows().find((row) => row.id === keepEnvId)?.releasedAt).not.toBeNull()
    } finally {
      await lifecycle._doStop()
    }
  })

  // Catches one inaccessible environment path (EACCES) breaking unrelated workspace registration or aborting cleanup sweeps.
  it('isolates EACCES path-resolution errors per environment during registration and sweep', async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cherry-env-eacces-'))
    const restrictedParent = path.join(tempRoot, 'restricted')
    const restrictedEnv = path.join(restrictedParent, 'env')
    const accessibleEnv = path.join(tempRoot, 'accessible-env')
    const unrelatedDir = path.join(tempRoot, 'unrelated-ws')
    mkdirSync(restrictedEnv, { recursive: true })
    mkdirSync(accessibleEnv, { recursive: true })
    mkdirSync(unrelatedDir, { recursive: true })

    const originalNativeRealpath = realpathSync.native
    try {
      vi.mocked(provisioner.provision)
        .mockResolvedValueOnce({ path: restrictedEnv, name: 'restricted', state: { source: '/tmp/env-parent' } })
        .mockResolvedValueOnce({ path: accessibleEnv, name: 'accessible', state: { source: '/tmp/env-parent' } })
      const restrictedSession = await create({ operationId: 'op-eacces-1', options: { label: 'restricted' } })
      const accessibleSession = await create({ operationId: 'op-eacces-2', options: { label: 'accessible' } })
      const restrictedEnvId = restrictedSession.environmentId!
      const accessibleEnvId = accessibleSession.environmentId!
      dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, restrictedSession.id)).run()
      dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, accessibleSession.id)).run()

      vi.spyOn(realpathSync, 'native').mockImplementation((...args) => {
        const target = String(args[0])
        if (target === restrictedParent || target.startsWith(`${restrictedParent}${path.sep}`)) {
          throw Object.assign(new Error(`EACCES: permission denied, lstat '${target}'`), { code: 'EACCES' })
        }
        return originalNativeRealpath(...args)
      })

      expect(agentWorkspaceStorageService.registerWorkspace(unrelatedDir).path).toBe(unrelatedDir)
      expect(() => agentWorkspaceStorageService.registerWorkspace(path.join(restrictedEnv, 'sub'))).toThrow(
        /active workspace environment/
      )
      expect(agentWorkspaceEnvironmentService.isClaimedByWorkspace(restrictedEnv)).toBe(true)

      await service.releaseUnreferenced()
      expect(provisioner.release).toHaveBeenCalledTimes(1)
      expect(provisioner.release).toHaveBeenCalledWith(
        expect.objectContaining({ path: accessibleEnv }),
        expect.anything()
      )
      expect(envRows().find((row) => row.id === accessibleEnvId)?.releasedAt).not.toBeNull()
      expect(envRows().find((row) => row.id === restrictedEnvId)?.releasedAt).toBeNull()
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  // Catches plugin Clear Data deleting directories retained via keepFiles under legacy feature.plugins.data roots.
  it('protects keepFiles-released environment directories from plugin Clear Data', async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cherry-env-clear-data-'))
    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key: string, filename?: string) => {
      const base =
        key === 'feature.plugins.cache'
          ? path.join(tempRoot, 'cache')
          : key === 'feature.plugins.data'
            ? path.join(tempRoot, 'data')
            : key === 'feature.plugins.user_assets'
              ? path.join(tempRoot, 'user-assets')
              : path.join(tempRoot, key)
      return filename ? path.join(base, filename) : base
    })
    const lifecycle = new AgentLifecycleService()
    try {
      await lifecycle._doInit()
      const pluginDataDir = application.getPath('feature.plugins.data', 'fixture.copy')
      const keptDir = path.join(pluginDataDir, 'worktrees', 'kept-env')
      const disposableFile = path.join(pluginDataDir, 'disposable.txt')
      mkdirSync(keptDir, { recursive: true })
      writeFileSync(path.join(keptDir, 'draft.txt'), 'keep me')
      writeFileSync(disposableFile, 'purge me')

      vi.mocked(provisioner.provision).mockResolvedValueOnce({
        path: keptDir,
        name: 'kept',
        state: { source: '/tmp/env-parent' }
      })
      const session = await create({ operationId: 'op-keep-clear', options: { label: 'kept' } })
      const envId = session.environmentId!

      dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
      await service.release(envId, { keepFiles: true, force: false, options: {} })
      expect(envRows().find((row) => row.id === envId)?.releasedAt).not.toBeNull()

      await registry.clearPluginData('fixture.copy')

      expect(existsSync(disposableFile)).toBe(false)
      expect(readFileSync(path.join(keptDir, 'draft.txt'), 'utf-8')).toBe('keep me')
    } finally {
      await lifecycle._doStop()
      getPathSpy.mockRestore()
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  // Catches owned child archives inherited from the root session blocking environment release while keeping sibling checks.
  it('excludes owned child archives from inUse while counting active and trashed siblings', async () => {
    const root = await create({ operationId: 'op-owned-children', options: { label: 'parent' } })
    const envId = root.environmentId!
    dbh.db.transaction((tx) => {
      agentSessionService.createChildArchiveTx(tx, root.id, 'subagent-1')
      agentSessionService.createChildArchiveTx(tx, root.id, 'subagent-2')
    })

    expect(await service.inspectRelease(envId, root.id)).toMatchObject({ inUse: false })

    const activeSibling = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Sibling Active',
      workspace: { type: 'user', workspaceId }
    })
    service.setSessionEnvironment(activeSibling.id, envId)
    expect(await service.inspectRelease(envId, root.id)).toMatchObject({ inUse: true })

    // Even when soft-deleted (restorable), the sibling keeps the environment in use.
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, activeSibling.id))
      .run()
    expect(await service.inspectRelease(envId, root.id)).toMatchObject({ inUse: true })
  })

  // Catches force=true skipping re-inspection and silently deleting new risks added after inspectRelease.
  it('re-inspects risks on forced release and rejects when unconfirmed or changed risks appear', async () => {
    const session = await create({ operationId: 'op-confirmed-risks', options: { label: 'risks' } })
    const envId = session.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()

    const initialRisks = [{ messageKey: 'unpushed', params: { count: 1 } }]
    risks = initialRisks
    const inspected = await service.inspectRelease(envId)
    expect(inspected.risks).toEqual(initialRisks)

    // New untracked work appears after inspection before release is confirmed.
    risks = [{ messageKey: 'unpushed', params: { count: 1 } }, { messageKey: 'untracked' }]
    await expect(
      service.release(envId, {
        keepFiles: false,
        force: true,
        options: {},
        confirmedRisks: inspected.risks
      })
    ).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.RELEASE_RISKS
    })
    expect(provisioner.release).not.toHaveBeenCalled()

    // Parameter changes on the same risk key also count as unconfirmed.
    risks = [{ messageKey: 'unpushed', params: { count: 2 } }]
    await expect(
      service.release(envId, {
        keepFiles: false,
        force: true,
        options: {},
        confirmedRisks: inspected.risks
      })
    ).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.RELEASE_RISKS
    })
    expect(provisioner.release).not.toHaveBeenCalled()

    // Re-inspecting and confirming the current risks allows release to proceed.
    const reinspected = await service.inspectRelease(envId)
    await service.release(envId, {
      keepFiles: false,
      force: true,
      options: {},
      confirmedRisks: reinspected.risks
    })
    expect(provisioner.release).toHaveBeenCalledOnce()
  })

  // Catches abort-driven rejections from provisioner.provision escaping cancellation normalization as internal errors.
  it('normalizes provisioner rejection on abort to CANCELLED and leaves no rows', async () => {
    vi.mocked(provisioner.provision).mockImplementationOnce(
      (_input, ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new Error('process aborted')), { once: true })
        })
    )

    const pending = create({ operationId: 'op-abort-reject' })
    await vi.waitFor(() => expect(provisioner.provision).toHaveBeenCalled())
    expect(service.cancel('op-abort-reject')).toBe(true)

    await expect(pending).rejects.toMatchObject({ code: WorkspaceEnvironmentErrorCode.CANCELLED })
    expect(envRows()).toEqual([])
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual([])
  })

  // Catches create and release omitting workspace-scoped invalidation broadcasts across windows.
  it('broadcasts workspace environment changes on createSession and release', async () => {
    const broadcast = vi.spyOn(application.get('IpcApiService'), 'broadcast')
    const session = await create({ operationId: 'op-broadcast', options: { label: 'sync' } })
    expect(broadcast).toHaveBeenCalledWith('agent.workspace.environment.changed', { workspaceId })

    broadcast.mockClear()
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    await service.release(session.environmentId!, { keepFiles: true, force: false, options: {} })
    expect(broadcast).toHaveBeenCalledWith('agent.workspace.environment.changed', { workspaceId })
  })

  // Catches plugin disable mid-provision stranding reserved resources because system handles were fenced before compensation.
  it('drains provisioner compensating cleanup and rollback with live handles when disabled mid-createSession', async () => {
    let pluginCtx!: ServerPluginContext
    let reservedBranchCleared = false
    let rolledBackWithLiveHandles = false

    const lifecycleProvisioner: AgentWorkspaceProvisioner<{ label: string }, { source: string }> = {
      id: 'tracked-copy',
      labelKey: 'tracked.label',
      optionsSchema: z.object({ label: z.string().min(1) }),
      stateSchema: z.object({ source: z.string() }),
      isApplicable: vi.fn(async () => true),
      provision: vi.fn(async (_input, ctx) => {
        try {
          await new Promise<void>((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(new Error('provision aborted on disable')), {
              once: true
            })
          })
          throw new Error('unreachable')
        } catch (err) {
          // Simulates compensating cleanup (e.g., update-ref -d / git worktree remove) needing live ctx.system handles.
          await pluginCtx.system.shellEnv()
          reservedBranchCleared = true
          throw err
        }
      }),
      rollback: vi.fn(async () => {
        await pluginCtx.system.shellEnv()
        rolledBackWithLiveHandles = true
      }),
      inspectRelease: vi.fn(async () => ({ risks: [], options: [] })),
      release: vi.fn(async () => {})
    }

    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.tracked-copy',
        setup(ctx) {
          pluginCtx = ctx
          ctx.registerProvider(agentWorkspaceProvisionerToken, lifecycleProvisioner)
        }
      })
    )

    // Case 1: disabled while provision is in flight -> provision aborts and compensates with live handles.
    const pendingMidProvision = create({
      operationId: 'op-disable-mid-provision',
      pluginId: 'fixture.tracked-copy',
      provisionerId: 'tracked-copy',
      options: { label: 'abort-mid' }
    })
    await vi.waitFor(() => expect(lifecycleProvisioner.provision).toHaveBeenCalledTimes(1))
    await registry.deactivatePlugin('fixture.tracked-copy')
    await expect(pendingMidProvision).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND
    })
    expect(reservedBranchCleared).toBe(true)
    expect(envRows()).toEqual([])

    // Case 2: disabled right after provision resolves before DB commit -> rollback runs with live handles & fresh signal.
    await registry.activatePlugin('fixture.tracked-copy')
    let releaseResolvedProvision!: () => void
    const resolvedGate = new Promise<void>((resolve) => {
      releaseResolvedProvision = resolve
    })
    let enteredResolveProvision!: () => void
    const inProvision = new Promise<void>((resolve) => {
      enteredResolveProvision = resolve
    })
    vi.mocked(lifecycleProvisioner.provision).mockImplementationOnce(async ({ parentPath, options }) => {
      enteredResolveProvision()
      await resolvedGate
      return { path: `${parentPath}-${options.label}`, name: options.label, state: { source: parentPath } }
    })

    const pendingPostProvision = create({
      operationId: 'op-disable-post-provision',
      pluginId: 'fixture.tracked-copy',
      provisionerId: 'tracked-copy',
      options: { label: 'abort-post' }
    })
    await inProvision
    const disableAfterResolve = registry.deactivatePlugin('fixture.tracked-copy')
    releaseResolvedProvision()

    await disableAfterResolve
    await expect(pendingPostProvision).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND
    })
    expect(rolledBackWithLiveHandles).toBe(true)
    expect(lifecycleProvisioner.rollback).toHaveBeenCalledTimes(1)
    expect(envRows()).toEqual([])
  })

  it('resolves a provisioner-provided project default for new sessions', async () => {
    provisioner.getSessionDefault = vi.fn(async () => ({ label: 'default-worktree' }))
    provisioner.setSessionDefault = vi.fn(async () => {})
    expect(await service.getWorkspaceDefault(workspaceId)).toEqual({
      pluginId: 'fixture.copy',
      provisionerId: 'copy',
      labelKey: 'copy.label',
      options: { label: 'default-worktree' }
    })
    await service.setWorkspaceDefault(workspaceId, {
      kind: 'provision',
      pluginId: 'fixture.copy',
      provisionerId: 'copy',
      options: { label: 'remembered' }
    })
    expect(provisioner.setSessionDefault).toHaveBeenLastCalledWith(
      {
        workspaceId,
        parentPath: '/tmp/env-parent',
        options: { label: 'remembered' }
      },
      expect.anything()
    )
    await service.setWorkspaceDefault(workspaceId, { kind: 'current' })
    expect(provisioner.setSessionDefault).toHaveBeenLastCalledWith(
      { workspaceId, parentPath: '/tmp/env-parent', options: null },
      expect.anything()
    )

    provisioner.getSessionDefault = vi.fn(async () => null)
    expect(await service.getWorkspaceDefault(workspaceId)).toBeNull()
  })

  it('refuses workspace environments and skips provisioners for system workspaces', async () => {
    const systemSession = agentSessionService.create({
      agentId: 'agent-1',
      name: 'System task',
      workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    })
    expect(systemSession.workspaceId).toBeTruthy()
    const systemWorkspaceId = systemSession.workspaceId

    vi.mocked(provisioner.isApplicable).mockClear()
    vi.mocked(provisioner.provision).mockClear()

    expect(await service.listProvisioners(systemWorkspaceId)).toEqual([])
    expect(provisioner.isApplicable).not.toHaveBeenCalled()

    expect(service.listByWorkspace(systemWorkspaceId).environments).toEqual([])

    await expect(
      service.createSession({
        operationId: 'op-system-blocked',
        agentId: 'agent-1',
        name: 'Blocked worktree',
        workspaceId: systemWorkspaceId,
        pluginId: 'fixture.copy',
        provisionerId: 'copy',
        options: { label: 'wt' }
      })
    ).rejects.toMatchObject({ code: IpcErrorCode.VALIDATION_FAILED })
    expect(provisioner.provision).not.toHaveBeenCalled()
  })

  it('checks release eligibility without invoking provisioner inspectRelease', async () => {
    const session = await create({ operationId: 'op-fast-state', options: { label: 'fast' } })
    const envId = session.environmentId!
    vi.mocked(provisioner.inspectRelease).mockClear()

    expect(service.getReleaseState(envId)).toEqual({
      available: true,
      inUse: true,
      pluginId: 'fixture.copy'
    })
    expect(service.getReleaseState(envId, session.id)).toEqual({
      available: true,
      inUse: false,
      pluginId: 'fixture.copy'
    })
    expect(provisioner.inspectRelease).not.toHaveBeenCalled()
  })

  it('runs a single inspectRelease pass during background cleanup and emits cleanup_failed on risks, timeout, or git error', async () => {
    const ipc = application.get('IpcApiService')
    vi.mocked(ipc.broadcastToType).mockClear()
    vi.mocked(ipc.send).mockClear()

    // 1. Clean environment: inspectRelease runs once (not twice), release runs, no failure notification.
    const clean = await create({ operationId: 'op-bg-clean', options: { label: 'bg-clean' } })
    const cleanEnvId = clean.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, clean.id)).run()
    vi.mocked(provisioner.inspectRelease).mockClear()
    vi.mocked(provisioner.release).mockClear()

    await service.releaseUnreferenced([cleanEnvId])
    expect(provisioner.inspectRelease).toHaveBeenCalledTimes(1)
    expect(provisioner.release).toHaveBeenCalledTimes(1)
    expect(ipc.broadcastToType).not.toHaveBeenCalledWith(
      WindowType.Main,
      'agent.workspace.environment.cleanup_failed',
      expect.anything()
    )

    // 2. Risky environment: emits cleanup_failed with risks and leaves environment unreleased until forced.
    const risky = await create({ operationId: 'op-bg-risky', options: { label: 'bg-risky' } })
    const riskyEnvId = risky.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, risky.id)).run()
    risks = [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }]

    await service.releaseUnreferenced([riskyEnvId])
    expect(ipc.broadcastToType).toHaveBeenCalledWith(WindowType.Main, 'agent.workspace.environment.cleanup_failed', {
      environmentId: riskyEnvId,
      name: 'bg-risky',
      path: '/tmp/env-parent-bg-risky',
      pluginId: 'fixture.copy',
      reason: 'risks',
      risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }]
    })
    expect(envRows().find((row) => row.id === riskyEnvId)?.releasedAt).toBeNull()

    // 3. Forced "Delete anyway" skips inspectRelease and removes the risky environment.
    vi.mocked(provisioner.inspectRelease).mockClear()
    vi.mocked(provisioner.release).mockClear()
    await service.release(riskyEnvId, { keepFiles: false, force: true, options: {} })
    expect(provisioner.inspectRelease).not.toHaveBeenCalled()
    expect(provisioner.release).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/tmp/env-parent-bg-risky', force: true, options: {} }),
      expect.anything()
    )
    expect(envRows().find((row) => row.id === riskyEnvId)?.releasedAt).not.toBeNull()

    // 4. Timeout during inspectRelease aborts and emits cleanup_failed with reason: timeout.
    const timedService = new WorkspaceEnvironmentService({ autoReleaseTimeoutMs: 25 })
    const slow = await create({ operationId: 'op-bg-timeout', options: { label: 'bg-timeout' } })
    const slowEnvId = slow.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, slow.id)).run()
    vi.mocked(ipc.broadcastToType).mockClear()
    vi.mocked(provisioner.inspectRelease).mockImplementationOnce(
      (_input, ctx) =>
        new Promise((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
    )

    await timedService.releaseUnreferenced([slowEnvId])
    expect(ipc.broadcastToType).toHaveBeenCalledWith(WindowType.Main, 'agent.workspace.environment.cleanup_failed', {
      environmentId: slowEnvId,
      name: 'bg-timeout',
      path: '/tmp/env-parent-bg-timeout',
      pluginId: 'fixture.copy',
      reason: 'timeout'
    })

    // 5. Git/provisioner exception emits cleanup_failed with reason: error and errorMessage.
    const errored = await create({ operationId: 'op-bg-error', options: { label: 'bg-error' } })
    const erroredEnvId = errored.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, errored.id)).run()
    vi.mocked(ipc.broadcastToType).mockClear()
    vi.mocked(provisioner.inspectRelease).mockRejectedValueOnce(new Error('fatal: index.lock exists'))

    await service.releaseUnreferenced([erroredEnvId])
    expect(ipc.broadcastToType).toHaveBeenCalledWith(WindowType.Main, 'agent.workspace.environment.cleanup_failed', {
      environmentId: erroredEnvId,
      name: 'bg-error',
      path: '/tmp/env-parent-bg-error',
      pluginId: 'fixture.copy',
      reason: 'error',
      errorMessage: 'fatal: index.lock exists'
    })
  })

  it('revalidates confirmedRisks on forced release and requires allowUninspectedForce only when re-inspection fails', async () => {
    const session = await create({ operationId: 'op-reval', options: { label: 'reval' } })
    const envId = session.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()

    // A second file was added after the initial warning -> reject with updated risks instead of deleting.
    risks = [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }]
    await expect(
      service.release(envId, {
        keepFiles: false,
        force: true,
        options: {},
        confirmedRisks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 1 } }]
      })
    ).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.RELEASE_RISKS,
      data: { risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }] }
    })
    expect(provisioner.release).not.toHaveBeenCalled()

    // If re-inspection fails without allowUninspectedForce, surface INSPECT_FAILED and do not delete.
    vi.mocked(provisioner.inspectRelease).mockRejectedValueOnce(new Error('fatal: locked'))
    await expect(
      service.release(envId, {
        keepFiles: false,
        force: true,
        options: {},
        confirmedRisks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }]
      })
    ).rejects.toMatchObject({ code: WorkspaceEnvironmentErrorCode.INSPECT_FAILED })
    expect(provisioner.release).not.toHaveBeenCalled()

    // With allowUninspectedForce (from a timeout/error toast), if re-inspection succeeds with risks, reject with RELEASE_RISKS.
    await expect(
      service.release(envId, {
        keepFiles: false,
        force: true,
        options: {},
        confirmedRisks: [],
        allowUninspectedForce: true
      })
    ).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.RELEASE_RISKS,
      data: { risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }] }
    })
    expect(provisioner.release).not.toHaveBeenCalled()

    // With allowUninspectedForce, if re-inspection still fails, proceed with forced deletion.
    vi.mocked(provisioner.inspectRelease).mockRejectedValueOnce(new Error('fatal: repo unreadable'))
    await service.release(envId, {
      keepFiles: false,
      force: true,
      options: {},
      confirmedRisks: [],
      allowUninspectedForce: true
    })
    expect(provisioner.release).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/tmp/env-parent-reval', force: true }),
      expect.anything()
    )
    expect(envRows().find((row) => row.id === envId)?.releasedAt).not.toBeNull()
  })

  it('aborts before calling provider.release when a slow inspectRelease ignores abort and resolves after timeout', async () => {
    const ipc = application.get('IpcApiService')
    vi.mocked(ipc.broadcastToType).mockClear()
    const timedService = new WorkspaceEnvironmentService({ autoReleaseTimeoutMs: 20 })
    const session = await create({ operationId: 'op-late-inspect', options: { label: 'late-inspect' } })
    const envId = session.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    vi.mocked(provisioner.release).mockClear()

    // Simulate a provider that ignores ctx.signal and resolves clean after the timeout deadline.
    vi.mocked(provisioner.inspectRelease).mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve({ risks: [], options: [] }), 60))
    )

    await timedService.releaseUnreferenced([envId])
    expect(provisioner.release).not.toHaveBeenCalled()
    expect(envRows().find((row) => row.id === envId)?.releasedAt).toBeNull()
    expect(ipc.broadcastToType).toHaveBeenCalledWith(WindowType.Main, 'agent.workspace.environment.cleanup_failed', {
      environmentId: envId,
      name: 'late-inspect',
      path: '/tmp/env-parent-late-inspect',
      pluginId: 'fixture.copy',
      reason: 'timeout'
    })
  })
})

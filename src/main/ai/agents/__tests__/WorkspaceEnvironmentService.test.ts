import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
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
import { cleanSafeEnvironments, sweepExpiredEnvironments } from '@main/services/localStorage/environmentCleanup'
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
      expect.objectContaining({
        path: '/tmp/env-parent-feature',
        state: { source: '/tmp/env-parent' },
        force: true,
        options: { keep: false }
      }),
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

  function setupDeletion() {
    MockApplicationUtils.setService('ChannelManager', { reconcileAgent: vi.fn() })
    MockApplicationUtils.setService('AiStreamManager', {
      pauseRuntimeTurn: vi.fn(),
      withDispatchLock: (_id: string, operation: () => Promise<unknown>) => operation(),
      abortAndDrain: vi.fn(async () => {}),
      hasUnsettledTopicWork: () => false
    })
    MockApplicationUtils.setService('AgentSessionDeliveryService', {
      pause: () => ({ dispose: vi.fn() }),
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
  }
  it.each(['purge', 'expired', 'agent'] as const)('preserves detached environments after %s deletion', async (mode) => {
    setupDeletion()

    const session = await create({ operationId: 'op-' + mode, options: { label: mode } })
    const envId = session.environmentId!
    const before = Date.now()
    dbh.db
      .update(agentWorkspaceEnvironmentTable)
      .set({ updatedAt: 1 })
      .where(eq(agentWorkspaceEnvironmentTable.id, envId))
      .run()
    const lifecycle = new AgentLifecycleService()
    await lifecycle._doInit()
    try {
      if (mode === 'agent') await lifecycle.deleteActiveAgentPermanently('agent-1', true)
      else {
        dbh.db
          .update(agentSessionTable)
          .set({ deletedAt: Date.now() - 10000 })
          .where(eq(agentSessionTable.id, session.id))
          .run()
        if (mode === 'expired') await lifecycle.purgeExpiredSessions(Date.now(), 10)
        else await lifecycle.purgeSessions([session.id])
      }
      expect(provisioner.inspectRelease).not.toHaveBeenCalled()
      expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id)).get()).toBeUndefined()
      expect(envRows().find((row) => row.id === envId)?.releasedAt).toBeNull()
      expect(provisioner.release).not.toHaveBeenCalled()
      expect(envRows().find((row) => row.id === envId)?.updatedAt).toBeGreaterThanOrEqual(before)
    } finally {
      await lifecycle._doStop()
    }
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
      expect.objectContaining({
        path: '/tmp/env-parent-feature',
        state: { source: '/tmp/env-parent' },
        force: false,
        options: {}
      }),
      expect.anything()
    )
    expect(envRows()[0].releasedAt).not.toBeNull()
    expect(provisionerState(envId)).toBeUndefined()
  })

  // Catches explicit release deleting a directory also claimed by an ordinary workspace.
  it('protects directories claimed by an ordinary agent_workspace from non-keepFiles release', async () => {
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

  // Catches explicit release deleting an environment that contains a nested ordinary workspace.
  it('protects environments containing a nested ordinary agent_workspace from non-keepFiles release', async () => {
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

  it('rechecks references after asynchronous inspection before physical release', async () => {
    const session = await create({ operationId: 'op-late-reference', options: { label: 'late' } })
    const id = session.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    const sibling = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Reopened',
      workspace: { type: 'user', workspaceId }
    })
    vi.mocked(provisioner.inspectRelease).mockImplementationOnce(async () => {
      dbh.db.update(agentSessionTable).set({ environmentId: id }).where(eq(agentSessionTable.id, sibling.id)).run()
      return { risks: [], options: [] }
    })
    await expect(service.release(id, { keepFiles: false, force: false, options: {} })).rejects.toMatchObject({
      code: WorkspaceEnvironmentErrorCode.IN_USE
    })
    expect(provisioner.release).not.toHaveBeenCalled()
    expect(envRows().find((row) => row.id === id)?.releasedAt).toBeNull()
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

  it('detaches the workspace and preserves both clean and risky environments', async () => {
    setupDeletion()
    const cleanSession = await create({ operationId: 'op-ws-del-clean', options: { label: 'clean' } })
    const riskySession = await create({ operationId: 'op-ws-del-risky', options: { label: 'risky' } })
    const cleanEnvId = cleanSession.environmentId!
    const riskyEnvId = riskySession.environmentId!
    const riskyPath = riskySession.environment!.path

    vi.mocked(provisioner.inspectRelease).mockImplementation(async ({ path: envPath }) => ({
      risks: envPath === riskyPath ? [{ messageKey: 'dirty' }] : [],
      options: []
    }))

    const lifecycle = new AgentLifecycleService()
    await lifecycle._doInit()
    try {
      dbh.db.update(agentWorkspaceEnvironmentTable).set({ updatedAt: 1 }).run()
      const before = Date.now()
      await lifecycle.deleteWorkspace(workspaceId)
      expect(provisioner.inspectRelease).not.toHaveBeenCalled()
      expect(provisioner.release).not.toHaveBeenCalled()
      const cleanRow = envRows().find((row) => row.id === cleanEnvId)
      const riskyRow = envRows().find((row) => row.id === riskyEnvId)
      expect(cleanRow?.releasedAt).toBeNull()
      expect(cleanRow?.workspaceId).toBeNull()
      expect(cleanRow?.updatedAt).toBeGreaterThanOrEqual(before)
      expect(riskyRow?.updatedAt).toBeGreaterThanOrEqual(before)
      expect(riskyRow?.releasedAt).toBeNull()
      expect(riskyRow?.workspaceId).toBeNull()
    } finally {
      await lifecycle._doStop()
    }
  })

  it('keeps explicit Keep Files available after an unrelated workspace deletion', async () => {
    setupDeletion()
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

    // A separate storage action can still stop tracking an already detached directory.
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, keepSession.id)).run()

    const lifecycle = new AgentLifecycleService()
    await lifecycle._doInit()
    try {
      await lifecycle.deleteWorkspace(otherWorkspaceId)
      expect(provisioner.release).not.toHaveBeenCalled()
      expect(envRows().find((row) => row.id === otherEnvId)?.releasedAt).toBeNull()
      expect(envRows().find((row) => row.id === keepEnvId)?.releasedAt).toBeNull()

      await workspaceEnvironmentService.release(keepEnvId, { keepFiles: true, force: false, options: {} })
      expect(provisioner.release).not.toHaveBeenCalled()
      expect(envRows().find((row) => row.id === keepEnvId)?.releasedAt).not.toBeNull()
    } finally {
      await lifecycle._doStop()
    }
  })

  // Catches one inaccessible environment path (EACCES) breaking unrelated workspace registration or aborting explicit release.
  it('isolates EACCES path-resolution errors per environment during registration and release', async () => {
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

      await service.release(accessibleEnvId, { keepFiles: false, force: false, options: {} })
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

  it('counts every bound session, including restorable sessions, when inspecting release', async () => {
    const session = await create({ operationId: 'op-archive', options: { label: 'archived' } })
    const envId = session.environmentId!
    expect((await service.inspectRelease(envId)).inUse).toBe(true)
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, session.id)).run()
    expect((await service.inspectRelease(envId)).inUse).toBe(true)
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
    expect(broadcast).toHaveBeenCalledWith('app.local_storage.changed', { reason: 'environment_released' })
  })

  it('reserves ordinary provisioning destinations and releases reservation after commit', async () => {
    const releaseReservation = vi.fn()
    const reserveSpy = vi
      .spyOn(application.get('AgentWorkspaceStorageService'), 'reserveEnvironmentPath')
      .mockReturnValue(releaseReservation)

    const reservedPath = '/tmp/ordinary-provision-reserved'
    vi.mocked(provisioner.provision).mockImplementationOnce(async ({ parentPath, reserveDirectory }) => {
      reserveDirectory?.(reservedPath)
      expect(reserveSpy).toHaveBeenCalledWith(reservedPath)
      expect(releaseReservation).not.toHaveBeenCalled()
      return { path: reservedPath, name: 'reserved', state: { source: parentPath } }
    })

    try {
      await create({ operationId: 'op-ordinary-reserve', options: { label: 'reserve' } })
      expect(releaseReservation).toHaveBeenCalledOnce()
    } finally {
      reserveSpy.mockRestore()
    }
  })

  it('broadcasts app.local_storage.changed even when releasing a detached environment with null workspaceId', async () => {
    const broadcast = vi.spyOn(application.get('IpcApiService'), 'broadcast')
    const session = await create({ operationId: 'op-detached-release', options: { label: 'detach' } })
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    dbh.db
      .update(agentWorkspaceEnvironmentTable)
      .set({ workspaceId: null })
      .where(eq(agentWorkspaceEnvironmentTable.id, session.environmentId!))
      .run()

    broadcast.mockClear()
    await service.release(session.environmentId!, { keepFiles: true, force: false, options: {} })
    expect(broadcast).not.toHaveBeenCalledWith('agent.workspace.environment.changed', expect.anything())
    expect(broadcast).toHaveBeenCalledWith('app.local_storage.changed', { reason: 'environment_released' })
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

  it('rejects relative reserveDirectory paths and blocks ancestor workspace registration during active child reservations', async () => {
    vi.mocked(provisioner.provision).mockImplementationOnce(async ({ reserveDirectory }) => {
      reserveDirectory?.('relative/worktree-dir')
      return { path: '/tmp/never-reached', name: 'bad', state: { source: '/tmp/env-parent' } }
    })

    await expect(create({ operationId: 'op-relative-reserve', options: { label: 'bad' } })).rejects.toMatchObject({
      code: IpcErrorCode.VALIDATION_FAILED
    })

    const parentDir = path.join('/tmp', `cherry-res-parent-${Date.now()}`)
    const childDir = path.join(parentDir, 'nested-repo')
    const release = agentWorkspaceStorageService.reserveEnvironmentPath(childDir)
    try {
      expect(() => agentWorkspaceStorageService.assertWorkspacePathRegistrable(parentDir)).toThrow(
        /Workspace storage is in use/
      )
    } finally {
      release()
    }
    expect(() => agentWorkspaceStorageService.assertWorkspacePathRegistrable(parentDir)).not.toThrow()
  })

  it.each(['nested', 'alias', 'kept', 'during inspection'])(
    'refuses release across another environment claim (%s)',
    async (scenario) => {
      const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'workspace-claims-')))
      try {
        const parent = await create({ operationId: 'op-parent', options: { label: 'parent' } })
        const other = await create({ operationId: 'op-other', options: { label: 'other' } })
        const place = (id: string, directory: string) =>
          dbh.db
            .update(agentWorkspaceEnvironmentTable)
            .set({ path: directory })
            .where(eq(agentWorkspaceEnvironmentTable.id, id))
            .run()
        const nested = path.join(root, 'child')
        mkdirSync(nested)
        const alias = path.join(root, 'alias')
        if (scenario === 'alias') symlinkSync(root, alias, 'junction')
        writeFileSync(path.join(nested, 'draft'), 'unsaved')
        dbh.db.delete(agentSessionTable).run()
        const id = parent.environmentId!
        place(id, root)
        const claim = () => place(other.environmentId!, scenario === 'alias' ? alias : nested)
        if (scenario === 'during inspection') {
          vi.mocked(provisioner.inspectRelease).mockImplementationOnce(async () => {
            claim()
            return { risks: [], options: [] }
          })
        } else {
          claim()
          if (scenario === 'kept')
            await service.release(other.environmentId!, { keepFiles: true, force: false, options: {} })
          expect((await service.inspectRelease(id)).inUse).toBe(true)
        }
        await expect(
          service.release(id, { keepFiles: false, force: scenario !== 'during inspection', options: {} })
        ).rejects.toMatchObject({
          code: WorkspaceEnvironmentErrorCode.IN_USE
        })
        expect(provisioner.release).not.toHaveBeenCalled()
        expect(readFileSync(path.join(nested, 'draft'), 'utf8')).toBe('unsaved')
        expect(envRows().find((row) => row.id === id)?.releasedAt).toBeNull()
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  )

  it('stops a pending release when a terminal enters the directory, then allows retry after exit', async () => {
    const session = await create({ operationId: 'op-terminal', options: { label: 'terminal' } })
    const id = session.environmentId!
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    const lease = await agentWorkspaceStorageService.acquireUsage({
      sessionId: session.id,
      cwd: tmpdir(),
      owner: { kind: 'terminal', resourceId: crypto.randomUUID(), generation: crypto.randomUUID() }
    })
    vi.mocked(provisioner.inspectRelease).mockImplementationOnce(async () => {
      agentWorkspaceStorageService.observeUsageCwd(lease, path.join(session.environment!.path, 'inside'))
      return { risks: [], options: [] }
    })
    const remove = () => service.release(id, { keepFiles: false, force: false, options: {} })
    await expect(remove()).rejects.toMatchObject({ code: WorkspaceEnvironmentErrorCode.IN_USE })
    expect((await service.inspectRelease(id)).inUse).toBe(true)
    await expect(remove()).rejects.toMatchObject({ code: WorkspaceEnvironmentErrorCode.IN_USE })
    expect(provisioner.release).not.toHaveBeenCalled()
    agentWorkspaceStorageService.releaseUsage(lease)
    await remove()
    expect(provisioner.release).toHaveBeenCalledTimes(1)
  })

  it.each(['same', 'nested', 'unrelated'])(
    'starts a new retention interval when a sessionless workspace releases its path (%s)',
    async (scenario) => {
      setupDeletion()
      const session = await create({ operationId: 'op-claim', options: { label: 'claim' } })
      const directory = session.environment!.path
      service.setSessionEnvironment(session.id, null)
      const claim = scenario === 'same' ? directory : path.join(scenario === 'nested' ? directory : tmpdir(), 'other')
      const other = dbh.db.transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, claim))
      dbh.db.update(agentWorkspaceEnvironmentTable).set({ updatedAt: 1 }).run()
      const before = Date.now()
      const lifecycle = new AgentLifecycleService()
      await lifecycle._doInit()
      try {
        const { deletedIds } = await lifecycle.deleteWorkspace(other.id)
        expect(deletedIds).toEqual([])
        const [row] = envRows()
        expect(row.releasedAt).toBeNull()
        if (scenario === 'unrelated') expect(row.updatedAt).toBe(1)
        else expect(row.updatedAt).toBeGreaterThanOrEqual(before)
        expect(provisioner.release).not.toHaveBeenCalled()
      } finally {
        await lifecycle._doStop()
      }
    }
  )

  it('invalidates the environment inventory on binding and unbinding an existing session', async () => {
    const session = await create({ operationId: 'op-bind', options: { label: 'bind' } })
    const broadcast = vi.spyOn(application.get('IpcApiService'), 'broadcast')
    for (const id of [null, session.environmentId!]) {
      broadcast.mockClear()
      service.setSessionEnvironment(session.id, id)
      expect(broadcast).toHaveBeenCalledWith('agent.workspace.environment.changed', { workspaceId })
      expect((await service.inspectRelease(session.environmentId!)).inUse).toBe(id !== null)
    }
  })

  it('touches every environment in a bulk purge and leaves independent sessions intact', async () => {
    setupDeletion()
    const first = await create({ operationId: 'first', options: { label: 'first' } })
    const second = await create({ operationId: 'second', options: { label: 'second' } })
    const other = await create({ operationId: 'other', options: { label: 'other' } })
    for (const session of [first, second]) {
      dbh.db
        .update(agentSessionTable)
        .set({ deletedAt: Date.now() - 10000 })
        .where(eq(agentSessionTable.id, session.id))
        .run()
    }
    dbh.db.update(agentWorkspaceEnvironmentTable).set({ updatedAt: 1 }).run()
    const before = Date.now()
    const lifecycle = new AgentLifecycleService()
    await lifecycle._doInit()
    try {
      await lifecycle.purgeSessions([first.id, second.id])
      expect(envRows()).toHaveLength(3)
      for (const row of envRows()) {
        expect(row.releasedAt).toBeNull()
        if (row.id === other.environmentId) expect(row.updatedAt).toBe(1)
        else expect(row.updatedAt).toBeGreaterThanOrEqual(before)
      }
      expect(
        agentWorkspaceEnvironmentService
          .listUnreferenced()
          .map((row) => row.id)
          .sort()
      ).toEqual([first.environmentId, second.environmentId].sort())
      expect(provisioner.release).not.toHaveBeenCalled()
    } finally {
      await lifecycle._doStop()
    }
  })

  async function createInDirectory(root: string, label: string) {
    const directory = path.join(root, label)
    mkdirSync(directory)
    writeFileSync(path.join(directory, 'a'), 'data')
    vi.mocked(provisioner.provision).mockResolvedValueOnce({
      path: directory,
      name: label,
      state: { source: root }
    })
    return create({ operationId: label, options: { label } })
  }

  it('only releases confirmed, still safe environments, without applying default release options', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'workspace-batch-')))
    try {
      const prepare = async (label: string) => {
        const session = await createInDirectory(root, label)
        if (label !== 'bound') service.setSessionEnvironment(session.id, null)
        return session.environmentId!
      }
      const safe = await prepare('safe')
      const bound = await prepare('bound')
      const unselected = await prepare('unselected')
      const risky = await prepare('risky')
      const failing = await prepare('failing')
      vi.mocked(provisioner.inspectRelease).mockImplementation(async ({ path: directory }) => ({
        options: [{ id: 'deleteBranch', labelKey: 'delete', defaultChecked: true }],
        risks: directory === path.join(root, 'risky') ? [{ messageKey: 'changes' }] : []
      }))
      vi.mocked(provisioner.release).mockImplementation(async ({ path: directory, options }) => {
        if (directory === path.join(root, 'failing')) throw new Error('cannot remove')
        if (options.deleteBranch) throw new Error('unconfirmed option')
        rmSync(directory, { recursive: true })
      })
      const result = await cleanSafeEnvironments([safe, safe, bound, risky, failing, 'not-present'])
      expect(result).toEqual({ releasedCount: 1, skippedCount: 3, failedCount: 1, freedBytes: 4 })
      expect(existsSync(path.join(root, 'safe'))).toBe(false)
      for (const label of ['bound', 'unselected', 'risky', 'failing'])
        expect(readFileSync(path.join(root, label, 'a'), 'utf8')).toBe('data')
      expect(envRows().find((row) => row.id === unselected)?.releasedAt).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each([undefined, false, 'false', 1])(
    'requires a literal true opt-in for unattended release (received %s)',
    async (support) => {
      const session = await create()
      const id = session.environmentId!
      dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
      if (support !== undefined) Object.assign(provisioner, { supportsUnattendedRelease: support })
      const unattended = { cutoffMs: Date.now() + 60_000, isCurrent: () => true, verifyActivity: async () => true }
      const request = { keepFiles: false, force: false, options: {} }
      await expect(service.release(id, { ...request, unattended })).rejects.toMatchObject({
        code: WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND
      })
      expect(provisioner.release).not.toHaveBeenCalled()
      await service.release(id, request)
      expect(provisioner.release).toHaveBeenCalledTimes(1)
    }
  )

  const day = 86_400_000
  it.each(['bulk purge', 'workspace', 'same path', 'nested path'])(
    'waits a full retention period after the last claim disappears via %s',
    async (mode) => {
      setupDeletion()
      const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'workspace-retention-')))
      const lifecycle = new AgentLifecycleService()
      await lifecycle._doInit()
      const detachedAt = Date.now() + 100 * day
      const clock = vi.spyOn(Date, 'now')
      try {
        Object.assign(provisioner, { supportsUnattendedRelease: true })
        const sessions = [await createInDirectory(root, 'first'), await createInDirectory(root, 'second')]
        const claims: string[] = []
        for (const session of sessions) {
          if (mode === 'bulk purge') {
            dbh.db
              .update(agentSessionTable)
              .set({ deletedAt: Date.now() })
              .where(eq(agentSessionTable.id, session.id))
              .run()
          } else if (mode.endsWith('path')) {
            service.setSessionEnvironment(session.id, null)
            const directory = session.environment!.path
            const claim = mode === 'same path' ? directory : path.join(directory, 'inside')
            if (claim !== directory) mkdirSync(claim)
            claims.push(dbh.db.transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, claim).id))
          }
        }
        clock.mockReturnValue(detachedAt)
        expect((await sweepExpiredEnvironments(() => 7, detachedAt)).releasedCount).toBe(0)
        if (mode === 'bulk purge') await lifecycle.purgeSessions(sessions.map((session) => session.id))
        else if (mode === 'workspace') await lifecycle.deleteWorkspace(workspaceId)
        else for (const id of claims) await lifecycle.deleteWorkspace(id)
        expect(envRows().map((row) => row.updatedAt)).toEqual([detachedAt, detachedAt])
        expect(provisioner.release).not.toHaveBeenCalled()
        for (const now of [detachedAt, detachedAt + 7 * day - 1]) {
          expect(await sweepExpiredEnvironments(() => 7, now)).toMatchObject({
            releasedCount: 0,
            skippedCount: 2,
            failedCount: 0
          })
        }
        const expires = detachedAt + 7 * day
        expect((await sweepExpiredEnvironments(() => 0, expires)).releasedCount).toBe(0)
        for (const session of sessions)
          expect(readFileSync(path.join(session.environment!.path, 'a'), 'utf8')).toBe('data')
        expect(provisioner.release).not.toHaveBeenCalled()
        vi.mocked(provisioner.inspectRelease).mockResolvedValue({
          risks: [],
          options: [{ id: 'deleteBranch', labelKey: 'branch', defaultChecked: true }]
        })
        vi.mocked(provisioner.release).mockImplementation(async ({ path: directory, options, assertCurrent }) => {
          assertCurrent?.()
          if (Object.keys(options).length) throw new Error('unconfirmed action')
          rmSync(directory, { recursive: true })
        })
        clock.mockReturnValue(expires)
        expect(await sweepExpiredEnvironments(() => 7, expires)).toEqual({
          releasedCount: 2,
          skippedCount: 0,
          failedCount: 0,
          freedBytes: 8
        })
        expect(provisioner.release).toHaveBeenCalledTimes(2)
        for (const session of sessions) expect(existsSync(session.environment!.path)).toBe(false)
        expect(envRows().every((row) => row.releasedAt !== null)).toBe(true)
      } finally {
        clock.mockRestore()
        await lifecycle._doStop()
        rmSync(root, { recursive: true, force: true })
      }
    }
  )

  it.each(['row', 'file', 'removed file', 'policy', 'dispatch', 'capability'])(
    'revokes an expired environment when %s changes during removal',
    async (mode) => {
      const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'workspace-activity-')))
      const now = Date.now() + 100 * day
      let days = 14
      try {
        Object.assign(provisioner, { supportsUnattendedRelease: true })
        const session = await createInDirectory(root, 'active')
        service.setSessionEnvironment(session.id, null)
        const file = path.join(session.environment!.path, 'a')
        vi.mocked(provisioner.inspectRelease).mockImplementationOnce(async () => {
          if (mode === 'row') dbh.db.update(agentWorkspaceEnvironmentTable).set({ updatedAt: now }).run()
          if (mode === 'file') writeFileSync(file, 'new draft')
          if (mode === 'removed file') rmSync(file)
          if (mode === 'policy') days = 0
          if (mode === 'capability') Object.assign(provisioner, { supportsUnattendedRelease: false })
          return { risks: [], options: [] }
        })
        const deleted = vi.fn()
        vi.mocked(provisioner.release).mockImplementation(async ({ assertCurrent }) => {
          if (mode === 'dispatch') days = 7
          assertCurrent?.()
          deleted()
        })
        expect(await sweepExpiredEnvironments(() => days, now)).toMatchObject({
          skippedCount: 1,
          releasedCount: 0,
          failedCount: 0
        })
        expect(provisioner.inspectRelease).toHaveBeenCalledTimes(1)
        expect(deleted).not.toHaveBeenCalled()
        expect(envRows()[0].releasedAt).toBeNull()
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  )

  it('accepts only the supported day counts and skips unknown or recent activity', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'workspace-policy-')))
    try {
      Object.assign(provisioner, { supportsUnattendedRelease: true })
      const session = await createInDirectory(root, 'aged')
      service.setSessionEnvironment(session.id, null)
      const now = Date.now() + 100 * day
      dbh.db.update(agentWorkspaceEnvironmentTable).set({ updatedAt: 0 }).run()
      expect((await sweepExpiredEnvironments(() => 7, now)).skippedCount).toBe(1)
      dbh.db.update(agentWorkspaceEnvironmentTable).set({ createdAt: 1, updatedAt: 1 }).run()
      expect((await sweepExpiredEnvironments(() => 7, Date.now())).skippedCount).toBe(1)
      for (const days of [0, -1, 15, 1, 7.5, Number.NaN, Infinity]) {
        expect(await sweepExpiredEnvironments(() => days, now)).toMatchObject({ releasedCount: 0, skippedCount: 0 })
      }
      expect(provisioner.inspectRelease).not.toHaveBeenCalled()
      risks = [{ messageKey: 'dirty' }]
      for (const days of [7, 14, 30, 90]) {
        expect((await sweepExpiredEnvironments(() => days, now)).skippedCount).toBe(1)
      }
      expect(provisioner.inspectRelease).toHaveBeenCalledTimes(4)
      expect(provisioner.release).not.toHaveBeenCalled()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps an individual failure separate from an eligible sibling in a retention run', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'workspace-partial-')))
    try {
      Object.assign(provisioner, { supportsUnattendedRelease: true })
      for (const name of ['failing', 'clean']) {
        const session = await createInDirectory(root, name)
        service.setSessionEnvironment(session.id, null)
      }
      vi.mocked(provisioner.release).mockImplementation(async ({ path: directory }) => {
        if (path.basename(directory) === 'failing') throw new Error('cannot remove')
        rmSync(directory, { recursive: true })
      })
      expect(await sweepExpiredEnvironments(() => 30, Date.now() + 100 * day)).toEqual({
        releasedCount: 1,
        failedCount: 1,
        skippedCount: 0,
        freedBytes: 4
      })
      expect(readFileSync(path.join(root, 'failing', 'a'), 'utf8')).toBe('data')
      expect(existsSync(path.join(root, 'clean'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

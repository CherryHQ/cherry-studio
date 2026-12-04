import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { type AgentWorkspaceProvisioner, agentWorkspaceProvisionerToken } from '@cherrystudio/plugin-sdk/server/agent'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { pluginEntityStateTable } from '@data/db/schemas/pluginStorage'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { BaseService } from '@main/core/lifecycle'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'

import { DerivedWorkspaceErrorCode, DerivedWorkspaceService } from '../DerivedWorkspaceService'

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

describe('DerivedWorkspaceService', () => {
  const dbh = setupTestDatabase()
  let registry: PluginRegistryService
  let service: DerivedWorkspaceService
  let provisioner: AgentWorkspaceProvisioner<{ label: string }, { source: string }>
  let risks: Array<{ messageKey: string }>
  let parentId: string

  beforeEach(async () => {
    BaseService.resetInstances()
    registry = new PluginRegistryService()
    service = new DerivedWorkspaceService()
    risks = []
    const container = application.getContainer()
    vi.spyOn(application, 'get').mockImplementation((name: string) => {
      if (name === 'PluginRegistryService') return registry
      return container.get(name)
    })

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
    await registry.registerPlugin(
      defineServerPlugin({
        id: 'fixture.copy',
        setup: (ctx) => void ctx.registerProvider(agentWorkspaceProvisionerToken, provisioner)
      }),
      { builtin: true }
    )

    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-1', type: 'claude-code', name: 'Agent', instructions: '', model: null, orderKey: 'a0' })
      .run()
    parentId = dbh.db.transaction((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, '/tmp/derived-parent')).id
  })

  function create(overrides: Partial<Parameters<DerivedWorkspaceService['createSession']>[0]> = {}) {
    return service.createSession({
      operationId: 'op-1',
      agentId: 'agent-1',
      name: 'Session',
      parentWorkspaceId: parentId,
      pluginId: 'fixture.copy',
      provisionerId: 'copy',
      options: { label: 'feature' },
      ...overrides
    })
  }

  function derivedRows() {
    return dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.type, 'derived')).all()
  }

  function provisionerState(workspaceId: string) {
    return pluginStorageService.getEntity(
      'fixture.copy',
      'workspace',
      workspaceId,
      'agent.workspace.provisioner',
      'copy'
    )
  }

  it('commits the derived workspace, its session, the provisioner state and plugin writes together', async () => {
    const session = await create()

    const [workspace] = derivedRows()
    expect(workspace).toMatchObject({
      path: '/tmp/derived-parent-feature',
      parentId,
      origin: 'fixture.copy:copy',
      releasedAt: null
    })
    expect(session.workspaceId).toBe(workspace.id)
    expect(provisionerState(workspace.id)?.value).toEqual({ source: '/tmp/derived-parent' })
    expect(pluginStorageService.getEntity('fixture.copy', 'session', session.id, 'binding', 'branch')?.value).toBe(
      'feature'
    )
  })

  it('treats a workspace whose stored state no longer matches the schema as unavailable', async () => {
    const session = await create()
    pluginStorageService.setEntity(
      'fixture.copy',
      'workspace',
      session.workspaceId,
      'agent.workspace.provisioner',
      'copy',
      {
        legacy: true
      }
    )

    expect(await service.inspectRelease(session.workspaceId, session.id)).toMatchObject({ available: false })
  })

  it('rolls the provisioned directory back when the session cannot be created', async () => {
    await expect(create({ agentId: 'missing-agent' })).rejects.toThrow()

    expect(provisioner.rollback).toHaveBeenCalledWith(
      { path: '/tmp/derived-parent-feature', state: { source: '/tmp/derived-parent' } },
      expect.anything()
    )
    expect(derivedRows()).toEqual([])
    expect(dbh.db.select().from(pluginEntityStateTable).all()).toEqual([])
  })

  it('rejects options that fail the provisioner schema before provisioning', async () => {
    await expect(create({ options: { label: '' } })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
    expect(provisioner.provision).not.toHaveBeenCalled()
  })

  it('rolls back and commits nothing when cancelled during provisioning', async () => {
    let finish!: () => void
    vi.mocked(provisioner.provision).mockImplementationOnce(async ({ parentPath }) => {
      await new Promise<void>((resolve) => (finish = resolve))
      return { path: `${parentPath}-x`, name: 'x', state: { source: parentPath } }
    })
    const pending = create()
    await vi.waitFor(() => expect(finish).toBeDefined())

    expect(service.cancel('op-1')).toBe(true)
    finish()

    await expect(pending).rejects.toMatchObject({ code: DerivedWorkspaceErrorCode.CANCELLED })
    expect(provisioner.rollback).toHaveBeenCalled()
    expect(derivedRows()).toEqual([])
  })

  it('shares one provisioning run between calls with the same operation id', async () => {
    const [first, second] = await Promise.all([create(), create()])

    expect(first.id).toBe(second.id)
    expect(provisioner.provision).toHaveBeenCalledTimes(1)
  })

  it('releases only after all referencing sessions are permanently deleted, and blocks new sessions in a released workspace', async () => {
    const session = await create()
    const workspaceId = session.workspaceId

    await expect(service.release(workspaceId, { keepFiles: false, force: false, options: {} })).rejects.toMatchObject({
      code: DerivedWorkspaceErrorCode.IN_USE
    })

    // Soft-delete (Trash/Archive) still leaves a restorable session bound to the workspace.
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, session.id)).run()
    await expect(service.release(workspaceId, { keepFiles: false, force: false, options: {} })).rejects.toMatchObject({
      code: DerivedWorkspaceErrorCode.IN_USE
    })

    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    await service.release(workspaceId, { keepFiles: false, force: false, options: { keep: false } })

    expect(provisioner.release).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/tmp/derived-parent-feature', force: false, options: { keep: false } }),
      expect.anything()
    )
    expect(derivedRows()[0].releasedAt).not.toBeNull()
    expect(provisionerState(workspaceId)).toBeUndefined()
    expect(() =>
      agentSessionService.create({ agentId: 'agent-1', name: 'Again', workspace: { type: 'user', workspaceId } })
    ).toThrow()
  })

  it('refuses a risky release until the user forces it', async () => {
    const session = await create()
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    risks = [{ messageKey: 'copy.risk.unsaved' }]

    await expect(
      service.release(session.workspaceId, { keepFiles: false, force: false, options: {} })
    ).rejects.toMatchObject({
      code: DerivedWorkspaceErrorCode.RELEASE_RISKS
    })
    expect(provisioner.release).not.toHaveBeenCalled()

    await service.release(session.workspaceId, { keepFiles: false, force: true, options: {} })
    expect(derivedRows()[0].releasedAt).not.toBeNull()
  })

  it('keeps the workspace in use when another bound session is archived or trashed', async () => {
    const original = await create()
    const fork = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Fork',
      workspace: { type: 'user', workspaceId: original.workspaceId }
    })
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, fork.id)).run()

    expect(await service.inspectRelease(original.workspaceId, original.id)).toMatchObject({ inUse: true })
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, original.id)).run()
    await expect(
      service.release(original.workspaceId, { keepFiles: false, force: true, options: {} })
    ).rejects.toMatchObject({
      code: DerivedWorkspaceErrorCode.IN_USE
    })
  })

  it('auto-releases purged workspaces without risks and keeps risky ones', async () => {
    const safe = await create({ operationId: 'op-safe', options: { label: 'safe' } })
    const risky = await create({ operationId: 'op-risky', options: { label: 'risky' } })
    vi.mocked(provisioner.inspectRelease).mockImplementation(async ({ path }) => ({
      risks: path.endsWith('risky') ? [{ messageKey: 'copy.risk.unsaved' }] : [],
      options: [{ id: 'keep', labelKey: 'k', defaultChecked: true }]
    }))
    dbh.db.delete(agentSessionTable).run()

    await service.releaseUnreferenced()

    const released = new Map(derivedRows().map((row) => [row.id, row.releasedAt !== null]))
    expect(released.get(safe.workspaceId)).toBe(true)
    expect(released.get(risky.workspaceId)).toBe(false)
    expect(provisioner.release).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/tmp/derived-parent-safe', options: { keep: true } }),
      expect.anything()
    )
  })

  it('keeps the directory when the user detaches it, even without the plugin', async () => {
    const session = await create()
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    await registry.disablePlugin('fixture.copy')

    expect(await service.inspectRelease(session.workspaceId)).toMatchObject({ available: false, inUse: false })
    await expect(
      service.release(session.workspaceId, { keepFiles: false, force: true, options: {} })
    ).rejects.toMatchObject({ code: DerivedWorkspaceErrorCode.PROVISIONER_NOT_FOUND })
    await service.release(session.workspaceId, { keepFiles: true, force: false, options: {} })

    expect(provisioner.release).not.toHaveBeenCalled()
    expect(derivedRows()[0].releasedAt).not.toBeNull()
  })

  it('reports a workspace as in use while another session on it is active', async () => {
    const session = await create()
    agentSessionService.create({
      agentId: 'agent-1',
      name: 'Fork',
      workspace: { type: 'user', workspaceId: session.workspaceId }
    })
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, session.id)).run()

    expect(await service.inspectRelease(session.workspaceId)).toMatchObject({ inUse: true })
  })

  it('does not count the session being deleted as using the workspace', async () => {
    const session = await create()

    expect(await service.inspectRelease(session.workspaceId)).toMatchObject({ inUse: true })
    expect(await service.inspectRelease(session.workspaceId, session.id)).toMatchObject({ inUse: false })
  })

  it('lists only unreleased derived workspaces belonging to the requested parent', async () => {
    const otherParentId = dbh.db.transaction(
      (tx) => agentWorkspaceService.findOrCreateByPathTx(tx, '/tmp/other-parent').id
    )
    const active = await create({ operationId: 'op-a', options: { label: 'alpha' } })
    const released = await create({ operationId: 'op-b', options: { label: 'beta' } })
    await create({ operationId: 'op-other', parentWorkspaceId: otherParentId, options: { label: 'gamma' } })

    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, released.id)).run()
    await service.release(released.workspaceId, { keepFiles: true, force: false, options: {} })

    const result = service.listByParent(parentId)
    expect(result.parentPath).toBe('/tmp/derived-parent')
    expect(result.workspaces.map((ws) => ws.id)).toEqual([active.workspaceId])
  })

  it('rebinds an existing empty session in-place without creating a second session', async () => {
    const empty = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Empty',
      workspace: { type: 'user', workspaceId: parentId }
    })

    const rebound = await create({ sessionId: empty.id, options: { label: 'inline' } })

    expect(rebound.id).toBe(empty.id)
    expect(rebound.workspace.type).toBe('derived')
    expect(rebound.workspace.path).toBe('/tmp/derived-parent-inline')
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(1)
    expect(pluginStorageService.getEntity('fixture.copy', 'session', empty.id, 'binding', 'branch')?.value).toBe(
      'inline'
    )
  })

  it('rolls back and rejects when a target session receives a message before commit', async () => {
    const target = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Race',
      workspace: { type: 'user', workspaceId: parentId }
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
    expect(derivedRows()).toEqual([])
  })

  it('allows switching an empty session to an unreleased derived workspace and back to its parent', async () => {
    const initial = await create({ options: { label: 'reusable' } })
    const empty = agentSessionService.create({
      agentId: 'agent-1',
      name: 'Switchable',
      workspace: { type: 'user', workspaceId: parentId }
    })

    const switched = agentSessionService.setWorkspace(empty.id, { type: 'user', workspaceId: initial.workspaceId })
    expect(switched.workspaceId).toBe(initial.workspaceId)

    const back = agentSessionService.setWorkspace(empty.id, { type: 'user', workspaceId: parentId })
    expect(back.workspaceId).toBe(parentId)
    expect(derivedRows()[0].releasedAt).toBeNull()
  })
})

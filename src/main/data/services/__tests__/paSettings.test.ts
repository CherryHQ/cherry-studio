import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { personalAssistantHandlers } from '@data/api/handlers/personalAssistant'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { pluginTable } from '@data/db/schemas/plugin'
import { pluginComponentTable } from '@data/db/schemas/pluginComponent'
import { createBuiltinAssistantSession } from '@main/ai/agents/createBuiltinAssistantSession'
import { ErrorCode } from '@shared/data/api/errors'

import { agentGlobalSkillService as skills } from '../AgentGlobalSkillService'
import { agentService as agents } from '../AgentService'
import { agentSessionService as sessions } from '../AgentSessionService'
import { agentWorkspaceService } from '../AgentWorkspaceService'
import { mcpServerService as servers } from '../McpServerService'
import { getPaSettingsSource, listPaSkills, resolveSessionAgentSettings } from '../paSettings'
import { personalAssistantService as pa } from '../PersonalAssistantService'

describe('Personal Assistant shared settings', () => {
  const dbh = setupTestDatabase()
  const settings = personalAssistantHandlers['/pa/settings']
  const read = () => settings.GET({})
  function openProject(name: string) {
    const workspaceId = agentWorkspaceService.findOrCreateByPath(resolve('test', name)).id
    pa.enableProject({ workspaceId })
    const project = pa.ensureProjectCoordinator(workspaceId)
    return { ...project, source: () => getPaSettingsSource(project.mainSessionId, project.agentId) }
  }

  it('uses one verified source for earlier and later projects without adopting project grants or modifying Workers', async () => {
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    const paths = vi
      .spyOn(application, 'getPath')
      .mockImplementation((key, file) =>
        key === 'feature.agents.builtin' ? resolve('resources/builtin-agents') : getPath(key, file)
      )
    onTestFinished(() => paths.mockRestore())
    const ordinary = createBuiltinAssistantSession()
    const owner = ordinary.agentId!
    sessions.createTx(
      dbh.db,
      'worker',
      { agentId: owner, name: '', workspace: { type: 'system' } },
      { type: 'conversation', purpose: 'worker' }
    )
    const before = agents.getAgent(owner)
    const skill = skills.insert({ name: 'Local', folderName: 'local', source: 'manual', contentHash: 'hash' })
    const server = servers.create({ name: 'Shared', command: 'fixture', isActive: true })
    const other = servers.create({ name: 'Private', command: 'fixture', isActive: true })
    const earlier = openProject('earlier')
    agents.replaceMcpsTx(dbh.db, earlier.agentId, [other.id])
    skills.upsertJoin(earlier.agentId, skill.id, true)
    expect(earlier.source()?.mcps).toEqual([])
    expect(await read()).toMatchObject({ skills: [{ id: skill.id, isEnabled: false }] })
    expect(pa.getGlobalBinding()).toBeUndefined()
    const events: string[] = []
    const sub = agents.onAgentUpdated(({ agentId }) => {
      if (!dbh.sqlite.inTransaction) events.push(agentId)
    })
    onTestFinished(() => sub.dispose())
    const changed = await settings.PATCH({
      body: {
        mcps: [server.id],
        disabledTools: ['bash'],
        permissionMode: 'acceptEdits',
        skillUpdates: [{ skillId: skill.id, isEnabled: true }]
      }
    })
    const global = pa.getGlobalBinding()!
    const later = openProject('later')
    expect(events).toEqual([global.agentId])
    expect(changed).toEqual(await read())
    expect(changed).toMatchObject({ skills: [{ id: skill.id, isEnabled: true }] })
    for (const source of [
      earlier.source(),
      later.source(),
      getPaSettingsSource(global.mainSessionId, global.agentId)
    ]) {
      expect(source).toEqual({
        agentId: global.agentId,
        mcps: [server.id],
        knowledgeBaseIds: [],
        disabledTools: ['bash'],
        permissionMode: 'acceptEdits'
      })
    }
    const projectAgent = agents.getAgent(earlier.agentId)!
    expect(resolveSessionAgentSettings(earlier.mainSessionId, projectAgent).agent).toMatchObject({
      id: earlier.agentId,
      mcps: [server.id],
      disabledTools: ['bash'],
      configuration: { permission_mode: 'acceptEdits' }
    })
    await settings.PATCH({
      body: { mcps: [], permissionMode: 'default', skillUpdates: [{ skillId: skill.id, isEnabled: false }] }
    })
    expect(resolveSessionAgentSettings(earlier.mainSessionId, projectAgent).agent).toMatchObject({
      id: earlier.agentId,
      mcps: [],
      configuration: { permission_mode: 'default' }
    })
    expect(earlier.source()).toMatchObject({ mcps: [], permissionMode: 'default', disabledTools: ['bash'] })
    expect(listPaSkills(later.source()?.agentId)).toMatchObject([{ id: skill.id, isEnabled: false }])
    expect(agents.getAgent(earlier.agentId)?.mcps).toEqual([other.id])
    expect(getPaSettingsSource(ordinary.id, owner)).toBeUndefined()
    expect(getPaSettingsSource('worker', owner)).toBeUndefined()
    expect(agents.getAgent(owner)).toEqual(before)
    expect(() => agents.updateAgent(global.agentId, { disabledTools: [] })).toThrow()
    expect(() => getPaSettingsSource(earlier.mainSessionId, global.agentId)).toThrow()
  })

  it('rejects unrelated fields and unsupported permission modes before creating a global identity', async () => {
    for (const body of [
      {},
      { permissionMode: 'plan' },
      { agentId: 'other', mcps: [] },
      { model: 'other', disabledTools: [] },
      { configuration: { builtin_role: 'assistant' } },
      { skillUpdates: [{ skillId: 'x', isEnabled: true, agentId: 'x' }] }
    ]) {
      await expect(settings.PATCH({ body } as never)).rejects.toThrow()
    }
    expect(pa.getGlobalBinding()).toBeUndefined()
  })

  it('rolls back the entire save when Extensions has disabled the source plugin', async () => {
    const skill = skills.insert({ name: 'Reports', folderName: 'reports', source: 'plugin', contentHash: 'hash' })
    dbh.db.insert(pluginTable).values({ id: 'pkg', source: 'zip', enabled: false }).run()
    dbh.db
      .insert(pluginComponentTable)
      .values({ pluginId: 'pkg', kind: 'skill', targetId: skill.id, componentKey: 'reports' })
      .run()
    const server = servers.create({ name: 'Remote', command: 'fixture', isActive: true })
    expect(await read()).toMatchObject({ skills: [] })
    const body = { mcps: [server.id], skillUpdates: [{ skillId: skill.id, isEnabled: true }] }
    await expect(settings.PATCH({ body })).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(pa.getGlobalBinding()).toBeUndefined()
    expect(dbh.db.select().from(agentTable).all()).toEqual([])
    dbh.db.update(pluginTable).set({ enabled: true }).where(eq(pluginTable.id, 'pkg')).run()
    await settings.PATCH({ body })
    dbh.db.update(pluginTable).set({ enabled: false }).where(eq(pluginTable.id, 'pkg')).run()
    await expect(settings.PATCH({ body: { ...body, mcps: [] } })).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(await read()).toMatchObject({ mcps: [server.id], skills: [] })
  })

  it('does not add an inactive, private or unknown MCP binding and still permits removing an inactive selection', async () => {
    const enabled = servers.create({ name: 'Enabled', command: 'fixture', isActive: true })
    const inactive = servers.create({ name: 'Inactive', command: 'fixture', isActive: false })
    const browser = servers.create({ name: '@cherry/browser', type: 'inMemory', isActive: true })
    await settings.PATCH({ body: { mcps: [enabled.id] } })
    for (const id of [inactive.id, browser.id, 'missing']) {
      await expect(settings.PATCH({ body: { mcps: [id], disabledTools: ['write'] } })).rejects.toMatchObject({
        code: ErrorCode.NOT_FOUND
      })
    }
    expect(await read()).toMatchObject({ mcps: [enabled.id], disabledTools: [] })
    servers.update(enabled.id, { isActive: false })
    expect(await settings.PATCH({ body: { mcps: [] } })).toMatchObject({ mcps: [] })
  })

  it('blocks reads and updates for a damaged global binding without changing the project identity', async () => {
    const project = openProject('intact')
    const global = pa.ensureGlobal()
    dbh.db.update(agentSessionTable).set({ deletedAt: 1 }).where(eq(agentSessionTable.id, global.mainSessionId)).run()
    await expect(read()).rejects.toMatchObject({ code: ErrorCode.CONFLICT })
    await expect(settings.PATCH({ body: { disabledTools: [] } })).rejects.toMatchObject({ code: ErrorCode.CONFLICT })
    expect(() => project.source()).toThrow()
    expect(pa.getCoordinatorBinding(project.mainSessionId)?.agentId).toBe(project.agentId)
  })

  it('overlays per-project policyOverride over global PA settings without affecting global PA or other projects', async () => {
    const globalMcp = servers.create({ name: 'GlobalMcp', command: 'fixture', isActive: true })
    const projectMcp = servers.create({ name: 'ProjectMcp', command: 'fixture', isActive: true })
    await settings.PATCH({
      body: {
        mcps: [globalMcp.id],
        disabledTools: ['bash'],
        permissionMode: 'acceptEdits'
      }
    })
    const global = pa.getGlobalBinding()!
    const workspaceA = agentWorkspaceService.findOrCreateByPath(resolve('test', 'override-a')).id
    const workspaceB = agentWorkspaceService.findOrCreateByPath(resolve('test', 'override-b')).id
    const createdA = pa.updateProject(workspaceA, {
      expectedRevision: 0,
      instructions: 'Project A instructions',
      policyOverride: { permissionMode: 'default' }
    })
    expect(createdA.policyOverride).toEqual({ permissionMode: 'default' })
    pa.enableProject({ workspaceId: workspaceB })
    const projectA = pa.ensureProjectCoordinator(workspaceA)
    const projectB = pa.ensureProjectCoordinator(workspaceB)

    // Partial override overlays only permissionMode; mcps and disabledTools still inherit from global PA.
    expect(getPaSettingsSource(projectA.mainSessionId, projectA.agentId)).toEqual({
      agentId: global.agentId,
      mcps: [globalMcp.id],
      knowledgeBaseIds: [],
      disabledTools: ['bash'],
      permissionMode: 'default'
    })
    expect(resolveSessionAgentSettings(projectA.mainSessionId, agents.getAgent(projectA.agentId)!).agent).toMatchObject(
      {
        mcps: [globalMcp.id],
        disabledTools: ['bash'],
        configuration: { permission_mode: 'default' }
      }
    )

    // Global PA and sibling project remain untouched.
    expect(await read()).toMatchObject({
      mcps: [globalMcp.id],
      disabledTools: ['bash'],
      permissionMode: 'acceptEdits'
    })
    expect(getPaSettingsSource(global.mainSessionId, global.agentId)).toEqual({
      agentId: global.agentId,
      mcps: [globalMcp.id],
      knowledgeBaseIds: [],
      disabledTools: ['bash'],
      permissionMode: 'acceptEdits'
    })
    expect(getPaSettingsSource(projectB.mainSessionId, projectB.agentId)).toEqual({
      agentId: global.agentId,
      mcps: [globalMcp.id],
      knowledgeBaseIds: [],
      disabledTools: ['bash'],
      permissionMode: 'acceptEdits'
    })
    expect(pa.resolveProject(workspaceB)).not.toHaveProperty('policyOverride')

    // Full override replaces permissionMode, mcps, and disabledTools and advances revision.
    const updatedA = pa.updateProject(workspaceA, {
      expectedRevision: createdA.revision,
      policyOverride: {
        permissionMode: 'auto',
        mcps: [projectMcp.id],
        disabledTools: ['write']
      }
    })
    expect(updatedA.revision).toBe(createdA.revision + 1)
    expect(updatedA.policyOverride).toEqual({
      permissionMode: 'auto',
      mcps: [projectMcp.id],
      disabledTools: ['write']
    })
    expect(getPaSettingsSource(projectA.mainSessionId, projectA.agentId)).toEqual({
      agentId: global.agentId,
      mcps: [projectMcp.id],
      knowledgeBaseIds: [],
      disabledTools: ['write'],
      permissionMode: 'auto'
    })

    // Clearing policyOverride with null (or empty {}) restores inheritance from global PA.
    const clearedA = pa.updateProject(workspaceA, {
      expectedRevision: updatedA.revision,
      policyOverride: null
    })
    expect(clearedA).not.toHaveProperty('policyOverride')
    expect(getPaSettingsSource(projectA.mainSessionId, projectA.agentId)).toEqual({
      agentId: global.agentId,
      mcps: [globalMcp.id],
      knowledgeBaseIds: [],
      disabledTools: ['bash'],
      permissionMode: 'acceptEdits'
    })

    const emptyClearedA = pa.updateProject(workspaceA, {
      expectedRevision: clearedA.revision,
      policyOverride: {}
    })
    expect(emptyClearedA).not.toHaveProperty('policyOverride')
  })
})

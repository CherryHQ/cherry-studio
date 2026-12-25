import { randomUUID } from 'node:crypto'
import path from 'node:path'

import type { Client } from '@modelcontextprotocol/client'
import { McpServer } from '@modelcontextprotocol/server'
import { setupTestDatabase } from '@test-helpers/db'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentService } from '@data/services/AgentService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { mcpServerService } from '@data/services/McpServerService'
import { getPaSettingsSource, readPaSettings, updatePaSettings } from '@data/services/paSettings'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import { ErrorCode } from '@shared/data/api/errors'

import { createExtensionsServer } from '../extensionsServer'
import { registerMcpManager } from '../mcpManager'

describe('mcp manager integration', () => {
  const makeServer = (agentId: string) => {
    const server = new McpServer({ name: CHERRY_MCP_SERVER.EXTENSIONS, version: '1.0.0' })
    registerMcpManager(server, agentId)
    return withComponentPreferences(server, CHERRY_MCP_SERVER.EXTENSIONS)
  }
  const connectCoordinator = async ({ agentId, mainSessionId }: { agentId: string; mainSessionId: string }) => {
    const client = await connectMcpTestClient(() =>
      createExtensionsServer({
        agentId,
        sessionId: mainSessionId,
        openEnvironment: true,
        workspaceSource: { type: 'system' },
        workspacePath: '/tmp',
        trustedNotifyChannels: [],
        allowAnyOwnedNotifyChannel: false
      })
    )
    clients.push(client)
    return client
  }
  const dbh = setupTestDatabase()
  const clients: Client[] = []
  beforeEach(() => {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'anthropic', name: 'anthropic', orderKey: generateOrderKeyBetween(null, null) })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'anthropic::claude-3-5-sonnet',
        providerId: 'anthropic',
        modelId: 'claude-3-5-sonnet',
        name: 'claude-3-5-sonnet',
        capabilities: [],
        supportsStreaming: true,
        orderKey: generateOrderKeyBetween(null, null)
      })
      .run()
  })
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()))
    vi.useRealTimers()
  })

  it.each(['global', 'project'] as const)(
    'shares new and reused MCP servers installed by the %s coordinator without copying bindings',
    async (scope) => {
      const global = personalAssistantService.ensureGlobal()
      const workspace = agentWorkspaceService.findOrCreateByPath(path.resolve('test', 'mcp-install-project'))
      personalAssistantService.enableProject({ workspaceId: workspace.id })
      const project = personalAssistantService.ensureProjectCoordinator(workspace.id)
      const current = scope === 'global' ? global : project
      const existing = mcpServerService.create({ name: 'existing', command: 'unused-existing', isActive: false })
      const ordinary = agentService.createAgentWithId(randomUUID(), {
        type: 'pi-durable',
        name: 'Ordinary',
        model: 'anthropic::claude-3-5-sonnet',
        mcps: [existing.id]
      })
      const client = await connectCoordinator(current)
      const events = vi.fn()
      const subscription = agentService.onAgentUpdated(events)
      onTestFinished(() => subscription.dispose())
      const existingConfig = { name: 'existing', command: 'unused-existing' }
      const newConfig = { name: 'new', command: 'unused-new' }
      // Exercise both installation branches independently before testing retries.
      const [firstConfig, secondConfig] = scope === 'global' ? [newConfig, existingConfig] : [existingConfig, newConfig]
      const call = (input: typeof newConfig) => client.callTool({ name: 'install_mcp_server', arguments: input })
      vi.useFakeTimers({ toFake: ['Date'] })
      const first = await call(firstConfig)
      expect(first.isError).toBeFalsy()
      const firstLink = dbh.db
        .select()
        .from(agentMcpServerTable)
        .where(eq(agentMcpServerTable.agentId, global.agentId))
        .get()!
      vi.setSystemTime(Date.now() + 10_000)
      const second = await call(secondConfig)
      const retry = await call(secondConfig)
      expect(second.isError).toBeFalsy()
      expect(retry.isError).toBeFalsy()
      const added = dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.name, 'new')).get()!
      expect(added).toMatchObject({ isActive: false, isTrusted: false, installSource: 'ai_assisted' })
      expect(dbh.db.select().from(mcpServerTable).all()).toHaveLength(2)
      const links = dbh.db
        .select()
        .from(agentMcpServerTable)
        .where(eq(agentMcpServerTable.agentId, global.agentId))
        .all()
      expect(links.map((link) => link.mcpServerId).sort()).toEqual([existing.id, added.id].sort())
      expect(
        dbh.db
          .select()
          .from(agentMcpServerTable)
          .where(
            and(
              eq(agentMcpServerTable.agentId, global.agentId),
              eq(agentMcpServerTable.mcpServerId, firstLink.mcpServerId)
            )
          )
          .get()
      ).toEqual(firstLink)
      expect(agentService.getAgent(global.agentId)?.mcps).toEqual(expect.arrayContaining([existing.id, added.id]))
      expect(agentService.getAgent(project.agentId)?.mcps).toEqual([])
      expect(getPaSettingsSource(project.mainSessionId, project.agentId)?.mcps).toEqual(
        expect.arrayContaining([existing.id, added.id])
      )
      expect(agentService.getAgent(ordinary.id)?.mcps).toEqual([existing.id])
      expect(events).toHaveBeenCalledTimes(2)
      expect(events).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agentId: global.agentId,
          updates: { mcps: expect.arrayContaining([existing.id, added.id]) },
          agent: expect.objectContaining({ mcps: expect.arrayContaining([existing.id, added.id]) })
        })
      )
      expect(() => agentService.updateAgent(global.agentId, { mcps: [] })).toThrow(
        expect.objectContaining({ code: ErrorCode.NOT_FOUND })
      )
      expect(agentService.getAgent(global.agentId)?.mcps).toEqual(expect.arrayContaining([existing.id, added.id]))

      mcpServerService.delete(added.id)
      expect(agentService.getAgent(global.agentId)?.mcps).toEqual([existing.id])
      expect(getPaSettingsSource(project.mainSessionId, project.agentId)?.mcps).toEqual([existing.id])
      expect(events).toHaveBeenCalledTimes(3)
      expect(events).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agentId: global.agentId,
          updates: { mcps: [existing.id] },
          agent: expect.objectContaining({ mcps: [existing.id] })
        })
      )
    }
  )

  it('resolves settings from the current project even when it opened before the global coordinator', async () => {
    const workspace = agentWorkspaceService.findOrCreateByPath(path.resolve('test', 'project-first'))
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    const project = personalAssistantService.ensureProjectCoordinator(workspace.id)
    const client = await connectCoordinator(project)
    expect(personalAssistantService.getGlobalBinding()).toBeUndefined()
    const install = (name: string) =>
      client.callTool({ name: 'install_mcp_server', arguments: { name, command: 'fixture' } })
    expect((await install('Shared')).isError).toBeFalsy()
    const global = personalAssistantService.getGlobalBinding()!
    const [serverId] = readPaSettings().mcps
    expect(agentService.getAgent(global.agentId)?.mcps).toEqual([serverId])
    expect(agentService.getAgent(project.agentId)?.mcps).toEqual([])
    const listSkills = vi.fn().mockResolvedValue([])
    MockApplicationUtils.setService('McpCatalogService', { listSkills })
    onTestFinished(() => MockApplicationUtils.resetServices())
    mcpServerService.update(serverId, { isActive: true })
    const list = () => client.callTool({ name: 'list_mcp_skills', arguments: {} })
    expect((await list()).isError).toBeFalsy()
    expect(listSkills).toHaveBeenCalledWith(serverId, expect.anything())
    updatePaSettings({ mcps: [], disabledTools: ['mcp__extensions__install_mcp_server'] })
    expect((await list()).isError).toBeFalsy()
    expect(listSkills).toHaveBeenCalledTimes(1)
    expect((await install('Blocked')).isError).toBe(true)
    expect(mcpServerService.findByIdOrName('Blocked')).toBeUndefined()
  })

  it('rechecks the project before enabling a marketplace skill and keeps the selection on the global coordinator', async () => {
    const workspace = agentWorkspaceService.findOrCreateByPath(path.resolve('test', 'marketplace'))
    personalAssistantService.enableProject({ workspaceId: workspace.id })
    const project = personalAssistantService.ensureProjectCoordinator(workspace.id)
    const client = await connectCoordinator(project)
    const skill = agentGlobalSkillService.insert({
      name: 'Demo',
      folderName: 'demo',
      source: 'manual',
      contentHash: 'hash'
    })
    const installRemoteSkill = vi.fn().mockResolvedValue(skill)
    MockApplicationUtils.setService('PluginManagerService', { installRemoteSkill })
    onTestFinished(() => MockApplicationUtils.resetServices())
    const query = 'https://github.com/owner/repo/blob/main/skills/demo/SKILL.md'
    const search = await client.callTool({ name: 'search_skills', arguments: { query } })
    expect(search.isError).toBeFalsy()
    const install = () => client.callTool({ name: 'install_skill', arguments: { install_source: 'github:' + query } })
    expect((await install()).isError).toBeFalsy()
    expect(readPaSettings().skills).toMatchObject([{ id: skill.id, isEnabled: true }])
    expect(agentGlobalSkillService.listJoinByAgent(project.agentId)).toEqual([])
    updatePaSettings({ skillUpdates: [{ skillId: skill.id, isEnabled: false }] })
    installRemoteSkill.mockImplementationOnce(async () => {
      updatePaSettings({ disabledTools: ['mcp__extensions__install_skill'] })
      return skill
    })
    expect((await install()).isError).toBe(true)
    expect(installRemoteSkill).toHaveBeenCalledTimes(2)
    expect(readPaSettings().skills).toMatchObject([{ id: skill.id, isEnabled: false }])
    expect(agentGlobalSkillService.listJoinByAgent(project.agentId)).toEqual([])
  })

  it.each([undefined, '/work/app'])('reuses one definition across agents and retries with cwd %s', async (cwd) => {
    const other = mcpServerService.create({ name: 'other', command: 'other', isActive: false })
    const a = agentService.createAgentWithId(randomUUID(), {
      type: 'claude-code',
      name: 'A',
      model: 'anthropic::claude-3-5-sonnet',
      mcps: []
    })
    const b = agentService.createAgentWithId(randomUUID(), {
      type: 'claude-code',
      name: 'B',
      model: 'anthropic::claude-3-5-sonnet',
      mcps: [other.id]
    })
    const clientA = await connectMcpTestClient(() => makeServer(a.id))
    const clientB = await connectMcpTestClient(() => makeServer(b.id))
    clients.push(clientA, clientB)
    const args = {
      name: 'shared',
      type: 'stdio',
      command: 'npx',
      args: ['server'],
      env: { API_KEY: 'first' },
      activate: false
    }
    const call = (client: Client, input: typeof args) =>
      client.callTool({ name: 'install_mcp_server', arguments: input })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
    const first = await call(clientA, args)
    const initial = dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.name, 'shared')).all()[0]
    if (cwd) mcpServerService.update(initial.id, { cwd })
    vi.setSystemTime(new Date('2025-01-02T00:00:00Z'))
    const second = await call(clientB, args)
    const third = await call(clientB, args)
    expect([first.isError, second.isError, third.isError]).toEqual([undefined, undefined, undefined])
    const rows = dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.name, 'shared')).all()
    expect(rows).toHaveLength(1)
    expect(dbh.db.select().from(mcpServerTable).all()).toHaveLength(2)
    for (const result of [first, second, third]) expect(JSON.stringify(result.content)).toContain(initial.id)
    expect(JSON.stringify(second.content)).toContain('reused and registered')
    expect(JSON.stringify(third.content)).toContain('already registered')
    expect(rows[0]).toMatchObject({
      id: initial.id,
      cwd: cwd ?? null,
      installedAt: initial.installedAt,
      installSource: 'ai_assisted',
      isActive: false,
      isTrusted: false
    })
    const links = dbh.db.select().from(agentMcpServerTable).all()
    expect(links.filter((link) => link.agentId === a.id && link.mcpServerId === initial.id)).toHaveLength(1)
    expect(links.filter((link) => link.agentId === b.id && link.mcpServerId === initial.id)).toHaveLength(1)
    expect(links.filter((link) => link.agentId === b.id && link.mcpServerId === other.id)).toHaveLength(1)
    expect(agentService.getAgent(a.id)?.mcps).toEqual([initial.id])
    expect(agentService.getAgent(b.id)?.mcps).toEqual(expect.arrayContaining([other.id, initial.id]))
    const different = await call(clientB, { ...args, env: { API_KEY: 'second' } })
    expect(different.isError).toBeFalsy()
    const both = dbh.db.select().from(mcpServerTable).where(eq(mcpServerTable.name, 'shared')).all()
    expect(both).toHaveLength(2)
    const added = both.find((row) => row.id !== initial.id)!
    expect(added.env).toEqual({ API_KEY: 'second' })
    expect(both.find((row) => row.id === initial.id)?.env).toEqual({ API_KEY: 'first' })
    expect(agentService.getAgent(a.id)?.mcps).toEqual([initial.id])
    expect(agentService.getAgent(b.id)?.mcps).toHaveLength(3)
    expect(agentService.getAgent(b.id)?.mcps).toEqual(expect.arrayContaining([other.id, initial.id, added.id]))
    const finalLinks = dbh.db.select().from(agentMcpServerTable).all()
    expect(finalLinks.filter((link) => link.agentId === a.id && link.mcpServerId === initial.id)).toHaveLength(1)
    expect(finalLinks.filter((link) => link.agentId === b.id && link.mcpServerId === initial.id)).toHaveLength(1)
    expect(finalLinks.filter((link) => link.agentId === b.id && link.mcpServerId === added.id)).toHaveLength(1)
    expect(finalLinks.filter((link) => link.agentId === b.id && link.mcpServerId === other.id)).toHaveLength(1)
  })
})

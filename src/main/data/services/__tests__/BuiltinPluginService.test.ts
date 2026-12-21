import { setupTestDatabase } from '@test-helpers/db'
import { describe, it, expect, vi } from 'vitest'

import { mcpServerHandlers } from '@data/api/handlers/mcpServers'
import { mcpToolTable } from '@data/db/schemas/mcpTool'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { builtinPluginService } from '@data/services/BuiltinPluginService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { sessionToolAccess } from '@main/ai/toolApproval/mcpAccess'
import {
  allowsBuiltinSkill,
  initializeBuiltinPlugins,
  isBuiltinEnabled,
  restoreBuiltinPlugin
} from '@main/services/plugins/builtinAgentPlugins'
import type { ComponentChange, McpComponentAccess } from '@shared/data/api/schemas/mcpServers'

describe('built-in plugin presets', () => {
  const dbh = setupTestDatabase()
  const id = 'builtin.knowledge'
  const server = 'knowledge'
  const params = { source: 'builtin', id }
  const endpoint = mcpServerHandlers['/mcp-access/:source/:id']
  const patch = async (body: ComponentChange) => (await endpoint.PATCH({ params, body })) as McpComponentAccess
  const read = async (pluginId: string = id) =>
    (await endpoint.GET({ params: { ...params, id: pluginId } })) as McpComponentAccess
  const approval = { kind: 'tool', field: 'autoApprove', server, name: 'kb_manage' } as const
  it.each(['builtin.github', 'builtin.vcs'])('starts %s disabled and preserves an explicit opt-in', (id) => {
    initializeBuiltinPlugins([id])
    expect(builtinPluginService.get(id).enabled).toBe(false)
    builtinPluginService.update(id, { kind: 'plugin', enabled: true })
    initializeBuiltinPlugins([id])
    expect(builtinPluginService.get(id).enabled).toBe(true)
  })

  it('isolates an earlier installed package that now shares a preset ID', async () => {
    const installed = 'builtin.files'
    dbh.db.transaction((tx) =>
      pluginInstallationService.upsertTx(tx, { id: installed, source: 'zip', digest: 'installed' })
    )
    initializeBuiltinPlugins([installed, id])
    expect(pluginInstallationService.getById(installed)).toMatchObject({
      digest: 'installed',
      installState: 'installed-enabled'
    })
    expect(pluginComponentService.getByPluginAndKey(installed, 'mcp', 'mcp')).toBeNull()
    expect(isBuiltinEnabled(installed)).toBe(false)
    expect(sessionToolAccess('files', 'to_markdown')?.enabled).toBe(false)
    await expect(read(installed)).rejects.toThrow()
    expect((await read()).servers[server].enabled).toBe(true)
    expect(pluginComponentService.getByPluginAndKey(id, 'mcp', 'mcp')).toBeDefined()
    dbh.db.transaction((tx) => pluginInstallationService.deleteByIdTx(tx, installed))
    expect(restoreBuiltinPlugin(installed)).toBe(true)
    expect(builtinPluginService.isShadowed(installed)).toBe(false)
    expect(isBuiltinEnabled(installed)).toBe(true)
    expect(sessionToolAccess('files', 'to_markdown')?.enabled).toBe(true)
    expect((await read(installed)).servers.files.enabled).toBe(true)
  })

  it('invalidates skill membership for server and tool availability changes only', async () => {
    initializeBuiltinPlugins([id])
    const name = 'cherry-knowledge-base'
    const skill = agentGlobalSkillService.insert({ name, folderName: name, source: 'builtin', contentHash: 'a' })
    const notify = vi.spyOn(agentGlobalSkillService, 'notifyGlobalEnabledChanges')
    try {
      await patch({ ...approval, value: true })
      expect(notify).not.toHaveBeenCalled()
      await patch({ ...approval, field: 'enabled', value: false })
      expect(notify).toHaveBeenCalledWith([skill.id])
      notify.mockClear()
      await patch({ kind: 'server', server, enabled: false })
      expect(notify).toHaveBeenCalledWith([skill.id])
    } finally {
      notify.mockRestore()
    }
  })

  it('withholds management skills when the workspace server is disabled and keeps standalone skills enabled', async () => {
    const owner = 'builtin.workspace'
    initializeBuiltinPlugins([owner, 'builtin.files', 'builtin.extensions'])
    const skill = { source: 'builtin', folderName: 'cherry-agent-management', namespace: null }
    expect(allowsBuiltinSkill(skill, [])).toBe(true)
    await endpoint.PATCH({
      params: { ...params, id: owner },
      body: { kind: 'server', server: 'workspace', enabled: false }
    })
    expect(allowsBuiltinSkill(skill, [])).toBe(false)
    await endpoint.PATCH({
      params: { ...params, id: 'builtin.files' },
      body: { kind: 'server', server: 'files', enabled: false }
    })
    expect(allowsBuiltinSkill({ source: 'builtin', folderName: 'office-transform', namespace: null }, [])).toBe(true)
    await endpoint.PATCH({
      params: { ...params, id: 'builtin.extensions' },
      body: { kind: 'server', server: 'extensions', enabled: false }
    })
    expect(allowsBuiltinSkill({ source: 'builtin', folderName: 'skill-creator', namespace: null }, [])).toBe(true)
  })

  it('keeps separate logical MCP servers on a shared transport without creating package installs', async () => {
    const other = 'builtin.web-search'
    initializeBuiltinPlugins([id, other])
    const logicalId = pluginComponentService.getByPluginAndKey(id, 'mcp', 'mcp')!.targetId!
    expect(pluginComponentService.getByPluginAndKey(other, 'mcp', 'mcp')!.targetId).not.toBe(logicalId)
    expect(pluginInstallationService.listAll()).toEqual([])
    expect(mcpServerService.findByIdOrName(logicalId)).toBeUndefined()
    await patch({ kind: 'server', server, enabled: false })
    initializeBuiltinPlugins([id, other])
    expect(pluginComponentService.getByPluginAndKey(id, 'mcp', 'mcp')!.targetId).toBe(logicalId)
    expect((await read(other)).servers['web-search'].enabled).toBe(true)
    expect((await read()).servers[server].enabled).toBe(false)
    expect(() =>
      dbh.db.transaction((tx) => pluginInstallationService.upsertTx(tx, { id, source: 'zip', digest: 'hash' }))
    ).toThrow()
  })

  it('uses one skill switch in global settings and plugin settings even when synchronization runs after registration', async () => {
    initializeBuiltinPlugins([id])
    const name = 'cherry-knowledge-base'
    expect(pluginComponentService.getByPluginAndKey(id, 'skill', name)?.targetId).toBeNull()
    await patch({ kind: 'skill', name, enabled: false })
    expect(builtinPluginService.get(id).components.disabledSkills).toEqual([name])
    const skill = agentGlobalSkillService.insert({ name, folderName: name, source: 'builtin', contentHash: 'a' })
    expect(pluginComponentService.getByPluginAndKey(id, 'skill', name)?.targetId).toBe(skill.id)
    expect(agentGlobalSkillService.getById(skill.id)?.isGlobalEnabled).toBe(false)
    agentGlobalSkillService.deleteById(skill.id)
    expect(pluginComponentService.getByPluginAndKey(id, 'skill', name)?.targetId).toBeNull()
    const replacement = agentGlobalSkillService.insert({ name, folderName: name, source: 'builtin', contentHash: 'b' })
    initializeBuiltinPlugins([id])
    expect(agentGlobalSkillService.getById(replacement.id)?.isGlobalEnabled).toBe(false)
    expect(agentGlobalSkillService.updateGlobalEnabled(replacement.id, true)?.isGlobalEnabled).toBe(true)
    expect((await read()).disabledSkills).toEqual([])
  })

  it('persists only overrides across registration and keeps session servers out of the external list', async () => {
    initializeBuiltinPlugins([id])
    expect((await read()).servers[server].toolSettings.kb_manage.autoApprove).toBe(false)
    await patch({ ...approval, value: false })
    initializeBuiltinPlugins([id])
    expect(dbh.db.select().from(mcpToolTable).all()).toMatchObject([{ toolName: 'kb_manage', autoApprove: false }])
    await patch({ ...approval, value: true })
    await patch({ kind: 'skill', name: 'cherry-knowledge-base', enabled: false })
    await patch({ kind: 'server', server, enabled: false })
    builtinPluginService.update(id, { kind: 'plugin', enabled: false })
    initializeBuiltinPlugins([id])
    expect(builtinPluginService.get(id).enabled).toBe(false)
    builtinPluginService.update(id, { kind: 'plugin', enabled: true })
    const restored = await patch({ kind: 'server', server, enabled: true })
    expect(restored.disabledSkills).toEqual(['cherry-knowledge-base'])
    expect(restored.servers[server].toolSettings.kb_manage.autoApprove).toBe(true)
    expect(sessionToolAccess(server, 'kb_manage')?.approval).toBe('auto')
    expect(mcpServerService.list({}).items).toHaveLength(0)
    await patch({ ...approval, value: null })
    await patch({ kind: 'skill', name: 'cherry-knowledge-base', enabled: true })
    expect(dbh.db.select().from(mcpToolTable).all()).toEqual([])
    expect((await read()).servers[server].toolSettings.kb_manage.autoApprove).toBe(false)
  })
  it('persists tool overrides and server enable state on the consolidated workspace component', async () => {
    const owner = 'builtin.workspace'
    initializeBuiltinPlugins([owner])
    const change = { ...approval, server: 'workspace', name: 'update_agent', value: true }
    await endpoint.PATCH({ params: { ...params, id: owner }, body: change })
    await endpoint.PATCH({
      params: { ...params, id: owner },
      body: { kind: 'server', server: 'workspace', enabled: false }
    })
    expect((await read(owner)).servers.workspace.enabled).toBe(false)
    expect(builtinPluginService.get(owner).components).toEqual({
      disabledServers: ['mcp'],
      tools: { mcp: { update_agent: { autoApprove: true } } }
    })
    expect(sessionToolAccess('workspace', 'update_agent')?.enabled).toBe(false)
    await endpoint.PATCH({
      params: { ...params, id: owner },
      body: { kind: 'server', server: 'workspace', enabled: true }
    })
    expect(sessionToolAccess('workspace', 'update_agent')?.approval).toBe('auto')
    await endpoint.PATCH({ params: { ...params, id: owner }, body: { ...change, value: null } })
    expect((await read(owner)).servers.workspace.toolSettings.update_agent.autoApprove).toBe(false)
  })

  it('rejects components outside the plugin and shares a single approval for the automation REPL', async () => {
    initializeBuiltinPlugins(['builtin.browser', 'builtin.computer-use'])
    await expect(patch({ ...approval, name: 'web_fetch', value: true })).rejects.toThrow()
    const paramsForComputer = { ...params, id: 'builtin.computer-use' }
    const js = { ...approval, server: 'automation', name: 'js' }
    await endpoint.PATCH({ params: paramsForComputer, body: { ...js, value: false } })
    await endpoint.PATCH({ params: paramsForComputer, body: { ...js, field: 'enabled', value: false } })
    expect((await read('builtin.browser')).servers.automation.toolSettings.js).toEqual({
      enabled: true,
      autoApprove: false
    })
    await endpoint.PATCH({ params: paramsForComputer, body: { ...js, value: null } })
    expect((await read('builtin.browser')).servers.automation.toolSettings.js.autoApprove).toBe(true)
    expect((await read('builtin.computer-use')).servers.automation.toolSettings.js).toEqual({
      enabled: false,
      autoApprove: true
    })
  })
})

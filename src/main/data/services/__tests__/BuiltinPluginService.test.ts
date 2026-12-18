import { setupTestDatabase } from '@test-helpers/db'
import { describe, it, expect } from 'vitest'

import { mcpServerHandlers } from '@data/api/handlers/mcpServers'
import { mcpToolOverrideTable } from '@data/db/schemas/mcpToolOverride'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { builtinPluginService } from '@data/services/BuiltinPluginService'
import { mcpServerService } from '@data/services/McpServerService'
import { pluginComponentService } from '@data/services/PluginComponentService'
import { pluginInstallationService } from '@data/services/PluginInstallationService'
import { findBuiltinToolPolicy } from '@main/ai/toolApproval/builtinToolPolicy'
import { initializeBuiltinPlugins } from '@main/services/plugins/builtinAgentPlugins'
import type { ComponentChange, McpComponentAccess } from '@shared/data/api/schemas/mcpServers'

describe('built-in plugin presets', () => {
  const dbh = setupTestDatabase()
  const id = 'builtin.knowledge-base'
  const server = 'cherry-tools'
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

  it('keeps separate logical MCP servers on a shared transport without creating package installs', async () => {
    const other = 'builtin.web-search'
    initializeBuiltinPlugins([id, other])
    const logicalId = pluginComponentService.getByPluginAndKey(id, 'mcp', 'mcp')!.targetId
    expect(pluginComponentService.getByPluginAndKey(other, 'mcp', 'mcp')!.targetId).not.toBe(logicalId)
    expect(pluginInstallationService.listAll()).toEqual([])
    expect(mcpServerService.findByIdOrName(logicalId)).toBeUndefined()
    await patch({ kind: 'server', server, enabled: false })
    initializeBuiltinPlugins([id, other])
    expect(pluginComponentService.getByPluginAndKey(id, 'mcp', 'mcp')!.targetId).toBe(logicalId)
    expect((await read(other)).servers[server].enabled).toBe(true)
    expect((await read()).servers[server].enabled).toBe(false)
    expect(() =>
      dbh.db.transaction((tx) => pluginInstallationService.upsertTx(tx, { id, source: 'zip', digest: 'hash' }))
    ).toThrow()
  })

  it('uses one skill switch in global settings and plugin settings even when synchronization runs after registration', async () => {
    initializeBuiltinPlugins([id])
    const name = 'cherry-knowledge-base'
    const skill = agentGlobalSkillService.insert({ name, folderName: name, source: 'builtin', contentHash: 'a' })
    await patch({ kind: 'skill', name, enabled: false })
    expect(agentGlobalSkillService.getById(skill.id)?.isGlobalEnabled).toBe(false)
    agentGlobalSkillService.deleteById(skill.id)
    const replacement = agentGlobalSkillService.insert({ name, folderName: name, source: 'builtin', contentHash: 'b' })
    initializeBuiltinPlugins([id])
    expect(agentGlobalSkillService.getById(replacement.id)?.isGlobalEnabled).toBe(false)
    expect(agentGlobalSkillService.updateGlobalEnabled(replacement.id, true)?.isGlobalEnabled).toBe(true)
    expect((await read()).disabledSkills).toEqual([])
  })

  it('persists only overrides across registration and keeps session servers out of the external list', async () => {
    initializeBuiltinPlugins([id])
    expect((await read()).servers[server].disabledAutoApproveTools).toEqual(['kb_manage'])
    await patch({ ...approval, value: true })
    await patch({ kind: 'skill', name: 'cherry-knowledge-base', enabled: false })
    await patch({ kind: 'server', server, enabled: false })
    builtinPluginService.update(id, { kind: 'plugin', enabled: false })
    initializeBuiltinPlugins([id])
    expect(builtinPluginService.get(id).enabled).toBe(false)
    builtinPluginService.update(id, { kind: 'plugin', enabled: true })
    const restored = await patch({ kind: 'server', server, enabled: true })
    expect(restored.disabledSkills).toEqual(['cherry-knowledge-base'])
    expect(restored.servers[server].disabledAutoApproveTools).toEqual([])
    expect(findBuiltinToolPolicy('mcp__cherry-tools__kb_manage', new Set([server]))?.approval).toBe('auto')
    expect(mcpServerService.list({}).items).toHaveLength(0)
    await patch({ ...approval, value: null })
    await patch({ kind: 'skill', name: 'cherry-knowledge-base', enabled: true })
    expect(dbh.db.select().from(mcpToolOverrideTable).all()).toEqual([])
    expect((await read()).servers[server].disabledAutoApproveTools).toEqual(['kb_manage'])
  })
  it('keeps host and primary components separate and restores the preset after reset', async () => {
    const owner = 'builtin.agent-management'
    initializeBuiltinPlugins([owner])
    const change = { ...approval, server: 'assistant', name: 'update_agent', value: true }
    await endpoint.PATCH({ params: { ...params, id: owner }, body: change })
    await endpoint.PATCH({ params: { ...params, id: owner }, body: { kind: 'server', server, enabled: false } })
    expect((await read(owner)).servers.assistant.enabled).toBe(true)
    expect(builtinPluginService.get(owner).components).toEqual({
      disabledServers: ['mcp'],
      tools: { hostMcp: { update_agent: { autoApprove: true } } }
    })
    expect(findBuiltinToolPolicy('mcp__assistant__update_agent', new Set(['assistant']))?.approval).toBe('auto')
    await endpoint.PATCH({ params: { ...params, id: owner }, body: { ...change, value: null } })
    expect((await read(owner)).servers.assistant.disabledAutoApproveTools).toContain('update_agent')
  })

  it('rejects components outside the plugin and shares a single approval for the automation REPL', async () => {
    initializeBuiltinPlugins(['builtin.browser', 'builtin.computer-use'])
    await expect(patch({ ...approval, name: 'web_fetch', value: true })).rejects.toThrow()
    await endpoint.PATCH({
      params: { ...params, id: 'builtin.computer-use' },
      body: { ...approval, server: 'automation', name: 'js', value: false }
    })
    expect((await read('builtin.browser')).servers.automation.disabledAutoApproveTools).toEqual(['js'])
  })
})

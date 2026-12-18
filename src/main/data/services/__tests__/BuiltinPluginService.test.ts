import { setupTestDatabase } from '@test-helpers/db'
import { describe, it, expect } from 'vitest'

import { mcpServerHandlers } from '@data/api/handlers/mcpServers'
import { builtinPluginTable } from '@data/db/schemas/builtinPlugin'
import { builtinPluginService } from '@data/services/BuiltinPluginService'
import { mcpServerService } from '@data/services/McpServerService'
import { findBuiltinToolPolicy } from '@main/ai/toolApproval/builtinToolPolicy'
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
  it('persists only overrides across registration and keeps session servers out of the external list', async () => {
    builtinPluginService.initialize([id])
    expect((await read()).servers[server].disabledAutoApproveTools).toEqual(['kb_manage'])
    await patch({ ...approval, value: true })
    await patch({ kind: 'skill', name: 'cherry-knowledge-base', enabled: false })
    await patch({ kind: 'server', server, enabled: false })
    builtinPluginService.update(id, { kind: 'plugin', enabled: false })
    builtinPluginService.initialize([id])
    expect(builtinPluginService.get(id).enabled).toBe(false)
    builtinPluginService.update(id, { kind: 'plugin', enabled: true })
    const restored = await patch({ kind: 'server', server, enabled: true })
    expect(restored.disabledSkills).toEqual(['cherry-knowledge-base'])
    expect(restored.servers[server].disabledAutoApproveTools).toEqual([])
    expect(findBuiltinToolPolicy('mcp__cherry-tools__kb_manage', new Set([server]))?.approval).toBe('auto')
    expect(mcpServerService.list({}).items).toHaveLength(0)
    await patch({ ...approval, value: null })
    await patch({ kind: 'skill', name: 'cherry-knowledge-base', enabled: true })
    expect(dbh.db.select().from(builtinPluginTable).get()?.components).toEqual({})
    expect((await read()).servers[server].disabledAutoApproveTools).toEqual(['kb_manage'])
  })
  it('keeps host and primary components separate and restores the preset after reset', async () => {
    const owner = 'builtin.agent-management'
    builtinPluginService.initialize([owner])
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
    builtinPluginService.initialize(['builtin.browser', 'builtin.computer-use'])
    await expect(patch({ ...approval, name: 'web_fetch', value: true })).rejects.toThrow()
    await endpoint.PATCH({
      params: { ...params, id: 'builtin.computer-use' },
      body: { ...approval, server: 'automation', name: 'js', value: false }
    })
    expect((await read('builtin.browser')).servers.automation.disabledAutoApproveTools).toEqual(['js'])
  })
})

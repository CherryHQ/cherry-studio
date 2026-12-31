import { setupTestDatabase } from '@test-helpers/db'
import { describe, it, expect, vi } from 'vitest'

import { mcpToolTable } from '@data/db/schemas/mcpTool'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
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
import { getBuiltinComponentAccess, patchBuiltinComponentAccess } from '@main/services/plugins/builtinPluginAccess'
import { builtinPluginState } from '@main/services/plugins/builtinPluginState'
import { LIVE_INTERPRETER_PLUGIN_ID } from '@shared/ai/interpretation'
import { McpComponentAccessSchema, McpToolSettingsSchema, type ComponentChange } from '@shared/data/types/mcpServer'

describe('built-in plugin presets', () => {
  const dbh = setupTestDatabase()
  const id = 'builtin.knowledge'
  const server = 'knowledge'
  const patch = (body: ComponentChange, pluginId: string = id) => patchBuiltinComponentAccess(pluginId, body)
  const read = (pluginId: string = id) => getBuiltinComponentAccess(pluginId)
  const approval = { kind: 'tool', field: 'autoApprove', server, name: 'kb_manage' } as const

  it('isolates an earlier installed package that now shares a preset ID', () => {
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
    expect(() => read(installed)).toThrow()
    expect(read().servers[server].enabled).toBe(true)
    expect(pluginComponentService.getByPluginAndKey(id, 'mcp', 'mcp')).toBeDefined()
    dbh.db.transaction((tx) => pluginInstallationService.deleteByIdTx(tx, installed))
    expect(restoreBuiltinPlugin(installed)).toBe(true)
    expect(builtinPluginState.isShadowed(installed)).toBe(false)
    expect(isBuiltinEnabled(installed)).toBe(true)
    expect(sessionToolAccess('files', 'to_markdown')?.enabled).toBe(true)
    expect(read(installed).servers.files.enabled).toBe(true)
  })

  it('leaves live interpretation off until someone switches it on, and then keeps the choice', () => {
    initializeBuiltinPlugins([LIVE_INTERPRETER_PLUGIN_ID, id])
    expect(isBuiltinEnabled(LIVE_INTERPRETER_PLUGIN_ID)).toBe(false)
    expect(isBuiltinEnabled(id)).toBe(true)

    builtinPluginState.update(LIVE_INTERPRETER_PLUGIN_ID, { kind: 'plugin', enabled: true })
    initializeBuiltinPlugins([LIVE_INTERPRETER_PLUGIN_ID, id])
    expect(isBuiltinEnabled(LIVE_INTERPRETER_PLUGIN_ID)).toBe(true)
  })

  it('invalidates skill membership for server and tool availability changes only', () => {
    initializeBuiltinPlugins([id])
    const name = 'cherry-knowledge-base'
    const skill = agentGlobalSkillService.insert({ name, folderName: name, source: 'builtin', contentHash: 'a' })
    const notify = vi.spyOn(agentGlobalSkillService, 'notifyGlobalEnabledChanges')
    try {
      patch({ ...approval, value: true })
      expect(notify).not.toHaveBeenCalled()
      patch({ ...approval, field: 'enabled', value: false })
      expect(notify).toHaveBeenCalledWith([skill.id])
      notify.mockClear()
      patch({ kind: 'server', server, enabled: false })
      expect(notify).toHaveBeenCalledWith([skill.id])
    } finally {
      notify.mockRestore()
    }
  })

  it('withholds management skills when the workspace server is disabled and keeps standalone skills enabled', () => {
    const owner = 'builtin.workspace'
    initializeBuiltinPlugins([owner, 'builtin.files', 'builtin.extensions'])
    const skill = { source: 'builtin', folderName: 'cherry-agent-management', namespace: null }
    expect(allowsBuiltinSkill(skill, [])).toBe(true)
    patch({ kind: 'server', server: 'workspace', enabled: false }, owner)
    expect(allowsBuiltinSkill(skill, [])).toBe(false)
    patch({ kind: 'server', server: 'files', enabled: false }, 'builtin.files')
    expect(allowsBuiltinSkill({ source: 'builtin', folderName: 'office-transform', namespace: null }, [])).toBe(true)
    patch({ kind: 'server', server: 'extensions', enabled: false }, 'builtin.extensions')
    expect(allowsBuiltinSkill({ source: 'builtin', folderName: 'skill-creator', namespace: null }, [])).toBe(true)
  })

  it('keeps separate logical MCP servers on a shared transport without creating package installs', () => {
    const other = 'builtin.web-search'
    initializeBuiltinPlugins([id, other])
    const logicalId = pluginComponentService.getByPluginAndKey(id, 'mcp', 'mcp')!.targetId!
    expect(pluginComponentService.getByPluginAndKey(other, 'mcp', 'mcp')!.targetId).not.toBe(logicalId)
    expect(pluginInstallationService.listAll()).toEqual([])
    expect(mcpServerService.findByIdOrName(logicalId)).toBeUndefined()
    patch({ kind: 'server', server, enabled: false })
    initializeBuiltinPlugins([id, other])
    expect(pluginComponentService.getByPluginAndKey(id, 'mcp', 'mcp')!.targetId).toBe(logicalId)
    expect(read(other).servers['web-search'].enabled).toBe(true)
    expect(read().servers[server].enabled).toBe(false)
    expect(() =>
      dbh.db.transaction((tx) => pluginInstallationService.upsertTx(tx, { id, source: 'zip', digest: 'hash' }))
    ).toThrow()
  })

  it('uses one skill switch in global settings and plugin settings even when synchronization runs after registration', () => {
    initializeBuiltinPlugins([id])
    const name = 'cherry-knowledge-base'
    expect(pluginComponentService.getByPluginAndKey(id, 'skill', name)?.targetId).toBeNull()
    patch({ kind: 'skill', name, enabled: false })
    expect(builtinPluginState.get(id).components.disabledSkills).toEqual([name])
    const skill = agentGlobalSkillService.insert({ name, folderName: name, source: 'builtin', contentHash: 'a' })
    expect(pluginComponentService.getByPluginAndKey(id, 'skill', name)?.targetId).toBe(skill.id)
    expect(agentGlobalSkillService.getById(skill.id)?.isGlobalEnabled).toBe(false)
    agentGlobalSkillService.deleteById(skill.id)
    expect(pluginComponentService.getByPluginAndKey(id, 'skill', name)?.targetId).toBeNull()
    const replacement = agentGlobalSkillService.insert({ name, folderName: name, source: 'builtin', contentHash: 'b' })
    initializeBuiltinPlugins([id])
    expect(agentGlobalSkillService.getById(replacement.id)?.isGlobalEnabled).toBe(false)
    expect(agentGlobalSkillService.updateGlobalEnabled(replacement.id, true)?.isGlobalEnabled).toBe(true)
    expect(builtinPluginState.get(id).components.disabledSkills).toBeUndefined()
    expect(read().disabledSkills).toEqual([])
  })

  it('persists only overrides across registration and keeps session servers out of the external list', () => {
    initializeBuiltinPlugins([id])
    expect(read().servers[server].toolSettings.kb_manage.autoApprove).toBe(false)
    patch({ ...approval, value: false })
    initializeBuiltinPlugins([id])
    expect(dbh.db.select().from(mcpToolTable).all()).toMatchObject([{ toolName: 'kb_manage', autoApprove: false }])
    patch({ ...approval, value: true })
    patch({ kind: 'skill', name: 'cherry-knowledge-base', enabled: false })
    patch({ kind: 'server', server, enabled: false })
    builtinPluginState.update(id, { kind: 'plugin', enabled: false })
    initializeBuiltinPlugins([id])
    expect(builtinPluginState.get(id).enabled).toBe(false)
    builtinPluginState.update(id, { kind: 'plugin', enabled: true })
    const restored = patch({ kind: 'server', server, enabled: true })
    expect(restored.disabledSkills).toEqual(['cherry-knowledge-base'])
    expect(restored.servers[server].toolSettings.kb_manage.autoApprove).toBe(true)
    expect(sessionToolAccess(server, 'kb_manage')?.approval).toBe('auto')
    expect(mcpServerService.list({}).items).toHaveLength(0)
    patch({ ...approval, value: null })
    patch({ kind: 'skill', name: 'cherry-knowledge-base', enabled: true })
    expect(dbh.db.select().from(mcpToolTable).all()).toEqual([])
    expect(read().servers[server].toolSettings.kb_manage.autoApprove).toBe(false)
  })

  it('keeps mandatory approvals in built-in access results across saved auto-approval overrides', () => {
    const owner = 'builtin.app'
    initializeBuiltinPlugins([owner])
    patch({ ...approval, server: 'app', name: 'redaction_update', value: true }, owner)
    initializeBuiltinPlugins([owner])
    const settings = McpComponentAccessSchema.parse(read(owner)).servers.app.toolSettings
    expect(settings.redaction_update).toMatchObject({ autoApprove: true, alwaysAsk: true })
    expect(settings.redaction_status.alwaysAsk).toBeUndefined()
    expect(sessionToolAccess('app', 'redaction_update')?.alwaysAsk).toBe(true)
    expect(McpToolSettingsSchema.safeParse(settings).success).toBe(false)
  })

  it('persists tool overrides and server enable state on the consolidated workspace component', () => {
    const owner = 'builtin.workspace'
    initializeBuiltinPlugins([owner])
    const change = { ...approval, server: 'workspace', name: 'update_agent', value: true }
    patch(change, owner)
    patch({ kind: 'server', server: 'workspace', enabled: false }, owner)
    expect(read(owner).servers.workspace.enabled).toBe(false)
    expect(builtinPluginState.get(owner).components).toEqual({
      disabledServers: ['mcp'],
      tools: { mcp: { update_agent: { autoApprove: true } } }
    })
    expect(sessionToolAccess('workspace', 'update_agent')?.enabled).toBe(false)
    patch({ kind: 'server', server: 'workspace', enabled: true }, owner)
    expect(sessionToolAccess('workspace', 'update_agent')?.approval).toBe('auto')
    patch({ ...change, value: null }, owner)
    expect(read(owner).servers.workspace.toolSettings.update_agent.autoApprove).toBe(false)
  })

  it('rejects components outside the plugin and shares a single approval for the automation REPL', () => {
    initializeBuiltinPlugins(['builtin.browser', 'builtin.computer-use'])
    expect(() => patch({ ...approval, name: 'web_fetch', value: true })).toThrow()
    const js = { ...approval, server: 'automation', name: 'js' }
    patch({ ...js, value: false }, 'builtin.computer-use')
    patch({ ...js, field: 'enabled', value: false }, 'builtin.computer-use')
    expect(read('builtin.browser').servers.automation.toolSettings.js).toEqual({
      enabled: true,
      autoApprove: false
    })
    patch({ ...js, value: null }, 'builtin.computer-use')
    expect(read('builtin.browser').servers.automation.toolSettings.js.autoApprove).toBe(true)
    expect(read('builtin.computer-use').servers.automation.toolSettings.js).toEqual({
      enabled: false,
      autoApprove: true
    })
  })
})

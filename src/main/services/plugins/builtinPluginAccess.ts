import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import type { ComponentChange, McpComponentAccess } from '@shared/data/types/mcpServer'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'

import { builtinAgentPlugins, builtinToolDefaults } from './builtinPluginCatalog'
import { builtinPluginState, pluginToolSettings } from './builtinPluginState'

function findBuiltinPlugin(id: string) {
  const plugin = builtinAgentPlugins.find((p) => p.id === id)
  if (!plugin || builtinPluginState.isShadowed(id)) {
    throw new IpcError(IpcErrorCode.INTERNAL, `Unknown built-in plugin: ${id}`)
  }
  return plugin
}

function buildAccess(plugin: (typeof builtinAgentPlugins)[number]): McpComponentAccess {
  const data = builtinPluginState.get(plugin.id).components
  return {
    disabledSkills: data.disabledSkills ?? [],
    servers: Object.fromEntries(
      plugin.mcpServers.map(({ key, name, tools }) => [
        name,
        {
          enabled: !data.disabledServers?.includes(key),
          toolSettings: Object.fromEntries(
            tools.map((tool) => [tool, pluginToolSettings(plugin.id, builtinToolDefaults.get(name + '/' + tool)!)])
          )
        }
      ])
    )
  }
}

export function getBuiltinComponentAccess(id: string): McpComponentAccess {
  return buildAccess(findBuiltinPlugin(id))
}

export function patchBuiltinComponentAccess(id: string, change: ComponentChange): McpComponentAccess {
  const plugin = findBuiltinPlugin(id)
  if (change.kind === 'skill') {
    const skills = [...plugin.skills, ...('roleSkills' in plugin ? plugin.roleSkills : [])]
    if (!skills.some((skill) => skill === change.name)) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin component: ${id}`)
    }
    builtinPluginState.update(id, change)
  } else if (change.kind === 'server') {
    const endpoint = plugin.mcpServers.find((mcp) => mcp.name === change.server)
    if (!endpoint) throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin component: ${id}`)
    builtinPluginState.update(id, { ...change, server: endpoint.key })
  } else {
    const preset = builtinToolDefaults.get(change.server + '/' + change.name)
    if (!preset?.componentKeys.has(id)) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown plugin component: ${id}`)
    }
    const owner = change.field === 'autoApprove' ? preset.owner : id
    const componentKey = preset.componentKeys.get(owner)!
    if (!builtinPluginState.patchTool(owner, componentKey, change)) {
      throw new IpcError(IpcErrorCode.INTERNAL, `Unknown built-in plugin: ${owner}`)
    }
  }
  if (change.kind !== 'tool' || change.field === 'enabled') {
    agentGlobalSkillService.notifyGlobalEnabledChanges(
      agentGlobalSkillService.listBySourcePluginId(id).map((skill) => skill.id)
    )
  }
  return buildAccess(plugin)
}

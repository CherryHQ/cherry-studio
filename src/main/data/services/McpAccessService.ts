import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { builtinPluginService } from '@data/services/BuiltinPluginService'
import { mcpServerService } from '@data/services/McpServerService'
import {
  builtinToolDefaults,
  builtinAgentPlugins,
  pluginToolSettings
} from '@main/services/plugins/builtinAgentPlugins'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { ComponentChange, McpComponentAccess } from '@shared/data/api/schemas/mcpServers'

import { mcpToolService } from './McpToolService'
import { pluginComponentService } from './PluginComponentService'

export function resolveMcpAccess(source: string, id: string, change?: ComponentChange): McpComponentAccess {
  if (source === 'server') {
    if (change && change.kind !== 'tool') throw DataApiErrorFactory.invalidOperation('MCP access', 'Expected a tool')
    const server = change ? mcpServerService.updateToolAccess(id, change) : mcpServerService.getById(id)
    return {
      disabledSkills: [],
      servers: {
        [server.name]: {
          enabled: server.isActive,
          toolSettings: server.toolSettings ?? {}
        }
      }
    }
  }
  const plugin = source === 'builtin' && builtinAgentPlugins.find((p) => p.id === id)
  if (!plugin || builtinPluginService.isShadowed(id)) throw DataApiErrorFactory.notFound('BuiltinPlugin', id)
  const endpoints = plugin.mcpServers
  if (change) {
    if (change.kind === 'skill') {
      const skills = [...plugin.skills, ...('roleSkills' in plugin ? plugin.roleSkills : [])]
      if (!skills.some((skill) => skill === change.name)) throw DataApiErrorFactory.notFound('PluginComponent', id)
      builtinPluginService.update(id, change)
    } else if (change.kind === 'server') {
      const endpoint = endpoints.find((mcp) => mcp.name === change.server)
      if (!endpoint) throw DataApiErrorFactory.notFound('PluginComponent', id)
      builtinPluginService.update(id, { ...change, server: endpoint.key })
    } else {
      const preset = builtinToolDefaults.get(change.server + '/' + change.name)
      if (!preset?.componentKeys.has(id)) throw DataApiErrorFactory.notFound('PluginComponent', id)
      const owner = change.field === 'autoApprove' ? preset.owner : id
      if (builtinPluginService.isShadowed(owner)) throw DataApiErrorFactory.notFound('BuiltinPlugin', owner)
      application.get('DbService').withWriteTx((tx) => {
        const component = pluginComponentService.getByPluginAndKeyTx(tx, owner, 'mcp', preset.componentKeys.get(owner)!)
        if (!component) throw DataApiErrorFactory.notFound('PluginComponent', owner)
        mcpToolService.patchTx(tx, component.targetId, change, preset)
      })
      builtinPluginService.refresh(owner)
    }
    if (change.kind !== 'tool' || change.field === 'enabled') {
      agentGlobalSkillService.notifyGlobalEnabledChanges(
        agentGlobalSkillService.listBySourcePluginId(id).map((skill) => skill.id)
      )
    }
    notifyDataApiDataChange([{ endpoint: '/mcp-access/:source/:id' }])
  }
  const data = builtinPluginService.get(id).components
  return {
    disabledSkills: data.disabledSkills ?? [],
    servers: Object.fromEntries(
      endpoints.map(({ key, name, tools }) => {
        return [
          name,
          {
            enabled: !data.disabledServers?.includes(key),
            toolSettings: Object.fromEntries(
              tools.map((tool) => [tool, pluginToolSettings(id, builtinToolDefaults.get(name + '/' + tool)!)])
            )
          }
        ]
      })
    )
  }
}

import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { builtinPluginService } from '@data/services/BuiltinPluginService'
import { mcpServerService } from '@data/services/McpServerService'
import {
  builtinServerKey,
  builtinToolDefaults,
  builtinAgentPlugins,
  pluginAutoApproval
} from '@main/services/plugins/builtinAgentPlugins'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { ComponentChange, McpComponentAccess } from '@shared/data/api/schemas/mcpServers'

export function resolveMcpAccess(source: string, id: string, change?: ComponentChange): McpComponentAccess {
  if (source === 'server') {
    if (change && change.kind !== 'tool') throw DataApiErrorFactory.invalidOperation('MCP access', 'Expected a tool')
    const server = change ? mcpServerService.updateToolAccess(id, change) : mcpServerService.getById(id)
    return {
      disabledSkills: [],
      servers: {
        [server.name]: {
          enabled: server.isActive,
          disabledTools: server.disabledTools ?? [],
          disabledAutoApproveTools: server.disabledAutoApproveTools ?? []
        }
      }
    }
  }
  const plugin = source === 'builtin' && builtinAgentPlugins.find((p) => p.id === id)
  if (!plugin) throw DataApiErrorFactory.notFound('BuiltinPlugin', id)
  const endpoints = 'mcp' in plugin ? [plugin.mcp, ...('hostMcp' in plugin ? [plugin.hostMcp] : [])] : []
  if (change) {
    const valid =
      change.kind === 'skill'
        ? [...plugin.skills, ...('roleSkills' in plugin ? plugin.roleSkills : [])].some(
            (skill) => skill === change.name
          )
        : endpoints.some(
            (server) =>
              server.name === change.server &&
              (change.kind === 'server' || server.tools.some((tool) => tool === change.name))
          )
    if (!valid) throw DataApiErrorFactory.notFound('PluginComponent', id)
    if (change.kind === 'tool' && change.field === 'autoApprove') {
      const preset = builtinToolDefaults.get(change.server + '/' + change.name)
      if (!preset) throw DataApiErrorFactory.notFound('BuiltinTool', change.name)
      builtinPluginService.update(
        preset.owner,
        { ...change, server: builtinServerKey(preset.owner, change.server) },
        preset.autoApprove
      )
    } else
      builtinPluginService.update(
        id,
        change.kind === 'skill' ? change : { ...change, server: builtinServerKey(id, change.server) }
      )
    if (change.kind === 'skill')
      agentGlobalSkillService.notifyGlobalEnabledChanges(
        agentGlobalSkillService.listBySourcePluginId(id).map((skill) => skill.id)
      )
    notifyDataApiDataChange([{ endpoint: '/mcp-access/:source/:id' }])
  }
  const data = builtinPluginService.get(id).components
  return {
    disabledSkills: data.disabledSkills ?? [],
    servers: Object.fromEntries(
      endpoints.map(({ name, tools }) => {
        const key = builtinServerKey(id, name)
        return [
          name,
          {
            enabled: !data.disabledServers?.includes(key),
            disabledTools: tools.filter((tool) => data.tools?.[key]?.[tool]?.enabled === false),
            disabledAutoApproveTools: tools.filter((tool) => !pluginAutoApproval(name, tool))
          }
        ]
      })
    )
  }
}

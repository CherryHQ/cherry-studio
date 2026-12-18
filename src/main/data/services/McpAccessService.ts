import { application } from '@application'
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
    if (change.kind === 'tool') {
      const preset = builtinToolDefaults.get(change.server + '/' + change.name)
      if (!preset) throw DataApiErrorFactory.notFound('BuiltinTool', change.name)
      const owner = change.field === 'autoApprove' ? preset.owner : id
      application.get('DbService').withWriteTx((tx) => {
        const component = pluginComponentService.getByPluginAndKeyTx(
          tx,
          owner,
          'mcp',
          builtinServerKey(owner, change.server)
        )
        if (!component) throw DataApiErrorFactory.notFound('PluginComponent', owner)
        mcpToolService.patchTx(tx, component.targetId, change, preset)
      })
      builtinPluginService.refresh(owner)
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
            toolSettings: Object.fromEntries(
              tools.map((tool) => [
                tool,
                {
                  enabled: mcpToolService.resolve(data.tools?.[key]?.[tool]).enabled,
                  autoApprove: pluginAutoApproval(name, tool)
                }
              ])
            )
          }
        ]
      })
    )
  }
}

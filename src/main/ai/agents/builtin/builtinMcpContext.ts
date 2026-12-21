import { application } from '@application'
import type { AgentNotificationContext } from '@main/ai/runtime/linkedNotifyChannel'
import {
  allowsMcpTool,
  browserPlugin,
  builtinAgentPlugins,
  computerUsePlugin,
  genUiPlugin,
  isAutomationSurfaceEnabled,
  isBuiltinEnabled,
  resolveCherryMcp
} from '@main/services/plugins/builtinAgentPlugins'
import { MCP_TASK_TOOL_NAMES } from '@shared/ai/builtinTools'
import { buildRawMcpToolName, CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import { remoteSkillTools } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

import {
  resolveAgentCapabilities,
  resolveAgentMcpToolExposure,
  resolveAutomationAccess,
  resolveMountedMcpServers
} from './builtinAgentCapabilities'

export type BuiltinMcpContext = ReturnType<typeof builtinMcpContext>

export function resolveBuiltinMcpExposure(agent: Pick<AgentEntity, 'type' | 'configuration'>, channelLinked: boolean) {
  return resolveAgentMcpToolExposure(agent, {
    channelLinked,
    genUiEnabled: application.get('PreferenceService').get(genUiPlugin.preference)
  })
}

// Rebuild only for contributions visible to this session. Approval is read again on each call.
export function builtinMcpContext(
  agent: AgentEntity,
  knowledgeBaseIds: readonly string[],
  notification: AgentNotificationContext
) {
  const channelLinked = notification.sourceChannel !== null
  const options = {
    channelLinked,
    browserEnabled: isAutomationSurfaceEnabled(browserPlugin),
    computerUseEnabled: isAutomationSurfaceEnabled(computerUsePlugin)
  }
  const mounted = resolveMountedMcpServers(agent, options)
  const automation = resolveAutomationAccess(agent, options)
  const exposure = resolveBuiltinMcpExposure(agent, channelLinked)
  const cherry = resolveCherryMcp(
    { ...exposure, disabledTools: agent.disabledTools },
    resolveAgentCapabilities(agent).allKnowledgeBases || knowledgeBaseIds.length > 0,
    notification.channels.length > 0
  )
  const tools = { ...cherry.tools }
  const visible = new Set(
    Object.values(tools)
      .flat()
      .map((name) => buildRawMcpToolName(CHERRY_MCP_SERVER.CHERRY_TOOLS, name))
  )
  for (const plugin of builtinAgentPlugins) {
    if ('surface' in plugin && !automation[plugin.surface]) continue
    for (const server of plugin.mcpServers) {
      if (server.name === CHERRY_MCP_SERVER.CHERRY_TOOLS || !mounted.has(server.name) || !isBuiltinEnabled(plugin.id))
        continue
      const names = server.tools.filter(
        (name) =>
          allowsMcpTool(plugin, server, name, agent.disabledTools) &&
          (server.name !== CHERRY_MCP_SERVER.ASSISTANT || exposure.hostTools?.some((tool) => tool === name))
      )
      if (names.length) tools[plugin.id + '/' + server.key] = names
      for (const name of names) visible.add(buildRawMcpToolName(server.name, name))
    }
  }
  for (const name of MCP_TASK_TOOL_NAMES) visible.add(buildRawMcpToolName(CHERRY_MCP_SERVER.CHERRY_TOOLS, name))
  if (mounted.has(CHERRY_MCP_SERVER.SKILLS)) {
    for (const name of Object.values(remoteSkillTools)) visible.add(buildRawMcpToolName(CHERRY_MCP_SERVER.SKILLS, name))
  }
  return {
    visible,
    mounted,
    notification,
    exposure,
    cherry,
    facts: { tools, instructions: cherry.instructions },
    allowsTool: (server: string, name: string) => visible.has(buildRawMcpToolName(server, name))
  }
}

import { application } from '@application'
import type { AgentNotificationContext } from '@main/ai/runtime/linkedNotifyChannel'
import {
  allowsMcpTool,
  browserPlugin,
  builtinAgentPlugins,
  computerUsePlugin,
  genUiPlugin,
  isAutomationSurfaceEnabled,
  isBuiltinEnabled
} from '@main/services/plugins/builtinAgentPlugins'
import { MCP_TASK_TOOL_NAMES, NOTIFY_TOOL_NAME } from '@shared/ai/builtinTools'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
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
  const hasKnowledgeAccess = resolveAgentCapabilities(agent).allKnowledgeBases || knowledgeBaseIds.length > 0
  const hasRecipients = notification.channels.length > 0
  const genUiEnabled = application.get('PreferenceService').get(genUiPlugin.preference) === true
  const options = {
    channelLinked,
    browserEnabled: isAutomationSurfaceEnabled(browserPlugin),
    computerUseEnabled: isAutomationSurfaceEnabled(computerUsePlugin),
    hasKnowledgeAccess,
    genUiEnabled
  }
  const mounted = resolveMountedMcpServers(agent, options)
  const automation = resolveAutomationAccess(agent, options)
  const exposure = resolveAgentMcpToolExposure(agent, { channelLinked, genUiEnabled })
  const tools: Record<string, string[]> = {}
  const toolsByServer = new Map<string, Set<string>>()
  // Structural server scope excludes per-agent disabledTools so runtimes advertise and strip disabled tools consistently.
  const serverScopeByServer = new Map<string, Set<string>>()
  const instructions: string[] = []
  const instructionsByServer: Record<string, string> = {}
  const visible = new Set<string>()
  for (const plugin of builtinAgentPlugins) {
    if ('surface' in plugin && !automation[plugin.surface]) continue
    if (!isBuiltinEnabled(plugin.id)) continue
    for (const server of plugin.mcpServers) {
      if (!mounted.has(server.name)) continue
      const structural = server.tools.filter((name) => {
        if (server.name === CHERRY_MCP_SERVER.SCHEDULES && name === NOTIFY_TOOL_NAME && !hasRecipients) return false
        if (!exposure.allowsTool(server.name, name)) return false
        return allowsMcpTool(plugin, server, name, undefined)
      })
      if (structural.length) {
        const scope = serverScopeByServer.get(server.name) ?? new Set<string>()
        for (const name of structural) scope.add(name)
        serverScopeByServer.set(server.name, scope)
      }
      const names = structural.filter(
        (name) =>
          allowsMcpTool(plugin, server, name, agent.disabledTools) &&
          !isAgentMcpToolDisabled(buildRawMcpToolName(server.name, name), agent.disabledTools ?? [])
      )
      if (names.length) {
        tools[plugin.id + '/' + server.key] = names
        const set = toolsByServer.get(server.name) ?? new Set<string>()
        for (const name of names) {
          set.add(name)
          visible.add(buildRawMcpToolName(server.name, name))
        }
        toolsByServer.set(server.name, set)
        if ('instructions' in server) {
          const text =
            typeof server.instructions === 'string'
              ? server.instructions
              : server.instructions((name) => (names as readonly string[]).includes(name))
          if (text) {
            instructions.push(text)
            instructionsByServer[server.name] = instructionsByServer[server.name]
              ? `${instructionsByServer[server.name]}\n\n${text}`
              : text
          }
        }
      }
    }
  }
  const extensionsSet = toolsByServer.get(CHERRY_MCP_SERVER.EXTENSIONS) ?? new Set<string>()
  const extensionsScope = serverScopeByServer.get(CHERRY_MCP_SERVER.EXTENSIONS) ?? new Set<string>()
  for (const name of MCP_TASK_TOOL_NAMES) {
    visible.add(buildRawMcpToolName(CHERRY_MCP_SERVER.EXTENSIONS, name))
    extensionsSet.add(name)
    extensionsScope.add(name)
  }
  if (exposure.openEnvironment) {
    for (const name of Object.values(remoteSkillTools)) {
      visible.add(buildRawMcpToolName(CHERRY_MCP_SERVER.EXTENSIONS, name))
      extensionsSet.add(name)
      extensionsScope.add(name)
    }
  }
  toolsByServer.set(CHERRY_MCP_SERVER.EXTENSIONS, extensionsSet)
  serverScopeByServer.set(CHERRY_MCP_SERVER.EXTENSIONS, extensionsScope)
  return {
    visible,
    mounted,
    notification,
    exposure,
    toolsByServer,
    serverScopeByServer,
    facts: { tools, instructions: instructions.join('\n\n') || undefined, instructionsByServer },
    allowsTool: (server: string, name: string) => visible.has(buildRawMcpToolName(server, name))
  }
}

import { McpServer } from '@modelcontextprotocol/server'

import { getPaSettingsSource } from '@data/services/paSettings'
import { EventsServerExtension } from '@main/ai/mcp/extensions/events'
import { type AutonomyToolsContext, registerMcpTasks } from '@main/ai/mcp/servers/cherryAutonomyTools'
import { registerCliTools } from '@main/ai/mcp/servers/cherryCliTools'
import { cherryInternalEventBus } from '@main/ai/mcp/servers/cherryInternalEvents'
import { registerMcpEvents } from '@main/ai/mcp/servers/mcpEvents'
import { registerMcpManager } from '@main/ai/mcp/servers/mcpManager'
import { registerRemoteMcpSkills, registerSkillMarketplace } from '@main/ai/mcp/servers/skills'
import { extensionsMcp, extensionsPlugin } from '@main/services/plugins/builtin/extensions/plugin'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { isPluginToolEnabled } from '@main/services/plugins/builtinAgentPlugins'
import { MCP_TASK_TOOL_NAMES } from '@shared/ai/builtinTools'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { remoteSkillTools } from '@shared/ai/tools/mcpSourcePolicy'

export type PaExtensionSettings = (tool: string) => ReturnType<typeof getPaSettingsSource>

const OPEN_ENV_ONLY_TOOLS = new Set<string>(['install_mcp_server', 'search_skills', 'install_skill'])

export interface ExtensionsServerOptions extends AutonomyToolsContext {
  openEnvironment: boolean
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createExtensionsServer(options: ExtensionsServerOptions): McpServer {
  const eventsExtension = new EventsServerExtension(cherryInternalEventBus)
  const hostTools: readonly string[] = [
    ...MCP_TASK_TOOL_NAMES,
    ...(options.openEnvironment ? Object.values(remoteSkillTools) : [])
  ]
  const inScope = (tool: string) =>
    hostTools.includes(tool) ||
    ((options.openEnvironment || !OPEN_ENV_ONLY_TOOLS.has(tool)) &&
      (!options.allowedTools || options.allowedTools.has(tool)))
  const instructions =
    [extensionsMcp.instructions(inScope), options.resolvedGuidance].filter(Boolean).join('\n\n') || undefined
  const server = new McpServer(
    { name: CHERRY_MCP_SERVER.EXTENSIONS, version: '1.0.0' },
    { instructions, extensions: [eventsExtension] }
  )
  const prevOnClose = server.server.onclose
  server.server.onclose = () => {
    eventsExtension.close()
    prevOnClose?.()
  }
  registerMcpTasks(server, options)
  registerMcpEvents(server, options)
  registerCliTools(server)
  if (options.openEnvironment) {
    const readSettings: PaExtensionSettings = (tool) => {
      const settings = getPaSettingsSource(options.sessionId, options.agentId)
      const name = CHERRY_MCP_SERVER.EXTENSIONS
      if (
        settings &&
        (isAgentMcpToolDisabled(buildRawMcpToolName(name, tool), settings.disabledTools) ||
          (OPEN_ENV_ONLY_TOOLS.has(tool) && !isPluginToolEnabled(extensionsPlugin, tool)))
      ) {
        throw new Error('Tool disabled in Personal Assistant settings or Extensions')
      }
      return settings
    }
    registerMcpManager(server, options.agentId, readSettings)
    registerSkillMarketplace(server, options.agentId, readSettings)
    registerRemoteMcpSkills(server, options.agentId, options.sessionId, readSettings)
  }
  return withComponentPreferences(server, CHERRY_MCP_SERVER.EXTENSIONS, { hostTools, scope: inScope })
}

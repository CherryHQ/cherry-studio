import { McpServer } from '@modelcontextprotocol/server'

import { EventsServerExtension } from '@main/ai/mcp/extensions/events'
import { type AutonomyToolsContext, registerMcpTasks } from '@main/ai/mcp/servers/cherryAutonomyTools'
import { registerCliTools } from '@main/ai/mcp/servers/cherryCliTools'
import { cherryInternalEventBus } from '@main/ai/mcp/servers/cherryInternalEvents'
import { registerMcpEvents } from '@main/ai/mcp/servers/mcpEvents'
import { registerMcpManager } from '@main/ai/mcp/servers/mcpManager'
import { registerRemoteMcpSkills, registerSkillMarketplace } from '@main/ai/mcp/servers/skills'
import { extensionsMcp } from '@main/services/plugins/builtin/extensions/plugin'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { MCP_TASK_TOOL_NAMES } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import { remoteSkillTools } from '@shared/ai/tools/mcpSourcePolicy'

const OPEN_ENV_ONLY_TOOLS = new Set<string>(['install_mcp_server', 'search_skills', 'install_skill'])

export interface ExtensionsServerOptions extends AutonomyToolsContext {
  openEnvironment: boolean
  /** Disable when another gateway provider (such as `RemoteMcpSkillsProvider`) already serves remote MCP skills. */
  includeRemoteMcpSkills?: boolean
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createExtensionsServer(options: ExtensionsServerOptions): McpServer {
  const eventsExtension = new EventsServerExtension(cherryInternalEventBus)
  const registerRemoteSkills = options.openEnvironment && options.includeRemoteMcpSkills !== false
  const hostTools: readonly string[] = [
    ...MCP_TASK_TOOL_NAMES,
    ...(registerRemoteSkills ? Object.values(remoteSkillTools) : [])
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
    registerMcpManager(server, options.agentId)
    registerSkillMarketplace(server, options.agentId)
    if (registerRemoteSkills) registerRemoteMcpSkills(server, options.agentId, options.sessionId)
  }
  return withComponentPreferences(server, CHERRY_MCP_SERVER.EXTENSIONS, { hostTools, scope: inScope })
}

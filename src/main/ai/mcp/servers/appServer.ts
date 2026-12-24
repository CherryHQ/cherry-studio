import { McpServer } from '@modelcontextprotocol/server'

import { registerAppHostTools } from '@main/ai/mcp/servers/assistant'
import { registerDoctorTools } from '@main/ai/mcp/servers/doctor'
import { type AppHostToolName, DOCTOR_TOOL_NAMES } from '@main/ai/toolApproval/assistantToolNames'
import { getAppLanguage } from '@main/i18n'
import { appMcp, doctorInstructions } from '@main/services/plugins/builtin/app/plugin'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

const DOCTOR_TOOL_SET = new Set<string>(DOCTOR_TOOL_NAMES)

export interface AppServerOptions {
  sessionId: string
  hostAppTools: readonly AppHostToolName[]
  doctor: boolean
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createAppServer(options: AppServerOptions): McpServer {
  const hostSet = new Set<string>(options.hostAppTools)
  const inScope = (tool: string) =>
    (options.doctor && DOCTOR_TOOL_SET.has(tool) ? true : hostSet.has(tool)) &&
    (!options.allowedTools || options.allowedTools.has(tool))
  const instructions =
    [
      appMcp.instructions(inScope),
      options.doctor ? doctorInstructions(getAppLanguage()) : undefined,
      options.resolvedGuidance
    ]
      .filter(Boolean)
      .join('\n\n') || undefined
  const server = new McpServer({ name: CHERRY_MCP_SERVER.APP, version: '1.0.0' }, { instructions })
  if (options.hostAppTools.length) {
    registerAppHostTools(
      server,
      options.hostAppTools.filter((tool) => inScope(tool))
    )
  }
  if (options.doctor) registerDoctorTools(server, options.sessionId)
  return withComponentPreferences(server, CHERRY_MCP_SERVER.APP, { scope: inScope })
}

import { type CallToolResult, fromJsonSchema, type JsonSchemaType, McpServer } from '@modelcontextprotocol/server'

import { application } from '@application'
import { loggerService } from '@logger'
import { DOCTOR_TOOLS, ToolError } from '@main/ai/agents/doctor/doctorTools'
import { doctorMcp } from '@main/services/plugins/builtin/doctor/plugin'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { assertPluginEnabled, doctorPlugin } from '@main/services/plugins/builtinAgentPlugins'

const logger = loggerService.withContext('DoctorServer')

function formatToolError(error: unknown): string {
  if (error instanceof ToolError && error.code !== undefined) return `MCP error ${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** In-process MCP server mounted only for the doctor built-in Agent; see `agents/doctor/doctorTools`. */
export function createDoctorServer(sessionId: string): McpServer {
  const server = new McpServer({ name: doctorMcp.name, version: '1.0.0' }, { instructions: doctorMcp.instructions() })
  for (const tool of DOCTOR_TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: fromJsonSchema<Record<string, unknown>>(tool.inputSchema as JsonSchemaType)
      },
      async (args): Promise<CallToolResult> => {
        try {
          assertPluginEnabled(doctorPlugin)
          application.get('DoctorAgentService').reportBindingForSession(sessionId)
          return await tool.handler(args, { sessionId })
        } catch (error) {
          const message = formatToolError(error)
          logger.error(`Tool error: ${tool.name}`, { error: message })
          return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true }
        }
      }
    )
  }
  return withComponentPreferences(server, doctorMcp.name)
}

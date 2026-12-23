import { McpServer } from '@modelcontextprotocol/server'

import { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { registerAssistantFileTools } from '@main/ai/mcp/servers/AssistantFileToolsServer'
import { getCherryBuiltinTaskStore } from '@main/ai/mcp/servers/builtinTaskStore'
import { type CherryDocumentContext, registerDocumentTools } from '@main/ai/mcp/servers/cherryDocumentTools'
import type { ReportArtifactsContext } from '@main/ai/mcp/servers/cherryReportArtifacts'
import { registerArtifacts } from '@main/ai/mcp/servers/registerArtifactTools'
import { HOST_FILE_TOOL_NAMES } from '@main/ai/toolApproval/assistantToolNames'
import { filesMcp } from '@main/services/plugins/builtin/files/plugin'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'

const HOST_FILE_TOOL_SET = new Set<string>(HOST_FILE_TOOL_NAMES)

export interface FilesServerOptions extends CherryDocumentContext, ReportArtifactsContext {
  coordinator?: boolean
  hostFiles: boolean
  workspaceType: AgentWorkspaceType
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createFilesServer(options: FilesServerOptions): McpServer {
  const tasksExtension = new TasksServerExtension(getCherryBuiltinTaskStore())
  const inScope = (tool: string) =>
    (options.hostFiles || !HOST_FILE_TOOL_SET.has(tool)) && (!options.allowedTools || options.allowedTools.has(tool))
  const instructions =
    [filesMcp.instructions(inScope), options.resolvedGuidance].filter(Boolean).join('\n\n') || undefined
  const server = new McpServer(
    { name: CHERRY_MCP_SERVER.FILES, version: '1.0.0' },
    { instructions, extensions: [tasksExtension] }
  )
  registerDocumentTools(server, options, tasksExtension)
  registerArtifacts(server, options)
  if (options.hostFiles) {
    registerAssistantFileTools(server, {
      coordinator: options.coordinator,
      sessionId: options.sessionId,
      workspacePath: options.workspacePath,
      workspaceType: options.workspaceType
    })
  }
  return withComponentPreferences(server, CHERRY_MCP_SERVER.FILES, { scope: inScope })
}

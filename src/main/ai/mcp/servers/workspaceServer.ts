import { McpServer } from '@modelcontextprotocol/server'

import { TasksServerExtension } from '@main/ai/mcp/extensions/tasks'
import { registerAgentCollaboration } from '@main/ai/mcp/servers/agentCollaboration'
import { registerAgentManagement } from '@main/ai/mcp/servers/agentManagement'
import { registerAgentMemory } from '@main/ai/mcp/servers/agentMemory'
import { registerWorkspaceHostTools } from '@main/ai/mcp/servers/assistant'
import { getCherryBuiltinTaskStore } from '@main/ai/mcp/servers/builtinTaskStore'
import type { AutonomyToolsContext } from '@main/ai/mcp/servers/cherryAutonomyTools'
import { type MiniAppToolsContext, registerMiniAppTools } from '@main/ai/mcp/servers/cherryMiniAppTools'
import { WORKSPACE_HOST_TOOL_NAMES, type WorkspaceHostToolName } from '@main/ai/toolApproval/assistantToolNames'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { memoryInstructions, MEMORY_TOOL_NAME, workspaceMcp } from '@main/services/plugins/builtin/workspace/plugin'
import { isPluginToolEnabled, workspacePlugin } from '@main/services/plugins/builtinAgentPlugins'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { UniqueModelId } from '@shared/data/types/model'

const HOST_WORKSPACE_TOOL_SET = new Set<string>(WORKSPACE_HOST_TOOL_NAMES)

export interface WorkspaceServerOptions extends AutonomyToolsContext, MiniAppToolsContext {
  agentDataPath: string
  defaultModel?: UniqueModelId
  hostWorkspaceTools?: readonly WorkspaceHostToolName[]
  memoryInstructions?: string
  allowedTools?: ReadonlySet<string>
  resolvedGuidance?: string
}

export function createWorkspaceServer(options: WorkspaceServerOptions): McpServer {
  const tasksExtension = new TasksServerExtension(getCherryBuiltinTaskStore())
  const hostSet = new Set(options.hostWorkspaceTools ?? [])
  const inScope = (tool: string) =>
    (!HOST_WORKSPACE_TOOL_SET.has(tool) || hostSet.has(tool as WorkspaceHostToolName)) &&
    (!options.allowedTools || options.allowedTools.has(tool))
  const memoryInScope =
    inScope(MEMORY_TOOL_NAME) &&
    !isAgentMcpToolDisabled(
      buildRawMcpToolName(CHERRY_MCP_SERVER.WORKSPACE, MEMORY_TOOL_NAME),
      options.disabledTools ?? []
    )
  const instructions =
    [
      workspaceMcp.instructions(inScope),
      memoryInScope && isPluginToolEnabled(workspacePlugin, MEMORY_TOOL_NAME)
        ? (options.memoryInstructions ?? memoryInstructions(options.agentDataPath))
        : undefined,
      options.resolvedGuidance
    ]
      .filter(Boolean)
      .join('\n\n') || undefined
  const server = new McpServer(
    { name: CHERRY_MCP_SERVER.WORKSPACE, version: '1.0.0' },
    { instructions, extensions: [tasksExtension] }
  )
  registerAgentCollaboration(server, options)
  registerAgentManagement(server, options, tasksExtension)
  // Mini App authoring lives with the workspace domain: it validates and previews against the same
  // session workspace and roots the rest of these tools read, and its install consent stays in the
  // renderer's consent cards rather than becoming a tool.
  registerMiniAppTools(server, options)
  if (hostSet.size) {
    registerWorkspaceHostTools(
      server,
      options.defaultModel,
      [...hostSet].filter((tool) => inScope(tool))
    )
  }
  if (memoryInScope) {
    registerAgentMemory(server, {
      agentId: options.agentId,
      agentDataPath: options.agentDataPath,
      instructions: options.memoryInstructions
    })
  }
  return withComponentPreferences(server, CHERRY_MCP_SERVER.WORKSPACE, {
    scope: (tool) => (tool === MEMORY_TOOL_NAME ? memoryInScope : inScope(tool))
  })
}

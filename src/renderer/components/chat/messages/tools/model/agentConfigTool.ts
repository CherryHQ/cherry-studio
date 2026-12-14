import type { McpToolResponse, NormalToolResponse } from '@renderer/types/mcpTool'
import { type AgentConfigToolKind, getAgentConfigToolKind as kindOf } from '@shared/ai/agentConfigToolKind'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'

import type { ToolCallView } from './toolCallView'

/** Which Agent create/configure tool this is, across runtimes; undefined for any other tool. */
export function getAgentConfigToolKind(
  input: ToolCallView | Pick<McpToolResponse | NormalToolResponse, 'tool'>
): AgentConfigToolKind | undefined {
  if ('identity' in input) {
    const { mcp, wireName } = input.identity
    if (mcp) return kindOf(mcp.serverId, mcp.toolName)
    const parsed = parseFunctionCallToolName(wireName)
    return parsed ? kindOf(parsed.serverPart, parsed.toolPart) : undefined
  }
  const { tool } = input
  if (tool.type === 'mcp' && 'serverId' in tool) return kindOf(tool.serverId, tool.name)
  const parsed = parseFunctionCallToolName(tool.name) ?? parseFunctionCallToolName(tool.id)
  return parsed ? kindOf(parsed.serverPart, parsed.toolPart) : undefined
}

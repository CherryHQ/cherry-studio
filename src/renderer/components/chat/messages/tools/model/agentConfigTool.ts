import { type AgentConfigToolKind, getAgentConfigToolKind as kindOf } from '@shared/ai/agentConfigToolKind'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'

import type { ToolCallView } from './toolCallView'

/** Which Agent create/configure tool this is, across runtimes; undefined for any other tool. */
export function getAgentConfigToolKind(view: ToolCallView): AgentConfigToolKind | undefined {
  const { mcp, wireName } = view.identity
  if (mcp) return kindOf(mcp.serverId, mcp.toolName)
  const parsed = parseFunctionCallToolName(wireName)
  return parsed ? kindOf(parsed.serverPart, parsed.toolPart) : undefined
}

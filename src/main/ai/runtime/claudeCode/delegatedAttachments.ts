import { resolveAgentMcpToolExposure, resolveMountedMcpServers } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { READ_FILE_TOOL_NAME, TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

import { resolveLinkedNotifyChannel } from '../linkedNotifyChannel'

/** Pure synchronous capability check shared by LazyClaudeCodeRuntimeDriver without loading the Claude SDK. */
export function canReadClaudeDelegatedAttachments(sessionId: string, agent: AgentEntity): boolean {
  const options = { channelLinked: resolveLinkedNotifyChannel(sessionId, agent.id) !== null }
  const serverName = CHERRY_MCP_SERVER.FILES
  if (!resolveMountedMcpServers(agent, options).has(serverName)) return false
  const exposure = resolveAgentMcpToolExposure(agent, options)
  const disabled = agent.disabledTools ?? []
  return [TO_MARKDOWN_TOOL_NAME, READ_FILE_TOOL_NAME].some(
    (name) =>
      exposure.allowsTool(serverName, name) &&
      !isAgentMcpToolDisabled(`mcp__${serverName}__${name}`, disabled, serverName)
  )
}

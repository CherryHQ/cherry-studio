import { agentService } from '@data/services/AgentService'
import { resolveAgentMcpToolExposure, resolveMountedMcpServers } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { resolveLinkedNotifyChannel } from '@main/ai/runtime/linkedNotifyChannel'
import { buildPiMcpToolName, isPiToolDisabled } from '@main/ai/runtime/piDurable/piMcpExtension'
import { READ_FILE_TOOL_NAME, TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { normalizePiDisabledToolId } from '@shared/ai/piBuiltinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export class AttachmentCapabilityError extends Error {
  constructor() {
    super('The selected executor cannot read the selected attachments. Ask before assigning a different executor.')
  }
}

/** Keep acceptance and the actual claim aligned with the Pi tool catalog. */
export function assertMaterialReader(sessionId: string, agentId: string) {
  const agent = agentService.getAgent(agentId)
  if (agent?.type !== 'pi-durable') throw new AttachmentCapabilityError()
  const options = { channelLinked: resolveLinkedNotifyChannel(sessionId, agentId) !== null }
  const serverName = CHERRY_MCP_SERVER.FILES
  if (!resolveMountedMcpServers(agent, options).has(serverName)) throw new AttachmentCapabilityError()
  const exposure = resolveAgentMcpToolExposure(agent, options)
  const disabled = new Set((agent.disabledTools ?? []).map(normalizePiDisabledToolId))
  const available = (name: string) =>
    exposure.allowsTool(serverName, name) &&
    !isPiToolDisabled(disabled, buildPiMcpToolName(serverName, name), { serverName, name })
  if (!available(TO_MARKDOWN_TOOL_NAME) && !available(READ_FILE_TOOL_NAME)) throw new AttachmentCapabilityError()
}

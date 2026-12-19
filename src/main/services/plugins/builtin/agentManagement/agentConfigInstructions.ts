import { formatConfigToolArguments } from '@main/ai/agents/agentConfigToolSchemas'
import type { BuildAgentPromptOptions } from '@main/ai/agents/prompt/buildAgentPrompt'
import type { AgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { AGENT_CREATE_TOOL_NAME, ASSISTANT_CREATE_TOOL_NAME, CONFIG_UPDATE_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export function buildAgentConfigInstructions(
  referenceTool: NonNullable<BuildAgentPromptOptions['referenceTool']>,
  includeToolSignatures = false
): string | undefined {
  const { ASSISTANT, CHERRY_TOOLS } = CHERRY_MCP_SERVER
  const createAgent = referenceTool(ASSISTANT, 'create_agent') ?? referenceTool(CHERRY_TOOLS, AGENT_CREATE_TOOL_NAME)
  const createAssistant =
    referenceTool(ASSISTANT, 'create_assistant') ?? referenceTool(CHERRY_TOOLS, ASSISTANT_CREATE_TOOL_NAME)
  const updateAgent = referenceTool(ASSISTANT, 'update_agent')
  const listAgents = referenceTool(CHERRY_TOOLS, 'agent_list')
  const updateSelf = referenceTool(CHERRY_TOOLS, CONFIG_UPDATE_TOOL_NAME)

  // Codemode hides signatures. Without field names, models have guessed permission_mode and reply_language.
  const call = (tool: string, kind: AgentConfigToolKind) =>
    includeToolSignatures ? `${tool} with ${formatConfigToolArguments(kind)}` : tool
  const instructions = [
    (createAgent || createAssistant) &&
      'Only create an Agent or Assistant on explicit request. Propose the configuration first.',
    createAgent && `Create an Agent using ${call(createAgent, 'create_agent')}.`,
    createAssistant && `Create an Assistant using ${call(createAssistant, 'create_assistant')}.`,
    updateAgent &&
      listAgents &&
      `To edit a user-created Agent, find its ID with ${listAgents} and call ${call(updateAgent, 'update')}.`,
    updateSelf && `To change your own settings, call ${call(updateSelf, 'self_update')}.`,
    (updateSelf || (updateAgent && listAgents)) && 'Send only the requested changes.'
  ].filter(Boolean)
  if (!instructions.length) return undefined
  if (includeToolSignatures) instructions.push('`?` marks optional fields.')
  return instructions.join('\n')
}

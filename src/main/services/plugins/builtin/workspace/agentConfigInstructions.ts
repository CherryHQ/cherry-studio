import type { AgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { AGENT_CREATE_TOOL_NAME, ASSISTANT_CREATE_TOOL_NAME, CONFIG_UPDATE_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { ToolReferenceResolver } from '../guidance'
import { formatConfigToolArguments } from './agentConfigToolSchemas'

export function buildAgentConfigInstructions(
  referenceTool: ToolReferenceResolver,
  includeToolSignatures = false
): string | undefined {
  const server = CHERRY_MCP_SERVER.WORKSPACE
  const createAgent = referenceTool(server, 'create_agent') ?? referenceTool(server, AGENT_CREATE_TOOL_NAME)
  const createAssistant = referenceTool(server, 'create_assistant') ?? referenceTool(server, ASSISTANT_CREATE_TOOL_NAME)
  const updateAgent = referenceTool(server, 'update_agent')
  const listAgents = referenceTool(server, 'agent_list')
  const avatar = referenceTool(server, 'agent_avatar')
  const updateSelf = referenceTool(server, CONFIG_UPDATE_TOOL_NAME)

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
    avatar &&
      `For an image avatar, call ${avatar} with action 'generate' and a prompt, or 'restore' to undo the last replacement.`,
    avatar && updateSelf && 'Omit target_agent_id for your own avatar.',
    avatar &&
      updateAgent &&
      listAgents &&
      `For another Agent, use its exact target_agent_id from ${listAgents}. Clarify ambiguous names first.`,
    updateSelf && `To change your own settings, call ${call(updateSelf, 'self_update')}.`,
    (updateSelf || (updateAgent && listAgents)) && 'Send only the requested changes.'
  ].filter(Boolean)
  if (!instructions.length) return undefined
  if (includeToolSignatures) instructions.push('`?` marks optional fields.')
  return instructions.join('\n')
}

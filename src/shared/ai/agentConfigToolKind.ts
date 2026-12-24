import { AGENT_CREATE_TOOL_NAME, ASSISTANT_CREATE_TOOL_NAME, CONFIG_UPDATE_TOOL_NAME } from './builtinTools'
import { CHERRY_MCP_SERVER, LEGACY_CHERRY_MCP_SERVER, normalizeCherryMcpServerId } from './tools/cherryToolIdentity'

/** `update` changes another Agent, `self_update` the calling Agent. */
export type AgentConfigToolKind = 'create_agent' | 'create_assistant' | 'update' | 'self_update'

const KIND_BY_TOOL: Record<string, AgentConfigToolKind> = {
  [`${CHERRY_MCP_SERVER.WORKSPACE}/create_agent`]: 'create_agent',
  [`${CHERRY_MCP_SERVER.WORKSPACE}/create_assistant`]: 'create_assistant',
  [`${CHERRY_MCP_SERVER.WORKSPACE}/update_agent`]: 'update',
  [`${CHERRY_MCP_SERVER.WORKSPACE}/${AGENT_CREATE_TOOL_NAME}`]: 'create_agent',
  [`${CHERRY_MCP_SERVER.WORKSPACE}/${ASSISTANT_CREATE_TOOL_NAME}`]: 'create_assistant',
  [`${CHERRY_MCP_SERVER.WORKSPACE}/${CONFIG_UPDATE_TOOL_NAME}`]: 'self_update',
  // Retained so persisted messages from before the business-domain split still render cards.
  [`${LEGACY_CHERRY_MCP_SERVER.ASSISTANT}/create_agent`]: 'create_agent',
  [`${LEGACY_CHERRY_MCP_SERVER.ASSISTANT}/create_assistant`]: 'create_assistant',
  [`${LEGACY_CHERRY_MCP_SERVER.ASSISTANT}/update_agent`]: 'update',
  [`${LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS}/${AGENT_CREATE_TOOL_NAME}`]: 'create_agent',
  [`${LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS}/${ASSISTANT_CREATE_TOOL_NAME}`]: 'create_assistant',
  [`${LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS}/${CONFIG_UPDATE_TOOL_NAME}`]: 'self_update'
}

const AGENT_CONFIG_TOOL_NAMES = new Set<string>([
  'create_agent',
  'create_assistant',
  'update_agent',
  AGENT_CREATE_TOOL_NAME,
  ASSISTANT_CREATE_TOOL_NAME,
  CONFIG_UPDATE_TOOL_NAME
])

/** Cheap tool-name prefilter before projecting a full tool part. */
export function isAgentConfigToolNameCandidate(rawToolName: string): boolean {
  const trimmed = rawToolName.trim()
  if (AGENT_CONFIG_TOOL_NAMES.has(trimmed)) return true
  const separatorIndex = trimmed.lastIndexOf('__')
  return separatorIndex >= 0 && AGENT_CONFIG_TOOL_NAMES.has(trimmed.slice(separatorIndex + 2))
}

/** Which Agent create/configure tool a server's tool is; undefined for any other tool. */
export function getAgentConfigToolKind(serverName: string, toolName: string): AgentConfigToolKind | undefined {
  // Pi sanitizes `cherry-tools` to `cherry_tools` in its wire names.
  return KIND_BY_TOOL[`${normalizeCherryMcpServerId(serverName)}/${toolName}`]
}

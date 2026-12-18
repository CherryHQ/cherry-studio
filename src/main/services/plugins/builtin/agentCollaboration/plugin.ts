import {
  SESSION_LIST_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_RENAME_TOOL_NAME,
  SESSION_CREATE_TOOL_NAME,
  DELEGATION_CANCEL_TOOL_NAME,
  AGENT_DELEGATE_TOOL_NAME,
  SESSION_DELIVERIES_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const AGENT_LIST_TOOL_NAME = 'agent_list'
export const collaborationPlugin = {
  id: 'builtin.agent-collaboration',
  displayName: 'Agent Collaboration',
  skills: ['cherry-agent-collaboration'],
  runtimeOnly: true,
  mcp: {
    interactiveOnly: true,
    promptTools: [SESSION_CREATE_TOOL_NAME, AGENT_DELEGATE_TOOL_NAME, SESSION_SEND_TOOL_NAME],
    register: 'registerAgentCollaboration',
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    tools: [
      SESSION_LIST_TOOL_NAME,
      AGENT_LIST_TOOL_NAME,
      SESSION_SEARCH_TOOL_NAME,
      SESSION_READ_TOOL_NAME,
      SESSION_RENAME_TOOL_NAME,
      SESSION_CREATE_TOOL_NAME,
      DELEGATION_CANCEL_TOOL_NAME,
      AGENT_DELEGATE_TOOL_NAME,
      SESSION_DELIVERIES_TOOL_NAME,
      SESSION_SEND_TOOL_NAME
    ],
    instructions:
      'Use session_list to resolve immutable session IDs. See cherry-agent-collaboration before delegating or sending work.'
  }
} as const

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
import {
  AGENT_CREATE_TOOL_NAME,
  ASSISTANT_CREATE_TOOL_NAME,
  CONFIG_TOOL_NAME,
  CONFIG_UPDATE_TOOL_NAME
} from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { GuidanceContext } from '../guidance'
import { buildAgentConfigInstructions } from './agentConfigInstructions'
import { memoryInstructions } from './memoryInstructions'

export const AGENT_AVATAR_TOOL_NAME = 'agent_avatar'
export const AGENT_LIST_TOOL_NAME = 'agent_list'
export const MEMORY_TOOL_NAME = 'memory'
export { memoryInstructions }

export const workspaceMcp = {
  key: 'mcp',
  name: CHERRY_MCP_SERVER.WORKSPACE,
  interactiveOnlyTools: [
    AGENT_AVATAR_TOOL_NAME,
    SESSION_LIST_TOOL_NAME,
    SESSION_SEARCH_TOOL_NAME,
    SESSION_READ_TOOL_NAME,
    SESSION_RENAME_TOOL_NAME,
    SESSION_CREATE_TOOL_NAME,
    AGENT_DELEGATE_TOOL_NAME,
    SESSION_SEND_TOOL_NAME,
    'create_agent',
    'create_assistant',
    'update_agent'
  ],
  promptTools: [
    AGENT_AVATAR_TOOL_NAME,
    SESSION_CREATE_TOOL_NAME,
    AGENT_DELEGATE_TOOL_NAME,
    SESSION_SEND_TOOL_NAME,
    CONFIG_UPDATE_TOOL_NAME,
    AGENT_CREATE_TOOL_NAME,
    ASSISTANT_CREATE_TOOL_NAME,
    'create_agent',
    'create_assistant',
    'update_agent'
  ],
  hostTools: ['create_agent', 'create_assistant', 'update_agent'],
  tools: [
    SESSION_LIST_TOOL_NAME,
    AGENT_LIST_TOOL_NAME,
    AGENT_AVATAR_TOOL_NAME,
    SESSION_SEARCH_TOOL_NAME,
    SESSION_READ_TOOL_NAME,
    SESSION_RENAME_TOOL_NAME,
    SESSION_CREATE_TOOL_NAME,
    DELEGATION_CANCEL_TOOL_NAME,
    AGENT_DELEGATE_TOOL_NAME,
    SESSION_DELIVERIES_TOOL_NAME,
    SESSION_SEND_TOOL_NAME,
    CONFIG_TOOL_NAME,
    CONFIG_UPDATE_TOOL_NAME,
    AGENT_CREATE_TOOL_NAME,
    ASSISTANT_CREATE_TOOL_NAME,
    'create_agent',
    'create_assistant',
    'update_agent',
    MEMORY_TOOL_NAME
  ],
  guidance: [
    {
      key: 'config_tools',
      usesToolCallHint: true,
      render: ({ referenceTool, includeToolSignatures }: GuidanceContext) =>
        referenceTool && buildAgentConfigInstructions(referenceTool, includeToolSignatures)
    },
    {
      key: 'bootstrap',
      render: ({ bootstrap }: GuidanceContext) => bootstrap
    }
  ],
  instructions: (has: (name: string) => boolean) =>
    [
      has(SESSION_LIST_TOOL_NAME) && 'Use session_list to resolve immutable session IDs.',
      has(CONFIG_TOOL_NAME) && 'Use config for channel status and setup.'
    ]
      .filter(Boolean)
      .join(' ')
} as const

export const workspacePlugin = {
  id: 'builtin.workspace',
  displayName: 'Workspace',
  skills: ['cherry-agent-management', 'cherry-agent-collaboration'],
  skillTools: {
    'cherry-agent-management': [
      AGENT_AVATAR_TOOL_NAME,
      CONFIG_TOOL_NAME,
      CONFIG_UPDATE_TOOL_NAME,
      AGENT_CREATE_TOOL_NAME,
      ASSISTANT_CREATE_TOOL_NAME,
      'create_agent',
      'create_assistant',
      'update_agent'
    ],
    'cherry-agent-collaboration': [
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
    ]
  },
  runtimeOnly: true,
  mcpServers: [workspaceMcp]
} as const

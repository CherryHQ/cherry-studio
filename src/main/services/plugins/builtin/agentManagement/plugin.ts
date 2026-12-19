import {
  CONFIG_TOOL_NAME,
  CONFIG_UPDATE_TOOL_NAME,
  AGENT_CREATE_TOOL_NAME,
  ASSISTANT_CREATE_TOOL_NAME
} from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { GuidanceContext } from '../guidance'
import { buildAgentConfigInstructions } from './agentConfigInstructions'

export const managementMcp = {
  key: 'mcp',
  promptTools: [CONFIG_UPDATE_TOOL_NAME, AGENT_CREATE_TOOL_NAME, ASSISTANT_CREATE_TOOL_NAME],
  register: 'registerAgentManagement',
  name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
  actions: ['status', 'rename', 'add_channel', 'update_channel', 'remove_channel', 'reconnect_channel'],
  tools: [CONFIG_TOOL_NAME, CONFIG_UPDATE_TOOL_NAME, AGENT_CREATE_TOOL_NAME, ASSISTANT_CREATE_TOOL_NAME],
  guidance: {
    key: 'config_tools',
    usesToolCallHint: true,
    render: ({ referenceTool, includeToolSignatures }: GuidanceContext) =>
      referenceTool && buildAgentConfigInstructions(referenceTool, includeToolSignatures)
  },
  instructions: (has: (name: string) => boolean) => has(CONFIG_TOOL_NAME) && 'Use config for channel status and setup.'
} as const

export const managementPlugin = {
  id: 'builtin.agent-management',
  displayName: 'Agent Management',
  skills: ['cherry-agent-management'],
  runtimeOnly: true,
  mcpServers: [
    managementMcp,
    {
      key: 'hostMcp',
      interactiveOnly: true,
      promptTools: ['create_agent', 'create_assistant', 'update_agent'],
      name: CHERRY_MCP_SERVER.ASSISTANT,
      tools: ['create_agent', 'create_assistant', 'update_agent']
    }
  ]
} as const

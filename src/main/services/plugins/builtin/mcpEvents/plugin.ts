import {
  MCP_EVENTS_LIST_TOOL_NAME,
  MCP_EVENTS_WATCH_TOOL_NAME,
  MCP_EVENTS_UNWATCH_TOOL_NAME
} from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const eventsPlugin = {
  id: 'builtin.mcp-events',
  displayName: 'MCP Events',
  skills: [],
  runtimeOnly: true,
  mcp: {
    promptTools: [MCP_EVENTS_WATCH_TOOL_NAME],
    register: 'registerMcpEvents',
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    tools: [MCP_EVENTS_LIST_TOOL_NAME, MCP_EVENTS_WATCH_TOOL_NAME, MCP_EVENTS_UNWATCH_TOOL_NAME],
    instructions:
      'Discover event types with mcp_events_list. Create watches only with interactive approval. Use mcp_events_unwatch to stop an owned subscription.'
  }
} as const

import { KB_LIST_TOOL_NAME, KB_READ_TOOL_NAME, KB_SEARCH_TOOL_NAME, KB_MANAGE_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const knowledgePlugin = {
  id: 'builtin.knowledge-base',
  aiSdk: ['createKbListToolEntry', 'createKbSearchToolEntry', 'createKbReadToolEntry', 'createKbManageToolEntry'],
  displayName: 'Knowledge Base',
  skills: ['cherry-knowledge-base'],
  runtimeOnly: true,
  mcp: {
    promptTools: [KB_MANAGE_TOOL_NAME],
    register: 'registerKnowledgeTools',
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    tools: [KB_LIST_TOOL_NAME, KB_SEARCH_TOOL_NAME, KB_READ_TOOL_NAME, KB_MANAGE_TOOL_NAME],
    citations: [KB_SEARCH_TOOL_NAME, KB_READ_TOOL_NAME],
    instructions:
      'Use kb_list to resolve in-scope IDs before working with private documents. Follow cherry-knowledge-base for retrieval and changes.'
  }
} as const

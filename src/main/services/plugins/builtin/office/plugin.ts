import { TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const office = {
  id: 'builtin.office',
  displayName: 'Office',
  skills: ['office-transform'],
  runtimeOnly: false,
  mcpServers: [
    {
      key: 'mcp',
      register: 'registerDocumentTools',
      name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
      tools: [TO_MARKDOWN_TOOL_NAME],
      instructions: 'Use to_markdown to read local documents.'
    }
  ]
} as const

import { TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const office = {
  id: 'builtin.office',
  displayName: 'Office',
  skills: ['office-transform'],
  runtimeOnly: false,
  mcp: {
    register: 'registerDocumentTools',
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    tools: [TO_MARKDOWN_TOOL_NAME],
    instructions:
      'Use to_markdown for reading local documents. Use office-transform when the user needs an edited or extracted file.'
  }
} as const

import { READ_FILE_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const assistantFilesMcp = {
  key: 'mcp',
  promptTools: ['move_to_trash', 'save_attachment'],
  name: CHERRY_MCP_SERVER.ASSISTANT_FILES,
  tools: [READ_FILE_TOOL_NAME, 'move_to_trash', 'save_attachment']
} as const

export const assistantFilesPlugin = {
  id: 'builtin.assistant-files',
  displayName: 'Assistant Files',
  skills: [],
  runtimeOnly: true,
  mcpServers: [assistantFilesMcp]
} as const

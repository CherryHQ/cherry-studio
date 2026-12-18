import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const cliMcp = {
  key: 'mcp',
  promptTools: ['cli_install'],
  register: 'registerCliTools',
  name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
  tools: ['cli_list', 'cli_search', 'cli_install'],
  instructions: (has: (name: string) => boolean) =>
    has('cli_list') && has('cli_install') && 'Check cli_list before installing a reusable command.'
} as const

export const cliPlugin = {
  id: 'builtin.cli-manager',
  displayName: 'CLI Manager',
  skills: ['cherry-cli-manager'],
  runtimeOnly: true,
  mcpServers: [cliMcp]
} as const

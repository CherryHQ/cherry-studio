import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const cliPlugin = {
  id: 'builtin.cli-manager',
  displayName: 'CLI Manager',
  skills: ['cherry-cli-manager'],
  runtimeOnly: true,
  mcp: {
    promptTools: ['cli_install'],
    register: 'registerCliTools',
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    tools: ['cli_list', 'cli_search', 'cli_install'],
    instructions:
      'Check cli_list before installing a reusable command. Follow cherry-cli-manager for registry lookup and approval.'
  }
} as const

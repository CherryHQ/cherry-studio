import {
  MCP_EVENTS_LIST_TOOL_NAME,
  MCP_EVENTS_UNWATCH_TOOL_NAME,
  MCP_EVENTS_WATCH_TOOL_NAME
} from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const extensionsMcp = {
  key: 'mcp',
  name: CHERRY_MCP_SERVER.EXTENSIONS,
  promptTools: ['install_mcp_server', 'install_skill', MCP_EVENTS_WATCH_TOOL_NAME, 'cli_install'],
  tools: [
    'install_mcp_server',
    'search_skills',
    'install_skill',
    MCP_EVENTS_LIST_TOOL_NAME,
    MCP_EVENTS_WATCH_TOOL_NAME,
    MCP_EVENTS_UNWATCH_TOOL_NAME,
    'cli_list',
    'cli_search',
    'cli_install'
  ],
  instructions: (has: (name: string) => boolean) =>
    [
      has(MCP_EVENTS_LIST_TOOL_NAME) && 'Discover event types with mcp_events_list.',
      has(MCP_EVENTS_WATCH_TOOL_NAME) && 'Create watches only during interactive turns.',
      has('cli_list') && has('cli_install') && 'Check cli_list before installing a reusable command.'
    ]
      .filter(Boolean)
      .join(' ')
} as const

export const extensionsPlugin = {
  id: 'builtin.extensions',
  displayName: 'Extensions',
  skills: ['find-skills', 'skill-creator', 'cherry-cli-manager'],
  skillTools: {
    'cherry-cli-manager': ['cli_list', 'cli_search', 'cli_install'],
    'find-skills': ['search_skills', 'install_skill']
  },
  runtimeOnly: false,
  runtimeOnlySkills: ['cherry-cli-manager'],
  standaloneSkills: ['skill-creator'],
  roleSkills: ['skills-manager', 'cherry-skill-marketplace'],
  mcpServers: [extensionsMcp]
} as const

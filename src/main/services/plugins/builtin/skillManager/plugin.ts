import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const skillManagerMcp = {
  key: 'mcp',
  promptTools: ['install_skill'],
  name: CHERRY_MCP_SERVER.SKILLS,
  tools: ['search_skills', 'install_skill']
} as const

export const skillManagerPlugin = {
  id: 'builtin.skill-manager',
  displayName: 'Skill Manager',
  skills: ['find-skills'],
  roleSkills: ['skills-manager', 'cherry-skill-marketplace'],
  runtimeOnly: false,
  mcpServers: [skillManagerMcp]
} as const

import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import { doctorInstructions } from './doctorInstructions'

export const doctorMcp = {
  key: 'mcp',
  name: CHERRY_MCP_SERVER.DOCTOR,
  instructions: doctorInstructions,
  tools: ['session', 'read_file', 'report', 'data_api', 'preference', 'probe_endpoint', 'doctor_fix']
} as const

export const doctorPlugin = {
  id: 'builtin.cherry-doctor',
  displayName: 'Cherry Doctor',
  skills: [],
  runtimeOnly: true,
  roleSkills: ['cherry-doctor'],
  mcpServers: [
    doctorMcp,
    { key: 'hostMcp', promptTools: ['diagnose'], name: CHERRY_MCP_SERVER.ASSISTANT, tools: ['diagnose'] }
  ]
} as const

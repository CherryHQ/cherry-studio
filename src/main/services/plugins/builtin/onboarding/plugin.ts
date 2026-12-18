import { buildBootstrapInstructions } from '@main/ai/agents/bootstrap'
import { CONFIG_TOOL_NAME } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { GuidanceContext } from '../guidance'

export const onboardingMcp = {
  key: 'mcp',
  sharedApprovalWith: 'builtin.agent-management',
  register: 'registerAgentManagement',
  name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
  tools: [CONFIG_TOOL_NAME],
  actions: ['complete_bootstrap', 'reset_bootstrap'],
  bootstrap: buildBootstrapInstructions,
  guidance: { key: 'bootstrap', render: ({ bootstrap }: GuidanceContext) => bootstrap }
} as const

export const onboardingPlugin = {
  id: 'builtin.onboarding',
  displayName: 'Onboarding',
  skills: [],
  runtimeOnly: true,
  mcpServers: [onboardingMcp]
} as const

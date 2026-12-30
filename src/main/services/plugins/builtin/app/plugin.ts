import { REDACTION_TOOL_NAMES } from '@main/ai/toolApproval/assistantToolNames'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import { doctorInstructions } from './doctorInstructions'

export { doctorInstructions }

export const appMcp = {
  key: 'mcp',
  name: CHERRY_MCP_SERVER.APP,
  promptTools: ['apply_setting', 'diagnose'],
  alwaysAskTools: ['redaction_update'],
  interactiveOnlyTools: REDACTION_TOOL_NAMES,
  readOnlyTools: ['redaction_status', 'redaction_overview'],
  tools: [
    ...REDACTION_TOOL_NAMES,
    'navigate',
    'diagnose',
    'product_info',
    'apply_setting',
    'prepare_diagnostic_report',
    'session',
    'read_file',
    'report',
    'data_api',
    'preference',
    'probe_endpoint',
    'doctor_fix'
  ],
  instructions: (has: (name: string) => boolean) =>
    has('prepare_diagnostic_report')
      ? 'Prepare a feedback draft only for interactive review. The user chooses diagnostic data and submits the report. Use the feedback workflow when available. GitHub issues require an explicit request.'
      : undefined
} as const

export const appPlugin = {
  id: 'builtin.app',
  displayName: 'App & Diagnostics',
  skills: [],
  runtimeOnly: true,
  roleSkills: [
    'cherry-assistant-guide',
    'faq-collector',
    'claude-automation-recommender',
    'cherry-studio-feedback',
    'issue-reporter',
    'cherry-doctor'
  ],
  mcpServers: [appMcp]
} as const

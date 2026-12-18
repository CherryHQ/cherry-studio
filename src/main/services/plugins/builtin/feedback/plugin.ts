import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

export const feedbackPlugin = {
  id: 'builtin.feedback',
  displayName: 'Feedback',
  skills: [],
  runtimeOnly: true,
  roleSkills: ['cherry-studio-feedback', 'issue-reporter'],
  mcp: {
    name: CHERRY_MCP_SERVER.ASSISTANT,
    tools: ['prepare_diagnostic_report'],
    instructions:
      'Prepare a feedback draft only for interactive review. The user chooses diagnostic data and submits the report. Use the feedback workflow when available. GitHub issues require an explicit request.'
  }
} as const

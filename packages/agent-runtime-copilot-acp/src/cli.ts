import type { AcpCliPreset } from '@cherrystudio/agent-runtime-acp/profile'

export const copilotCli = {
  processSharing: 'session-mcp',
  capabilities: { mcpTransports: ['http', 'stdio'], resumeSemantics: { mcpServersMode: 'replace' } },
  id: 'copilot',
  legacyCliId: 'github-copilot-cli',
  modelConfig: {
    tool: 'github-copilot-cli',
    target: 'copilot-settings',
    overrides: ['COPILOT_HOME', 'COPILOT_PROVIDERS_CONFIG', 'COPILOT_MODEL']
  },
  modelSupport: { endpoints: ['anthropic-messages', 'openai-chat-completions', 'openai-responses'] },
  launchBinding: { kind: 'overlay-home', variable: 'COPILOT_HOME' },
  account: { canReadAccount: true, methods: [] },
  loginArgs: ['login'],
  registryId: 'github-copilot-cli',
  minimumAcpVersion: '0.0.401',
  permissionMode: {
    values: {
      agent: 'default',
      plan: 'plan',
      autopilot: 'bypassPermissions',
      'https://agentclientprotocol.com/protocol/session-modes#agent': 'default',
      'https://agentclientprotocol.com/protocol/session-modes#plan': 'plan',
      'https://agentclientprotocol.com/protocol/session-modes#autopilot': 'bypassPermissions',
      off: 'default',
      auto: 'auto',
      on: 'bypassPermissions'
    },
    labels: { agent: 'default' },
    approvalConfigId: 'allow_all',
    allowAll: 'allow_all'
  },
  terminalArgs: [],
  name: 'GitHub Copilot',
  protocol: 'acp',
  subscriptionUsage: true,
  executable: 'copilot',
  args: ['--acp'],
  helpUrl: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server'
} as const satisfies AcpCliPreset<'copilot-settings'>

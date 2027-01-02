import type { AcpCliPreset } from '@cherrystudio/agent-runtime-acp/profile'

export const zcodeCli = {
  capabilities: { mcpTransports: ['http', 'stdio'], resumeSemantics: { mcpServersMode: 'reuse' } },
  modelConfig: { tool: 'zcode', target: 'zcode-config', overrides: ['ZCODE_HOME'] },
  modelSupport: { endpoints: ['anthropic-messages', 'openai-chat-completions'] },
  launchBinding: { kind: 'overlay-home', variable: 'ZCODE_HOME' },
  id: 'zcode',
  permissionMode: {
    values: { plan: 'plan', guarded: 'default', edit: 'acceptEdits', build: 'acceptEdits', yolo: 'bypassPermissions' }
  },
  externalCredentialMethods: ['zcode-credentials'],
  name: 'ZCode',
  protocol: 'acp',
  executable: 'zcode-acp',
  args: ['server'],
  terminalArgs: [],
  cliLogin: [
    {
      id: 'zcode-bigmodel-setup',
      kind: 'terminal',
      nameKey: 'local_agents.auth_zcode_bigmodel_setup',
      hintKey: 'local_agents.auth_zcode_bigmodel_setup_hint',
      args: ['setup', '--provider', 'bigmodel'],
      recommended: true
    },
    {
      id: 'zcode-zai-setup',
      kind: 'terminal',
      nameKey: 'local_agents.auth_zcode_zai_setup',
      hintKey: 'local_agents.auth_zcode_zai_setup_hint',
      args: ['setup', '--provider', 'zai']
    },
    {
      id: 'zcode-browser',
      kind: 'browser',
      nameKey: 'local_agents.auth_zcode_zai_browser',
      hintKey: 'local_agents.auth_zcode_zai_browser_hint',
      args: ['login', '--no-browser'],
      autoOpenUrl: true
    }
  ],
  npmPackage: 'zcode-acp-server',
  env: { ZCODE_ACP_MODE: 'build' },
  helpUrl: 'https://github.com/william0wang/zcode-acp'
} as const satisfies AcpCliPreset<'zcode-config'>

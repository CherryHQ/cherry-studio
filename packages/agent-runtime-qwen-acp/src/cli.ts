import type { AcpCliPreset } from '@cherrystudio/agent-runtime-acp/profile'

export function qwenModelId(model: string): string {
  return `${model}(openai)`
}

export const qwenCli = {
  processSharing: 'session-mcp',
  capabilities: { mcpTransports: ['http', 'stdio'], resumeSemantics: { mcpServersMode: 'reuse' } },
  legacyCliId: 'qwen-code',
  modelConfig: { tool: 'qwen-code', target: 'qwen-settings', overrides: [] },
  modelSupport: { endpoints: ['openai-chat-completions', 'openai-responses'] },
  launchBinding: { kind: 'overlay-home', variable: 'QWEN_HOME' },
  mcpToolDiscovery: { nativeToolSearch: true },
  id: 'qwen',
  permissionMode: {
    values: { default: 'default', plan: 'plan', 'auto-edit': 'acceptEdits', auto: 'auto', yolo: 'bypassPermissions' }
  },
  account: { canReadAccount: true },
  externalCredentialMethods: ['openai'],
  credentialEnvironment: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL', 'DASHSCOPE_API_KEY'],
  cliLogin: [
    {
      id: 'qwen-oauth',
      args: ['--auth-type=qwen-oauth'],
      nameKey: 'local_agents.auth_qwen_oauth',
      hintKey: 'local_agents.auth_qwen_oauth_hint',
      kind: 'terminal',
      recommended: true
    },
    {
      id: 'qwen-subscription',
      args: ['--auth-type=qwen-subscription'],
      nameKey: 'local_agents.auth_qwen_subscription',
      hintKey: 'local_agents.auth_qwen_subscription_hint',
      kind: 'terminal'
    },
    {
      id: 'qwen-openai',
      args: ['--auth-type=openai'],
      nameKey: 'local_agents.auth_qwen_openai',
      hintKey: 'local_agents.auth_qwen_openai_hint',
      kind: 'terminal'
    }
  ],
  terminalArgs: [],
  loginArgs: [],
  registryId: 'qwen-code',
  name: 'Qwen Code',
  protocol: 'acp',
  executable: 'qwen',
  args: ['--acp'],
  helpUrl: 'https://qwenlm.github.io/qwen-code-docs/'
} as const satisfies AcpCliPreset<'qwen-settings'>

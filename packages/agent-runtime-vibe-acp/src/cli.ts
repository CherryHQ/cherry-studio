import type { AcpCliPreset } from '@cherrystudio/agent-runtime-acp/profile'

export const vibeCli = {
  processSharing: 'unique-session-mcp',
  capabilities: { mcpTransports: ['stdio'], resumeSemantics: { mcpServersMode: 'replace' } },
  id: 'mistral-vibe',
  account: { canReadAccount: true },
  loginArgs: ['--setup'],
  permissionMode: {
    values: { ask: 'default', 'accept-edits': 'acceptEdits', 'auto-approve': 'bypassPermissions' }
  },
  name: 'Mistral Vibe',
  protocol: 'acp',
  executable: 'vibe-acp',
  modelConfig: { tool: 'mistral-vibe', target: 'vibe-config', overrides: ['VIBE_HOME', 'VIBE_ACTIVE_MODEL'] },
  modelSupport: { endpoints: ['anthropic-messages', 'openai-chat-completions', 'openai-responses'] },
  launchBinding: { kind: 'overlay-home', variable: 'VIBE_HOME' },
  args: [],
  helpUrl: 'https://mistral.ai/products/vibe'
} as const satisfies AcpCliPreset<'vibe-config'>

export function vibeInstall() {
  return { manager: 'uv' as const, package: 'mistral-vibe', args: ['tool', 'install', '--upgrade', 'mistral-vibe'] }
}

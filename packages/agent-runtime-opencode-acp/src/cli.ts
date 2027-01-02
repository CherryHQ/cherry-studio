import type { AcpCliPreset } from '@cherrystudio/agent-runtime-acp/profile'
import type { CliSelfUpgrade } from '@cherrystudio/agent-runtime/cli'

export const openCodeCli = {
  processSharing: 'without-mcp',
  modelConfig: {
    tool: 'opencode',
    target: 'opencode-config',
    overrides: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT']
  },
  modelSupport: {
    endpoints: ['anthropic-messages', 'google-generate-content', 'openai-chat-completions', 'openai-responses']
  },
  launchBinding: { kind: 'config-content', variable: 'OPENCODE_CONFIG_CONTENT' },
  isolateProjectConfigEnv: { OPENCODE_DISABLE_PROJECT_CONFIG: '1' },
  mcpToolDiscovery: { nativeCodemode: true },
  legacyCliId: 'opencode',
  id: 'opencode',
  permissionMode: { values: { build: 'default', plan: 'plan' } },
  cliLogin: [
    {
      id: 'opencode-console',
      args: ['auth', 'login', 'opencode', '--method', 'device'],
      autoOpenUrl: true,
      nameKey: 'local_agents.auth_opencode_console',
      hintKey: 'local_agents.auth_opencode_console_hint',
      kind: 'browser'
    },
    {
      id: 'opencode-openai',
      args: ['auth', 'login', 'openai', '--method', 'chatgpt-browser'],
      autoOpenUrl: true,
      nameKey: 'local_agents.auth_opencode_openai',
      hintKey: 'local_agents.auth_opencode_openai_hint',
      kind: 'browser'
    },
    {
      id: 'opencode-copilot',
      args: ['auth', 'login', 'github-copilot', '--method', 'device'],
      autoOpenUrl: true,
      nameKey: 'local_agents.auth_opencode_copilot',
      hintKey: 'local_agents.auth_opencode_copilot_hint',
      kind: 'browser'
    }
  ],
  accountProbe: {
    signedOutExitCode: 1,
    args: ['auth', 'list', '--format', 'json'],
    parse(output) {
      try {
        const parsed: unknown = JSON.parse(output.trim())
        if (!Array.isArray(parsed)) return { status: 'unknown' }
        const hasConnection = parsed.some((entry: unknown) => {
          if (!entry || typeof entry !== 'object') return false
          const connections: unknown = Reflect.get(entry, 'connections')
          return Array.isArray(connections) ? connections.length > 0 : true
        })
        return { status: hasConnection ? 'signed-in' : 'signed-out' }
      } catch {
        return { status: 'unknown' }
      }
    }
  },
  loginArgs: ['auth', 'login'],
  externalCredentialMethods: ['opencode-login'],
  terminalArgs: [],
  name: 'OpenCode',
  protocol: 'acp',
  subscriptionUsage: true,
  executable: 'opencode',
  args: ['acp'],
  helpUrl: 'https://opencode.ai/docs/acp/'
} as const satisfies AcpCliPreset<'opencode-config'>

function normalizeUpgradePath(value: string, platform: NodeJS.Platform): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isWithinPath(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`)
}

const EXTERNAL_PACKAGE_MANAGER_PATH = /\/(?:node_modules|caskroom|cellar|homebrew)\//i

export const openCodeSelfUpgrade = {
  executable: openCodeCli.executable,
  matchesInstallation({ executablePath, realPath, homeDir, env, platform }) {
    const exec = normalizeUpgradePath(executablePath, platform)
    const real = normalizeUpgradePath(realPath, platform)
    if (EXTERNAL_PACKAGE_MANAGER_PATH.test(exec) || EXTERNAL_PACKAGE_MANAGER_PATH.test(real)) return false
    const defaultBin = normalizeUpgradePath(`${homeDir}/.opencode/bin`, platform)
    const installDir = env.OPENCODE_INSTALL_DIR ? normalizeUpgradePath(env.OPENCODE_INSTALL_DIR, platform) : undefined
    return (
      isWithinPath(real, defaultBin) ||
      isWithinPath(exec, defaultBin) ||
      (!!installDir && (isWithinPath(real, installDir) || isWithinPath(exec, installDir)))
    )
  },
  probe: ['upgrade', '--help'],
  accepts: (helpOutput) => /--method\b/i.test(helpOutput),
  args: (targetVersion) =>
    targetVersion ? ['upgrade', targetVersion, '--method', 'curl'] : ['upgrade', '--method', 'curl'],
  fallbackArgs: ['upgrade', '--method', 'curl']
} satisfies CliSelfUpgrade

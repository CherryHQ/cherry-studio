/** Agent `env_vars` keys that Claude Code never passes to its subprocess (compared in upper case). */
const CLAUDE_CODE_BLOCKED_ENV_KEYS: ReadonlySet<string> = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_GIT_BASH_PATH',
  'CHERRY_STUDIO_NODE_PROXY_RULES',
  'CHERRY_STUDIO_NODE_PROXY_BYPASS_RULES',
  'CHERRY_STUDIO_BUN_PATH',
  'CHERRY_STUDIO_SKILLS_DIR',
  'CLAUDE_AGENT_SDK_CLIENT_APP',
  'NODE_OPTIONS',
  '__PROTO__',
  'CONSTRUCTOR',
  'PROTOTYPE'
])

export function isClaudeCodeBlockedEnvKey(key: string): boolean {
  return CLAUDE_CODE_BLOCKED_ENV_KEYS.has(key.toUpperCase())
}

/** Whether Claude Code applies at least one of the Agent's `env_vars` to its subprocess. */
export function hasEffectiveClaudeCodeEnvOverride(envVars: unknown): boolean {
  if (!envVars || typeof envVars !== 'object') return false
  return Object.entries(envVars).some(([key, value]) => typeof value === 'string' && !isClaudeCodeBlockedEnvKey(key))
}

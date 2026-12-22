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

export const TOOL_SEARCH_ENV_KEY = 'ENABLE_TOOL_SEARCH'

/**
 * Normalize an explicit `ENABLE_TOOL_SEARCH` value to the SDK-documented form.
 *
 * Accepted (case-insensitive, surrounding whitespace ignored): `true`, `false`,
 * `auto`, `auto:<percent>` (e.g. `auto:5`). Returns the canonical value, or
 * `undefined` for empty/invalid input. Empty string means "unset" (SDK default);
 * callers treat it as an explicit removal rather than falling back to `auto`.
 * https://code.claude.com/docs/en/agent-sdk/tool-search
 */
export function normalizeToolSearchEnvValue(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const lower = trimmed.toLowerCase()
  if (lower === 'true' || lower === 'false' || lower === 'auto') return lower
  const autoMatch = /^auto:(\d+)$/.exec(lower)
  if (autoMatch) return `auto:${autoMatch[1]}`
  return undefined
}

export function findEnvKeyCaseInsensitive(
  obj: Record<string, unknown> | undefined,
  targetUpper: string
): string | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  return Object.keys(obj).find((key) => key.toUpperCase() === targetUpper)
}

/** Whether Claude Code applies at least one of the Agent's `env_vars` to its subprocess. */
export function hasEffectiveClaudeCodeEnvOverride(envVars: unknown): boolean {
  if (!envVars || typeof envVars !== 'object') return false
  const vars = envVars as Record<string, unknown>
  const toolSearchKey = findEnvKeyCaseInsensitive(vars, TOOL_SEARCH_ENV_KEY)
  if (toolSearchKey !== undefined) {
    const raw = vars[toolSearchKey]
    if (typeof raw === 'string' && (raw.trim() === '' || normalizeToolSearchEnvValue(raw) !== undefined)) return true
  }
  return Object.entries(vars).some(
    ([key, value]) =>
      key.toUpperCase() !== TOOL_SEARCH_ENV_KEY && typeof value === 'string' && !isClaudeCodeBlockedEnvKey(key)
  )
}

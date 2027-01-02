/**
 * Claude Code subprocess environment: env-var assembly (config dir, proxy, user
 * overrides with a blocked list, external-CLI login handling) plus the token-budget math that
 * derives the auto-compact window and per-request output cap from the model catalog.
 */

import path from 'node:path'

import { app } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { isLinux, isMac, isWin } from '@main/core/platform'
import {
  type Environment,
  hasStaleCherryProxyMarkers,
  mergeAgentLoopbackProxyBypass,
  stripInheritedCherryProxyMarkers
} from '@main/services/proxy/agentProxyEnvironment'
import { getProxyEnvironment } from '@main/services/proxy/proxyEnv'
import { getBinaryPath } from '@main/utils/binaryResolver'
import { autoDiscoverGitBash } from '@main/utils/commandResolver'
import { getShellEnv, refreshShellEnv } from '@main/utils/shellEnv'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { Provider } from '@shared/data/types/provider'
import { isExternalCliProvider } from '@shared/utils/provider'

const logger = loggerService.withContext('ClaudeCodeEnvironment')

export class ClaudeCodeSessionBusUnavailableError extends Error {
  readonly i18nKey = 'claude_code_session_bus_missing'
  readonly detailI18nKey = 'claude_code_session_bus_missing_detail'

  constructor() {
    super('Claude Code requires an active Linux session bus')
    this.name = 'ClaudeCodeSessionBusUnavailableError'
  }
}

const MIN_AUTO_COMPACT_WINDOW = 100_000
const MAX_AUTO_COMPACT_WINDOW = 1_000_000
/**
 * Slack between the SDK's local token estimate and the provider's own count.
 * Widen it if 400s reappear while the reported input sits just under budget.
 */
const AUTO_COMPACT_ESTIMATE_MARGIN = 0.02
// The CLI's per-request `max_tokens` ceiling and the value it requests when
// `CLAUDE_CODE_MAX_OUTPUT_TOKENS` is unset. Both measured against the bundled CLI and undocumented,
// so re-measure them on SDK upgrades.
const MAX_REQUESTED_OUTPUT_TOKENS = 128_000
const DEFAULT_REQUESTED_OUTPUT_TOKENS = 32_000
// Only used when the model has no usable window for an explicit budget.
export const AUTO_COMPACT_TRIGGER_PCT = 80

// Providers bill `input + max_tokens` against the context limit, so history can only occupy
// `contextWindow - requestedOutput`; the floor over-promises models whose real budget is smaller.
export function resolveAutoCompactWindow(
  contextWindow: number | undefined,
  requestedOutput: number
): number | undefined {
  if (
    typeof contextWindow !== 'number' ||
    !Number.isInteger(contextWindow) ||
    contextWindow < MIN_AUTO_COMPACT_WINDOW
  ) {
    return undefined
  }
  const budget = Math.floor((contextWindow - requestedOutput) * (1 - AUTO_COMPACT_ESTIMATE_MARGIN))
  return Math.min(Math.max(budget, MIN_AUTO_COMPACT_WINDOW), MAX_AUTO_COMPACT_WINDOW)
}

// The CLI has no table for third-party models — it would request a generic 32,000 and cap them at
// 128,000 — so their real limit has to come from the catalog. Derived from the primary only: the
// pin is process-wide, but plan and small fall back to the primary unless explicitly changed.
export function resolveRequestedOutputTokens(
  contextWindow: number | undefined,
  maxOutputTokens: number | undefined,
  override: string | undefined
): number {
  const parsedOverride = Number(override)
  if (Number.isInteger(parsedOverride) && parsedOverride > 0) {
    return Math.min(parsedOverride, MAX_REQUESTED_OUTPUT_TOKENS)
  }
  const declared =
    typeof maxOutputTokens === 'number' && Number.isInteger(maxOutputTokens) && maxOutputTokens > 0
      ? maxOutputTokens
      : DEFAULT_REQUESTED_OUTPUT_TOKENS
  const ceiling =
    contextWindow !== undefined && contextWindow >= 1_000_000
      ? Math.min(Math.floor(contextWindow * 0.15), 65_536)
      : DEFAULT_REQUESTED_OUTPUT_TOKENS
  return Math.min(declared, ceiling)
}

// The bundled CLI applies the percentage after its 13K reply allowance, and can only lower its trigger.
export function resolveCompactPercent(
  contextWindow: number | undefined,
  output: number,
  window: number | undefined,
  percent: number | undefined
) {
  if (window === undefined || contextWindow === undefined) return percent ?? AUTO_COMPACT_TRIGGER_PCT
  if (percent === undefined) return undefined
  const target = Math.floor(((contextWindow - output) * percent) / 100)
  return Math.max(1, Math.min(100, Math.floor((target * 100) / (window - 13_000))))
}

export const TOOL_SEARCH_ENV_KEY = 'ENABLE_TOOL_SEARCH'
const TOOL_SEARCH_DEFAULT_VALUE = 'auto'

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

/**
 * Resolve the subprocess `ENABLE_TOOL_SEARCH` before agent overrides are merged.
 *
 * Precedence: valid login-shell value (e.g. a user-level `HKCU\Environment`
 * escape hatch) wins over Cherry's `auto` default; an explicit agent
 * `env_vars` value (handled in `buildEnvironment`) wins over both. An explicit
 * empty string unsets the variable so the SDK default applies.
 */
export function resolveDefaultToolSearchEnvValue(
  loginShellEnv: Record<string, string | undefined>
): string | undefined {
  const loginKey = findEnvKeyCaseInsensitive(loginShellEnv, TOOL_SEARCH_ENV_KEY)
  const loginRaw = loginKey ? loginShellEnv[loginKey] : undefined
  if (typeof loginRaw === 'string' && loginRaw.trim() === '') return undefined
  return normalizeToolSearchEnvValue(loginRaw) ?? TOOL_SEARCH_DEFAULT_VALUE
}

export function resolveClaudeExecutablePath(): string {
  return application.get('ClaudeCodeBinaryService').requireExecutable()
}

export function resolveClaudeLoginConfigDir(
  loginShellEnv?: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'darwin') {
    const home = loginShellEnv?.HOME ?? process.env.HOME
    return home ? path.join(home, '.claude') : application.getPath('external.claude.config')
  }
  return loginShellEnv?.CLAUDE_CONFIG_DIR || path.join(application.getPath('sys.home'), '.claude')
}

/** Resolve the authoritative `CLAUDE_CONFIG_DIR` for a provider across drivers and transition previews. */
export function resolveClaudeConfigDirForProvider(
  provider: Provider | null | undefined,
  loginShellEnv?: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (provider && isExternalCliProvider(provider)) {
    return resolveClaudeLoginConfigDir(loginShellEnv, platform)
  }
  try {
    return application.getPath('feature.agents.claude.root') || null
  } catch {
    return null
  }
}

export async function getClaudeCodeLoginShellEnvironment(
  currentProxyEnvironment: Environment
): Promise<Record<string, string | undefined>> {
  let loginShellEnv = await getShellEnv()
  if (hasStaleCherryProxyMarkers(loginShellEnv, currentProxyEnvironment)) {
    loginShellEnv = await refreshShellEnv()
  }
  const env = stripInheritedCherryProxyMarkers(loginShellEnv)
  // A login shell can drop the desktop-session bus inherited by packaged Electron.
  if (isLinux && process.env.DBUS_SESSION_BUS_ADDRESS) {
    env.DBUS_SESSION_BUS_ADDRESS = process.env.DBUS_SESSION_BUS_ADDRESS
  }
  return env
}

export async function buildEnvironment(
  provider: Provider,
  agent: AgentEntity
): Promise<Record<string, string | undefined>> {
  const proxyEnvironment = getProxyEnvironment(process.env)
  const loginShellEnv = await getClaudeCodeLoginShellEnvironment(proxyEnvironment)
  const customGitBashPath = isWin ? autoDiscoverGitBash() : null
  const bunPath = await getBinaryPath('bun')

  // API key and base URL are injected by the agent-session runtime query builder.
  // This function only builds agent-specific env vars.

  const env: Record<string, string | undefined> = {
    ...loginShellEnv,
    ...proxyEnvironment,
    CLAUDE_CODE_USE_BEDROCK: '0',
    CLAUDE_CODE_USE_VERTEX: '0',
    // Umbrella opt-out (telemetry, error reporting, autoupdater, /bug). Not blocked below, so an
    // agent env_var of '' re-enables it. https://code.claude.com/docs/en/env-vars
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // On by default since SDK 0.3.284: a mid-conversation system turn per tool batch, which
    // kills the prefix cache on endpoints that hoist system messages. Not blocked below.
    CLAUDE_CODE_TOTAL_TOKENS_REMINDER: 'off',
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_NO_ATTACH_CONSOLE: '1',
    CLAUDE_CONFIG_DIR: application.getPath('feature.agents.claude.root'),
    ENABLE_TOOL_SEARCH: resolveDefaultToolSearchEnvValue(loginShellEnv),
    CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
    // The stream adapter's background-work release waits for `session_state_changed: idle`
    // (ClaudeRuntimeState.ts), which the CLI only emits when this flag is set.
    CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
    CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
    CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT: '1',
    CHERRY_STUDIO_BUN_PATH: bunPath,
    CHERRY_STUDIO_SKILLS_DIR: application.getPath('feature.agents.skills'),
    // Identify Cherry Studio in the agent CLI's User-Agent (appends
    // `client-app/cherry-studio/<version>`) so gateways and analytics can
    // distinguish agent-mode traffic from a standalone Claude Code CLI.
    // Documented in the Agent SDK `Options.env` JSDoc.
    CLAUDE_AGENT_SDK_CLIENT_APP: `cherry-studio/${app.getVersion()}`,
    ...(customGitBashPath ? { CLAUDE_CODE_GIT_BASH_PATH: customGitBashPath } : {})
  }
  // The literal above always writes the canonical uppercase key; drop any
  // case-variant copy inherited from the login shell so the subprocess sees one value.
  for (const key of Object.keys(env)) {
    if (key !== TOOL_SEARCH_ENV_KEY && key.toUpperCase() === TOOL_SEARCH_ENV_KEY) delete env[key]
  }
  if (env[TOOL_SEARCH_ENV_KEY] === undefined) delete env[TOOL_SEARCH_ENV_KEY]

  // Merge user-defined env vars with blocked list
  // `ENABLE_TOOL_SEARCH` is intentionally NOT blocked: an explicit agent value is the
  // user-side remedy when the SDK defers MCP tools without a usable loader (#26728).
  // Precedence: explicit agent `env_vars` > login-shell value > Cherry `auto` default.
  // An explicit empty string unsets the variable so the SDK default applies.
  const userEnvVars = agent.configuration?.env_vars
  if (userEnvVars && typeof userEnvVars === 'object') {
    const BLOCKED_ENV_KEYS = new Set([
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
    const agentToolSearchKey = findEnvKeyCaseInsensitive(userEnvVars, TOOL_SEARCH_ENV_KEY)
    if (agentToolSearchKey !== undefined) {
      const raw = userEnvVars[agentToolSearchKey]
      if (typeof raw === 'string' && raw.trim() === '') {
        delete env[TOOL_SEARCH_ENV_KEY]
        if (agentToolSearchKey !== TOOL_SEARCH_ENV_KEY) delete env[agentToolSearchKey]
      } else {
        const normalized = normalizeToolSearchEnvValue(raw)
        if (normalized !== undefined) {
          env[TOOL_SEARCH_ENV_KEY] = normalized
          if (agentToolSearchKey !== TOOL_SEARCH_ENV_KEY) delete env[agentToolSearchKey]
        } else {
          logger.warn('Ignoring invalid ENABLE_TOOL_SEARCH agent override', { key: agentToolSearchKey, raw })
        }
      }
    }
    for (const [key, value] of Object.entries(userEnvVars)) {
      if (key.toUpperCase() === TOOL_SEARCH_ENV_KEY) continue
      if (BLOCKED_ENV_KEYS.has(key.toUpperCase())) {
        logger.warn('Blocked user env var override', { key })
      } else if (typeof value === 'string') {
        env[key] = value
      }
    }
  }

  // Auto mode runs a permission classifier inside the bundled CLI before every gated tool call
  // (Bash, Edit, subagent launches). When the classifier's upstream model hiccups, the CLI burns
  // through its bundled retry budget and then silently deny-blocks every gated call for the rest
  // of the burst — no user-facing fallback, and subagent launches are denied too
  // (cherryhq/cherry-studio#18261, with reproductions from multiple users). The CLI reads its
  // classifier retry count from the tengu_auto_mode_config feature config, which a host can seed
  // through CLAUDE_INTERNAL_FC_OVERRIDES (measured against the bundled CLI and undocumented, so
  // re-verify on SDK upgrades). Default auto-mode sessions to a doubled budget so short upstream
  // jitter rides out instead of mass-denying: user env_vars merged above still win, and other
  // permission modes never invoke the classifier, so they stay untouched.
  if (agent.configuration?.permission_mode === 'auto' && !('CLAUDE_INTERNAL_FC_OVERRIDES' in env)) {
    env.CLAUDE_INTERNAL_FC_OVERRIDES = JSON.stringify({
      tengu_auto_mode_config: { maxRetries: 8 }
    })
  }

  // Claude Code (login) provider: reuse the user's Claude Code CLI subscription
  // login (Claude Pro/Max OAuth) instead of an API key. The Claude Agent SDK
  // falls back to the stored OAuth credential ONLY when no credential is forced
  // via env, so strip every auth channel that could ride in from the login shell
  // or user env_vars (which merged above) and silently override it: the API key
  // / auth token, a base-URL redirect, custom headers (e.g. an inherited
  // Authorization / x-api-key), and a directly-supplied OAuth token. The
  // warm-query builder already skips injecting the API key for this provider.
  // The Agent SDK only falls through to macOS Keychain lookup when CLAUDE_CONFIG_DIR
  // is absent; Cherry's isolated agent config dir would otherwise mask a valid
  // CLI login. Elsewhere credentials live in <CLAUDE_CONFIG_DIR>/.credentials.json,
  // so point at the user's real config dir (their shell's CLAUDE_CONFIG_DIR, or
  // ~/.claude) rather than Cherry's relocated agent config.
  if (isExternalCliProvider(provider)) {
    delete env.ANTHROPIC_API_KEY
    delete env.ANTHROPIC_AUTH_TOKEN
    delete env.ANTHROPIC_BASE_URL
    delete env.ANTHROPIC_CUSTOM_HEADERS
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    if (isMac) {
      delete env.CLAUDE_CONFIG_DIR
    } else {
      env.CLAUDE_CONFIG_DIR = resolveClaudeConfigDirForProvider(provider, loginShellEnv, process.platform) ?? undefined
    }
  }

  /**
   * @quirk linux-zypak-session-bus: blank DBUS_SESSION_BUS_ADDRESS aborts packaged Claude Code
   * @why Packaged zypak fails with a generic closed transport when login shells drop the bus
   * @revisit Packaged Linux runtime stops depending on desktop DBUS_SESSION_BUS_ADDRESS
   */
  if (isLinux && !env.DBUS_SESSION_BUS_ADDRESS?.trim()) {
    throw new ClaudeCodeSessionBusUnavailableError()
  }

  return mergeAgentLoopbackProxyBypass(env)
}

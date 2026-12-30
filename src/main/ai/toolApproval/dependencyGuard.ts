/**
 * Detects user-environment global/shared package installs separately from direct
 * mutations of Cherry-managed tool state. Installs require approval outside Full
 * Access; direct mise mutations remain blocked in every mode.
 *
 * The agent runtime keeps the user's real HOME (so the launched CLIs read their
 * config/creds — see binaryEnv.ts `getBinaryExecutionEnv`), which means a global
 * install lands in `~/.bun`, `~/.local/share/uv`, etc. — shared by every agent
 * and polluting the user's machine. Project-local installs (cwd `node_modules` /
 * `.venv`, isolated per workspace) and ephemeral runners (`bun x` / `uvx`) are
 * safe and intentionally NOT flagged.
 *
 * Best-effort and non-adversarial: agents default to the conventional global
 * forms below; this catches those, not deliberate obfuscation. Commands are
 * matched on the shared command parser's executed commands, so quoted text such
 * as a commit message or a heredoc written to a file never counts.
 */

import { type CommandDialect, type CommandSemantics, resolveInvocationCommands } from './commandPolicy'

const JS_PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const PIP = /^pip(?:\d+(?:\.\d+)*)?$/
const PYTHON = /^python(?:\d+(?:\.\d+)*)?$|^py$/
const SYSTEM_PACKAGE_MANAGERS = new Set(['brew', 'apt', 'apt-get', 'dnf', 'yum'])
const MISE_MUTATIONS = new Set([
  'use',
  'install',
  'uninstall',
  'remove',
  'rm',
  'prune',
  'upgrade',
  'update',
  'reshim',
  'trust',
  'untrust'
])
const MISE_NESTED_MUTATIONS: Readonly<Record<string, readonly string[]>> = {
  plugin: ['install', 'uninstall', 'update'],
  plugins: ['install', 'uninstall', 'update'],
  setting: ['set', 'unset'],
  settings: ['set', 'unset']
}

const hasOption = (command: CommandSemantics, ...options: string[]) =>
  options.some((option) => command.options.has(option))
const isGlobal = (command: CommandSemantics) =>
  hasOption(command, '-g', '--global') || command.options.get('--location') === 'global'
const startsWith = (command: CommandSemantics, ...words: string[]) =>
  words.every((word, index) => command.subcommands[index] === word)

const RULES: Array<{ test: (command: CommandSemantics) => boolean; reason: string }> = [
  {
    test: (c) =>
      JS_PACKAGE_MANAGERS.has(c.executable) && ['install', 'i', 'add'].includes(c.subcommands[0]) && isGlobal(c),
    reason: 'global JS package install (-g/--global)'
  },
  {
    test: (c) => c.executable === 'yarn' && startsWith(c, 'global', 'add'),
    reason: 'yarn global add'
  },
  {
    // Persistent global Python tools — `uvx` (ephemeral) is the allowed form.
    test: (c) => c.executable === 'uv' && startsWith(c, 'tool', 'install'),
    reason: 'uv tool install (persistent global tool — use `uvx` for one-off runs)'
  },
  {
    test: (c) => c.executable === 'pipx' && startsWith(c, 'install'),
    reason: 'pipx install (global)'
  },
  {
    // pip installing outside a project venv (--user / --system / system override).
    test: (c) =>
      (PIP.test(c.executable)
        ? startsWith(c, 'install')
        : PYTHON.test(c.executable) && startsWith(c, 'pip', 'install')) &&
      hasOption(c, '--user', '--system', '--break-system-packages'),
    reason: 'global pip install (--user/--system/--break-system-packages)'
  },
  {
    test: (c) => c.executable === 'uv' && startsWith(c, 'pip', 'install') && hasOption(c, '--system'),
    reason: 'uv pip install --system'
  },
  {
    test: (c) => c.executable === 'cargo' && c.subcommands.find((word) => !word.startsWith('+')) === 'install',
    reason: 'cargo install (persistent user tool)'
  },
  {
    test: (c) => c.executable === 'go' && startsWith(c, 'install'),
    reason: 'go install (persistent user tool)'
  },
  {
    test: (c) => c.executable === 'gem' && startsWith(c, 'install'),
    reason: 'gem install (persistent user tool)'
  },
  {
    test: (c) => SYSTEM_PACKAGE_MANAGERS.has(c.executable) && startsWith(c, 'install'),
    reason: 'system package-manager install'
  },
  {
    test: (c) => c.executable === 'dotnet' && startsWith(c, 'tool', 'install') && isGlobal(c),
    reason: 'dotnet tool install --global'
  }
]

// Command policy already denies every call when the parser cannot load, so no detection is lost here.
async function executedCommands(command: string, dialect: CommandDialect): Promise<CommandSemantics[]> {
  try {
    return (await resolveInvocationCommands(command, dialect)).commands
  } catch {
    return []
  }
}

/**
 * Returns a short human reason when `command` performs a global/shared install,
 * or `null` when it contains no detected ordinary install.
 */
export async function detectGlobalInstall(command: string, dialect: CommandDialect): Promise<string | null> {
  for (const executed of await executedCommands(command, dialect)) {
    const rule = RULES.find(({ test }) => test(executed))
    if (rule) return rule.reason
  }
  return null
}

/** Detect direct mutations of Cherry's isolated mise state, which BinaryManager owns. */
export async function detectMiseMutation(command: string, dialect: CommandDialect): Promise<string | null> {
  for (const executed of await executedCommands(command, dialect)) {
    if (executed.executable !== 'mise') continue
    const [first, second] = executed.subcommands
    const nested =
      first !== undefined && Object.hasOwn(MISE_NESTED_MUTATIONS, first) ? MISE_NESTED_MUTATIONS[first] : undefined
    if (MISE_MUTATIONS.has(first) || nested?.includes(second)) {
      return 'direct mise mutation (use cli_search / cli_install)'
    }
  }
  return null
}

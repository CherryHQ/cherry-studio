import type { CommandDialect, CommandRedirection } from './commandParser'
import type { CommandSemantics } from './commandSemantics'
import { resolveInvocationCommands } from './policyEvaluator'

const PURE_READ_ONLY_COMMANDS = new Set([
  '[',
  'ack',
  'ag',
  'basename',
  'cat',
  'cksum',
  'cmp',
  'comm',
  'cut',
  'date',
  'df',
  'diff',
  'dir',
  'dirname',
  'du',
  'echo',
  'egrep',
  'expr',
  'false',
  'fgrep',
  'file',
  'free',
  'grep',
  'head',
  'hexdump',
  'hostname',
  'id',
  'jq',
  'less',
  'ls',
  'md5',
  'md5sum',
  'more',
  'nl',
  'od',
  'paste',
  'pgrep',
  'printenv',
  'printf',
  'ps',
  'pwd',
  'readlink',
  'realpath',
  'rev',
  'seq',
  'sha1sum',
  'sha256sum',
  'shasum',
  'stat',
  'strings',
  'tac',
  'tail',
  'test',
  'tr',
  'true',
  'type',
  'uname',
  'uniq',
  'uptime',
  'wc',
  'where',
  'whereis',
  'which',
  'whoami'
])

const POWERSHELL_READ_ONLY_COMMANDS = new Set([
  '?',
  'fl',
  'format-list',
  'format-table',
  'ft',
  'gc',
  'gci',
  'get-childitem',
  'get-content',
  'get-item',
  'get-itemproperty',
  'get-location',
  'get-process',
  'gi',
  'gl',
  'gp',
  'gps',
  'measure',
  'measure-object',
  'out-string',
  'resolve-path',
  'select',
  'select-object',
  'select-string',
  'sls',
  'test-path',
  'where',
  'where-object',
  'write-output'
])

const FIND_MUTATING_ARGS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-x',
  '--exec',
  '--exec-batch',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls'
])

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  'blame',
  'cat-file',
  'check-ignore',
  'describe',
  'diff',
  'diff-files',
  'diff-index',
  'diff-tree',
  'for-each-ref',
  'grep',
  'log',
  'ls-files',
  'ls-tree',
  'merge-base',
  'name-rev',
  'rev-parse',
  'shortlog',
  'show',
  'show-ref',
  'status',
  'version'
])

const GIT_BRANCH_WRITE_OPTIONS = new Set([
  '-d',
  '-D',
  '-m',
  '-M',
  '-c',
  '-C',
  '-f',
  '--force',
  '--delete',
  '--move',
  '--copy',
  '--edit-description',
  '--set-upstream-to',
  '-u',
  '--unset-upstream',
  '--create-reflog'
])

const SAFE_FD_DUP = /^[012]?>&[012]-?$/
const OUTPUT_TO_NULL_OPERATOR = /^(?:[012]?>>?\|?|&>>?)$/
const SAFE_ENV_ASSIGNMENT = /^(?:LC_[A-Z_]+|LANG|TZ|NO_COLOR|CLICOLOR|TERM|COLUMNS)=/
const SAFE_SED_PRINT_SCRIPT = /^\s*(?:\d+(?:\s*,\s*(?:\d+|\$))?\s*[pq]\s*;?\s*)+$/

function rawArgs(command: CommandSemantics): string[] {
  return command.args.map(({ value, raw }) => value ?? raw)
}

function hasShortOrLongFlag(args: readonly string[], short: string, long: string): boolean {
  for (const arg of args) {
    if (arg === '--') break
    if (arg === long || arg.startsWith(`${long}=`)) return true
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes(short)) return true
  }
  return false
}

function hasUnsafeEnvOverride(command: CommandSemantics): boolean {
  if (command.node.assignments?.some(({ raw }) => !SAFE_ENV_ASSIGNMENT.test(raw))) return true
  const execIndex = command.node.words.findIndex(
    (word, idx) => idx > 0 && (word.value ?? word.raw) === command.executable
  )
  const prefixWords = execIndex > 0 ? command.node.words.slice(0, execIndex) : []
  return prefixWords.some(({ raw }) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw) && !SAFE_ENV_ASSIGNMENT.test(raw))
}

function isReadOnlyRedirection(redirection: CommandRedirection, dialect: CommandDialect): boolean {
  if (redirection.operator === '<' || redirection.operator === '<<<') return true
  if (SAFE_FD_DUP.test(redirection.raw.trim())) return true
  if (!OUTPUT_TO_NULL_OPERATOR.test(redirection.operator)) return false
  if (redirection.target?.value === '/dev/null') return true
  return dialect === 'powershell' && redirection.target?.raw.toLowerCase() === '$null'
}

function isReadOnlyGitCommand(command: CommandSemantics): boolean {
  if (
    command.gitGlobalOptions.has('--exec-path') ||
    command.gitGlobalOptions.has('--config-env') ||
    command.gitConfigurations.length > 0 ||
    command.options.has('--output') ||
    rawArgs(command).some((arg) => arg.startsWith('--output='))
  ) {
    return false
  }
  const subcommand = command.subcommands[0]
  if (!subcommand) return command.options.has('--version') || command.options.has('-v')
  if (GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) return true
  if (subcommand === 'branch') {
    return (
      command.operands.length === 0 && !rawArgs(command).some((arg) => GIT_BRANCH_WRITE_OPTIONS.has(arg.split('=')[0]))
    )
  }
  if (subcommand === 'remote') {
    return command.operands.length === 0 || ['show', 'get-url'].includes(command.subcommands[1] ?? '')
  }
  if (subcommand === 'tag') {
    return (
      command.operands.length === 0 &&
      (command.options.has('-l') || command.options.has('--list') || command.args.length === 1)
    )
  }
  return false
}

function isReadOnlySedCommand(args: readonly string[]): boolean {
  const quiet = hasShortOrLongFlag(args, 'n', '--quiet') || args.includes('--silent')
  if (!quiet || hasShortOrLongFlag(args, 'i', '--in-place') || hasShortOrLongFlag(args, 'f', '--file')) return false
  const expressions: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if ((arg === '-e' || arg === '--expression') && i + 1 < args.length) expressions.push(args[++i])
    else if (arg.startsWith('--expression=')) expressions.push(arg.slice('--expression='.length))
  }
  const scripts = expressions.length > 0 ? expressions : args.filter((arg) => !arg.startsWith('-')).slice(0, 1)
  return scripts.length > 0 && scripts.every((script) => SAFE_SED_PRINT_SCRIPT.test(script))
}

function isReadOnlyCommandSemantics(command: CommandSemantics, dialect: CommandDialect): boolean {
  if (command.incomplete || command.elevated || command.inline !== undefined) return false
  if (hasUnsafeEnvOverride(command)) return false
  const name = command.executable.toLowerCase().replace(/\.exe$/, '')
  if (PURE_READ_ONLY_COMMANDS.has(name)) return true
  if (dialect === 'powershell' && POWERSHELL_READ_ONLY_COMMANDS.has(name)) return true

  const args = rawArgs(command)
  if (name === 'git') return isReadOnlyGitCommand(command)
  if (name === 'rg') return !args.some((arg) => arg === '--pre' || arg.startsWith('--pre='))
  if (name === 'sort') return !hasShortOrLongFlag(args, 'o', '--output')
  if (name === 'tree') return !hasShortOrLongFlag(args, 'o', '--output')
  if (name === 'sed') return isReadOnlySedCommand(args)
  if (name === 'find' || name === 'fd') return !args.some((arg) => FIND_MUTATING_ARGS.has(arg))
  return false
}

/** Returns true only when parsing is complete and every command and redirection is provably read-only. */
export async function isReadOnlyCommand(command: string, dialect: CommandDialect): Promise<boolean> {
  if (!command.trim()) return false
  try {
    const { commands, redirections, complete } = await resolveInvocationCommands(command, dialect)
    if (!complete || commands.length === 0) return false
    if (redirections.some((redirection) => !isReadOnlyRedirection(redirection, dialect))) return false
    return commands.every((entry) => isReadOnlyCommandSemantics(entry, dialect))
  } catch {
    return false
  }
}

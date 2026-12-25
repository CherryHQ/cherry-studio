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

const GIT_BRANCH_READ_ONLY_SHORT_OPTIONS = new Set(['-a', '-r', '-v', '-q', '-i'])

const GIT_BRANCH_READ_ONLY_LONG_OPTIONS = [
  '--all',
  '--remotes',
  '--verbose',
  '--no-verbose',
  '--quiet',
  '--no-quiet',
  '--ignore-case',
  '--no-ignore-case',
  '--list',
  '--no-list',
  '--show-current',
  '--no-show-current',
  '--abbrev',
  '--no-abbrev',
  '--color',
  '--no-color',
  '--column',
  '--no-column',
  '--merged',
  '--no-merged',
  '--contains',
  '--no-contains',
  '--points-at',
  '--no-points-at',
  '--sort',
  '--no-sort',
  '--format',
  '--no-format',
  '--omit-empty',
  '--no-omit-empty',
  '--recurse-submodules',
  '--no-recurse-submodules'
] as const

const GIT_BRANCH_NON_READ_ONLY_LONG_OPTIONS = [
  '--delete',
  '--no-delete',
  '--move',
  '--no-move',
  '--copy',
  '--no-copy',
  '--force',
  '--no-force',
  '--track',
  '--no-track',
  '--set-upstream',
  '--set-upstream-to',
  '--no-set-upstream-to',
  '--unset-upstream',
  '--no-unset-upstream',
  '--create-reflog',
  '--no-create-reflog',
  '--edit-description',
  '--no-edit-description'
] as const

const GIT_REMOTE_LIST_SHORT_OPTIONS = new Set(['-v'])

const GIT_REMOTE_SHOW_SHORT_OPTIONS = new Set(['-v', '-n'])

const GIT_REMOTE_LIST_LONG_OPTIONS = ['--verbose', '--no-verbose'] as const

const GIT_REMOTE_GET_URL_LONG_OPTIONS = [
  '--verbose',
  '--no-verbose',
  '--push',
  '--no-push',
  '--all',
  '--no-all'
] as const

const GIT_TAG_READ_ONLY_SHORT_OPTIONS = new Set(['-l', '-i', '-n'])

const GIT_TAG_READ_ONLY_LONG_OPTIONS = [
  '--list',
  '--column',
  '--no-column',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--omit-empty',
  '--no-omit-empty',
  '--sort',
  '--no-sort',
  '--points-at',
  '--no-points-at',
  '--format',
  '--no-format',
  '--color',
  '--no-color',
  '--ignore-case',
  '--no-ignore-case'
] as const

const GIT_TAG_NON_READ_ONLY_LONG_OPTIONS = [
  '--delete',
  '--no-delete',
  '--verify',
  '--no-verify',
  '--annotate',
  '--no-annotate',
  '--message',
  '--no-message',
  '--file',
  '--no-file',
  '--trailer',
  '--no-trailer',
  '--edit',
  '--no-edit',
  '--sign',
  '--no-sign',
  '--cleanup',
  '--no-cleanup',
  '--local-user',
  '--no-local-user',
  '--force',
  '--no-force',
  '--create-reflog',
  '--no-create-reflog'
] as const

const GIT_GREP_PAGER_OPTION = '--open-files-in-pager'

// rg runs `--pre` on every searched file and `--hostname-bin` once at startup, even with no match.
const RG_EXEC_OPTIONS = ['--pre', '--hostname-bin']

const SAFE_FD_DUP = /^[012]?>&[012]-?$/
const OUTPUT_TO_NULL_OPERATOR = /^(?:[012]?>>?\|?|&>>?)$/
const SAFE_ENV_ASSIGNMENT = /^(?:LC_[A-Z_]+|LANG|TZ|NO_COLOR|CLICOLOR|TERM|COLUMNS)=/
const SAFE_SED_PRINT_SCRIPT = /^\s*(?:\d+(?:\s*,\s*(?:\d+|\$))?\s*[pq]\s*;?\s*)+$/
const SIMPLE_INPUT_PATH = /^[\w.][\w./-]*$/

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

function isReadOnlyRedirection(redirection: CommandRedirection, dialect: CommandDialect): boolean {
  if (redirection.operator === '<' || redirection.operator === '<<<') return true
  if (SAFE_FD_DUP.test(redirection.raw.trim())) return true
  if (!OUTPUT_TO_NULL_OPERATOR.test(redirection.operator)) return false
  if (redirection.target?.value === '/dev/null') return true
  return dialect === 'powershell' && redirection.target?.raw.toLowerCase() === '$null'
}

// git accepts any unambiguous long-option prefix, so `--op=sh` still runs `sh` on the matched files.
function opensGrepPager(command: CommandSemantics): boolean {
  return [...command.options.keys()].some(
    (option) => option === '-O' || (option.length >= 4 && GIT_GREP_PAGER_OPTION.startsWith(option))
  )
}

// Match Git parse-options: exact read-only options or prefixes unambiguous across known options.
function isUnambiguousGitOption(
  option: string,
  shortOptions: ReadonlySet<string>,
  readOnlyLongOptions: readonly string[],
  nonReadOnlyLongOptions: readonly string[] = []
): boolean {
  if (shortOptions.has(option)) return true
  if (!option.startsWith('--') || option.length <= 2) return false
  if (readOnlyLongOptions.includes(option)) return true
  if (nonReadOnlyLongOptions.some((candidate) => candidate.startsWith(option))) return false
  let matches = 0
  for (const candidate of readOnlyLongOptions) {
    if (candidate.startsWith(option)) matches++
  }
  return matches === 1
}

// Fail closed on dynamic/expanding arguments or attached `=` on short options.
function hasOnlyStaticGitArgs(command: CommandSemantics): boolean {
  return command.args.every(
    (arg) =>
      arg.value !== undefined && !(arg.value.startsWith('-') && !arg.value.startsWith('--') && arg.value.includes('='))
  )
}

function isReadOnlyGitBranchCommand(command: CommandSemantics): boolean {
  if (command.operands.length !== 0 || !hasOnlyStaticGitArgs(command)) return false
  return [...command.options.keys()].every((option) =>
    isUnambiguousGitOption(
      option,
      GIT_BRANCH_READ_ONLY_SHORT_OPTIONS,
      GIT_BRANCH_READ_ONLY_LONG_OPTIONS,
      GIT_BRANCH_NON_READ_ONLY_LONG_OPTIONS
    )
  )
}

function isReadOnlyGitRemoteCommand(command: CommandSemantics): boolean {
  if (!hasOnlyStaticGitArgs(command)) return false
  if (command.operands.length === 0) {
    return [...command.options.keys()].every((option) =>
      isUnambiguousGitOption(option, GIT_REMOTE_LIST_SHORT_OPTIONS, GIT_REMOTE_LIST_LONG_OPTIONS)
    )
  }
  const subcommand = command.subcommands[1]
  if (subcommand === 'show') {
    return [...command.options.keys()].every((option) =>
      isUnambiguousGitOption(option, GIT_REMOTE_SHOW_SHORT_OPTIONS, GIT_REMOTE_LIST_LONG_OPTIONS)
    )
  }
  if (subcommand === 'get-url') {
    return [...command.options.keys()].every((option) =>
      isUnambiguousGitOption(option, GIT_REMOTE_LIST_SHORT_OPTIONS, GIT_REMOTE_GET_URL_LONG_OPTIONS)
    )
  }
  return false
}

function isReadOnlyGitTagCommand(command: CommandSemantics): boolean {
  if (command.operands.length !== 0 || !hasOnlyStaticGitArgs(command)) return false
  return [...command.options.keys()].every((option) =>
    isUnambiguousGitOption(
      option,
      GIT_TAG_READ_ONLY_SHORT_OPTIONS,
      GIT_TAG_READ_ONLY_LONG_OPTIONS,
      GIT_TAG_NON_READ_ONLY_LONG_OPTIONS
    )
  )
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
  if (!subcommand) {
    return (
      !command.gitGlobalOptions.has('--help') &&
      !command.gitGlobalOptions.has('-h') &&
      (command.gitGlobalOptions.get('--version') === true || command.gitGlobalOptions.get('-v') === true)
    )
  }
  if (subcommand === 'grep' && opensGrepPager(command)) return false
  if (GIT_READ_ONLY_SUBCOMMANDS.has(subcommand)) return true
  if (subcommand === 'branch') return isReadOnlyGitBranchCommand(command)
  if (subcommand === 'remote') return isReadOnlyGitRemoteCommand(command)
  if (subcommand === 'tag') return isReadOnlyGitTagCommand(command)
  return false
}

function isReadOnlySedCommand(args: readonly string[]): boolean {
  if (!['-n', '--quiet', '--silent'].includes(args[0])) return false
  let i = 1
  while (args[i] === '-e' || args[i] === '--expression' || args[i]?.startsWith('--expression=')) {
    const script = args[i].startsWith('--expression=') ? args[i].slice('--expression='.length) : args[++i]
    if (!SAFE_SED_PRINT_SCRIPT.test(script ?? '')) return false
    i++
  }
  if (i === 1 && !SAFE_SED_PRINT_SCRIPT.test(args[i++] ?? '')) return false
  return args.slice(i).every((file) => SIMPLE_INPUT_PATH.test(file))
}

function isReadOnlyCommandSemantics(command: CommandSemantics, dialect: CommandDialect): boolean {
  if (command.incomplete || command.elevated || command.inline !== undefined) return false
  if (command.node.assignments?.some(({ raw }) => !SAFE_ENV_ASSIGNMENT.test(raw))) return false
  // Match the original executable words: the shared resolver strips paths and wrapper options.
  const prefix = command.node.words.slice(0, command.node.words.length - command.args.length)
  if (prefix.length !== 1 && !(prefix.length === 2 && prefix[0].value === 'rtk')) return false
  const executable = prefix.at(-1)?.value
  const name = dialect === 'powershell' ? executable?.toLowerCase() : executable
  if (!name || name !== command.executable) return false
  if (PURE_READ_ONLY_COMMANDS.has(name)) return true
  if (dialect === 'powershell' && POWERSHELL_READ_ONLY_COMMANDS.has(name)) return true
  // Conditional read-only commands inspect arguments statically, so fail closed on dynamic expansions.
  if (command.args.some((arg) => arg.value === undefined)) return false

  const args = rawArgs(command)
  if (name === 'git') return isReadOnlyGitCommand(command)
  if (name === 'rg') {
    return !args.some((arg) => RG_EXEC_OPTIONS.some((option) => arg === option || arg.startsWith(`${option}=`)))
  }
  if (name === 'date') return args.length === 0
  if (name === 'uniq') return args.length <= 1 && args.every((arg) => SIMPLE_INPUT_PATH.test(arg))
  if (name === 'sort') return args.every((arg) => SIMPLE_INPUT_PATH.test(arg))
  if (name === 'tree') return !hasShortOrLongFlag(args, 'o', '--output')
  if (name === 'sed') return isReadOnlySedCommand(args)
  if (name === 'find') return !args.some((arg) => FIND_MUTATING_ARGS.has(arg))
  if (name === 'fd') {
    return !hasShortOrLongFlag(args, 'x', '--exec') && !hasShortOrLongFlag(args, 'X', '--exec-batch')
  }
  return false
}

/** Returns true only when parsing is complete and every command and redirection is provably read-only. */
export async function isReadOnlyCommand(command: string, dialect: CommandDialect): Promise<boolean> {
  if (!command.trim()) return false
  try {
    const { commands, assignments, redirections, complete, hasPowerShellAssignment } = await resolveInvocationCommands(
      command,
      dialect
    )
    if (!complete || hasPowerShellAssignment || assignments.length > 0 || commands.length === 0) return false
    if (redirections.some((redirection) => !isReadOnlyRedirection(redirection, dialect))) return false
    return commands.every((entry) => isReadOnlyCommandSemantics(entry, dialect))
  } catch {
    return false
  }
}

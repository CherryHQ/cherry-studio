import type {
  CommandAnalysis,
  CommandHeredoc,
  CommandRange,
  CommandRedirection,
  CommandWord,
  ExecutableCommand
} from './commandParser'

export interface CommandSemantics {
  node: ExecutableCommand
  executable: string
  args: CommandWord[]
  subcommands: string[]
  options: Map<string, string | true>
  operands: string[]
  elevated: boolean
  incomplete: boolean
  /** An option of unknown arity precedes the subcommand, so a later word may be the real one. */
  uncertainSubcommand: boolean
  gitConfigurations: string[]
  gitGlobalOptions: Map<string, string | true>
  wrappers: { executable: string; args: string[]; incomplete?: boolean }[]
  inline?: { language: string; code?: string; word: CommandWord }
}

export type InterpreterExecutionMode =
  | { kind: 'inline'; language: string; code: string | undefined; wordIndex: number; encoded?: boolean }
  | { kind: 'stdin'; language: string; incomplete?: true }
  | { kind: 'file'; language: string }
  | { kind: 'ambiguous'; language: string }

const WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  sudo: [
    '-u',
    '--user',
    '-g',
    '--group',
    '-p',
    '--prompt',
    '-C',
    '--close-from',
    '-T',
    '-r',
    '-t',
    '-U',
    '-D',
    '--chdir',
    '--host'
  ],
  doas: ['-u', '-C'],
  pkexec: ['--user'],
  time: ['-f', '--format', '-o', '--output'],
  exec: ['-a'],
  env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string', '--argv0'],
  nice: ['-n', '--adjustment'],
  ionice: ['-c', '--class', '-n', '--classdata', '-p', '--pid'],
  stdbuf: ['-i', '--input', '-o', '--output', '-e', '--error'],
  xargs: [
    '-n',
    '--max-args',
    '-I',
    '--replace',
    '-P',
    '--max-procs',
    '-L',
    '--max-lines',
    '-s',
    '--max-chars',
    '-d',
    '--delimiter',
    '-E',
    '-e',
    '-a',
    '--arg-file'
  ],
  timeout: ['-s', '--signal', '-k', '--kill-after'],
  command: [],
  builtin: [],
  nohup: [],
  busybox: [],
  toybox: [],
  rtk: []
}
const WRAPPER_FLAGS: Readonly<Record<string, readonly string[]>> = {
  sudo: ['-A', '-b', '-E', '-H', '-k', '-K', '-n', '-P', '-S', '-v', '-V'],
  doas: ['-n', '-s', '-L'],
  pkexec: ['--disable-internal-agent'],
  time: ['-p', '-a', '-v'],
  exec: ['-c', '-l'],
  env: ['-i', '--ignore-environment', '-0', '--null'],
  nice: [],
  ionice: ['-t', '--ignore'],
  stdbuf: [],
  xargs: ['-0', '--null', '-r', '--no-run-if-empty', '-t', '--verbose', '-p', '--interactive', '-x', '--exit'],
  timeout: ['--preserve-status', '--foreground', '-v', '--verbose'],
  command: ['-p'],
  builtin: [],
  nohup: [],
  busybox: [],
  toybox: [],
  rtk: []
}
const PACKAGE_GLOBAL_FLAGS = new Set([
  '--dry-run',
  '--no-dry-run',
  '--global',
  '-g',
  '--silent',
  '-s',
  '--quiet',
  '-q',
  '--verbose',
  '--version',
  '-v',
  '--help',
  '-h'
])
const GIT_GLOBAL_VALUES = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env'
])
const GIT_GLOBAL_FLAGS = new Set([
  '--bare',
  '--no-pager',
  '--paginate',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
  '--no-optional-locks',
  '--no-lazy-fetch',
  '--version',
  '-v',
  '--help',
  '-h'
])
const OPTION_VALUES: Readonly<Record<string, readonly string[]>> = {
  reset: ['--pathspec-from-file'],
  push: ['-o', '--push-option', '--repo', '--receive-pack', '--exec'],
  checkout: ['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file'],
  switch: ['-c', '-C', '--create', '--force-create', '--conflict'],
  restore: ['-s', '--source', '--pathspec-from-file', '--conflict'],
  clean: ['-e', '--exclude'],
  log: ['--format', '--pretty', '--author', '--grep', '--since', '--until', '-n', '--max-count'],
  grep: ['-e', '-f', '-A', '-B', '-C', '-m'],
  publish: ['--tag', '--access', '--registry', '--otp', '--provenance-file']
}
const GIT_OPERATION_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  push: [
    '--force',
    '--force-with-lease',
    '--force-if-includes',
    '--no-force',
    '--no-force-with-lease',
    '--no-force-if-includes',
    '-u',
    '--set-upstream',
    '-d',
    '--delete',
    '--tags',
    '--all',
    '--mirror',
    '--atomic',
    '-n',
    '--dry-run',
    '-v',
    '--verbose',
    '-q',
    '--quiet',
    '--porcelain',
    '--progress',
    '--no-verify',
    '--follow-tags',
    '--signed',
    '--recurse-submodules',
    '--thin',
    '--no-thin'
  ],
  reset: [
    '--hard',
    '--soft',
    '--mixed',
    '--merge',
    '--keep',
    '-q',
    '--quiet',
    '--recurse-submodules',
    '--no-recurse-submodules',
    '-p',
    '--patch',
    '-N',
    '--intent-to-add',
    '--pathspec-from-file',
    '--pathspec-file-nul'
  ],
  checkout: [
    '--force',
    '-b',
    '-B',
    '--orphan',
    '-t',
    '--track',
    '--no-track',
    '--detach',
    '-m',
    '--merge',
    '-p',
    '--patch',
    '-q',
    '--quiet',
    '--progress',
    '--no-progress',
    '--ours',
    '--theirs',
    '--ignore-skip-worktree-bits',
    '--pathspec-file-nul',
    '--recurse-submodules',
    '--no-recurse-submodules',
    '--overlay',
    '--no-overlay'
  ],
  switch: [
    '--discard-changes',
    '-c',
    '-C',
    '--create',
    '--force-create',
    '--detach',
    '-d',
    '-m',
    '--merge',
    '--orphan',
    '-q',
    '--quiet',
    '-t',
    '--track',
    '--no-track',
    '--guess',
    '--no-guess',
    '--recurse-submodules',
    '--no-recurse-submodules'
  ],
  restore: [
    '--staged',
    '--worktree',
    '-p',
    '--patch',
    '--ours',
    '--theirs',
    '-m',
    '--merge',
    '--ignore-unmerged',
    '--ignore-skip-worktree-bits',
    '--pathspec-file-nul',
    '-q',
    '--quiet',
    '--progress',
    '--no-progress',
    '--overlay',
    '--no-overlay',
    '--recurse-submodules',
    '--no-recurse-submodules'
  ],
  clean: ['--force', '--dry-run', '-d', '-x', '-X', '-i', '--interactive', '-q', '--quiet']
}
const ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  push: { '-f': '--force' },
  checkout: { '-f': '--force' },
  clean: { '-f': '--force', '-n': '--dry-run' },
  restore: { '-S': '--staged', '-W': '--worktree' },
  switch: { '-f': '--discard-changes', '--force': '--discard-changes' }
}

const SCRIPT_RUNNERS = new Set([
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'source', '.'],
  ...['node', 'nodejs', 'python', 'python3', 'py', 'ruby', 'perl', 'deno', 'bun', 'powershell', 'pwsh']
])
const EXEC_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  find: ['-exec', '-execdir', '-ok', '-okdir'],
  fd: ['-x', '--exec', '-X', '--exec-batch']
}

// PowerShell built-in aliases whose cmdlet a rule selects; `ri` is Ruby's doc tool elsewhere.
const POWERSHELL_ALIASES: Readonly<Record<string, string>> = {
  ri: 'remove-item',
  clc: 'clear-content',
  mi: 'move-item',
  move: 'move-item',
  cpi: 'copy-item',
  copy: 'copy-item'
}

function ownEntry<T>(record: Readonly<Record<string, T>>, key: string | undefined): T | undefined {
  return key !== undefined && Object.hasOwn(record, key) ? record[key] : undefined
}

export function executableName(value: string, insensitive = false): string {
  const name = value.replace(/\\/g, '/').split('/').at(-1) ?? value
  return (insensitive ? name.toLowerCase() : name).replace(/\.exe$/, '')
}

export function resolveCommandWords(
  words: readonly string[],
  insensitive = false,
  powershellAliases = insensitive
):
  | { command: string; args: string[]; offset: number; elevated: boolean; wrappers: CommandSemantics['wrappers'] }
  | undefined {
  let index = 0
  let elevated = false
  const wrappers: CommandSemantics['wrappers'] = []
  while (index < words.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index])) {
      index++
      continue
    }
    const base = executableName(words[index], insensitive)
    const name = (powershellAliases && ownEntry(POWERSHELL_ALIASES, base)) || base
    const wrapperOptions = ownEntry(WRAPPERS, name)
    if (!wrapperOptions) return { command: name, args: words.slice(index + 1), offset: index, elevated, wrappers }
    const wrapperFlags = ownEntry(WRAPPER_FLAGS, name)
    elevated ||= ['sudo', 'doas', 'pkexec'].includes(name)
    const start = index++
    let incomplete = false
    if (['command', 'builtin'].includes(name) && ['-v', '-V'].includes(words[index])) return undefined
    while (index < words.length && words[index].startsWith('-') && words[index] !== '-') {
      if (words[index] === '--') {
        index++
        break
      }
      const option = words[index].split('=')[0]
      const attached = option.length > 2 && !option.startsWith('--') && wrapperOptions.includes(option.slice(0, 2))
      if (!attached && !wrapperOptions.includes(option) && !wrapperFlags?.includes(option)) incomplete = true
      index += wrapperOptions.includes(option) && !words[index].includes('=') ? 2 : 1
    }
    if (name === 'timeout') index++
    wrappers.push({ executable: name, args: words.slice(start + 1, index), incomplete })
  }
  return undefined
}

export function canonicalOption(command: CommandSemantics, option: string): string {
  const aliases = ownEntry(ALIASES, command.subcommands[0])
  return (aliases && ownEntry(aliases, option)) ?? option
}

export function interpretCommand(node: ExecutableCommand): CommandSemantics | undefined {
  const values = node.words.map((word) => word.value ?? word.raw)
  const resolved = resolveCommandWords(values, node.dialect === 'powershell')
  if (!resolved) return undefined
  const result: CommandSemantics = {
    node,
    executable: resolved.command,
    args: node.words.slice(resolved.offset + 1),
    subcommands: [],
    options: new Map(),
    operands: [],
    elevated: resolved.elevated,
    gitConfigurations: [],
    gitGlobalOptions: new Map(),
    wrappers: resolved.wrappers,
    uncertainSubcommand: false,
    incomplete:
      node.words[resolved.offset]?.value === undefined || resolved.wrappers.some((wrapper) => wrapper.incomplete)
  }
  for (const wrapper of result.wrappers.filter(({ executable }) => executable === 'xargs')) {
    const replaceIndex = wrapper.args.findIndex((arg) => arg === '-I' || arg === '--replace')
    const replacement =
      replaceIndex >= 0
        ? wrapper.args[replaceIndex + 1]
        : (wrapper.args.find((arg) => arg.startsWith('-I'))?.slice(2) ??
          wrapper.args.find((arg) => arg.startsWith('--replace='))?.slice(10))
    if (replacement && result.executable.includes(replacement)) result.incomplete = true
  }
  const packageManager = ['npm', 'pnpm', 'yarn'].includes(result.executable)
  const setOption = (option: string, argument: string | true) => {
    if (packageManager && (option === '--dry-run' || option === '--no-dry-run')) {
      if (option === '--no-dry-run' || ['false', '0'].includes(String(argument))) result.options.delete('--dry-run')
      else result.options.set('--dry-run', argument)
    } else result.options.set(option, argument)
  }
  // npm (nopt) reads a separate `true`/`false` after a flag as that flag's value.
  const npmSeparateBoolean = (attached: string | undefined, takesValue: boolean) => {
    const next = result.args[index + 1]?.value
    if (result.executable !== 'npm' || attached !== undefined || takesValue) return undefined
    return next === 'true' || next === 'false' ? next : undefined
  }
  let index = 0
  if (result.executable === 'git') {
    while (index < result.args.length && result.args[index].value?.startsWith('-')) {
      const value = result.args[index].value!
      const [option, attached] = value.split(/=(.*)/s)
      const shortAttached =
        value.length > 2 && (value.startsWith('-C') || value.startsWith('-c')) ? value.slice(2) : undefined
      const name = shortAttached ? value.slice(0, 2) : option
      if (GIT_GLOBAL_VALUES.has(name)) {
        const argument = attached ?? shortAttached ?? result.args[++index]?.value
        if (argument === undefined || argument === '') result.incomplete = true
        result.gitGlobalOptions.set(name, argument ?? true)
        if (name === '-c' && argument !== undefined) result.gitConfigurations.push(argument)
      } else if (GIT_GLOBAL_FLAGS.has(name) || name === '--exec-path')
        result.gitGlobalOptions.set(name, attached ?? true)
      else {
        result.incomplete = true
        break
      }
      index++
    }
  } else if (['npm', 'pnpm', 'yarn', 'docker', 'podman'].includes(result.executable)) {
    while (index < result.args.length && result.args[index].value?.startsWith('-')) {
      const value = result.args[index].value!
      const [option, attached] = value.split(/=(.*)/s)
      const takesValue = [
        '--prefix',
        '--dir',
        '-C',
        '--cwd',
        '--filter',
        '--workspace',
        '-w',
        '--registry',
        '-H',
        '--host',
        '--context',
        '--config',
        '--log-level',
        '--loglevel'
      ].includes(option)
      const separate = npmSeparateBoolean(attached, takesValue)
      if (separate) index++
      const argument = attached ?? separate ?? (takesValue ? result.args[++index]?.value : true)
      if (argument === undefined) result.incomplete = true
      else if (packageManager && attached === undefined && !takesValue && !PACKAGE_GLOBAL_FLAGS.has(option))
        result.uncertainSubcommand = true
      setOption(option, argument ?? true)
      index++
    }
  }
  const first = result.args[index]?.value
  const hasSubcommand = [
    'git',
    'npm',
    'pnpm',
    'yarn',
    'docker',
    'podman',
    'kubectl',
    'systemctl',
    'launchctl',
    'service',
    'sc',
    'reg'
  ].includes(result.executable)
  if (hasSubcommand && result.args[index] && first === undefined) result.incomplete = true
  if (first && !first.startsWith('-')) {
    result.subcommands.push(first)
    if (!hasSubcommand) result.operands.push(first)
    index++
  }
  const valueOptions = new Set(ownEntry(OPTION_VALUES, result.subcommands[0]) ?? [])
  let literal = false
  for (; index < result.args.length; index++) {
    const word = result.args[index]
    const value = word.value
    if (value === '--' && !literal) {
      literal = true
      continue
    }
    if (
      !literal &&
      node.dialect === 'powershell' &&
      ['mv', 'cp', 'move-item', 'copy-item'].includes(result.executable)
    ) {
      const psWord = value ?? (word.quoted ? undefined : word.raw)
      if (psWord?.startsWith('-') && !psWord.startsWith('--')) {
        const [psParam, attachedPsValue] = psWord.split(/:(.*)/s)
        // PowerShell `-Force` (and prefixes like `-Fo`) is a single named parameter, not bundled `-f -o -r -c -e`.
        if (/^-fo(?:r(?:c(?:e)?)?)?$/i.test(psParam)) {
          let psValue = attachedPsValue
          const nextWord = index + 1 < result.args.length ? result.args[index + 1] : undefined
          // tree-sitter-powershell puts `:` in a command_argument_sep node between `-Force` and `$true`/`$false`.
          const hasColonSeparator =
            nextWord !== undefined &&
            /^:\s*$/.test(node.raw.slice(word.range.end - node.range.start, nextWord.range.start - node.range.start))
          if ((psValue === '' || (psValue === undefined && hasColonSeparator)) && nextWord) {
            index++
            psValue = nextWord.value ?? nextWord.raw
          }
          if (psValue === undefined || !/^(?:\$false|false|0)$/i.test(psValue)) {
            result.options.set('--force', psValue ?? true)
          }
          continue
        }
      }
    }
    if (!literal && value?.startsWith('-') && value !== '-') {
      const [option, attached] = value.split(/=(.*)/s)
      if (option.startsWith('--')) {
        const separate = npmSeparateBoolean(attached, valueOptions.has(option))
        if (separate) index++
        const argument = attached ?? separate ?? (valueOptions.has(option) ? result.args[++index]?.value : true)
        if (argument === undefined) result.incomplete = true
        setOption(canonicalOption(result, option), argument ?? true)
      } else {
        for (let offset = 1; offset < option.length; offset++) {
          const short = `-${option[offset]}`
          const name = canonicalOption(result, short)
          const argument = valueOptions.has(short) ? option.slice(offset + 1) || result.args[++index]?.value : true
          if (argument === undefined) result.incomplete = true
          result.options.set(name, argument ?? true)
          if (valueOptions.has(short)) break
        }
      }
    } else {
      if (value !== undefined) {
        result.operands.push(value)
        result.subcommands.push(value)
      } else if (['push', 'reset', 'restore', 'checkout', 'clean', 'publish'].includes(result.subcommands[0]))
        result.incomplete = true
    }
  }
  if (
    result.executable === 'git' &&
    result.subcommands[0] === 'checkout' &&
    result.operands.length === 1 &&
    !['-b', '-B', '--orphan', '--track', '-t'].some((option) => result.options.has(option)) &&
    !result.args.some(({ value }) => value === '--')
  )
    result.incomplete = true
  if (
    ['ssh', 'docker', 'podman', 'kubectl'].includes(result.executable) &&
    (result.executable === 'ssh' || result.subcommands.includes('exec') || result.subcommands.includes('run'))
  ) {
    result.incomplete = true
  }
  if (
    result.wrappers.some(
      ({ executable, args }) =>
        executable === 'env' && args.some((arg) => arg === '-S' || arg.startsWith('--split-string'))
    )
  )
    result.incomplete = true
  const known = result.executable === 'git' ? ownEntry(GIT_OPERATION_OPTIONS, result.subcommands[0]) : undefined
  if (known && [...result.options.keys()].some((option) => !known.includes(option) && !valueOptions.has(option)))
    result.incomplete = true
  const executable = result.executable
  const args = result.args
  if (executable === 'eval' || (node.dialect === 'powershell' && ['invoke-expression', 'iex'].includes(executable))) {
    const code = args.filter(({ value }) => value?.toLowerCase() !== '-command')
    const word = code[0]
    if (word)
      result.inline = {
        language: node.dialect,
        code: code.every(({ value }) => value !== undefined) ? code.map(({ value }) => value).join(' ') : undefined,
        word
      }
    result.incomplete ||= !result.inline?.code
    return result
  }
  let scriptIndex = -1
  let language = executable
  const classified = classifyInterpreterExecution(
    executable,
    args.map(({ value }) => value)
  )
  if (classified) {
    if (classified.kind === 'inline') {
      const word = args[classified.wordIndex]
      let code = classified.code
      if (classified.encoded && code !== undefined) {
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(code)) result.incomplete = true
        else code = Buffer.from(code, 'base64').toString('utf16le')
      }
      result.inline = { language: classified.language, code, word }
      if (code === undefined) result.incomplete = true
    } else if (classified.kind === 'ambiguous' || (classified.kind === 'stdin' && classified.incomplete)) {
      result.incomplete = true
    }
  } else if (['osascript', 'deno', 'bun'].includes(executable)) {
    const codeOptions = ['-e', '--eval', '-p', '--print']
    scriptIndex = args.findIndex(({ value }) => codeOptions.includes(value ?? '')) + 1
    const evalWord = args.find(({ value }) => value !== undefined && /^--(?:eval|print)=/.test(value))
    if (!scriptIndex && evalWord)
      result.inline = { language, code: evalWord.value!.replace(/^[^=]*=/, ''), word: evalWord }
    if (args.some(({ value }) => value !== undefined && !codeOptions.includes(value) && /^-[A-Za-z]*[ep]/.test(value)))
      result.incomplete = true
  } else if (executable === 'cmd') {
    scriptIndex = args.findIndex(({ value }) => ['/c', '/k'].includes(value?.toLowerCase() ?? '')) + 1
    language = 'cmd'
  }
  if (scriptIndex > 0) {
    const word = args[scriptIndex]
    if (!word) result.incomplete = true
    else {
      const code = word.value
      result.inline = { language, code, word }
      if (code === undefined || language === 'cmd') result.incomplete = true
    }
  }
  // `bash <(curl …)` runs code that another command produces.
  if (!result.inline && SCRIPT_RUNNERS.has(executable) && args.some(({ raw }) => raw.startsWith('<(')))
    result.incomplete = true
  return result
}

/** Argv that `find` or `fd` executes for each match, up to its terminator. */
export function executedCommandWords(command: CommandSemantics): CommandWord[][] {
  const starts = ownEntry(EXEC_OPTIONS, command.executable) ?? []
  const result: CommandWord[][] = []
  for (let index = 0; index < command.args.length; index++) {
    if (!starts.includes(command.args[index].value ?? '')) continue
    const end = command.args.findIndex(({ value }, position) => position > index && (value === ';' || value === '+'))
    const words = command.args.slice(index + 1, end < 0 ? undefined : end)
    if (words.length) result.push(words)
    if (end < 0) break
    index = end
  }
  return result
}

export function discardsGitWorktree(command: CommandSemantics): boolean {
  if (command.executable !== 'git') return false
  const name = command.subcommands[0]
  const options = command.options
  if (name === 'reset') return options.has('--hard')
  if (name === 'clean') return options.has('--force') && !options.has('--dry-run')
  if (name === 'restore') return !options.has('--staged') || options.has('--worktree')
  if (name === 'switch') return options.has('--discard-changes') || options.has('-C') || options.has('--force-create')
  if (name !== 'checkout') return false
  if (options.has('--force') || options.has('-B')) return true
  if (options.has('-b') || options.has('--orphan')) return false
  return (
    command.operands.length > 1 ||
    command.args.some(({ value }) => value === '--') ||
    command.operands.some((value) => value === '.')
  )
}

const flagSet = (items: string) => new Set(items.split(' '))
const POSIX_SHELLS = flagSet('sh bash zsh dash ksh ash')
const PYTHON_EXES = flagSet('python python3 py')
const NODE_EXES = flagSet('node nodejs')
const PS_EXES = flagSet('powershell pwsh')
const SHELL_BOOL_SHORT = flagSet('a b e f h i k l m n p r s t u v x B C E H P T D')
const ZSH_BOOL_SHORT = flagSet('d G M Z 0 4 F O P')
const SHELL_VALUE_SHORT = flagSet('o O')
const SHELL_BOOL_LONG = flagSet(
  '--norc --noprofile --posix --restricted --login --interactive --verbose --debugger --noediting --dump-strings'
)
const ZSH_BOOL_LONG = flagSet(
  '--no-globalrcs --noglobalrcs --globalrcs --no-rcs --norcs --rcs --no-exec --noexec --exec --shinstdin --stdin --no-zle --nozle --zle --single-command --singlecommand --privileged --no-privileged --noprivileged --monitor --no-monitor --nomonitor --errexit --no-errexit --noerrexit --nounset --no-nounset --nonounset --xtrace --no-xtrace --noxtrace --pipefail --no-pipefail --nopipefail --extendedglob --extended-glob --no-extendedglob --no-extended-glob --shwordsplit --sh-word-split --no-shwordsplit --no-sh-word-split --ksharrays --ksh-arrays --nullglob --null-glob --clobber --no-clobber --noclobber --sourcetrace --source-trace --interactivecomments --interactive-comments --dotglob --globdots'
)
const SHELL_NOOP_LONG = flagSet('--help --version')
const SHELL_VALUE_LONG = flagSet('--rcfile --init-file')
const FISH_BOOL_SHORT = flagSet('l i N P n')
const FISH_NOOP_SHORT = flagSet('h v')
const FISH_VALUE_SHORT = flagSet('C f d o p')
const FISH_BOOL_LONG = flagSet(
  '--login --interactive --no-config --private --no-execute --print-rusage-self --print-rusage-children --print-debug-categories'
)
const FISH_NOOP_LONG = flagSet('--help --version')
const FISH_VALUE_LONG = flagSet('--init-command --features --debug --debug-output --profile --profile-startup')
const PY_BOOL_SHORT = flagSet('b B d E i I O P q R s S u v x')
const PY_NOOP_SHORT = flagSet('h V ?')
const PY_NOOP_LONG = flagSet('--help --help-env --help-xoptions --help-all --version')
const PY_VALUE_SHORT = flagSet('W X')
const NODE_NOOP = flagSet('-v --version -h --help')
const NODE_BOOL = flagSet(
  '-i --interactive --no-deprecation --throw-deprecation --trace-deprecation --trace-warnings --no-warnings --experimental-modules --experimental-wasm-modules --experimental-vm-modules --experimental-specifier-resolution --preserve-symlinks --preserve-symlinks-main --enable-source-maps --no-addons --frozen-intrinsics --disallow-code-generation-from-strings --abort-on-uncaught-exception --zero-fill-buffers --pending-deprecation --watch --watch-preserve-output --experimental-strip-types --no-experimental-strip-types --no-strip-types --use-openssl-ca --use-bundled-ca --use-system-ca --use-env-proxy --trace-uncaught --trace-promises --trace-exit --trace-sigint --trace-sync-io --trace-tls --trace-env --trace-env-js-stack --trace-env-native-stack --report-on-fatalerror --report-on-signal --report-uncaught-exception --report-compact --report-exclude-env --report-exclude-network --cpu-prof --heap-prof --prof --expose-gc --jitless --no-extra-info-on-fatal-exception --no-force-async-hooks-checks --no-global-search-paths --no-require-module --no-experimental-detect-module --no-experimental-global-navigator --no-experimental-repl-await --no-experimental-require-module --no-experimental-sqlite --no-experimental-websocket --openssl-legacy-provider --openssl-shared-config --permission --permission-audit --allow-addons --allow-child-process --allow-inspector --allow-openssl-store --allow-wasi --allow-worker --disable-sigusr1 --disable-wasm-trap-handler --enable-etw-stack-walking --enable-fips --enable-fips-indicator-events --entry-url --force-context-aware --force-node-api-uncaught-exceptions-policy --insecure-http-parser --interpreted-frames-native-stack --no-async-context-frame --node-memory-debug --enable-network-family-autoselection --no-network-family-autoselection --tls-max-v1.2 --tls-max-v1.3 --tls-min-v1.0 --tls-min-v1.1 --tls-min-v1.2 --tls-min-v1.3 --track-heap-objects --build-snapshot --experimental-addon-modules --experimental-eventsource --experimental-import-meta-resolve --experimental-import-text --experimental-inspector-network-resource --experimental-network-inspection --experimental-print-required-tla --experimental-storage-inspection --experimental-stream-iter --experimental-test-coverage --experimental-test-module-mocks --experimental-transform-types --experimental-webstorage --experimental-worker-inspection'
)
const NODE_OPTIONAL_ATTACHED = flagSet('--inspect --inspect-brk --inspect-wait')
const NODE_VALUE = flagSet(
  '-r --require --import --loader --experimental-loader --conditions -C --input-type --env-file --env-file-if-exists --inspect-port --max-old-space-size --heapsnapshot-signal --diagnostic-dir --redirect-warnings --title --tls-cipher-list --icu-data-dir'
)
const PS_BOOL = flagSet(
  '-nologo -nol -noexit -noe -noprofile -nop -noninteractive -noni -sta -mta -login -l -commandwithargs -cwa'
)
const PS_NOOP = flagSet('-help -h -?')
const PS_VALUE = flagSet(
  '-executionpolicy -ep -ex -inputformat -if -outputformat -of -configurationname -config -custompipename -workingdirectory -wd -windowstyle -w -settingsfile -version -v -sshservermode -sshs'
)
const RUBY_BOOL_SHORT = flagSet('w d n p a l s c S U')
const RUBY_VALUE_SHORT = flagSet('I r C E K F')
const PERL_BOOL_SHORT = flagSet('w W n p a l s c S T t u U X')
const PERL_VALUE_SHORT = flagSet('I M m C F')

function classifyOperandAfterTerminator(
  language: string,
  operand: string | undefined,
  hasNext: boolean,
  defaultStdin = true
): InterpreterExecutionMode {
  if (!hasNext) return { kind: defaultStdin ? 'stdin' : 'file', language }
  if (operand === '-') return { kind: 'stdin', language }
  if (operand === undefined) {
    return defaultStdin ? { kind: 'stdin', language, incomplete: true } : { kind: 'ambiguous', language }
  }
  return { kind: 'file', language }
}

function classifyShellExecution(executable: string, args: readonly (string | undefined)[]): InterpreterExecutionMode {
  let readStdin = false
  let inlineFlag = false
  let index = 0
  while (index < args.length) {
    const arg = args[index]
    if (arg === undefined) {
      if (inlineFlag) break
      return { kind: 'stdin', language: 'bash', incomplete: true }
    }
    if (arg === '--' || arg === '-' || (executable === 'zsh' && arg === '-b')) {
      index++
      break
    }
    if (arg.startsWith('--')) {
      const [option, attached] = arg.split(/=(.*)/s)
      if (SHELL_NOOP_LONG.has(option)) return { kind: 'file', language: 'bash' }
      if (
        (SHELL_BOOL_LONG.has(option) || (executable === 'zsh' && ZSH_BOOL_LONG.has(option))) &&
        attached === undefined
      ) {
        index++
        continue
      }
      if (SHELL_VALUE_LONG.has(option) || (executable === 'zsh' && option === '--emulate' && attached === undefined)) {
        if (attached === undefined && args[++index] === undefined) return { kind: 'ambiguous', language: 'bash' }
        index++
        continue
      }
      return { kind: 'ambiguous', language: 'bash' }
    }
    if ((arg.startsWith('-') || arg.startsWith('+')) && arg.length > 1) {
      let valueCount = 0
      for (let offset = 1; offset < arg.length; offset++) {
        const ch = arg[offset]
        if (ch === 'c' && arg.startsWith('-')) inlineFlag = true
        else if (ch === 's' && arg.startsWith('-')) readStdin = true
        else if (SHELL_VALUE_SHORT.has(ch)) valueCount++
        else if (!SHELL_BOOL_SHORT.has(ch) && ch !== 's' && !(executable === 'zsh' && ZSH_BOOL_SHORT.has(ch)))
          return { kind: 'ambiguous', language: 'bash' }
      }
      for (let count = 0; count < valueCount; count++) {
        if (args[++index] === undefined) return { kind: 'ambiguous', language: 'bash' }
      }
      index++
      continue
    }
    break
  }
  if (inlineFlag) {
    return index >= args.length
      ? { kind: 'ambiguous', language: 'bash' }
      : { kind: 'inline', language: 'bash', code: args[index], wordIndex: index }
  }
  if (readStdin || index >= args.length) return { kind: 'stdin', language: 'bash' }
  return args[index] === undefined
    ? { kind: 'stdin', language: 'bash', incomplete: true }
    : { kind: 'file', language: 'bash' }
}

function classifyFishExecution(args: readonly (string | undefined)[]): InterpreterExecutionMode {
  let inlineCode: { code: string | undefined; wordIndex: number } | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === undefined)
      return inlineCode
        ? { kind: 'inline', language: 'fish', ...inlineCode }
        : { kind: 'stdin', language: 'fish', incomplete: true }
    if (arg === '-')
      return inlineCode ? { kind: 'inline', language: 'fish', ...inlineCode } : { kind: 'stdin', language: 'fish' }
    if (arg === '--') {
      if (inlineCode) return { kind: 'inline', language: 'fish', ...inlineCode }
      return classifyOperandAfterTerminator('fish', args[index + 1], index + 1 < args.length)
    }
    if (arg.startsWith('--')) {
      const [option, attached] = arg.split(/=(.*)/s)
      if (FISH_NOOP_LONG.has(option)) return { kind: 'file', language: 'fish' }
      if (option === '--command') {
        if (attached !== undefined) {
          inlineCode ??= { code: attached, wordIndex: index }
          continue
        }
        if (index + 1 >= args.length) return { kind: 'ambiguous', language: 'fish' }
        inlineCode ??= { code: args[index + 1], wordIndex: index + 1 }
        index++
        continue
      }
      if (FISH_BOOL_LONG.has(option) && attached === undefined) continue
      if (FISH_VALUE_LONG.has(option)) {
        if (attached === undefined && args[++index] === undefined) return { kind: 'ambiguous', language: 'fish' }
        continue
      }
      return { kind: 'ambiguous', language: 'fish' }
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let offset = 1; offset < arg.length; offset++) {
        const ch = arg[offset]
        if (ch === 'c') {
          if (offset + 1 < arg.length) {
            inlineCode ??= { code: arg.slice(offset + 1), wordIndex: index }
            break
          }
          if (index + 1 >= args.length) return { kind: 'ambiguous', language: 'fish' }
          inlineCode ??= { code: args[index + 1], wordIndex: index + 1 }
          index++
          break
        }
        if (FISH_NOOP_SHORT.has(ch)) return { kind: 'file', language: 'fish' }
        if (FISH_VALUE_SHORT.has(ch)) {
          if (offset + 1 >= arg.length && args[++index] === undefined) return { kind: 'ambiguous', language: 'fish' }
          break
        }
        if (!FISH_BOOL_SHORT.has(ch)) return { kind: 'ambiguous', language: 'fish' }
      }
      continue
    }
    return inlineCode ? { kind: 'inline', language: 'fish', ...inlineCode } : { kind: 'file', language: 'fish' }
  }
  return inlineCode ? { kind: 'inline', language: 'fish', ...inlineCode } : { kind: 'stdin', language: 'fish' }
}

function classifyPythonExecution(language: string, args: readonly (string | undefined)[]): InterpreterExecutionMode {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === undefined) return { kind: 'ambiguous', language }
    if (arg === '-') return { kind: 'stdin', language }
    if (arg === '--') return classifyOperandAfterTerminator(language, args[index + 1], index + 1 < args.length)
    if (arg.startsWith('--')) {
      const [option, attached] = arg.split(/=(.*)/s)
      if (PY_NOOP_LONG.has(option)) return { kind: 'file', language }
      if (option === '--check-hash-based-pycs') {
        if (attached === undefined && args[++index] === undefined) return { kind: 'ambiguous', language }
        continue
      }
      return { kind: 'ambiguous', language }
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let offset = 1; offset < arg.length; offset++) {
        const ch = arg[offset]
        if (ch === 'c') {
          if (offset + 1 < arg.length)
            return { kind: 'inline', language, code: arg.slice(offset + 1), wordIndex: index }
          return index + 1 >= args.length
            ? { kind: 'ambiguous', language }
            : { kind: 'inline', language, code: args[index + 1], wordIndex: index + 1 }
        }
        if (ch === 'm') {
          if (offset + 1 < arg.length) return { kind: 'file', language }
          return args[index + 1] === undefined ? { kind: 'ambiguous', language } : { kind: 'file', language }
        }
        if (PY_VALUE_SHORT.has(ch)) {
          if (offset + 1 >= arg.length && args[++index] === undefined) return { kind: 'ambiguous', language }
          break
        }
        if (PY_NOOP_SHORT.has(ch)) return { kind: 'file', language }
        if (!PY_BOOL_SHORT.has(ch)) return { kind: 'ambiguous', language }
      }
      continue
    }
    return { kind: 'file', language }
  }
  return { kind: 'stdin', language }
}

function classifyNodeExecution(language: string, args: readonly (string | undefined)[]): InterpreterExecutionMode {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === undefined) return { kind: 'ambiguous', language }
    if (arg === '-') return { kind: 'stdin', language }
    if (arg === '--') return classifyOperandAfterTerminator(language, args[index + 1], index + 1 < args.length)
    if (arg.startsWith('-')) {
      const [option, attached] = arg.split(/=(.*)/s)
      if (NODE_NOOP.has(option)) return { kind: 'file', language }
      if (option === '--eval' || option === '--print') {
        if (attached !== undefined) return { kind: 'inline', language, code: attached, wordIndex: index }
        return index + 1 >= args.length
          ? { kind: 'ambiguous', language }
          : { kind: 'inline', language, code: args[index + 1], wordIndex: index + 1 }
      }
      if (!option.startsWith('--') && /^-[ceip]*[ep][ceip]*$/.test(option)) {
        return index + 1 >= args.length
          ? { kind: 'ambiguous', language }
          : { kind: 'inline', language, code: args[index + 1], wordIndex: index + 1 }
      }
      if (NODE_OPTIONAL_ATTACHED.has(option)) continue
      if (NODE_VALUE.has(option)) {
        if (attached === undefined && args[++index] === undefined) return { kind: 'ambiguous', language }
        continue
      }
      if (NODE_BOOL.has(option) && attached === undefined) continue
      return { kind: 'ambiguous', language }
    }
    return { kind: 'file', language }
  }
  return { kind: 'stdin', language }
}

function classifyPowerShellExecution(args: readonly (string | undefined)[]): InterpreterExecutionMode {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === undefined) return { kind: 'ambiguous', language: 'powershell' }
    if (arg === '-') return { kind: 'stdin', language: 'powershell' }
    if (arg.startsWith('-')) {
      const lower = arg.toLowerCase()
      if (PS_NOOP.has(lower)) return { kind: 'file', language: 'powershell' }
      if (lower === '-encodedcommand' || lower === '-enc' || lower === '-ec') {
        return index + 1 >= args.length
          ? { kind: 'ambiguous', language: 'powershell' }
          : { kind: 'inline', language: 'powershell', code: args[index + 1], wordIndex: index + 1, encoded: true }
      }
      if (lower === '-command' || lower === '-c') {
        if (index + 1 >= args.length) return { kind: 'ambiguous', language: 'powershell' }
        return args[index + 1] === '-'
          ? { kind: 'stdin', language: 'powershell' }
          : { kind: 'inline', language: 'powershell', code: args[index + 1], wordIndex: index + 1 }
      }
      if (lower === '-file' || lower === '-f') {
        if (args[index + 1] === undefined) return { kind: 'ambiguous', language: 'powershell' }
        return args[index + 1] === '-'
          ? { kind: 'stdin', language: 'powershell' }
          : { kind: 'file', language: 'powershell' }
      }
      if (PS_VALUE.has(lower)) {
        if ((lower === '-version' || lower === '-v') && index + 1 >= args.length)
          return { kind: 'file', language: 'powershell' }
        if (args[++index] === undefined) return { kind: 'ambiguous', language: 'powershell' }
        continue
      }
      if (PS_BOOL.has(lower)) continue
      return { kind: 'ambiguous', language: 'powershell' }
    }
    return { kind: 'file', language: 'powershell' }
  }
  return { kind: 'stdin', language: 'powershell' }
}

function classifyRubyOrPerlExecution(
  language: 'ruby' | 'perl',
  args: readonly (string | undefined)[]
): InterpreterExecutionMode {
  const boolFlags = language === 'ruby' ? RUBY_BOOL_SHORT : PERL_BOOL_SHORT
  const valueFlags = language === 'ruby' ? RUBY_VALUE_SHORT : PERL_VALUE_SHORT
  let sawRubyVersion = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === undefined) return { kind: 'ambiguous', language }
    if (arg === '-') return { kind: 'stdin', language }
    if (arg === '--')
      return classifyOperandAfterTerminator(language, args[index + 1], index + 1 < args.length, !sawRubyVersion)
    if (arg.startsWith('--')) {
      if (arg === '--version' || arg === '--help') return { kind: 'file', language }
      if (language === 'ruby' && (arg === '--disable-gems' || arg === '--verbose')) continue
      return { kind: 'ambiguous', language }
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let offset = 1; offset < arg.length; offset++) {
        const ch = arg[offset]
        if (ch === 'e' || (language === 'perl' && ch === 'E')) {
          if (offset + 1 < arg.length)
            return { kind: 'inline', language, code: arg.slice(offset + 1), wordIndex: index }
          return index + 1 >= args.length
            ? { kind: 'ambiguous', language }
            : { kind: 'inline', language, code: args[index + 1], wordIndex: index + 1 }
        }
        if (ch === 'v') {
          if (language === 'perl') return { kind: 'file', language }
          sawRubyVersion = true
          continue
        }
        if (ch === 'V' || ch === 'h') return { kind: 'file', language }
        if (language === 'ruby' && ch === 'W') break
        if (valueFlags.has(ch)) {
          if (offset + 1 >= arg.length && args[++index] === undefined) return { kind: 'ambiguous', language }
          break
        }
        if (!boolFlags.has(ch)) return { kind: 'ambiguous', language }
      }
      continue
    }
    return { kind: 'file', language }
  }
  return sawRubyVersion ? { kind: 'file', language } : { kind: 'stdin', language }
}

/** Shared execution-mode classification for shells and scripting interpreters. */
export function classifyInterpreterExecution(
  executable: string,
  args: readonly (string | undefined)[]
): InterpreterExecutionMode | undefined {
  if (POSIX_SHELLS.has(executable)) return classifyShellExecution(executable, args)
  if (executable === 'fish') return classifyFishExecution(args)
  if (PYTHON_EXES.has(executable)) return classifyPythonExecution(executable, args)
  if (NODE_EXES.has(executable)) return classifyNodeExecution(executable, args)
  if (PS_EXES.has(executable)) return classifyPowerShellExecution(args)
  if (executable === 'ruby' || executable === 'perl') return classifyRubyOrPerlExecution(executable, args)
  return undefined
}

function commandPipelines(node: { pipeline: string; pipelines?: readonly string[] }): readonly string[] {
  return node.pipelines?.length ? node.pipelines : [node.pipeline]
}

function sharedPipeline(
  a: { pipeline: string; pipelines?: readonly string[]; range: CommandRange },
  b: { pipeline: string; pipelines?: readonly string[]; range: CommandRange }
): string | undefined {
  if (a.range.source !== b.range.source) return undefined
  const bPipelines = commandPipelines(b)
  const aPipelines = commandPipelines(a)
  for (let index = aPipelines.length - 1; index >= 0; index--) {
    if (bPipelines.includes(aPipelines[index])) return aPipelines[index]
  }
  return undefined
}

function withinRange(inner: CommandRange, outer: CommandRange): boolean {
  return inner.source === outer.source && inner.start >= outer.start && inner.end <= outer.end
}

interface AnalysisStdinIndex {
  cmdCount: number
  heredocCount: number
  redirectCount: number
  commandsByPipeline: Map<string, ExecutableCommand[]>
  directHeredocsByOwner: Map<string, CommandHeredoc[]>
  directRedirectionsByOwner: Map<string, CommandRedirection[]>
  indirectRedirectionsByPipeline: Map<string, CommandRedirection[]>
  heredocsByConsumer: Map<ExecutableCommand, CommandHeredoc[]>
}

const analysisStdinIndexCache = new WeakMap<CommandAnalysis, AnalysisStdinIndex>()

function pushToMapArray<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

function getAnalysisIndex(analysis: CommandAnalysis): AnalysisStdinIndex {
  const cached = analysisStdinIndexCache.get(analysis)
  if (
    cached &&
    cached.cmdCount === analysis.commands.length &&
    cached.heredocCount === analysis.heredocs.length &&
    cached.redirectCount === analysis.redirections.length
  ) {
    return cached
  }
  const commandsByPipeline = new Map<string, ExecutableCommand[]>()
  for (const node of analysis.commands) {
    for (const pid of commandPipelines(node)) {
      pushToMapArray(commandsByPipeline, `${node.range.source}\0${pid}`, node)
    }
  }
  const directHeredocsByOwner = new Map<string, CommandHeredoc[]>()
  for (const heredoc of analysis.heredocs) {
    if (heredoc.owner !== undefined) {
      pushToMapArray(directHeredocsByOwner, `${heredoc.range.source}:${heredoc.owner}`, heredoc)
    }
  }
  const directRedirectionsByOwner = new Map<string, CommandRedirection[]>()
  const indirectRedirectionsByPipeline = new Map<string, CommandRedirection[]>()
  for (const redirect of analysis.redirections) {
    if (redirect.owner !== undefined) {
      pushToMapArray(directRedirectionsByOwner, `${redirect.range.source}:${redirect.owner}`, redirect)
    }
    if (!OUTPUT_FD_OPS.has(redirect.operator)) {
      for (const pid of commandPipelines(redirect)) {
        pushToMapArray(indirectRedirectionsByPipeline, `${redirect.range.source}\0${pid}`, redirect)
      }
    }
  }
  const index: AnalysisStdinIndex = {
    cmdCount: analysis.commands.length,
    heredocCount: analysis.heredocs.length,
    redirectCount: analysis.redirections.length,
    commandsByPipeline,
    directHeredocsByOwner,
    directRedirectionsByOwner,
    indirectRedirectionsByPipeline,
    heredocsByConsumer: new Map()
  }
  analysisStdinIndexCache.set(analysis, index)
  for (const heredoc of analysis.heredocs) {
    const consumer = findHeredocConsumer(analysis, heredoc)
    if (consumer) pushToMapArray(index.heredocsByConsumer, consumer.node, heredoc)
  }
  return index
}

function pipelineCommands(analysis: CommandAnalysis, pipelineId: string, source: number): ExecutableCommand[] {
  return getAnalysisIndex(analysis).commandsByPipeline.get(`${source}\0${pipelineId}`) ?? []
}

function isStatementPipeline(pipelineId: string): boolean {
  return pipelineId.includes(':statement:')
}

export function sharesPipeline(a: ExecutableCommand, b: ExecutableCommand): boolean {
  if (a.range.source !== b.range.source) return false
  const aPipelines = commandPipelines(a)
  const bPipelines = commandPipelines(b)
  const aReal = aPipelines.filter((id) => !isStatementPipeline(id))
  const bReal = bPipelines.filter((id) => !isStatementPipeline(id))
  if (aReal.length && bReal.length) return aReal.some((id) => bReal.includes(id))
  return aPipelines.some((id) => bPipelines.includes(id))
}

export function isStdinForwardingCat(command: CommandSemantics | undefined): boolean {
  if (
    !command ||
    command.executable !== 'cat' ||
    command.incomplete ||
    command.wrappers.some(({ executable }) => executable === 'xargs')
  )
    return false
  let afterDoubleDash = false
  for (const { value } of command.args) {
    if (value === undefined) return false
    if (!afterDoubleDash && value === '--') {
      afterDoubleDash = true
      continue
    }
    if (value === '-') continue
    if (!afterDoubleDash && value === '-u') continue
    return false
  }
  return true
}

function redirectsStdout(analysis: CommandAnalysis, node: ExecutableCommand): boolean {
  const direct = getAnalysisIndex(analysis).directRedirectionsByOwner.get(`${node.range.source}:${node.range.start}`)
  if (!direct?.length) return false
  const ordered = direct.length > 1 ? [...direct].sort((a, b) => a.range.start - b.range.start) : direct
  // Track which file descriptors still write to the downstream pipe across left-to-right redirections.
  const pipeFds = new Set<number>([1])
  for (const redirect of ordered) {
    if (redirect.operator === '&>' || redirect.operator === '&>>') {
      pipeFds.delete(1)
      pipeFds.delete(2)
      continue
    }
    if (!OUTPUT_FD_OPS.has(redirect.operator)) continue
    const fd = fdOf(redirect)
    if (redirect.operator === '>&') {
      const targetVal = redirect.target?.value
      if (targetVal === '-') {
        pipeFds.delete(fd)
      } else {
        const dup = targetVal?.match(/^(\d+)(-?)$/)
        const src = dup ? Number.parseInt(dup[1], 10) : undefined
        if (src !== undefined && pipeFds.has(src)) pipeFds.add(fd)
        else pipeFds.delete(fd)
        if (dup?.[2] === '-' && src !== undefined) pipeFds.delete(src)
      }
      continue
    }
    pipeFds.delete(fd)
  }
  return !pipeFds.has(1)
}

function followCatForwarding(
  analysis: CommandAnalysis,
  pipeline: readonly ExecutableCommand[],
  startIndex: number
): CommandSemantics | undefined {
  let index = startIndex
  while (index < pipeline.length) {
    const node = pipeline[index++]
    const command = interpretCommand(node)
    if (!command) return undefined
    if (!isStdinForwardingCat(command) || index === pipeline.length || redirectsStdout(analysis, node)) return command
  }
  return undefined
}

/** Follow only a known byte-preserving cat stage; other programs do not prove where the body goes. */
export function findHeredocConsumer(
  analysis: CommandAnalysis,
  heredoc: Pick<CommandHeredoc, 'owner' | 'ownerRange' | 'pipeline' | 'pipelines' | 'range'>,
  pipelineId = heredoc.pipelines?.find((id) => !isStatementPipeline(id)) ?? heredoc.pipeline
): CommandSemantics | undefined {
  const pipeline = pipelineCommands(analysis, pipelineId, heredoc.range.source)
  if (heredoc.owner !== undefined) {
    const index = pipeline.findIndex((node) => node.range.start === heredoc.owner)
    return index < 0 ? undefined : followCatForwarding(analysis, pipeline, index)
  }
  if (heredoc.ownerRange) {
    const owned = pipeline.filter((node) => withinRange(node.range, heredoc.ownerRange!))
    if (owned.length === 0) return undefined
    if (!owned.every((node) => !redirectsStdout(analysis, node) && isStdinForwardingCat(interpretCommand(node)))) {
      return followCatForwarding(analysis, owned, 0)
    }
    const nextIndex = pipeline.indexOf(owned.at(-1)!) + 1
    return nextIndex < pipeline.length ? followCatForwarding(analysis, pipeline, nextIndex) : undefined
  }
  return undefined
}

/** Whether `redirect` applies to `target` directly, via an enclosing compound node, or through byte-preserving `cat` stages. */
export function redirectionTargetsCommand(
  analysis: CommandAnalysis,
  redirect: CommandRedirection,
  target: ExecutableCommand
): boolean {
  const pipelineId = sharedPipeline(redirect, target)
  if (!pipelineId) return false
  if (redirect.owner !== undefined) return findHeredocConsumer(analysis, redirect, pipelineId)?.node === target
  if (redirect.ownerRange) {
    if (withinRange(target.range, redirect.ownerRange)) {
      if (target.pipeline === redirect.pipeline) return true
      return findHeredocConsumer(analysis, redirect, target.pipeline)?.node === target
    }
    const pipeline = pipelineCommands(analysis, pipelineId, redirect.range.source)
    const owned = pipeline.filter((node) => withinRange(node.range, redirect.ownerRange!))
    if (
      owned.length === 0 ||
      !owned.every((node) => !redirectsStdout(analysis, node) && isStdinForwardingCat(interpretCommand(node)))
    )
      return false
    const nextIndex = pipeline.indexOf(owned.at(-1)!) + 1
    return nextIndex < pipeline.length && followCatForwarding(analysis, pipeline, nextIndex)?.node === target
  }
  return true
}

type StdinSource =
  | { kind: 'heredoc'; heredoc: CommandHeredoc }
  | { kind: 'herestring'; redirect: CommandRedirection }
  | { kind: 'other'; redirect: CommandRedirection }

const OUTPUT_FD_OPS = new Set(['>', '>>', '>|', '&>', '&>>', '>&'])
const fdOf = (e: { descriptor?: number; operator?: string; raw: string }) =>
  e.descriptor ?? Number(/^\s*(\d+)[<>]/.exec(e.raw)?.[1] ?? (e.operator && OUTPUT_FD_OPS.has(e.operator) ? 1 : 0))
const isDirect = (e: { owner?: number; range: CommandRange }, t: ExecutableCommand) =>
  e.range.source === t.range.source && e.owner !== undefined && e.owner === t.range.start

/** Replay redirections and heredocs in left-to-right shell order to resolve fd 0 for `target`. */
export function resolveCommandStdin(
  analysis: CommandAnalysis,
  target: ExecutableCommand,
  visited = new Set<ExecutableCommand>()
) {
  visited.add(target)
  const index = getAnalysisIndex(analysis)
  const ownerKey = `${target.range.source}:${target.range.start}`
  const events: Array<{ start: number; heredoc?: CommandHeredoc; redirect?: CommandRedirection }> = []
  for (const h of index.directHeredocsByOwner.get(ownerKey) ?? []) events.push({ start: h.range.start, heredoc: h })
  for (const r of index.directRedirectionsByOwner.get(ownerKey) ?? [])
    events.push({ start: r.range.start, redirect: r })
  events.sort((a, b) => a.start - b.start)

  const fds = new Map<number, StdinSource>()
  const inlineSources: Extract<StdinSource, { kind: 'heredoc' | 'herestring' }>[] = []
  let hasUnresolved = false
  let hasDirectFd0 = false
  const record = (fd: number, source: StdinSource) => {
    fds.set(fd, source)
    if (fd !== 0) return
    hasDirectFd0 = true
    if (source.kind === 'other' || (source.kind === 'herestring' && source.redirect.target?.value === undefined))
      hasUnresolved = true
  }

  for (const event of events) {
    if (event.heredoc) {
      record(event.heredoc.descriptor ?? 0, { kind: 'heredoc', heredoc: event.heredoc })
      continue
    }
    const r = event.redirect!
    const fd = fdOf(r)
    if (OUTPUT_FD_OPS.has(r.operator) && fd !== 0) continue
    if (r.operator === '<<<') record(fd, { kind: 'herestring', redirect: r })
    else if (r.operator === '<&') {
      const targetVal = r.target?.value
      if (targetVal === '-') {
        if (fd === 0) hasDirectFd0 = true
        fds.delete(fd)
      } else {
        const dup = targetVal?.match(/^(\d+)(-?)$/)
        const src = dup ? Number.parseInt(dup[1], 10) : undefined
        record(fd, (src !== undefined ? fds.get(src) : undefined) ?? { kind: 'other', redirect: r })
        if (dup?.[2] === '-' && src !== undefined) fds.delete(src)
      }
    } else record(fd, { kind: 'other', redirect: r })
  }
  if (hasDirectFd0) {
    const finalFd0 = fds.get(0)
    if (finalFd0 && finalFd0.kind !== 'other') inlineSources.push(finalFd0)
    return { inlineSources, hasUnresolved, direct: true }
  }

  const forward = (e: { owner?: number; range: CommandRange }, pid: string | undefined, unowned: () => void) => {
    const pipeline = pid ? pipelineCommands(analysis, pid, e.range.source) : []
    const producer = e.owner !== undefined ? pipeline.find((n) => n.range.start === e.owner) : undefined
    if (producer && producer !== target) {
      if (!redirectsStdout(analysis, producer) && !visited.has(producer)) {
        const sub = resolveCommandStdin(analysis, producer, visited)
        inlineSources.push(...sub.inlineSources)
        if (sub.hasUnresolved) hasUnresolved = true
      }
    } else unowned()
  }
  for (const h of index.heredocsByConsumer.get(target) ?? []) {
    if (!isDirect(h, target)) {
      forward(h, h.pipelines?.find((id) => !isStatementPipeline(id)) ?? h.pipeline, () => {
        if ((h.descriptor ?? 0) === 0) inlineSources.push({ kind: 'heredoc', heredoc: h })
      })
    }
  }
  const seenRedirections = new Set<CommandRedirection>()
  for (const pid of commandPipelines(target)) {
    for (const r of index.indirectRedirectionsByPipeline.get(`${target.range.source}\0${pid}`) ?? []) {
      if (seenRedirections.has(r)) continue
      seenRedirections.add(r)
      if (!isDirect(r, target) && redirectionTargetsCommand(analysis, r, target)) {
        forward(r, sharedPipeline(r, target), () => {
          if (fdOf(r) !== 0) return
          if (r.operator === '<<<') {
            inlineSources.push({ kind: 'herestring', redirect: r })
            if (r.target?.value === undefined) hasUnresolved = true
          } else hasUnresolved = true
        })
      }
    }
  }
  return { inlineSources, hasUnresolved, direct: false }
}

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
  const shells = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']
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
  if (shells.includes(executable)) {
    scriptIndex = args.findIndex(({ value }) => value !== undefined && /^-[a-z]*c[a-z]*$/.test(value)) + 1
    if (scriptIndex > 0) language = 'bash'
  } else if (['powershell', 'pwsh'].includes(executable)) {
    scriptIndex =
      args.findIndex(({ value }) =>
        ['-command', '-c', '-encodedcommand', '-enc', '-ec'].includes(value?.toLowerCase() ?? '')
      ) + 1
    language = 'powershell'
  } else if (
    ['node', 'nodejs', 'python', 'python3', 'py', 'ruby', 'perl', 'osascript', 'deno', 'bun'].includes(executable)
  ) {
    const codeOptions = ['-c', '-e', '--eval', '-p', '--print']
    scriptIndex = args.findIndex(({ value }) => codeOptions.includes(value ?? '')) + 1
    const evalWord = args.find(({ value }) => value !== undefined && /^--(?:eval|print)=/.test(value))
    if (!scriptIndex && evalWord)
      result.inline = { language, code: evalWord.value!.replace(/^[^=]*=/, ''), word: evalWord }
    // Short-option grammar differs per interpreter, so `-c'code'` or `-pe` is not decoded.
    if (args.some(({ value }) => value !== undefined && !codeOptions.includes(value) && /^-[A-Za-z]*[cep]/.test(value)))
      result.incomplete = true
  } else if (executable === 'fish') {
    scriptIndex = args.findIndex(({ value }) => value === '-c' || value === '--command') + 1
    result.incomplete = true
  } else if (executable === 'cmd') {
    scriptIndex = args.findIndex(({ value }) => ['/c', '/k'].includes(value?.toLowerCase() ?? '')) + 1
    language = 'cmd'
  }
  if (scriptIndex > 0) {
    const word = args[scriptIndex]
    if (!word) result.incomplete = true
    else {
      let code = word.value
      if (
        language === 'powershell' &&
        ['-encodedcommand', '-enc', '-ec'].includes(args[scriptIndex - 1].value?.toLowerCase() ?? '') &&
        code !== undefined
      ) {
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(code)) result.incomplete = true
        else code = Buffer.from(code, 'base64').toString('utf16le')
      }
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

function commandPipelines(node: { pipeline: string; pipelines?: readonly string[] }): readonly string[] {
  return node.pipelines?.length ? node.pipelines : [node.pipeline]
}

function inPipeline(node: ExecutableCommand, pipelineId: string): boolean {
  return commandPipelines(node).includes(pipelineId)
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

function pipelineCommands(analysis: CommandAnalysis, pipelineId: string, source: number): ExecutableCommand[] {
  return analysis.commands.filter((node) => node.range.source === source && inPipeline(node, pipelineId))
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

function followCatForwarding(pipeline: readonly ExecutableCommand[], startIndex: number): CommandSemantics | undefined {
  let index = startIndex
  while (index < pipeline.length) {
    const command = interpretCommand(pipeline[index++])
    if (!command) return undefined
    if (!isStdinForwardingCat(command) || index === pipeline.length) return command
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
    return index < 0 ? undefined : followCatForwarding(pipeline, index)
  }
  if (heredoc.ownerRange) {
    const owned = pipeline.filter((node) => withinRange(node.range, heredoc.ownerRange!))
    if (owned.length === 0) return undefined
    if (!owned.every((node) => isStdinForwardingCat(interpretCommand(node)))) {
      return followCatForwarding(owned, 0)
    }
    const nextIndex = pipeline.indexOf(owned.at(-1)!) + 1
    return nextIndex < pipeline.length ? followCatForwarding(pipeline, nextIndex) : undefined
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
    if (owned.length === 0 || !owned.every((node) => isStdinForwardingCat(interpretCommand(node)))) return false
    const nextIndex = pipeline.indexOf(owned.at(-1)!) + 1
    return nextIndex < pipeline.length && followCatForwarding(pipeline, nextIndex)?.node === target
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
export function resolveCommandStdin(analysis: CommandAnalysis, target: ExecutableCommand, visited = new Set<number>()) {
  visited.add(target.id)
  const events: Array<{ start: number; heredoc?: CommandHeredoc; redirect?: CommandRedirection }> = []
  for (const h of analysis.heredocs) if (isDirect(h, target)) events.push({ start: h.range.start, heredoc: h })
  for (const r of analysis.redirections) if (isDirect(r, target)) events.push({ start: r.range.start, redirect: r })
  events.sort((a, b) => a.start - b.start)

  const fds = new Map<number, StdinSource>()
  const inlineSources: Extract<StdinSource, { kind: 'heredoc' | 'herestring' }>[] = []
  let hasUnresolved = false
  let hasDirectFd0 = false
  const record = (fd: number, source: StdinSource) => {
    fds.set(fd, source)
    if (fd !== 0) return
    hasDirectFd0 = true
    if (source.kind !== 'other') inlineSources.push(source)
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
  if (hasDirectFd0) return { inlineSources, hasUnresolved, direct: true }

  const forward = (e: { owner?: number; range: CommandRange }, pid: string | undefined, unowned: () => void) => {
    const pipeline = pid ? pipelineCommands(analysis, pid, e.range.source) : []
    const producer = e.owner !== undefined ? pipeline.find((n) => n.range.start === e.owner) : undefined
    if (producer && producer !== target) {
      if (!visited.has(producer.id)) {
        const sub = resolveCommandStdin(analysis, producer, visited)
        inlineSources.push(...sub.inlineSources)
        if (sub.hasUnresolved) hasUnresolved = true
      }
    } else unowned()
  }
  for (const h of analysis.heredocs)
    if (
      !isDirect(h, target) &&
      h.range.source === target.range.source &&
      findHeredocConsumer(analysis, h)?.node === target
    )
      forward(h, h.pipelines?.find((id) => !isStatementPipeline(id)) ?? h.pipeline, () => {
        if ((h.descriptor ?? 0) === 0) inlineSources.push({ kind: 'heredoc', heredoc: h })
      })
  for (const r of analysis.redirections)
    if (!isDirect(r, target) && !OUTPUT_FD_OPS.has(r.operator) && redirectionTargetsCommand(analysis, r, target))
      forward(r, sharedPipeline(r, target), () => {
        if (fdOf(r) !== 0) return
        if (r.operator === '<<<') {
          inlineSources.push({ kind: 'herestring', redirect: r })
          if (r.target?.value === undefined) hasUnresolved = true
        } else hasUnresolved = true
      })
  return { inlineSources, hasUnresolved, direct: false }
}

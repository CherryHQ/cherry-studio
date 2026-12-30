/**
 * Finds a move or rename that could touch a file outside the workspace.
 *
 * Paths are judged by where they lead, not by how they are written. Whatever cannot be resolved
 * without running the command counts as outside, so the caller asks. `outsideWorkspaceOverwrite.ts` follows
 * the shell and its paths with the same functions.
 */
import { existsSync } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { isWin } from '@main/core/platform'
import { isSameOrInside } from '@main/utils/file'

import type {
  CommandAnalysis,
  CommandBlock,
  CommandDialect,
  CommandRange,
  CommandRedirection,
  CommandVariable,
  CommandWord
} from './commandParser'
import { type CommandSemantics, sharesPipeline } from './commandSemantics'

export interface MoveScope {
  /** Directory the shell starts in. */
  cwd?: string
  /** Root that moves may stay in; defaults to `cwd`. */
  workspacePath?: string
}

/**
 * Stands for text only known at run time, such as a glob match. It holds no path separator, and where it
 * starts a name it is neither empty nor a dot segment.
 */
export const ANY = '\uE000'
/** A name that `mktemp` has just made up, so nothing else has it. */
const FRESH = '\uE001'
/** A path that a command such as `find` lists, somewhere below the directory it follows. */
export const LISTED = '\uE002'
/** Every kind of text without a path separator. */
const ANY_TEXT = ['', '.', '..', ANY]
const MAX_VALUES = 1024
const MAX_VARIABLE_DEPTH = 8
export const MAX_PATH_STEPS = 20_000

const MOVE_COMMANDS = new Set([
  ...['mv', 'gmv', 'move-item', 'rename-item', 'trash', 'trash-put'],
  ...['rename', 'prename', 'perl-rename', 'file-rename', 'mmv']
])
const CHANGE_DIRECTORY = new Set(['cd', 'chdir', 'sl', 'set-location', 'pushd', 'push-location'])
const RESTORE_DIRECTORY = new Set(['popd', 'pop-location'])
const VARIABLE_WRITERS = new Set([
  ...['read', 'mapfile', 'readarray', 'getopts', 'unset', 'printf'],
  ...['set-variable', 'sv', 'new-variable', 'nv', 'clear-variable', 'clv', 'remove-variable', 'rv']
])
const FILE_LISTERS = new Set(['find', 'fd', 'fdfind', 'ls', 'dir', 'gci', 'get-childitem', 'gi', 'get-item'])
/** With an option, these print the names of the files that contain a text. */
const TEXT_SEARCHES = new Set(['grep', 'egrep', 'fgrep', 'rg'])
const LIST_FILTERS = new Set([
  ...['sort', 'head', 'tail', 'uniq', 'grep'],
  ...['?', 'where', 'where-object', 'sort-object', 'select', 'select-object']
])
const LOOPS = new Set([
  ...['for_statement', 'c_style_for_statement', 'while_statement', 'do_statement', 'foreach_statement'],
  'script_block'
])
const FUNCTIONS = new Set(['function_definition', 'function_statement'])
// `background` and `pipeline` are absent: zsh runs parts of both in the current shell.
const SUBSHELLS = new Set(['subshell', 'command_substitution', 'process_substitution'])
/** Two commands in the same one of these need not both run. */
const BRANCHES = new Set(['if_statement', 'case_statement', 'switch_statement', 'try_statement', 'trap_statement'])

/** Undefined means the text cannot be known without running the command. */
export type Texts = string[] | undefined
/** A command or an assignment with its position in the script. */
type Placed = { range: CommandRange; blocks?: readonly CommandBlock[] }

export const nameOf = ({ executable }: CommandSemantics) => executable.toLowerCase()
const isBlock = (types: ReadonlySet<string>) => (block: CommandBlock) => types.has(block.type)
const isIn = (use: Placed, block: CommandBlock) =>
  use.blocks?.some(({ type, start }) => type === block.type && start === block.start) ?? false
/** The blocks entered since the innermost subshell, which keeps its own directory. */
const localBlocks = ({ blocks = [] }: Placed) => blocks.slice(blocks.findLastIndex(isBlock(SUBSHELLS)) + 1)
const contains = (outer: CommandRange, inner: CommandRange) => outer.start <= inner.start && inner.end <= outer.end
const replaceGlobs = (text: string) => text.replace(/[*?]|\[[^\]/]*\]/g, ANY)

function union(left: Texts, right: Texts): Texts {
  return left && right && [...new Set([...left, ...right])]
}

/** Whether `git mv` only prints what it would move. A word that is not certain could turn that off again. */
function isGitPreview({ wrappers, node }: CommandSemantics, words: readonly CommandWord[]): boolean {
  if (wrappers.length || node.pipeline.includes(':exec:')) return false
  // Another `mv` means that the first one was the value of a Git option.
  if (
    words.some(
      ({ raw, value }) => value === undefined || value === 'mv' || value.startsWith('--no') || raw.startsWith('@')
    )
  )
    return false
  const previews = (value: string) =>
    /^-[fkv]*n[fknv]*$/.test(value) || (value.startsWith('--d') && '--dry-run'.startsWith(value))
  // Git reads a word as a file name after `--` and similar markers, so any other option ends the search.
  const end = words.findIndex(
    ({ value = '' }) =>
      value.startsWith('-') && !previews(value) && !/^(?:-[fkv]+|--(?:force|sparse|verbose))$/.test(value)
  )
  return words.slice(0, end < 0 ? undefined : end).some(({ value = '' }) => previews(value))
}

/** The words of a move that can name files, or undefined when the command moves nothing. */
function moveOperands(command: CommandSemantics): CommandWord[] | undefined {
  const { args } = command
  const name = nameOf(command)
  if (MOVE_COMMANDS.has(name)) return args
  if (name === 'git' && command.subcommands[0] === 'mv') {
    const words = args.slice(args.findIndex(({ value }) => value === 'mv') + 1)
    return isGitPreview(command, words) ? undefined : words
  }
  if (name === 'gio' && args[0]?.value === 'trash') return args.slice(1)
  if (name === 'rsync' && (command.options.has('--remove-source-files') || command.options.has('--remove-sent-files')))
    return args
  if (name === 'robocopy' && args.some(({ value }) => /^\/move?$/i.test(value ?? '')))
    return args.filter(({ value }) => !/^\/[a-z]+(?::.*)?$/i.test(value ?? ''))
  return undefined
}

/** Whether the decision for this command depends on the file system and must not be reused. */
export function movesFiles(command: CommandSemantics): boolean {
  return moveOperands(command) !== undefined
}

/** Convert shell path syntax to a host path; undefined when its location is ambiguous. */
export function toHostPath(text: string, dialect: CommandDialect): string | undefined {
  if (!text || /^~(?=[\\/]|$)/.test(text) || /^[a-z][\w+.-]*:\/\//i.test(text)) return undefined
  if (dialect === 'powershell') {
    // Anything before a colon except a rooted drive is a drive-relative or provider path.
    if (/^[^\\/]*:/.test(text) && !(isWin && /^[a-z]:[\\/]/i.test(text))) return undefined
    return isWin ? text : text.replace(/\\/g, '/')
  }
  if (!isWin) return /^[a-z]:[\\/]/i.test(text) ? undefined : text
  if (/^[a-z]:(?![\\/])/i.test(text)) return undefined
  const drive = /^\/([a-z])(?=\/|$)/i.exec(text)
  if (drive) return `${drive[1]}:\\${text.slice(3)}`
  if (/^\/tmp(?=\/|$)/.test(text)) return application.getPath('sys.temp.shared') + text.slice(4)
  // Other rooted paths are Git Bash mounts.
  return /^\/(?!\/)/.test(text) ? undefined : text
}

/** What a command may do at the places its paths lead to. */
export interface PathRule {
  accepts: (location: string) => boolean | Promise<boolean>
  /** Whether everything below `directory` is accepted, so that its plain files need no check of their own. */
  acceptsAll: (directory: string) => boolean
  /** Judge a link that ends the path by its own location, because the command replaces it. */
  keepsLink?: boolean
}

/** Follow a host path component by component; `..` after a symlink is ambiguous and counts as outside. */
export async function followPath(
  absolute: string,
  root: string | undefined,
  budget: { steps: number },
  { accepts, acceptsAll, keepsLink }: PathRule
): Promise<boolean> {
  const walk = async (start: string, components: readonly string[], linked: boolean): Promise<boolean> => {
    let directory = start
    let followedLink = linked
    for (const [index, component] of components.entries()) {
      if (component === '' || component === '.') continue
      if (--budget.steps < 0) return false
      if (component === '..') {
        if (followedLink) return false
        directory = path.dirname(directory)
        continue
      }
      if (component.includes(LISTED)) {
        // The listed file itself can be a link, which writing would follow.
        return acceptsAll(directory) && index === components.length - 1 && (keepsLink || component !== LISTED)
      }
      if (component.includes(ANY)) {
        const rest = components.slice(index + 1)
        const literals = component.toLowerCase().split(ANY)
        // Older shells also match `..` with a leading-dot pattern.
        if (component.startsWith('.') && matchesInOrder('..', literals)) return false
        const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) =>
          error.code === 'ENOENT' ? [] : undefined
        )
        if (!entries) return false
        for (const entry of entries) {
          if (!matchesInOrder(entry.name.toLowerCase(), literals)) continue
          const visits = rest.some((part) => part !== '') ? entry.isDirectory() : !acceptsAll(directory)
          if ((entry.isSymbolicLink() || visits) && !(await walk(directory, [entry.name, ...rest], followedLink)))
            return false
        }
        // The name may also be new, so keep following it as a missing entry.
        directory = path.join(directory, component)
        continue
      }
      directory = path.join(directory, component)
      const entry = await lstat(directory).catch((error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' ? 'missing' : undefined
      )
      if (!entry) return false
      if (entry === 'missing' || !entry.isSymbolicLink()) continue
      if (keepsLink && index === components.length - 1) continue
      const target = await realpath(directory).catch(() => undefined)
      if (!target) return false
      directory = target
      followedLink = true
    }
    return accepts(directory)
  }
  // The canonical root holds no symlinks, so paths written through it need no walk from the top.
  const prefix = root && absolute.startsWith(root + path.sep) ? root : path.parse(absolute).root
  return walk(prefix, absolute.slice(prefix.length).split(isWin ? /[\\/]/ : '/'), false)
}

/** Match text around `ANY` without backtracking. */
function matchesInOrder(name: string, literals: readonly string[]): boolean {
  const last = literals.length - 1
  if (!name.startsWith(literals[0]) || !name.endsWith(literals[last])) return false
  let position = literals[0].length
  for (const literal of literals.slice(1, last)) {
    const found = name.indexOf(literal, position)
    if (found < 0) return false
    position = found + literal.length
  }
  return position + literals[last].length <= name.length
}

/** Expand a Bash word that the parser left undecoded. */
function expandBash(raw: string, lookup: (name: string) => Texts): Texts {
  let results = ['']
  let quoted = false
  let index = 0
  const append = (values: readonly string[]) => {
    results = results.flatMap((text) => values.map((value) => text + value))
    return results.length <= MAX_VALUES
  }
  const tilde = /^~[^/]*/.exec(raw)?.[0]
  if (tilde) {
    const home = tilde === '~' ? lookup('HOME') : undefined
    if (!home || !append(home)) return undefined
    index = 1
  }
  while (index < raw.length) {
    const char = raw[index]
    const rest = raw.slice(index)
    if (char === '"') {
      quoted = !quoted
      index++
    } else if (char === "'" && !quoted) {
      const end = raw.indexOf("'", index + 1)
      if (end < 0) return undefined
      append([raw.slice(index + 1, end)])
      index = end + 1
    } else if (char === '\\') {
      const next = raw[index + 1] ?? ''
      append([next === '\n' ? '' : quoted && !'$`"\\'.includes(next) ? `\\${next}` : next])
      index += 2
    } else if (char === '$' || char === '`') {
      const expansion = expandBashExpression(rest, lookup)
      if (!expansion) return undefined
      let { values } = expansion
      if (!quoted) {
        // Unquoted values are split into words and matched as patterns.
        if (values.some((value) => /\s/.test(value))) return undefined
        values = values.map(replaceGlobs)
      }
      if (!append(values)) return undefined
      index += expansion.length
    } else if (!quoted && (char === '*' || char === '?' || /^\[[^\]/]*\]/.test(rest))) {
      append([ANY])
      index += char === '[' ? rest.indexOf(']') + 1 : 1
    } else if (!quoted && char === '{') {
      const body = /^\{([^{}/\\'"$`]*)\}/.exec(rest)?.[1]
      if (body === undefined) return undefined
      if (body.includes(',')) {
        if (!append(body.split(',').map(replaceGlobs))) return undefined
      } else if (/^(?:-?\d+\.\.-?\d+|[a-z]\.\.[a-z]|[A-Z]\.\.[A-Z])(?:\.\.-?\d+)?$/.test(body)) append([ANY])
      else if (body.includes('..')) return undefined
      else append([`{${body}}`])
      index += body.length + 2
    } else if (!quoted && '()<>|&;'.includes(char)) {
      return undefined
    } else {
      append([char])
      index++
    }
  }
  return results
}

const WORD = /("[^"()`]*"|'[^'()]*'|[^\s"'()`;|&<>-][^\s"'()`;|&<>]*)/.source
const BASENAME = new RegExp(`^\\$\\(\\s*basename\\s+(?:--\\s+)?${WORD}(\\s+[^()\`;|&<>\\n]*)?\\)`)
const DIRNAME = new RegExp(`^\\$\\(\\s*dirname\\s+(?:--\\s+)?${WORD}\\s*\\)`)
const MKTEMP = new RegExp(`^\\$\\(\\s*mktemp(?:\\s+-[dqu]+)*(?:\\s+-t\\s+[\\w.-]+|\\s+${WORD})?\\s*\\)`)
/** Commands that print a name without a separator that is neither empty nor a dot segment. */
const GENERATED_NAMES = [
  /^\$\(\s*(?:seq(?:\s+\d+){1,3}|whoami|hostname|uname(?:\s+-[smr])?|git\s+rev-parse(?:\s+--short)?\s+HEAD)\s*\)/,
  // At least one field of the date prints a digit or letter.
  /^\$\(\s*date(?:\s+-u)?\s+(["']?)\+(?=[^"')]*%[YmdHMSsjFT])(?:[\w.: +-]|%[YmdHMSsNjFTyuVab])*\1\s*\)/
]

/** Expand the `$…` or backtick expression at the start of `text`. */
function expandBashExpression(
  text: string,
  lookup: (name: string) => Texts
): { values: string[]; length: number } | undefined {
  const plain = /^\$(?:([a-z_]\w*|\d)|\{(\w+)\})/i.exec(text)
  if (plain) {
    const values = lookup(plain[1] ?? plain[2])
    return values && { values, length: plain[0].length }
  }
  // Process IDs, exit codes and argument counts are numbers.
  const number = /^\$(?:[$!?#]|\{[$!?#]\})/.exec(text)
  if (number) return { values: [ANY], length: number[0].length }
  const fallback = /^\$\{(\w+):-([\w ./:@+-]*)\}/.exec(text)
  if (fallback) {
    const values = lookup(fallback[1])?.map((value) => value || fallback[2])
    return values && { values, length: fallback[0].length }
  }
  const workingDirectory = /^(?:\$\(\s*pwd\s*\)|`\s*pwd\s*`)/.exec(text)
  if (workingDirectory) {
    const values = lookup('PWD')
    return values && { values, length: workingDirectory[0].length }
  }
  const arithmetic = /^\$\(\([^()`]*\)\)/.exec(text)
  if (arithmetic) return { values: [ANY], length: arithmetic[0].length }
  const name = GENERATED_NAMES.find((pattern) => pattern.test(text))?.exec(text)
  if (name) return { values: [ANY], length: name[0].length }
  const temporary = MKTEMP.exec(text)
  if (temporary) {
    const template = temporary[1]
      ? expandBash(temporary[1], lookup)
      : lookup('TMPDIR')?.map((name) => (name || '/tmp') + '/')
    return template && { values: template.map((value) => directoryName(value) + FRESH), length: temporary[0].length }
  }
  const parent = DIRNAME.exec(text)
  if (parent) {
    const values = expandBash(parent[1], lookup)
    if (!values || values.some((value) => value.includes(LISTED))) return undefined
    return { values: values.map((value) => path.posix.dirname(value)), length: parent[0].length }
  }
  const repository = /^\$\(\s*git\s+rev-parse\s+--show-toplevel\s*(?:2>\s*\/dev\/null\s*)?\)/.exec(text)
  if (repository) {
    const values = lookup('PWD')?.map(repositoryRoot)
    return values && { values, length: repository[0].length }
  }
  const basename = BASENAME.exec(text)
  if (basename) {
    const values = expandBash(basename[1], lookup)?.map(
      (value) => path.posix.basename(value).replaceAll(LISTED, ANY) || value.slice(0, 1)
    )
    const suffix = basename[2]?.trim() ?? ''
    if (!values || suffix.startsWith('-')) return undefined
    return { values: suffix ? [...values, ...ANY_TEXT] : values, length: basename[0].length }
  }
  const edited = /^\$\{(\w+)([%/^,#][^{}]*|:\d[\d:]*)\}/.exec(text)
  const edits = edited && lookup(edited[1])?.map((value) => editValue(value, edited[2]))
  if (!edited || !edits?.every((values) => values !== undefined)) return undefined
  return { values: [...new Set(edits.flat())], length: edited[0].length }
}

/** The top of the Git work tree that holds `directory`; empty, as Git prints nothing, without one. */
function repositoryRoot(directory: string): string {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    if (existsSync(path.join(current, '.git'))) return current
    if (current === path.dirname(current)) return ''
  }
}

const baseName = (value: string) => value.slice(value.lastIndexOf('/') + 1)
const directoryName = (value: string) => value.slice(0, value.lastIndexOf('/') + 1)

/** What `${name<operation>}` can produce from `value`; undefined when it could lead anywhere. */
function editValue(value: string, operation: string): string[] | undefined {
  const base = baseName(value)
  const directory = value.slice(0, value.length - base.length)
  if (operation === '##*/') return [base.replaceAll(LISTED, ANY)]
  // Only removing a literal suffix is certain to leave the directory part alone.
  if (directory && !/^%[^*?[/$`]*$/.test(operation)) return undefined
  // These cannot turn an ordinary name into a dot segment, though a removed suffix may be all of it.
  if (base && !base.startsWith('.')) {
    if (operation.startsWith('%')) return [directory, directory + (base.includes(LISTED) ? LISTED : ANY)]
    if (base.includes(LISTED)) return undefined
    if (/^(?:\^\^?|,,?)$/.test(operation)) return [ANY]
    const replacement = /^\/[/#%]?[^/]+\/([\w .-]+)$/.exec(operation)?.[1]
    if (replacement && /[^.]/.test(replacement)) return [value, ANY + replacement + ANY]
  }
  // Substitutions may also insert a separator.
  return /^\/|[$`]/.test(operation) && !/^\/[/#%]?[^/$`]*\/?$/.test(operation)
    ? undefined
    : ANY_TEXT.map((text) => directory + text)
}

/** Expand a PowerShell argument; its cmdlets resolve `~` and wildcards even inside quotes. */
function expandPowerShell({ raw, value }: CommandWord, lookup: (name: string) => Texts): Texts {
  // The grammar splits `a,"b c"` inside the quotes, so a word with a stray quote is not a whole argument.
  if (/^[@({[]/.test(raw) || !/^(?:"[^"]*"|'[^']*'|[^"']*)$/.test(raw)) return undefined
  let results = [value ?? raw.replace(/^"([\s\S]*)"$/, '$1')]
  if (value === undefined) {
    // Outside quotes, `$name.x` and `$name[0]` read a part of the value.
    if (/[`(]/.test(raw) || (!raw.startsWith('"') && /\$[\w:{}]+[.[]/.test(raw))) return undefined
    for (const [variable] of raw.matchAll(/\$(?:\{[\w:]+\}|(?:env:)?\w+)/gi)) {
      const values = lookup(variable.replace(/[${}]/g, '').toLowerCase())
      if (!values) return undefined
      results = results.flatMap((text) => values.map((replacement) => text.replace(variable, () => replacement)))
      if (results.length > MAX_VALUES) return undefined
    }
    if (results.some((text) => text.includes('$'))) return undefined
  } else if (raw === value && raw.includes(',')) return undefined
  const home = lookup('home')
  if (results.some((text) => /^~(?=[\\/]|$)/.test(text))) {
    if (!home) return undefined
    results = results.flatMap((text) => home.map((directory) => text.replace(/^~(?=[\\/]|$)/, () => directory)))
  }
  return results.map((text) => text.replace(/[*?]|\[[^\]\\/]*\]/g, ANY))
}

/** The value of a variable that the script does not set. */
function environmentVariable(name: string): Texts {
  if (['HOME', 'home', 'env:home', 'env:userprofile'].includes(name)) return [application.getPath('sys.home')]
  if (name === 'TMPDIR' || name === 'env:tmpdir') return [process.env.TMPDIR ?? '']
  if (isWin && ['TEMP', 'TMP', 'env:temp', 'env:tmp'].includes(name)) return [application.getPath('sys.temp')]
  return ['RANDOM', 'SECONDS', 'UID', 'PPID'].includes(name) ? [ANY] : undefined
}

interface ShellState {
  /** Directories the shell may be in. */
  directories: Texts
  /** Directories it is still in if the last change did not happen. */
  unchanged?: string[] | 'unknown'
  /** The last change succeeds whenever it runs. */
  succeeds: boolean
  /** Where the last change ran. */
  change?: Placed
  end: number
}

/** Whether `use` runs only after `earlier` succeeded; `gap` is the text since the last command between them. */
function isJoinedByAnd(earlier: Placed, use: Placed, gap: string): boolean {
  return (
    /^(?:[^;|&\n]|>&)*&&\s*(?:\w+=[^\s;|&]*\s*&&\s*|[({]\s*|for\s[^;\n]*[;\n]\s*do\s+)*$/.test(
      gap.replace(/\\\r?\n/g, ' ')
    ) && followsSuccess(earlier, use)
  )
}

/** Whether `earlier` is part of the left side of an `&&` that guards `use`. */
function followsSuccess(earlier: Placed, use: Placed): boolean {
  return (
    (use.blocks ?? []).some(
      ({ type, start, left = start }) => type === '&&' && left <= earlier.range.start && earlier.range.end <= start
    ) && (earlier.blocks ?? []).every((block) => block.type === '&&' || isIn(use, block))
  )
}

/** Whether reaching `use` implies that `earlier` ran in the same shell. */
function alwaysRunsBefore(earlier: Placed, use: Placed): boolean {
  return localBlocks(earlier).every((block) => !BRANCHES.has(block.type) && isIn(use, block))
}

/** A command, or the file that a redirection opens just before its command runs. */
export interface ShellStep extends Placed {
  command?: CommandSemantics
  redirect?: CommandRedirection
}
export interface ShellPlace {
  /** Directories the step may run in. */
  directories: Texts
  /** Texts a word can stand for where `use`, or else the step, is. */
  expand: (word: CommandWord, use?: Placed) => Texts
}

/** Visit the steps of a script in order, following the shell's directory, until `visit` returns a result. */
export async function followShell<T>(
  commands: readonly CommandSemantics[],
  analysis: CommandAnalysis,
  initial: Texts,
  visit: (step: ShellStep, place: ShellPlace) => Promise<T | undefined>
): Promise<T | undefined> {
  const { text: source, dialect = 'bash' } = analysis.sources[0]
  const variables = analysis.variables?.filter(({ range }) => range.source === 0) ?? []
  const directoryChanges = commands.filter((command) => CHANGE_DIRECTORY.has(nameOf(command)))
  const states = new Map<string, ShellState>([['', { directories: initial, succeeds: true, end: 0 }]])
  // These variables redirect `cd` itself.
  const redirectsChanges = /\b(?:CDPATH|OLDPWD)\b/.test(source)
  let visited: Texts = initial
  // Once files moved, a directory that exists now may be gone by the time `cd` runs.
  let relocated = false

  const stateOf = (subshells: readonly CommandBlock[]): ShellState => {
    const key = subshells.map(({ type, start: position }) => `${type}@${position}`).join('>')
    const known = states.get(key)
    if (known) return known
    const inherited = { ...stateOf(subshells.slice(0, -1)) }
    states.set(key, inherited)
    return inherited
  }

  const expand = (word: CommandWord, use: Placed, depth = 0): Texts => {
    if (/[\uE000-\uE00F]/.test(word.raw) || depth > MAX_VARIABLE_DEPTH) return undefined
    const lookup = (name: string) => lookupVariable(name, use, depth)
    const listed = substitutedList(word)
    if (listed) return listedPaths(listed, (item, place) => expand(item, place, depth + 1))
    if (dialect === 'powershell') return expandPowerShell(word, lookup)
    // A static word needs expansion only for an unquoted leading tilde.
    return word.value !== undefined && !word.raw.startsWith('~') ? [word.value] : expandBash(word.raw, lookup)
  }

  /** The commands of a `$(…)` that is the whole word and lists files. */
  const substitutedList = ({ raw, range }: CommandWord): CommandSemantics[] | undefined => {
    if (!/^"?(?:\$\(|`)/.test(raw)) return undefined
    const start = range.start + (raw.startsWith('"') ? 1 : 0)
    const inside = commands.filter(({ node }) => contains(range, node.range))
    const isPart = ({ node }: CommandSemantics) =>
      node.blocks?.some(({ type, start: position }) => type === 'command_substitution' && position === start) &&
      sharesPipeline(node, inside[0].node)
    const rest = source.slice(inside.at(-1)?.node.range.end, range.end)
    return inside.length && inside.every(isPart) && /^\s*(?:2>\s*\/dev\/null\s*)?[)`]"?$/.test(rest)
      ? listingOf(inside)
      : undefined
  }

  /** `find … | while read name`: the commands whose output fills the variable. */
  const readList = (name: string, use: Placed): CommandSemantics[] | undefined => {
    const [reader, ...others] = commands.filter(({ args }) => args.some(({ value }) => value === name))
    if (!reader || others.length || nameOf(reader) !== 'read') return undefined
    const loop = reader.node.blocks?.findLast(({ type }) => type === 'while_statement')
    const names = reader.args.filter(
      ({ value }, index) => value && !value.startsWith('-') && reader.args[index - 1]?.value !== '-d'
    )
    // Input from a file or here-document replaces the pipeline.
    const redirected =
      analysis.heredocs.length || analysis.redirections.some(({ operator }) => operator.startsWith('<'))
    return loop && isIn(use, loop) && names.length === 1 && !redirected
      ? listingOf(upstreamOf(reader, commands))
      : undefined
  }

  const lookupVariable = (name: string, use: Placed, depth: number): Texts => {
    // PowerShell variable names ignore case.
    const isName = (other?: string) => (dialect === 'powershell' ? other?.toLowerCase() : other) === name
    const bindings = variables.filter((variable) => isName(variable.name))
    const isWritten = ({ args }: CommandSemantics, writer: boolean) =>
      args.some(
        ({ value }, index) =>
          isName(value?.replace(/^\+/, '')) &&
          // PowerShell's `-OutVariable name` and its relatives.
          (writer ||
            (dialect === 'powershell' && /^-(?:[a-z]*var[a-z]*|[a-z]{1,2}v)$/i.test(args[index - 1]?.value ?? '')))
      )
    const readFrom = !bindings.length && readList(name, use)
    if (readFrom) return listedPaths(readFrom, (item, place) => expand(item, place, depth + 1))
    if (commands.some((command) => isWritten(command, VARIABLE_WRITERS.has(nameOf(command))))) return undefined
    if (!bindings.length) return ['PWD', 'pwd'].includes(name) ? visited : environmentVariable(name)
    const loop = bindings.filter((binding) => binding.loop && contains(binding.range, use.range)).at(-1)
    if (!loop && !bindings.some((binding) => isAlwaysSet(binding, use, source))) return undefined
    const reachable = loop ? bindings.filter((binding) => contains(loop.range, binding.range)) : bindings
    const values: string[] = []
    for (const binding of reachable) {
      if (!binding.values || (binding.loop && !binding.values.length)) return undefined
      if (!binding.values.length) values.push('')
      for (const word of binding.values) {
        const texts = expand(word, binding, depth + 1)
        if (!texts || values.length + texts.length > MAX_VALUES) return undefined
        values.push(...texts)
      }
    }
    return [...new Set(values)]
  }

  const redirects = analysis.redirections.filter(({ range }) => range.source === 0)
  const steps: ShellStep[] = [
    ...redirects.map((redirect) => {
      const start = redirect.opensAt ?? redirect.range.start
      return { redirect, range: { start, end: start, source: 0 }, blocks: redirect.blocks }
    }),
    ...commands.map((command) => ({ command, range: command.node.range, blocks: command.node.blocks }))
  ]
  for (const step of steps.sort((left, right) => left.range.start - right.range.start)) {
    const { command } = step
    const subshells = step.blocks?.filter(isBlock(SUBSHELLS)) ?? []
    const state = stateOf(subshells)
    const { change } = state
    const happened = change !== undefined && state.succeeds && alwaysRunsBefore(change, step)
    const tookEffect =
      change !== undefined && (happened || isJoinedByAnd(change, step, source.slice(state.end, step.range.start)))
    if (change && state.unchanged && !command?.node.pipeline.includes(':exec:')) {
      if (!tookEffect) {
        state.directories = union(state.directories, state.unchanged === 'unknown' ? undefined : state.unchanged)
        state.unchanged = undefined
      } else if (happened && !localBlocks(change).length) state.unchanged = undefined
    }

    const directories = repeatsChange(step, directoryChanges) ? undefined : state.directories
    const result = await visit(step, { directories, expand: (word, use = step) => expand(word, use) })
    if (result !== undefined) return result
    if (!command) continue
    const name = nameOf(command)
    relocated ||= movesFiles(command) || ['rm', 'rmdir', 'ri', 'del', 'remove-item'].includes(name)

    if (CHANGE_DIRECTORY.has(name) || RESTORE_DIRECTORY.has(name)) {
      const repeats = localBlocks(step).some((block) => LOOPS.has(block.type) || FUNCTIONS.has(block.type))
      const next =
        repeats || redirectsChanges || (!tookEffect && command.args.some(({ value }) => value === '-'))
          ? undefined
          : await changedDirectories(command, state.directories, visited, (word) => expand(word, step), dialect)
      const previous = state.unchanged === 'unknown' ? undefined : union(state.directories, state.unchanged ?? [])
      state.unchanged = previous ?? 'unknown'
      state.succeeds = !relocated && (await allDirectories(next))
      state.change = step
      state.directories = next
      visited = union(visited, next)
    }
    for (let depth = subshells.length; depth >= 0; depth--) {
      const enclosing = stateOf(subshells.slice(0, depth))
      enclosing.end = Math.max(enclosing.end, step.range.end)
    }
  }
  return undefined
}

/** Whether every path that `texts` can name from `directories` passes; a path that is not known does not. */
export async function everyPath(
  texts: Texts,
  directories: Texts,
  dialect: CommandDialect,
  passes: (absolute: string) => Promise<boolean>
): Promise<boolean> {
  for (const text of texts ?? ['']) {
    const target = toHostPath(text, dialect)
    if (!target) return false
    const bases = path.isAbsolute(target)
      ? ['']
      : directories && (await Promise.all(directories.map(async (name) => (await physical(name)) + path.sep)))
    if (!bases) return false
    for (const base of bases) if (!(await passes(base + target))) return false
  }
  return true
}

/** The first command that could move or rename something outside the workspace. */
export async function findOutsideWorkspaceMove(
  allCommands: readonly CommandSemantics[],
  analysis: CommandAnalysis,
  { cwd, workspacePath = cwd }: MoveScope
): Promise<CommandSemantics | undefined> {
  // Nested shell code already asks through the inline-interpreter rule.
  const commands = allCommands.filter(({ node }) => node.range.source === 0)
  const firstMove = commands.find(movesFiles)
  if (!firstMove) return undefined
  const canonical = async (directory?: string) => directory && realpath(directory).catch(() => undefined)
  const [root, start] = await Promise.all([canonical(workspacePath), canonical(cwd)])
  if (!root || !start || commands.some(createsLink)) return firstMove
  // The shell may know its directory by a name that goes through a symlink.
  const initial = [...new Set([start, path.resolve(cwd!)])]
  const { dialect } = firstMove.node
  const budget = { steps: MAX_PATH_STEPS }
  const isInside = (location: string) => isSameOrInside(location, root)
  const staysInside = (absolute: string) =>
    followPath(absolute, root, budget, { accepts: isInside, acceptsAll: isInside })

  return followShell(commands, analysis, initial, async ({ command }, { directories: current, expand }) => {
    const operands = command && moveOperands(command)
    if (!operands) return undefined
    const directories = gitDirectories(command, current, dialect)
    const suppliers = fileSuppliers(command, commands)
    if (!suppliers || changesOwnDirectory(command)) return command
    const moved = operandTexts(command, operands, expand)
    for (const text of [...moved, ...suppliers.flatMap((supplier) => suppliedFrom(supplier, expand))])
      if (!(await everyPath(text, directories, dialect, staysInside))) return command
    return undefined
  })
}

/** `git -C` runs the move from another directory. */
export function gitDirectories(command: CommandSemantics, current: Texts, dialect: CommandDialect): Texts {
  const option = command.gitGlobalOptions.get('-C')
  if (typeof option !== 'string') return current
  const target = toHostPath(option, dialect)
  if (!target) return undefined
  return path.isAbsolute(target) ? [target] : current?.map((directory) => directory + path.sep + target)
}

/** Expanded texts of the words that can name a file; an option contributes only its attached value. */
function operandTexts(
  command: CommandSemantics,
  words: readonly CommandWord[],
  expand: (word: CommandWord) => Texts
): Texts[] {
  const powershell = command.node.dialect === 'powershell'
  const texts: Texts[] = []
  let literal = false
  for (const word of words) {
    if (!literal && word.value === '--') {
      literal = true
      continue
    }
    // `Rename-Item -NewName { … }` cannot leave the item's own directory.
    if (powershell && nameOf(command) === 'rename-item' && word.raw.startsWith('{')) continue
    if (powershell && word.value !== undefined && !word.quoted && /^-[a-z]/i.test(word.value)) continue
    if (powershell && /^\$(?:true|false|null)$/i.test(word.raw)) continue
    const values = expand(word)
    texts.push(
      values?.flatMap((text) => {
        // An empty operand names no file.
        if (!text) return []
        if (nameOf(command) === 'rsync' && text.includes(':')) return ['']
        if (literal || powershell || !text.startsWith('-')) return [text]
        return /^(?:--[\w-]+=|-[a-zA-Z]*?t)(.+)$/s.exec(text)?.[1] ?? []
      })
    )
  }
  return texts
}

/** Commands before `command` in its pipeline. */
const upstreamOf = ({ node }: CommandSemantics, commands: readonly CommandSemantics[]) =>
  commands.filter(
    (other) =>
      other.node.range.end <= node.range.start &&
      !other.node.pipeline.includes(':exec:') &&
      sharesPipeline(other.node, node)
  )

/** The commands of a pipeline that prints the paths of files; undefined when it can print anything else. */
function listingOf([supplier, ...filters]: readonly CommandSemantics[]): CommandSemantics[] | undefined {
  if (!supplier || !listsFiles(supplier) || !filters.every((other) => LIST_FILTERS.has(nameOf(other)))) return undefined
  // These options follow links or print text of the caller's choosing.
  const opaque = TEXT_SEARCHES.has(nameOf(supplier))
    ? /^-(?:[a-zA-Z]*[LR]|-follow|-dereference)/
    : /^-(?:L|H|-?follow|FollowSymlink|printf|files0-from)/i
  return supplier.args.some(({ value }) => opaque.test(value ?? '')) ? undefined : [supplier]
}

/** Commands whose output names the files that `command` handles; undefined when their source is unknown. */
export function fileSuppliers(
  command: CommandSemantics,
  commands: readonly CommandSemantics[]
): CommandSemantics[] | undefined {
  const { node } = command
  const parentPipeline = /^(.*):exec:\d+$/.exec(node.pipeline)?.[1]
  if (parentPipeline !== undefined)
    return listingOf(commands.filter((other) => other.node.id === node.id && other.node.pipeline === parentPipeline))
  const upstream = upstreamOf(command, commands)
  const readsInput = command.wrappers.some(({ executable }) => executable === 'xargs')
  return readsInput || (node.dialect === 'powershell' && upstream.length) ? listingOf(upstream) : []
}

/** The paths that the commands print. */
export function listedPaths(
  suppliers: readonly CommandSemantics[],
  expand: (word: CommandWord, use: Placed) => Texts
): Texts {
  const roots = suppliers.flatMap((supplier) => suppliedFrom(supplier, expand))
  if (!roots.every((texts) => texts?.every((text) => !/\s/.test(text)))) return undefined
  return [...new Set(roots.flatMap((texts) => texts!.map((text) => `${text}/${LISTED}`)))]
}

/** Whether the output of a command is a list of the files it found. */
function listsFiles(command: CommandSemantics): boolean {
  const { args, subcommands } = command
  if (FILE_LISTERS.has(nameOf(command))) return true
  if (nameOf(command) === 'git')
    return subcommands[0] === 'ls-files' || (subcommands[0] === 'diff' && command.options.has('--name-only'))
  return (
    TEXT_SEARCHES.has(nameOf(command)) &&
    args.some(({ value }) => /^(?:-[a-zA-Z]*l[a-zA-Z]*|--files(?:-with-matches)?)$/.test(value ?? ''))
  )
}

/** Where the files that `supplier` lists can be; without a path of its own it lists the current directory. */
function suppliedFrom(supplier: CommandSemantics, expand: (word: CommandWord, use: Placed) => Texts): Texts[] {
  let words = supplier.args
  const givesPattern = /^(?:-[a-zA-Z]*[ef]|--(?:regexp|file|files)(?:=|$))/
  if (TEXT_SEARCHES.has(nameOf(supplier)) && !words.some(({ value }) => givesPattern.test(value ?? ''))) {
    // The first operand is the pattern.
    const pattern = words.findIndex(({ raw }) => !raw.startsWith('-'))
    words = words.filter((_, index) => index !== pattern)
  }
  return [['.'], ...operandTexts(supplier, words, (word) => expand(word, supplier.node))]
}

/** Whether a wrapper or Git option runs the command somewhere this analysis does not follow. */
export function changesOwnDirectory({ wrappers, args, gitGlobalOptions }: CommandSemantics): boolean {
  return (
    wrappers.some(({ args: options }) => options.some((option) => /^(?:-C|-D|--chdir)/.test(option))) ||
    gitGlobalOptions.has('--git-dir') ||
    gitGlobalOptions.has('--work-tree') ||
    (gitGlobalOptions.has('-C') && args.filter(({ value }) => value?.startsWith('-C')).length > 1)
  )
}

/** A link made by the same invocation does not exist yet, so later paths cannot be followed through it. */
export function createsLink(command: CommandSemantics): boolean {
  const name = nameOf(command)
  return (
    ['ln', 'gln', 'mklink'].includes(name) ||
    (['new-item', 'ni'].includes(name) && command.args.some(({ value }) => /link|junction/i.test(value ?? '')))
  )
}

/** Whether a directory change can run before this command on another loop pass or function call. */
function repeatsChange(node: Placed, changes: readonly CommandSemantics[]): boolean {
  if (node.blocks?.some(isBlock(FUNCTIONS))) return changes.length > 0
  return changes.some((change) => localBlocks(change.node).some((block) => LOOPS.has(block.type) && isIn(node, block)))
}

/** Whether both are in one loop or function, so that `later` can also run before `earlier`. */
export function inRepeatedBlock(earlier: Placed, later: Placed): boolean {
  return (earlier.blocks ?? []).some(
    (block) => (LOOPS.has(block.type) || FUNCTIONS.has(block.type)) && isIn(later, block)
  )
}

/** Whether an assignment certainly ran before `use`, in the same shell or one that inherits from it. */
function isAlwaysSet(binding: CommandVariable, use: Placed, source: string): boolean {
  if (binding.loop || binding.range.end > use.range.start) return false
  const uncertain = binding.blocks.filter((block) => BRANCHES.has(block.type) || !isIn(use, block))
  const between = source.slice(binding.range.end, use.range.start).replace(/\\\r?\n/g, ' ')
  return !uncertain.length || (followsSuccess(binding, use) && !/[;|\n]/.test(between))
}

/** The directory a name leads to, as the kernel sees it; the name itself while it does not exist. */
const physical = (name: string) => realpath(name).catch(() => name)

/**
 * Directories after a `cd`-like command. Shells resolve its `..` by name or, depending on options and
 * settings, by following links, so both readings count.
 */
async function changedDirectories(
  command: CommandSemantics,
  current: Texts,
  visited: Texts,
  expand: (word: CommandWord) => Texts,
  dialect: CommandDialect
): Promise<Texts> {
  if (RESTORE_DIRECTORY.has(nameOf(command))) return visited
  const isOption = ({ value }: CommandWord) => /^-./.test(value ?? '')
  // Other options can keep the shell where it is or take a value of their own.
  if (command.args.some((word) => isOption(word) && !/^-(?:-|[LP]+|(?:literal)?path|passthru)$/i.test(word.value!)))
    return undefined
  const targets = command.args.filter((word) => !isOption(word))
  // zsh and `cd` go home without a target; Bash swaps the top of the directory stack.
  if (!targets.length)
    return union([application.getPath('sys.home')], nameOf(command).startsWith('push') ? visited : [])
  if (targets.length > 1) return undefined
  if (['-', '+'].includes(targets[0].value ?? '')) return visited
  const next: string[] = []
  for (const text of expand(targets[0]) ?? ['']) {
    const target = toHostPath(text, dialect)
    if (!target) return undefined
    const names = path.isAbsolute(target) ? [target] : current?.map((directory) => directory + path.sep + target)
    if (!names) return undefined
    for (const name of names) next.push(path.resolve(name), path.resolve(await physical(name)))
  }
  return [...new Set(next)]
}

async function allDirectories(directories: Texts): Promise<boolean> {
  if (!directories) return false
  const checks = await Promise.all(
    directories.map((directory) =>
      stat(directory).then(
        (entry) => entry.isDirectory(),
        () => false
      )
    )
  )
  return checks.every(Boolean)
}

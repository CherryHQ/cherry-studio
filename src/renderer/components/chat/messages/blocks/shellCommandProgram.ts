export interface ShellCommandProgram {
  /** Normalized executable name (basename without `.exe`/`.cmd`/`.bat`, lowercased), e.g. `git`, `pnpm`, `rg`. */
  readonly program: string
  /** Compact distinguishing subcommand or target preview, e.g. `status`, `test:renderer`, `ui-capture.md`. */
  readonly detail?: string
}

type Token = { kind: 'word'; value: string; quoted: boolean } | { kind: 'op'; value: string }

const CONTROL_KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'select',
  'function',
  'coproc',
  '{',
  '}',
  '!',
  '[[',
  '['
])

const OPAQUE_SHELL_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'ash',
  'fish',
  'cmd',
  'powershell',
  'pwsh',
  'source',
  '.'
])

const DIRECTORY_CHANGE_COMMANDS = new Set(['cd', 'pushd'])

const SUBCOMMAND_CLIS = new Set([
  'git',
  'gh',
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'cargo',
  'go',
  'docker',
  'kubectl',
  'uv',
  'poetry',
  'pip',
  'pip3',
  'brew',
  'mise',
  'lark-cli',
  'systemctl',
  'launchctl'
])

const FILE_ORIENTED_CLIS = new Set(['sed', 'awk', 'cat', 'head', 'tail', 'ls', 'wc', 'stat', 'file', 'nl', 'bat'])
const SEARCH_CLIS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'fd', 'find'])

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const REDIR_TOKEN_RE = /^(?:\d+)?(?:>>?|<<?|<>&|>&\d*|\d*>&\d+|&>>?)$/
const INLINE_REDIR_RE = /^(?:\d+)?(?:>>?|<|&>>?)\S+/
const ENV_VALUE_FLAGS = new Set(['-u', '-C', '--unset', '--chdir'])
const TIMEOUT_VALUE_FLAGS = new Set(['-s', '-k', '--signal', '--kill-after'])
const NPX_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call'])
const SUBCOMMAND_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--dir',
  '--filter',
  '-F',
  '--prefix',
  '-R',
  '--repo',
  '-n',
  '--namespace',
  '-f',
  '--file',
  '-p',
  '--profile'
])
const SEARCH_VALUE_FLAGS = new Set(['-g', '-t', '-T', '-A', '-B', '-C', '-m', '--glob', '--type', '--type-not', '-f'])
const FILE_CLI_VALUE_FLAGS = new Set(['-n', '-c', '-f', '-F', '-v', '-d'])

const MAX_DETAIL_LENGTH = 28

function normalizeExecutableName(raw: string): string {
  const normalized = raw.replaceAll('\\', '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase()
}

function truncateDetail(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length <= MAX_DETAIL_LENGTH) return trimmed
  return `${trimmed.slice(0, MAX_DETAIL_LENGTH - 1)}…`
}

function pathBasename(value: string): string {
  const cleaned = value.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  if (!cleaned) return ''
  const slash = cleaned.lastIndexOf('/')
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned
}

function tokenizeShell(command: string): Token[] | undefined {
  const tokens: Token[] = []
  let i = 0
  const len = command.length

  while (i < len) {
    const ch = command[i]
    if (ch === ' ' || ch === '\t') {
      i++
      continue
    }
    if (ch === '\r' || ch === '\n') return undefined

    // Comments end the line.
    if (ch === '#') break

    // Reject subshells, heredocs, and process substitutions conservatively.
    if (ch === '(' || ch === ')') return undefined
    if (ch === '<' && command[i + 1] === '<') return undefined
    if ((ch === '<' || ch === '>') && command[i + 1] === '(') return undefined

    // Two-char control/pipe operators.
    const two = command.slice(i, i + 2)
    if (two === '&&' || two === '||' || two === '|&' || two === ';;') {
      if (two === ';;') return undefined
      tokens.push({ kind: 'op', value: two })
      i += 2
      continue
    }
    if (ch === '|' || ch === ';') {
      tokens.push({ kind: 'op', value: ch })
      i++
      continue
    }
    if (ch === '&') {
      // Allow `&>` / `&>>` redirections; reject background `&`.
      if (command[i + 1] !== '>') return undefined
    }

    let word = ''
    let quoted = false
    while (i < len) {
      const c = command[i]
      if (c === ' ' || c === '\t') break
      if (c === '\r' || c === '\n') return undefined
      if (c === '|' || c === ';' || c === '(' || c === ')') break
      if (c === '&' && command[i + 1] === '&') break
      if (c === '&' && command[i + 1] !== '>' && !word.endsWith('>')) return undefined
      if (c === '<' && command[i + 1] === '<') return undefined

      if (c === "'") {
        quoted = true
        i++
        const start = i
        while (i < len && command[i] !== "'") i++
        if (i >= len) return undefined
        word += command.slice(start, i)
        i++
        continue
      }

      if (c === '"') {
        quoted = true
        i++
        while (i < len && command[i] !== '"') {
          if (command[i] === '\\' && i + 1 < len) {
            const next = command[i + 1]
            if (next === '"' || next === '\\' || next === '$' || next === '`') {
              word += next
              i += 2
              continue
            }
          }
          if (command[i] === '\r' || command[i] === '\n') return undefined
          word += command[i]
          i++
        }
        if (i >= len) return undefined
        i++
        continue
      }

      if (c === '$' && command[i + 1] === "'") {
        quoted = true
        i += 2
        while (i < len && command[i] !== "'") {
          if (command[i] === '\\' && i + 1 < len) {
            word += command[i + 1]
            i += 2
            continue
          }
          word += command[i]
          i++
        }
        if (i >= len) return undefined
        i++
        continue
      }

      if (c === '\\' && i + 1 < len) {
        word += command[i + 1]
        i += 2
        continue
      }

      word += c
      i++
    }

    if (word.length > 0 || quoted) {
      tokens.push({ kind: 'word', value: word, quoted })
    }
  }

  return tokens
}

function stripRedirections(words: readonly { value: string; quoted: boolean }[]): { value: string; quoted: boolean }[] {
  const result: { value: string; quoted: boolean }[] = []
  for (let i = 0; i < words.length; i++) {
    const token = words[i]
    if (!token.quoted && REDIR_TOKEN_RE.test(token.value)) {
      // Standalone redirection operator consumes the next word unless it already contains `&fd` (e.g. `2>&1`).
      if (!/&\d+$/.test(token.value) && i + 1 < words.length) i++
      continue
    }
    if (!token.quoted && INLINE_REDIR_RE.test(token.value)) {
      continue
    }
    result.push(token)
  }
  return result
}

function unwrapPrefixWords(
  words: readonly { value: string; quoted: boolean }[]
): readonly { value: string; quoted: boolean }[] {
  let idx = 0

  while (idx < words.length) {
    // Strip leading env assignments (`FOO=bar`).
    while (idx < words.length && !words[idx].quoted && ENV_ASSIGNMENT_RE.test(words[idx].value)) {
      idx++
    }
    if (idx >= words.length) break

    const rawHead = words[idx].value
    const head = normalizeExecutableName(rawHead)

    if (head === 'env') {
      idx++
      while (idx < words.length) {
        const w = words[idx]
        if (!w.quoted && w.value === '--') {
          idx++
          break
        }
        if (!w.quoted && ENV_VALUE_FLAGS.has(w.value)) {
          idx += 2
          continue
        }
        if (!w.quoted && (w.value.startsWith('-') || ENV_ASSIGNMENT_RE.test(w.value))) {
          idx++
          continue
        }
        break
      }
      continue
    }

    if (head === 'time' || head === 'nohup') {
      idx++
      while (idx < words.length && !words[idx].quoted && words[idx].value.startsWith('-')) idx++
      continue
    }

    if (head === 'command') {
      const next = words[idx + 1]?.value
      if (next === '-v' || next === '-V') break
      idx++
      while (idx < words.length && !words[idx].quoted && words[idx].value.startsWith('-')) {
        if (words[idx].value === '--') {
          idx++
          break
        }
        idx++
      }
      continue
    }

    if (head === 'nice') {
      idx++
      while (idx < words.length && !words[idx].quoted && words[idx].value.startsWith('-')) {
        if (words[idx].value === '-n') {
          idx += 2
          continue
        }
        idx++
      }
      continue
    }

    if (head === 'timeout' || head === 'gtimeout') {
      idx++
      while (idx < words.length && !words[idx].quoted && words[idx].value.startsWith('-')) {
        if (TIMEOUT_VALUE_FLAGS.has(words[idx].value)) {
          idx += 2
          continue
        }
        idx++
      }
      // Consume duration argument.
      if (idx < words.length) idx++
      continue
    }

    if (head === 'mise' && (words[idx + 1]?.value === 'exec' || words[idx + 1]?.value === 'x')) {
      const sep = words.findIndex((w, pos) => pos > idx + 1 && !w.quoted && w.value === '--')
      if (sep >= 0 && sep + 1 < words.length) {
        idx = sep + 1
        continue
      }
      break
    }

    if (head === 'npx' || head === 'pnpx' || head === 'bunx') {
      idx++
      while (idx < words.length && !words[idx].quoted && words[idx].value.startsWith('-')) {
        if (words[idx].value === '--') {
          idx++
          break
        }
        if (NPX_VALUE_FLAGS.has(words[idx].value)) {
          idx += 2
          continue
        }
        idx++
      }
      continue
    }

    break
  }

  return words.slice(idx)
}

function extractDetail(program: string, args: readonly { value: string; quoted: boolean }[]): string | undefined {
  if (!args.length) return undefined

  if (SUBCOMMAND_CLIS.has(program)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (!arg.quoted && arg.value === '--') continue
      if (!arg.quoted && SUBCOMMAND_VALUE_FLAGS.has(arg.value)) {
        i++
        continue
      }
      if (!arg.quoted && arg.value.startsWith('-')) continue
      if ((program === 'pnpm' || program === 'npm' || program === 'yarn' || program === 'bun') && i + 1 < args.length) {
        if (arg.value === 'run' || arg.value === 'exec') {
          const next = args[i + 1]
          if (next && !next.value.startsWith('-')) return truncateDetail(next.value)
        }
      }
      return truncateDetail(arg.value)
    }
    return undefined
  }

  if (SEARCH_CLIS.has(program)) {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (!arg.quoted && arg.value === '--') continue
      if (!arg.quoted && (arg.value === '-e' || arg.value === '--regexp')) {
        const pattern = args[i + 1]?.value
        return pattern ? truncateDetail(pattern) : undefined
      }
      if (!arg.quoted && SEARCH_VALUE_FLAGS.has(arg.value)) {
        i++
        continue
      }
      if (!arg.quoted && arg.value.startsWith('-')) continue
      return truncateDetail(arg.value)
    }
    return undefined
  }

  if (FILE_ORIENTED_CLIS.has(program)) {
    const positionals: string[] = []
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (!arg.quoted && arg.value === '--') continue
      if (!arg.quoted && FILE_CLI_VALUE_FLAGS.has(arg.value)) {
        i++
        continue
      }
      if (!arg.quoted && arg.value.startsWith('-')) continue
      positionals.push(arg.value)
    }
    if (!positionals.length) return undefined
    // For `sed '1,120p' path/to/file.ts` or `awk '...' file.ts`, prefer the trailing file target.
    const candidate =
      (program === 'sed' || program === 'awk') && positionals.length >= 2
        ? positionals[positionals.length - 1]
        : positionals[0]
    const base = pathBasename(candidate)
    return base ? truncateDetail(base) : truncateDetail(candidate)
  }

  for (const arg of args) {
    if (!arg.quoted && arg.value.startsWith('-')) continue
    const base = /[\\/]/.test(arg.value) && !/^https?:\/\//i.test(arg.value) ? pathBasename(arg.value) : arg.value
    return truncateDetail(base || arg.value)
  }
  return undefined
}

function resolveSimpleCommand(
  tokens: readonly Token[]
): { program: string; detail?: string; isDirectoryChange: boolean } | undefined {
  // Take the leftmost pipeline command (`git log | head -n 5` → `git`).
  const pipeIndex = tokens.findIndex((t) => t.kind === 'op' && (t.value === '|' || t.value === '|&'))
  const headTokens = pipeIndex >= 0 ? tokens.slice(0, pipeIndex) : tokens
  const words = headTokens.filter((t): t is Extract<Token, { kind: 'word' }> => t.kind === 'word')
  const cleaned = unwrapPrefixWords(stripRedirections(words))
  if (!cleaned.length) return undefined

  const rawCommand = cleaned[0].value
  if (!rawCommand || CONTROL_KEYWORDS.has(rawCommand)) return undefined
  if (rawCommand.startsWith('$') || rawCommand.includes('$(') || rawCommand.includes('`')) return undefined

  const program = normalizeExecutableName(rawCommand)
  if (!program || CONTROL_KEYWORDS.has(program) || OPAQUE_SHELL_INTERPRETERS.has(program)) return undefined

  if (DIRECTORY_CHANGE_COMMANDS.has(program)) {
    return { program, isDirectoryChange: true }
  }

  return {
    program,
    detail: extractDetail(program, cleaned.slice(1)),
    isDirectoryChange: false
  }
}

/**
 * Synchronously extracts the primary executable of a single-program shell command
 * (allowing leading `cd <dir> &&`, env assignments, transparent wrappers, pipelines,
 * and chained invocations of the exact same executable).
 * Returns `undefined` conservatively for multi-line scripts, control flow, mixed
 * executables across `&&`/`;`, or opaque shell wrappers like `bash -c`.
 */
export function extractShellCommandProgram(command: string | undefined): ShellCommandProgram | undefined {
  const trimmed = command?.trim()
  if (!trimmed) return undefined

  const tokens = tokenizeShell(trimmed)
  if (!tokens?.length) return undefined

  // Split into chain segments by `&&`, `||`, `;`.
  const segments: Token[][] = []
  let current: Token[] = []
  for (const token of tokens) {
    if (token.kind === 'op' && (token.value === '&&' || token.value === '||' || token.value === ';')) {
      if (current.length) segments.push(current)
      current = []
    } else {
      current.push(token)
    }
  }
  if (current.length) segments.push(current)
  if (!segments.length) return undefined

  let program: string | undefined
  let detail: string | undefined

  for (const segment of segments) {
    const resolved = resolveSimpleCommand(segment)
    if (!resolved) return undefined
    if (resolved.isDirectoryChange) continue
    if (program === undefined) {
      program = resolved.program
      detail = resolved.detail
    } else if (program !== resolved.program) {
      return undefined
    } else if (!detail && resolved.detail) {
      detail = resolved.detail
    }
  }

  return program ? { program, ...(detail ? { detail } : {}) } : undefined
}

import type { ShellCommandProgram } from '@shared/ipc/schemas/toolResult'
import { clampSurrogateBoundary } from '@shared/utils/text'

import {
  type CommandDialect,
  type ExecutableCommand,
  initializeCommandParser,
  parseCommandSyntax
} from './commandParser'
import { type CommandSemantics, executableName, interpretCommand, resolveCommandWords } from './commandSemantics'

const DISALLOWED_CONTROLS = new Set([
  'if_statement',
  'while_statement',
  'for_statement',
  'function_definition',
  'subshell',
  'compound_statement',
  'try_statement',
  'script_block',
  'command_substitution',
  'process_substitution'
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

const DIRECTORY_CHANGE_COMMANDS = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir'])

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
  'podman',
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
const NPX_WRAPPERS = new Set(['npx', 'pnpx', 'bunx'])
const NPX_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call'])

const MAX_DETAIL_LENGTH = 28
const MAX_CACHE_ENTRIES = 2000
const resultCache = new Map<string, ShellCommandProgram | null>()

function truncateDetail(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length <= MAX_DETAIL_LENGTH) return trimmed
  return `${trimmed.slice(0, clampSurrogateBoundary(trimmed, MAX_DETAIL_LENGTH - 1))}…`
}

function pathBasename(value: string): string {
  const cleaned = value.trim().replaceAll('\\', '/').replace(/\/+$/u, '')
  if (!cleaned) return ''
  const slash = cleaned.lastIndexOf('/')
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned
}

function cacheGet(key: string): ShellCommandProgram | null | undefined {
  if (!resultCache.has(key)) return undefined
  const value = resultCache.get(key)!
  resultCache.delete(key)
  resultCache.set(key, value)
  return value
}

function cacheSet(key: string, value: ShellCommandProgram | null): void {
  if (resultCache.has(key)) resultCache.delete(key)
  resultCache.set(key, value)
  if (resultCache.size > MAX_CACHE_ENTRIES) {
    const oldest = resultCache.keys().next().value
    if (oldest !== undefined) resultCache.delete(oldest)
  }
}

function unwrapRunnerCommand(
  semantics: CommandSemantics,
  powershell: boolean
):
  | { program: string; subcommands: readonly string[]; operands: readonly string[]; rawArgs: readonly string[] }
  | undefined {
  const exec = semantics.executable.toLowerCase()
  const rawArgs = semantics.args.map((word) => word.value ?? word.raw)

  // Unwrap `mise exec <tool> -- <command> ...` and `mise x <tool> -- <command> ...`.
  if (exec === 'mise' && (rawArgs[0] === 'exec' || rawArgs[0] === 'x')) {
    const sep = rawArgs.indexOf('--', 1)
    if (sep >= 0 && sep + 1 < rawArgs.length) {
      const resolved = resolveCommandWords(rawArgs.slice(sep + 1), powershell)
      if (!resolved || resolved.elevated) return undefined
      const program = executableName(resolved.command, true)
      return {
        program,
        subcommands: [],
        operands: resolved.args.filter((a) => !a.startsWith('-')),
        rawArgs: resolved.args
      }
    }
  }

  // Unwrap `npx` / `pnpx` / `bunx` flags to the target package executable.
  if (NPX_WRAPPERS.has(exec)) {
    let idx = 0
    while (idx < rawArgs.length && rawArgs[idx].startsWith('-')) {
      if (rawArgs[idx] === '--') {
        idx++
        break
      }
      if (NPX_VALUE_FLAGS.has(rawArgs[idx])) {
        idx += 2
        continue
      }
      idx++
    }
    if (idx < rawArgs.length) {
      const program = executableName(rawArgs[idx], true)
      const rest = rawArgs.slice(idx + 1)
      return { program, subcommands: [], operands: rest.filter((a) => !a.startsWith('-')), rawArgs: rest }
    }
  }

  return {
    program: exec,
    subcommands: semantics.subcommands,
    operands: semantics.operands,
    rawArgs
  }
}

function extractDetail(
  program: string,
  semantics: CommandSemantics,
  subcommands: readonly string[],
  operands: readonly string[],
  rawArgs: readonly string[]
): string | undefined {
  if (program === 'pnpm' || program === 'npm' || program === 'yarn' || program === 'bun') {
    const first = subcommands[0] ?? operands[0]
    if (!first) return undefined
    if (first === 'run' || first === 'exec') {
      const target = operands[0] && operands[0] !== first ? operands[0] : operands[1]
      return target ? truncateDetail(target) : truncateDetail(first)
    }
    return truncateDetail(first)
  }

  if (SUBCOMMAND_CLIS.has(program)) {
    const first = subcommands[0] ?? operands[0]
    return first ? truncateDetail(first) : undefined
  }

  if (SEARCH_CLIS.has(program)) {
    const explicitPattern = semantics.options.get('-e') ?? semantics.options.get('--regexp')
    if (typeof explicitPattern === 'string' && explicitPattern.trim()) return truncateDetail(explicitPattern)
    const first = operands[0]
    return first ? truncateDetail(first) : undefined
  }

  if (FILE_ORIENTED_CLIS.has(program)) {
    // Strip value flags whose arguments are not file operands (e.g. `sed -n '1,240p' file.md`).
    const candidates = operands.length ? operands : rawArgs.filter((arg) => !arg.startsWith('-'))
    if (!candidates.length) return undefined
    const target =
      (program === 'sed' || program === 'awk') && candidates.length >= 2
        ? candidates[candidates.length - 1]
        : candidates[0]
    const base = pathBasename(target)
    return base ? truncateDetail(base) : truncateDetail(target)
  }

  const first = operands[0]
  if (!first) return undefined
  const base = /[\\/]/.test(first) && !/^https?:\/\//i.test(first) ? pathBasename(first) : first
  return truncateDetail(base || first)
}

function hasTrailingBackgroundOperator(trimmed: string): boolean {
  // Reject commands ending with an unescaped single `&` (not `&&` or `2>&1`).
  return /(?:^|[^&>])&\s*$/.test(trimmed)
}

function classifyWithParsedSyntax(
  command: string,
  dialect: CommandDialect,
  depth: number
): ShellCommandProgram | undefined {
  const trimmed = command.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) return undefined
  if (dialect === 'bash' && hasTrailingBackgroundOperator(trimmed)) return undefined

  const analysis = parseCommandSyntax(trimmed, dialect)
  if (analysis.diagnostics.length > 0 || analysis.heredocs.length > 0 || analysis.commands.length === 0) {
    return undefined
  }

  // Group commands by pipeline, keeping only the leftmost command of each pipeline (`git log | head` → `git`).
  const pipelineHeads: ExecutableCommand[] = []
  const seenPipelines = new Set<string>()
  for (const node of analysis.commands) {
    if (node.functionSource || node.controls.some((control) => DISALLOWED_CONTROLS.has(control))) {
      return undefined
    }
    if (seenPipelines.has(node.pipeline)) continue
    seenPipelines.add(node.pipeline)
    pipelineHeads.push(node)
  }

  let program: string | undefined
  let detail: string | undefined
  const powershell = dialect === 'powershell'

  for (const node of pipelineHeads) {
    const semantics = interpretCommand(node)
    if (!semantics || semantics.elevated || semantics.incomplete) return undefined

    // Unwrap simple `bash -lc "git status"` / `powershell -Command "..."` once via tree-sitter.
    if (
      depth === 0 &&
      semantics.inline?.code &&
      (semantics.inline.language === 'bash' || semantics.inline.language === 'powershell')
    ) {
      const inner = classifyWithParsedSyntax(semantics.inline.code, semantics.inline.language, depth + 1)
      if (!inner) return undefined
      if (program === undefined) {
        program = inner.program
        detail = inner.detail
      } else if (program !== inner.program) {
        return undefined
      } else if (!detail && inner.detail) {
        detail = inner.detail
      }
      continue
    }

    const unwrapped = unwrapRunnerCommand(semantics, powershell)
    if (!unwrapped || !unwrapped.program) return undefined
    if (DIRECTORY_CHANGE_COMMANDS.has(unwrapped.program)) continue
    if (OPAQUE_SHELL_INTERPRETERS.has(unwrapped.program)) return undefined

    const nextDetail = extractDetail(
      unwrapped.program,
      semantics,
      unwrapped.subcommands,
      unwrapped.operands,
      unwrapped.rawArgs
    )
    if (program === undefined) {
      program = unwrapped.program
      detail = nextDetail
    } else if (program !== unwrapped.program) {
      return undefined
    } else if (!detail && nextDetail) {
      detail = nextDetail
    }
  }

  return program ? { program, ...(detail ? { detail } : {}) } : undefined
}

/**
 * Classifies a batch of shell commands using Cherry Studio's main-process
 * `@vscode/tree-sitter-wasm` Bash and PowerShell parsers.
 */
export async function classifyShellCommandPrograms(
  inputs: readonly { command: string; dialect?: CommandDialect }[]
): Promise<(ShellCommandProgram | null)[]> {
  if (!inputs.length) return []
  await initializeCommandParser()

  return inputs.map(({ command, dialect = 'bash' }) => {
    const trimmed = command.trim()
    if (!trimmed) return null
    const cacheKey = `${dialect}\0${trimmed}`
    const cached = cacheGet(cacheKey)
    if (cached !== undefined) return cached

    let classified: ShellCommandProgram | null = null
    try {
      classified = classifyWithParsedSyntax(trimmed, dialect, 0) ?? null
    } catch {
      classified = null
    }
    cacheSet(cacheKey, classified)
    return classified
  })
}

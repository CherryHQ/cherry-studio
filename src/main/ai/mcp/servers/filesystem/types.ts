import { spawn } from 'child_process'
import path from 'path'

import { application } from '@application'
import { loggerService } from '@logger'
import { getBinaryExecutionEnv } from '@main/utils/binaryEnv'
import { getBinaryPath } from '@main/utils/binaryResolver'
import { canonicalizePathForContainment, isOutsidePath } from '@main/utils/file'
import { MB } from '@shared/utils/constants'

export const logger = loggerService.withContext('Mcp:FileSystemServer')

// Constants
export const MAX_LINE_LENGTH = 2000
export const DEFAULT_READ_LIMIT = 2000
export const MAX_READ_FILE_BYTES = 50 * MB
export const MAX_FILES_LIMIT = 100
export const MAX_GREP_MATCHES = 100
export const RIPGREP_TIMEOUT_MS = 30_000
const RIPGREP_STDERR_LIMIT = 8 * 1024

// Common types
export interface FileInfo {
  path: string
  type: 'file' | 'directory'
  size?: number
  modified?: Date
}

export interface GrepMatch {
  file: string
  line: number
  content: string
}

// Utility functions for path handling
export function normalizePath(p: string): string {
  return path.normalize(p)
}

export function expandHome(filepath: string): string {
  if (filepath.startsWith('~/') || filepath === '~') {
    return path.join(application.getPath('sys.home'), filepath.slice(1))
  }
  return filepath
}

// Security validation
export async function validatePath(requestedPath: string, baseDir?: string): Promise<string> {
  const expandedPath = expandHome(requestedPath)
  const root = expandHome(baseDir ?? process.cwd())
  const absolute = path.isAbsolute(expandedPath) ? path.resolve(expandedPath) : path.resolve(root, expandedPath)

  const resolvedRoot = await canonicalizePathForContainment(path.resolve(root), { allowMissing: true })
  const resolvedPath = await canonicalizePathForContainment(absolute, { allowMissing: true })

  // Exact comparison on purpose: isSameOrInside case-folds on macOS even on case-sensitive volumes.
  if (!resolvedRoot || !resolvedPath || isOutsidePath(path.relative(resolvedRoot, resolvedPath))) {
    throw new Error(`Access denied: Path is outside the configured workspace root: ${requestedPath}`)
  }

  return resolvedPath
}

// ============================================================================
// Edit Tool Utilities - Fuzzy matching replacers from opencode
// ============================================================================

export type Replacer = (content: string, find: string) => Generator<string, void, unknown>

// Similarity thresholds for block anchor fallback matching
const SINGLE_CANDIDATE_SIMILARITY_THRESHOLD = 0.0
const MULTIPLE_CANDIDATES_SIMILARITY_THRESHOLD = 0.3

/**
 * Levenshtein distance algorithm implementation
 */
function levenshtein(a: string, b: string): number {
  if (a === '' || b === '') {
    return Math.max(a.length, b.length)
  }
  const matrix = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  )

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      matrix[i][j] = Math.min(matrix[i - 1][j] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j - 1] + cost)
    }
  }
  return matrix[a.length][b.length]
}

export const SimpleReplacer: Replacer = function* (_content, find) {
  yield find
}

export const LineTrimmedReplacer: Replacer = function* (content, find) {
  const originalLines = content.split('\n')
  const searchLines = find.split('\n')

  if (searchLines[searchLines.length - 1] === '') {
    searchLines.pop()
  }

  for (let i = 0; i <= originalLines.length - searchLines.length; i++) {
    let matches = true

    for (let j = 0; j < searchLines.length; j++) {
      const originalTrimmed = originalLines[i + j].trim()
      const searchTrimmed = searchLines[j].trim()

      if (originalTrimmed !== searchTrimmed) {
        matches = false
        break
      }
    }

    if (matches) {
      let matchStartIndex = 0
      for (let k = 0; k < i; k++) {
        matchStartIndex += originalLines[k].length + 1
      }

      let matchEndIndex = matchStartIndex
      for (let k = 0; k < searchLines.length; k++) {
        matchEndIndex += originalLines[i + k].length
        if (k < searchLines.length - 1) {
          matchEndIndex += 1
        }
      }

      yield content.substring(matchStartIndex, matchEndIndex)
    }
  }
}

export const BlockAnchorReplacer: Replacer = function* (content, find) {
  const originalLines = content.split('\n')
  const searchLines = find.split('\n')

  if (searchLines.length < 3) {
    return
  }

  if (searchLines[searchLines.length - 1] === '') {
    searchLines.pop()
  }

  const firstLineSearch = searchLines[0].trim()
  const lastLineSearch = searchLines[searchLines.length - 1].trim()
  const searchBlockSize = searchLines.length

  const candidates: Array<{ startLine: number; endLine: number }> = []
  for (let i = 0; i < originalLines.length; i++) {
    if (originalLines[i].trim() !== firstLineSearch) {
      continue
    }

    for (let j = i + 2; j < originalLines.length; j++) {
      if (originalLines[j].trim() === lastLineSearch) {
        candidates.push({ startLine: i, endLine: j })
        break
      }
    }
  }

  if (candidates.length === 0) {
    return
  }

  if (candidates.length === 1) {
    const { startLine, endLine } = candidates[0]
    const actualBlockSize = endLine - startLine + 1

    let similarity = 0
    const linesToCheck = Math.min(searchBlockSize - 2, actualBlockSize - 2)

    if (linesToCheck > 0) {
      for (let j = 1; j < searchBlockSize - 1 && j < actualBlockSize - 1; j++) {
        const originalLine = originalLines[startLine + j].trim()
        const searchLine = searchLines[j].trim()
        const maxLen = Math.max(originalLine.length, searchLine.length)
        if (maxLen === 0) {
          continue
        }
        const distance = levenshtein(originalLine, searchLine)
        similarity += (1 - distance / maxLen) / linesToCheck

        if (similarity >= SINGLE_CANDIDATE_SIMILARITY_THRESHOLD) {
          break
        }
      }
    } else {
      similarity = 1.0
    }

    if (similarity >= SINGLE_CANDIDATE_SIMILARITY_THRESHOLD) {
      let matchStartIndex = 0
      for (let k = 0; k < startLine; k++) {
        matchStartIndex += originalLines[k].length + 1
      }
      let matchEndIndex = matchStartIndex
      for (let k = startLine; k <= endLine; k++) {
        matchEndIndex += originalLines[k].length
        if (k < endLine) {
          matchEndIndex += 1
        }
      }
      yield content.substring(matchStartIndex, matchEndIndex)
    }
    return
  }

  let bestMatch: { startLine: number; endLine: number } | null = null
  let maxSimilarity = -1

  for (const candidate of candidates) {
    const { startLine, endLine } = candidate
    const actualBlockSize = endLine - startLine + 1

    let similarity = 0
    const linesToCheck = Math.min(searchBlockSize - 2, actualBlockSize - 2)

    if (linesToCheck > 0) {
      for (let j = 1; j < searchBlockSize - 1 && j < actualBlockSize - 1; j++) {
        const originalLine = originalLines[startLine + j].trim()
        const searchLine = searchLines[j].trim()
        const maxLen = Math.max(originalLine.length, searchLine.length)
        if (maxLen === 0) {
          continue
        }
        const distance = levenshtein(originalLine, searchLine)
        similarity += 1 - distance / maxLen
      }
      similarity /= linesToCheck
    } else {
      similarity = 1.0
    }

    if (similarity > maxSimilarity) {
      maxSimilarity = similarity
      bestMatch = candidate
    }
  }

  if (maxSimilarity >= MULTIPLE_CANDIDATES_SIMILARITY_THRESHOLD && bestMatch) {
    const { startLine, endLine } = bestMatch
    let matchStartIndex = 0
    for (let k = 0; k < startLine; k++) {
      matchStartIndex += originalLines[k].length + 1
    }
    let matchEndIndex = matchStartIndex
    for (let k = startLine; k <= endLine; k++) {
      matchEndIndex += originalLines[k].length
      if (k < endLine) {
        matchEndIndex += 1
      }
    }
    yield content.substring(matchStartIndex, matchEndIndex)
  }
}

export const WhitespaceNormalizedReplacer: Replacer = function* (content, find) {
  const normalizeWhitespace = (text: string) => text.replace(/\s+/g, ' ').trim()
  const normalizedFind = normalizeWhitespace(find)

  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (normalizeWhitespace(line) === normalizedFind) {
      yield line
    } else {
      const normalizedLine = normalizeWhitespace(line)
      if (normalizedLine.includes(normalizedFind)) {
        const words = find.trim().split(/\s+/)
        if (words.length > 0) {
          const pattern = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
          try {
            const regex = new RegExp(pattern)
            const match = line.match(regex)
            if (match) {
              yield match[0]
            }
          } catch {
            // Invalid regex pattern, skip
          }
        }
      }
    }
  }

  const findLines = find.split('\n')
  if (findLines.length > 1) {
    for (let i = 0; i <= lines.length - findLines.length; i++) {
      const block = lines.slice(i, i + findLines.length)
      if (normalizeWhitespace(block.join('\n')) === normalizedFind) {
        yield block.join('\n')
      }
    }
  }
}

export const IndentationFlexibleReplacer: Replacer = function* (content, find) {
  const removeIndentation = (text: string) => {
    const lines = text.split('\n')
    const nonEmptyLines = lines.filter((line) => line.trim().length > 0)
    if (nonEmptyLines.length === 0) return text

    const minIndent = Math.min(
      ...nonEmptyLines.map((line) => {
        const match = line.match(/^(\s*)/)
        return match ? match[1].length : 0
      })
    )

    return lines.map((line) => (line.trim().length === 0 ? line : line.slice(minIndent))).join('\n')
  }

  const normalizedFind = removeIndentation(find)
  const contentLines = content.split('\n')
  const findLines = find.split('\n')

  for (let i = 0; i <= contentLines.length - findLines.length; i++) {
    const block = contentLines.slice(i, i + findLines.length).join('\n')
    if (removeIndentation(block) === normalizedFind) {
      yield block
    }
  }
}

export const EscapeNormalizedReplacer: Replacer = function* (content, find) {
  const unescapeString = (str: string): string => {
    return str.replace(/\\(n|t|r|'|"|`|\\|\n|\$)/g, (match, capturedChar) => {
      switch (capturedChar) {
        case 'n':
          return '\n'
        case 't':
          return '\t'
        case 'r':
          return '\r'
        case "'":
          return "'"
        case '"':
          return '"'
        case '`':
          return '`'
        case '\\':
          return '\\'
        case '\n':
          return '\n'
        case '$':
          return '$'
        default:
          return match
      }
    })
  }

  const unescapedFind = unescapeString(find)

  if (content.includes(unescapedFind)) {
    yield unescapedFind
  }

  const lines = content.split('\n')
  const findLines = unescapedFind.split('\n')

  for (let i = 0; i <= lines.length - findLines.length; i++) {
    const block = lines.slice(i, i + findLines.length).join('\n')
    const unescapedBlock = unescapeString(block)

    if (unescapedBlock === unescapedFind) {
      yield block
    }
  }
}

export const TrimmedBoundaryReplacer: Replacer = function* (content, find) {
  const trimmedFind = find.trim()

  if (trimmedFind === find) {
    return
  }

  if (content.includes(trimmedFind)) {
    yield trimmedFind
  }

  const lines = content.split('\n')
  const findLines = find.split('\n')

  for (let i = 0; i <= lines.length - findLines.length; i++) {
    const block = lines.slice(i, i + findLines.length).join('\n')

    if (block.trim() === trimmedFind) {
      yield block
    }
  }
}

export const ContextAwareReplacer: Replacer = function* (content, find) {
  const findLines = find.split('\n')
  if (findLines.length < 3) {
    return
  }

  if (findLines[findLines.length - 1] === '') {
    findLines.pop()
  }

  const contentLines = content.split('\n')

  const firstLine = findLines[0].trim()
  const lastLine = findLines[findLines.length - 1].trim()

  for (let i = 0; i < contentLines.length; i++) {
    if (contentLines[i].trim() !== firstLine) continue

    for (let j = i + 2; j < contentLines.length; j++) {
      if (contentLines[j].trim() === lastLine) {
        const blockLines = contentLines.slice(i, j + 1)
        const block = blockLines.join('\n')

        if (blockLines.length === findLines.length) {
          let matchingLines = 0
          let totalNonEmptyLines = 0

          for (let k = 1; k < blockLines.length - 1; k++) {
            const blockLine = blockLines[k].trim()
            const findLine = findLines[k].trim()

            if (blockLine.length > 0 || findLine.length > 0) {
              totalNonEmptyLines++
              if (blockLine === findLine) {
                matchingLines++
              }
            }
          }

          if (totalNonEmptyLines === 0 || matchingLines / totalNonEmptyLines >= 0.5) {
            yield block
            break
          }
        }
        break
      }
    }
  }
}

export const MultiOccurrenceReplacer: Replacer = function* (content, find) {
  let startIndex = 0

  while (true) {
    const index = content.indexOf(find, startIndex)
    if (index === -1) break

    yield find
    startIndex = index + find.length
  }
}

/**
 * All replacers in order of specificity
 */
export const ALL_REPLACERS: Replacer[] = [
  SimpleReplacer,
  LineTrimmedReplacer,
  BlockAnchorReplacer,
  WhitespaceNormalizedReplacer,
  IndentationFlexibleReplacer,
  EscapeNormalizedReplacer,
  TrimmedBoundaryReplacer,
  ContextAwareReplacer,
  MultiOccurrenceReplacer
]

/**
 * Replace oldString with newString in content using fuzzy matching
 */
export function replaceWithFuzzyMatch(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false
): string {
  if (oldString === newString) {
    throw new Error('old_string and new_string must be different')
  }

  let notFound = true

  for (const replacer of ALL_REPLACERS) {
    for (const search of replacer(content, oldString)) {
      // Replacers can yield the empty string: TrimmedBoundaryReplacer trims a
      // whitespace-only old_string to '' and content.includes('') is always
      // true, and LineTrimmedReplacer can yield the blank trailing line. An
      // empty candidate is always "found" (indexOf('') is 0), so replace_all
      // would interleave new_string between every character; the single-match
      // path only avoided that by accident (indexOf('') never equals
      // lastIndexOf('')). Skip empty candidates so neither path consumes one.
      if (search === '') continue
      const index = content.indexOf(search)
      if (index === -1) continue
      notFound = false
      if (replaceAll) {
        // split/join keeps newString literal. String.prototype.replaceAll
        // expands `$`-patterns ($&, $', $`, $$) in its replacement argument, so
        // a replacement that legitimately contains one would be rewritten to
        // the matched or surrounding text instead of being written verbatim.
        return content.split(search).join(newString)
      }
      const lastIndex = content.lastIndexOf(search)
      if (index !== lastIndex) continue
      return content.substring(0, index) + newString + content.substring(index + search.length)
    }
  }

  if (notFound) {
    throw new Error('old_string not found in content')
  }
  throw new Error(
    'Found multiple matches for old_string. Provide more surrounding lines in old_string to identify the correct match.'
  )
}

// ============================================================================
// Ripgrep Utilities
// ============================================================================

export interface RipgrepResult {
  ok: boolean
  stdout: string
  stderr: string
  /** `null` when ripgrep was killed by a signal, including the `timeoutMs` kill. */
  exitCode: number | null
}

export interface RipgrepOptions {
  /** Written to ripgrep's stdin; pass `-` as the search path to search it. */
  input?: string
  /** SIGKILL ripgrep after this many milliseconds. */
  timeoutMs?: number
}

export async function getRipgrepBinaryPath(): Promise<string> {
  return getBinaryPath('rg')
}

export async function runRipgrep(args: string[], options: RipgrepOptions = {}): Promise<RipgrepResult> {
  const ripgrepBinaryPath = await getRipgrepBinaryPath()

  return new Promise((resolve) => {
    const child = spawn(ripgrepBinaryPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...getBinaryExecutionEnv() },
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
    })
    const timer =
      options.timeoutMs === undefined ? undefined : setTimeout(() => child.kill('SIGKILL'), options.timeoutMs)

    let stdout = ''
    let stderr = ''

    child.stdout?.setEncoding('utf-8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.setEncoding('utf-8')
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })

    if (options.input !== undefined) {
      // ripgrep exits without draining stdin on a bad pattern; the resulting EPIPE would otherwise be unhandled.
      child.stdin?.on('error', () => {})
      child.stdin?.end(options.input)
    }

    child.on('error', () => {
      clearTimeout(timer)
      resolve({ ok: false, stdout: '', stderr: '', exitCode: null })
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: true, stdout, stderr, exitCode: code })
    })
  })
}

export interface RipgrepStreamResult {
  /** `false` when the ripgrep binary could not be started. */
  started: boolean
  /** `null` when ripgrep was killed: by the timeout, or because the consumer stopped reading early. */
  exitCode: number | null
  /** The first {@link RIPGREP_STDERR_LIMIT} characters of stderr. */
  stderr: string
  timedOut: boolean
}

export interface RipgrepStream {
  /** ripgrep's stdout, one line at a time. Leaving the loop early kills ripgrep. */
  lines: AsyncGenerator<string>
  /** Settles once ripgrep has exited. */
  result: Promise<RipgrepStreamResult>
}

export interface RipgrepStreamOptions {
  timeoutMs: number
  /**
   * Called synchronously for each decoded stderr line (without trailing LF or CR).
   * Returning `false` excludes the line from `result.stderr` before charging `RIPGREP_STDERR_LIMIT`.
   * The limit is measured in JavaScript string code units.
   */
  onStderrLine?: (line: string) => boolean | void
}

export async function streamRipgrep(args: string[], options: RipgrepStreamOptions): Promise<RipgrepStream> {
  const ripgrepBinaryPath = await getRipgrepBinaryPath()
  const child = spawn(ripgrepBinaryPath, args, {
    cwd: process.cwd(),
    env: { ...process.env, ...getBinaryExecutionEnv() },
    stdio: ['ignore', 'pipe', 'pipe']
  })

  let timedOut = false
  let stderr = ''
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, options.timeoutMs)

  child.stderr.setEncoding('utf-8')
  const appendStderr = (text: string) => {
    if (stderr.length < RIPGREP_STDERR_LIMIT) {
      stderr += text.slice(0, RIPGREP_STDERR_LIMIT - stderr.length)
    }
  }

  const { onStderrLine } = options
  if (onStderrLine) {
    let stderrPending = ''
    const handleStderrLine = (rawLine: string, terminated: boolean) => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (onStderrLine(line) !== false) {
        appendStderr(terminated ? `${line}\n` : line)
      }
    }
    child.stderr.on('data', (chunk: string) => {
      const lines = chunk.split('\n')
      lines[0] = stderrPending + lines[0]
      stderrPending = lines.pop() ?? ''
      for (const line of lines) {
        handleStderrLine(line, true)
      }
    })
    child.stderr.on('end', () => {
      // Drop any half-written fragment after a timeout kill, matching stdout handling below.
      if (stderrPending && !timedOut) {
        handleStderrLine(stderrPending, false)
      }
      stderrPending = ''
    })
  } else {
    child.stderr.on('data', (chunk: string) => {
      appendStderr(chunk)
    })
  }

  const result = new Promise<RipgrepStreamResult>((resolve) => {
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ started: false, exitCode: null, stderr, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ started: true, exitCode: code, stderr, timedOut })
    })
  })

  async function* readLines(): AsyncGenerator<string> {
    child.stdout.setEncoding('utf-8')
    let pending = ''
    try {
      for await (const chunk of child.stdout as AsyncIterable<string>) {
        // Split only the new chunk: re-splitting `pending + chunk` rescans a long line on every chunk.
        const lines = chunk.split('\n')
        lines[0] = pending + lines[0]
        pending = lines.pop() ?? ''
        yield* lines
      }
      // ripgrep newline-terminates every record, so a trailing fragment after the timeout kill is a half-written one.
      if (pending && !timedOut) yield pending
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
    }
  }

  return { lines: readLines(), result }
}

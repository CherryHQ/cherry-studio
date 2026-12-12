/**
 * Directory search — ripgrep + fuzzy matching.
 *
 * `listDirectory` and `listDirectoryEntries` are public. All ripgrep /
 * scoring internals are private.
 *
 * Two modes share one entry point, distinguished by `options.searchPattern`:
 *   - List mode (`searchPattern === '.'`, the default): enumerate the
 *     directory tree. No result cap by default — set `maxEntries` only when
 *     truncation is desired (e.g. autocomplete dropdowns).
 *   - Search mode (`searchPattern` is a user query): ripgrep enumerates
 *     eligible files before JS-side fuzzy matching and scoring. Caller
 *     controls `maxEntries` for the dropdown size.
 */

import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

import { loggerService } from '@logger'
import { getBinaryExecutionEnv } from '@main/utils/binaryEnv'
import { getBinaryPath } from '@main/utils/binaryResolver'
import type { AbsoluteFilePath, DirectoryEntry, DirectoryListOptions } from '@shared/types/file'

import { defaultRipgrepGlobArgs } from './gitignore'

const logger = loggerService.withContext('Utils:File:Search')

// `fuzzy` is an internal-only knob today (no shared-type field, no real
// caller toggles it). Kept in the resolved-options shape so existing branches
// stay literal-faithful to the legacy `FileStorage` implementation.
interface DirectoryListOptionsInternal extends DirectoryListOptions {
  fuzzy?: boolean
  respectGitignore?: boolean
}

type ResolvedOptions = Required<DirectoryListOptionsInternal>

const DEFAULT_DIRECTORY_LIST_OPTIONS: ResolvedOptions = {
  recursive: true,
  maxDepth: 10,
  includeHidden: false,
  includeFiles: true,
  includeDirectories: true,
  respectGitignore: true,
  // Was `20` in the legacy FileStorage impl — that turned list-mode calls
  // (ArtifactPane workspace tree) into silently-truncated 20-entry stubs.
  // Truncation is a search-mode concern; callers that want a cap pass
  // `maxEntries` explicitly.
  maxEntries: Number.MAX_SAFE_INTEGER,
  searchPattern: '.',
  fuzzy: true,
  followSymlinks: true
}

// ─── Scoring constants ─────────────────────────────────────────────────────

const SCORE_SEGMENT_MATCH = 60
const SCORE_FILENAME_CONTAINS = 80
const SCORE_FILENAME_STARTS = 100
const SCORE_CONSECUTIVE_CHAR = 15
const SCORE_WORD_BOUNDARY = 20
const PATH_LENGTH_PENALTY_FACTOR = 4

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  '.idea',
  '.vscode',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'coverage',
  '.cache'
])

// Results honor the caller's maxEntries; no pre-ranking truncation so exact
// matches beyond any enumeration window stay visible (see directory-tree and
// fuzzy-search contracts).

// Ripgrep exit code 2 with empty stdout is ambiguous: it covers both
// recoverable link traversal errors (dangling symlink ENOENT, ELOOP cycles)
// and fatal scan failures (permission denied on root, unreadable dir).
// Only the link family may degrade to an empty file list — the directory
// walk still skips dangling links and preserves cycle entries. Anything
// else must still throw so fatal scans stay visible.
//
// The trailing `(os error N)` code is authoritative and is read from the
// diagnostic message only: a path may itself contain a recoverable phrase
// (e.g. a directory named `logs from os error 2` or `file system loop`), so
// matching the whole stderr line would misclassify a permission error
// (`os error 13`) or a fatal error (`File name too long (os error 63)`) as
// recoverable. `extractDiagnostic()` isolates the message after the final
// `: ` separator before any code/phrase check, except for ripgrep's anchored
// `File system loop found:` cycle format whose embedded link paths may
// contain `: ` (kept whole — the anchored prefix proves the phrase is a
// diagnostic, not a pathname). When no trailing code is
// present, fall back to link-specific phrases and explicitly reject
// permission diagnostics. Unknown trailing codes also fall back to the phrase
// check (after rejecting permission diagnostics) so platform ELOOP variants
// beyond the known list are still tolerated when ripgrep phrases them as link
// errors.
const RECOVERABLE_LINK_ERROR_PATTERNS: RegExp[] = [
  /file system loop/i,
  /points to an ancestor/i,
  /no such file or directory/i,
  /cannot find the (file|path)/i,
  /too many levels of symbolic links/i
]

// 2 = ENOENT (dangling link, all platforms), 40 = ELOOP on Linux,
// 62 = ELOOP ("Too many levels of symbolic links") on macOS/BSD (ripgrep
// 14.1.1 emits `os error 62` for nested symlink loops on macOS).
const RECOVERABLE_OS_ERROR_CODES = new Set([2, 40, 62])

function extractTrailingOsErrorCode(line: string): number | null {
  const match = line.match(/os error (\d+)\)?\s*\.?\s*$/i)
  return match ? Number(match[1]) : null
}

// Ripgrep stderr lines embed the offending path (`rg: <path>: <diagnostic>`),
// so a directory name may itself contain a recoverable phrase (e.g.
// `./file system loop/...`). Phrase matching must only inspect the trailing
// diagnostic message, never the path prefix. The one exception is ripgrep's
// anchored cycle format (`rg: File system loop found: <link> points to an
// ancestor <target>`): the embedded link/target paths may themselves contain
// `: ` (e.g. `./sub: x/loop points to an ancestor ./sub: x`), so splitting
// on the last `: ` would truncate the diagnostic to the ancestor's tail and
// misclassify the cycle as fatal. Detect that anchored prefix first and keep
// the whole cycle diagnostic for phrase matching.
function extractDiagnostic(line: string): string {
  const trimmed = line.trim()
  const withoutRgPrefix = trimmed.replace(/^rg:\s*/i, '')
  if (/^file system loop found\s*:/i.test(withoutRgPrefix)) {
    return withoutRgPrefix
  }
  const separator = trimmed.lastIndexOf(': ')
  if (separator === -1) return trimmed
  const diagnostic = trimmed.slice(separator + 2).trim()
  return diagnostic || trimmed
}

function isRecoverableLinkError(stderr: string): boolean {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return false
  return lines.every((line) => {
    const diagnostic = extractDiagnostic(line)
    const code = extractTrailingOsErrorCode(diagnostic)
    if (code !== null && RECOVERABLE_OS_ERROR_CODES.has(code)) {
      return true
    }
    if (/permission denied|access is denied/i.test(diagnostic)) return false
    return RECOVERABLE_LINK_ERROR_PATTERNS.some((pattern) => pattern.test(diagnostic))
  })
}

// `defaultRipgrepGlobArgs()` is the single source of these patterns; both
// chokidar's `ignored` predicate and the post-scan filter consume the same
// defaults via `loadGitignorePredicate`. See `gitignore.ts` for the
// "single source of truth, three consumers" rationale.

// ─── Ripgrep binary + execution ────────────────────────────────────────────

// Ripgrep is a BinaryManager-managed tool: bundled into `cherry.bin` at boot
// and overridable by a mise-installed copy. `getBinaryPath('rg')` resolves
// that single source of truth (mise shim → cherry.bin); a bare `rg` fallback
// fails the existsSync check below, surfacing as "binary not available".
async function resolveRipgrepBinary(): Promise<string | null> {
  const binaryPath = await getBinaryPath('rg')
  return fs.existsSync(binaryPath) ? binaryPath : null
}

interface RipgrepResult {
  exitCode: number
  stdout: string
  stderr: string
}

async function executeRipgrep(args: string[], rootPath: string): Promise<RipgrepResult> {
  const ripgrepBinaryPath = await resolveRipgrepBinary()
  if (!ripgrepBinaryPath) {
    throw new Error('Ripgrep binary not available')
  }

  return new Promise((resolve, reject) => {
    const child = spawn(ripgrepBinaryPath, ['--no-config', '--ignore-case', ...args], {
      cwd: rootPath,
      env: { ...process.env, ...getBinaryExecutionEnv() },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let stdout = ''
    let stderr = ''

    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })

    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      // `code === null` happens when the process was killed by a signal
      // (SIGKILL / SIGTERM on OOM, parent crash, etc.). Coercing it to 0
      // would surface as "ripgrep exited successfully with no matches" =
      // an empty directory listing, which is indistinguishable from a real
      // empty result. Reject explicitly so callers can decide.
      if (code === null && signal !== null) {
        reject(new Error(`Ripgrep terminated by signal ${signal}: ${stderr || stdout}`))
        return
      }
      resolve({
        exitCode: code ?? 0,
        stdout,
        stderr
      })
    })

    child.on('error', (error: Error) => {
      reject(error)
    })
  })
}

function getUsableRipgrepOutput(result: RipgrepResult): string {
  if (result.exitCode < 2) return result.stdout

  const stderr = result.stderr.trim()
  if (!result.stdout.trim()) {
    // A top-level dangling link or self-cycle with no eligible regular files
    // exits 2 with empty stdout under `--follow` (base exits 1). The directory
    // walk can still skip the dangling link or preserve the cycle entry, so
    // degrade to an empty file list instead of failing the whole tree load.
    // Fatal scans (e.g. access-denied with no usable files) still throw.
    if (isRecoverableLinkError(stderr)) {
      logger.warn('Ripgrep reported recoverable link errors with no file output; continuing with empty file list', {
        exitCode: result.exitCode,
        stderr
      })
      return ''
    }
    throw new Error(`Ripgrep failed with exit code ${result.exitCode}: ${stderr || 'No output available'}`)
  }

  logger.warn('Ripgrep reported traversal errors; keeping available results', {
    exitCode: result.exitCode,
    stderr
  })

  return result.stdout
}

function buildRipgrepBaseArgs(options: ResolvedOptions, filenamePattern?: string): string[] {
  const args: string[] = ['--files']

  if (!options.respectGitignore) args.push('--no-ignore')

  if (options.followSymlinks) {
    // Without `--follow`, `rg --files` never descends into symlinked
    // directories (including NTFS junctions), so linked content is missing
    // from the initial scan. Cycle safety comes from `maxDepth` plus the
    // visited-target set in `searchDirectories` / post-scan classification.
    args.push('--follow')
  }

  if (options.includeHidden) {
    // ripgrep skips dotfiles by default; opt-in to surface them.
    args.push('--hidden')
  } else {
    args.push('--glob', '!.*')
  }

  if (filenamePattern && filenamePattern !== '.') args.push('--iglob', `*${filenamePattern}*`)
  args.push(...defaultRipgrepGlobArgs())

  if (!options.recursive) {
    args.push('--max-depth', '1')
  } else if (options.maxDepth > 0) {
    args.push('--max-depth', options.maxDepth.toString())
  }

  args.push('.')

  return args
}

// ─── Directory walk ────────────────────────────────────────────────────────

async function searchDirectories(
  resolvedPath: string,
  options: ResolvedOptions,
  currentDepth: number = 0,
  visited?: Set<string>
): Promise<string[]> {
  if (!options.includeDirectories) return []
  if (!options.recursive && currentDepth > 0) return []
  if (options.maxDepth > 0 && currentDepth >= options.maxDepth) return []

  // Lazily resolve the visited-target set so concurrent top-level callers
  // (fuzzy files + directories run in `Promise.all`) don't share state.
  // Entries are resolved (`realpath`) targets — lexical paths can alias the
  // same target through different links, which is exactly the cycle vector
  // (`sub/loop -> ..`, `C:\` loops, cross-mount repeats).
  let seen = visited
  if (!seen) {
    seen = new Set<string>()
    try {
      seen.add(await fs.promises.realpath(resolvedPath))
    } catch {
      seen.add(resolvedPath)
    }
  }

  const directories: string[] = []

  try {
    const entries = await fs.promises.readdir(resolvedPath, { withFileTypes: true })
    const searchPatternLower = options.searchPattern.toLowerCase()

    for (const entry of entries) {
      if (!options.includeHidden && entry.name.startsWith('.')) continue
      if (EXCLUDED_DIRS.has(entry.name)) continue

      const fullPath = path.join(resolvedPath, entry.name).replace(/\\/g, '/')

      // `Dirent.isDirectory()` is false for a symlink-to-directory (and
      // platform-dependent for NTFS junctions), so resolve link entries via
      // `stat` when following is enabled. When disabled, skip links outright.
      let isDir = entry.isDirectory()
      if (!isDir) {
        if (!entry.isSymbolicLink()) continue
        if (!options.followSymlinks) continue
        try {
          const targetStat = await fs.promises.stat(fullPath)
          if (!targetStat.isDirectory()) continue
          isDir = true
        } catch {
          // Broken symlink — nothing to traverse or classify.
          continue
        }
      } else if (!options.followSymlinks) {
        // `isDirectory() === true` still needs a link check for the opt-out
        // path: NTFS junctions may report as directories. A cheap `lstat`
        // filters genuine links without paying for a full `realpath`.
        try {
          if ((await fs.promises.lstat(fullPath)).isSymbolicLink()) continue
        } catch {
          continue
        }
      }
      if (!isDir) continue

      if (options.searchPattern === '.' || entry.name.toLowerCase().includes(searchPatternLower)) {
        directories.push(fullPath)
      }

      if (options.recursive && (options.maxDepth <= 0 || currentDepth < options.maxDepth)) {
        // Cycle guard: resolve the link target; already-seen *ancestors* are
        // listed (above) but never recursed into. The set tracks the current
        // ancestry stack (added before descent, removed after) so diamond
        // links to the same target each show content while true cycles
        // (`sub/loop -> ..`) terminate.
        let targetKey = fullPath
        try {
          targetKey = await fs.promises.realpath(fullPath)
        } catch {
          continue
        }
        if (seen.has(targetKey)) continue
        seen.add(targetKey)
        try {
          const subDirs = await searchDirectories(fullPath, options, currentDepth + 1, seen)
          directories.push(...subDirs)
        } finally {
          seen.delete(targetKey)
        }
      }
    }
  } catch (error) {
    logger.warn(`Failed to search directories in: ${resolvedPath}`, error as Error)
    if (currentDepth === 0) throw error
  }

  return directories
}

async function searchByFilename(resolvedPath: string, options: ResolvedOptions): Promise<string[]> {
  const files: string[] = []
  const directories: string[] = []

  if (options.includeFiles) {
    const args = buildRipgrepBaseArgs(options, options.searchPattern)
    const output = getUsableRipgrepOutput(await executeRipgrep(args, resolvedPath))

    files.push(...parseRipgrepPaths(output, resolvedPath))
  }

  if (options.includeDirectories) {
    directories.push(...(await searchDirectories(resolvedPath, options)))
  }

  // Directories first (alphabetical), then files (alphabetical).
  const sortedDirectories = directories.sort((a, b) => path.basename(a).localeCompare(path.basename(b)))
  const sortedFiles = files.sort((a, b) => path.basename(a).localeCompare(path.basename(b)))

  return [...sortedDirectories, ...sortedFiles].slice(0, options.maxEntries)
}

// ─── Fuzzy scoring ─────────────────────────────────────────────────────────

/**
 * Fuzzy match: every char in `query` appears in `text` in order (case-insensitive).
 * Example: "updater" matches "packages/update/src/node/updateController.ts".
 */
function isFuzzyMatch(text: string, query: string): boolean {
  const textLower = text.toLowerCase()
  const queryLower = query.toLowerCase()

  let i = 0
  let j = 0
  while (i < textLower.length && j < queryLower.length) {
    if (textLower[i] === queryLower[j]) j++
    i++
  }
  return j === queryLower.length
}

/**
 * Fuzzy match score (higher = better). Weighs segment matches, filename
 * prefix/contains, consecutive runs, word boundaries, with a log penalty
 * on path length so deeper paths don't dominate.
 */
function getFuzzyMatchScore(filePath: string, query: string): number {
  const pathLower = filePath.toLowerCase()
  const queryLower = query.toLowerCase()
  const fileName = filePath.split('/').pop() ?? ''
  const fileNameLower = fileName.toLowerCase()

  let score = 0

  const pathSegments = pathLower.split(/[/\\]/)
  let segmentMatchCount = 0
  for (const segment of pathSegments) {
    if (isFuzzyMatch(segment, queryLower)) segmentMatchCount++
  }
  score += segmentMatchCount * SCORE_SEGMENT_MATCH

  if (fileNameLower.startsWith(queryLower)) {
    score += SCORE_FILENAME_STARTS
  } else if (fileNameLower.includes(queryLower)) {
    score += SCORE_FILENAME_CONTAINS
  }

  let i = 0
  let j = 0
  let consecutiveCount = 0
  let maxConsecutive = 0
  while (i < pathLower.length && j < queryLower.length) {
    if (pathLower[i] === queryLower[j]) {
      consecutiveCount++
      maxConsecutive = Math.max(maxConsecutive, consecutiveCount)
      j++
    } else {
      consecutiveCount = 0
    }
    i++
  }
  score += maxConsecutive * SCORE_CONSECUTIVE_CHAR

  // Word-boundary bonus — only credit once to avoid inflating repeated patterns.
  const boundaryPrefix = queryLower.slice(0, Math.min(3, queryLower.length))
  const words = pathLower.split(/[/\\._-]/)
  for (const word of words) {
    if (word.startsWith(boundaryPrefix)) {
      score += SCORE_WORD_BOUNDARY
      break
    }
  }

  score -= Math.log(filePath.length + 1) * PATH_LENGTH_PENALTY_FACTOR

  return score
}

interface ScoredSearchEntry {
  path: string
  isDirectory: boolean
  score: number
}

function parseRipgrepPaths(output: string, rootPath: string): string[] {
  // Deduplicate exact lexical duplicates (cheap, contract-safe: unique results
  // are preserved). Nested directory aliases can amplify `--follow` output
  // into tens of thousands of rows; collapsing exact duplicates before
  // scoring bounds some of that work without dropping eligible candidates
  // (see directory-tree/fuzzy-search contracts — no pre-ranking truncation).
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const resolved = path.resolve(rootPath, line).replace(/\\/g, '/')
    if (seen.has(resolved)) continue
    seen.add(resolved)
    out.push(resolved)
  }
  return out
}

function scoreFuzzyPaths(
  paths: readonly string[],
  resolvedPath: string,
  query: string,
  isDirectory: boolean
): ScoredSearchEntry[] {
  return paths
    .map((entryPath) => ({ entryPath, relativePath: path.relative(resolvedPath, entryPath).replace(/\\/g, '/') }))
    .filter(({ relativePath }) => isFuzzyMatch(relativePath, query))
    .map(({ entryPath, relativePath }) => ({
      path: entryPath,
      isDirectory,
      score: getFuzzyMatchScore(relativePath, query)
    }))
}

function compareScoredSearchEntries(a: ScoredSearchEntry, b: ScoredSearchEntry): number {
  if (a.score !== b.score) return b.score - a.score
  if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
  return a.path.localeCompare(b.path)
}

async function searchFuzzyFiles(resolvedPath: string, options: ResolvedOptions): Promise<ScoredSearchEntry[]> {
  if (!options.includeFiles) return []
  const args = ['--no-require-git', ...buildRipgrepBaseArgs(options)]
  const output = getUsableRipgrepOutput(await executeRipgrep(args, resolvedPath))
  const candidatePaths = parseRipgrepPaths(output, resolvedPath)
  return scoreFuzzyPaths(candidatePaths, resolvedPath, options.searchPattern, false)
}

async function searchFuzzyDirectories(resolvedPath: string, options: ResolvedOptions): Promise<ScoredSearchEntry[]> {
  if (!options.includeDirectories) return []
  const directories = await searchDirectories(resolvedPath, { ...options, searchPattern: '.' })
  return scoreFuzzyPaths(directories, resolvedPath, options.searchPattern, true)
}

// ─── Main dispatch ─────────────────────────────────────────────────────────

async function listDirectoryWithRipgrep(resolvedPath: string, options: ResolvedOptions): Promise<string[]> {
  // Search mode w/ fuzzy: collect files and directories, then score globally.
  if (options.fuzzy && options.searchPattern && options.searchPattern !== '.') {
    const [files, directories] = await Promise.all([
      searchFuzzyFiles(resolvedPath, options),
      searchFuzzyDirectories(resolvedPath, options)
    ])
    return [...files, ...directories]
      .sort(compareScoredSearchEntries)
      .slice(0, options.maxEntries)
      .map((entry) => entry.path)
  }

  // List mode (searchPattern === '.') or non-fuzzy search: filename glob path.
  logger.debug('Searching by filename pattern', { pattern: options.searchPattern, path: resolvedPath })
  const filenameResults = await searchByFilename(resolvedPath, options)
  logger.debug('Found matches by filename', { count: filenameResults.length })
  return filenameResults.slice(0, options.maxEntries)
}

/**
 * List contents of a directory, with optional fuzzy / glob search.
 *
 * Returns a flat array of forward-slash-normalized paths. In list mode the
 * default maxEntries is `Number.MAX_SAFE_INTEGER` — no truncation. In search
 * mode the caller decides the cap via `options.maxEntries`.
 */
export async function listDirectory(
  dirPath: AbsoluteFilePath | string,
  options?: Omit<DirectoryListOptionsInternal, 'fuzzy'>
): Promise<string[]> {
  const mergedOptions: ResolvedOptions = {
    ...DEFAULT_DIRECTORY_LIST_OPTIONS,
    ...options
  }

  const resolvedPath = path.resolve(dirPath)

  const stat = await fs.promises.stat(resolvedPath).catch((error) => {
    logger.error(`Failed to access directory: ${resolvedPath}`, error as Error)
    throw error
  })

  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolvedPath}`)
  }

  if (mergedOptions.includeFiles && !(await resolveRipgrepBinary())) {
    throw new Error('Ripgrep binary not available')
  }

  return listDirectoryWithRipgrep(resolvedPath, mergedOptions)
}

/**
 * Like {@link listDirectory}, but classifies each entry as file vs directory in
 * the same round trip. Lets renderer callers (e.g. the artifact file tree's
 * lazy expansion) avoid a follow-up `isDirectory` IPC per entry — the `stat`s
 * happen here, batched on the main side, instead of N renderer→main calls.
 */
export async function listDirectoryEntries(
  dirPath: AbsoluteFilePath | string,
  options?: DirectoryListOptions
): Promise<DirectoryEntry[]> {
  const paths = await listDirectory(dirPath, options)
  const entries = await Promise.all(
    paths.map(async (entryPath) => {
      try {
        const stat = await fs.promises.stat(entryPath)
        return { path: entryPath as AbsoluteFilePath, isDirectory: stat.isDirectory() }
      } catch {
        // Entry vanished between listing and stat — drop it (matches the
        // renderer's old per-entry isDirectory failure handling).
        return null
      }
    })
  )
  return entries.filter((entry): entry is DirectoryEntry => entry !== null)
}

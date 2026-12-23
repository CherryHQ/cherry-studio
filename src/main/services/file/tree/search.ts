/**
 * Directory search — ripgrep + fuzzy matching.
 *
 * `listDirectory` and `listDirectoryEntries` are public. All ripgrep /
 * scoring internals are private.
 *
 * Two modes share one entry point, distinguished by `options.searchPattern`:
 *   - List mode (`searchPattern === '.'`, the default): enumerate the
 *     directory tree. Bounded by depth, timeout, and hard scan caps.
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
import { DIRECTORY_TREE_HARD_MAX_DEPTH, DIRECTORY_TREE_HARD_MAX_ENTRIES } from '@shared/utils/file'

import { defaultRipgrepGlobArgs } from './gitignore'

const logger = loggerService.withContext('Utils:File:Search')

export const SEARCH_DEFAULT_MAX_DEPTH = 10
export const SEARCH_HARD_MAX_DEPTH = DIRECTORY_TREE_HARD_MAX_DEPTH
export const SEARCH_DEFAULT_TIMEOUT_MS = 10_000
const MAX_RIPGREP_STDOUT_BYTES = 8 * 1024 * 1024
const MAX_RIPGREP_SCAN_LINES = DIRECTORY_TREE_HARD_MAX_ENTRIES
const MAX_SEARCH_DIRECTORIES = 5_000
const STAT_CONCURRENCY = 8

export interface DirectoryListResult {
  readonly paths: string[]
  readonly truncated: boolean
}

// `fuzzy` is an internal-only knob today (no shared-type field, no real
// caller toggles it). Kept in the resolved-options shape so existing branches
// stay literal-faithful to the legacy `FileStorage` implementation.
interface DirectoryListOptionsInternal extends DirectoryListOptions {
  fuzzy?: boolean
  respectGitignore?: boolean
  timeoutMs?: number
  maxDirs?: number
  signal?: AbortSignal
}

type ResolvedOptions = Required<Omit<DirectoryListOptionsInternal, 'signal'>> & {
  signal?: AbortSignal
}

const DEFAULT_DIRECTORY_LIST_OPTIONS: Omit<ResolvedOptions, 'signal'> = {
  recursive: true,
  maxDepth: SEARCH_DEFAULT_MAX_DEPTH,
  includeHidden: false,
  includeFiles: true,
  includeDirectories: true,
  respectGitignore: true,
  maxEntries: DIRECTORY_TREE_HARD_MAX_ENTRIES,
  searchPattern: '.',
  fuzzy: true,
  timeoutMs: SEARCH_DEFAULT_TIMEOUT_MS,
  maxDirs: MAX_SEARCH_DIRECTORIES
}

// ─── Concurrency helper ────────────────────────────────────────────────────

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  let nextIndex = 0
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await mapper(items[index])
    }
  }
  await Promise.all(Array.from({ length: workerCount }, runWorker))
  return results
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

// ─── Ripgrep binary + execution ────────────────────────────────────────────

async function resolveRipgrepBinary(): Promise<string | null> {
  const binaryPath = await getBinaryPath('rg')
  return fs.existsSync(binaryPath) ? binaryPath : null
}

interface RipgrepResult {
  exitCode: number
  stdout: string
  stderr: string
  truncated: boolean
}

interface RipgrepExecutionLimits {
  timeoutMs: number
  maxBytes: number
  maxLines: number
  signal?: AbortSignal
}

function trimToLastCompleteLine(text: string): string {
  const lastNewline = text.lastIndexOf('\n')
  return lastNewline >= 0 ? text.slice(0, lastNewline + 1) : ''
}

function createAbortError(): Error {
  const error = new Error('Directory scan aborted')
  error.name = 'AbortError'
  return error
}

async function executeRipgrep(
  args: string[],
  rootPath: string,
  limits: RipgrepExecutionLimits
): Promise<RipgrepResult> {
  if (limits.signal?.aborted) throw createAbortError()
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
    let stdoutBytes = 0
    let lineCount = 0
    let capped = false
    let timedOut = false
    let aborted = false
    let settled = false

    const terminateChild = () => {
      try {
        child.kill?.('SIGTERM')
      } catch {
        // Ignore ESRCH if the child already exited.
      }
    }

    const onAbort = () => {
      if (settled) return
      aborted = true
      terminateChild()
    }
    limits.signal?.addEventListener('abort', onAbort, { once: true })

    const timer =
      limits.timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return
            timedOut = true
            terminateChild()
          }, limits.timeoutMs)
        : undefined
    timer?.unref?.()

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      limits.signal?.removeEventListener('abort', onAbort)
    }

    child.stdout.setEncoding('utf8').on('data', (rawChunk: string | Buffer) => {
      if (capped || timedOut || aborted) return
      const chunk = typeof rawChunk === 'string' ? rawChunk : rawChunk.toString('utf8')
      const chunkBytes = Buffer.byteLength(chunk, 'utf8')
      let chunkLines = 0
      for (let i = 0; i < chunk.length; i++) {
        if (chunk.charCodeAt(i) === 10) chunkLines++
      }
      if (stdoutBytes + chunkBytes > limits.maxBytes || lineCount + chunkLines > limits.maxLines) {
        const remainingLines = Math.max(0, limits.maxLines - lineCount)
        const remainingBytes = Math.max(0, limits.maxBytes - stdoutBytes)
        if (remainingLines > 0 && remainingBytes > 0) {
          let endIndex = 0
          let takenLines = 0
          for (let i = 0; i < chunk.length && takenLines < remainingLines; i++) {
            if (chunk.charCodeAt(i) === 10) {
              takenLines++
              endIndex = i + 1
            }
          }
          const slice = chunk.slice(0, Math.min(endIndex, remainingBytes))
          stdout += slice
          stdoutBytes += Buffer.byteLength(slice, 'utf8')
          lineCount += takenLines
        }
        capped = true
        terminateChild()
        return
      }
      stdout += chunk
      stdoutBytes += chunkBytes
      lineCount += chunkLines
    })

    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 32_768) stderr += chunk
    })

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted) {
        reject(createAbortError())
        return
      }
      if (capped || timedOut) {
        logger.warn('Ripgrep scan stopped at safety limit; returning partial results', {
          rootPath,
          capped,
          timedOut,
          lineCount,
          stdoutBytes
        })
        resolve({
          exitCode: 0,
          stdout: trimToLastCompleteLine(stdout),
          stderr,
          truncated: true
        })
        return
      }
      if (code === null && signal !== null) {
        reject(new Error(`Ripgrep terminated by signal ${signal}: ${stderr || stdout}`))
        return
      }
      resolve({
        exitCode: code ?? 0,
        stdout,
        stderr,
        truncated: false
      })
    })

    child.on('error', (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })
  })
}

function getUsableRipgrepOutput(result: RipgrepResult): { stdout: string; truncated: boolean } {
  if (result.exitCode < 2) {
    return { stdout: result.stdout, truncated: result.truncated }
  }

  const stderr = result.stderr.trim()
  if (!result.stdout.trim()) {
    throw new Error(`Ripgrep failed with exit code ${result.exitCode}: ${stderr || 'No output available'}`)
  }

  logger.warn('Ripgrep reported traversal errors; keeping available results', {
    exitCode: result.exitCode,
    stderr
  })

  return { stdout: result.stdout, truncated: true }
}

function buildRipgrepBaseArgs(options: ResolvedOptions, filenamePattern?: string): string[] {
  const args: string[] = ['--files']

  if (!options.respectGitignore) args.push('--no-ignore')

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
  } else {
    args.push('--max-depth', options.maxDepth.toString())
  }

  args.push('.')

  return args
}

// ─── Directory walk ────────────────────────────────────────────────────────

interface DirectoryWalkBudget {
  visitedDirs: number
  truncated: boolean
  readonly maxDirs: number
  readonly deadline: number
  readonly signal?: AbortSignal
}

async function searchDirectories(
  resolvedPath: string,
  options: ResolvedOptions,
  budget: DirectoryWalkBudget,
  currentDepth: number = 0
): Promise<string[]> {
  if (!options.includeDirectories) return []
  if (!options.recursive && currentDepth > 0) return []
  if (currentDepth >= options.maxDepth) return []
  if (budget.signal?.aborted) throw createAbortError()
  if (budget.visitedDirs >= budget.maxDirs || Date.now() >= budget.deadline) {
    budget.truncated = true
    return []
  }
  budget.visitedDirs += 1

  const directories: string[] = []

  try {
    const entries = await fs.promises.readdir(resolvedPath, { withFileTypes: true })
    const searchPatternLower = options.searchPattern.toLowerCase()

    for (const entry of entries) {
      if (budget.signal?.aborted) throw createAbortError()
      if (!entry.isDirectory()) continue
      if (!options.includeHidden && entry.name.startsWith('.')) continue
      if (EXCLUDED_DIRS.has(entry.name)) continue
      if (budget.visitedDirs >= budget.maxDirs || Date.now() >= budget.deadline) {
        budget.truncated = true
        break
      }

      const fullPath = path.join(resolvedPath, entry.name).replace(/\\/g, '/')

      if (options.searchPattern === '.' || entry.name.toLowerCase().includes(searchPatternLower)) {
        directories.push(fullPath)
      }

      if (options.recursive && currentDepth + 1 < options.maxDepth) {
        const subDirs = await searchDirectories(fullPath, options, budget, currentDepth + 1)
        directories.push(...subDirs)
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    logger.warn(`Failed to search directories in: ${resolvedPath}`, error as Error)
    if (currentDepth === 0) throw error
  }

  return directories
}

function createDirectoryWalkBudget(options: ResolvedOptions): DirectoryWalkBudget {
  return {
    visitedDirs: 0,
    truncated: false,
    maxDirs: options.maxDirs,
    deadline: Date.now() + options.timeoutMs,
    signal: options.signal
  }
}

function createRipgrepLimits(options: ResolvedOptions, maxLines: number): RipgrepExecutionLimits {
  return {
    timeoutMs: options.timeoutMs,
    maxBytes: MAX_RIPGREP_STDOUT_BYTES,
    maxLines,
    signal: options.signal
  }
}

async function searchByFilename(resolvedPath: string, options: ResolvedOptions): Promise<DirectoryListResult> {
  const files: string[] = []
  const directories: string[] = []
  let truncated = false

  if (options.includeFiles) {
    const args = buildRipgrepBaseArgs(options, options.searchPattern)
    const maxLines = Math.min(Math.max(1, options.maxEntries), MAX_RIPGREP_SCAN_LINES)
    const usable = getUsableRipgrepOutput(
      await executeRipgrep(args, resolvedPath, createRipgrepLimits(options, maxLines))
    )
    if (usable.truncated) truncated = true
    files.push(...parseRipgrepPaths(usable.stdout, resolvedPath))
  }

  if (options.includeDirectories) {
    const dirBudget = createDirectoryWalkBudget(options)
    directories.push(...(await searchDirectories(resolvedPath, options, dirBudget)))
    if (dirBudget.truncated) truncated = true
  }

  // Directories first (alphabetical), then files (alphabetical).
  const sortedDirectories = directories.sort((a, b) => path.basename(a).localeCompare(path.basename(b)))
  const sortedFiles = files.sort((a, b) => path.basename(a).localeCompare(path.basename(b)))
  const combined = [...sortedDirectories, ...sortedFiles]

  return {
    paths: combined.slice(0, options.maxEntries),
    truncated: truncated || combined.length > options.maxEntries
  }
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
  return output
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => path.resolve(rootPath, line).replace(/\\/g, '/'))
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

async function searchFuzzyFiles(
  resolvedPath: string,
  options: ResolvedOptions
): Promise<{ entries: ScoredSearchEntry[]; truncated: boolean }> {
  if (!options.includeFiles) return { entries: [], truncated: false }
  const args = ['--no-require-git', ...buildRipgrepBaseArgs(options)]
  const usable = getUsableRipgrepOutput(
    await executeRipgrep(args, resolvedPath, createRipgrepLimits(options, MAX_RIPGREP_SCAN_LINES))
  )
  return {
    entries: scoreFuzzyPaths(
      parseRipgrepPaths(usable.stdout, resolvedPath),
      resolvedPath,
      options.searchPattern,
      false
    ),
    truncated: usable.truncated
  }
}

async function searchFuzzyDirectories(
  resolvedPath: string,
  options: ResolvedOptions
): Promise<{ entries: ScoredSearchEntry[]; truncated: boolean }> {
  if (!options.includeDirectories) return { entries: [], truncated: false }
  const dirBudget = createDirectoryWalkBudget(options)
  const directories = await searchDirectories(resolvedPath, { ...options, searchPattern: '.' }, dirBudget)
  return {
    entries: scoreFuzzyPaths(directories, resolvedPath, options.searchPattern, true),
    truncated: dirBudget.truncated
  }
}

// ─── Main dispatch ─────────────────────────────────────────────────────────

async function listDirectoryWithRipgrep(resolvedPath: string, options: ResolvedOptions): Promise<DirectoryListResult> {
  // Search mode w/ fuzzy: collect files and directories, then score globally.
  if (options.fuzzy && options.searchPattern && options.searchPattern !== '.') {
    const [files, directories] = await Promise.all([
      searchFuzzyFiles(resolvedPath, options),
      searchFuzzyDirectories(resolvedPath, options)
    ])
    const combined = [...files.entries, ...directories.entries].sort(compareScoredSearchEntries)
    return {
      paths: combined.slice(0, options.maxEntries).map((entry) => entry.path),
      truncated: files.truncated || directories.truncated || combined.length > options.maxEntries
    }
  }

  // List mode (searchPattern === '.') or non-fuzzy search: filename glob path.
  logger.debug('Searching by filename pattern', { pattern: options.searchPattern, path: resolvedPath })
  const filenameResults = await searchByFilename(resolvedPath, options)
  logger.debug('Found matches by filename', {
    count: filenameResults.paths.length,
    truncated: filenameResults.truncated
  })
  return filenameResults
}

function resolveBoundedMaxDepth(rawMaxDepth: number | undefined): number {
  if (rawMaxDepth === undefined || rawMaxDepth <= 0) return SEARCH_DEFAULT_MAX_DEPTH
  return Math.min(rawMaxDepth, SEARCH_HARD_MAX_DEPTH)
}

function resolveBoundedMaxEntries(rawMaxEntries: number | undefined): number {
  if (rawMaxEntries === undefined || rawMaxEntries <= 0) return DIRECTORY_TREE_HARD_MAX_ENTRIES
  return Math.min(rawMaxEntries, DIRECTORY_TREE_HARD_MAX_ENTRIES)
}

function resolveBoundedMaxDirs(rawMaxDirs: number | undefined): number {
  if (rawMaxDirs === undefined || rawMaxDirs <= 0) return MAX_SEARCH_DIRECTORIES
  return Math.min(rawMaxDirs, MAX_SEARCH_DIRECTORIES)
}

/**
 * Like {@link listDirectory}, but also reports whether any scan cap, timeout,
 * directory-walk budget, or entry limit truncated the result.
 */
export async function listDirectoryWithMeta(
  dirPath: AbsoluteFilePath | string,
  options?: Omit<DirectoryListOptionsInternal, 'fuzzy'>
): Promise<DirectoryListResult> {
  const mergedOptions: ResolvedOptions = {
    ...DEFAULT_DIRECTORY_LIST_OPTIONS,
    ...options,
    maxDepth: resolveBoundedMaxDepth(options?.maxDepth),
    maxEntries: resolveBoundedMaxEntries(options?.maxEntries),
    maxDirs: resolveBoundedMaxDirs(options?.maxDirs),
    timeoutMs: options?.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : SEARCH_DEFAULT_TIMEOUT_MS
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
 * List contents of a directory, with optional fuzzy / glob search.
 *
 * Returns a flat array of forward-slash-normalized paths. Both depth and scan
 * volume are strictly bounded to prevent unbounded traversal on large roots.
 */
export async function listDirectory(
  dirPath: AbsoluteFilePath | string,
  options?: Omit<DirectoryListOptionsInternal, 'fuzzy'>
): Promise<string[]> {
  const { paths } = await listDirectoryWithMeta(dirPath, options)
  return paths
}

/**
 * Like {@link listDirectory}, but classifies each entry as file vs directory in
 * the same round trip with bounded stat concurrency.
 */
export async function listDirectoryEntries(
  dirPath: AbsoluteFilePath | string,
  options?: DirectoryListOptions
): Promise<DirectoryEntry[]> {
  const paths = await listDirectory(dirPath, options)
  const entries = await mapWithConcurrency(paths, STAT_CONCURRENCY, async (entryPath) => {
    try {
      const stat = await fs.promises.stat(entryPath)
      return { path: entryPath as AbsoluteFilePath, isDirectory: stat.isDirectory() }
    } catch {
      return null
    }
  })
  return entries.filter((entry): entry is DirectoryEntry => entry !== null)
}

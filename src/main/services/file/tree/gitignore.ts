/**
 * `.gitignore`-based ignore predicate for `DirectoryTreeBuilder`.
 *
 * **Single source of truth, three consumers.** The predicate built here is
 * consulted by:
 *   - chokidar's `ignored` option (watcher path)
 *   - the builder's post-scan filter (belt-and-suspenders for chokidar
 *     races on `node_modules`-heavy repos)
 *   - ripgrep's `-g !pattern` arguments at initial-scan time, derived from
 *     the same `DEFAULT_IGNORE_PATTERNS` via `defaultRipgrepGlobArgs()`
 *
 * Three layers, one constant. Previously the ripgrep `-g` list lived
 * separately in `search.ts` and drifted from the chokidar predicate —
 * `.DS_Store` / `node_modules` created **after** mount slipped past
 * chokidar even though ripgrep filtered them at scan time.
 *
 * The `.git` directory is always force-added because git itself doesn't
 * list its own internal dir in `.gitignore`, but watching it is both
 * pointless and expensive (chokidar would open one FD per packed-ref /
 * hooks / objects subdir on every commit). The force-add happens last so
 * a user-side `!.git` cannot un-ignore it.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import ignore, { type Ignore } from 'ignore'

import { loggerService } from '@logger'

const logger = loggerService.withContext('file/tree/gitignore')

/**
 * Default exclusions applied to every workspace — VCS / build artifacts /
 * OS metadata files. Patterns follow gitignore syntax (trailing `/`
 * means "directory only"). User `.gitignore` rules are applied **after**
 * these so a deliberate `!node_modules` etc. still wins.
 */
const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  // macOS / Windows OS noise
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  // Common build / dependency caches
  'node_modules/',
  'dist/',
  'build/',
  '.next/',
  '.nuxt/',
  'coverage/',
  '.cache/',
  // Editor metadata
  '.vscode/',
  '.idea/'
]

/**
 * Convert `DEFAULT_IGNORE_PATTERNS` into ripgrep `-g !pattern` arguments.
 * Directory patterns (trailing `/`) produce `!**\/dir/**`, file patterns
 * produce `!**\/name`. `.git` is always force-excluded last.
 *
 * Single bridge from gitignore-syntax defaults to ripgrep CLI; callers in
 * `search.ts` use this instead of maintaining a parallel exclude list.
 */
export function defaultRipgrepGlobArgs(): string[] {
  const args: string[] = []
  for (const pattern of DEFAULT_IGNORE_PATTERNS) {
    if (pattern.endsWith('/')) {
      args.push('-g', `!**/${pattern.slice(0, -1)}/**`)
    } else {
      args.push('-g', `!**/${pattern}`)
    }
  }
  args.push('-g', '!**/.git/**')
  return args
}

export interface GitignorePredicate {
  /** True if the absolute path should be excluded from scan/watch. */
  (absPath: string): boolean
  readonly rules: readonly string[]
}

/**
 * Build a case-sensitive predicate for the defaults and `.git/`, or load the
 * root `.gitignore` and match defaults, user rules, and forced `.git` case-insensitively.
 * A missing or unreadable `.gitignore` leaves the exclusions in place.
 * Returns `null` if matcher construction fails.
 */
export async function loadGitignorePredicate(
  rootPath: string,
  respectGitignore = true
): Promise<GitignorePredicate | null> {
  const normalizedRoot = rootPath.replace(/\\/g, '/').replace(/\/+$/, '')
  let raw: string | null = null
  if (respectGitignore) {
    try {
      raw = await readFile(path.join(normalizedRoot, '.gitignore'), 'utf8')
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        logger.warn(`Could not read .gitignore under ${normalizedRoot} (${code ?? 'unknown'})`, err as Error)
      }
    }
  }

  const rules = [
    ...DEFAULT_IGNORE_PATTERNS,
    ...(raw ? raw.split(/\r\n|\r|\n/) : []),
    respectGitignore ? '.git' : '.git/'
  ]
  let ig: Ignore
  try {
    ig = respectGitignore ? ignore() : ignore({ ignorecase: false })
    ig.add(rules)
  } catch (err) {
    logger.warn(`Failed to parse .gitignore under ${normalizedRoot}`, err as Error)
    return null
  }

  const predicate = (absPath: string) => {
    const normalized = absPath.replace(/\\/g, '/')
    if (normalized === normalizedRoot) return false
    if (!normalized.startsWith(`${normalizedRoot}/`)) return false
    const rel = normalized.slice(normalizedRoot.length + 1)
    if (!rel) return false
    return ig.ignores(rel)
  }
  return Object.assign(predicate, { rules })
}

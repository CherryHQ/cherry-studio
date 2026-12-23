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
  (absPath: string, isDir?: boolean): boolean
  readonly rules: readonly string[]
}

/**
 * Build a predicate from `${rootPath}/.gitignore`.
 *
 * Always returns at least a `.git`-only predicate; the result is `null`
 * **only** if the `ignore` library itself fails to construct. Callers
 * therefore cannot treat `null` as "no exclusion at all" — `.git` must
 * stay excluded regardless of whether the user's `.gitignore` parsed.
 *
 * A missing `.gitignore` is not an error (returns the `.git`-only
 * predicate). EACCES / EIO on the read is logged as a warning so the
 * operator can debug permission / filesystem problems, but the predicate
 * is still produced so `.git` stays excluded.
 *
 * Async by design: `.gitignore` may live on a slow filesystem (network
 * share, fuse, …), so callers must await this off the main-process event
 * loop rather than block startup with a sync read.
 */
export async function loadGitignorePredicate(rootPath: string): Promise<GitignorePredicate | null> {
  const normalizedInput = rootPath.replace(/\\/g, '/')
  const normalizedRoot =
    normalizedInput === '/' || /^[A-Za-z]:\/$/.test(normalizedInput)
      ? normalizedInput
      : normalizedInput.replace(/\/+$/, '')
  const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`
  const gitignorePath = `${prefix}.gitignore`
  let raw: string | null = null
  try {
    raw = await readFile(gitignorePath, 'utf8')
  } catch (err) {
    // ENOENT = no `.gitignore` at all, which is expected and benign.
    // EACCES / EIO / other = the file exists but we couldn't read it;
    // worth logging so a confused operator (or a future incident) can
    // trace why `.gitignore` rules silently stopped applying.
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      logger.warn(`Could not read .gitignore under ${normalizedRoot} (${code ?? 'unknown'})`, err as Error)
    }
  }

  const rules = [...DEFAULT_IGNORE_PATTERNS, ...(raw ? raw.split(/\r\n|\r|\n/) : []), '.git']
  let ig: Ignore
  try {
    ig = ignore()
    ig.add(rules)
  } catch (err) {
    logger.warn(`Failed to parse .gitignore under ${normalizedRoot}`, err as Error)
    return null
  }

  const predicate = (absPath: string, isDir = false) => {
    const normalized = absPath.replace(/\\/g, '/')
    if (normalized === normalizedRoot) return false
    if (!normalized.startsWith(prefix)) return false
    const rel = normalized.slice(prefix.length)
    if (!rel) return false
    return ig.ignores(isDir && !rel.endsWith('/') ? `${rel}/` : rel)
  }
  return Object.assign(predicate, { rules })
}

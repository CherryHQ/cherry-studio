import path from 'path'

import { application } from '@application'
import { isMac, isWin } from '@main/core/platform'

import { getBundledGitDir } from './bundledGit'

/**
 * Layout and environment primitives for Cherry-managed binaries — where the
 * binaries live and what Cherry injects into a child process's env, independent
 * of how the base env is obtained. Two scenarios consume these: the **execution**
 * path (running installed binaries; see `shellEnv.ts`, which captures the user's
 * real shell env first) and the **install** path (the mise install subprocess;
 * see `BinaryManager.buildIsolatedEnv`, which isolates the user's env). Kept
 * free of `shellEnv` / `BinaryManager` imports so both can share these
 * primitives without pulling in the other's machinery.
 */

/**
 * Collapse a list of PATH segments to unique entries, first occurrence wins.
 * On Windows the compare is case-insensitive (the filesystem is), so `C:\Foo`
 * and `c:\foo` fold together; elsewhere it is case-sensitive. Blank segments
 * are dropped. Order is preserved — never sorted — because it is load-bearing
 * on Windows, where the shims dir must stay ahead of the system PATH.
 *
 * The single home for this canonicalization: both `mergeBinaryExecutionEnv`
 * here and `shellEnv.appendCherryToolDirsToPath` run it back-to-back on the
 * same PATH during shell capture, so they must agree byte-for-byte.
 */
export function dedupePathSegments(segments: string[]): string[] {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const segment of segments) {
    // NUL bytes make child_process.spawn throw on `env.Path`; strip them.
    const trimmed = segment.replaceAll('\u0000', '').trim()
    if (!trimmed) continue
    const canonical = canonicalPathSegment(trimmed)
    if (seen.has(canonical)) continue
    seen.add(canonical)
    unique.push(trimmed)
  }
  return unique
}

/**
 * Canonical form used only for duplicate detection. `path.normalize` preserves a
 * trailing separator, so `C:\Tools\` and `C:\Tools` compare unequal although
 * they name one directory; dropping it collapses such spellings. A bare root
 * keeps its separator — on Windows `C:` is drive-relative while `C:\` is the
 * drive root, and on POSIX an empty result would mean `/`.
 */
function canonicalPathSegment(segment: string): string {
  const unquoted = isWin ? segment.trim().replace(/^"(.*)"$/u, '$1') : segment.trim()
  const normalized = isWin ? path.normalize(unquoted).toLowerCase() : path.normalize(unquoted)
  // Strip only the platform's own trailing separator. On POSIX a backslash is an
  // ordinary filename character, so `/usr/bin\` must stay distinct from `/usr/bin`
  // rather than being collapsed into it by the trailing-separator rule.
  const trailingSep = isWin ? /\\+$/ : /\/+$/
  const stripped = normalized.replace(trailingSep, '')
  if (stripped.length === 0) return normalized
  if (isWin && /^[a-z]:$/i.test(stripped)) return normalized
  return stripped
}

/** Root dir for Cherry-managed mise data, shims, and the isolated home. */
function binaryDataDir(): string {
  return application.getPath('feature.binary.data')
}

/** The mise shims dir — where installed-tool shim executables land. */
export function getBinaryShimsDir(): string {
  return path.join(binaryDataDir(), 'shims')
}

/**
 * Directories that hold Cherry-managed binaries, in resolution order:
 * mise shims first (user-installed wins), then `cherry.bin` (bundled fallback).
 *
 * Single source of truth for the binary path layout — `getBinaryPath()`
 * (binaryResolver.ts) and the PATH-appending logic in `shellEnv.ts` consume this. Do not hand-join
 * `cherry.bin` / `feature.binary.data` elsewhere.
 */
export function getBinarySearchDirs(): string[] {
  return [getBinaryShimsDir(), application.getPath('cherry.bin')]
}

/**
 * Env injected into every process that *runs* a managed binary (the CLIs, the
 * mise shims, ripgrep, …). Carries only `MISE_*` so the shims resolve against
 * Cherry's isolated mise data dir.
 *
 * Deliberately does NOT relocate `HOME`/`XDG_*`: the tools we launch
 * (claude/codex/gemini/qwen, the OpenClaw gateway) must read the user's real
 * home for their config and credentials. HOME/XDG isolation belongs only to the
 * mise *install* subprocess — see `getBinaryIsolatedHomeEnv()`.
 */
export function getBinaryExecutionEnv(): Record<string, string> {
  const dataDir = binaryDataDir()
  return {
    MISE_DATA_DIR: dataDir,
    MISE_CONFIG_DIR: path.join(dataDir, 'config'),
    MISE_CACHE_DIR: application.getPath('feature.binary.data.cache'),
    MISE_STATE_DIR: path.join(dataDir, 'state'),
    MISE_SHIMS_DIR: getBinaryShimsDir(),
    // rustup owns rust's binaries, so they live outside MISE_DATA_DIR. Both the
    // install subprocess and every launched tool must agree on where, or the
    // rustup proxies re-download the whole toolchain into the user's real home.
    MISE_RUSTUP_HOME: application.getPath('feature.binary.data.isolated.rustup'),
    MISE_CARGO_HOME: application.getPath('feature.binary.data.isolated.cargo'),
    MISE_YES: '1',
    MISE_NO_ANALYTICS: '1',
    MISE_EXPERIMENTAL: '1'
  }
}

/**
 * `HOME`/`XDG_*` relocated into Cherry's isolated binary data dir. Used ONLY by
 * the mise install subprocess (`BinaryManager.buildIsolatedEnv`) so mise and the
 * package managers it drives cannot read user-level config/creds
 * (`~/.npmrc`, `~/.netrc`, …). Never fold this into the shared execution env, or
 * the launched CLIs read their config/creds from the isolated dir and appear
 * logged-out on every run.
 */
export function getBinaryIsolatedHomeEnv(): Record<string, string> {
  const dataDir = binaryDataDir()
  const env: Record<string, string> = {
    HOME: path.join(dataDir, 'home'),
    XDG_CONFIG_HOME: path.join(dataDir, 'xdg', 'config'),
    XDG_CACHE_HOME: path.join(dataDir, 'xdg', 'cache'),
    XDG_STATE_HOME: path.join(dataDir, 'xdg', 'state')
  }
  /**
   * @quirk macos-uv-cache-no-spaces: Inject space-free UV_CACHE_DIR on macOS when isolated XDG_CACHE_HOME contains whitespace (e.g. Application Support)
   * @why PyMuPDF sdist Unix builds interpolate cache-local paths into an unquoted shell command that breaks on spaces in macOS Application Support
   * @revisit Remove once PyMuPDF/BabelDOC sdist builds properly quote Unix cache paths or ship prebuilt wheels for all targets
   */
  if (isMac && /\s/u.test(env.XDG_CACHE_HOME)) {
    const uvCacheDir = application.getPath('feature.binary.data.uv_cache')
    if (!/\s/u.test(uvCacheDir)) env.UV_CACHE_DIR = uvCacheDir
  }
  // On Windows, mise's aqua backend runs Sigstore/TUF verification, which resolves
  // its cache/config dirs from %LOCALAPPDATA%/%APPDATA%. The install subprocess
  // strips the user's real values (they aren't in MISE_PASSTHROUGH_ENV), so without
  // these the verify step fails with "Could not determine cache directory" (#16719).
  // Point them into the isolated data dir alongside HOME/XDG.
  if (isWin) {
    env.LOCALAPPDATA = application.getPath('feature.binary.data.isolated.localappdata')
    env.APPDATA = application.getPath('feature.binary.data.isolated.appdata')
  }
  return env
}

/** Return true when a Windows PATH segment points into a Store `Microsoft\WindowsApps` alias directory. */
export function isWindowsAppsPathSegment(segment: string): boolean {
  const unquoted = segment.trim().replace(/^"(.*)"$/u, '$1')
  if (!unquoted) return false
  const parts = path
    .normalize(unquoted.replaceAll('\\', '/'))
    .split(/[/\\]+/)
    .filter(Boolean)
    .map((part) => part.toLowerCase())
  return parts.some((part, index) => index > 0 && part === 'windowsapps' && parts[index - 1] === 'microsoft')
}

export interface PathTiers {
  override?: string[]
  beforeWindowsApps?: string[]
  fallback?: string[]
  exclude?: string[]
}

export interface BinaryExecutionEnvOptions {
  beforeWindowsApps?: string[]
  fallback?: string[]
}

/**
 * Merge PATH segments in strict precedence order:
 * `override` -> user entries before `WindowsApps` -> `beforeWindowsApps` ->
 * remaining user entries starting at `WindowsApps` -> `fallback`, excluding `exclude`.
 */
export function mergeTieredPath(env: Record<string, string>, tiers: PathTiers): Record<string, string> {
  const pathSeparator = isWin ? ';' : path.delimiter
  // Windows env keys are case-insensitive, so gather all PATH casings and collapse
  // them to a single key to avoid stale duplicates shadowing the child PATH.
  const pathLikeKeys = Object.keys(env).filter((key) => key.toLowerCase() === 'path')
  const pathKey = pathLikeKeys[0] || (isWin ? 'Path' : 'PATH')
  const callerSegments = pathLikeKeys.flatMap((key) => (env[key] || '').split(pathSeparator))
  const override = tiers.override ?? []
  const beforeWindowsApps = tiers.beforeWindowsApps ?? []
  const fallback = tiers.fallback ?? []
  const windowsAppsIndex = isWin ? callerSegments.findIndex(isWindowsAppsPathSegment) : -1
  const callerBefore = windowsAppsIndex >= 0 ? callerSegments.slice(0, windowsAppsIndex) : callerSegments
  const callerFromWindowsApps = windowsAppsIndex >= 0 ? callerSegments.slice(windowsAppsIndex) : []
  const excluded = new Set((tiers.exclude ?? []).map(canonicalPathSegment))

  const pathValue = dedupePathSegments([
    ...override,
    ...callerBefore,
    ...beforeWindowsApps,
    ...callerFromWindowsApps,
    ...fallback
  ])
    .filter((entry) => !excluded.has(canonicalPathSegment(entry)))
    .join(pathSeparator)

  const merged = { ...env }
  for (const key of pathLikeKeys) delete merged[key]
  merged[pathKey] = pathValue
  if (!isWin) merged.PATH = pathValue
  return merged
}

/** Prepend PATH entries without changing the caller's other environment variables. */
export function mergePathPrefixes(env: Record<string, string>, prefixes: string[]): Record<string, string> {
  return mergeTieredPath(env, { override: prefixes })
}

/** Append fallback PATH entries without changing the caller's other environment variables. */
export function mergePathSuffixes(
  env: Record<string, string>,
  suffixes: string[],
  excludedEntries: string[] = []
): Record<string, string> {
  return mergeTieredPath(env, { fallback: suffixes, exclude: excludedEntries })
}

// `extraPathPrefixes` are prepended after the mise shims dir but before the
// caller's existing PATH — used by the mise install subprocess to put mise's own
// dir on PATH so a re-exec'd child mise resolves.
export function mergeBinaryExecutionEnv(
  env: Record<string, string>,
  extraPathPrefixes: string[] = [],
  options: BinaryExecutionEnvOptions = {}
): Record<string, string> {
  const binaryEnv = getBinaryExecutionEnv()
  return {
    ...mergeTieredPath(env, {
      override: [binaryEnv.MISE_SHIMS_DIR, ...extraPathPrefixes],
      beforeWindowsApps: options.beforeWindowsApps,
      fallback: options.fallback
    }),
    ...binaryEnv
  }
}

/**
 * Append the bundled MinGit dir (Windows-only; null elsewhere) to the tail of
 * every PATH-cased key so a launched CLI resolves a bare `git` as a last resort
 * while any git already on PATH keeps winning (#16402).
 */
export function appendBundledGitPathTail(env: Record<string, string>): void {
  const gitDir = getBundledGitDir()
  if (!gitDir) return
  const merged = mergeTieredPath(env, { fallback: [gitDir] })
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') delete env[key]
  }
  Object.assign(env, merged)
}

import { realpath } from 'node:fs/promises'
import path from 'node:path'

/**
 * What one Agent adds to the base sandbox. Only these fields are read; anything else an overlay
 * carries is ignored.
 */
export interface SandboxOverlay {
  readonly allowedDomains?: readonly string[]
  readonly deniedDomains?: readonly string[]
  readonly writablePaths?: readonly string[]
  readonly readablePaths?: readonly string[]
}

/**
 * A runtime-neutral sandbox for one session: no network except `allowedDomains`, writes limited to
 * the session's own paths and `writablePaths`, and nothing under the home directory readable except
 * `readablePaths`. Strict allowlisting, approval to leave the sandbox, and the absence of Apple
 * Events, Unix socket and nested user namespace access are invariants of every adapter, so the
 * policy has no field for them. Exception: the MXC adapter on macOS allows Unix sockets inside
 * writable paths.
 *
 * Every adapter names each field when it translates the policy, so a new field cannot reach one
 * runtime and not the other.
 */
export interface SandboxPolicy {
  readonly allowedDomains: readonly string[]
  readonly deniedDomains: readonly string[]
  /** The overlay's writable paths; each runtime grants the session's own paths itself. */
  readonly writablePaths: readonly string[]
  /** Everything a contained command may read; under the home directory nothing else is readable. */
  readonly readablePaths: readonly string[]
}

/** What a runtime knows about one connection when it resolves the sandbox. */
export interface SandboxSession {
  readonly homeDir: string
  /** Paths the runtime lets the session write besides the overlay's: workspace, Agent data, temp. */
  readonly sessionPaths: readonly string[]
  readonly logsDir: string
  /** The session `PATH` before filtering. */
  readonly path: string | undefined
}

export interface ResolvedSandbox {
  readonly policy: SandboxPolicy
  /** The session `PATH` without the entries a session could plant a binary in. */
  readonly trustedPath: string
}

const SANDBOX_ENV_ALLOWLIST = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TERM',
  'TZ',
  'COLORTERM'
])

/**
 * Whether a contained command may inherit this environment variable. Contained calls run without a
 * card and their output reaches the model, so every runtime passes them only these, never secrets.
 */
export function isSandboxSafeEnvKey(key: string): boolean {
  return SANDBOX_ENV_ALLOWLIST.has(key) || key.startsWith('LC_')
}

const BASE_SANDBOX_POLICY = { allowedDomains: [], deniedDomains: [], writablePaths: [] } as const

const SHELL_STARTUP_FILES = new Set([
  '.bash_login',
  '.bash_profile',
  '.bashrc',
  '.profile',
  '.zlogin',
  '.zprofile',
  '.zshenv',
  '.zshrc'
])

// Git treats an unreadable global config as fatal, so every git command would fail without these.
const GIT_CONFIG_FILES = ['.gitconfig', '.config/git/config', '.config/git/ignore', '.config/git/attributes']

/**
 * Merges an Agent's overlay into the base policy for one connection. Returns `undefined` when the
 * Agent declares no overlay; the caller drops the result when its runtime has no working sandbox.
 */
export async function resolveSandbox(
  overlay: SandboxOverlay | undefined,
  session: SandboxSession
): Promise<ResolvedSandbox | undefined> {
  if (!overlay) return undefined
  const { homeDir } = session
  const deniedDomains = unique([...BASE_SANDBOX_POLICY.deniedDomains, ...(overlay.deniedDomains ?? [])])
  const writablePaths = unique([...BASE_SANDBOX_POLICY.writablePaths, ...(overlay.writablePaths ?? [])])
    .map((entry) => expandHome(entry, homeDir))
    .filter((entry): entry is string => entry !== undefined && !isProtectedWritePath(entry, homeDir))
  const trustedPath = await trustedSandboxPath(session.path, [...session.sessionPaths, ...writablePaths])
  const readablePaths = unique([
    ...session.sessionPaths,
    ...writablePaths,
    session.logsDir,
    // A login PATH may list the home directory itself; it stays searchable but never becomes a read grant.
    ...trustedPath
      .split(path.delimiter)
      .map((entry) => expandHome(entry, homeDir))
      .filter((entry): entry is string => entry !== undefined && !containsHome(entry, homeDir)),
    ...GIT_CONFIG_FILES.map((file) => path.posix.join(homeDir, file)),
    ...(overlay.readablePaths ?? [])
      .map((entry) => expandHome(entry, homeDir))
      .filter((entry): entry is string => entry !== undefined && !containsHome(entry, homeDir))
  ])
  return {
    policy: {
      allowedDomains: unique([...BASE_SANDBOX_POLICY.allowedDomains, ...(overlay.allowedDomains ?? [])]).filter(
        (domain) => !deniedDomains.includes(domain)
      ),
      deniedDomains,
      writablePaths,
      readablePaths
    },
    trustedPath
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function expandHome(entry: string, homeDir: string): string | undefined {
  const expanded = entry === '~' || entry.startsWith('~/') ? path.posix.join(homeDir, entry.slice(1)) : entry
  return path.posix.isAbsolute(expanded) ? trimTrailingSlash(path.posix.normalize(expanded)) : undefined
}

function trimTrailingSlash(entry: string): string {
  return entry === '/' ? entry : entry.replace(/\/+$/, '')
}

function containsHome(entry: string, homeDir: string): boolean {
  const home = trimTrailingSlash(path.posix.normalize(homeDir))
  return entry === '/' || entry === home || home.startsWith(`${entry}/`)
}

function isProtectedWritePath(entry: string, homeDir: string): boolean {
  const home = trimTrailingSlash(path.posix.normalize(homeDir))
  const isStartupFile = path.posix.dirname(entry) === home && SHELL_STARTUP_FILES.has(path.posix.basename(entry))
  return containsHome(entry, homeDir) || isStartupFile
}

/**
 * Keeps only the `PATH` entries a session cannot plant a binary in: empty and relative entries
 * (which resolve against a working directory) and entries inside `untrustedRoots`, such as the
 * workspace, are dropped. A sandboxed command and the sandbox's own dependencies are looked up here.
 */
export async function trustedSandboxPath(
  value: string | undefined,
  untrustedRoots: readonly string[]
): Promise<string> {
  const roots = [
    ...new Set([
      ...untrustedRoots.map((root) => path.resolve(root)),
      ...(await Promise.all(untrustedRoots.map(canonicalPath)))
    ])
  ]
  const inside = (target: string) =>
    roots.some((root) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep))
  const kept = await Promise.all(
    (value ?? '').split(path.delimiter).map(async (entry) => {
      if (!path.isAbsolute(entry)) return undefined
      // A link inside a root can be repointed later, so the spelling counts as well as the target.
      return inside(path.resolve(entry)) || inside(await canonicalPath(entry)) ? undefined : entry
    })
  )
  return kept.filter((entry): entry is string => entry !== undefined).join(path.delimiter)
}

// Resolves symlinks through the deepest existing ancestor, so a missing entry under a linked
// directory still maps to where a later write would land.
async function canonicalPath(target: string): Promise<string> {
  const absolute = path.resolve(target)
  try {
    return await realpath(absolute)
  } catch {
    const parent = path.dirname(absolute)
    return parent === absolute ? absolute : path.join(await canonicalPath(parent), path.basename(absolute))
  }
}

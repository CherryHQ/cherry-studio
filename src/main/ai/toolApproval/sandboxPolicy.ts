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
}

/**
 * A runtime-neutral sandbox for one session: no network except `allowedDomains`, writes limited to
 * the session workspace, the Agent data directory, the temp directory and `writablePaths`. Strict
 * allowlisting, approval to leave the sandbox, and the absence of Apple Events, Unix socket and
 * nested user namespace access are invariants of every adapter, so the policy has no field for them.
 * Exception: the MXC adapter on macOS allows Unix sockets inside writable paths.
 */
export interface SandboxPolicy {
  readonly allowedDomains: readonly string[]
  readonly deniedDomains: readonly string[]
  readonly writablePaths: readonly string[]
}

const BASE_SANDBOX_POLICY: SandboxPolicy = { allowedDomains: [], deniedDomains: [], writablePaths: [] }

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

/**
 * Merges an Agent's overlay into the base policy. Returns `undefined` when the Agent declares no
 * overlay or its runtime reports no working sandbox on this machine.
 */
export function resolveSandboxPolicy(
  overlay: SandboxOverlay | undefined,
  homeDir: string,
  available: boolean
): SandboxPolicy | undefined {
  if (!overlay || !available) return undefined
  const deniedDomains = unique([...BASE_SANDBOX_POLICY.deniedDomains, ...(overlay.deniedDomains ?? [])])
  return {
    allowedDomains: unique([...BASE_SANDBOX_POLICY.allowedDomains, ...(overlay.allowedDomains ?? [])]).filter(
      (domain) => !deniedDomains.includes(domain)
    ),
    deniedDomains,
    writablePaths: unique([...BASE_SANDBOX_POLICY.writablePaths, ...(overlay.writablePaths ?? [])])
      .map((entry) => expandHome(entry, homeDir))
      .filter((entry): entry is string => entry !== undefined && !isProtectedWritePath(entry, homeDir))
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

function isProtectedWritePath(entry: string, homeDir: string): boolean {
  const home = trimTrailingSlash(path.posix.normalize(homeDir))
  const containsHome = entry === '/' || entry === home || home.startsWith(`${entry}/`)
  const isStartupFile = path.posix.dirname(entry) === home && SHELL_STARTUP_FILES.has(path.posix.basename(entry))
  return containsHome || isStartupFile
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

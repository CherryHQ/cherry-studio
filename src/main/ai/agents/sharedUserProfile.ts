import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'

import { agentDataDirectoryPath } from './agentDataDirectory'
import { hasSubstantiveIdentityContent, USER_CONTENT_THRESHOLD } from './bootstrap'

const logger = loggerService.withContext('SharedUserProfile')

/** Sibling profiles larger than this are never inherited by a new Agent. */
const MAX_SHARED_USER_PROFILE_BYTES = 1_000_000

export interface SharedUserProfileSource {
  agentId: string
  /** Absolute path of the source Agent's `USER.md`. */
  userPath: string
  content: string
  mtimeMs: number
}

export interface ResolveSharedUserProfileOptions {
  /** Agent ids that must never be a source (the new Agent itself, built-in Agents). */
  excludeAgentIds?: Iterable<string>
  /**
   * When provided, only these Agent ids may be a source. Creation passes the
   * ids of Agents that still exist, are not trashed, and were never
   * channel-linked, so a deleted Agent's retained directory — or a profile
   * possibly written during external channel onboarding — can never become
   * a new Agent's inheritance source. Omitting it keeps the filesystem-only
   * behaviour used by isolated resolver tests.
   */
  eligibleAgentIds?: Iterable<string>
}

/**
 * Find the sibling Agent whose `USER.md` a brand-new Agent should inherit.
 *
 * This is the user-level inheritance path for #25615: until a canonical
 * shared-memory store exists (#15669), durable user facts live in each
 * Agent's own `USER.md`, so a new Agent records the newest substantive one
 * as its deferred source — presented by its first desktop bootstrap for
 * confirmation instead of re-asking name/preferences/use cases. Creation
 * copies no content into the new Agent.
 *
 * Only real, non-symlink agent directories under `agentsDataRoot` qualify;
 * dot-directories (runtime homes such as `.claude`/`.pi`) and the `system`
 * workspace root are skipped, as are excluded ids. When `eligibleAgentIds`
 * is given, directories outside that active-Agent allowlist are skipped too.
 * A candidate counts only when its `USER.md` is a real file with substantive
 * (non-template) content. The newest such profile wins; ties break on agent
 * id for determinism.
 *
 * Candidates are ordered by file metadata first and read newest-first until
 * the first substantive profile, so a large library never retains every
 * sibling profile's contents just to pick one.
 *
 * Best-effort by contract: any read failure skips that candidate (or yields
 * `undefined` for the root), so creation proceeds without a source rather than failing.
 */
export async function resolveSharedUserProfile(
  agentsDataRoot: string,
  options: ResolveSharedUserProfileOptions = {}
): Promise<SharedUserProfileSource | undefined> {
  const excluded = new Set(options.excludeAgentIds ?? [])
  const eligible = options.eligibleAgentIds === undefined ? undefined : new Set(options.eligibleAgentIds)
  let rootStat
  try {
    rootStat = await lstat(agentsDataRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('Shared user profile lookup failed', {
        error: error instanceof Error ? error.message : String(error)
      })
    }
    return undefined
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return undefined

  let entries
  try {
    entries = await readdir(agentsDataRoot, { withFileTypes: true })
  } catch (error) {
    logger.warn('Shared user profile lookup failed', { error: error instanceof Error ? error.message : String(error) })
    return undefined
  }

  const candidates: SharedUserProfileCandidate[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'system' || excluded.has(entry.name)) continue
    if (eligible && !eligible.has(entry.name)) continue
    const candidate = await statSiblingUserProfile(agentsDataRoot, entry.name)
    if (candidate) candidates.push(candidate)
  }
  if (candidates.length === 0) return undefined

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.agentId.localeCompare(b.agentId))
  for (const candidate of candidates) {
    const source = await readSiblingUserProfile(candidate)
    if (source) return source
  }
  return undefined
}

/**
 * Read one recorded source Agent's profile by id, under the same substantive,
 * size, and non-symlink rules as {@link resolveSharedUserProfile}. Desktop
 * bootstrap uses this to present a deferred inheritance source (#25615): the
 * content is read from the source at first-conversation time, never copied
 * into the new Agent's own files at creation.
 */
export async function readSharedUserProfileSource(
  agentsDataRoot: string,
  agentId: string
): Promise<SharedUserProfileSource | undefined> {
  const candidate = await statSiblingUserProfile(agentsDataRoot, agentId)
  return candidate ? readSiblingUserProfile(candidate) : undefined
}

interface SharedUserProfileCandidate {
  agentId: string
  userPath: string
  mtimeMs: number
}

async function statSiblingUserProfile(
  agentsDataRoot: string,
  agentId: string
): Promise<SharedUserProfileCandidate | undefined> {
  let agentDataPath: string
  try {
    agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
  } catch {
    return undefined
  }

  // The deferred single-source lookup must re-run the same directory checks
  // as the scan in `resolveSharedUserProfile`: a source directory replaced
  // by a symbolic link/junction after creation must never be followed into
  // an arbitrary location (#25615 review). Checking the root and the Agent
  // directory with `lstat` rejects a substituted final component, and the
  // realpath parent check also rejects a junction whose target sits outside
  // the Agents data root even when `lstat` semantics differ by platform.
  try {
    const [rootStat, agentStat] = await Promise.all([lstat(agentsDataRoot), lstat(agentDataPath)])
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return undefined
    if (!agentStat.isDirectory() || agentStat.isSymbolicLink()) return undefined
    const [resolvedRoot, resolvedAgentPath] = await Promise.all([realpath(agentsDataRoot), realpath(agentDataPath)])
    if (path.dirname(resolvedAgentPath) !== resolvedRoot) return undefined
  } catch {
    return undefined
  }

  // Filenames are case-insensitive on disk (see agentMemory's resolveFileCI);
  // prefer the canonical spelling when both exist.
  let names: string[]
  try {
    names = await readdir(agentDataPath)
  } catch {
    return undefined
  }
  const userName = names.includes('USER.md') ? 'USER.md' : names.find((name) => name.toLowerCase() === 'user.md')
  if (!userName) return undefined
  const userPath = path.join(agentDataPath, userName)

  try {
    const fileStat = await lstat(userPath)
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return undefined
    if (fileStat.size > MAX_SHARED_USER_PROFILE_BYTES) return undefined
    return { agentId, userPath, mtimeMs: fileStat.mtimeMs }
  } catch {
    return undefined
  }
}

async function readSiblingUserProfile(
  candidate: SharedUserProfileCandidate
): Promise<SharedUserProfileSource | undefined> {
  const { agentId, userPath } = candidate
  let handle
  try {
    const flags = isWin ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW
    handle = await open(userPath, flags)
    const openedStat = await handle.stat()
    if (!openedStat.isFile()) return undefined
    // The file may have grown past the cap between stat and open.
    if (openedStat.size > MAX_SHARED_USER_PROFILE_BYTES) return undefined
    const content = (await handle.readFile('utf-8')).trim()
    if (!hasSubstantiveIdentityContent(content, USER_CONTENT_THRESHOLD)) return undefined
    return { agentId, userPath, content, mtimeMs: openedStat.mtimeMs }
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

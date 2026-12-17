import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'

import { agentDataDirectoryPath } from './agentDataDirectory'
import { hasSubstantiveIdentityContent, USER_CONTENT_THRESHOLD } from './bootstrap'

const logger = loggerService.withContext('SharedUserProfile')

/** Sibling profiles larger than this are not seeded into a new Agent. */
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
}

/**
 * Find the sibling Agent whose `USER.md` a brand-new Agent should inherit.
 *
 * This is the user-level inheritance path for #25615: until a canonical
 * shared-memory store exists (#15669), durable user facts live in each
 * Agent's own `USER.md`, so a new Agent copies the newest substantive one
 * instead of re-asking name/preferences/use cases in its first conversation.
 *
 * Only real, non-symlink agent directories under `agentsDataRoot` qualify;
 * dot-directories (runtime homes such as `.claude`/`.pi`) and the `system`
 * workspace root are skipped, as are excluded ids. A candidate counts only
 * when its `USER.md` is a real file with substantive (non-template) content.
 * The newest such profile wins; ties break on agent id for determinism.
 *
 * Best-effort by contract: any read failure skips that candidate (or yields
 * `undefined` for the root), so creation proceeds unseeded rather than failing.
 */
export async function resolveSharedUserProfile(
  agentsDataRoot: string,
  options: ResolveSharedUserProfileOptions = {}
): Promise<SharedUserProfileSource | undefined> {
  const excluded = new Set(options.excludeAgentIds ?? [])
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

  const candidates: SharedUserProfileSource[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'system' || excluded.has(entry.name)) continue
    const candidate = await readSiblingUserProfile(agentsDataRoot, entry.name)
    if (candidate) candidates.push(candidate)
  }
  if (candidates.length === 0) return undefined

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.agentId.localeCompare(b.agentId))
  return candidates[0]
}

async function readSiblingUserProfile(
  agentsDataRoot: string,
  agentId: string
): Promise<SharedUserProfileSource | undefined> {
  let agentDataPath: string
  try {
    agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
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

  let handle
  try {
    const fileStat = await lstat(userPath)
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) return undefined
    if (fileStat.size > MAX_SHARED_USER_PROFILE_BYTES) return undefined

    const flags = isWin ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW
    handle = await open(userPath, flags)
    const openedStat = await handle.stat()
    if (!openedStat.isFile()) return undefined
    const content = (await handle.readFile('utf-8')).trim()
    if (!hasSubstantiveIdentityContent(content, USER_CONTENT_THRESHOLD)) return undefined
    return { agentId, userPath, content, mtimeMs: openedStat.mtimeMs }
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

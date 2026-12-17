import { open, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { ensureDir, isPathInside, lstat, mkdir, realpath, removeDir } from '@main/utils/file'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'

const logger = loggerService.withContext('AgentDataDirectory')

const AGENT_DATA_FILES = ['SOUL.md', 'USER.md'] as const

function asAbsolutePath(value: string): AbsoluteFilePath {
  return AbsoluteFilePathSchema.parse(value)
}

async function lstatIfExists(targetPath: string) {
  try {
    return await lstat(asAbsolutePath(targetPath))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function resolveRealOrNearestExistingPath(targetPath: string): Promise<AbsoluteFilePath> {
  const absoluteTargetPath = asAbsolutePath(path.resolve(targetPath))
  try {
    return await realpath(absoluteTargetPath)
  } catch {
    let currentPath = asAbsolutePath(path.dirname(absoluteTargetPath))

    while (true) {
      try {
        const realCurrentPath = await realpath(currentPath)
        return asAbsolutePath(
          path.normalize(path.join(realCurrentPath, path.relative(currentPath, absoluteTargetPath)))
        )
      } catch {
        const parentPath = asAbsolutePath(path.dirname(currentPath))
        if (parentPath === currentPath) return absoluteTargetPath
        currentPath = parentPath
      }
    }
  }
}

/**
 * Validate a path in Data/Agents without following symbolic links in the
 * managed root or any path component below it.
 */
export async function assertAgentStoragePath(agentsDataRoot: string, targetPath: string): Promise<void> {
  const root = asAbsolutePath(path.resolve(agentsDataRoot))
  const target = asAbsolutePath(path.resolve(targetPath))
  if (target !== root && !isPathInside(target, root)) {
    throw new Error(`Agent storage path escapes its root: ${target}`)
  }

  const rootStat = await lstatIfExists(root)
  if (!rootStat?.isDirectory || rootStat.isSymbolicLink) {
    throw new Error(`Agent storage root must be a real directory: ${root}`)
  }

  let current = root
  const relative = path.relative(root, target)
  for (const segment of relative ? relative.split(path.sep) : []) {
    current = asAbsolutePath(path.join(current, segment))
    const currentStat = await lstatIfExists(current)
    if (!currentStat) break
    if (currentStat.isSymbolicLink) {
      throw new Error(`Agent storage path contains a symbolic link: ${current}`)
    }
    if (current !== target && !currentStat.isDirectory) {
      throw new Error(`Agent storage path parent is not a directory: ${current}`)
    }
  }

  const [realRoot, realTarget] = await Promise.all([
    resolveRealOrNearestExistingPath(root),
    resolveRealOrNearestExistingPath(target)
  ])
  if (realTarget !== realRoot && !isPathInside(realTarget, realRoot)) {
    throw new Error(`Agent storage path resolves outside its root: ${target}`)
  }
}

/**
 * Validate a Data/Agents path is contained by the root AND a real directory.
 * `assertAgentStoragePath` deliberately skips the final component, so a regular
 * file at the target would pass it.
 */
export async function assertAgentStorageDirectory(agentsDataRoot: string, targetPath: string): Promise<void> {
  await assertAgentStoragePath(agentsDataRoot, targetPath)
  const targetStat = await lstat(asAbsolutePath(path.resolve(targetPath)))
  if (!targetStat.isDirectory || targetStat.isSymbolicLink) {
    throw new Error(`Agent storage directory must be a real directory: ${targetPath}`)
  }
}

/** Ensure a Data/Agents path is a real directory contained by the Agent storage root. */
export async function ensureAgentStorageDirectory(agentsDataRoot: string, targetPath: string): Promise<void> {
  await ensureDir(asAbsolutePath(path.resolve(agentsDataRoot)))
  await assertAgentStoragePath(agentsDataRoot, targetPath)
  await ensureDir(asAbsolutePath(path.resolve(targetPath)))
  await assertAgentStoragePath(agentsDataRoot, targetPath)
  const targetStat = await lstat(asAbsolutePath(path.resolve(targetPath)))
  if (!targetStat.isDirectory || targetStat.isSymbolicLink) {
    throw new Error(`Agent storage directory must be a real directory: ${targetPath}`)
  }
}

function assertAgentId(agentId: string): void {
  if (!agentId || agentId === '.' || agentId === '..' || agentId.toLowerCase() === 'system' || /[\\/]/.test(agentId)) {
    throw new Error(`Invalid agent id for data directory: ${agentId}`)
  }
}

export function agentDataDirectoryPath(agentsDataRoot: string, agentId: string): string {
  assertAgentId(agentId)
  return path.join(agentsDataRoot, agentId)
}

async function ensureEmptyFile(filePath: string): Promise<void> {
  const existing = await lstatIfExists(filePath)
  if (existing) {
    if (!existing.isFile || existing.isSymbolicLink) {
      throw new Error(`Agent data file must be a real file: ${filePath}`)
    }
    return
  }
  try {
    const handle = await open(filePath, 'wx', 0o600)
    await handle.close()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error

    const racedFile = await lstatIfExists(filePath)
    if (!racedFile?.isFile || racedFile.isSymbolicLink) {
      throw new Error(`Agent data file must be a real file: ${filePath}`)
    }
  }
}

export async function ensureAgentDataDirectory(
  agentsDataRoot: string,
  agentId: string,
  options: { createFiles?: boolean } = {}
): Promise<string> {
  const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
  await ensureAgentStorageDirectory(agentsDataRoot, agentDataPath)
  await ensureAgentStorageDirectory(agentsDataRoot, path.join(agentDataPath, 'memory'))

  if (options.createFiles !== false) {
    for (const filename of AGENT_DATA_FILES) {
      await ensureEmptyFile(path.join(agentDataPath, filename))
    }
  }

  await assertAgentDataDirectory(agentsDataRoot, agentId)
  return agentDataPath
}

export interface CreateAgentDataDirectoryResult {
  agentDataPath: string
  /** Whether an inherited `USER.md` seed was actually written; false when no seed was requested or the write failed. */
  userProfileSeeded: boolean
}

export async function createAgentDataDirectory(
  agentsDataRoot: string,
  agentId: string,
  /** Sibling `USER.md` content inherited at creation (#25615); best-effort — a failed seed never fails creation. */
  options: { userProfileContent?: string } = {}
): Promise<string> {
  const { agentDataPath } = await createAgentDataDirectoryWithSeedResult(agentsDataRoot, agentId, options)
  return agentDataPath
}

/**
 * Like {@link createAgentDataDirectory}, but reports whether the inherited
 * profile seed landed. Creation uses this so it only records the seed's
 * source Agent when the new `USER.md` really holds the inherited content;
 * a failed seed creates the Agent unseeded and must not claim provenance
 * (a later local profile would otherwise activate write-back to that source).
 */
export async function createAgentDataDirectoryWithSeedResult(
  agentsDataRoot: string,
  agentId: string,
  options: { userProfileContent?: string } = {}
): Promise<CreateAgentDataDirectoryResult> {
  const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
  await ensureAgentStorageDirectory(agentsDataRoot, agentsDataRoot)
  await assertAgentStoragePath(agentsDataRoot, agentDataPath)
  if (await lstatIfExists(agentDataPath)) {
    throw new Error(`Agent data directory already exists: ${agentDataPath}`)
  }

  await mkdir(asAbsolutePath(agentDataPath))
  try {
    await ensureAgentDataDirectory(agentsDataRoot, agentId)
    let userProfileSeeded = false
    if (options.userProfileContent) {
      try {
        await writeFile(path.join(agentDataPath, 'USER.md'), options.userProfileContent, 'utf-8')
        userProfileSeeded = true
      } catch (error) {
        logger.warn('Failed to seed inherited user profile', {
          agentId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    return { agentDataPath, userProfileSeeded }
  } catch (error) {
    await removeAgentDataDirectory(agentsDataRoot, agentId).catch(() => undefined)
    throw error
  }
}

export async function assertAgentDataDirectory(agentsDataRoot: string, agentId: string): Promise<string> {
  const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
  await assertAgentStoragePath(agentsDataRoot, agentDataPath)

  const rootStat = await lstatIfExists(agentDataPath)
  if (!rootStat?.isDirectory || rootStat.isSymbolicLink) {
    throw new Error(`Agent data directory must be a real directory: ${agentDataPath}`)
  }

  const memoryPath = path.join(agentDataPath, 'memory')
  const memoryStat = await lstatIfExists(memoryPath)
  if (!memoryStat?.isDirectory || memoryStat.isSymbolicLink) {
    throw new Error(`Agent memory directory must be a real directory: ${memoryPath}`)
  }

  for (const filename of AGENT_DATA_FILES) {
    const filePath = path.join(agentDataPath, filename)
    const fileStat = await lstatIfExists(filePath)
    if (fileStat && (!fileStat.isFile || fileStat.isSymbolicLink)) {
      throw new Error(`Agent data file must be a real file: ${filePath}`)
    }
  }
  return agentDataPath
}

export async function removeAgentStorageSubdirectory(agentsDataRoot: string, targetPath: string): Promise<void> {
  const root = asAbsolutePath(path.resolve(agentsDataRoot))
  const target = asAbsolutePath(path.resolve(targetPath))
  if (!isPathInside(target, root)) {
    throw new Error(`Refusing to recursively remove the Agent storage root or an outside path: ${target}`)
  }

  const targetStat = await lstatIfExists(target)
  if (!targetStat) return
  await assertAgentStoragePath(root, target)
  if (!targetStat.isDirectory || targetStat.isSymbolicLink) {
    throw new Error(`Refusing to recursively remove unsafe agent storage path: ${target}`)
  }
  await removeDir(target)
}

export async function removeAgentDataDirectory(agentsDataRoot: string, agentId: string): Promise<void> {
  const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
  await removeAgentStorageSubdirectory(agentsDataRoot, agentDataPath)
}

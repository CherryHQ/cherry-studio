import { open } from 'node:fs/promises'
import path from 'node:path'

import { ensureDir, isPathInside, isSameOrInside, lstat, mkdir, realpath, removeDir, stat } from '@main/utils/file'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'

const AGENT_DATA_FILES = ['SOUL.md', 'USER.md'] as const

export interface AgentStoragePathOptions {
  /** Allow only the top-level managed root itself to be a link to a safe real directory. */
  allowLinkedRoot?: boolean
}

export type AgentStorageRootErrorReason =
  | 'missing'
  | 'dangling_link'
  | 'not_directory'
  | 'unsafe_link_root'
  | 'inaccessible'

export type AgentStorageRootErrorI18nKey =
  | 'agent_storage_root_invalid_link'
  | 'agent_storage_root_not_directory'
  | 'agent_storage_root_inaccessible'

const ROOT_ERROR_I18N_KEY: Record<AgentStorageRootErrorReason, AgentStorageRootErrorI18nKey> = {
  missing: 'agent_storage_root_inaccessible',
  inaccessible: 'agent_storage_root_inaccessible',
  dangling_link: 'agent_storage_root_invalid_link',
  unsafe_link_root: 'agent_storage_root_invalid_link',
  not_directory: 'agent_storage_root_not_directory'
}

const ROOT_ERROR_MESSAGE: Record<AgentStorageRootErrorReason, string> = {
  missing: 'Agent storage root does not exist',
  dangling_link: 'Agent storage root link cannot be resolved',
  not_directory: 'Agent storage root is not a directory',
  unsafe_link_root: 'Agent storage root link points to an unsafe location',
  inaccessible: 'Agent storage root is not accessible'
}

export class AgentStorageRootError extends Error {
  readonly reason: AgentStorageRootErrorReason
  readonly root: string
  readonly resolvedTarget?: string
  readonly i18nKey: AgentStorageRootErrorI18nKey
  readonly errorSource = 'local' as const
  readonly code?: string

  constructor(
    reason: AgentStorageRootErrorReason,
    root: string,
    options?: { cause?: unknown; resolvedTarget?: string }
  ) {
    super(`${ROOT_ERROR_MESSAGE[reason]}: ${root}`, options?.cause ? { cause: options.cause } : undefined)
    this.name = 'AgentStorageRootError'
    this.reason = reason
    this.root = root
    this.resolvedTarget = options?.resolvedTarget
    this.i18nKey = ROOT_ERROR_I18N_KEY[reason]
    // Preserve ENOENT only for missing roots so callers never mistake a dangling link for absence.
    if (reason === 'missing') {
      this.code = 'ENOENT'
    } else if (reason === 'inaccessible') {
      const causeCode = (options?.cause as NodeJS.ErrnoException | undefined)?.code
      if (typeof causeCode === 'string') this.code = causeCode
    }
  }
}

export function isAgentStorageRootError(error: unknown): error is AgentStorageRootError {
  return error instanceof AgentStorageRootError
}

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

async function assertAgentStorageRoot(
  root: AbsoluteFilePath,
  options?: AgentStoragePathOptions
): Promise<AbsoluteFilePath> {
  let rootStat
  try {
    rootStat = await lstatIfExists(root)
  } catch (error) {
    throw new AgentStorageRootError('inaccessible', root, { cause: error })
  }
  if (!rootStat) {
    throw new AgentStorageRootError('missing', root)
  }
  if (rootStat.isSymbolicLink) {
    if (!options?.allowLinkedRoot) {
      throw new AgentStorageRootError('unsafe_link_root', root)
    }
    let resolvedStat
    let realRoot: AbsoluteFilePath
    try {
      ;[resolvedStat, realRoot] = await Promise.all([stat(root), realpath(root)])
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') {
        throw new AgentStorageRootError('dangling_link', root, { cause: error })
      }
      throw new AgentStorageRootError('inaccessible', root, { cause: error })
    }
    if (!resolvedStat.isDirectory) {
      throw new AgentStorageRootError('not_directory', root, { resolvedTarget: realRoot })
    }
    if (realRoot === path.parse(realRoot).root) {
      throw new AgentStorageRootError('unsafe_link_root', root, { resolvedTarget: realRoot })
    }
    let canonicalRoot = root
    try {
      canonicalRoot = asAbsolutePath(path.join(await realpath(asAbsolutePath(path.dirname(root))), path.basename(root)))
    } catch {
      // Parent realpath is best-effort; still compare against the lexical root below.
    }
    if (isSameOrInside(root, realRoot) || isSameOrInside(canonicalRoot, realRoot)) {
      throw new AgentStorageRootError('unsafe_link_root', root, { resolvedTarget: realRoot })
    }
    return realRoot
  }
  if (!rootStat.isDirectory) {
    throw new AgentStorageRootError('not_directory', root)
  }
  try {
    return await realpath(root)
  } catch (error) {
    throw new AgentStorageRootError('inaccessible', root, { cause: error })
  }
}

/**
 * Validate a path in Data/Agents without following symbolic links below the
 * managed root. The root itself may be linked only when `allowLinkedRoot` is true.
 */
export async function assertAgentStoragePath(
  agentsDataRoot: string,
  targetPath: string,
  options?: AgentStoragePathOptions
): Promise<void> {
  const root = asAbsolutePath(path.resolve(agentsDataRoot))
  const target = asAbsolutePath(path.resolve(targetPath))
  if (target !== root && !isPathInside(target, root)) {
    throw new Error(`Agent storage path escapes its root: ${target}`)
  }

  const realRoot = await assertAgentStorageRoot(root, options)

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

  const realTarget = await resolveRealOrNearestExistingPath(target)
  if (realTarget !== realRoot && !isPathInside(realTarget, realRoot)) {
    throw new Error(`Agent storage path resolves outside its root: ${target}`)
  }
}

/**
 * Validate a Data/Agents path is contained by the root AND a real directory.
 * `assertAgentStoragePath` deliberately skips the final component, so a regular
 * file at the target would pass it.
 */
export async function assertAgentStorageDirectory(
  agentsDataRoot: string,
  targetPath: string,
  options?: AgentStoragePathOptions
): Promise<void> {
  const root = asAbsolutePath(path.resolve(agentsDataRoot))
  const target = asAbsolutePath(path.resolve(targetPath))
  await assertAgentStoragePath(root, target, options)
  if (target === root) return
  const targetStat = await lstat(target)
  if (!targetStat.isDirectory || targetStat.isSymbolicLink) {
    throw new Error(`Agent storage directory must be a real directory: ${targetPath}`)
  }
}

/** Ensure a Data/Agents path is a real directory contained by the Agent storage root. */
export async function ensureAgentStorageDirectory(
  agentsDataRoot: string,
  targetPath: string,
  options?: AgentStoragePathOptions
): Promise<void> {
  const root = asAbsolutePath(path.resolve(agentsDataRoot))
  const target = asAbsolutePath(path.resolve(targetPath))
  let existingRoot
  try {
    existingRoot = await lstatIfExists(root)
  } catch (error) {
    throw new AgentStorageRootError('inaccessible', root, { cause: error })
  }
  if (!existingRoot) {
    try {
      await ensureDir(root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new AgentStorageRootError('inaccessible', root, { cause: error })
      }
    }
  }
  await assertAgentStoragePath(root, target, options)
  if (target === root) return
  await ensureDir(target)
  await assertAgentStoragePath(root, target, options)
  const targetStat = await lstat(target)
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

const LINKED_ROOT: AgentStoragePathOptions = { allowLinkedRoot: true }

export async function ensureAgentDataDirectory(
  agentsDataRoot: string,
  agentId: string,
  options: { createFiles?: boolean } = {}
): Promise<string> {
  const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
  await ensureAgentStorageDirectory(agentsDataRoot, agentDataPath, LINKED_ROOT)
  await ensureAgentStorageDirectory(agentsDataRoot, path.join(agentDataPath, 'memory'), LINKED_ROOT)

  if (options.createFiles !== false) {
    for (const filename of AGENT_DATA_FILES) {
      await ensureEmptyFile(path.join(agentDataPath, filename))
    }
  }

  await assertAgentDataDirectory(agentsDataRoot, agentId)
  return agentDataPath
}

export async function createAgentDataDirectory(agentsDataRoot: string, agentId: string): Promise<string> {
  const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
  await ensureAgentStorageDirectory(agentsDataRoot, agentsDataRoot, LINKED_ROOT)
  await assertAgentStoragePath(agentsDataRoot, agentDataPath, LINKED_ROOT)
  if (await lstatIfExists(agentDataPath)) {
    throw new Error(`Agent data directory already exists: ${agentDataPath}`)
  }

  await mkdir(asAbsolutePath(agentDataPath))
  try {
    await ensureAgentDataDirectory(agentsDataRoot, agentId)
    return agentDataPath
  } catch (error) {
    await removeAgentDataDirectory(agentsDataRoot, agentId).catch(() => undefined)
    throw error
  }
}

export async function assertAgentDataDirectory(agentsDataRoot: string, agentId: string): Promise<string> {
  const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
  await assertAgentStoragePath(agentsDataRoot, agentDataPath, LINKED_ROOT)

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

export async function removeAgentStorageSubdirectory(
  agentsDataRoot: string,
  targetPath: string,
  options?: AgentStoragePathOptions
): Promise<void> {
  const root = asAbsolutePath(path.resolve(agentsDataRoot))
  const target = asAbsolutePath(path.resolve(targetPath))
  if (!isPathInside(target, root)) {
    throw new Error(`Refusing to recursively remove the Agent storage root or an outside path: ${target}`)
  }

  const targetStat = await lstatIfExists(target)
  if (!targetStat) return
  await assertAgentStoragePath(root, target, options)
  if (!targetStat.isDirectory || targetStat.isSymbolicLink) {
    throw new Error(`Refusing to recursively remove unsafe agent storage path: ${target}`)
  }
  await removeDir(target)
}

export async function removeAgentDataDirectory(agentsDataRoot: string, agentId: string): Promise<void> {
  const agentDataPath = agentDataDirectoryPath(agentsDataRoot, agentId)
  await removeAgentStorageSubdirectory(agentsDataRoot, agentDataPath, LINKED_ROOT)
}

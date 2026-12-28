import { execFile } from 'node:child_process'
import { lstat, mkdir, realpath, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { loggerService } from '@logger'
import { findExecutableInEnv } from '@main/utils/commandResolver'
import { getShellEnv } from '@main/utils/shellEnv'
import {
  type AgentWorkspaceEntity,
  type CreateEmptyAgentWorkspaceDto,
  isValidWorkspaceFolderName,
  type UpdateAgentWorkspaceDto
} from '@shared/data/api/schemas/agentWorkspaces'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

import { workspaceFileIdentity } from './workspaceFileIdentity'

const execFileAsync = promisify(execFile)
const logger = loggerService.withContext('WorkspaceEmptyCreation')
const MACOS_GIT_SHIM = '/usr/bin/git'
const GIT_INIT_TIMEOUT_MS = 15_000

const GIT_REPO_SELECTOR_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM'
])

/** Strip repo-selector environment variables so `git init` operates strictly inside the target directory. */
export function sanitizeGitEnv(shellEnv: Readonly<Record<string, string>>): Record<string, string> {
  const sanitized: Record<string, string> = {}
  for (const [key, value] of Object.entries(shellEnv)) {
    if (!GIT_REPO_SELECTOR_ENV_KEYS.has(key.toUpperCase())) {
      sanitized[key] = value
    }
  }
  sanitized.GIT_TERMINAL_PROMPT = '0'
  sanitized.GIT_OPTIONAL_LOCKS = '0'
  sanitized.LC_ALL = 'C'
  return sanitized
}

export interface GitResolutionDeps {
  readonly findExecutable?: (name: string) => Promise<string | null>
  readonly platform?: NodeJS.Platform
  readonly checkMacOsClt?: () => Promise<boolean>
  readonly resolveRealpath?: (target: string) => Promise<string>
  readonly shellEnv?: () => Promise<Record<string, string>>
}

async function defaultCheckMacOsClt(): Promise<boolean> {
  return execFileAsync('/usr/bin/xcode-select', ['-p'], { timeout: 3000 }).then(
    () => true,
    () => false
  )
}

/** Resolve a usable Git executable, rejecting macOS's `/usr/bin/git` stub when CLT is missing. */
export async function resolveGitExecutable(deps: GitResolutionDeps = {}): Promise<string | null> {
  const findExecutable = deps.findExecutable ?? ((name: string) => findExecutableInEnv(name))
  const platform = deps.platform ?? process.platform
  const checkMacOsClt = deps.checkMacOsClt ?? defaultCheckMacOsClt
  const resolveRealpath = deps.resolveRealpath ?? realpath

  const executable = await findExecutable('git')
  if (!executable) return null

  if (platform === 'darwin') {
    const resolvedPath = path.resolve(executable)
    const canonicalPath = await resolveRealpath(resolvedPath).catch(() => resolvedPath)
    if (resolvedPath === MACOS_GIT_SHIM || canonicalPath === MACOS_GIT_SHIM) {
      const cltInstalled = await checkMacOsClt()
      if (!cltInstalled) return null
    }
  }

  return executable
}

/** Initialize a standalone Git repository inside `targetDir`. */
export async function runGitInit(targetDir: string, deps: GitResolutionDeps = {}): Promise<void> {
  const gitExe = await resolveGitExecutable(deps)
  if (!gitExe) {
    throw new IpcError(aiErrorCodes.AI_AGENT_WORKSPACE_GIT_UNAVAILABLE, 'Git is unavailable')
  }

  const rawEnv = await (deps.shellEnv ?? getShellEnv)()
  await execFileAsync(gitExe, ['init'], {
    cwd: targetDir,
    env: sanitizeGitEnv(rawEnv),
    timeout: GIT_INIT_TIMEOUT_MS,
    windowsHide: true,
    encoding: 'utf8'
  })
}

export interface CreateEmptyWorkspaceInput {
  readonly parentDir: string
  readonly name: string
  readonly icon?: string | null
  readonly initGit?: boolean
}

export interface CreateEmptyWorkspaceDeps {
  readonly defaultProjectsDir: string
  readonly assertRegistrable: (workspacePath: string) => void
  readonly registerWorkspace: (
    workspacePath: string,
    options: { name?: string; icon?: string | null }
  ) => AgentWorkspaceEntity
  readonly updateWorkspace: (workspaceId: string, patch: UpdateAgentWorkspaceDto) => AgentWorkspaceEntity
  readonly gitInit?: (targetDir: string) => Promise<void>
}

function isSameNormalizedPath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

async function directoryIdentityAt(target: string): Promise<string | null> {
  const stat = await lstat(target, { bigint: true }).catch(() => null)
  return stat?.isDirectory() && stat.ino ? workspaceFileIdentity(stat) : null
}

/** Create an empty project directory on disk, optionally run `git init`, and register it as a workspace. */
export async function createEmptyWorkspaceOnDisk(
  input: CreateEmptyWorkspaceInput | CreateEmptyAgentWorkspaceDto,
  deps: CreateEmptyWorkspaceDeps
): Promise<AgentWorkspaceEntity> {
  const folderName = input.name.trim()
  if (!isValidWorkspaceFolderName(folderName)) {
    throw new Error('Project name must be a valid folder name')
  }

  const rawParent = input.parentDir.trim()
  if (!rawParent || !path.isAbsolute(rawParent)) {
    throw new Error('Parent folder must be an absolute path')
  }

  const resolvedParent = path.resolve(rawParent)
  const resolvedDefault = path.resolve(deps.defaultProjectsDir)

  let parentStats: Awaited<ReturnType<typeof stat>> | null = null
  try {
    parentStats = await stat(resolvedParent)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  if (parentStats) {
    if (!parentStats.isDirectory()) {
      throw new Error(`Parent path is not a directory: ${resolvedParent}`)
    }
  } else if (isSameNormalizedPath(resolvedParent, resolvedDefault)) {
    await mkdir(resolvedParent, { recursive: true })
  } else {
    throw new Error(`Parent folder does not exist: ${resolvedParent}`)
  }

  const realParentDir = await realpath(resolvedParent)
  const targetDir = path.join(realParentDir, folderName)
  if (path.dirname(targetDir) !== realParentDir || path.basename(targetDir) !== folderName) {
    throw new Error('Project name must resolve directly inside the selected parent folder')
  }

  deps.assertRegistrable(targetDir)

  try {
    await mkdir(targetDir, { recursive: false })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new IpcError(aiErrorCodes.AI_AGENT_WORKSPACE_ALREADY_EXISTS, `Directory already exists: ${targetDir}`, {
        path: targetDir
      })
    }
    throw err
  }

  // Capture ownership before Git or registration can yield to a replacement at the same path.
  // If the filesystem cannot supply an identity, rollback cannot claim it.
  const directoryIdentity = await directoryIdentityAt(targetDir)
  try {
    if (input.initGit) {
      await (deps.gitInit ?? runGitInit)(targetDir)
    }

    let workspace = deps.registerWorkspace(targetDir, {
      name: folderName,
      icon: input.icon ?? null
    })

    // Sync requested metadata when `targetDir` was previously deleted on disk while retaining a DB row.
    const requestedIcon = input.icon ?? null
    const patch: UpdateAgentWorkspaceDto = {}
    if (workspace.name !== folderName) patch.name = folderName
    if ((workspace.icon ?? null) !== requestedIcon) patch.icon = requestedIcon
    if (Object.keys(patch).length > 0) {
      workspace = deps.updateWorkspace(workspace.id, patch)
    }

    return workspace
  } catch (err) {
    if (directoryIdentity && (await directoryIdentityAt(targetDir)) === directoryIdentity) {
      await rm(targetDir, { recursive: true, force: true }).catch((cleanupErr) => {
        logger.warn('Failed to clean up newly created project directory after error', { targetDir, err: cleanupErr })
      })
    }
    throw err
  }
}

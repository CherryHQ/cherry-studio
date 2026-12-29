import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { type AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import {
  aiErrorCodes,
  isAgentWorkspaceAlreadyExistsError,
  isAgentWorkspaceGitUnavailableError
} from '@shared/ipc/errors/ai'

import { createEmptyWorkspaceOnDisk, resolveGitExecutable, runGitInit, sanitizeGitEnv } from '../workspaceEmptyCreation'

function makeWorkspace(workspacePath: string, overrides: Partial<AgentWorkspaceEntity> = {}): AgentWorkspaceEntity {
  return {
    id: 'ws-empty-1',
    name: path.basename(workspacePath),
    path: workspacePath,
    icon: null,
    type: 'user',
    orderKey: 'a',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('workspaceEmptyCreation', () => {
  const tempDirs: string[] = []

  async function makeTempRoot() {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cherry-empty-project-')))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('lazily creates the default projects root and registers a new empty folder without git', async () => {
    const root = await makeTempRoot()
    const defaultProjectsDir = path.join(root, 'projects')
    expect(existsSync(defaultProjectsDir)).toBe(false)

    const registerWorkspace = vi.fn((workspacePath: string, options: { name?: string; icon?: string | null }) =>
      makeWorkspace(workspacePath, { name: options.name ?? 'blank-app', icon: options.icon ?? null })
    )
    const updateWorkspace = vi.fn((_id: string, patch) =>
      makeWorkspace(path.join(defaultProjectsDir, 'blank-app'), patch)
    )
    const gitInit = vi.fn()

    const workspace = await createEmptyWorkspaceOnDisk(
      {
        parentDir: defaultProjectsDir,
        name: 'blank-app',
        icon: 'lucide:sparkles',
        initGit: false
      },
      {
        defaultProjectsDir,
        assertRegistrable: vi.fn(),
        registerWorkspace,
        updateWorkspace,
        gitInit
      }
    )

    const expectedDir = path.join(defaultProjectsDir, 'blank-app')
    expect(existsSync(expectedDir)).toBe(true)
    expect(existsSync(path.join(expectedDir, '.git'))).toBe(false)
    expect(gitInit).not.toHaveBeenCalled()
    expect(registerWorkspace).toHaveBeenCalledWith(expectedDir, {
      name: 'blank-app',
      icon: 'lucide:sparkles'
    })
    expect(updateWorkspace).not.toHaveBeenCalled()
    expect(workspace.name).toBe('blank-app')
    expect(workspace.icon).toBe('lucide:sparkles')
  })

  it('runs git init when requested and creates a real .git directory when git is installed', async () => {
    const root = await makeTempRoot()
    const gitExecutable = await resolveGitExecutable()
    if (!gitExecutable) return

    const expectedDir = path.join(root, 'git-app')
    const workspace = await createEmptyWorkspaceOnDisk(
      {
        parentDir: root,
        name: 'git-app',
        icon: null,
        initGit: true
      },
      {
        defaultProjectsDir: path.join(root, 'unused-default'),
        assertRegistrable: vi.fn(),
        registerWorkspace: (workspacePath, options) => makeWorkspace(workspacePath, options),
        updateWorkspace: vi.fn()
      }
    )

    expect(workspace.path).toBe(expectedDir)
    expect(existsSync(path.join(expectedDir, '.git'))).toBe(true)
  })

  it('rejects EEXIST with AI_AGENT_WORKSPACE_ALREADY_EXISTS and leaves pre-existing folder untouched', async () => {
    const root = await makeTempRoot()
    const existingDir = path.join(root, 'existing-project')
    await mkdir(existingDir)
    await writeFile(path.join(existingDir, 'keep.txt'), 'important data', 'utf8')

    const gitInit = vi.fn()
    const registerWorkspace = vi.fn()

    let thrown: unknown
    try {
      await createEmptyWorkspaceOnDisk(
        {
          parentDir: root,
          name: 'existing-project',
          initGit: true
        },
        {
          defaultProjectsDir: root,
          assertRegistrable: vi.fn(),
          registerWorkspace,
          updateWorkspace: vi.fn(),
          gitInit
        }
      )
    } catch (err) {
      thrown = err
    }

    expect(isAgentWorkspaceAlreadyExistsError(thrown)).toBe(true)
    expect((thrown as { code?: string }).code).toBe(aiErrorCodes.AI_AGENT_WORKSPACE_ALREADY_EXISTS)
    expect(gitInit).not.toHaveBeenCalled()
    expect(registerWorkspace).not.toHaveBeenCalled()
    expect(await readFile(path.join(existingDir, 'keep.txt'), 'utf8')).toBe('important data')
  })

  it('rolls back a newly created directory if git init or workspace registration fails', async () => {
    const root = await makeTempRoot()
    const gitTarget = path.join(root, 'git-fail')

    await expect(
      createEmptyWorkspaceOnDisk(
        {
          parentDir: root,
          name: 'git-fail',
          initGit: true
        },
        {
          defaultProjectsDir: path.join(root, 'unused'),
          assertRegistrable: vi.fn(),
          registerWorkspace: (workspacePath) => makeWorkspace(workspacePath),
          updateWorkspace: vi.fn(),
          gitInit: async () => {
            throw new Error('git init boom')
          }
        }
      )
    ).rejects.toThrow('git init boom')
    expect(existsSync(gitTarget)).toBe(false)

    const registerTarget = path.join(root, 'register-fail')
    await expect(
      createEmptyWorkspaceOnDisk(
        {
          parentDir: root,
          name: 'register-fail',
          initGit: false
        },
        {
          defaultProjectsDir: path.join(root, 'unused'),
          assertRegistrable: vi.fn(),
          registerWorkspace: () => {
            throw new Error('db boom')
          },
          updateWorkspace: vi.fn()
        }
      )
    ).rejects.toThrow('db boom')
    expect(existsSync(registerTarget)).toBe(false)
  })

  it('leaves a replacement at the same path alone when git init fails', async () => {
    const root = await makeTempRoot()
    const target = path.join(root, 'replaced')
    await expect(
      createEmptyWorkspaceOnDisk(
        { parentDir: root, name: 'replaced', initGit: true },
        {
          defaultProjectsDir: root,
          assertRegistrable: vi.fn(),
          registerWorkspace: vi.fn(),
          updateWorkspace: vi.fn(),
          gitInit: async (directory) => {
            await rename(directory, directory + '-original')
            await mkdir(directory)
            await writeFile(path.join(directory, 'keep.txt'), 'unrelated')
            throw new Error('git init failed')
          }
        }
      )
    ).rejects.toThrow('git init failed')
    expect(await readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('unrelated')
  })

  it('rejects non-existent custom parent folders and invalid folder names', async () => {
    const root = await makeTempRoot()

    await expect(
      createEmptyWorkspaceOnDisk(
        {
          parentDir: path.join(root, 'missing-parent'),
          name: 'demo',
          initGit: false
        },
        {
          defaultProjectsDir: path.join(root, 'default-projects'),
          assertRegistrable: vi.fn(),
          registerWorkspace: (workspacePath) => makeWorkspace(workspacePath),
          updateWorkspace: vi.fn()
        }
      )
    ).rejects.toThrow('Parent folder does not exist')

    await expect(
      createEmptyWorkspaceOnDisk(
        {
          parentDir: root,
          name: '../escape',
          initGit: false
        },
        {
          defaultProjectsDir: root,
          assertRegistrable: vi.fn(),
          registerWorkspace: (workspacePath) => makeWorkspace(workspacePath),
          updateWorkspace: vi.fn()
        }
      )
    ).rejects.toThrow('Project name must be a valid folder name')
  })

  describe('recreating a project with a saved workspace', () => {
    setupTestDatabase()

    it('retains an existing avatar until an explicit reset and keeps automatic mode on re-registration', async () => {
      const parentDir = await makeTempRoot()
      const icon = 'url:https://example.com/team.png'
      const deps = {
        defaultProjectsDir: parentDir,
        assertRegistrable: vi.fn(),
        registerWorkspace: agentWorkspaceService.findOrCreateByPath.bind(agentWorkspaceService),
        updateWorkspace: agentWorkspaceService.update.bind(agentWorkspaceService)
      }
      const retained = deps.registerWorkspace(path.join(parentDir, 'retained'), { icon })
      const reset = deps.registerWorkspace(path.join(parentDir, 'reset'), { icon })

      await createEmptyWorkspaceOnDisk({ parentDir, name: 'retained' }, deps)
      expect(agentWorkspaceService.getById(retained.id).icon).toBe(icon)

      await createEmptyWorkspaceOnDisk({ parentDir, name: 'reset', icon: null }, deps)
      expect(deps.registerWorkspace(reset.path, { icon })).toMatchObject({ id: reset.id, icon: null })
    })
  })

  it('updates stale database metadata when reusing a path that no longer existed on disk', async () => {
    const root = await makeTempRoot()
    const targetDir = path.join(root, 'recreated')

    const updateWorkspace = vi.fn((_id: string, patch) =>
      makeWorkspace(targetDir, { name: patch.name ?? 'old', icon: patch.icon ?? null })
    )

    const result = await createEmptyWorkspaceOnDisk(
      {
        parentDir: root,
        name: 'recreated',
        icon: 'lucide:rocket',
        initGit: false
      },
      {
        defaultProjectsDir: root,
        assertRegistrable: vi.fn(),
        registerWorkspace: (workspacePath) => makeWorkspace(workspacePath, { name: 'Old Name', icon: null }),
        updateWorkspace
      }
    )

    expect(updateWorkspace).toHaveBeenCalledWith('ws-empty-1', {
      name: 'recreated',
      icon: 'lucide:rocket'
    })
    expect(result.name).toBe('recreated')
    expect(result.icon).toBe('lucide:rocket')
  })

  it('rejects macOS /usr/bin/git shim when CLT is absent and throws AI_AGENT_WORKSPACE_GIT_UNAVAILABLE in runGitInit', async () => {
    const root = await makeTempRoot()

    // On Windows, path.resolve adds a drive letter even when simulating Darwin.
    const resolved = await resolveGitExecutable({
      findExecutable: async () => '/usr/bin/git',
      platform: 'darwin',
      checkMacOsClt: async () => false,
      resolveRealpath: async () => '/usr/bin/git'
    })
    expect(resolved).toBeNull()

    await expect(
      runGitInit(root, {
        findExecutable: async () => '/usr/bin/git',
        platform: 'darwin',
        checkMacOsClt: async () => false,
        resolveRealpath: async () => '/usr/bin/git'
      })
    ).rejects.toSatisfy(isAgentWorkspaceGitUnavailableError)
  })

  it('strips git repo-selector variables from sanitized env', () => {
    const cleaned = sanitizeGitEnv({
      PATH: '/usr/bin',
      GIT_DIR: '/outer/.git',
      git_work_tree: '/outer',
      GIT_TERMINAL_PROMPT: '1'
    })

    expect(cleaned.GIT_DIR).toBeUndefined()
    expect(cleaned.git_work_tree).toBeUndefined()
    expect(cleaned.PATH).toBe('/usr/bin')
    expect(cleaned.GIT_TERMINAL_PROMPT).toBe('0')
    expect(cleaned.GIT_OPTIONAL_LOCKS).toBe('0')
  })
})

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { VcsProvider, VcsRepository } from '@cherrystudio/plugin-vcs/contract'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import type { CliRunOptions, GhCliRunner } from '../cli'
import { createGhCliGitHubAdapter } from '../githubAdapter'
import { DEFAULT_GITHUB_SETTINGS, type GitHubPluginSettings } from '../settings'

function createMockVcs(reposByPath: Record<string, VcsRepository | null>): VcsProvider {
  return {
    id: 'cherry.git',
    detectRepository: vi.fn(async (cwd: string) => reposByPath[cwd] ?? null),
    getStatus: vi.fn(),
    listBranches: vi.fn(),
    resolveTargetBranch: vi.fn(),
    checkoutBranch: vi.fn(),
    listCommits: vi.fn(),
    getDiffSummary: vi.fn(),
    getFileDiff: vi.fn(),
    stage: vi.fn(),
    unstage: vi.fn(),
    discard: vi.fn(),
    commit: vi.fn(),
    push: vi.fn(),
    pull: vi.fn(),
    fetch: vi.fn(),
    listConflicts: vi.fn(),
    worktree: {
      list: vi.fn(),
      create: vi.fn(),
      remove: vi.fn()
    },
    captureTreeSnapshot: vi.fn()
  }
}

function createMockGh(): {
  runner: GhCliRunner
  calls: Array<{ readonly args: readonly string[]; readonly opts?: CliRunOptions }>
} {
  const calls: Array<{ readonly args: readonly string[]; readonly opts?: CliRunOptions }> = []
  return {
    calls,
    runner: {
      findGh: vi.fn(async () => '/usr/bin/gh'),
      runGh: vi.fn(async (args, opts) => {
        calls.push({ args, opts })
        if (args[0] === 'repo' && args[1] === 'clone' && args[3]) {
          await mkdir(args[3], { recursive: true })
        }
        return { stdout: '', stderr: '' }
      })
    }
  }
}

describe('GitHubAdapter workspace matching & cloneRepo host isolation (B2)', () => {
  it('strictly requires the configured GitHub host when matching local workspaces', async () => {
    const vcs = createMockVcs({
      '/ws/public': {
        root: '/ws/public',
        commonDir: '/ws/public/.git',
        isLinkedWorktree: false,
        remotes: [{ name: 'origin', url: 'https://github.com/org/app.git' }]
      },
      '/ws/other-ghe': {
        root: '/ws/other-ghe',
        commonDir: '/ws/other-ghe/.git',
        isLinkedWorktree: false,
        remotes: [{ name: 'origin', url: 'https://other.ghe.com/org/app.git' }]
      },
      '/ws/enterprise': {
        root: '/ws/enterprise',
        commonDir: '/ws/enterprise/.git',
        isLinkedWorktree: false,
        remotes: [
          { name: 'origin', url: 'git@ghe.corp.internal:fork/app.git' },
          { name: 'upstream', url: 'git@ghe.corp.internal:org/app.git' }
        ]
      }
    })
    const { runner } = createMockGh()

    let settings: GitHubPluginSettings = { ...DEFAULT_GITHUB_SETTINGS, githubHost: 'ghe.corp.internal' }
    const adapter = createGhCliGitHubAdapter(runner, {
      ...pluginServerFixture(),
      getVcsProvider: () => vcs,
      getSettings: async () => settings
    })

    // Under enterprise host, github.com and other.ghe.com clones with the same owner/repo must be rejected.
    const enterpriseMatches = await adapter.matchLocalWorkspaces('org', 'app', [
      '/ws/public',
      '/ws/other-ghe',
      '/ws/enterprise'
    ])
    expect(enterpriseMatches).toEqual([{ path: '/ws/enterprise', remoteName: 'upstream' }])

    // Under github.com, *.ghe.com and custom enterprise hosts must be rejected.
    settings = { ...DEFAULT_GITHUB_SETTINGS, githubHost: 'github.com' }
    const publicMatches = await adapter.matchLocalWorkspaces('org', 'app', [
      '/ws/public',
      '/ws/other-ghe',
      '/ws/enterprise'
    ])
    expect(publicMatches).toEqual([{ path: '/ws/public', remoteName: 'origin' }])

    // An Agent drawer may still be showing an enterprise PR when the default changes.
    await expect(
      adapter.matchLocalWorkspaces('org', 'app', ['/ws/public', '/ws/enterprise'], undefined, 'ghe.corp.internal')
    ).resolves.toEqual(enterpriseMatches)
  })

  it('isolates enterprise clones under host-scoped paths and never reuses a different host clone', async () => {
    const tmpReposDir = await mkdtemp(path.join(tmpdir(), 'gh-host-clone-'))
    try {
      const publicCloneDir = path.join(tmpReposDir, 'org', 'app')
      const enterpriseCloneDir = path.join(tmpReposDir, 'ghe.corp.internal', 'org', 'app')

      const reposByPath: Record<string, VcsRepository | null> = {
        [publicCloneDir]: {
          root: publicCloneDir,
          commonDir: path.join(publicCloneDir, '.git'),
          isLinkedWorktree: false,
          remotes: [{ name: 'origin', url: 'https://github.com/org/app.git' }]
        }
      }
      const vcs = createMockVcs(reposByPath)
      const { runner, calls } = createMockGh()

      const adapter = createGhCliGitHubAdapter(runner, {
        ...pluginServerFixture(),
        getVcsProvider: () => vcs,
        reposDir: tmpReposDir,
        getSettings: async () => ({ ...DEFAULT_GITHUB_SETTINGS, githubHost: 'ghe.corp.internal' })
      })

      const cloned = await adapter.cloneRepo('org', 'app')
      expect(cloned).toEqual({ path: enterpriseCloneDir, reused: false })
      expect(existsSync(enterpriseCloneDir)).toBe(true)
      expect(calls).toHaveLength(1)
      expect(calls[0].args).toEqual([
        'repo',
        'clone',
        'ghe.corp.internal/org/app',
        expect.stringContaining(path.join(tmpReposDir, 'ghe.corp.internal', 'org', '.cherry-clone-'))
      ])
      expect(calls[0].opts?.host).toBe('ghe.corp.internal')

      // Once cloned with the matching enterprise remote, a subsequent call reuses it.
      reposByPath[enterpriseCloneDir] = {
        root: enterpriseCloneDir,
        commonDir: path.join(enterpriseCloneDir, '.git'),
        isLinkedWorktree: false,
        remotes: [{ name: 'origin', url: 'https://ghe.corp.internal/org/app.git' }]
      }
      const reused = await adapter.cloneRepo('org', 'app')
      expect(reused).toEqual({ path: enterpriseCloneDir, reused: true })
      expect(calls).toHaveLength(1)
    } finally {
      await rm(tmpReposDir, { recursive: true, force: true })
    }
  })

  it('rejects malformed githubHost values with path traversal in cloneRepo', async () => {
    const tmpReposDir = await mkdtemp(path.join(tmpdir(), 'gh-bad-host-'))
    try {
      const vcs = createMockVcs({})
      const { runner, calls } = createMockGh()
      const adapter = createGhCliGitHubAdapter(runner, {
        ...pluginServerFixture(),
        getVcsProvider: () => vcs,
        reposDir: tmpReposDir,
        getSettings: async () => ({ ...DEFAULT_GITHUB_SETTINGS, githubHost: '../evil/host' })
      })

      await expect(adapter.cloneRepo('org', 'app')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
      expect(calls).toHaveLength(0)
    } finally {
      await rm(tmpReposDir, { recursive: true, force: true })
    }
  })
})

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import type { VcsProvider } from '@cherrystudio/plugin-vcs/contract'

import { createGitHubAgentContextProvider } from '../agentContext'
import { CliBinaryUnavailableError, CliCommandError, type GhCliRunner } from '../cli'
import {
  createGhCliGitHubAdapter,
  deleteMergedPrHeadBranch,
  extractPrNumberFromBranch,
  formatRepoSpec,
  mapGraphqlReviewThreads,
  mapRawChecks,
  parseGhAuthOutput,
  parseGitHubRemoteUrl
} from '../githubAdapter'

function createMockGh(
  handler: (args: readonly string[], input?: string) => { stdout?: string; stderr?: string } | Error
): {
  runner: GhCliRunner
  calls: Array<readonly string[]>
  inputs: Array<string | undefined>
} {
  const calls: Array<readonly string[]> = []
  const inputs: Array<string | undefined> = []
  const runner: GhCliRunner = {
    findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
    runGh: vi.fn(async (args, opts) => {
      calls.push(args)
      // Mirror real gh: `pr view -R <repo>` without a number/branch argument is a usage error.
      if (args[0] === 'pr' && args[1] === 'view' && args[2] === '-R') {
        throw new CliCommandError('gh', args, 1, '', 'argument required when using the --repo flag')
      }
      inputs.push(opts?.input)
      const res = handler(args, opts?.input)
      if (res instanceof Error) throw res
      return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
    })
  }
  return { runner, calls, inputs }
}

interface MockVcsState {
  readonly branch: string | null
  readonly dirtyCount: number
  readonly targetBranch: string | null
  readonly hasConflicts: boolean
}

function createMockVcs(overrides?: Partial<MockVcsState>): {
  provider: VcsProvider
  checkoutBranch: ReturnType<typeof vi.fn>
  stage: ReturnType<typeof vi.fn>
  commit: ReturnType<typeof vi.fn>
  push: ReturnType<typeof vi.fn>
  pull: ReturnType<typeof vi.fn>
} {
  const state: MockVcsState = {
    branch: 'feat/test-pr',
    dirtyCount: 2,
    targetBranch: 'main',
    hasConflicts: false,
    ...overrides
  }
  const checkoutBranch = vi.fn(async () => {})
  const stage = vi.fn(async () => {})
  const commit = vi.fn(async () => ({ sha: 'a'.repeat(40) }))
  const push = vi.fn(async () => {})
  const pull = vi.fn(async () => {})

  const provider: VcsProvider = {
    id: 'builtin.vcs',
    detectRepository: vi.fn(async () => ({
      root: '/repo',
      commonDir: '/repo/.git',
      isLinkedWorktree: false,
      remotes: [{ name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
    })),
    getStatus: vi.fn(async () => ({
      head: state.branch
        ? { kind: 'branch' as const, name: state.branch }
        : { kind: 'detached' as const, sha: 'b'.repeat(40) },
      upstream: 'origin/feat/test-pr',
      ahead: 2,
      behind: 1,
      dirtyCount: state.dirtyCount,
      stagedCount: state.dirtyCount,
      unstagedCount: 0,
      untrackedCount: 0,
      hasConflicts: state.hasConflicts
    })),
    listBranches: vi.fn(async () => []),
    resolveTargetBranch: vi.fn(async () => state.targetBranch),
    checkoutBranch,
    listCommits: vi.fn(async () => []),
    getDiffSummary: vi.fn(async () => []),
    getFileDiff: vi.fn(async () => ({
      path: 'a.txt',
      previousPath: null,
      kind: 'modified' as const,
      binary: false,
      patch: '',
      truncated: false
    })),
    stage,
    unstage: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    commit,
    push,
    pull,
    fetch: vi.fn(async () => {}),
    listConflicts: vi.fn(async () => []),
    worktree: {
      list: vi.fn(async () => []),
      create: vi.fn(async () => ({
        path: '/repo-wt',
        head: { kind: 'branch' as const, name: 'wt' },
        isMain: false,
        isLocked: false,
        isPrunable: false
      })),
      remove: vi.fn(async () => {})
    },
    captureTreeSnapshot: vi.fn(async () => ({ treeOid: 'c'.repeat(40), headOid: 'd'.repeat(40) }))
  }
  return { provider, checkoutBranch, stage, commit, push, pull }
}

describe('parseGitHubRemoteUrl', () => {
  it('parses SSH, HTTPS, and custom GitHub Enterprise URLs and rejects non-GitHub hosts', () => {
    expect(parseGitHubRemoteUrl('git@github.com:CherryHQ/cherry-studio.git')).toEqual({
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio'
    })
    expect(parseGitHubRemoteUrl('ssh://git@github.com/CherryHQ/cherry-studio.git')).toEqual({
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio'
    })
    expect(parseGitHubRemoteUrl('https://github.com/CherryHQ/cherry-studio')).toEqual({
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio'
    })
    expect(parseGitHubRemoteUrl('https://ghe.internal.example/org/app.git', 'ghe.internal.example')).toEqual({
      host: 'ghe.internal.example',
      owner: 'org',
      repo: 'app'
    })
    expect(parseGitHubRemoteUrl('git@gitlab.com:group/project.git')).toBeNull()
    expect(parseGitHubRemoteUrl('https://bitbucket.org/team/repo.git')).toBeNull()
  })
})

describe('parseGhAuthOutput', () => {
  it('handles modern gh account output, legacy output, and logged-out output', () => {
    expect(parseGhAuthOutput('github.com\n  ✓ Logged in to github.com account alice (keyring)')).toEqual({
      authenticated: true,
      host: 'github.com',
      username: 'alice'
    })
    expect(parseGhAuthOutput('✓ Logged in to ghe.corp.local as bob (/home/bob/.config/gh/hosts.yml)')).toEqual({
      authenticated: true,
      host: 'ghe.corp.local',
      username: 'bob'
    })
    expect(parseGhAuthOutput('You are not logged into any GitHub hosts. To log in, run: gh auth login')).toEqual({
      authenticated: false,
      host: 'github.com',
      username: null
    })
  })
})

describe('PR check & review thread mappers', () => {
  it('normalizes check rollup entries and extracts workflow runId from Actions URL', () => {
    const checks = mapRawChecks([
      {
        name: 'test / unit',
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        detailsUrl: 'https://github.com/CherryHQ/cherry-studio/actions/runs/987654321/job/111',
        workflowName: 'CI'
      },
      {
        context: 'lint',
        state: 'PENDING',
        targetUrl: 'https://ci.example.com/1'
      }
    ])
    expect(checks[0]).toMatchObject({
      name: 'test / unit',
      normalizedState: 'FAILURE',
      runId: '987654321',
      jobId: '111',
      workflowName: 'CI'
    })
    expect(checks[1]).toMatchObject({
      name: 'lint',
      normalizedState: 'PENDING',
      runId: null
    })
    expect(checks[1].jobId).toBeUndefined()
  })

  it('extracts nested workflowName, timing, and StatusContext description from GraphQL checks', () => {
    const checks = mapRawChecks([
      {
        __typename: 'CheckRun',
        name: 'affected-test (1/2)',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        detailsUrl: 'https://github.com/CherryHQ/cherry-studio/actions/runs/48713062171/job/149741212155',
        startedAt: '2026-12-11T04:25:56Z',
        completedAt: '2026-12-11T04:40:25Z',
        checkSuite: { workflowRun: { workflow: { name: 'CI' } } }
      },
      {
        __typename: 'StatusContext',
        context: 'vercel/preview',
        state: 'SUCCESS',
        targetUrl: 'https://vercel.com/example',
        description: 'Deployment ready'
      }
    ])
    expect(checks[0]).toMatchObject({
      name: 'affected-test (1/2)',
      workflowName: 'CI',
      startedAt: '2026-12-11T04:25:56Z',
      completedAt: '2026-12-11T04:40:25Z'
    })
    expect(checks[1]).toMatchObject({
      name: 'vercel/preview',
      workflowName: null,
      description: 'Deployment ready'
    })
  })

  it('maps GraphQL reviewThreads payload', () => {
    const threads = mapGraphqlReviewThreads({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: 'PRRT_1',
                  isResolved: false,
                  isOutdated: false,
                  path: 'src/index.ts',
                  line: 42,
                  startLine: 40,
                  comments: {
                    nodes: [
                      {
                        id: 'PRRC_1',
                        body: 'Handle empty array here.',
                        createdAt: '2026-12-03T10:00:00Z',
                        author: { login: 'reviewer' }
                      }
                    ]
                  }
                }
              ]
            }
          }
        }
      }
    })
    expect(threads).toHaveLength(1)
    expect(threads[0]).toMatchObject({
      id: 'PRRT_1',
      path: 'src/index.ts',
      line: 42,
      isResolved: false
    })
    expect(threads[0].comments[0]).toMatchObject({
      author: 'reviewer',
      body: 'Handle empty array here.'
    })
  })
})

describe('createGhCliGitHubAdapter', () => {
  it('consumes VcsProvider for Git status and enriches with open PR summary', async () => {
    const { provider } = createMockVcs()
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0 (2025-01-01)\n' }
      if (args[0] === 'auth') return { stdout: '✓ Logged in to github.com account lick (keyring)\n' }
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 42,
            title: 'Add GitHub plugin',
            state: 'OPEN',
            isDraft: false,
            url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
            headRefName: 'feat/test-pr',
            baseRefName: 'main',
            reviewDecision: 'CHANGES_REQUESTED',
            statusCheckRollup: [
              { name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
              { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }
            ]
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const status = await adapter.getWorkspaceStatus('/repo/subdir')

    expect(provider.detectRepository).toHaveBeenCalledWith('/repo/subdir', { signal: undefined })
    expect(status).toMatchObject({
      isGitRepo: true,
      isGitHubRepo: true,
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      branch: 'feat/test-pr',
      defaultBranch: 'main',
      isDefaultBranch: false,
      hasUpstream: true,
      ahead: 2,
      behind: 1,
      dirtyCount: 2,
      workingTreeClean: false,
      ghInstalled: true,
      ghAuthenticated: true
    })
    expect(status.pr).toMatchObject({
      number: 42,
      checksTotal: 2,
      checksPassed: 1,
      checksFailed: 1,
      reviewDecision: 'CHANGES_REQUESTED'
    })
  })

  it('delegates checkout, commit, and push to VcsProvider before running gh pr create', async () => {
    const vcs = createMockVcs({ branch: 'main', dirtyCount: 1 })
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return new CliCommandError('gh', args, 1, '', 'no pull requests found for branch "cherry/fix-ci"')
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        return { stdout: 'https://github.com/CherryHQ/cherry-studio/pull/99\n' }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => vcs.provider })
    const outcome = await adapter.runStackedAction({
      workspacePath: '/repo',
      action: 'commit_push_pr',
      featureBranch: true,
      commitMessage: 'fix CI failure',
      prTitle: 'Fix CI',
      draft: true
    })

    expect(vcs.checkoutBranch).toHaveBeenCalledWith(
      '/repo',
      { branch: 'cherry/fix-ci', create: true },
      { signal: undefined }
    )
    expect(vcs.stage).toHaveBeenCalledWith('/repo', [], { signal: undefined })
    expect(vcs.commit).toHaveBeenCalledWith('/repo', { message: 'fix CI failure' }, { signal: undefined })
    expect(vcs.push).toHaveBeenCalledWith(
      '/repo',
      { setUpstream: true, branch: 'cherry/fix-ci' },
      { signal: undefined }
    )
    expect(outcome).toMatchObject({
      ok: true,
      createdBranch: 'cherry/fix-ci',
      committed: true,
      pushed: true,
      prUrl: 'https://github.com/CherryHQ/cherry-studio/pull/99',
      prNumber: 99
    })
    expect(calls.some((args) => args[0] === 'pr' && args[1] === 'create')).toBe(true)
  })

  it('degrades gracefully when builtin.vcs provider is disabled or unavailable', async () => {
    const { runner } = createMockGh(() => ({ stdout: '' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null })

    const status = await adapter.getWorkspaceStatus('/repo')
    expect(status.isGitRepo).toBe(false)
    expect(status.isGitHubRepo).toBe(false)

    await expect(
      adapter.runStackedAction({
        workspacePath: '/repo',
        action: 'commit',
        commitMessage: 'test'
      })
    ).rejects.toMatchObject({
      name: 'PluginError',
      code: 'VCS_UNAVAILABLE'
    })
  })

  it('maps GH_NOT_INSTALLED cleanly as typed PluginError', async () => {
    const { provider } = createMockVcs()
    const { runner } = createMockGh(() => new CliBinaryUnavailableError('gh', 'gh not installed', 'GH_NOT_INSTALLED'))

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    await expect(
      adapter.runStackedAction({
        workspacePath: '/repo',
        action: 'commit_push_pr',
        prTitle: 'Test PR'
      })
    ).rejects.toMatchObject({
      name: 'PluginError',
      code: 'GH_NOT_INSTALLED'
    })
  })

  it('injects concise PR context when open PR exists', async () => {
    const { provider } = createMockVcs()
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 7,
            title: 'Support gh CLI',
            state: 'OPEN',
            isDraft: false,
            url: 'https://github.com/CherryHQ/cherry-studio/pull/7',
            headRefName: 'feat/a',
            baseRefName: 'main',
            statusCheckRollup: [{ name: 'typecheck', status: 'COMPLETED', conclusion: 'FAILURE' }]
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const providerFn = createGitHubAgentContextProvider(adapter)
    const item = await providerFn({ workspacePath: '/repo', sessionId: 's1' } as never, {
      signal: new AbortController().signal,
      pluginId: 'builtin.github',
      generation: 1
    })
    expect(item?.id).toBe('github.pr')
    expect(item?.content).toContain('#7 "Support gh CLI"')
    expect(item?.content).toContain('1 failed')
  })

  it('returns authenticated: false when gh auth status exits non-zero even if output contains login text', async () => {
    const { provider } = createMockVcs()
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') {
        return new CliCommandError('gh', args, 1, 'Logged in to github.com account expired-user', 'token expired')
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const auth = await adapter.getAuthStatus()
    expect(auth).toMatchObject({
      installed: true,
      authenticated: false,
      username: null
    })
  })

  it('re-probes auth status immediately when ghExecutablePath changes', async () => {
    const { provider } = createMockVcs()
    let ghExecutablePath = ''
    let binaryPath: string | null = '/opt/homebrew/bin/gh'
    const runner: GhCliRunner = {
      findGh: vi.fn(async () => binaryPath),
      runGh: vi.fn(async (args) => {
        if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account 1lck\n', stderr: '' }
        return { stdout: '', stderr: '' }
      })
    }

    const adapter = createGhCliGitHubAdapter(runner, {
      getVcsProvider: () => provider,
      getSettings: async () => ({
        ghExecutablePath,
        githubHost: 'github.com',
        prDefaultDraft: false,
        prDefaultMergeMethod: 'squash',
        agentInjectContext: true
      })
    })

    expect(await adapter.getAuthStatus()).toMatchObject({ installed: true, authenticated: true })

    ghExecutablePath = '/nonexistent/gh-bin'
    binaryPath = null
    expect(await adapter.getAuthStatus()).toMatchObject({ installed: false, authenticated: false })
  })

  it('bypasses auth cache when getAuthStatus is called with force=true', async () => {
    const { provider } = createMockVcs()
    let loggedIn = false
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') {
        if (!loggedIn) return new CliCommandError('gh', args, 1, '', 'not logged in')
        return { stdout: 'Logged in to github.com account 1lck\n' }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    expect(await adapter.getAuthStatus()).toMatchObject({ installed: true, authenticated: false })

    loggedIn = true
    expect(await adapter.getAuthStatus()).toMatchObject({ installed: true, authenticated: false })
    expect(await adapter.getAuthStatus(undefined, true)).toMatchObject({
      installed: true,
      authenticated: true,
      username: '1lck'
    })
  })

  it('returns early in getWorkspaceStatus without running gh for non-GitHub repositories', async () => {
    const { provider } = createMockVcs()
    provider.detectRepository = vi.fn(async () => ({
      root: '/local-only',
      commonDir: '/local-only/.git',
      isLinkedWorktree: false,
      remotes: [{ name: 'origin', url: 'https://gitlab.example.com/team/repo.git' }]
    }))
    const { runner, calls } = createMockGh(() => ({ stdout: '' }))

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const status = await adapter.getWorkspaceStatus('/local-only')

    expect(status).toMatchObject({
      isGitRepo: true,
      isGitHubRepo: false,
      ghInstalled: false,
      ghAuthenticated: false,
      pr: null
    })
    expect(calls).toHaveLength(0)
  })

  it('ignores non-OPEN PRs and appends numeric suffix on feature branch collisions', async () => {
    const { provider, checkoutBranch } = createMockVcs({ branch: 'main', dirtyCount: 1 })
    provider.listBranches = vi.fn(async () => [
      { name: 'main', kind: 'local' as const, isCurrent: true, isDefault: true, checkedOutInWorktree: false },
      { name: 'cherry/fix-ci', kind: 'local' as const, isCurrent: false, isDefault: false, checkedOutInWorktree: false }
    ])
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 12,
            url: 'https://github.com/CherryHQ/cherry-studio/pull/12',
            state: 'MERGED'
          })
        }
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        return { stdout: 'https://github.com/CherryHQ/cherry-studio/pull/100\n' }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const outcome = await adapter.runStackedAction({
      workspacePath: '/repo',
      action: 'commit_push_pr',
      featureBranch: true,
      commitMessage: 'fix CI'
    })

    expect(checkoutBranch).toHaveBeenCalledWith(
      '/repo',
      { branch: 'cherry/fix-ci-2', create: true },
      { signal: undefined }
    )
    expect(outcome).toMatchObject({
      createdBranch: 'cherry/fix-ci-2',
      prNumber: 100
    })
    expect(calls.some((args) => args[0] === 'pr' && args[1] === 'create')).toBe(true)
  })

  it('omits --delete-branch and deletes remote ref via API when merging from a linked worktree', async () => {
    const { provider } = createMockVcs({ branch: 'feat/wt-branch' })
    provider.detectRepository = vi.fn(async () => ({
      root: '/repo-wt',
      commonDir: '/repo/.git',
      isLinkedWorktree: true,
      remotes: [{ name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
    }))
    provider.worktree.list = vi.fn(async () => [
      {
        path: '/repo',
        head: { kind: 'branch' as const, name: 'main' },
        isMain: true,
        isLocked: false,
        isPrunable: false
      },
      {
        path: '/repo-wt',
        head: { kind: 'branch' as const, name: 'feat/wt-branch' },
        isMain: false,
        isLocked: false,
        isPrunable: false
      }
    ])
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'MERGED',
            headRefName: 'feat/wt-branch',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    await adapter.mergePullRequest('/repo-wt', 55, 'squash', true)

    const mergeCall = calls.find((args) => args[0] === 'pr' && args[1] === 'merge')
    expect(mergeCall).toEqual(['pr', 'merge', '55', '-R', 'CherryHQ/cherry-studio', '--squash'])
    expect(calls).toContainEqual([
      'pr',
      'view',
      '55',
      '-R',
      'CherryHQ/cherry-studio',
      '--json',
      'state,headRefName,isCrossRepository,headRepository,headRepositoryOwner'
    ])
    expect(calls).toContainEqual(['api', '-X', 'DELETE', 'repos/CherryHQ/cherry-studio/git/refs/heads/feat/wt-branch'])
  })

  it('rejects unresolved conflicts before branch creation, staging, or committing', async () => {
    const vcs = createMockVcs({ branch: 'main', dirtyCount: 1, hasConflicts: true })
    const { runner } = createMockGh(() => ({ stdout: '' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => vcs.provider })

    const status = await adapter.getWorkspaceStatus('/repo')
    expect(status.hasConflicts).toBe(true)

    await expect(
      adapter.runStackedAction({
        workspacePath: '/repo',
        action: 'commit_push_pr',
        featureBranch: true,
        commitMessage: 'wip',
        prTitle: 'WIP'
      })
    ).rejects.toMatchObject({
      name: 'PluginError',
      code: 'GIT_CONFLICTS'
    })
    expect(vcs.checkoutBranch).not.toHaveBeenCalled()
    expect(vcs.stage).not.toHaveBeenCalled()
    expect(vcs.commit).not.toHaveBeenCalled()
  })

  it('checks remote branches in addition to local branches for feature branch collisions', async () => {
    const vcs = createMockVcs({ branch: 'main', dirtyCount: 1 })
    vcs.provider.listBranches = vi.fn(async () => [
      { name: 'main', kind: 'local' as const, isCurrent: true, isDefault: true, checkedOutInWorktree: false },
      {
        name: 'origin/cherry/fix-ci',
        kind: 'remote' as const,
        isCurrent: false,
        isDefault: false,
        checkedOutInWorktree: false
      },
      {
        name: 'upstream/cherry/fix-ci-2',
        kind: 'remote' as const,
        isCurrent: false,
        isDefault: false,
        checkedOutInWorktree: false
      }
    ])
    const { runner } = createMockGh(() => ({ stdout: '' }))

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => vcs.provider })
    const outcome = await adapter.runStackedAction({
      workspacePath: '/repo',
      action: 'commit',
      featureBranch: true,
      commitMessage: 'fix CI'
    })

    expect(vcs.checkoutBranch).toHaveBeenCalledWith(
      '/repo',
      { branch: 'cherry/fix-ci-3', create: true },
      { signal: undefined }
    )
    expect(outcome.createdBranch).toBe('cherry/fix-ci-3')
  })

  it('fetches job-specific logs with -R repoSpec and falls back to run-wide logs cleanly', async () => {
    const { provider } = createMockVcs()
    const { runner: jobRunner, calls: jobCalls } = createMockGh(() => ({ stdout: 'job error output' }))
    const jobAdapter = createGhCliGitHubAdapter(jobRunner, { getVcsProvider: () => provider })

    const jobResult = await jobAdapter.getCheckLog('/repo', '987654321', { jobId: '111', jobName: 'test' })
    expect(jobResult).toEqual({ log: 'job error output', truncated: false, scope: 'job' })
    expect(jobCalls[0]).toEqual([
      'run',
      'view',
      '987654321',
      '-R',
      'CherryHQ/cherry-studio',
      '--job',
      '111',
      '--log-failed'
    ])

    const { runner: fallbackRunner, calls: fallbackCalls } = createMockGh((args) => {
      if (args.includes('--job')) {
        return new CliCommandError('gh', args, 1, '', 'job not found')
      }
      return { stdout: 'run-wide failure log' }
    })
    const fallbackAdapter = createGhCliGitHubAdapter(fallbackRunner, { getVcsProvider: () => provider })
    const fallbackResult = await fallbackAdapter.getCheckLog('/repo', '987654321', { jobId: '111' })
    expect(fallbackResult).toEqual({ log: 'run-wide failure log', truncated: false, scope: 'run' })
    expect(fallbackCalls[1]).toEqual(['run', 'view', '987654321', '-R', 'CherryHQ/cherry-studio', '--log-failed'])
  })

  it('binds explicit -R repoSpec across PR and run gh commands including custom GHE hosts', async () => {
    expect(formatRepoSpec({ host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio' })).toBe(
      'CherryHQ/cherry-studio'
    )
    expect(formatRepoSpec({ host: 'ghe.internal.example', owner: 'org', repo: 'app' })).toBe(
      'ghe.internal.example/org/app'
    )

    const { provider } = createMockVcs()
    provider.detectRepository = vi.fn(async () => ({
      root: '/repo',
      commonDir: '/repo/.git',
      isLinkedWorktree: false,
      remotes: [{ name: 'origin', url: 'https://ghe.internal.example/org/app.git' }]
    }))
    const { runner, calls } = createMockGh(() => ({ stdout: '' }))
    const adapter = createGhCliGitHubAdapter(runner, {
      getVcsProvider: () => provider,
      getSettings: async () => ({
        githubHost: 'ghe.internal.example',
        ghExecutablePath: '',
        prDefaultDraft: false,
        prDefaultMergeMethod: 'squash',
        agentInjectContext: true
      })
    })

    await adapter.submitReview('/repo', 10, 'APPROVE', 'LGTM')
    await adapter.addComment('/repo', 10, 'Thanks')
    expect(calls).toContainEqual([
      'pr',
      'review',
      '10',
      '-R',
      'ghe.internal.example/org/app',
      '--approve',
      '--body',
      'LGTM'
    ])
    expect(calls).toContainEqual(['pr', 'comment', '10', '-R', 'ghe.internal.example/org/app', '--body', 'Thanks'])
  })

  it('deleteMergedPrHeadBranch deletes only verified merged same-repo PR headRefName and guards unsafe cases', async () => {
    // 1. Deletes PR headRefName even if caller worktree is on a different branch
    const { runner: okRunner, calls: okCalls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'MERGED',
            headRefName: 'feat/actual-pr-head',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      return { stdout: '' }
    })
    const deleted = await deleteMergedPrHeadBranch({
      cli: okRunner,
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      prNumber: 77,
      defaultBranch: 'main',
      host: 'github.com',
      cwd: '/repo-wt'
    })
    expect(deleted).toBe(true)
    expect(okCalls).toContainEqual([
      'api',
      '-X',
      'DELETE',
      'repos/CherryHQ/cherry-studio/git/refs/heads/feat/actual-pr-head'
    ])

    // 2. Skips fork PRs, unmerged PRs, and default branch PRs
    for (const prInfo of [
      {
        state: 'MERGED',
        headRefName: 'feat/fork',
        isCrossRepository: true,
        headRepository: { name: 'cherry-studio' },
        headRepositoryOwner: { login: 'contributor' }
      },
      {
        state: 'OPEN',
        headRefName: 'feat/queued',
        isCrossRepository: false,
        headRepository: { name: 'cherry-studio' },
        headRepositoryOwner: { login: 'CherryHQ' }
      },
      {
        state: 'MERGED',
        headRefName: 'main',
        isCrossRepository: false,
        headRepository: { name: 'cherry-studio' },
        headRepositoryOwner: { login: 'CherryHQ' }
      }
    ]) {
      const { runner, calls } = createMockGh(() => ({ stdout: JSON.stringify(prInfo) }))
      const res = await deleteMergedPrHeadBranch({
        cli: runner,
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        prNumber: 78,
        defaultBranch: 'main',
        host: 'github.com',
        cwd: '/repo-wt'
      })
      expect(res).toBe(false)
      expect(calls.some((args) => args.includes('DELETE'))).toBe(false)
    }
  })

  it('lists account pull requests deduplicated across categories with check counts', async () => {
    const { provider } = createMockVcs()
    const pr200 = {
      id: 'PR_200',
      number: 200,
      title: 'Fix sidebar navigation slot',
      url: 'https://github.com/CherryHQ/cherry-studio/pull/200',
      state: 'OPEN',
      isDraft: false,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-03T10:00:00Z',
      baseRefName: 'main',
      headRefName: 'feat/sidebar-slot',
      additions: 120,
      deletions: 10,
      changedFiles: 4,
      reviewDecision: 'APPROVED',
      mergeable: 'MERGEABLE',
      repository: { nameWithOwner: 'CherryHQ/cherry-studio', name: 'cherry-studio', owner: { login: 'CherryHQ' } },
      author: { login: '1lck', avatarUrl: 'https://avatars.example/1lck.png' },
      labels: { nodes: [{ name: 'feature', color: '0e8a16' }] },
      reviewRequests: { nodes: [] },
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state: 'SUCCESS',
                contexts: {
                  totalCount: 2,
                  checkRunCountsByState: [{ state: 'SUCCESS', count: 2 }],
                  statusContextCountsByState: []
                }
              }
            }
          }
        ]
      }
    }

    const { runner } = createMockGh((args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const qArg = args.find((a) => a.startsWith('q=')) ?? ''
        const isHit = qArg.includes('author:@me') || qArg.includes('review-requested:@me')
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: '1lck', avatarUrl: 'https://avatars.example/1lck.png' },
              search: { issueCount: isHit ? 1 : 0, nodes: isHit ? [pr200] : [] }
            }
          })
        }
      }
      return { stdout: '' }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const inbox = await adapter.listAccountPullRequests({ state: 'OPEN', sort: 'updated' })

    expect(inbox.viewerLogin).toBe('1lck')
    expect(inbox.counts).toEqual({ authored: 1, review_requested: 1, assigned: 0, mentioned: 0 })
    expect(inbox.items).toHaveLength(1)
    expect(inbox.items[0]).toMatchObject({
      nameWithOwner: 'CherryHQ/cherry-studio',
      number: 200,
      checksState: 'SUCCESS',
      checksTotal: 2,
      checksPassed: 2
    })
    expect(inbox.items[0].categories.sort()).toEqual(['authored', 'review_requested'])
  })

  it('retries transient HTTP 504 gateway errors on GraphQL reads and preserves partial buckets', async () => {
    const { provider } = createMockVcs()
    let reviewAttempts = 0
    const { runner } = createMockGh((args) => {
      const qArg = args.find((a) => a.startsWith('q=')) ?? ''
      if (qArg.includes('review-requested:@me')) {
        reviewAttempts += 1
        if (reviewAttempts === 1) {
          return new CliCommandError(
            'gh',
            args,
            1,
            '',
            'gh: HTTP 504 <!DOCTYPE html><head><title>Unicorn! &middot; GitHub</title></head><body></body></html>'
          )
        }
      }
      if (qArg.includes('author:@me')) {
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: '1lck', avatarUrl: null },
              search: {
                issueCount: 1,
                nodes: [
                  {
                    id: 'PR_201',
                    number: 201,
                    title: 'Lighten PR query',
                    url: 'https://github.com/CherryHQ/cherry-studio/pull/201',
                    state: 'OPEN',
                    isDraft: false,
                    createdAt: '2026-12-03T00:00:00Z',
                    updatedAt: '2026-12-03T12:00:00Z',
                    baseRefName: 'main',
                    headRefName: 'fix/pr-504',
                    additions: 10,
                    deletions: 2,
                    changedFiles: 1,
                    reviewDecision: null,
                    mergeable: 'MERGEABLE',
                    repository: {
                      nameWithOwner: 'CherryHQ/cherry-studio',
                      name: 'cherry-studio',
                      owner: { login: 'CherryHQ' }
                    },
                    author: { login: '1lck', avatarUrl: null },
                    labels: { nodes: [] },
                    reviewRequests: { nodes: [] },
                    commits: { nodes: [] }
                  }
                ]
              }
            }
          })
        }
      }
      return {
        stdout: JSON.stringify({
          data: {
            viewer: { login: '1lck', avatarUrl: null },
            search: { issueCount: 0, nodes: [] }
          }
        })
      }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const inbox = await adapter.listAccountPullRequests({ filter: 'all' })

    expect(reviewAttempts).toBe(2)
    expect(inbox.viewerLogin).toBe('1lck')
    expect(inbox.items.map((item) => item.number)).toEqual([201])
  })

  it('sanitizes persistent HTTP 504 Unicorn HTML error responses into a clean message', async () => {
    const { provider } = createMockVcs()
    const html504 =
      'gh: HTTP 504 <!DOCTYPE html><!-- Hello future GitHubber! --><html><head><title>Unicorn! &middot; GitHub</title><style>body{background:#f1f1f1}</style></head><body><p>We couldn&#39;t respond to your request in time.</p></body></html>'
    const { runner } = createMockGh((args) => new CliCommandError('gh', args, 1, '', html504))

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    await expect(adapter.listAccountPullRequests({ filter: 'authored' })).rejects.toMatchObject({
      message: expect.stringMatching(/HTTP 504/i)
    })
    await expect(adapter.listAccountPullRequests({ filter: 'authored' })).rejects.toMatchObject({
      message: expect.not.stringMatching(/<!doctype|<html|<style|<body/i)
    })
  })

  it('fetches repo PR detail, truncates oversized diff, validates owner/repo, and merges via -R', async () => {
    const { provider } = createMockVcs()
    const bigDiff = 'a'.repeat(600 * 1024)
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                nameWithOwner: 'CherryHQ/cherry-studio',
                pullRequest: {
                  number: 201,
                  title: 'Improve PR inbox',
                  body: 'Details here',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/CherryHQ/cherry-studio/pull/201',
                  updatedAt: '2026-12-03T12:00:00Z',
                  headRefName: 'feat/inbox',
                  baseRefName: 'main',
                  additions: 10,
                  deletions: 2,
                  changedFiles: 1,
                  mergeable: 'MERGEABLE',
                  mergeStateStatus: 'CLEAN',
                  reviewDecision: null,
                  author: { login: '1lck', avatarUrl: null },
                  labels: { nodes: [] },
                  reviewRequests: { nodes: [] },
                  commits: { nodes: [] },
                  reviews: { nodes: [] },
                  comments: { nodes: [] },
                  reviewThreads: { nodes: [] },
                  files: { nodes: [{ path: 'src/a.ts', additions: 10, deletions: 2, changeType: 'MODIFIED' }] }
                }
              }
            }
          })
        }
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'MERGED',
            headRefName: 'feat/inbox',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      if (args[0] === 'pr' && args[1] === 'diff') {
        return { stdout: bigDiff }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    await expect(adapter.getRepoPullRequestDetail('bad owner', 'repo', 1)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })

    const detail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 201)
    expect(detail).toMatchObject({ nameWithOwner: 'CherryHQ/cherry-studio', number: 201 })
    expect(detail?.files).toHaveLength(1)

    const diffRes = await adapter.getRepoPullRequestDiff('CherryHQ', 'cherry-studio', 201)
    expect(diffRes.truncated).toBe(true)
    expect(diffRes.diff.length).toBe(512 * 1024)

    await adapter.mergeRepoPullRequest('CherryHQ', 'cherry-studio', 201, 'squash', true, 'feat/inbox')
    expect(calls).toContainEqual(['pr', 'merge', '201', '-R', 'CherryHQ/cherry-studio', '--squash'])
    expect(calls).toContainEqual(['api', '-X', 'DELETE', 'repos/CherryHQ/cherry-studio/git/refs/heads/feat/inbox'])
  })

  it('does not delete base-repository branch when merging a fork PR or unmerged PR via mergeRepoPullRequest', async () => {
    const { provider } = createMockVcs()
    const { runner: forkRunner, calls: forkCalls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'MERGED',
            headRefName: 'main',
            isCrossRepository: true,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'external-contributor' }
          })
        }
      }
      return { stdout: '' }
    })

    const forkAdapter = createGhCliGitHubAdapter(forkRunner, { getVcsProvider: () => provider })
    await forkAdapter.mergeRepoPullRequest('CherryHQ', 'cherry-studio', 301, 'squash', true, 'main')
    expect(forkCalls).toContainEqual(['pr', 'merge', '301', '-R', 'CherryHQ/cherry-studio', '--squash'])
    expect(forkCalls.some((args) => args.includes('DELETE'))).toBe(false)

    const { runner: queuedRunner, calls: queuedCalls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'OPEN',
            headRefName: 'feat/queued-pr',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      return { stdout: '' }
    })
    const queuedAdapter = createGhCliGitHubAdapter(queuedRunner, { getVcsProvider: () => provider })
    await queuedAdapter.mergeRepoPullRequest('CherryHQ', 'cherry-studio', 302, 'squash', true, 'feat/queued-pr')
    expect(queuedCalls.some((args) => args.includes('DELETE'))).toBe(false)
  })

  it('lists account issues with query building, fetches detail, toggles state/assignee, and posts comments', async () => {
    const { provider } = createMockVcs()
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const queryArg = args.find((a) => a.startsWith('query=')) ?? ''
        if (queryArg.includes('issues: search')) {
          return {
            stdout: JSON.stringify({
              data: {
                viewer: {
                  login: '1lck',
                  avatarUrl: 'https://avatars.example/1lck.png',
                  repositories: { nodes: [{ nameWithOwner: 'CherryHQ/cherry-studio' }] }
                },
                issues: {
                  issueCount: 1,
                  nodes: [
                    {
                      id: 'I_24976',
                      number: 24976,
                      title: '[FAQ&反馈]: 本地 Agent 服务',
                      url: 'https://github.com/CherryHQ/cherry-studio/issues/24976',
                      state: 'OPEN',
                      stateReason: null,
                      createdAt: '2026-11-20T00:00:00Z',
                      updatedAt: '2026-12-03T10:00:00Z',
                      repository: {
                        nameWithOwner: 'CherryHQ/cherry-studio',
                        name: 'cherry-studio',
                        owner: { login: 'CherryHQ' }
                      },
                      author: { login: '1lck', avatarUrl: 'https://avatars.example/1lck.png' },
                      assignees: { nodes: [{ login: '1lck', avatarUrl: 'https://avatars.example/1lck.png' }] },
                      labels: { nodes: [{ name: 'agent', color: 'd4c5f9' }] },
                      comments: { totalCount: 4 }
                    }
                  ]
                }
              }
            })
          }
        }
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                nameWithOwner: 'CherryHQ/cherry-studio',
                issue: {
                  number: 24976,
                  title: '[FAQ&反馈]: 本地 Agent 服务',
                  body: '- [x] Done item\n- [ ] Todo item',
                  url: 'https://github.com/CherryHQ/cherry-studio/issues/24976',
                  state: 'OPEN',
                  stateReason: null,
                  createdAt: '2026-11-20T00:00:00Z',
                  updatedAt: '2026-12-03T10:00:00Z',
                  author: { login: '1lck', avatarUrl: null },
                  assignees: { nodes: [{ login: '1lck', avatarUrl: null }] },
                  labels: { nodes: [{ name: 'agent', color: 'd4c5f9' }] },
                  comments: {
                    nodes: [
                      {
                        id: 'IC_1',
                        body: 'Follow-up note',
                        createdAt: '2026-12-03T11:00:00Z',
                        author: { login: 'reviewer', avatarUrl: null }
                      }
                    ]
                  }
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const list = await adapter.listAccountIssues({
      scope: 'repo',
      repo: 'CherryHQ/cherry-studio',
      state: 'OPEN',
      sort: 'comments',
      label: 'bug',
      query: 'agent'
    })
    expect(list.repositories).toEqual(['CherryHQ/cherry-studio'])
    expect(list.items).toHaveLength(1)
    expect(list.items[0]).toMatchObject({ number: 24976, commentsCount: 4 })
    const listCall = calls[0]
    expect(listCall).toContain('q=is:issue repo:CherryHQ/cherry-studio is:open label:"bug" sort:comments-desc agent')

    const detail = await adapter.getRepoIssueDetail('CherryHQ', 'cherry-studio', 24976)
    expect(detail?.comments).toHaveLength(1)

    await adapter.setRepoIssueState('CherryHQ', 'cherry-studio', 24976, 'CLOSED', 'not_planned')
    expect(calls).toContainEqual(['issue', 'close', '24976', '-R', 'CherryHQ/cherry-studio', '--reason', 'not planned'])

    await adapter.setRepoIssueState('CherryHQ', 'cherry-studio', 24976, 'OPEN')
    expect(calls).toContainEqual(['issue', 'reopen', '24976', '-R', 'CherryHQ/cherry-studio'])

    await adapter.addRepoIssueComment('CherryHQ', 'cherry-studio', 24976, 'Investigating now')
    expect(calls).toContainEqual([
      'issue',
      'comment',
      '24976',
      '-R',
      'CherryHQ/cherry-studio',
      '--body',
      'Investigating now'
    ])

    await adapter.toggleRepoIssueAssignee('CherryHQ', 'cherry-studio', 24976, '1lck', true)
    expect(calls).toContainEqual(['issue', 'edit', '24976', '-R', 'CherryHQ/cherry-studio', '--add-assignee', '1lck'])

    await expect(
      adapter.toggleRepoIssueAssignee('CherryHQ', 'cherry-studio', 24976, 'bad login', true)
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(adapter.getRepoIssueDetail('bad owner', 'repo', 1)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
  })

  it('extracts PR commits and fetches commit-scoped diffs cleanly', async () => {
    const { provider } = createMockVcs()
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                nameWithOwner: 'CherryHQ/cherry-studio',
                pullRequest: {
                  number: 26097,
                  title: 'feat(agent): use SWR cache',
                  body: '',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/CherryHQ/cherry-studio/pull/26097',
                  createdAt: '2026-12-03T09:00:00Z',
                  updatedAt: '2026-12-03T10:00:00Z',
                  headRefName: 'feat/swr',
                  baseRefName: 'main',
                  additions: 10,
                  deletions: 2,
                  changedFiles: 1,
                  mergeable: 'MERGEABLE',
                  mergeStateStatus: 'CLEAN',
                  reviewDecision: 'APPROVED',
                  author: { login: '1lck', avatarUrl: null },
                  labels: { nodes: [] },
                  reviewRequests: { nodes: [] },
                  reviews: { nodes: [] },
                  comments: { nodes: [] },
                  reviewThreads: { nodes: [] },
                  files: { nodes: [{ path: 'src/App.tsx', additions: 10, deletions: 2, changeType: 'MODIFIED' }] },
                  commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
                  commitList: {
                    nodes: [
                      {
                        commit: {
                          oid: 'abc1234def5678',
                          messageHeadline: 'feat: initial cache',
                          committedDate: '2026-12-03T09:30:00Z',
                          author: { name: 'Lick', user: { login: '1lck' } }
                        }
                      }
                    ]
                  }
                }
              }
            }
          })
        }
      }
      return { stdout: 'diff --git a/src/App.tsx b/src/App.tsx\n' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const detail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 26097)
    expect(detail?.commits).toEqual([
      {
        oid: 'abc1234def5678',
        messageHeadline: 'feat: initial cache',
        committedDate: '2026-12-03T09:30:00Z',
        author: '1lck'
      }
    ])

    const commitDiff = await adapter.getRepoPullRequestDiff('CherryHQ', 'cherry-studio', 26097, 'abc1234def5678')
    expect(commitDiff.diff).toContain('src/App.tsx')
    expect(calls).toContainEqual([
      'api',
      'repos/CherryHQ/cherry-studio/commits/abc1234def5678',
      '-H',
      'Accept: application/vnd.github.diff'
    ])

    await expect(adapter.getRepoPullRequestDiff('CherryHQ', 'cherry-studio', 26097, '--flag')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
  })

  it('caches PR inbox reads with TTL, bypasses cache when force is true, and invalidates on draft/state mutations', async () => {
    const { provider } = createMockVcs()
    let graphqlCalls = 0
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        graphqlCalls += 1
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: '1lck', avatarUrl: null },
              search: { issueCount: 0, nodes: [] }
            }
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await adapter.listAccountPullRequests({ filter: 'authored', state: 'OPEN', sort: 'updated' })
    expect(graphqlCalls).toBe(1)

    // Repeat identical read hits main-process TTL cache without invoking gh again.
    await adapter.listAccountPullRequests({ filter: 'authored', state: 'OPEN', sort: 'updated' })
    expect(graphqlCalls).toBe(1)

    // Force refresh bypasses the cache.
    await adapter.listAccountPullRequests({ filter: 'authored', state: 'OPEN', sort: 'updated', force: true })
    expect(graphqlCalls).toBe(2)

    // Draft and state mutations invoke expected gh commands and clear cached inbox reads.
    await adapter.setRepoPullRequestDraft('CherryHQ', 'cherry-studio', 26097, true)
    expect(calls).toContainEqual(['pr', 'ready', '--undo', '26097', '-R', 'CherryHQ/cherry-studio'])

    await adapter.listAccountPullRequests({ filter: 'authored', state: 'OPEN', sort: 'updated' })
    expect(graphqlCalls).toBe(3)

    await adapter.setRepoPullRequestDraft('CherryHQ', 'cherry-studio', 26097, false)
    expect(calls).toContainEqual(['pr', 'ready', '26097', '-R', 'CherryHQ/cherry-studio'])

    await adapter.setRepoPullRequestState('CherryHQ', 'cherry-studio', 26097, 'CLOSED')
    expect(calls).toContainEqual(['pr', 'close', '26097', '-R', 'CherryHQ/cherry-studio'])

    await adapter.setRepoPullRequestState('CherryHQ', 'cherry-studio', 26097, 'OPEN')
    expect(calls).toContainEqual(['pr', 'reopen', '26097', '-R', 'CherryHQ/cherry-studio'])
  })

  it('pushes repo and facet filters to GitHub search and groups non-involved repo PRs under other', async () => {
    const { provider } = createMockVcs()
    const prAuthored = {
      id: 'PR_10',
      number: 10,
      title: 'My authored PR',
      url: 'https://github.com/CherryHQ/cherry-studio/pull/10',
      state: 'OPEN',
      isDraft: false,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-03T11:00:00Z',
      baseRefName: 'main',
      headRefName: 'feat/mine',
      additions: 10,
      deletions: 1,
      changedFiles: 1,
      reviewDecision: null,
      mergeable: 'MERGEABLE',
      repository: { nameWithOwner: 'CherryHQ/cherry-studio', name: 'cherry-studio', owner: { login: 'CherryHQ' } },
      author: { login: '1lck', avatarUrl: null },
      labels: { nodes: [] },
      reviewRequests: { nodes: [] },
      commits: { nodes: [] }
    }
    const prOther = {
      ...prAuthored,
      id: 'PR_20',
      number: 20,
      title: 'Teammate PR in repo',
      url: 'https://github.com/CherryHQ/cherry-studio/pull/20',
      updatedAt: '2026-12-03T10:00:00Z',
      headRefName: 'feat/teammate',
      author: { login: 'WhiteZeek', avatarUrl: null }
    }

    const { runner, calls } = createMockGh((args) => {
      const qArg = args.find((a) => a.startsWith('q=')) ?? ''
      if (qArg.includes('author:@me')) {
        return {
          stdout: JSON.stringify({
            data: {
              viewer: {
                login: '1lck',
                avatarUrl: null,
                repositories: { nodes: [{ nameWithOwner: 'CherryHQ/cherry-studio' }, { nameWithOwner: '1lck/viff' }] }
              },
              search: { issueCount: 1, nodes: [prAuthored] }
            }
          })
        }
      }
      if (!qArg.includes('@me')) {
        // The 'other' repo-wide bucket
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: '1lck', avatarUrl: null },
              search: { issueCount: 2, nodes: [prAuthored, prOther] }
            }
          })
        }
      }
      return {
        stdout: JSON.stringify({
          data: {
            viewer: { login: '1lck', avatarUrl: null },
            search: { issueCount: 0, nodes: [] }
          }
        })
      }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const inbox = await adapter.listAccountPullRequests({
      filter: 'all',
      state: 'OPEN',
      sort: 'updated',
      repo: 'CherryHQ/cherry-studio',
      draft: 'hide',
      review: 'APPROVED',
      checks: 'SUCCESS'
    })

    expect(inbox.repositories).toContain('CherryHQ/cherry-studio')
    expect(inbox.repositories).toContain('1lck/viff')
    expect(inbox.items).toHaveLength(2)
    expect(inbox.items[0]).toMatchObject({ number: 10, categories: ['authored'] })
    expect(inbox.items[1]).toMatchObject({ number: 20, categories: ['other'] })

    const otherCall = calls.find((args) => {
      const q = args.find((a) => a.startsWith('q=')) ?? ''
      return q.includes('repo:CherryHQ/cherry-studio') && !q.includes('@me')
    })
    expect(otherCall).toBeDefined()
    const otherQuery = otherCall?.find((a) => a.startsWith('q=')) ?? ''
    expect(otherQuery).toContain('draft:false')
    expect(otherQuery).toContain('review:approved')
    expect(otherQuery).toContain('status:success')
  })

  it('returns totalCount and cursor pagination metadata and narrows continuation fetches', async () => {
    const { provider } = createMockVcs()
    const makePr = (number: number) => ({
      id: `PR_${number}`,
      number,
      title: `PR #${number}`,
      url: `https://github.com/CherryHQ/cherry-studio/pull/${number}`,
      state: 'OPEN',
      isDraft: false,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: `2026-12-03T10:00:0${number % 10}Z`,
      baseRefName: 'main',
      headRefName: `feat/pr-${number}`,
      additions: 5,
      deletions: 1,
      changedFiles: 1,
      reviewDecision: null,
      mergeable: 'MERGEABLE',
      repository: { nameWithOwner: 'CherryHQ/cherry-studio', name: 'cherry-studio', owner: { login: 'CherryHQ' } },
      author: { login: 'contributor', avatarUrl: null },
      labels: { nodes: [] },
      reviewRequests: { nodes: [] },
      commits: { nodes: [] }
    })

    const { runner, calls } = createMockGh((args) => {
      const qArg = args.find((a) => a.startsWith('q=')) ?? ''
      const afterArg = args.find((a) => a.startsWith('after='))
      if (!qArg.includes('@me')) {
        if (afterArg === 'after=CURSOR_PAGE_1') {
          return {
            stdout: JSON.stringify({
              data: {
                viewer: { login: '1lck', avatarUrl: null },
                search: {
                  issueCount: 1332,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [makePr(31)]
                }
              }
            })
          }
        }
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: '1lck', avatarUrl: null },
              search: {
                issueCount: 1332,
                pageInfo: { hasNextPage: true, endCursor: 'CURSOR_PAGE_1' },
                nodes: [makePr(30)]
              }
            }
          })
        }
      }
      return {
        stdout: JSON.stringify({
          data: {
            viewer: { login: '1lck', avatarUrl: null },
            search: { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
          }
        })
      }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    const firstPage = await adapter.listAccountPullRequests({
      filter: 'all',
      state: 'OPEN',
      sort: 'updated',
      repo: 'CherryHQ/cherry-studio',
      limit: 30
    })
    expect(firstPage.totalCount).toBe(1332)
    expect(firstPage.hasNextPage).toBe(true)
    expect(firstPage.endCursor).toBe('CURSOR_PAGE_1')
    expect(firstPage.items.map((item) => item.number)).toEqual([30])

    calls.length = 0
    const secondPage = await adapter.listAccountPullRequests({
      filter: 'all',
      state: 'OPEN',
      sort: 'updated',
      repo: 'CherryHQ/cherry-studio',
      limit: 30,
      cursor: 'CURSOR_PAGE_1'
    })
    // Continuation fetch with scoped repo queries only the 'other' bucket with after=CURSOR_PAGE_1
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('after=CURSOR_PAGE_1')
    expect(secondPage.totalCount).toBe(1332)
    expect(secondPage.hasNextPage).toBe(false)
    expect(secondPage.endCursor).toBeNull()
    expect(secondPage.items.map((item) => item.number)).toEqual([31])
  })
})

describe('review workflow mutations', () => {
  const reviewDetailPayload = {
    data: {
      viewer: { login: '1lck' },
      repository: {
        nameWithOwner: 'CherryHQ/cherry-studio',
        viewerPermission: 'WRITE',
        mergeCommitAllowed: false,
        squashMergeAllowed: true,
        rebaseMergeAllowed: true,
        pullRequest: {
          id: 'PR_kwDOnode',
          number: 300,
          title: 'Review flow',
          body: '- [ ] task',
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/CherryHQ/cherry-studio/pull/300',
          updatedAt: '2026-12-04T00:00:00Z',
          headRefName: 'feat/review',
          headRefOid: 'a'.repeat(40),
          headRef: null,
          isCrossRepository: false,
          baseRefName: 'main',
          additions: 3,
          deletions: 1,
          changedFiles: 1,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'BEHIND',
          reviewDecision: null,
          viewerCanUpdate: true,
          viewerCanUpdateBranch: true,
          viewerCanEnableAutoMerge: false,
          viewerCanDisableAutoMerge: true,
          autoMergeRequest: { mergeMethod: 'SQUASH', enabledBy: { login: '1lck' } },
          author: { login: '1lck', avatarUrl: null },
          labels: { nodes: [] },
          reviewRequests: { nodes: [] },
          commits: { nodes: [] },
          reviews: { nodes: [] },
          comments: {
            nodes: [
              {
                id: 'IC_bot',
                body: 'Coverage report',
                createdAt: '2026-12-04T00:00:00Z',
                viewerCanUpdate: false,
                author: { __typename: 'Bot', login: 'codecov', avatarUrl: null },
                reactionGroups: [
                  { content: 'THUMBS_UP', viewerHasReacted: true, reactors: { totalCount: 2 } },
                  { content: 'HEART', viewerHasReacted: false, reactors: { totalCount: 0 } }
                ]
              }
            ]
          },
          reviewThreads: {
            nodes: [
              {
                id: 'RT_left',
                isResolved: false,
                isOutdated: false,
                path: 'src/a.ts',
                line: 4,
                startLine: null,
                diffSide: 'LEFT',
                comments: {
                  nodes: [
                    {
                      id: 'RC_1',
                      body: 'Why removed?',
                      createdAt: '2026-12-04T00:00:00Z',
                      viewerCanUpdate: true,
                      author: { __typename: 'User', login: 'kangfenmao', avatarUrl: null },
                      reactionGroups: []
                    }
                  ]
                }
              }
            ]
          },
          files: {
            nodes: [
              { path: 'src/a.ts', additions: 3, deletions: 1, changeType: 'MODIFIED', viewerViewedState: 'VIEWED' }
            ]
          }
        }
      }
    }
  }

  const isDetailQuery = (args: readonly string[]) =>
    args[0] === 'api' &&
    args[1] === 'graphql' &&
    (args.find((a) => a.startsWith('query=')) ?? '').includes('viewerPermission')

  it('maps review permissions, auto-merge, bots, reactions, diff sides, and viewed state from the detail read', async () => {
    const { provider } = createMockVcs()
    const { runner } = createMockGh(() => ({ stdout: JSON.stringify(reviewDetailPayload) }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    const detail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 300)

    expect(detail).toMatchObject({
      id: 'PR_kwDOnode',
      viewerLogin: '1lck',
      viewerCanWrite: true,
      viewerCanUpdateBranch: true,
      headRefExists: false,
      allowedMergeMethods: ['squash', 'rebase'],
      autoMerge: { method: 'squash', enabledBy: '1lck' }
    })
    expect(detail?.comments[0]).toMatchObject({
      isBot: true,
      viewerCanUpdate: false,
      reactions: [{ content: 'THUMBS_UP', count: 2, viewerHasReacted: true }]
    })
    expect(detail?.reviewThreads[0]).toMatchObject({ side: 'LEFT' })
    expect(detail?.reviewThreads[0]?.comments[0]).toMatchObject({ isBot: false, viewerCanUpdate: true })
    expect(detail?.files[0]?.viewerViewedState).toBe('VIEWED')
  })

  it('submits pending line comments as one review over stdin, reusing the node id from the detail read', async () => {
    const { provider } = createMockVcs()
    const { runner, calls, inputs } = createMockGh((args) => {
      if (isDetailQuery(args)) return { stdout: JSON.stringify(reviewDetailPayload) }
      return { stdout: JSON.stringify({ data: { addPullRequestReview: { pullRequestReview: { id: 'R_1' } } } }) }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 300)
    calls.length = 0
    inputs.length = 0

    await adapter.submitRepoReview('CherryHQ', 'cherry-studio', 300, 'REQUEST_CHANGES', 'Please fix', undefined, {
      commitId: 'b'.repeat(40),
      comments: [
        { path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'single line' },
        { path: 'src/a.ts', line: 14, side: 'RIGHT', startLine: 12, startSide: 'RIGHT', body: 'range' },
        { path: 'src/b.ts', line: 3, side: 'LEFT', startLine: 3, body: 'same-line range collapses' }
      ]
    })

    expect(calls).toEqual([['api', 'graphql', '--input', '-']])
    const sent = JSON.parse(inputs[0] ?? '{}') as { query: string; variables: Record<string, unknown> }
    expect(sent.query).toContain('addPullRequestReview')
    expect(sent.variables).toMatchObject({
      id: 'PR_kwDOnode',
      event: 'REQUEST_CHANGES',
      body: 'Please fix',
      commitOID: 'b'.repeat(40)
    })
    expect(sent.variables.threads).toEqual([
      { path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'single line' },
      { path: 'src/a.ts', line: 14, side: 'RIGHT', body: 'range', startLine: 12, startSide: 'RIGHT' },
      { path: 'src/b.ts', line: 3, side: 'LEFT', body: 'same-line range collapses' }
    ])
  })

  it('looks up the node id on demand for Viewed toggles and reuses it afterwards', async () => {
    const { provider } = createMockVcs()
    const { runner, calls, inputs } = createMockGh((args) => {
      if ((args.find((a) => a.startsWith('query=')) ?? '').includes('headRefOid')) {
        return {
          stdout: JSON.stringify({
            data: { repository: { pullRequest: { id: 'PR_lookup', headRefOid: 'c'.repeat(40) } } }
          })
        }
      }
      return { stdout: JSON.stringify({ data: {} }) }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await adapter.setRepoFileViewed('CherryHQ', 'cherry-studio', 301, 'src/a.ts', true)
    expect(calls[0]).toEqual(expect.arrayContaining(['owner=CherryHQ', 'name=cherry-studio', 'number=301']))
    const marked = JSON.parse(inputs[1] ?? '{}') as { query: string; variables: Record<string, unknown> }
    expect(marked.query).toContain('markFileAsViewed')
    expect(marked.variables).toEqual({ id: 'PR_lookup', path: 'src/a.ts' })

    calls.length = 0
    inputs.length = 0
    await adapter.setRepoFileViewed('CherryHQ', 'cherry-studio', 301, 'src/a.ts', false)
    expect(calls).toEqual([['api', 'graphql', '--input', '-']])
    expect(JSON.parse(inputs[0] ?? '{}').query).toContain('unmarkFileAsViewed')
  })

  it('rejects GraphQL error payloads instead of reporting a successful mutation', async () => {
    const { provider } = createMockVcs()
    const { runner } = createMockGh(() => ({
      stdout: JSON.stringify({ errors: [{ message: 'Resource not accessible by integration' }] })
    }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await expect(adapter.setReaction('IC_bot', 'HEART', true)).rejects.toThrow('Resource not accessible by integration')
    await expect(adapter.editRepoComment('IC_bot', 'issue', 'edited')).rejects.toThrow('Resource not accessible')
  })

  it('rejects unsafe reviewer logins and branch names before running gh', async () => {
    const { provider } = createMockVcs()
    const { runner, calls } = createMockGh(() => ({ stdout: '' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await expect(
      adapter.setRepoPullRequestReviewer({
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        number: 1,
        login: '--repo=x',
        requested: true
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(adapter.deleteRepoBranch('CherryHQ', 'cherry-studio', '../main')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
    expect(calls).toHaveLength(0)
  })

  it('returns the revert pull request and drives auto-merge through gh flags', async () => {
    const { provider } = createMockVcs()
    const { runner, calls } = createMockGh((args) => {
      if ((args.find((a) => a.startsWith('query=')) ?? '').includes('headRefOid')) {
        return {
          stdout: JSON.stringify({ data: { repository: { pullRequest: { id: 'PR_merged', headRefOid: '' } } } })
        }
      }
      if (args.includes('--input')) {
        return {
          stdout: JSON.stringify({
            data: { revertPullRequest: { revertPullRequest: { number: 302, url: 'https://github.com/o/r/pull/302' } } }
          })
        }
      }
      return { stdout: '' }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await expect(adapter.revertRepoPullRequest('CherryHQ', 'cherry-studio', 300)).resolves.toEqual({
      number: 302,
      url: 'https://github.com/o/r/pull/302'
    })

    await adapter.setRepoPullRequestAutoMerge('CherryHQ', 'cherry-studio', 300, true, 'rebase')
    await adapter.setRepoPullRequestAutoMerge('CherryHQ', 'cherry-studio', 300, false)
    expect(calls).toContainEqual(['pr', 'merge', '300', '-R', 'CherryHQ/cherry-studio', '--auto', '--rebase'])
    expect(calls).toContainEqual(['pr', 'merge', '300', '-R', 'CherryHQ/cherry-studio', '--disable-auto'])

    await adapter.setRepoPullRequestState('CherryHQ', 'cherry-studio', 300, 'CLOSED', undefined, 'Superseded')
    expect(calls).toContainEqual(['pr', 'close', '300', '-R', 'CherryHQ/cherry-studio', '--comment', 'Superseded'])
  })

  it('matches local workspaces by remote URL (preferring origin) and clones missing repos', async () => {
    const { provider } = createMockVcs()
    const detectRepository = vi.mocked(provider.detectRepository)
    detectRepository.mockImplementation(async (workspacePath: string) => {
      if (workspacePath === '/ws/cherry') {
        return {
          root: workspacePath,
          commonDir: `${workspacePath}/.git`,
          isLinkedWorktree: false,
          remotes: [
            { name: 'fork', url: 'https://github.com/1lck/cherry-studio.git' },
            { name: 'origin', url: 'git@github.com:cherryhq/cherry-studio.git' }
          ]
        }
      }
      if (workspacePath === '/ws/fork-only') {
        return {
          root: workspacePath,
          commonDir: `${workspacePath}/.git`,
          isLinkedWorktree: false,
          remotes: [{ name: 'upstream', url: 'https://github.com/CherryHQ/cherry-studio' }]
        }
      }
      return null
    })

    const { runner, calls } = createMockGh(() => ({ stdout: '' }))
    const tmpDataDir = await mkdtemp(path.join(tmpdir(), 'gh-clone-test-'))
    try {
      const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider, dataDir: tmpDataDir })

      const matches = await adapter.matchLocalWorkspaces('CherryHQ', 'cherry-studio', [
        '/ws/unrelated',
        '/ws/cherry',
        '/ws/fork-only'
      ])
      expect(matches).toEqual([
        { path: '/ws/cherry', remoteName: 'origin' },
        { path: '/ws/fork-only', remoteName: 'upstream' }
      ])

      await expect(adapter.cloneRepo('..', 'cherry-studio')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

      const cloned = await adapter.cloneRepo('1lck', 'Lithe-IDEA')
      expect(cloned).toEqual({ path: path.join(tmpDataDir, 'repos', '1lck', 'Lithe-IDEA'), reused: false })
      expect(calls).toContainEqual([
        'repo',
        'clone',
        '1lck/Lithe-IDEA',
        path.join(tmpDataDir, 'repos', '1lck', 'Lithe-IDEA')
      ])
    } finally {
      await rm(tmpDataDir, { recursive: true, force: true })
    }
  })

  it('clones into reposDir when provided instead of dataDir/repos', async () => {
    const { provider } = createMockVcs()
    vi.mocked(provider.detectRepository).mockResolvedValue(null)
    const { runner, calls } = createMockGh(() => ({ stdout: '' }))
    const tmpDataDir = await mkdtemp(path.join(tmpdir(), 'gh-clone-data-'))
    const tmpReposDir = await mkdtemp(path.join(tmpdir(), 'gh-clone-repos-'))
    try {
      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        dataDir: tmpDataDir,
        reposDir: tmpReposDir
      })
      const cloned = await adapter.cloneRepo('CherryHQ', 'cherry-studio')
      expect(cloned).toEqual({ path: path.join(tmpReposDir, 'CherryHQ', 'cherry-studio'), reused: false })
      expect(calls).toContainEqual([
        'repo',
        'clone',
        'CherryHQ/cherry-studio',
        path.join(tmpReposDir, 'CherryHQ', 'cherry-studio')
      ])
    } finally {
      await rm(tmpDataDir, { recursive: true, force: true })
      await rm(tmpReposDir, { recursive: true, force: true })
    }
  })

  it('extracts PR numbers from PR worktree branch names', () => {
    expect(extractPrNumberFromBranch('pr/26349-feat-derived-workspace')).toBe(26349)
    expect(extractPrNumberFromBranch('pr/42')).toBe(42)
    expect(extractPrNumberFromBranch('feat/pr-123')).toBeNull()
    expect(extractPrNumberFromBranch('main')).toBeNull()
    expect(extractPrNumberFromBranch(null)).toBeNull()
  })

  it('merges fallback PR from an isolated PR worktree without deleting the pushed generated worktree branch', async () => {
    const { provider } = createMockVcs({ branch: 'pr/26349-feat-derived-workspace' })
    provider.detectRepository = vi.fn(async () => ({
      root: '/repo-wt',
      commonDir: '/repo/.git',
      isLinkedWorktree: true,
      remotes: [{ name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
    }))

    const { runner, calls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'pr' && args[1] === 'view') {
        if (!args.includes('26349')) {
          return new CliCommandError(
            'gh',
            args,
            1,
            '',
            'no pull requests found for branch "pr/26349-feat-derived-workspace"'
          )
        }
        return {
          stdout: JSON.stringify({
            number: 26349,
            title: 'Derived workspace PR',
            state: 'MERGED',
            isDraft: false,
            url: 'https://github.com/CherryHQ/cherry-studio/pull/26349',
            headRefName: 'feat/derived-workspace',
            baseRefName: 'main',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' },
            statusCheckRollup: []
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const status = await adapter.getWorkspaceStatus('/repo-wt')
    expect(status.pr?.number).toBe(26349)

    await adapter.mergePullRequest('/repo-wt', 26349, 'squash', true)
    expect(calls).toContainEqual(['pr', 'merge', '26349', '-R', 'CherryHQ/cherry-studio', '--squash'])
    expect(calls).toContainEqual([
      'api',
      '-X',
      'DELETE',
      'repos/CherryHQ/cherry-studio/git/refs/heads/feat/derived-workspace'
    ])
    expect(calls).not.toContainEqual([
      'api',
      '-X',
      'DELETE',
      'repos/CherryHQ/cherry-studio/git/refs/heads/pr/26349-feat-derived-workspace'
    ])
  })

  it('fetches check logs using explicit owner/repo when workspacePath is absent or points to another repo', async () => {
    const { provider } = createMockVcs()
    const { runner, calls } = createMockGh(() => ({ stdout: 'repo A job log' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    const res = await adapter.getCheckLog(undefined, '555666', {
      owner: 'orgA',
      repo: 'repoA',
      jobId: '777'
    })
    expect(res).toEqual({ log: 'repo A job log', truncated: false, scope: 'job' })
    expect(calls[0]).toEqual(['run', 'view', '555666', '-R', 'orgA/repoA', '--job', '777', '--log-failed'])
  })

  it('keeps defaultBranch independent of session targetBranch, normalizes remote prefixes, and isolates/forces cache by sessionId', async () => {
    const sessionTargets = new Map<string, string>([
      ['s1', 'origin/release'],
      ['s2', 'release/v2']
    ])
    let currentBranch = 'main'
    const { provider } = createMockVcs()
    provider.getStatus = vi.fn(async () => ({
      head: { kind: 'branch' as const, name: currentBranch },
      upstream: null,
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      hasConflicts: false
    }))
    provider.resolveTargetBranch = vi.fn(async (_cwd, opts) => {
      const sid = (opts as { readonly sessionId?: string } | undefined)?.sessionId
      return (sid ? sessionTargets.get(sid) : undefined) ?? 'main'
    })

    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'pr' && args[1] === 'view') {
        return new CliCommandError('gh', args, 1, '', 'no pull requests found for branch')
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    // On 'main': defaultBranch is 'main', isDefaultBranch is true, while session s1 targetBranch normalizes 'origin/release' -> 'release'.
    const s1OnMain = await adapter.getWorkspaceStatus('/repo', { sessionId: 's1' })
    expect(s1OnMain).toMatchObject({
      branch: 'main',
      defaultBranch: 'main',
      targetBranch: 'release',
      isDefaultBranch: true
    })

    // Local slash branch ('release/v2') is preserved for s2 without stripping 'origin/'.
    const s2Status = await adapter.getWorkspaceStatus('/repo', { sessionId: 's2' })
    expect(s2Status).toMatchObject({
      branch: 'main',
      defaultBranch: 'main',
      targetBranch: 'release/v2',
      isDefaultBranch: true
    })

    // On 'release': defaultBranch stays 'main' and isDefaultBranch is false even though targetBranch is 'release'.
    currentBranch = 'release'
    sessionTargets.set('s1', 'hotfix')
    const s1Cached = await adapter.getWorkspaceStatus('/repo', { sessionId: 's1' })
    expect(s1Cached.targetBranch).toBe('release')

    // force: true bypasses the per-session TTL cache and sees both updated branch and session targetBranch.
    const s1Forced = await adapter.getWorkspaceStatus('/repo', { sessionId: 's1', force: true })
    expect(s1Forced).toMatchObject({
      branch: 'release',
      defaultBranch: 'main',
      targetBranch: 'hotfix',
      isDefaultBranch: false
    })
  })
})

import { describe, expect, it, vi } from 'vitest'

import type { SurfaceScope } from '@cherrystudio/plugin-sdk/server'
import type { VcsProvider, VcsRemoteInfo, VcsTargetBranch } from '@cherrystudio/plugin-vcs/contract'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import en from '../../locales/en-us.json'
import zh from '../../locales/zh-cn.json'
import { pullRequestStatus } from '../../review'
import { CliCommandError, type CliRunOptions, type CliRunResult, type GhCliRunner } from '../cli'
import { createGhCliGitHubAdapter } from '../githubAdapter'
import { PullRequestSummarySchema } from '../rpcContract'
import { createReviewSurfaces } from '../surfaces'

function createMockGh(
  handler: (args: readonly string[], opts?: CliRunOptions) => CliRunResult | Error | Promise<CliRunResult | Error>
) {
  const calls: Array<{ readonly args: readonly string[]; readonly opts?: CliRunOptions }> = []
  const runner: GhCliRunner = {
    findGh: vi.fn(async () => '/usr/local/bin/gh'),
    runGh: vi.fn(async (args, opts) => {
      calls.push({ args, opts })
      const res = await handler(args, opts)
      if (res instanceof Error) throw res
      return res
    })
  }
  return { runner, calls }
}

function getArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

function projectGhJsonFields(full: Record<string, unknown>, args: readonly string[]): Record<string, unknown> {
  const fields = (getArgValue(args, '--json') ?? '').split(',').filter(Boolean)
  const projected: Record<string, unknown> = {}
  for (const field of fields) {
    if (field in full) projected[field] = full[field]
  }
  return projected
}

function createFakeVcs(opts?: {
  readonly branch?: string
  readonly isLinkedWorktree?: boolean
  readonly fetchSource?: { remote: string; ref: string }
  readonly remotes?: readonly VcsRemoteInfo[]
  readonly defaultTarget?: VcsTargetBranch
  readonly sessionTarget?: VcsTargetBranch
  readonly onHint?: (
    cwd: string,
    sessionId: string,
    hint: { readonly branch: string; readonly candidates: readonly string[] } | null
  ) => VcsTargetBranch | null
  readonly commits?: readonly { readonly sha: string; readonly shortSha: string; readonly subject: string }[]
}): VcsProvider {
  const remotes = opts?.remotes ?? [{ name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
  const defaultTarget: VcsTargetBranch = opts?.defaultTarget ?? {
    ref: 'refs/heads/main',
    branchName: 'main',
    kind: 'local',
    remoteName: null
  }
  const sessionTarget = opts?.sessionTarget ?? defaultTarget
  const branch = opts?.branch ?? 'feat/test'

  return {
    id: 'cherry.git',
    detectRepository: vi.fn(async () => ({
      root: '/repo',
      commonDir: '/repo/.git',
      isLinkedWorktree: Boolean(opts?.isLinkedWorktree),
      remotes
    })),
    getStatus: vi.fn(async () => ({
      head: { kind: 'branch' as const, name: branch },
      upstream: null,
      fetchSource: opts?.fetchSource,
      ahead: 1,
      behind: 0,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      hasConflicts: false
    })),
    listBranches: vi.fn(async () => []),
    resolveTargetBranch: vi.fn(async (_cwd, callOpts) => (callOpts?.sessionId ? sessionTarget : defaultTarget)),
    setSessionTargetBranchHint: opts?.onHint
      ? vi.fn(async (cwd, sessionId, hint) => opts.onHint!(cwd, sessionId, hint))
      : undefined,
    checkoutBranch: vi.fn(async () => {}),
    listCommits: vi.fn(async () =>
      (opts?.commits ?? []).map((c) => ({
        sha: c.sha,
        shortSha: c.shortSha,
        subject: c.subject,
        author: 'dev',
        authoredAt: 1_700_000_000_000
      }))
    ),
    getDiffSummary: vi.fn(async () => []),
    getFileDiff: vi.fn(async () => ({
      path: '',
      previousPath: null,
      kind: 'modified' as const,
      binary: false,
      patch: '',
      truncated: false
    })),
    stage: vi.fn(async () => {}),
    unstage: vi.fn(async () => {}),
    discard: vi.fn(async () => {}),
    commit: vi.fn(async () => ({ sha: 'deadbeef' })),
    push: vi.fn(async () => {}),
    pull: vi.fn(async () => {}),
    fetch: vi.fn(async () => {}),
    listConflicts: vi.fn(async () => []),
    worktree: {
      list: vi.fn(async () => []),
      create: vi.fn(async () => {
        throw new Error('unused')
      }),
      remove: vi.fn(async () => {})
    },
    captureTreeSnapshot: vi.fn(async () => ({ treeOid: 'tree', headOid: 'head' }))
  }
}

describe('GitHub adapter C1/C2/C3 contracts', () => {
  it('C1: normalizes full refs/heads and refs/remotes target refs to GitHub base branch names without stripping local slashed prefixes', async () => {
    const vcs = createFakeVcs({
      branch: 'feat/backport',
      sessionTarget: {
        ref: 'refs/remotes/origin/release',
        branchName: 'release',
        kind: 'remote',
        remoteName: 'origin'
      }
    })

    const { runner, calls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n', stderr: '' }
      if (args[0] === 'api' && args.includes('graphql')) {
        return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }), stderr: '' }
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        return { stdout: 'https://github.com/CherryHQ/cherry-studio/pull/99\n', stderr: '' }
      }
      return { stdout: '', stderr: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })
    const status = await adapter.getWorkspaceStatus('/repo', { sessionId: 'sess-1', force: true })
    expect(status.targetBranch).toBe('release')

    // Even when a caller passes a full ref to runStackedAction, --base must receive `release`, never `refs/remotes/origin/release`.
    await adapter.runStackedAction({
      workspacePath: '/repo',
      action: 'commit_push_pr',
      prTitle: 'Backport fix',
      baseBranch: 'refs/remotes/origin/release'
    })
    const createCall = calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create')
    expect(createCall).toBeDefined()
    expect(getArgValue(createCall!.args, '--base')).toBe('release')
  })

  it('C2: filters auto-discovered workspace PR by normalized target branch while preserving explicit PR selection', async () => {
    const vcs = createFakeVcs({
      branch: 'feat/shared',
      sessionTarget: {
        ref: 'refs/remotes/origin/release',
        branchName: 'release',
        kind: 'remote',
        remoteName: 'origin'
      }
    })

    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n', stderr: '' }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 101,
                      title: 'Feature to main',
                      state: 'OPEN',
                      isDraft: false,
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/101',
                      headRefName: 'feat/shared',
                      baseRefName: 'main',
                      reviewDecision: null,
                      headRepositoryOwner: { login: 'CherryHQ' },
                      commits: { nodes: [] }
                    }
                  ]
                }
              }
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'pr' && args[1] === 'view' && args[2] === '101') {
        return {
          stdout: JSON.stringify({
            number: 101,
            title: 'Feature to main',
            body: '',
            state: 'OPEN',
            isDraft: false,
            url: 'https://github.com/CherryHQ/cherry-studio/pull/101',
            headRefName: 'feat/shared',
            baseRefName: 'main',
            author: { login: 'dev' },
            additions: 1,
            deletions: 0,
            changedFiles: 1,
            mergeable: 'MERGEABLE',
            mergeStateStatus: 'CLEAN',
            reviewDecision: null,
            statusCheckRollup: [],
            reviews: [],
            comments: []
          }),
          stderr: ''
        }
      }
      return { stdout: '', stderr: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })

    // Auto-discovery under target `release` must NOT falsely match PR #101 targeting `main`.
    const releaseStatus = await adapter.getWorkspaceStatus('/repo', { sessionId: 'sess-release', force: true })
    expect(releaseStatus.targetBranch).toBe('release')
    expect(releaseStatus.pr).toBeNull()

    // Under default target `main`, auto-discovery matches PR #101.
    const mainStatus = await adapter.getWorkspaceStatus('/repo', { force: true })
    expect(mainStatus.targetBranch).toBe('main')
    expect(mainStatus.pr?.number).toBe(101)

    // Explicit PR number selection still works regardless of session target.
    const explicitDetail = await adapter.getPullRequestDetail('/repo', 101, undefined, { sessionId: 'sess-release' })
    expect(explicitDetail?.number).toBe(101)
    expect(explicitDetail?.baseRefName).toBe('main')
  })

  it('C3: resolves fork+upstream linked worktree PR identity via commit OID rather than guessing origin fork', async () => {
    const upstreamCommitSha = '1111111111111111111111111111111111111111'
    const forkCommitSha = '2222222222222222222222222222222222222222'
    const vcs = createFakeVcs({
      branch: 'pr/42-upstream-fix',
      isLinkedWorktree: true,
      remotes: [
        { name: 'origin', url: 'git@github.com:alice-fork/cherry-studio.git' },
        { name: 'upstream', url: 'git@github.com:CherryHQ/cherry-studio.git' }
      ],
      commits: [{ sha: upstreamCommitSha, shortSha: '1111111', subject: 'upstream fix' }]
    })

    const { runner, calls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account alice\n', stderr: '' }
      if (args[0] === 'api' && args.includes('graphql')) {
        return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }), stderr: '' }
      }
      if (args[0] === 'pr' && args[1] === 'view' && args[2] === '42') {
        const repoSpec = getArgValue(args, '-R')
        if (repoSpec === 'github.com/alice-fork/cherry-studio') {
          return {
            stdout: JSON.stringify({
              number: 42,
              title: 'Wrong Fork PR #42',
              state: 'OPEN',
              isDraft: false,
              url: 'https://github.com/alice-fork/cherry-studio/pull/42',
              headRefName: 'fork-unrelated',
              headRefOid: forkCommitSha,
              baseRefName: 'main',
              reviewDecision: null,
              statusCheckRollup: []
            }),
            stderr: ''
          }
        }
        if (repoSpec === 'github.com/CherryHQ/cherry-studio') {
          return {
            stdout: JSON.stringify({
              number: 42,
              title: 'Real Upstream PR #42',
              state: 'OPEN',
              isDraft: false,
              url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
              headRefName: 'upstream/fix',
              headRefOid: upstreamCommitSha,
              baseRefName: 'main',
              reviewDecision: null,
              statusCheckRollup: []
            }),
            stderr: ''
          }
        }
      }
      return { stdout: '', stderr: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })
    const status = await adapter.getWorkspaceStatus('/repo', { force: true })
    expect(status.host).toBe('github.com')
    expect(status.owner).toBe('CherryHQ')
    expect(status.repo).toBe('cherry-studio')
    expect(status.pr?.number).toBe(42)
    expect(status.pr?.title).toBe('Real Upstream PR #42')

    const reads = () => calls.filter(({ args }) => args[0] === 'pr' && args[1] === 'view').length
    const initial = reads()
    adapter.invalidatePullRequest({ host: 'github.com', owner: 'alice-fork', repo: 'cherry-studio', number: 42 })
    await adapter.getWorkspaceStatus('/repo')
    expect(reads()).toBe(initial)

    // Subsequent write with expectedRepo pointing to upstream targets upstream rather than failing on origin.
    await adapter.addComment('/repo', 42, 'Looks good', undefined, {
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio'
    })
    await adapter.getWorkspaceStatus('/repo')
    expect(reads()).toBe(initial * 2)
    const commentCall = calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'comment')
    expect(commentCall).toBeDefined()
    expect(getArgValue(commentCall!.args, '-R')).toBe('github.com/CherryHQ/cherry-studio')
  })

  it('uses the recorded source after branch fallback and refuses to replace a removed remote with origin', async () => {
    const origin = { name: 'origin', url: 'git@github.com:alice-fork/project.git' }
    const upstream = { name: 'upstream', url: 'git@github.com:org/project.git' }
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n', stderr: '' }
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 42,
            title: 'Review',
            state: 'OPEN',
            url: 'https://github.com/org/project/pull/42',
            headRefName: 'feature',
            baseRefName: 'main'
          }),
          stderr: ''
        }
      }
      return { stdout: '', stderr: '' }
    })
    const lookup = async (remotes: VcsRemoteInfo[]) => {
      const vcs = createFakeVcs({
        branch: 'cherry/pr-42',
        isLinkedWorktree: true,
        fetchSource: { remote: 'upstream', ref: 'refs/pull/42/head' },
        remotes
      })
      const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })
      return adapter.getWorkspaceStatus('/repo', { force: true })
    }
    expect(await lookup([origin, upstream])).toMatchObject({ owner: 'org', pr: { number: 42 } })
    expect((await lookup([origin])).pr).toBeNull()
    expect(calls.filter((c) => c.args[0] === 'pr').map((c) => getArgValue(c.args, '-R'))).toEqual([
      'github.com/org/project'
    ])
  })

  it('keeps a named fetch-source remote when normalization merges it with another remote identity', async () => {
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n', stderr: '' }
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 42,
            title: 'Review',
            state: 'OPEN',
            url: 'https://github.com/org/project/pull/42',
            headRefName: 'feature',
            baseRefName: 'main'
          }),
          stderr: ''
        }
      }
      return { stdout: '', stderr: '' }
    })
    const vcs = createFakeVcs({
      branch: 'pr/42-review',
      isLinkedWorktree: true,
      fetchSource: { remote: 'upstream', ref: 'refs/pull/42/head' },
      remotes: [
        { name: 'origin', url: 'https://github.com/org/project.git/' },
        { name: 'upstream', url: 'git@github.com:org/project.git' }
      ]
    })
    const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })

    expect(await adapter.getWorkspaceStatus('/repo', { force: true })).toMatchObject({
      isGitHubRepo: true,
      host: 'github.com',
      owner: 'org',
      repo: 'project',
      pr: { number: 42, title: 'Review' }
    })
    expect(calls.filter((c) => c.args[0] === 'pr').map((c) => getArgValue(c.args, '-R'))).toEqual([
      'github.com/org/project'
    ])
  })

  it('C3: returns no PR when fork+upstream worktree identity cannot be verified against commits', async () => {
    const vcs = createFakeVcs({
      branch: 'pr/42-unknown',
      isLinkedWorktree: true,
      remotes: [
        { name: 'origin', url: 'git@github.com:alice-fork/cherry-studio.git' },
        { name: 'upstream', url: 'git@github.com:CherryHQ/cherry-studio.git' }
      ],
      commits: [{ sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', shortSha: 'aaaaaaa', subject: 'unrelated' }]
    })

    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account alice\n', stderr: '' }
      if (args[0] === 'api' && args.includes('graphql')) {
        return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }), stderr: '' }
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        const repoSpec = getArgValue(args, '-R')
        if (repoSpec === 'github.com/alice-fork/cherry-studio') {
          return {
            stdout: JSON.stringify({
              number: 42,
              title: 'Fork PR #42',
              state: 'OPEN',
              isDraft: false,
              url: 'https://github.com/alice-fork/cherry-studio/pull/42',
              headRefName: 'unknown',
              headRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              baseRefName: 'main',
              reviewDecision: null,
              statusCheckRollup: []
            }),
            stderr: ''
          }
        }
        return new CliCommandError('gh', args, 1, '', 'GraphQL: Could not resolve to a PullRequest')
      }
      return { stdout: '', stderr: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })
    const status = await adapter.getWorkspaceStatus('/repo', { force: true })
    expect(status.pr).toBeNull()
  })

  it('C3: preserves explicit enterprise host across inbox detail, comment, review, thread, merge, and check logs', async () => {
    const vcs = createFakeVcs()
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: 'corp-dev' },
              repository: {
                nameWithOwner: 'corp/app',
                viewerPermission: 'WRITE',
                pullRequest: {
                  id: 'PR_corp_7',
                  number: 7,
                  title: 'Enterprise PR',
                  body: '',
                  state: 'MERGED',
                  isDraft: false,
                  url: 'https://ghe.example.com/corp/app/pull/7',
                  updatedAt: '2026-12-01T00:00:00Z',
                  headRefName: 'feat/ghe',
                  baseRefName: 'main',
                  headRefOid: 'c'.repeat(40),
                  baseRefOid: 'd'.repeat(40),
                  isCrossRepository: false,
                  commits: { nodes: [] },
                  commitList: { nodes: [] },
                  reviews: { nodes: [] },
                  comments: { nodes: [] },
                  reviewThreads: { nodes: [] },
                  files: { nodes: [] }
                }
              }
            }
          }),
          stderr: ''
        }
      }
      return { stdout: 'ghe log output', stderr: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })
    const gheHost = 'ghe.example.com'

    const detail = await adapter.getRepoPullRequestDetail('corp', 'app', 7, undefined, true, gheHost)
    expect(detail?.host).toBe(gheHost)
    expect(calls.at(-1)?.opts?.host).toBe(gheHost)

    await adapter.addRepoComment('corp', 'app', 7, 'Ship it', undefined, gheHost)
    expect(calls.at(-1)?.opts?.host).toBe(gheHost)
    expect(getArgValue(calls.at(-1)!.args, '-R')).toBe('ghe.example.com/corp/app')

    await adapter.submitRepoReview('corp', 'app', 7, 'APPROVE', 'LGTM', undefined, undefined, gheHost)
    expect(calls.at(-1)?.opts?.host).toBe(gheHost)
    expect(getArgValue(calls.at(-1)!.args, '-R')).toBe('ghe.example.com/corp/app')

    await adapter.replyRepoReviewThread('corp', 'app', 7, 'T_1', 'Fixed', undefined, gheHost)
    expect(calls.at(-1)?.opts?.host).toBe(gheHost)
    expect(getArgValue(calls.at(-1)!.args, '--hostname')).toBe(gheHost)

    await adapter.setRepoReviewThreadResolved('T_1', true, undefined, gheHost)
    expect(calls.at(-1)?.opts?.host).toBe(gheHost)
    expect(getArgValue(calls.at(-1)!.args, '--hostname')).toBe(gheHost)

    await adapter.mergeRepoPullRequest('corp', 'app', 7, 'squash', false, 'feat/ghe', undefined, undefined, gheHost)
    const mergeCall = calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'merge')
    expect(mergeCall?.opts?.host).toBe(gheHost)
    expect(getArgValue(mergeCall!.args, '-R')).toBe('ghe.example.com/corp/app')

    await adapter.getCheckLog(undefined, '999', { host: gheHost, owner: 'corp', repo: 'app', jobId: '123' })
    const logCall = calls.find((c) => c.args[0] === 'run' && c.args[1] === 'view')
    expect(logCall?.opts?.host).toBe(gheHost)
    expect(getArgValue(logCall!.args, '-R')).toBe('ghe.example.com/corp/app')
  })

  it('syncs open PR base branch as a non-manual P2 hint and clears it when no open PR exists', async () => {
    const hints: Array<{
      readonly sessionId: string
      readonly hint: { readonly branch: string; readonly candidates: readonly string[] } | null
    }> = []
    let prState: 'OPEN' | 'MERGED' = 'OPEN'

    const vcs = createFakeVcs({
      branch: 'feat/retargeted',
      defaultTarget: {
        ref: 'refs/remotes/origin/main',
        branchName: 'main',
        kind: 'remote',
        remoteName: 'origin',
        source: 'default'
      },
      sessionTarget: {
        ref: 'refs/remotes/origin/main',
        branchName: 'main',
        kind: 'remote',
        remoteName: 'origin',
        source: 'default'
      },
      onHint: (_cwd, sessionId, hint) => {
        hints.push({ sessionId, hint })
        if (!hint) {
          return {
            ref: 'refs/remotes/origin/main',
            branchName: 'main',
            kind: 'remote',
            remoteName: 'origin',
            source: 'default'
          }
        }
        return {
          ref: hint.candidates[0],
          branchName: 'release/1.0',
          kind: 'remote',
          remoteName: 'origin',
          source: 'inferred'
        }
      }
    })

    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n', stderr: '' }
      if (args[0] === 'api' && args.includes('graphql')) {
        const query = getArgValue(args, '-f') ?? args.join(' ')
        const isOpenQuery = query.includes('states: [OPEN]')
        const nodes =
          prState === 'OPEN' && isOpenQuery
            ? [
                {
                  number: 205,
                  title: 'Backport to release/1.0',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/CherryHQ/cherry-studio/pull/205',
                  headRefName: 'feat/retargeted',
                  baseRefName: 'release/1.0',
                  reviewDecision: null,
                  headRepositoryOwner: { login: 'CherryHQ' },
                  commits: { nodes: [] }
                }
              ]
            : []
        return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes } } } }), stderr: '' }
      }
      return { stdout: '', stderr: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })

    // Without a manual P1 target, auto-discovery finds the OPEN PR targeting release/1.0 and syncs P2 hint.
    const openStatus = await adapter.getWorkspaceStatus('/repo', { sessionId: 'sess-p2', force: true })
    expect(openStatus.pr?.number).toBe(205)
    expect(openStatus.targetBranch).toBe('release/1.0')
    expect(hints).toEqual([
      {
        sessionId: 'sess-p2',
        hint: {
          branch: 'feat/retargeted',
          candidates: ['refs/remotes/origin/release/1.0', 'refs/heads/release/1.0']
        }
      }
    ])

    // Once the PR is no longer OPEN, GitHub clears the stale P2 hint.
    prState = 'MERGED'
    const mergedStatus = await adapter.getWorkspaceStatus('/repo', { sessionId: 'sess-p2', force: true })
    expect(mergedStatus.pr).toBeNull()
    expect(mergedStatus.targetBranch).toBe('main')
    expect(hints.at(-1)).toEqual({ sessionId: 'sess-p2', hint: null })
  })

  it('syncs upstream remote candidate first for provisioned PR review worktrees', async () => {
    const hints: Array<{
      readonly sessionId: string
      readonly hint: { readonly branch: string; readonly candidates: readonly string[] } | null
    }> = []

    const vcs = createFakeVcs({
      branch: 'pr/42-upstream',
      isLinkedWorktree: true,
      fetchSource: { remote: 'upstream', ref: 'refs/pull/42/head' },
      remotes: [
        { name: 'origin', url: 'git@github.com:alice-fork/cherry-studio.git' },
        { name: 'upstream', url: 'git@github.com:CherryHQ/cherry-studio.git' }
      ],
      onHint: (_cwd, sessionId, hint) => {
        hints.push({ sessionId, hint })
        return hint
          ? {
              ref: hint.candidates[0],
              branchName: 'release/2.0',
              kind: 'remote',
              remoteName: 'upstream',
              source: 'inferred'
            }
          : null
      }
    })

    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account alice\n', stderr: '' }
      if (args[0] === 'pr' && args[1] === 'view' && args[2] === '42') {
        return {
          stdout: JSON.stringify({
            number: 42,
            title: 'Upstream release PR',
            state: 'OPEN',
            isDraft: false,
            url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
            headRefName: 'fix/release',
            headRefOid: 'a'.repeat(40),
            baseRefName: 'release/2.0',
            reviewDecision: null,
            statusCheckRollup: []
          }),
          stderr: ''
        }
      }
      return { stdout: '', stderr: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })
    const status = await adapter.getWorkspaceStatus('/repo', { sessionId: 'sess-review', force: true })
    expect(status.pr?.number).toBe(42)
    expect(status.targetBranch).toBe('release/2.0')
    expect(hints).toEqual([
      {
        sessionId: 'sess-review',
        hint: {
          branch: 'pr/42-upstream',
          candidates: ['refs/remotes/upstream/release/2.0', 'refs/remotes/origin/release/2.0', 'refs/heads/release/2.0']
        }
      }
    ])
  })

  it('returns conflict fields matching the upstream head branch for both linked worktree by-number paths', async () => {
    const headCommitSha = '4242424242424242424242424242424242424242'
    const prFixture: Record<string, unknown> = {
      number: 42,
      title: 'Conflicted upstream PR',
      state: 'OPEN',
      isDraft: false,
      mergeable: 'CONFLICTING',
      mergeStateStatus: 'DIRTY',
      url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
      headRefName: 'fix/conflict',
      headRefOid: headCommitSha,
      baseRefName: 'main',
      reviewDecision: null,
      statusCheckRollup: []
    }
    const remotes = [
      { name: 'origin', url: 'git@github.com:alice-fork/cherry-studio.git' },
      { name: 'upstream', url: 'git@github.com:CherryHQ/cherry-studio.git' }
    ]

    const readStatus = async (vcs: VcsProvider, gqlNodes: readonly Record<string, unknown>[]) => {
      const { runner, calls } = createMockGh((args) => {
        if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account alice\n', stderr: '' }
        if (args[0] === 'api' && args.includes('graphql')) {
          return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: gqlNodes } } } }), stderr: '' }
        }
        if (args[0] === 'pr' && args[1] === 'view' && args[2] === '42') {
          const repoSpec = getArgValue(args, '-R')
          if (repoSpec === 'github.com/CherryHQ/cherry-studio') {
            return { stdout: JSON.stringify(projectGhJsonFields(prFixture, args)), stderr: '' }
          }
          return new CliCommandError('gh', args, 1, '', 'GraphQL: Could not resolve to a PullRequest')
        }
        return { stdout: '', stderr: '' }
      })
      const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })
      const status = await adapter.getWorkspaceStatus('/repo', { force: true })
      return { status, calls }
    }

    const headResult = await readStatus(
      createFakeVcs({
        branch: 'fix/conflict',
        isLinkedWorktree: false,
        remotes: [{ name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
      }),
      [{ ...prFixture, headRepositoryOwner: { login: 'CherryHQ' }, commits: { nodes: [] } }]
    )
    expect(headResult.status.pr?.mergeable).toBe('CONFLICTING')
    expect(headResult.status.pr?.mergeStateStatus).toBe('DIRTY')

    const provisionedResult = await readStatus(
      createFakeVcs({
        branch: 'pr/42-upstream',
        isLinkedWorktree: true,
        fetchSource: { remote: 'upstream', ref: 'refs/pull/42/head' },
        remotes
      }),
      []
    )
    const fallbackResult = await readStatus(
      createFakeVcs({
        branch: 'pr/42-upstream-fix',
        isLinkedWorktree: true,
        remotes,
        commits: [{ sha: headCommitSha, shortSha: '4242424', subject: 'conflicted fix' }]
      }),
      []
    )

    for (const result of [provisionedResult, fallbackResult]) {
      const viewCall = result.calls.find(
        (c) =>
          c.args[0] === 'pr' &&
          c.args[1] === 'view' &&
          getArgValue(c.args, '-R') === 'github.com/CherryHQ/cherry-studio'
      )
      expect(viewCall).toBeDefined()
      const requestedFields = (getArgValue(viewCall!.args, '--json') ?? '').split(',')
      expect(requestedFields).toContain('mergeable')
      expect(requestedFields).toContain('mergeStateStatus')
      expect(requestedFields).not.toContain('isInMergeQueue')

      const parsed = PullRequestSummarySchema.parse(result.status.pr)
      expect(parsed.mergeable).toBe(headResult.status.pr?.mergeable)
      expect(parsed.mergeStateStatus).toBe(headResult.status.pr?.mergeStateStatus)
    }
  })

  it('shows the same conflict badge and panel tab on head branch, linked worktree first open, and rebuilt service reopen', async () => {
    const prFixture: Record<string, unknown> = {
      number: 42,
      title: 'Conflicted upstream PR',
      state: 'OPEN',
      isDraft: false,
      mergeable: 'CONFLICTING',
      mergeStateStatus: 'DIRTY',
      url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
      headRefName: 'fix/conflict',
      headRefOid: '42'.repeat(20),
      baseRefName: 'main',
      reviewDecision: null,
      statusCheckRollup: []
    }
    const remotes = [
      { name: 'origin', url: 'git@github.com:alice-fork/cherry-studio.git' },
      { name: 'upstream', url: 'git@github.com:CherryHQ/cherry-studio.git' }
    ]
    const scope: SurfaceScope = {
      sessionId: 'sess-42',
      workspacePath: '/repo',
      workspaceId: 'w',
      environmentId: null,
      locale: 'en-us'
    }
    const signal = new AbortController().signal

    const readSurface = async (opts: {
      readonly vcs: VcsProvider
      readonly gqlNodes: readonly Record<string, unknown>[]
      readonly boundPrs: readonly { host: string; owner: string; repo: string; number: number }[]
    }) => {
      const { runner } = createMockGh((args) => {
        if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account alice\n', stderr: '' }
        if (args[0] === 'api' && args.includes('graphql')) {
          return {
            stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: opts.gqlNodes } } } }),
            stderr: ''
          }
        }
        if (args[0] === 'pr' && args[1] === 'view' && args[2] === '42') {
          return { stdout: JSON.stringify(projectGhJsonFields(prFixture, args)), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })
      const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => opts.vcs })
      const surfaces = createReviewSurfaces(adapter, async () => [...opts.boundPrs], { 'en-us': en, 'zh-cn': zh })
      return surfaces.read(scope, signal, {
        signal,
        changed: vi.fn(),
        demand: ['badge'],
        supportsBadgeAction: true
      })
    }

    const headSurface = await readSurface({
      vcs: createFakeVcs({
        branch: 'fix/conflict',
        isLinkedWorktree: false,
        remotes: [{ name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
      }),
      gqlNodes: [{ ...prFixture, headRepositoryOwner: { login: 'CherryHQ' }, commits: { nodes: [] } }],
      boundPrs: []
    })

    const worktreeVcs = createFakeVcs({
      branch: 'pr/42-upstream',
      isLinkedWorktree: true,
      fetchSource: { remote: 'upstream', ref: 'refs/pull/42/head' },
      remotes
    })
    const firstOpen = await readSurface({
      vcs: worktreeVcs,
      gqlNodes: [],
      boundPrs: []
    })
    const reopened = await readSurface({
      vcs: worktreeVcs,
      gqlNodes: [],
      boundPrs: [{ host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio', number: 42 }]
    })

    const expectedTab = {
      label: '#42 · ' + en['pr.primary.conflicts'],
      icon: { symbol: 'pull-request', tone: 'error' }
    }
    for (const surface of [headSurface, firstOpen, reopened]) {
      expect(surface.badge?.icon).toEqual({ symbol: 'pull-request', tone: 'error' })
      expect(surface.badge?.label).toContain(en['pr.primary.conflicts'])
      expect(surface.actions[0]?.tab).toEqual(expectedTab)
    }
  })

  it.each([
    [
      'open clean',
      { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' },
      'inbox.state_filter.OPEN',
      'pull-request',
      'success'
    ],
    [
      'open blocked',
      { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED' },
      'inbox.state_filter.OPEN',
      'pull-request',
      'success'
    ],
    [
      'open behind',
      { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND' },
      'inbox.state_filter.OPEN',
      'pull-request',
      'success'
    ],
    [
      'open unknown',
      { state: 'OPEN', isDraft: false, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' },
      'inbox.state_filter.OPEN',
      'pull-request',
      'success'
    ],
    [
      'open null conflict fields',
      { state: 'OPEN', isDraft: false, mergeable: null, mergeStateStatus: null },
      'inbox.state_filter.OPEN',
      'pull-request',
      'success'
    ],
    [
      'draft with conflict',
      { state: 'OPEN', isDraft: true, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' },
      'pr.state.draft',
      'git-pull-request-draft',
      'muted'
    ],
    [
      'merged with conflict fields',
      { state: 'MERGED', isDraft: false, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' },
      'pr.state.merged',
      'git-merge',
      'done'
    ],
    [
      'closed with conflict fields',
      { state: 'CLOSED', isDraft: false, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' },
      'pr.state.closed',
      'git-pull-request-closed',
      'error'
    ]
  ] as const)(
    'preserves non-conflict status on linked worktree for %s',
    async (_caseName, overrides, expectedLabelKey, expectedSymbol, expectedTone) => {
      const prFixture: Record<string, unknown> = {
        number: 42,
        title: 'Status parity PR',
        url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
        headRefName: 'fix/status',
        headRefOid: '42'.repeat(20),
        baseRefName: 'main',
        reviewDecision: null,
        statusCheckRollup: [],
        ...overrides
      }
      const vcs = createFakeVcs({
        branch: 'pr/42-upstream',
        isLinkedWorktree: true,
        fetchSource: { remote: 'upstream', ref: 'refs/pull/42/head' },
        remotes: [
          { name: 'origin', url: 'git@github.com:alice-fork/cherry-studio.git' },
          { name: 'upstream', url: 'git@github.com:CherryHQ/cherry-studio.git' }
        ]
      })
      const { runner } = createMockGh((args) => {
        if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account alice\n', stderr: '' }
        if (args[0] === 'pr' && args[1] === 'view' && args[2] === '42') {
          return { stdout: JSON.stringify(projectGhJsonFields(prFixture, args)), stderr: '' }
        }
        return { stdout: '', stderr: '' }
      })

      const adapter = createGhCliGitHubAdapter(runner, { ...pluginServerFixture(), getVcsProvider: () => vcs })
      const status = await adapter.getWorkspaceStatus('/repo', { force: true })
      const parsed = PullRequestSummarySchema.parse(status.pr)
      if (overrides.mergeable === null) {
        expect(parsed.mergeable).toBeUndefined()
      }
      if (overrides.mergeStateStatus === null) {
        expect(parsed.mergeStateStatus).toBeUndefined()
      }
      expect(pullRequestStatus(parsed)).toEqual({
        labelKey: expectedLabelKey,
        icon: { symbol: expectedSymbol, tone: expectedTone }
      })

      const surfaces = createReviewSurfaces(adapter, async () => [], { 'en-us': en, 'zh-cn': zh })
      const surface = await surfaces.read(
        {
          sessionId: 'sess-42',
          workspacePath: '/repo',
          workspaceId: 'w',
          environmentId: null,
          locale: 'en-us'
        },
        new AbortController().signal,
        {
          signal: new AbortController().signal,
          changed: vi.fn(),
          demand: ['badge'],
          supportsBadgeAction: true
        }
      )
      expect(surface.badge?.icon).toEqual({ symbol: expectedSymbol, tone: expectedTone })
      expect(surface.badge?.label).not.toContain(en['pr.primary.conflicts'])
      expect(surface.actions[0]?.tab).toEqual({
        label: '#42 · ' + en[expectedLabelKey],
        icon: { symbol: expectedSymbol, tone: expectedTone }
      })
    }
  )
})

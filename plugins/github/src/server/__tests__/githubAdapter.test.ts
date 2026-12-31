import { existsSync, mkdirSync } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { parseTargetBranchRef } from '@cherrystudio/plugin-vcs/contract'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import en from '../../locales/en-us.json'
import { createGitHubAgentContextProvider } from '../agentContext'
import { CliBinaryUnavailableError, CliCommandError, type CliRunResult, type GhCliRunner } from '../cli'
import {
  createGhCliGitHubAdapter as createAdapter,
  deleteMergedPrHeadBranch,
  extractPrNumberFromBranch,
  formatRepoSpec,
  mapGraphqlReviewThreads,
  mapRawChecks,
  parseGhAuthOutput,
  parseGitHubRemoteUrl
} from '../githubAdapter'
import { AccountPullRequestDetailSchema } from '../rpcContract'
import { DEFAULT_GITHUB_SETTINGS } from '../settings'
import { createReviewSurfaces } from '../surfaces'
import { createMockVcs } from './mockVcs'

function createGhCliGitHubAdapter(
  runner: GhCliRunner,
  {
    server = pluginServerFixture(),
    ...options
  }: Omit<Parameters<typeof createAdapter>[1], 'cache' | 'query'> & { server?: ReturnType<typeof pluginServerFixture> }
) {
  return createAdapter(runner, { ...options, query: server.query, cache: server.cache })
}

function getArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

function getGraphqlField(args: readonly string[], key: string): string | undefined {
  const prefix = `${key}=`
  for (let i = 0; i < args.length; i += 1) {
    if ((args[i] === '-f' || args[i] === '-F') && args[i + 1]?.startsWith(prefix)) {
      return args[i + 1].slice(prefix.length)
    }
  }
  return undefined
}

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
    expect(parseGitHubRemoteUrl('https://github.com/CherryHQ/cherry-studio.git/')).toEqual({
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio'
    })
    expect(parseGitHubRemoteUrl('git@github.com:CherryHQ/cherry-studio.git/')).toEqual({
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio'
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
  it('normalizes check rollup entries, STALE conclusion as PENDING, and run/job-scoped IDs', () => {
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
      },
      {
        name: 'stale-check',
        status: 'COMPLETED',
        conclusion: 'STALE',
        detailsUrl: 'https://github.com/CherryHQ/cherry-studio/actions/runs/987654322/job/222'
      }
    ])
    expect(checks[0]).toMatchObject({
      id: '987654321:111:0',
      name: 'test / unit',
      normalizedState: 'FAILURE',
      runId: '987654321',
      jobId: '111',
      workflowName: 'CI'
    })
    expect(checks[1]).toMatchObject({
      id: 'no-run:lint:1',
      name: 'lint',
      normalizedState: 'PENDING',
      runId: null
    })
    expect(checks[1].jobId).toBeUndefined()
    expect(checks[2]).toMatchObject({
      id: '987654322:222:2',
      name: 'stale-check',
      normalizedState: 'PENDING'
    })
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
  it('keeps the signed-in viewer visible when another preparation cancels its identity probe', async () => {
    const probing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let probes = 0
    const cancel = new AbortController()
    const adapter = createGhCliGitHubAdapter(
      {
        findGh: async () => 'gh',
        async runGh(args, options) {
          if (args[0] === '--version') return { stdout: 'gh version 2.65.0', stderr: '' }
          if (args[1] === 'token') return { stdout: 'fixture', stderr: '' }
          if (++probes === 2) {
            probing.resolve()
            await resume.promise
            options?.signal?.throwIfAborted()
          }
          return { stdout: 'Logged in to github.com account alice', stderr: '' }
        }
      },
      { getVcsProvider: () => null }
    )
    const history = vi.fn(async () => [])
    const provider = createReviewSurfaces(adapter, history, { 'en-us': en })
    const signal = new AbortController().signal
    const first = await provider.identity(signal)
    const pending = provider.identity(cancel.signal)
    const concurrent = provider.identity(signal)
    await probing.promise
    cancel.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    resume.resolve()
    await expect(concurrent).resolves.toBe(first)
    expect(probes).toBe(2)
    await provider.read(
      { sessionId: 's', workspaceId: 'w', workspacePath: null, environmentId: null, locale: 'en-us' },
      signal
    )
    expect(history).toHaveBeenCalledWith('s', 'github.com::alice')
    expect(await provider.identity(signal)).toBe(first)
  })

  it('keeps the listed Git host for the destination and remote across a settings change', async () => {
    const reposDir = await mkdtemp(path.join(tmpdir(), 'gh-selection-'))
    try {
      let githubHost = 'git.corp.example'
      const clones: Array<{ host?: string; remote: string }> = []
      const adapter = createGhCliGitHubAdapter(
        {
          findGh: async () => 'gh',
          async runGh(args) {
            if (args[0] === '--version') return { stdout: 'gh version 2.65.0', stderr: '' }
            if (args[0] === 'auth') return { stdout: 'Logged in to git.corp.example account alice', stderr: '' }
            const viewer = {
              login: 'alice',
              repositories: { nodes: [{ name: 'studio', owner: { login: 'CherryHQ' } }] }
            }
            return { stdout: JSON.stringify({ data: { viewer } }), stderr: '' }
          },
          async runGhStreaming(args, options) {
            clones.push({ host: options?.host, remote: args[2] })
            options?.onStderrChunk?.('diagnostic'.repeat(700) + '\nReceiving objects:  75%\n')
            await mkdir(args[3])
            return { stdout: '', stderr: '' }
          }
        },
        { reposDir, getVcsProvider: () => null, getSettings: async () => ({ ...DEFAULT_GITHUB_SETTINGS, githubHost }) }
      )
      const provider = createReviewSurfaces(adapter, async () => [], { 'en-us': en })
      const signal = new AbortController().signal
      const {
        items: [choice]
      } = await provider.workspace!.list(undefined, signal)
      githubHost = 'github.com'
      const reportProgress = vi.fn()
      await expect(choice.prepare({ operationId: 'clone', signal, reportProgress })).resolves.toBe(choice.path)
      expect(clones).toEqual([{ host: 'git.corp.example', remote: 'git.corp.example/CherryHQ/studio' }])
      expect(reportProgress).toHaveBeenCalledWith(expect.objectContaining({ percent: 75 }))
      await expect(choice.preflight(signal)).rejects.toMatchObject({ code: 'CONFLICT' })
    } finally {
      await rm(reposDir, { recursive: true, force: true })
    }
  })

  function reviewWorkspace(host: string) {
    const { provider } = createMockVcs()
    provider.detectRepository = vi.fn(async () => ({
      root: '/repo',
      commonDir: '/repo/.git',
      isLinkedWorktree: false,
      remotes: [{ name: 'origin', url: 'https://' + host + '/CherryHQ/studio.git' }]
    }))
    let viewer = 'alice'
    let switchViewer = false
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0' }
      const hostname = args.at(-1)
      if (args[0] === 'auth') {
        const login = hostname === host ? viewer : 'public-user'
        if (args[1] === 'token') return { stdout: 'fixture-' + login }
        return { stdout: 'Logged in to ' + hostname + ' account ' + login }
      }
      const row = {
        number: 42,
        title: viewer + ' review',
        state: 'OPEN',
        url: 'https://' + host + '/CherryHQ/studio/pull/42',
        headRefName: 'feat/test-pr',
        baseRefName: 'main',
        headRepositoryOwner: { login: 'CherryHQ' }
      }
      if (switchViewer) viewer = 'bob'
      return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [row] } } } }) }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const bindings = vi.fn(async () => [])
    const surfaces = createReviewSurfaces(adapter, bindings, { 'en-us': en })
    const scope = { workspacePath: '/repo', sessionId: 's', workspaceId: 'w', environmentId: null, locale: 'en-us' }
    const signal = new AbortController().signal
    return {
      bindings,
      identify: () => surfaces.identity(signal),
      read: () => surfaces.read(scope, signal),
      switchDuringQuery: () => {
        switchViewer = true
      }
    }
  }

  it.each(['github.com', 'tenant.ghe.com'])(
    'invalidates a pending %s reading when the CLI switches accounts inside the auth TTL',
    async (host) => {
      const workspace = reviewWorkspace(host)
      const first = await workspace.identify()
      workspace.switchDuringQuery()
      const pending = await workspace.read()
      expect(pending.actions[0]?.target.account).toBe(host + '::alice')
      expect(await workspace.identify()).not.toBe(first)
      const fresh = await workspace.read()
      expect(JSON.stringify(fresh.summary)).toContain('bob review')
      expect(workspace.bindings).toHaveBeenLastCalledWith('s', host + '::bob')
    }
  )

  it('uses the enterprise viewer for a workspace without making it the configured account', async () => {
    const workspace = reviewWorkspace('tenant.ghe.com')
    const before = await workspace.identify()
    const reading = await workspace.read()
    expect(reading.actions).toMatchObject([
      {
        target: {
          host: 'tenant.ghe.com',
          owner: 'CherryHQ',
          repo: 'studio',
          number: 42,
          account: 'tenant.ghe.com::alice'
        }
      }
    ])
    expect(workspace.bindings).toHaveBeenCalledWith('s', 'tenant.ghe.com::alice')
    expect(await workspace.identify()).toBe(before)
  })

  it('consumes VcsProvider for Git status and enriches with open PR summary', async () => {
    const { provider } = createMockVcs()
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0 (2025-01-01)\n' }
      if (args[0] === 'auth') return { stdout: '✓ Logged in to github.com account lick (keyring)\n' }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 42,
                      title: 'Add GitHub plugin',
                      state: 'OPEN',
                      isDraft: false,
                      mergeable: 'CONFLICTING',
                      mergeStateStatus: 'DIRTY',
                      isInMergeQueue: false,
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
                      headRefName: 'feat/test-pr',
                      baseRefName: 'main',
                      reviewDecision: 'CHANGES_REQUESTED',
                      headRepositoryOwner: { login: 'CherryHQ' },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              statusCheckRollup: {
                                contexts: {
                                  nodes: [
                                    {
                                      __typename: 'CheckRun',
                                      name: 'build',
                                      status: 'COMPLETED',
                                      conclusion: 'SUCCESS'
                                    },
                                    { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }
                                  ]
                                }
                              }
                            }
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const status = await adapter.getWorkspaceStatus('/repo/subdir')

    expect(provider.detectRepository).toHaveBeenCalledWith('/repo/subdir', { signal: expect.any(AbortSignal) })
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
      mergeable: 'CONFLICTING',
      mergeStateStatus: 'DIRTY',
      isInMergeQueue: false,
      checksTotal: 2,
      checksPassed: 1,
      checksFailed: 1,
      reviewDecision: 'CHANGES_REQUESTED'
    })
    const gqlCall = calls.find((args) => args[0] === 'api')
    expect(getArgValue(gqlCall!, '--hostname')).toBe('github.com')
    for (const field of ['mergeable', 'mergeStateStatus', 'isInMergeQueue']) {
      expect(gqlCall!.find((arg) => arg.startsWith('query='))).toContain(field)
    }
  })

  async function publishedBranch(base = 'main') {
    const vcs = createMockVcs({ targetBranch: 'refs/heads/' + base })
    const status = { ...(await vcs.provider.getStatus('/repo')), ahead: 0, behind: 0 }
    vi.mocked(vcs.provider.getStatus).mockResolvedValue(status)
    const existing = {
      number: 42,
      state: 'OPEN',
      url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
      headRepositoryOwner: { login: 'CherryHQ' },
      headRefName: 'feat/test-pr',
      baseRefName: base
    }
    const matches: (typeof existing)[] = []
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account alice' }
      if (args.includes('graphql'))
        return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: matches } } } }) }
      if (args[0] === 'pr' && args[1] === 'create')
        return { stdout: 'https://github.com/CherryHQ/cherry-studio/pull/99\n' }
      throw new Error('Unexpected command')
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => vcs.provider })
    const input = {
      workspacePath: '/repo',
      sessionId: 'review',
      action: 'create_pr' as const,
      expectedRepo: { host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio' },
      expectedBranch: 'feat/test-pr',
      baseBranch: base,
      prTitle: 'New PR',
      prBody: 'Approved body',
      draft: true
    }
    const create = () => adapter.runStackedAction(input)
    return {
      adapter,
      input,
      create,
      vcs,
      status,
      matches,
      existing,
      calls,
      creates: () => calls.filter((args) => args[0] === 'pr')
    }
  }

  it('rechecks both empty clones of the published head while leaving an unrelated branch warm', async () => {
    const { adapter, create, vcs, existing, matches, calls, status } = await publishedBranch()
    const repository = await vcs.provider.detectRepository('/repo')
    if (!repository) throw new Error('Expected repository')
    vi.mocked(vcs.provider.detectRepository).mockImplementation(async (root) => ({ ...repository, root }))
    vi.mocked(vcs.provider.getStatus).mockImplementation(async (root) =>
      root === '/other'
        ? { ...status, head: { kind: 'branch', name: 'unrelated' }, upstream: 'origin/unrelated' }
        : status
    )
    const read = () => Promise.all(['/repo', '/clone', '/other'].map((path) => adapter.getWorkspaceStatus(path)))
    expect((await read()).map((result) => result.pr)).toEqual([null, null, null])
    await create()
    matches.push({ ...existing, number: 99 })
    const count = () => calls.filter((args) => args.includes('graphql')).length
    const before = count()
    expect((await read()).map((result) => result.pr?.number)).toEqual([99, 99, undefined])
    expect(count() - before).toBe(2)
  })

  it('creates a PR for the reviewed upstream without staging, committing or pushing local work', async () => {
    const { adapter, input, vcs, status, creates } = await publishedBranch()
    await expect(adapter.runStackedAction(input)).resolves.toMatchObject({ prNumber: 99 })
    const [create] = creates()
    expect(getArgValue(create, '--head')).toBe('feat/test-pr')
    expect(getArgValue(create, '--base')).toBe('main')
    expect(getArgValue(create, '--title')).toBe(input.prTitle)
    expect(getArgValue(create, '--body')).toBe(input.prBody)
    expect(create).toContain('--draft')
    await expect(
      adapter.runStackedAction({ ...input, expectedRepo: { ...input.expectedRepo, repo: 'other' } })
    ).rejects.toThrow()
    await expect(adapter.runStackedAction({ ...input, expectedBranch: 'changed' })).rejects.toThrow()
    vi.mocked(vcs.provider.getStatus).mockResolvedValue({ ...status, ahead: 1 })
    await expect(adapter.runStackedAction(input)).rejects.toThrow()
    expect(creates()).toHaveLength(1)
    expect(vcs.stage).not.toHaveBeenCalled()
    expect(vcs.commit).not.toHaveBeenCalled()
    expect(vcs.checkoutBranch).not.toHaveBeenCalled()
    expect(vcs.push).not.toHaveBeenCalled()
  })

  it.each([
    ['other repository', 'git@github.com:CherryHQ/other.git', 'mirror/feat/test-pr'],
    ['other host', 'git@example.ghe.com:CherryHQ/cherry-studio.git', 'mirror/feat/test-pr'],
    ['other branch', 'git@github.com:CherryHQ/cherry-studio.git', 'mirror/other'],
    ['no upstream', 'git@github.com:CherryHQ/cherry-studio.git', null]
  ])('rejects an unverified upstream (%s) even with an explicit push target', async (_name, url, upstream) => {
    const { create, vcs, status, creates } = await publishedBranch()
    const repo = (await vcs.provider.detectRepository('/repo'))!
    vi.mocked(vcs.provider.detectRepository).mockResolvedValue({
      ...repo,
      remotes: [...repo.remotes, { name: 'mirror', url }]
    })
    vi.mocked(vcs.provider.getStatus).mockResolvedValue({
      ...status,
      upstream,
      pushTarget: { remote: 'origin', branch: 'feat/test-pr' }
    })
    await expect(create()).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })
    expect(creates()).toHaveLength(0)
  })

  it('does not report a matching existing PR as a successful creation', async () => {
    const { create, matches, existing, creates } = await publishedBranch()
    matches.push(existing)
    await expect(create()).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT,
      message: expect.stringContaining('#42')
    })
    expect(creates()).toHaveLength(0)
  })

  it('submits the literal branch name after VCS has resolved the approved base ref', async () => {
    const base = 'refs/heads/release'
    const { create, matches, existing, creates } = await publishedBranch(base)
    matches.push({ ...existing, baseRefName: 'release' })
    await expect(create()).resolves.toMatchObject({ prNumber: 99 })
    expect(getArgValue(creates()[0], '--base')).toBe(base)
  })

  it('delegates checkout, commit, and push to VcsProvider before running gh pr create', async () => {
    const vcs = createMockVcs({ branch: 'main', dirtyCount: 1 })
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args.includes('graphql')) {
        return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }) }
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
      { setUpstream: true, remote: 'origin', branch: 'cherry/fix-ci' },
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
    const createCall = calls.find((args) => args[0] === 'pr' && args[1] === 'create')
    expect(createCall).toBeDefined()
    expect(getArgValue(createCall!, '-R')).toBe('github.com/CherryHQ/cherry-studio')
    expect(getArgValue(createCall!, '--head')).toBe('cherry/fix-ci')
  })

  it('degrades gracefully when cherry.git provider is disabled or unavailable', async () => {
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

  it('injects concise PR context only when an OPEN PR exists and skips MERGED/CLOSED PRs', async () => {
    let prState: 'OPEN' | 'MERGED' | 'CLOSED' = 'OPEN'
    const { provider } = createMockVcs()
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 7,
                      title: 'Support gh CLI',
                      state: prState,
                      isDraft: false,
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/7',
                      headRefName: 'feat/test-pr',
                      baseRefName: 'main',
                      headRepositoryOwner: { login: 'CherryHQ' },
                      commits: {
                        nodes: [
                          {
                            commit: {
                              statusCheckRollup: {
                                contexts: {
                                  nodes: [
                                    {
                                      __typename: 'CheckRun',
                                      name: 'typecheck',
                                      status: 'COMPLETED',
                                      conclusion: 'FAILURE'
                                    }
                                  ]
                                }
                              }
                            }
                          }
                        ]
                      }
                    }
                  ]
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const providerFn = createGitHubAgentContextProvider(adapter)
    const callCtx = {
      signal: new AbortController().signal,
      pluginId: 'builtin.github',
      generation: 1
    }

    const openItem = await providerFn({ workspacePath: '/repo', sessionId: 's1' } as never, callCtx)
    expect(openItem?.id).toBe('github.pr')
    expect(openItem?.content).toContain('#7 "Support gh CLI"')
    expect(openItem?.content).toContain('1 failed')

    prState = 'MERGED'
    const cacheClearedAdapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    expect(
      await createGitHubAgentContextProvider(cacheClearedAdapter)(
        { workspacePath: '/repo', sessionId: 's1' } as never,
        callCtx
      )
    ).toBeNull()

    prState = 'CLOSED'
    const closedAdapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    expect(
      await createGitHubAgentContextProvider(closedAdapter)(
        { workspacePath: '/repo', sessionId: 's1' } as never,
        callCtx
      )
    ).toBeNull()
  })

  it('invalidates agent PR context after host Clear Cache and account switches', async () => {
    let viewer = 'dev'
    let prNumber = 7
    let prTitle = 'Support gh CLI'
    const server = pluginServerFixture()
    const { provider } = createMockVcs()
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: `Logged in to github.com account ${viewer}\n` }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: prNumber,
                      title: prTitle,
                      state: 'OPEN',
                      isDraft: false,
                      url: `https://github.com/CherryHQ/cherry-studio/pull/${prNumber}`,
                      headRefName: 'feat/test-pr',
                      baseRefName: 'main',
                      headRepositoryOwner: { login: 'CherryHQ' },
                      commits: { nodes: [] }
                    }
                  ]
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider, server })
    const providerFn = createGitHubAgentContextProvider(adapter, { initialWaitMs: 5 })
    const callCtx = {
      signal: new AbortController().signal,
      pluginId: 'builtin.github',
      generation: 1
    }

    expect((await providerFn({ workspacePath: '/repo' }, callCtx))?.content).toContain('#7 "Support gh CLI"')

    server.clearCache()
    prNumber = 8
    prTitle = 'After clear'
    expect((await providerFn({ workspacePath: '/repo' }, callCtx))?.content).toContain('#8 "After clear"')

    viewer = 'other-user'
    prNumber = 9
    prTitle = 'Other account'
    await adapter.getAuthStatus(undefined, true)
    expect((await providerFn({ workspacePath: '/repo' }, callCtx))?.content).toContain('#9 "Other account"')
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
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 12,
                      title: 'Old',
                      state: 'MERGED',
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/12',
                      headRefName: 'cherry/fix-ci-2',
                      baseRefName: 'main',
                      headRepositoryOwner: { login: 'CherryHQ' }
                    }
                  ]
                }
              }
            }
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

  it('omits --delete-branch and safely deletes remote ref via API after verifying OPEN -> MERGED head OID in linked worktree', async () => {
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
            state: 'OPEN',
            headRefName: 'feat/wt-branch',
            headRefOid: 'oid-55',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: 'MERGED',
                  headRefName: 'feat/wt-branch',
                  headRefOid: 'oid-55',
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' },
                  autoMergeRequest: null
                }
              }
            }
          })
        }
      }
      if (args[0] === 'api' && args.some((a) => a.includes('/git/ref/heads/'))) {
        return {
          stdout: JSON.stringify({
            ref: 'refs/heads/feat/wt-branch',
            object: { sha: 'oid-55' }
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const res = await adapter.mergePullRequest('/repo-wt', 55, 'squash', true)

    expect(res).toEqual({ ok: true, status: 'merged', branchDeleted: true })
    const mergeCall = calls.find((args) => args[0] === 'pr' && args[1] === 'merge')
    expect(mergeCall).toEqual(['pr', 'merge', '55', '-R', 'github.com/CherryHQ/cherry-studio', '--squash'])
    expect(calls).toContainEqual([
      'api',
      '--hostname',
      'github.com',
      '-X',
      'DELETE',
      'repos/CherryHQ/cherry-studio/git/refs/heads/feat/wt-branch'
    ])
  })

  it('passes --admin only when a workspace merge explicitly bypasses branch protection', async () => {
    const { provider } = createMockVcs()
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: 'MERGED',
                  headRefName: 'feat/admin',
                  headRefOid: 'oid-80',
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' },
                  autoMergeRequest: null
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await adapter.mergePullRequest('/repo', 80, 'squash', false, undefined, undefined, true)

    const mergeCall = calls.find((args) => args[0] === 'pr' && args[1] === 'merge')
    expect(mergeCall).toEqual(['pr', 'merge', '80', '-R', 'github.com/CherryHQ/cherry-studio', '--squash', '--admin'])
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
      'github.com/CherryHQ/cherry-studio',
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
    expect(fallbackCalls[1]).toEqual([
      'run',
      'view',
      '987654321',
      '-R',
      'github.com/CherryHQ/cherry-studio',
      '--log-failed'
    ])
  })

  it('binds explicit -R repoSpec across PR and run gh commands including custom GHE hosts', async () => {
    expect(formatRepoSpec({ host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio' })).toBe(
      'github.com/CherryHQ/cherry-studio'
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
    await adapter.replyReviewThread('/repo', 10, 'PRRT_1', 'Fixed')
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
    const gqlCall = calls.find((args) => args[0] === 'api' && args.includes('graphql'))
    expect(getArgValue(gqlCall!, '--hostname')).toBe('ghe.internal.example')
  })

  it('deleteMergedPrHeadBranch checks remote ref OID against merged headRefOid and guards unsafe cases', async () => {
    // 1. Deletes PR headRefName when remote ref SHA matches merged headRefOid
    const { runner: okRunner, calls: okCalls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'MERGED',
            headRefName: 'feat/actual-pr-head',
            headRefOid: 'oid-actual',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      if (args[0] === 'api' && args.some((a) => a.includes('/git/ref/heads/'))) {
        return {
          stdout: JSON.stringify({ ref: 'refs/heads/feat/actual-pr-head', object: { sha: 'oid-actual' } })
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
      expectedHeadRefOid: 'oid-actual',
      host: 'github.com',
      cwd: '/repo-wt'
    })
    expect(deleted).toBe(true)
    expect(okCalls).toContainEqual([
      'api',
      '--hostname',
      'github.com',
      '-X',
      'DELETE',
      'repos/CherryHQ/cherry-studio/git/refs/heads/feat/actual-pr-head'
    ])

    // 2. Skips when remote branch has moved to newer commits after merge
    const { runner: movedRunner, calls: movedCalls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'MERGED',
            headRefName: 'feat/recreated',
            headRefOid: 'oid-merged',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      return {
        stdout: JSON.stringify({ ref: 'refs/heads/feat/recreated', object: { sha: 'oid-newer-work' } })
      }
    })
    expect(
      await deleteMergedPrHeadBranch({
        cli: movedRunner,
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        prNumber: 79,
        defaultBranch: 'main',
        expectedHeadRefOid: 'oid-merged',
        host: 'github.com',
        cwd: '/repo-wt'
      })
    ).toBe(false)
    expect(movedCalls.some((args) => args.includes('DELETE'))).toBe(false)

    // 3. Skips fork PRs, unmerged PRs, and default branch PRs
    for (const prInfo of [
      {
        state: 'MERGED',
        headRefName: 'feat/fork',
        headRefOid: 'oid-1',
        isCrossRepository: true,
        headRepository: { name: 'cherry-studio' },
        headRepositoryOwner: { login: 'contributor' }
      },
      {
        state: 'OPEN',
        headRefName: 'feat/queued',
        headRefOid: 'oid-1',
        isCrossRepository: false,
        headRepository: { name: 'cherry-studio' },
        headRepositoryOwner: { login: 'CherryHQ' }
      },
      {
        state: 'MERGED',
        headRefName: 'main',
        headRefOid: 'oid-1',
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
        expectedHeadRefOid: 'oid-1',
        host: 'github.com',
        cwd: '/repo-wt'
      })
      expect(res).toBe(false)
      expect(calls.some((args) => args.includes('DELETE'))).toBe(false)
    }
  })

  it('resolves numeric branches and fork tracking aliases via GraphQL without hitting gh pr view <branch>', async () => {
    const vcs = createMockVcs({ branch: '123', dirtyCount: 0 })
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 456,
                      title: 'Branch literally named 123',
                      state: 'OPEN',
                      isDraft: false,
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/456',
                      headRefName: '123',
                      baseRefName: 'main',
                      headRepositoryOwner: { login: 'CherryHQ' },
                      commits: { nodes: [] }
                    }
                  ]
                }
              }
            }
          })
        }
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        expect(args[2]).toBe('456')
        return {
          stdout: JSON.stringify({
            number: 456,
            title: 'Branch literally named 123',
            state: 'OPEN',
            isDraft: false,
            url: 'https://github.com/CherryHQ/cherry-studio/pull/456',
            headRefName: '123',
            baseRefName: 'main',
            checks: []
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => vcs.provider })
    const status = await adapter.getWorkspaceStatus('/repo')
    expect(status.pr?.number).toBe(456)
    expect(calls.some((args) => args[0] === 'pr' && args[1] === 'view' && args[2] === '123')).toBe(false)

    // Fork checkout with local branch aliased to remote tracking ref
    const forkVcs = createMockVcs({ branch: 'review-local', dirtyCount: 0 })
    forkVcs.provider.detectRepository = vi.fn(async () => ({
      root: '/repo',
      commonDir: '/repo/.git',
      isLinkedWorktree: false,
      remotes: [
        { name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' },
        { name: 'fork', url: 'https://github.com/contributor/cherry-studio.git' }
      ]
    }))
    forkVcs.provider.getStatus = vi.fn(async () => ({
      head: { kind: 'branch' as const, name: 'review-local' },
      upstream: 'fork/topic-alias',
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      hasConflicts: false
    }))
    const { runner: forkRunner, calls: forkCalls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 800,
                      title: 'Upstream same branch',
                      state: 'OPEN',
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/800',
                      headRefName: 'topic-alias',
                      baseRefName: 'main',
                      headRepositoryOwner: { login: 'CherryHQ' }
                    },
                    {
                      number: 801,
                      title: 'Contributor fork PR',
                      state: 'OPEN',
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/801',
                      headRefName: 'topic-alias',
                      baseRefName: 'main',
                      headRepositoryOwner: { login: 'contributor' }
                    }
                  ]
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })
    const forkAdapter = createGhCliGitHubAdapter(forkRunner, { getVcsProvider: () => forkVcs.provider })
    const forkStatus = await forkAdapter.getWorkspaceStatus('/repo')
    expect(forkStatus.pr?.number).toBe(801)
    const headQuery = forkCalls.find((args) => args[0] === 'api' && args.includes('graphql'))
    expect(getGraphqlField(headQuery!, 'headRefName')).toBe('topic-alias')
  })

  it('passes non-origin GitHub remote on initial push and enforces push-only, expectedBranch, and pre-mutation guards', async () => {
    const vcs = createMockVcs({ branch: 'feat/no-upstream', dirtyCount: 2 })
    vcs.provider.detectRepository = vi.fn(async () => ({
      root: '/repo',
      commonDir: '/repo/.git',
      isLinkedWorktree: false,
      remotes: [{ name: 'upstream', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
    }))
    vcs.provider.getStatus = vi.fn(async () => ({
      head: { kind: 'branch' as const, name: 'feat/no-upstream' },
      upstream: null,
      ahead: 1,
      behind: 0,
      dirtyCount: 2,
      stagedCount: 0,
      unstagedCount: 2,
      untrackedCount: 0,
      hasConflicts: false
    }))
    const { runner } = createMockGh(() => ({ stdout: '' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => vcs.provider })

    // Push-only must never stage or commit newly dirty files, and must push to `upstream`
    const pushRes = await adapter.runStackedAction({
      workspacePath: '/repo',
      action: 'push',
      expectedBranch: 'feat/no-upstream'
    })
    expect(pushRes).toMatchObject({ committed: false, pushed: true })
    expect(vcs.stage).not.toHaveBeenCalled()
    expect(vcs.commit).not.toHaveBeenCalled()
    expect(vcs.push).toHaveBeenCalledWith(
      '/repo',
      { setUpstream: true, remote: 'upstream', branch: 'feat/no-upstream' },
      { signal: undefined }
    )

    // Expected branch mismatch rejects before checkout/stage/commit/push
    await expect(
      adapter.runStackedAction({
        workspacePath: '/repo',
        action: 'commit_push',
        expectedBranch: 'feat/other'
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(vcs.commit).not.toHaveBeenCalled()

    // Detached HEAD rejects before staging or committing
    const detachedVcs = createMockVcs({ branch: null, dirtyCount: 1 })
    const detachedAdapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => detachedVcs.provider })
    await expect(
      detachedAdapter.runStackedAction({
        workspacePath: '/repo',
        action: 'commit_push',
        commitMessage: 'should not commit'
      })
    ).rejects.toMatchObject({ code: 'GIT_DETACHED_HEAD' })
    expect(detachedVcs.stage).not.toHaveBeenCalled()
    expect(detachedVcs.commit).not.toHaveBeenCalled()

    // commit_push_pr without GitHub remote rejects before creating branch or committing
    const noRemoteVcs = createMockVcs({ branch: 'main', dirtyCount: 1 })
    noRemoteVcs.provider.detectRepository = vi.fn(async () => ({
      root: '/repo',
      commonDir: '/repo/.git',
      isLinkedWorktree: false,
      remotes: [{ name: 'origin', url: 'git@gitlab.com:org/repo.git' }]
    }))
    const noRemoteAdapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => noRemoteVcs.provider })
    await expect(
      noRemoteAdapter.runStackedAction({
        workspacePath: '/repo',
        action: 'commit_push_pr',
        featureBranch: true,
        prTitle: 'Should reject early'
      })
    ).rejects.toMatchObject({ code: 'GITHUB_NO_REMOTE' })
    expect(noRemoteVcs.checkoutBranch).not.toHaveBeenCalled()
    expect(noRemoteVcs.stage).not.toHaveBeenCalled()
  })

  it('handles queued merges, skips already-merged linked-worktree branch cleanup, and surfaces cleanup warnings without failing merge', async () => {
    const { provider } = createMockVcs({ branch: 'feat/wt' })
    provider.detectRepository = vi.fn(async () => ({
      root: '/repo-wt',
      commonDir: '/repo/.git',
      isLinkedWorktree: true,
      remotes: [{ name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
    }))
    provider.worktree.list = vi.fn(async () => [
      {
        path: '/repo-wt',
        head: { kind: 'branch' as const, name: 'feat/wt' },
        isMain: false,
        isLocked: false,
        isPrunable: false
      }
    ])

    // 1. Pre-merge PR already MERGED -> must not delete recreated remote branch
    const { runner: alreadyMergedRunner, calls: alreadyMergedCalls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'MERGED',
            headRefName: 'feat/wt',
            headRefOid: 'oid-old',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: 'MERGED',
                  headRefName: 'feat/wt',
                  headRefOid: 'oid-old',
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' },
                  autoMergeRequest: null
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })
    const alreadyMergedAdapter = createGhCliGitHubAdapter(alreadyMergedRunner, { getVcsProvider: () => provider })
    const alreadyMergedRes = await alreadyMergedAdapter.mergePullRequest('/repo-wt', 61, 'squash', true)
    expect(alreadyMergedRes).toEqual({ ok: true, status: 'merged', branchDeleted: false })
    expect(alreadyMergedCalls.some((args) => args.includes('DELETE'))).toBe(false)

    // 2. Queued auto-merge -> returns queued without deleting branch
    const { runner: queuedRunner } = createMockGh((args) => {
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: 'OPEN',
                  headRefName: 'feat/wt',
                  headRefOid: 'oid-q',
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' },
                  autoMergeRequest: { enabledAt: '2026-12-03T12:00:00Z' }
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })
    const queuedAdapter = createGhCliGitHubAdapter(queuedRunner, { getVcsProvider: () => provider })
    expect(await queuedAdapter.mergePullRequest('/repo-wt', 62, 'merge', false)).toEqual({ ok: true, status: 'queued' })

    // 3. Delete error after successful merge returns cleanupWarning instead of throwing
    const { runner: warnRunner } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'OPEN',
            headRefName: 'feat/wt',
            headRefOid: 'oid-63',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: 'MERGED',
                  headRefName: 'feat/wt',
                  headRefOid: 'oid-63',
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' },
                  autoMergeRequest: null
                }
              }
            }
          })
        }
      }
      if (args[0] === 'api' && args.includes('DELETE')) {
        return new CliCommandError('gh', args, 1, '', 'HTTP 500 Internal Server Error')
      }
      if (args[0] === 'api' && args.some((a) => a.includes('/git/ref/heads/'))) {
        return { stdout: JSON.stringify({ ref: 'refs/heads/feat/wt', object: { sha: 'oid-63' } }) }
      }
      return { stdout: '' }
    })
    const warnAdapter = createGhCliGitHubAdapter(warnRunner, { getVcsProvider: () => provider })
    await expect(warnAdapter.mergePullRequest('/repo-wt', 63, 'squash', true)).resolves.toMatchObject({
      ok: true,
      status: 'merged',
      branchDeleted: false,
      cleanupWarning: expect.stringContaining('HTTP 500')
    })
  })

  it('surfaces PR and review-thread errors, paginates threads with truncation flags, and reports allowedMergeMethods', async () => {
    const { provider } = createMockVcs({ branch: 'feat/paginated', dirtyCount: 0 })
    const { runner: failRunner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'api') return new CliCommandError('gh', args, 1, '', 'API rate limit exceeded')
      return { stdout: '' }
    })
    const failAdapter = createGhCliGitHubAdapter(failRunner, { getVcsProvider: () => provider })
    const failedStatus = await failAdapter.getWorkspaceStatus('/repo')
    expect(failedStatus.pr).toBeNull()
    expect(failedStatus.prError).toContain('rate limit')

    let gqlPageCalls = 0
    const { runner: pagedRunner } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 90,
            title: 'Paginated PR',
            state: 'OPEN',
            url: 'https://github.com/CherryHQ/cherry-studio/pull/90',
            headRefName: 'feat/paginated',
            baseRefName: 'main'
          })
        }
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        gqlPageCalls += 1
        expect(getGraphqlField(args, 'query')).toContain('viewer { login }')
        const after = getGraphqlField(args, 'after')
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: 'alice' },
              repository: {
                viewerPermission: 'ADMIN',
                mergeCommitAllowed: false,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: !after, endCursor: 'cursor-1' },
                    nodes: [
                      {
                        id: after ? 'PRRT_2' : 'PRRT_1',
                        isResolved: false,
                        isOutdated: false,
                        path: 'src/a.ts',
                        line: 10,
                        comments: {
                          pageInfo: { hasNextPage: !after },
                          nodes: [{ id: `C_${gqlPageCalls}`, body: 'comment', createdAt: '2026-12-03T00:00:00Z' }]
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
      return { stdout: '' }
    })

    const pagedAdapter = createGhCliGitHubAdapter(pagedRunner, { getVcsProvider: () => provider })
    const detail = await pagedAdapter.getPullRequestDetail('/repo', 90)
    expect(gqlPageCalls).toBe(2)
    expect(detail?.allowedMergeMethods).toEqual(['squash', 'rebase'])
    expect(detail?.viewerIsAdmin).toBe(true)
    expect(detail?.viewerLogin).toBe('alice')
    expect(detail?.reviewThreads.map((t) => t.id)).toEqual(['PRRT_1', 'PRRT_2'])
    expect(detail?.reviewThreads[0].commentsTruncated).toBe(true)
    expect(detail?.reviewThreads[1].commentsTruncated).toBeUndefined()
  })

  it('respects host-managed server.clearCache() including suppressing pre-clear in-flight repopulation', async () => {
    const server = pluginServerFixture()

    const { provider } = createMockVcs()
    let resolveSlowHead!: (res: { stdout: string; stderr: string }) => void
    let headCallCount = 0
    const slowRunner: GhCliRunner = {
      findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
      runGh: vi.fn(async (args) => {
        if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' }
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n', stderr: '' }
        headCallCount += 1
        if (headCallCount === 1) {
          return new Promise<{ stdout: string; stderr: string }>((resolve) => {
            resolveSlowHead = resolve
          })
        }
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 200,
                      title: 'Fresh PR',
                      state: 'OPEN',
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/200',
                      headRefName: 'feat/test-pr',
                      baseRefName: 'main',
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
      })
    }

    const adapter = createGhCliGitHubAdapter(slowRunner, { getVcsProvider: () => provider, server })
    const stalePromise = expect(adapter.getWorkspaceStatus('/repo')).rejects.toThrow()
    await vi.waitFor(() => expect(headCallCount).toBe(1))

    // Simulate host Clear Cache while request 1 is still in flight
    server.clearCache()

    const freshStatus = await adapter.getWorkspaceStatus('/repo')
    expect(freshStatus.pr?.number).toBe(200)

    // Now finish request 1 with outdated data -> must not overwrite fresh PR #200 in cache
    resolveSlowHead({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequests: {
              nodes: [
                {
                  number: 100,
                  title: 'Stale PR',
                  state: 'OPEN',
                  url: 'https://github.com/CherryHQ/cherry-studio/pull/100',
                  headRefName: 'feat/test-pr',
                  baseRefName: 'main',
                  headRepositoryOwner: { login: 'CherryHQ' },
                  commits: { nodes: [] }
                }
              ]
            }
          }
        }
      }),
      stderr: ''
    })
    await stalePromise

    const cachedAfter = await adapter.getWorkspaceStatus('/repo')
    expect(cachedAfter.pr?.number).toBe(200)
  })

  it('returns repo identity on PR detail and rejects PR mutations on expectedRepo mismatch before running gh', async () => {
    const { provider } = createMockVcs({ branch: 'feat/repo-check', dirtyCount: 0 })
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            number: 50,
            title: 'Repo Check PR',
            state: 'OPEN',
            url: 'https://github.com/CherryHQ/cherry-studio/pull/50',
            headRefName: 'feat/repo-check',
            headRefOid: 'b'.repeat(40),
            baseRefName: 'main'
          })
        }
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: true,
                pullRequest: {
                  reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const detail = await adapter.getPullRequestDetail('/repo', 50)
    expect(detail).toMatchObject({
      headRefOid: 'b'.repeat(40),
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 50
    })

    calls.length = 0
    const wrongRepo = { host: 'github.com', owner: 'OtherOrg', repo: 'other-repo' }
    await expect(adapter.submitReview('/repo', 50, 'APPROVE', 'LGTM', undefined, wrongRepo)).rejects.toMatchObject({
      code: 'CONFLICT'
    })
    await expect(adapter.addComment('/repo', 50, 'Looks good', undefined, wrongRepo)).rejects.toMatchObject({
      code: 'CONFLICT'
    })
    await expect(adapter.replyReviewThread('/repo', 50, 'PRRT_1', 'Done', undefined, wrongRepo)).rejects.toMatchObject({
      code: 'CONFLICT'
    })
    await expect(adapter.setReviewThreadResolved('/repo', 'PRRT_1', true, undefined, wrongRepo)).rejects.toMatchObject({
      code: 'CONFLICT'
    })
    await expect(adapter.mergePullRequest('/repo', 50, 'squash', true, undefined, wrongRepo)).rejects.toMatchObject({
      code: 'CONFLICT'
    })
    expect(calls).toHaveLength(0)

    // Matching repo identity (case-insensitive) succeeds
    await expect(
      adapter.addComment('/repo', 50, 'Allowed comment', undefined, {
        host: 'GITHUB.COM',
        owner: 'cherryhq',
        repo: 'Cherry-Studio'
      })
    ).resolves.toBeUndefined()
    expect(calls.some((args) => args[0] === 'pr' && args[1] === 'comment')).toBe(true)
  })

  it('matches effective baseBranch when reusing existing OPEN PRs in commit_push_pr', async () => {
    const vcs = createMockVcs({ branch: 'feat/stacked', dirtyCount: 1 })
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      number: 50,
                      title: 'Main target PR',
                      state: 'OPEN',
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/50',
                      headRefName: 'feat/stacked',
                      baseRefName: 'main',
                      headRepositoryOwner: { login: 'CherryHQ' },
                      commits: { nodes: [] }
                    }
                  ]
                }
              }
            }
          })
        }
      }
      if (args[0] === 'pr' && args[1] === 'create') {
        return { stdout: 'https://github.com/CherryHQ/cherry-studio/pull/51\n' }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => vcs.provider })
    const differentBase = await adapter.runStackedAction({
      workspacePath: '/repo',
      action: 'commit_push_pr',
      commitMessage: 'feat: release backport',
      baseBranch: 'release-1.0',
      prTitle: 'Backport to release-1.0'
    })
    expect(differentBase.prNumber).toBe(51)
    const createCall = calls.find((args) => args[0] === 'pr' && args[1] === 'create')
    expect(createCall).toBeDefined()
    expect(getArgValue(createCall!, '--base')).toBe('release-1.0')

    calls.length = 0
    const sameBase = await adapter.runStackedAction({
      workspacePath: '/repo',
      action: 'commit_push_pr',
      commitMessage: 'feat: update main PR',
      baseBranch: 'main'
    })
    expect(sameBase.prNumber).toBe(50)
    expect(calls.some((args) => args[0] === 'pr' && args[1] === 'create')).toBe(false)
  })

  it('keeps the rollup failure when a workspace sees only successful check contexts', async () => {
    const { provider } = createMockVcs()
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      const rollup = {
        state: 'FAILURE',
        contexts: {
          totalCount: 1001,
          nodes: [{ __typename: 'CheckRun', name: 'tests', status: 'COMPLETED', conclusion: 'SUCCESS' }]
        }
      }
      const pr = {
        number: 42,
        title: 'Widgets',
        state: 'OPEN',
        url: 'https://github.com/CherryHQ/cherry-studio/pull/42',
        headRefName: 'feat/test-pr',
        baseRefName: 'main',
        headRepositoryOwner: { login: 'CherryHQ' },
        commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] }
      }
      return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [pr] } } } }) }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const { pr } = await adapter.getWorkspaceStatus('/repo')
    expect(pr).toMatchObject({
      number: 42,
      checksState: 'FAILURE',
      checksTotal: 1001,
      checksPassed: 1,
      checksFailed: 0
    })
  })

  it('queries OPEN PRs across pages before falling back to MERGED/CLOSED and paginates >100 check contexts with rollup fallback', async () => {
    const { provider } = createMockVcs({ branch: 'feat/many-prs', dirtyCount: 0 })

    function queryIsCheckPage(args: readonly string[]): boolean {
      const q = getGraphqlField(args, 'query') ?? ''
      return q.includes('pullRequest(number: $number)')
    }

    // 1. OPEN PR found on page 2 with paginated check rollup -> must NOT query [MERGED, CLOSED]
    const combinedQueries: Array<{ readonly query: string; readonly after?: string; readonly number?: string }> = []
    const { runner: fullPagedRunner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'api' && args.includes('graphql')) {
        const query = getGraphqlField(args, 'query') ?? ''
        const after = getGraphqlField(args, 'after')
        const number = getGraphqlField(args, 'number')
        combinedQueries.push({ query, after, number })
        if (queryIsCheckPage(args)) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    commits: {
                      nodes: [
                        {
                          commit: {
                            statusCheckRollup: {
                              state: 'FAILURE',
                              contexts: {
                                pageInfo: { hasNextPage: false, endCursor: null },
                                nodes: [
                                  { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }
                                ]
                              }
                            }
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
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: !after
                  ? {
                      pageInfo: { hasNextPage: true, endCursor: 'open-p2' },
                      nodes: [
                        {
                          number: 101,
                          title: 'Fork OPEN PR',
                          state: 'OPEN',
                          url: 'https://github.com/CherryHQ/cherry-studio/pull/101',
                          headRefName: 'feat/many-prs',
                          baseRefName: 'main',
                          headRepositoryOwner: { login: 'other-fork' },
                          commits: { nodes: [] }
                        }
                      ]
                    }
                  : {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          number: 312,
                          title: 'Repo OPEN PR on page 2',
                          state: 'OPEN',
                          url: 'https://github.com/CherryHQ/cherry-studio/pull/312',
                          headRefName: 'feat/many-prs',
                          baseRefName: 'main',
                          headRepositoryOwner: { login: 'CherryHQ' },
                          commits: {
                            nodes: [
                              {
                                commit: {
                                  statusCheckRollup: {
                                    state: 'FAILURE',
                                    contexts: {
                                      pageInfo: { hasNextPage: true, endCursor: 'chk-p2' },
                                      nodes: [
                                        {
                                          __typename: 'CheckRun',
                                          name: 'lint',
                                          status: 'COMPLETED',
                                          conclusion: 'SUCCESS'
                                        }
                                      ]
                                    }
                                  }
                                }
                              }
                            ]
                          }
                        }
                      ]
                    }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })

    const pagedAdapter = createGhCliGitHubAdapter(fullPagedRunner, { getVcsProvider: () => provider })
    const pagedStatus = await pagedAdapter.getWorkspaceStatus('/repo')
    expect(pagedStatus.pr).toMatchObject({
      number: 312,
      checksTotal: 2,
      checksPassed: 1,
      checksFailed: 1,
      checksPending: 0
    })
    expect(combinedQueries.some((q) => q.query.includes('states: [MERGED, CLOSED]'))).toBe(false)
    expect(combinedQueries.filter((q) => q.query.includes('states: [OPEN]')).map((q) => q.after)).toEqual([
      undefined,
      'open-p2'
    ])
    expect(combinedQueries.find((q) => q.query.includes('pullRequest(number: $number)'))).toMatchObject({
      number: '312',
      after: 'chk-p2'
    })

    // 2. When OPEN returns empty and >10 check pages remain truncated, fall back to MERGED/CLOSED and rollup state
    const fallbackQueries: string[] = []
    const { runner: truncatedChecksRunner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'api' && args.includes('graphql')) {
        const query = getGraphqlField(args, 'query') ?? ''
        fallbackQueries.push(query)
        if (query.includes('states: [OPEN]')) {
          return {
            stdout: JSON.stringify({
              data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }
            })
          }
        }
        if (query.includes('states: [MERGED, CLOSED]')) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        number: 400,
                        title: 'Closed historical PR with >1000 checks',
                        state: 'MERGED',
                        url: 'https://github.com/CherryHQ/cherry-studio/pull/400',
                        headRefName: 'feat/many-prs',
                        baseRefName: 'main',
                        headRepositoryOwner: { login: 'CherryHQ' },
                        commits: {
                          nodes: [
                            {
                              commit: {
                                statusCheckRollup: {
                                  state: 'FAILURE',
                                  contexts: {
                                    pageInfo: { hasNextPage: true, endCursor: 'chk-1' },
                                    nodes: [
                                      { __typename: 'CheckRun', name: 'c0', status: 'COMPLETED', conclusion: 'SUCCESS' }
                                    ]
                                  }
                                }
                              }
                            }
                          ]
                        }
                      }
                    ]
                  }
                }
              }
            })
          }
        }
        if (query.includes('pullRequest(number: $number)')) {
          const cur = getGraphqlField(args, 'after') ?? ''
          const nextIdx = Number.parseInt(cur.replace('chk-', ''), 10) + 1
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    commits: {
                      nodes: [
                        {
                          commit: {
                            statusCheckRollup: {
                              state: 'FAILURE',
                              contexts: {
                                pageInfo: { hasNextPage: true, endCursor: `chk-${nextIdx}` },
                                nodes: [
                                  {
                                    __typename: 'CheckRun',
                                    name: `c${nextIdx}`,
                                    status: 'COMPLETED',
                                    conclusion: 'SUCCESS'
                                  }
                                ]
                              }
                            }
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
      }
      return { stdout: '' }
    })

    const fallbackAdapter = createGhCliGitHubAdapter(truncatedChecksRunner, { getVcsProvider: () => provider })
    const truncatedStatus = await fallbackAdapter.getWorkspaceStatus('/repo')
    expect(truncatedStatus.pr).toMatchObject({
      number: 400,
      state: 'MERGED',
      checksPassed: 10,
      checksFailed: 1,
      checksTotal: 11
    })
    expect(fallbackQueries.some((q) => q.includes('states: [MERGED, CLOSED]'))).toBe(true)
  })

  it('merges from a main checkout without --delete-branch and handles queued merges and cleanup warnings cleanly', async () => {
    const { provider } = createMockVcs({ branch: 'feat/main-chk', dirtyCount: 0 })

    // 1. Main checkout normal merge deletes verified remote ref cleanly without passing --delete-branch
    const { runner: mergeRunner, calls: mergeCalls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'OPEN',
            headRefName: 'feat/main-chk',
            headRefOid: 'oid-main-1',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: 'MERGED',
                  headRefName: 'feat/main-chk',
                  headRefOid: 'oid-main-1',
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' },
                  autoMergeRequest: null
                }
              }
            }
          })
        }
      }
      if (args[0] === 'api' && args.some((a) => a.includes('/git/ref/heads/'))) {
        return { stdout: JSON.stringify({ ref: 'refs/heads/feat/main-chk', object: { sha: 'oid-main-1' } }) }
      }
      return { stdout: '' }
    })

    const mergeAdapter = createGhCliGitHubAdapter(mergeRunner, { getVcsProvider: () => provider })
    expect(await mergeAdapter.mergePullRequest('/repo', 70, 'squash', true)).toEqual({
      ok: true,
      status: 'merged',
      branchDeleted: true
    })
    const mergeCmd = mergeCalls.find((args) => args[0] === 'pr' && args[1] === 'merge')
    expect(mergeCmd).toEqual(['pr', 'merge', '70', '-R', 'github.com/CherryHQ/cherry-studio', '--squash'])
    expect(mergeCalls).toContainEqual([
      'api',
      '--hostname',
      'github.com',
      '-X',
      'DELETE',
      'repos/CherryHQ/cherry-studio/git/refs/heads/feat/main-chk'
    ])

    // 2. Main checkout merge-queue (autoMergeRequest enabled) with deleteBranch: true -> queued, no DELETE call
    const { runner: queueRunner, calls: queueCalls } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'OPEN',
            headRefName: 'feat/main-chk',
            headRefOid: 'oid-main-2',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: 'OPEN',
                  headRefName: 'feat/main-chk',
                  headRefOid: 'oid-main-2',
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' },
                  autoMergeRequest: { enabledAt: '2026-12-16T10:00:00Z' }
                }
              }
            }
          })
        }
      }
      return { stdout: '' }
    })
    const queueAdapter = createGhCliGitHubAdapter(queueRunner, { getVcsProvider: () => provider })
    expect(await queueAdapter.mergePullRequest('/repo', 71, 'rebase', true)).toEqual({
      ok: true,
      status: 'queued',
      branchDeleted: false
    })
    expect(queueCalls.some((args) => args.includes('DELETE'))).toBe(false)

    // 3. Main checkout delete error after successful merge returns cleanupWarning instead of throwing
    const { runner: warnRunner } = createMockGh((args) => {
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            state: 'OPEN',
            headRefName: 'feat/main-chk',
            headRefOid: 'oid-main-3',
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  state: 'MERGED',
                  headRefName: 'feat/main-chk',
                  headRefOid: 'oid-main-3',
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' },
                  autoMergeRequest: null
                }
              }
            }
          })
        }
      }
      if (args[0] === 'api' && args.includes('DELETE')) {
        return new CliCommandError('gh', args, 1, '', 'HTTP 500 Internal Server Error')
      }
      if (args[0] === 'api' && args.some((a) => a.includes('/git/ref/heads/'))) {
        return { stdout: JSON.stringify({ ref: 'refs/heads/feat/main-chk', object: { sha: 'oid-main-3' } }) }
      }
      return { stdout: '' }
    })
    const warnAdapter = createGhCliGitHubAdapter(warnRunner, { getVcsProvider: () => provider })
    await expect(warnAdapter.mergePullRequest('/repo', 72, 'squash', true)).resolves.toMatchObject({
      ok: true,
      status: 'merged',
      branchDeleted: false,
      cleanupWarning: expect.stringContaining('HTTP 500')
    })
  })

  it('lists account pull requests deduplicated across categories with check counts', async () => {
    const { provider } = createMockVcs()
    const pr200 = {
      id: 'PR_200',
      number: 200,
      title: 'Fix sidebar navigation slot',
      url: 'https://github.com/CherryHQ/cherry-studio/pull/200',
      state: 'OPEN',
      isInMergeQueue: true,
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
      isInMergeQueue: true,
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
    const complete = '文'.repeat(Math.floor((512 * 1024) / 3))
    const bigDiff = complete + '🐈'
    const headOid = 'abc1234567890abcdef1234567890abcdef12345'
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args.includes('graphql')) {
        const queryArg = getGraphqlField(args, 'query') ?? ''
        if (queryArg.includes('defaultBranchRef')) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  defaultBranchRef: { name: 'main' },
                  pullRequest: {
                    state: 'OPEN',
                    headRefName: 'feat/inbox',
                    headRefOid: headOid,
                    isCrossRepository: false,
                    headRepository: { name: 'cherry-studio' },
                    headRepositoryOwner: { login: 'CherryHQ' }
                  }
                }
              }
            })
          }
        }
        if (queryArg.includes('autoMergeRequest { enabledAt }')) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    state: 'MERGED',
                    headRefName: 'feat/inbox',
                    headRefOid: headOid,
                    isCrossRepository: false,
                    headRepository: { name: 'cherry-studio' },
                    headRepositoryOwner: { login: 'CherryHQ' },
                    autoMergeRequest: null
                  }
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
                pullRequest: {
                  number: 201,
                  title: 'Improve PR inbox',
                  body: 'Details here',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/CherryHQ/cherry-studio/pull/201',
                  updatedAt: '2026-12-03T12:00:00Z',
                  headRefName: 'feat/inbox',
                  headRefOid: headOid,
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
            headRefOid: headOid,
            isCrossRepository: false,
            headRepository: { name: 'cherry-studio' },
            headRepositoryOwner: { login: 'CherryHQ' }
          })
        }
      }
      if (args[0] === 'api' && args.includes('repos/CherryHQ/cherry-studio/git/ref/heads/feat/inbox')) {
        return {
          stdout: JSON.stringify({
            ref: 'refs/heads/feat/inbox',
            object: { sha: headOid }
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
    expect(diffRes.diff.length).toBe(complete.length)
    expect(diffRes.diff.endsWith('文')).toBe(true)

    await expect(
      adapter.mergeRepoPullRequest('CherryHQ', 'cherry-studio', 201, 'squash', true, 'feat/inbox', undefined, headOid)
    ).resolves.toEqual({ ok: true, status: 'merged', branchDeleted: true })
    expect(calls).toContainEqual([
      'pr',
      'merge',
      '201',
      '-R',
      'github.com/CherryHQ/cherry-studio',
      '--squash',
      '--match-head-commit',
      headOid
    ])
    expect(calls).toContainEqual([
      'api',
      '--hostname',
      'github.com',
      '-X',
      'DELETE',
      'repos/CherryHQ/cherry-studio/git/refs/heads/feat/inbox'
    ])
  })

  it('does not delete base-repository branch when merging a fork PR or unmerged PR via mergeRepoPullRequest', async () => {
    const { provider } = createMockVcs()
    const headOid = 'abc1234567890abcdef1234567890abcdef123456'
    const { runner: forkRunner, calls: forkCalls } = createMockGh((args) => {
      if (args[0] === 'api' && args.includes('graphql')) {
        const queryArg = getGraphqlField(args, 'query') ?? ''
        if (queryArg.includes('defaultBranchRef')) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  defaultBranchRef: { name: 'main' },
                  pullRequest: {
                    state: 'OPEN',
                    headRefName: 'main',
                    headRefOid: headOid,
                    isCrossRepository: true,
                    headRepository: { name: 'cherry-studio' },
                    headRepositoryOwner: { login: 'external-contributor' }
                  }
                }
              }
            })
          }
        }
        if (queryArg.includes('autoMergeRequest { enabledAt }')) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    state: 'MERGED',
                    headRefName: 'main',
                    headRefOid: headOid,
                    isCrossRepository: true,
                    headRepository: { name: 'cherry-studio' },
                    headRepositoryOwner: { login: 'external-contributor' },
                    autoMergeRequest: null
                  }
                }
              }
            })
          }
        }
      }
      return { stdout: '' }
    })

    const forkAdapter = createGhCliGitHubAdapter(forkRunner, { getVcsProvider: () => provider })
    await expect(
      forkAdapter.mergeRepoPullRequest('CherryHQ', 'cherry-studio', 301, 'squash', true, 'main')
    ).resolves.toEqual({ ok: true, status: 'merged', branchDeleted: false })
    expect(forkCalls).toContainEqual(['pr', 'merge', '301', '-R', 'github.com/CherryHQ/cherry-studio', '--squash'])
    expect(forkCalls.some((args) => args.includes('DELETE'))).toBe(false)

    const { runner: queuedRunner, calls: queuedCalls } = createMockGh((args) => {
      if (args[0] === 'api' && args.includes('graphql')) {
        const queryArg = getGraphqlField(args, 'query') ?? ''
        if (queryArg.includes('defaultBranchRef')) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  defaultBranchRef: { name: 'main' },
                  pullRequest: {
                    state: 'OPEN',
                    headRefName: 'feat/queued-pr',
                    headRefOid: headOid,
                    isCrossRepository: false,
                    headRepository: { name: 'cherry-studio' },
                    headRepositoryOwner: { login: 'CherryHQ' }
                  }
                }
              }
            })
          }
        }
        if (queryArg.includes('autoMergeRequest { enabledAt }')) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    state: 'OPEN',
                    headRefName: 'feat/queued-pr',
                    headRefOid: headOid,
                    isCrossRepository: false,
                    headRepository: { name: 'cherry-studio' },
                    headRepositoryOwner: { login: 'CherryHQ' },
                    autoMergeRequest: { enabledAt: '2026-12-03T12:00:00Z' }
                  }
                }
              }
            })
          }
        }
      }
      return { stdout: '' }
    })
    const queuedAdapter = createGhCliGitHubAdapter(queuedRunner, { getVcsProvider: () => provider })
    await expect(
      queuedAdapter.mergeRepoPullRequest('CherryHQ', 'cherry-studio', 302, 'squash', true, 'feat/queued-pr')
    ).resolves.toEqual({ ok: true, status: 'queued', branchDeleted: false })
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
          isInMergeQueue: true,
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

  it.each(['same', 'new-head', 'other-viewer'] as const)(
    'checks out-of-page Viewed paths against the same pull request and viewer (%s)',
    async (scenario) => {
      const { provider } = createMockVcs()
      const pr = reviewDetailPayload.data.repository.pullRequest
      const page = (more: boolean) => ({
        data: {
          viewer: { login: !more && scenario === 'other-viewer' ? 'other' : '1lck' },
          repository: {
            pullRequest: {
              ...pr,
              changedFiles: 101,
              headRefOid: !more && scenario === 'new-head' ? 'b'.repeat(40) : pr.headRefOid,
              files: {
                pageInfo: { hasNextPage: more, endCursor: more ? 'cursor1' : null },
                nodes: more
                  ? Array.from({ length: 100 }, (_, i) => ({ path: 'a' + i }))
                  : [{ path: 'src/101.ts', viewerViewedState: 'VIEWED' }]
              }
            }
          }
        }
      })
      const { runner } = createMockGh((args) => ({ stdout: JSON.stringify(page(!args.includes('after=cursor1'))) }))
      const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
      const detail = adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 300)
      if (scenario === 'same')
        expect((await detail)?.files[100]).toMatchObject({ path: 'src/101.ts', viewerViewedState: 'VIEWED' })
      else await expect(detail).rejects.toThrow()
    }
  )

  it('maps review permissions, auto-merge, bots, reactions, diff sides, and viewed state from the detail read', async () => {
    const { provider } = createMockVcs()
    const { runner } = createMockGh(() => ({ stdout: JSON.stringify(reviewDetailPayload) }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    const detail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 300)

    expect(detail).toMatchObject({
      id: 'PR_kwDOnode',
      isInMergeQueue: true,
      viewerLogin: '1lck',
      viewerCanWrite: true,
      viewerIsAdmin: false,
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

  it('maps admin permission and passes --admin for repo merge bypass', async () => {
    const { provider } = createMockVcs()
    const adminPayload = {
      data: {
        ...reviewDetailPayload.data,
        repository: { ...reviewDetailPayload.data.repository, viewerPermission: 'ADMIN' }
      }
    }
    const { runner, calls } = createMockGh((args) => {
      if (isDetailQuery(args)) return { stdout: JSON.stringify(adminPayload) }
      return { stdout: JSON.stringify({ data: { repository: { pullRequest: { state: 'MERGED' } } } }) }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    const detail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 300)
    expect(detail).toMatchObject({ viewerCanWrite: true, viewerIsAdmin: true })

    calls.length = 0
    await adapter.mergeRepoPullRequest(
      'CherryHQ',
      'cherry-studio',
      300,
      'squash',
      false,
      'feat/review',
      undefined,
      undefined,
      undefined,
      true
    )
    const mergeCall = calls.find((args) => args[0] === 'pr' && args[1] === 'merge')
    expect(mergeCall).toEqual(['pr', 'merge', '300', '-R', 'github.com/CherryHQ/cherry-studio', '--squash', '--admin'])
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

  it.each([
    { sourceRemote: 'upstream', expectedRemote: 'upstream' },
    { sourceRemote: 'missing', expectedRemote: 'origin' },
    { sourceRemote: 'fork', expectedRemote: 'origin' },
    { sourceRemote: undefined, expectedRemote: 'origin' }
  ])('preserves linked-worktree fetch provenance ($sourceRemote)', async ({ sourceRemote, expectedRemote }) => {
    const { provider } = createMockVcs()
    vi.mocked(provider.detectRepository).mockResolvedValue({
      root: '/ws/review',
      commonDir: '/ws/main/.git',
      isLinkedWorktree: true,
      remotes: [
        { name: 'origin', url: 'https://github.com/CherryHQ/cherry-studio.git/' },
        { name: 'upstream', url: 'https://github.com/CherryHQ/cherry-studio.git' },
        { name: 'fork', url: 'https://github.com/other/cherry-studio.git' }
      ]
    })
    const status = await provider.getStatus('/ws/review')
    vi.mocked(provider.getStatus).mockResolvedValue({
      ...status,
      fetchSource: sourceRemote ? { remote: sourceRemote, ref: 'refs/pull/1/head' } : null
    })
    const { runner } = createMockGh(() => ({ stdout: '' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await expect(adapter.matchLocalWorkspaces('CherryHQ', 'cherry-studio', ['/ws/review'])).resolves.toEqual([
      { path: '/ws/review', remoteName: expectedRemote }
    ])
  })

  it('falls back to a matching remote when a linked worktree was fetched from a fork', async () => {
    const { provider } = createMockVcs()
    vi.mocked(provider.detectRepository).mockResolvedValue({
      root: '/ws/review',
      commonDir: '/ws/main/.git',
      isLinkedWorktree: true,
      remotes: [
        { name: 'origin', url: 'https://github.com/other/cherry-studio.git' },
        { name: 'upstream', url: 'https://github.com/CherryHQ/cherry-studio.git' }
      ]
    })
    const status = await provider.getStatus('/ws/review')
    vi.mocked(provider.getStatus).mockResolvedValue({
      ...status,
      fetchSource: { remote: 'origin', ref: 'refs/heads/feature' }
    })
    const { runner } = createMockGh(() => ({ stdout: '' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await expect(adapter.matchLocalWorkspaces('CherryHQ', 'cherry-studio', ['/ws/review'])).resolves.toEqual([
      { path: '/ws/review', remoteName: 'upstream' }
    ])
  })

  it('ignores unreadable linked-worktree status when matching remotes', async () => {
    const { provider } = createMockVcs()
    vi.mocked(provider.detectRepository).mockResolvedValue({
      root: '/ws/review',
      commonDir: '/ws/main/.git',
      isLinkedWorktree: true,
      remotes: [{ name: 'origin', url: 'https://github.com/CherryHQ/cherry-studio.git' }]
    })
    vi.mocked(provider.getStatus).mockRejectedValue(new Error('corrupt index'))
    const { runner } = createMockGh(() => ({ stdout: '' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await expect(adapter.matchLocalWorkspaces('CherryHQ', 'cherry-studio', ['/ws/review'])).resolves.toEqual([
      { path: '/ws/review', remoteName: 'origin' }
    ])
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

    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'repo' && args[1] === 'clone' && args[3]) {
        mkdirSync(args[3], { recursive: true })
      }
      return { stdout: '' }
    })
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
      expect(existsSync(cloned.path)).toBe(true)
      expect(calls).toContainEqual([
        'repo',
        'clone',
        '1lck/Lithe-IDEA',
        expect.stringContaining(`${path.sep}.cherry-clone-`)
      ])
    } finally {
      await rm(tmpDataDir, { recursive: true, force: true })
    }
  })

  it('clones into reposDir when provided instead of dataDir/repos', async () => {
    const { provider } = createMockVcs()
    vi.mocked(provider.detectRepository).mockResolvedValue(null)
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'repo' && args[1] === 'clone' && args[3]) {
        mkdirSync(args[3], { recursive: true })
      }
      return { stdout: '' }
    })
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
      expect(existsSync(cloned.path)).toBe(true)
      expect(calls).toContainEqual([
        'repo',
        'clone',
        'CherryHQ/cherry-studio',
        expect.stringContaining(`${path.sep}.cherry-clone-`)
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
    provider.listCommits = vi.fn(async () => [
      { sha: 'oid-42', shortSha: 'oid-42', subject: 'PR head', author: 'dev', authoredAt: 1 }
    ])
    provider.detectRepository = vi.fn(async () => ({
      root: '/repo-wt',
      commonDir: '/repo/.git',
      isLinkedWorktree: true,
      remotes: [{ name: 'origin', url: 'git@github.com:CherryHQ/cherry-studio.git' }]
    }))

    const { runner, calls } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account dev\n' }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: { nodes: [] },
                pullRequest: {
                  state: 'MERGED',
                  headRefName: 'feat/derived-workspace',
                  headRefOid: 'oid-42',
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' }
                }
              }
            }
          })
        }
      }
      if (args[0] === 'api' && args.some((a) => a.includes('/git/ref/heads/')))
        return { stdout: JSON.stringify({ object: { sha: 'oid-42' } }) }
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
            state: 'OPEN',
            headRefOid: 'oid-42',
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
    expect(calls).toContainEqual(['pr', 'merge', '26349', '-R', 'github.com/CherryHQ/cherry-studio', '--squash'])
    expect(calls).toContainEqual([
      'api',
      '--hostname',
      'github.com',
      '-X',
      'DELETE',
      'repos/CherryHQ/cherry-studio/git/refs/heads/feat/derived-workspace'
    ])
    expect(calls).not.toContainEqual([
      'api',
      '--hostname',
      'github.com',
      '-X',
      'DELETE',
      'repos/CherryHQ/cherry-studio/git/refs/heads/pr/26349-feat-derived-workspace'
    ])
  })

  it('shares two artifact requests per revision, preserves a good result after a partial failure and bounds retained reports', async () => {
    const server = pluginServerFixture()
    let partial = false
    let version = 1
    const headRefOid = 'd'.repeat(40)
    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'auth') return { stdout: 'fixture' }
      if (partial && args[3]?.endsWith('=all')) return new Error('Report unavailable')
      return {
        stdout: JSON.stringify([
          [{ number: 1, name: 'Results', commit_oid: headRefOid, body: 'v' + version, creator: { login: 'alice' } }]
        ])
      }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null, server })
    const host = 'github.com'
    const target = {
      host,
      owner: 'trial',
      repo: 'widgets',
      number: 42,
      headRefOid,
      credential: await adapter.getPrArtifactCredential(host)
    }
    const readers = [new AbortController(), new AbortController()]
    const changed = vi.fn()
    const open = () =>
      Promise.all(readers.map(({ signal }) => adapter.listPrArtifacts(target, undefined, { signal, changed })))
    const loads = () => calls.filter((args) => args[0] === 'api').length
    expect((await open()).map((result) => result.reports[0]?.body)).toEqual(['v1', 'v1'])
    expect(loads()).toBe(2)
    version++
    partial = true
    adapter.invalidateArtifacts(target)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2))
    expect(loads()).toBe(4)
    partial = false
    version++
    adapter.invalidateArtifacts(target)
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(4))
    expect(loads()).toBe(6)
    expect((await adapter.listPrArtifacts(target)).reports[0]?.body).toBe('v3')
    for (const reader of readers) reader.abort()
    for (let i = 1; i <= 11; i++) await adapter.listPrArtifacts({ ...target, number: i })
    const before = loads()
    await adapter.listPrArtifacts({ ...target, number: 11 })
    expect(loads()).toBe(before)
    await adapter.listPrArtifacts(target)
    expect(loads()).toBe(before + 2)
    server.dispose()
  })

  it('prefers reports for the selected revision and includes other artifacts across pages', async () => {
    const report = {
      number: 2,
      name: 'verification',
      body: '# Results',
      commit_oid: 'a'.repeat(40),
      creator: { login: 'reviewer' }
    }
    const html = {
      number: 3,
      name: 'demo',
      type: 'embedded_html',
      body: '<p>Demo</p>',
      commit_oid: null,
      creator: null
    }
    const oldOid = 'b'.repeat(40)
    const olderReport = { ...report, commit_oid: oldOid, body: '# Older results' }
    const demo = { ...html, commit_oid: oldOid }
    const justPublished = { ...report, number: 5, name: 'checks' }
    const unbound = { ...html, number: 4, name: 'unbound' }
    const scopedOnly = { ...html, number: 6, name: 'recent unbound report' }
    let token = 'fake-token-alice'
    const { runner, calls } = createMockGh((args) =>
      args[0] === 'auth'
        ? { stdout: token }
        : {
            stdout: JSON.stringify(
              args.some((arg) => arg.endsWith('&commit_oid=all'))
                ? [
                    [demo, olderReport],
                    [unbound, justPublished]
                  ]
                : [[html, report, scopedOnly]]
            )
          }
    )
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null })
    const target = {
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 28182,
      headRefOid: report.commit_oid,
      credential: await adapter.getPrArtifactCredential('github.com')
    }
    const expected = [
      {
        number: 2,
        name: 'verification',
        type: 'generic',
        body: '# Results',
        commitOid: report.commit_oid,
        author: 'reviewer'
      },
      { number: 3, name: 'demo', type: 'embedded_html', body: '<p>Demo</p>', commitOid: oldOid, author: null },
      { number: 4, name: 'unbound', type: 'embedded_html', body: '<p>Demo</p>', commitOid: null, author: null }
    ]
    const checks = { ...expected[0], number: 5, name: 'checks' }
    const recent = { ...expected[2], number: 6, name: 'recent unbound report' }
    expect(target.credential).not.toContain(token)
    const cancelled = new AbortController()
    vi.mocked(runner.runGh).mockImplementationOnce(async () => {
      cancelled.abort()
      throw new Error('Cancelled credential lookup')
    })
    await expect(adapter.getPrArtifactCredential(target.host, cancelled.signal)).rejects.toThrow('aborted')
    expect(await adapter.getPrArtifactCredential(target.host)).toBe(target.credential)
    expect(await adapter.getPrArtifactCredential('example.ghe.com')).not.toBe(target.credential)
    expect(await adapter.listPrArtifacts(target)).toEqual({
      reports: [expected[0], checks, ...expected.slice(1), recent]
    })
    expect(runner.runGh).toHaveBeenLastCalledWith(
      expect.arrayContaining(['api']),
      expect.objectContaining({ env: expect.objectContaining({ GH_TOKEN: 'fake-token-alice' }) })
    )
    for (const revision of [report.commit_oid, 'all']) {
      expect(calls).toContainEqual(
        expect.arrayContaining([
          `repos/CherryHQ/cherry-studio/pulls/28182/artifacts?per_page=100&commit_oid=${revision}`,
          '--paginate',
          '--slurp'
        ])
      )
    }
    await expect(adapter.listPrArtifacts({ ...target })).resolves.toMatchObject({
      reports: [expected[0], checks, ...expected.slice(1), recent]
    })
    await expect(adapter.listPrArtifacts({ ...target, repo: '../elsewhere' })).rejects.toThrow()
    expect(calls.filter(([command]) => command === 'api')).toHaveLength(2)

    expect(await adapter.listPrArtifacts({ ...target, headRefOid: undefined })).toEqual({
      reports: [...expected, checks, recent]
    })
    adapter.invalidateArtifacts(target)
    await adapter.listPrArtifacts(target)
    expect(calls.filter(([command]) => command === 'api')).toHaveLength(6)
    token = 'fake-token-bob'
    await expect(adapter.listPrArtifacts(target)).rejects.toThrow('The active GitHub CLI credential changed.')
    expect(calls.filter(([command]) => command === 'api')).toHaveLength(6)
    const bobCredential = await adapter.getPrArtifactCredential(target.host)
    expect(bobCredential).not.toBe(target.credential)
    token = 'fake-token-alice'
    const resumedCredential = await adapter.getPrArtifactCredential(target.host)
    expect(resumedCredential).not.toBe(target.credential)
  })

  it('memoizes gh --version per binary path and reuses cached artifact credentials when refresh is false', async () => {
    let versionCalls = 0
    let tokenCalls = 0
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') {
        versionCalls += 1
        return { stdout: 'gh version 2.65.0\n' }
      }
      if (args[0] === 'auth' && args[1] === 'status') {
        return { stdout: 'github.com\n  Logged in to github.com account alice (keyring)\n' }
      }
      if (args[0] === 'auth' && args[1] === 'token') {
        tokenCalls += 1
        return { stdout: 'fake-token-alice\n' }
      }
      throw new Error(`Unexpected gh args: ${args.join(' ')}`)
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null })
    const firstAuth = await adapter.getAuthStatus(undefined, true, 'github.com')
    const secondAuth = await adapter.getAuthStatus(undefined, true, 'github.com')
    expect(firstAuth.version).toBe('2.65.0')
    expect(secondAuth.version).toBe('2.65.0')
    expect(versionCalls).toBe(1)

    const liveCred = await adapter.getPrArtifactCredential('github.com', undefined, true)
    const cachedCred = await adapter.getPrArtifactCredential('github.com', undefined, false)
    expect(cachedCred).toBe(liveCred)
    expect(tokenCalls).toBe(1)

    const refreshedCred = await adapter.getPrArtifactCredential('github.com', undefined, true)
    expect(refreshedCred).toBe(liveCred)
    expect(tokenCalls).toBe(2)
  })

  it('evicts cached credential queries on login revocation so a newly observed account obtains a fresh credential immediately', async () => {
    let activeUser = 'alice'
    let activeToken = 'fake-token-alice'
    let tokenCalls = 0
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth' && args[1] === 'status') {
        return { stdout: `github.com\n  Logged in to github.com account ${activeUser} (keyring)\n` }
      }
      if (args[0] === 'auth' && args[1] === 'token') {
        tokenCalls += 1
        return { stdout: `${activeToken}\n` }
      }
      throw new Error(`Unexpected gh args: ${args.join(' ')}`)
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null })
    await adapter.getAuthStatus(undefined, true, 'github.com')
    const aliceCred = await adapter.getPrArtifactCredential('github.com', undefined, true)
    expect(tokenCalls).toBe(1)

    // External CLI login switch detected by a live auth check revokes Alice's cached credential query.
    activeUser = 'bob'
    activeToken = 'fake-token-bob'
    const bobAuth = await adapter.getAuthStatus(undefined, true, 'github.com')
    expect(bobAuth.username).toBe('bob')

    // Even with refresh=false, the revoked credential query must probe live and return Bob's credential.
    const bobCred = await adapter.getPrArtifactCredential('github.com', undefined, false)
    expect(bobCred).not.toBe(aliceCred)
    expect(tokenCalls).toBe(2)
  })

  it.each(['revision', 'all'])('preserves usable reports when the %s query fails', async (failedQuery) => {
    const headRefOid = 'a'.repeat(40)
    const report = { number: 1, name: 'verification', body: '# Results', commit_oid: headRefOid }
    let available = [report]
    const { runner } = createMockGh((args) => {
      if (args[0] === 'auth') return { stdout: 'fake-token-alice' }
      return args.some((arg) => arg.endsWith('&commit_oid=all')) === (failedQuery === 'all')
        ? new Error('Could not load reports')
        : { stdout: JSON.stringify([available]) }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null })
    const target = {
      host: 'github.com',
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 28182,
      headRefOid,
      credential: await adapter.getPrArtifactCredential('github.com')
    }

    expect(await adapter.listPrArtifacts(target)).toMatchObject({
      failedQuery,
      reports: [{ number: 1, commitOid: headRefOid }]
    })
    available = []
    await expect(adapter.listPrArtifacts(target)).rejects.toThrow()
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
    expect(calls[0]).toEqual(['run', 'view', '555666', '-R', 'github.com/orgA/repoA', '--job', '777', '--log-failed'])
  })

  it('keeps defaultBranch independent of session targetBranch, normalizes remote prefixes, and keys the result by session and live target', async () => {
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
      const ref = (sid ? sessionTargets.get(sid) : undefined) ?? 'main'
      return parseTargetBranchRef(ref, ref.startsWith('origin/') ? `refs/remotes/${ref}` : null, ['origin'])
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
    const next = await adapter.getWorkspaceStatus('/repo', { sessionId: 's1' })
    expect(next.targetBranch).toBe('hotfix')

    // A fresh read and a reused result must agree on the live branch and target.
    const s1Forced = await adapter.getWorkspaceStatus('/repo', { sessionId: 's1', force: true })
    expect(s1Forced).toMatchObject({
      branch: 'release',
      defaultBranch: 'main',
      targetBranch: 'hotfix',
      isDefaultBranch: false
    })
  })
})

describe('PR review regressions — adapter & inbox contracts', () => {
  it('pins PR diffs to baseRefOid...headRefOid, falls back on CliCommandError, and skips caching mismatched live diffs', async () => {
    const { provider } = createMockVcs()
    const baseOid = '1'.repeat(40)
    const headOid = '2'.repeat(40)
    const liveOid = '3'.repeat(40)
    let compareShouldFail = false
    let compareCalls = 0
    let fallbackDiffCalls = 0

    const { runner, calls } = createMockGh((args) => {
      if (args[0] === 'api' && args[1] === `repos/CherryHQ/cherry-studio/compare/${baseOid}...${headOid}`) {
        compareCalls += 1
        if (compareShouldFail) {
          return new CliCommandError('gh', args, 1, '', 'gh: Not Found (HTTP 404)')
        }
        return { stdout: 'diff --git a/a.ts b/a.ts\n+pinned' }
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: { repository: { pullRequest: { id: 'PR_live', headRefOid: liveOid } } }
          })
        }
      }
      if (args[0] === 'pr' && args[1] === 'diff') {
        fallbackDiffCalls += 1
        return { stdout: 'diff --git a/a.ts b/a.ts\n+live' }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const pinned = await adapter.getRepoPullRequestDiff('CherryHQ', 'cherry-studio', 10, undefined, undefined, false, {
      baseRefOid: baseOid,
      headRefOid: headOid
    })
    expect(pinned).toEqual({ diff: 'diff --git a/a.ts b/a.ts\n+pinned', truncated: false, commitOid: headOid })
    expect(compareCalls).toBe(1)

    // Retargeted baseRefOid produces a distinct cache key and misses compare cache
    compareShouldFail = true
    const altBase = '4'.repeat(40)
    const { runner: fbRunner } = createMockGh((args) => {
      if (args[0] === 'api' && args[1] === `repos/CherryHQ/cherry-studio/compare/${altBase}...${headOid}`) {
        compareCalls += 1
        return new CliCommandError('gh', args, 1, '', 'gh: Not Found (HTTP 404)')
      }
      if (args[0] === 'api' && args.includes('graphql')) {
        return {
          stdout: JSON.stringify({
            data: { repository: { pullRequest: { id: 'PR_live', headRefOid: liveOid } } }
          })
        }
      }
      if (args[0] === 'pr' && args[1] === 'diff') {
        fallbackDiffCalls += 1
        return { stdout: 'diff --git a/a.ts b/a.ts\n+live' }
      }
      return { stdout: '' }
    })
    const fbAdapter = createGhCliGitHubAdapter(fbRunner, { getVcsProvider: () => provider })
    await expect(
      fbAdapter.getRepoPullRequestDiff('CherryHQ', 'cherry-studio', 11, undefined, undefined, false, {
        baseRefOid: altBase,
        headRefOid: headOid,
        pinnedHost: 'github.com'
      })
    ).rejects.toThrow()
    expect(fallbackDiffCalls).toBe(0)
    const fallback1 = await fbAdapter.getRepoPullRequestDiff(
      'CherryHQ',
      'cherry-studio',
      11,
      undefined,
      undefined,
      false,
      { baseRefOid: altBase, headRefOid: headOid }
    )
    expect(fallback1).toEqual({ diff: 'diff --git a/a.ts b/a.ts\n+live', truncated: false, commitOid: liveOid })

    // Because fallback returned liveOid !== headOid, it must NOT be cached under compare:altBase...headOid
    const fallback2 = await fbAdapter.getRepoPullRequestDiff(
      'CherryHQ',
      'cherry-studio',
      11,
      undefined,
      undefined,
      false,
      { baseRefOid: altBase, headRefOid: headOid }
    )
    expect(fallback2.commitOid).toBe(liveOid)
    expect(fallbackDiffCalls).toBe(2)
    expect(calls[0]).toContain(`repos/CherryHQ/cherry-studio/compare/${baseOid}...${headOid}`)
  })

  it('loads a pinned comparison on a non-default enterprise pinnedHost and normalizes cache keys', async () => {
    const { provider } = createMockVcs()
    const baseOid = '1'.repeat(40)
    const headOid = '2'.repeat(40)
    let compareCalls = 0
    const { runner } = createMockGh((args) => {
      if (args[0] === 'api' && args[1] === `repos/CherryHQ/cherry-studio/compare/${baseOid}...${headOid}`) {
        compareCalls += 1
        return { stdout: 'diff --git a/a.ts b/a.ts\n+enterprise' }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const result = await adapter.getRepoPullRequestDiff('CherryHQ', 'cherry-studio', 12, undefined, undefined, false, {
      baseRefOid: baseOid,
      headRefOid: headOid,
      pinnedHost: 'tenant.ghe.com'
    })
    expect(result).toEqual({
      diff: 'diff --git a/a.ts b/a.ts\n+enterprise',
      truncated: false,
      commitOid: headOid
    })
    expect(vi.mocked(runner.runGh).mock.calls).toContainEqual([
      [
        'api',
        `repos/CherryHQ/cherry-studio/compare/${baseOid}...${headOid}`,
        '-H',
        'Accept: application/vnd.github.diff'
      ],
      expect.objectContaining({ host: 'tenant.ghe.com' })
    ])

    // Equivalent unnormalized pinnedHost must hit the same normalized cache entry
    const cached = await adapter.getRepoPullRequestDiff('CherryHQ', 'cherry-studio', 12, undefined, undefined, false, {
      baseRefOid: baseOid,
      headRefOid: headOid,
      pinnedHost: 'https://Tenant.GHE.COM/'
    })
    expect(cached).toEqual(result)
    expect(compareCalls).toBe(1)
  })

  it('rejects invalid pinnedHost or incomplete fixed comparison arguments without calling gh', async () => {
    const { provider } = createMockVcs()
    const baseOid = '1'.repeat(40)
    const headOid = '2'.repeat(40)
    const commitOid = '3'.repeat(40)
    const { runner } = createMockGh(() => ({ stdout: '' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    const invalidCases: Array<{
      commitOid?: string
      revision: { baseRefOid?: string; headRefOid?: string; pinnedHost?: string }
    }> = [
      { revision: { headRefOid: headOid, pinnedHost: 'tenant.ghe.com' } },
      { revision: { baseRefOid: baseOid, pinnedHost: 'tenant.ghe.com' } },
      { commitOid, revision: { baseRefOid: baseOid, headRefOid: headOid, pinnedHost: 'tenant.ghe.com' } },
      { revision: { baseRefOid: baseOid, headRefOid: headOid, pinnedHost: '' } },
      { revision: { baseRefOid: baseOid, headRefOid: headOid, pinnedHost: '   ' } },
      { revision: { baseRefOid: baseOid, headRefOid: headOid, pinnedHost: 'https://' } }
    ]

    for (const testCase of invalidCases) {
      await expect(
        adapter.getRepoPullRequestDiff(
          'CherryHQ',
          'cherry-studio',
          13,
          testCase.commitOid,
          undefined,
          false,
          testCase.revision
        )
      ).rejects.toMatchObject({
        code: PluginErrorCode.INVALID_ARGUMENT,
        message: expect.stringMatching(/Expected a fixed comparison/)
      })
    }
    expect(runner.runGh).not.toHaveBeenCalled()
  })

  it('does not fall back to live pr diff when compare fails on a non-default enterprise pinnedHost', async () => {
    const { provider } = createMockVcs()
    const baseOid = '1'.repeat(40)
    const headOid = '2'.repeat(40)
    let fallbackDiffCalls = 0
    const { runner } = createMockGh((args) => {
      if (args[0] === 'api' && args[1] === `repos/CherryHQ/cherry-studio/compare/${baseOid}...${headOid}`) {
        return new CliCommandError('gh', args, 1, '', 'gh: Not Found (HTTP 404)')
      }
      if (args[0] === 'pr' && args[1] === 'diff') {
        fallbackDiffCalls += 1
        return { stdout: 'diff --git a/a.ts b/a.ts\n+live' }
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    await expect(
      adapter.getRepoPullRequestDiff('CherryHQ', 'cherry-studio', 14, undefined, undefined, false, {
        baseRefOid: baseOid,
        headRefOid: headOid,
        pinnedHost: 'tenant.ghe.com'
      })
    ).rejects.toThrow()
    expect(vi.mocked(runner.runGh).mock.calls).toContainEqual([
      [
        'api',
        `repos/CherryHQ/cherry-studio/compare/${baseOid}...${headOid}`,
        '-H',
        'Accept: application/vnd.github.diff'
      ],
      expect.objectContaining({ host: 'tenant.ghe.com' })
    ])
    expect(fallbackDiffCalls).toBe(0)
  })

  it('submits summary-only review via GraphQL ADD_REVIEW_MUTATION with commitOID when commitId is provided', async () => {
    const { provider } = createMockVcs()
    const headOid = 'e'.repeat(40)
    const { runner, calls, inputs } = createMockGh((args) => {
      if ((getGraphqlField(args, 'query') ?? '').includes('headRefOid')) {
        return {
          stdout: JSON.stringify({ data: { repository: { pullRequest: { id: 'PR_sum', headRefOid: headOid } } } })
        }
      }
      return { stdout: JSON.stringify({ data: { addPullRequestReview: { pullRequestReview: { id: 'PRR_1' } } } }) }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    await adapter.submitRepoReview('CherryHQ', 'cherry-studio', 99, 'APPROVE', 'Ship it', undefined, {
      commitId: headOid
    })

    expect(calls.some((args) => args[0] === 'pr' && args[1] === 'review')).toBe(false)
    expect(calls).toContainEqual(['api', 'graphql', '--input', '-'])
    const sent = JSON.parse(inputs.at(-1) ?? '{}') as { query: string; variables: Record<string, unknown> }
    expect(sent.query).not.toContain('threads')
    expect(sent.variables).toEqual({ id: 'PR_sum', event: 'APPROVE', body: 'Ship it', commitOID: headOid })
  })

  it('clears all adapter caches on server.clearCache() and keeps prNodeCache warm across consecutive setRepoFileViewed toggles', async () => {
    const server = pluginServerFixture()
    const { provider } = createMockVcs()
    let graphqlListCalls = 0
    let nodeLookupCalls = 0
    const { runner, calls } = createMockGh((args) => {
      const queryArg = getGraphqlField(args, 'query') ?? ''
      if (queryArg.includes('author:@me') || args.some((a) => a.startsWith('q='))) {
        graphqlListCalls += 1
        return {
          stdout: JSON.stringify({
            data: { viewer: { login: 'alice', avatarUrl: null }, search: { issueCount: 0, nodes: [] } }
          })
        }
      }
      if (queryArg.includes('headRefOid')) {
        nodeLookupCalls += 1
        return {
          stdout: JSON.stringify({ data: { repository: { pullRequest: { id: 'PR_9', headRefOid: 'a'.repeat(40) } } } })
        }
      }
      if (queryArg.includes('viewerPermission')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                nameWithOwner: 'CherryHQ/cherry-studio',
                pullRequest: {
                  id: 'PR_9',
                  number: 9,
                  title: 'PR 9',
                  body: '',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/CherryHQ/cherry-studio/pull/9',
                  updatedAt: '2026-12-03T00:00:00Z',
                  headRefName: 'feat/9',
                  baseRefName: 'main',
                  additions: 1,
                  deletions: 0,
                  changedFiles: 1,
                  mergeable: 'MERGEABLE',
                  mergeStateStatus: 'CLEAN',
                  reviewDecision: null,
                  author: { login: 'alice', avatarUrl: null },
                  labels: { nodes: [] },
                  reviewRequests: { nodes: [] },
                  commits: { nodes: [] },
                  reviews: { nodes: [] },
                  comments: { nodes: [] },
                  reviewThreads: { nodes: [] },
                  files: { nodes: [] }
                }
              }
            }
          })
        }
      }
      if (args.includes('collaborators')) {
        return { stdout: JSON.stringify([]) }
      }
      if (args.some((a) => a.includes('/labels'))) {
        return { stdout: JSON.stringify([]) }
      }
      return { stdout: JSON.stringify({ data: {} }) }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider, server })
    await adapter.listAccountPullRequests({ filter: 'authored' })
    await adapter.listRepoReviewerCandidates('CherryHQ', 'cherry-studio')
    await adapter.listRepoLabelCandidates('CherryHQ', 'cherry-studio')
    await adapter.setRepoFileViewed('CherryHQ', 'cherry-studio', 9, 'a.ts', true)
    await adapter.setRepoFileViewed('CherryHQ', 'cherry-studio', 9, 'b.ts', true)
    expect(nodeLookupCalls).toBe(1)

    // After marking files viewed, inbox cache is invalidated while server.clearCache() also clears prNodeCache
    await adapter.listAccountPullRequests({ filter: 'authored' })
    expect(graphqlListCalls).toBe(2)

    const prevCallCount = calls.length
    await adapter.listRepoReviewerCandidates('CherryHQ', 'cherry-studio')
    expect(calls.length).toBe(prevCallCount)

    server.clearCache()
    await adapter.listRepoReviewerCandidates('CherryHQ', 'cherry-studio')
    await adapter.setRepoFileViewed('CherryHQ', 'cherry-studio', 9, 'c.ts', true)
    expect(nodeLookupCalls).toBe(2)
    expect(calls.length).toBeGreaterThan(prevCallCount)
  })

  it('refreshes the changed PR and inbox without evicting another PR or issue, and vice versa', async () => {
    let version = 1
    const { runner, calls } = createMockGh((args) => {
      if (args[0] !== 'api') return { stdout: '' }
      const number = Number(getGraphqlField(args, 'number'))
      const item = { number, title: 'version ' + version, url: 'https://github.com/trial/widgets/pull/' + number }
      return {
        stdout: JSON.stringify({
          data: {
            viewer: { login: 'alice' },
            repository: { nameWithOwner: 'trial/widgets', pullRequest: item, issue: item },
            search: { issueCount: 0, nodes: [] }
          }
        })
      }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null })
    const pr = (number: number) => adapter.getRepoPullRequestDetail('trial', 'widgets', number)
    const issue = () => adapter.getRepoIssueDetail('trial', 'widgets', 44)
    const list = () => adapter.listAccountPullRequests({ filter: 'authored' })
    await Promise.all([pr(42), pr(43), issue(), list()])
    await adapter.addRepoComment('Trial', 'Widgets', 42, 'review')
    version++
    const afterComment = calls.length
    expect((await pr(42))?.title).toBe('version 2')
    await list()
    expect(calls.length).toBe(afterComment + 2)
    expect((await pr(43))?.title).toBe('version 1')
    expect((await issue())?.title).toBe('version 1')
    await adapter.addRepoIssueComment('trial', 'widgets', 44, 'update')
    version++
    expect((await issue())?.title).toBe('version 3')
    expect((await pr(42))?.title).toBe('version 2')
  })

  it('reloads both pages and broad lists but keeps other hosts, repositories and resource kinds warm', async () => {
    const settings = { ...DEFAULT_GITHUB_SETTINGS }
    const { runner, calls } = createMockGh(() => ({
      stdout: JSON.stringify({
        data: {
          viewer: { login: 'alice' },
          search: { issueCount: 0, nodes: [] },
          issues: { issueCount: 0, nodes: [] }
        }
      })
    }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null, getSettings: async () => settings })
    const pr = (repo?: string, cursor?: string) =>
      adapter.listAccountPullRequests({ filter: 'authored', repo, cursor, sort: 'updated' })
    const issue = (repo?: string, state: 'OPEN' | 'CLOSED' = 'OPEN') => adapter.listAccountIssues({ repo, state })
    const affected = 'trial/widgets'
    const unrelated = 'trial/tools'
    const pages = () =>
      Promise.all([
        pr(),
        pr(affected),
        pr(affected, 'page2'),
        pr(unrelated),
        issue(),
        issue(affected),
        issue(affected, 'CLOSED'),
        issue(unrelated)
      ])
    await pages()
    expect(calls).toHaveLength(8)
    settings.githubHost = 'git.example.org'
    await pages()
    expect(calls).toHaveLength(16)
    settings.githubHost = 'github.com'
    await adapter.addRepoComment('Trial', 'Widgets', 43, 'new activity')
    const before = calls.length
    await pages()
    expect(calls.length - before).toBe(3)
    expect(calls.slice(before).map((args) => getGraphqlField(args, 'after'))).toContain('page2')
    await adapter.setRepoIssueState('Trial', 'Widgets', 9, 'CLOSED')
    const after = calls.length
    await pages()
    expect(calls.length - after).toBe(3)
    const queries = calls.slice(after).map((args) => getGraphqlField(args, 'q'))
    expect(queries.some((q) => q?.includes('is:open'))).toBe(true)
    expect(queries.some((q) => q?.includes('is:closed'))).toBe(true)
    settings.githubHost = 'git.example.org'
    await pages()
    expect(calls.length - after).toBe(3)
    settings.githubHost = 'github.com'
    await adapter.setReaction('thread-id', 'THUMBS_UP', true)
    const afterNodeMutation = calls.length
    settings.githubHost = 'git.example.org'
    await pages()
    expect(calls).toHaveLength(afterNodeMutation)
  })

  it('supersedes the first read in two views during a write, and keeps a shared read when one leaves', async () => {
    const server = pluginServerFixture()
    const first = Promise.withResolvers<CliRunResult>()
    const next = Promise.withResolvers<CliRunResult>()
    const entered = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let loads = 0
    const runner: GhCliRunner = {
      findGh: async () => '/gh',
      async runGh(args) {
        if (args[0] !== 'api') return { stdout: '', stderr: '' }
        if (++loads === 1) {
          entered.resolve()
          return first.promise
        }
        started.resolve()
        return next.promise
      }
    }
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null, server })
    const read = (signal: AbortSignal) =>
      adapter.getRepoPullRequestDetail('trial', 'widgets', 42, undefined, false, 'github.com', {
        signal,
        changed: vi.fn()
      })
    const result = (title: string) => ({
      stdout: JSON.stringify({
        data: {
          viewer: { login: 'alice' },
          repository: {
            nameWithOwner: 'trial/widgets',
            pullRequest: { number: 42, title, url: 'https://github.com/trial/widgets/pull/42' }
          }
        }
      }),
      stderr: ''
    })
    const a = new AbortController(),
      b = new AbortController(),
      c = new AbortController()
    const both = Promise.all([read(a.signal), read(b.signal)])
    await entered.promise
    await adapter.addRepoComment('trial', 'widgets', 42, 'review')
    await started.promise
    const leaving = read(c.signal)
    c.abort()
    await expect(leaving).rejects.toMatchObject({ name: 'AbortError' })
    next.resolve(result('new'))
    expect((await both).map((item) => item?.title)).toEqual(['new', 'new'])
    first.resolve(result('obsolete'))
    a.abort()
    b.abort()
    expect((await adapter.getRepoPullRequestDetail('trial', 'widgets', 42))?.title).toBe('new')
    expect(loads).toBe(2)
    server.dispose()
  })

  it('retires shared data after a new credential even if the CLI login is unchanged', async () => {
    let token = 'first'
    let loads = 0
    const { runner } = createMockGh((args) => {
      if (args[0] === 'auth') return { stdout: token }
      loads++
      return { stdout: JSON.stringify({ data: { viewer: { login: 'alice' }, search: { issueCount: 0, nodes: [] } } }) }
    })
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null })
    const credential = () => adapter.getPrArtifactCredential('github.com')
    const list = () => adapter.listAccountPullRequests({ filter: 'authored' })
    const login = await credential()
    await list()
    expect(await credential()).toBe(login)
    await list()
    expect(loads).toBe(1)
    token = 'second'
    expect(await credential()).not.toBe(login)
    await list()
    expect(loads).toBe(2)
    token = ''
    await expect(credential()).rejects.toThrow()
    token = 'third'
    await credential()
    await list()
    expect(loads).toBe(3)
  })

  it('invalidates cached PR and issue data when authenticated account switches', async () => {
    const { provider } = createMockVcs()
    let currentUser = 'alice'
    let inboxCalls = 0
    const { runner } = createMockGh((args) => {
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n' }
      if (args[0] === 'auth') return { stdout: `✓ Logged in to github.com account ${currentUser} (keyring)\n` }
      inboxCalls += 1
      return {
        stdout: JSON.stringify({
          data: { viewer: { login: currentUser, avatarUrl: null }, search: { issueCount: 0, nodes: [] } }
        })
      }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    await adapter.getAuthStatus()
    await adapter.listAccountPullRequests({ filter: 'authored' })
    await adapter.listAccountPullRequests({ filter: 'authored' })
    expect(inboxCalls).toBe(1)

    currentUser = 'bob'
    const forcedAuth = await adapter.getAuthStatus(undefined, true)
    expect(forcedAuth.username).toBe('bob')

    await adapter.listAccountPullRequests({ filter: 'authored' })
    expect(inboxCalls).toBe(2)
  })

  it('mutates PR and issue labels via REST endpoints so comma-containing labels work cleanly', async () => {
    const { provider } = createMockVcs()
    const { runner, calls, inputs } = createMockGh(() => ({ stdout: '[]' }))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })

    await adapter.setRepoPullRequestLabel({
      owner: 'CherryHQ',
      repo: 'cherry-studio',
      number: 5,
      label: 'area, core',
      added: true
    })
    expect(calls[0]).toEqual(['api', '-X', 'POST', 'repos/CherryHQ/cherry-studio/issues/5/labels', '--input', '-'])
    expect(JSON.parse(inputs[0] ?? '{}')).toEqual({ labels: ['area, core'] })

    await adapter.toggleRepoIssueLabel('CherryHQ', 'cherry-studio', 6, 'area, core', false)
    expect(calls[1]).toEqual(['api', '-X', 'DELETE', 'repos/CherryHQ/cherry-studio/issues/6/labels/area%2C%20core'])
  })

  it('normalizes nullable submittedAt, paginates >100 check contexts with checksSummary, and separates requestedReviewers', async () => {
    const { provider } = createMockVcs()
    const { runner } = createMockGh((args) => {
      const queryArg = getGraphqlField(args, 'query') ?? ''
      if (args.some((a) => a === 'after=CHK_PAGE_2')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  commits: {
                    nodes: [
                      {
                        commit: {
                          statusCheckRollup: {
                            state: 'FAILURE',
                            contexts: {
                              pageInfo: { hasNextPage: false, endCursor: null },
                              nodes: [
                                {
                                  __typename: 'CheckRun',
                                  name: 'check-101',
                                  status: 'COMPLETED',
                                  conclusion: 'FAILURE',
                                  detailsUrl: null
                                }
                              ]
                            }
                          }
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
      if (queryArg.includes('viewerPermission')) {
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: '1lck' },
              repository: {
                nameWithOwner: 'CherryHQ/cherry-studio',
                pullRequest: {
                  id: 'PR_500',
                  number: 500,
                  title: 'Checks and reviews',
                  body: '',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/CherryHQ/cherry-studio/pull/500',
                  updatedAt: '2026-12-04T00:00:00Z',
                  headRefName: 'feat/checks',
                  baseRefOid: '1'.repeat(40),
                  headRefOid: '2'.repeat(40),
                  headRef: { id: 'REF_1' },
                  isCrossRepository: false,
                  baseRefName: 'main',
                  additions: 1,
                  deletions: 1,
                  changedFiles: 1,
                  mergeable: 'MERGEABLE',
                  mergeStateStatus: 'UNSTABLE',
                  reviewDecision: 'REVIEW_REQUIRED',
                  author: { login: 'alice', avatarUrl: null },
                  labels: { nodes: [] },
                  reviewRequests: {
                    nodes: [{ requestedReviewer: { login: 'bob', avatarUrl: null } }]
                  },
                  reviews: {
                    nodes: [
                      {
                        id: 'REV_PENDING',
                        author: { __typename: 'User', login: 'carol', avatarUrl: null },
                        state: 'PENDING',
                        body: 'Draft review',
                        submittedAt: null
                      }
                    ]
                  },
                  comments: { nodes: [] },
                  reviewThreads: { nodes: [] },
                  files: { nodes: [] },
                  commits: {
                    nodes: [
                      {
                        commit: {
                          statusCheckRollup: {
                            state: 'FAILURE',
                            contexts: {
                              totalCount: 101,
                              pageInfo: { hasNextPage: true, endCursor: 'CHK_PAGE_2' },
                              checkRunCountsByState: [
                                { state: 'SUCCESS', count: 100 },
                                { state: 'FAILURE', count: 1 }
                              ],
                              statusContextCountsByState: [],
                              nodes: Array.from({ length: 100 }, (_, i) => ({
                                __typename: 'CheckRun',
                                name: `check-${i + 1}`,
                                status: 'COMPLETED',
                                conclusion: 'SUCCESS',
                                detailsUrl: null
                              }))
                            }
                          }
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
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const rawDetail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 500)
    const detail = AccountPullRequestDetailSchema.parse(rawDetail)

    expect(detail.baseRefOid).toBe('1'.repeat(40))
    expect(detail.reviews[0]?.submittedAt).toBeUndefined()
    expect(detail.checks).toHaveLength(101)
    expect(detail.checksSummary).toEqual({ state: 'FAILURE', total: 101, passed: 100, failed: 1, pending: 0 })
    expect(detail.requestedReviewers.map((r) => r.login)).toEqual(['bob'])
    expect(detail.reviewers.map((r) => r.login)).toEqual(['bob', 'carol'])
  })

  it('excludes skipped and neutral checks from passed counts in checksSummary', async () => {
    const { provider } = createMockVcs()
    const loadDetail = async (withCountBuckets: boolean) => {
      const contexts: Record<string, unknown> = {
        totalCount: 3,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: null },
          { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SKIPPED', detailsUrl: null },
          { __typename: 'StatusContext', context: 'docs', state: 'NEUTRAL', targetUrl: null }
        ]
      }
      if (withCountBuckets) {
        contexts.checkRunCountsByState = [
          { state: 'SUCCESS', count: 1 },
          { state: 'SKIPPED', count: 1 },
          { state: 'NEUTRAL', count: 1 }
        ]
        contexts.statusContextCountsByState = []
      }
      const { runner } = createMockGh((args) => {
        const queryArg = getGraphqlField(args, 'query') ?? ''
        if (!queryArg.includes('viewerPermission')) return { stdout: '' }
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: '1lck' },
              repository: {
                nameWithOwner: 'CherryHQ/cherry-studio',
                pullRequest: {
                  number: 501,
                  title: 'Check summary',
                  body: '',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/CherryHQ/cherry-studio/pull/501',
                  updatedAt: '2026-12-20T00:00:00Z',
                  headRefName: 'feat/checks',
                  baseRefName: 'main',
                  additions: 1,
                  deletions: 1,
                  changedFiles: 1,
                  mergeable: 'MERGEABLE',
                  mergeStateStatus: 'CLEAN',
                  reviewDecision: 'REVIEW_REQUIRED',
                  author: { login: 'alice', avatarUrl: null },
                  labels: { nodes: [] },
                  reviewRequests: { nodes: [] },
                  reviews: { nodes: [] },
                  comments: { nodes: [] },
                  reviewThreads: { nodes: [] },
                  files: { nodes: [] },
                  commits: {
                    nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS', contexts } } }]
                  }
                }
              }
            }
          })
        }
      })
      const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
      return AccountPullRequestDetailSchema.parse(
        await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 501)
      )
    }

    expect((await loadDetail(true)).checksSummary).toEqual({
      state: 'SUCCESS',
      total: 3,
      passed: 1,
      failed: 0,
      pending: 0
    })
    expect((await loadDetail(false)).checksSummary).toEqual({
      state: 'SUCCESS',
      total: 3,
      passed: 1,
      failed: 0,
      pending: 0
    })
  })

  it('treats 404 missing branch ref as not-deleted while rethrowing 422 protected-branch errors', async () => {
    const oid = 'a'.repeat(40)
    const prInfo = {
      state: 'MERGED',
      headRefName: 'feat/protected',
      headRefOid: oid,
      isCrossRepository: false,
      headRepository: { name: 'cherry-studio' },
      headRepositoryOwner: { login: 'CherryHQ' }
    }

    const { runner: runner404 } = createMockGh((args) => {
      if (args.includes('DELETE')) {
        return new CliCommandError('gh', args, 1, '', 'gh: Reference does not exist (HTTP 404)')
      }
      return { stdout: JSON.stringify({ ref: 'refs/heads/feat/protected', object: { sha: oid } }) }
    })
    await expect(
      deleteMergedPrHeadBranch({
        cli: runner404,
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        prNumber: 80,
        defaultBranch: 'main',
        expectedHeadRefOid: oid,
        prInfo,
        host: 'github.com'
      })
    ).resolves.toBe(false)

    const { runner: runner422 } = createMockGh((args) => {
      if (args.includes('DELETE')) {
        return new CliCommandError('gh', args, 1, '', 'gh: Cannot delete protected branch (HTTP 422)')
      }
      return { stdout: JSON.stringify({ ref: 'refs/heads/feat/protected', object: { sha: oid } }) }
    })
    await expect(
      deleteMergedPrHeadBranch({
        cli: runner422,
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        prNumber: 80,
        defaultBranch: 'main',
        expectedHeadRefOid: oid,
        prInfo,
        host: 'github.com'
      })
    ).rejects.toThrow(/422/)
  })

  it('guards branch deletion on missing defaultBranchRef and handles accepted + cleanupWarning merge outcomes', async () => {
    const { provider } = createMockVcs()
    const headOid = 'd'.repeat(40)

    const { runner: noDefaultRunner, calls: noDefaultCalls } = createMockGh((args) => {
      const queryArg = getGraphqlField(args, 'query') ?? ''
      if (queryArg.includes('defaultBranchRef')) {
        return {
          stdout: JSON.stringify({
            data: {
              repository: {
                defaultBranchRef: null,
                pullRequest: {
                  state: 'OPEN',
                  headRefName: 'main',
                  headRefOid: headOid,
                  isCrossRepository: false,
                  headRepository: { name: 'cherry-studio' },
                  headRepositoryOwner: { login: 'CherryHQ' }
                }
              }
            }
          })
        }
      }
      if (queryArg.includes('autoMergeRequest { enabledAt }')) {
        return new CliCommandError('gh', args, 1, '', 'transient verification failure')
      }
      return { stdout: '' }
    })

    const adapter = createGhCliGitHubAdapter(noDefaultRunner, { getVcsProvider: () => provider })
    const mergeRes = await adapter.mergeRepoPullRequest(
      'CherryHQ',
      'cherry-studio',
      601,
      'squash',
      true,
      'main',
      undefined,
      headOid
    )
    expect(mergeRes).toEqual({
      ok: true,
      status: 'accepted',
      branchDeleted: false,
      cleanupWarning: expect.stringContaining('transient verification failure')
    })
    expect(noDefaultCalls.some((a) => a.includes('DELETE'))).toBe(false)
  })

  it('sorts combined buckets by commentsCount, exposes partialFailures, and does not cache partial inbox responses', async () => {
    const { provider } = createMockVcs()
    const makeNode = (number: number, commentsCount: number) => ({
      id: `PR_${number}`,
      number,
      title: `PR ${number}`,
      url: `https://github.com/CherryHQ/cherry-studio/pull/${number}`,
      state: 'OPEN',
      isDraft: false,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-02T00:00:00Z',
      baseRefName: 'main',
      headRefName: `feat/${number}`,
      additions: 1,
      deletions: 1,
      changedFiles: 1,
      reviewDecision: null,
      mergeable: 'MERGEABLE',
      repository: { nameWithOwner: 'CherryHQ/cherry-studio', name: 'cherry-studio', owner: { login: 'CherryHQ' } },
      author: { login: '1lck', avatarUrl: null },
      labels: { nodes: [] },
      comments: { totalCount: commentsCount },
      reviewRequests: { nodes: [] },
      commits: { nodes: [] }
    })

    let listAttempts = 0
    const { runner } = createMockGh((args) => {
      const qArg = args.find((a) => a.startsWith('q=')) ?? ''
      if (qArg.includes('author:@me')) {
        listAttempts += 1
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: '1lck', avatarUrl: null },
              search: { issueCount: 1, nodes: [makeNode(11, 2)] }
            }
          })
        }
      }
      if (qArg.includes('review-requested:@me')) {
        return {
          stdout: JSON.stringify({
            data: {
              viewer: { login: '1lck', avatarUrl: null },
              search: { issueCount: 1, nodes: [makeNode(12, 15)] }
            }
          })
        }
      }
      if (qArg.includes('mentions:@me')) {
        return new CliCommandError('gh', args, 1, '', 'gh: Bad Gateway (HTTP 502)')
      }
      return {
        stdout: JSON.stringify({
          data: { viewer: { login: '1lck', avatarUrl: null }, search: { issueCount: 0, nodes: [] } }
        })
      }
    })

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider })
    const res1 = await adapter.listAccountPullRequests({ filter: 'all', sort: 'comments' })
    expect(res1.items.map((i) => i.number)).toEqual([12, 11])
    expect(res1.partialFailures).toEqual([{ category: 'mentioned', message: expect.stringContaining('HTTP 502') }])

    // Partial failure response must not be cached
    await adapter.listAccountPullRequests({ filter: 'all', sort: 'comments' })
    expect(listAttempts).toBe(2)
  })

  it('reports the rate limit once when loading or retrying the GitHub repository list', async () => {
    const message = 'API rate limit exceeded for 192.0.2.1. (Authenticated requests get a higher rate limit.)'
    const stderr = `gh: ${message} (HTTP 403)`
    const stdout = JSON.stringify({
      message,
      documentation_url: 'https://docs.github.com/rest/using-the-rest-api/rate-limits-for-the-rest-api'
    })
    const { runner } = createMockGh((args) => new CliCommandError('gh', args, 1, stdout, `${stderr}\n`))
    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => null, reposDir: tmpdir() })

    for (const force of [false, true]) {
      await expect(adapter.listAccountRepos({ limit: 50, force })).rejects.toMatchObject({
        code: PluginErrorCode.INTERNAL,
        message: stderr
      })
    }
  })

  it('lists account repos under reposDir, checks live .git state, filters queries, and reuses cache across queries', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-repos-list-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      let graphqlCalls = 0
      const observedQueries: string[] = []
      const observedCursors: Array<string | undefined> = []
      const observedLimits: Array<string | undefined> = []
      const { runner } = createMockGh((args) => {
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account octocat' }
        if (args[0] === 'api' && args.includes('graphql')) {
          graphqlCalls += 1
          observedQueries.push(getGraphqlField(args, 'query') ?? '')
          observedCursors.push(getGraphqlField(args, 'cursor'))
          observedLimits.push(getGraphqlField(args, 'limit'))
          return {
            stdout: JSON.stringify({
              data: {
                viewer: {
                  login: 'octocat',
                  repositories: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        name: 'cherry-studio',
                        nameWithOwner: 'CherryHQ/cherry-studio',
                        description: 'Desktop AI client',
                        isPrivate: false,
                        isArchived: false,
                        pushedAt: '2026-12-10T00:00:00Z',
                        url: 'https://github.com/CherryHQ/cherry-studio',
                        owner: {
                          login: 'CherryHQ',
                          avatarUrl: 'https://avatars.githubusercontent.com/u/1?s=64'
                        },
                        defaultBranchRef: { name: 'main' }
                      },
                      {
                        name: 'notes',
                        nameWithOwner: 'octocat/notes',
                        description: 'Private scratchpad',
                        isPrivate: true,
                        isArchived: false,
                        pushedAt: '2026-12-09T00:00:00Z',
                        url: 'https://github.com/octocat/notes',
                        owner: { login: 'octocat' },
                        defaultBranchRef: { name: 'main' }
                      },
                      {
                        name: '..',
                        nameWithOwner: 'octocat/..',
                        description: 'Unsafe segment',
                        isPrivate: false,
                        isArchived: false,
                        pushedAt: null,
                        url: 'https://github.com/octocat/..',
                        owner: { login: 'octocat' },
                        defaultBranchRef: null
                      }
                    ]
                  }
                }
              }
            })
          }
        }
        return { stdout: '' }
      })

      const { provider } = createMockVcs()
      const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider, reposDir })
      const cherryGitDir = path.join(reposDir, 'CherryHQ', 'cherry-studio', '.git')
      await mkdir(cherryGitDir, { recursive: true })

      const full = await adapter.listAccountRepos({ limit: 50 })
      expect(graphqlCalls).toBe(1)
      expect(full.viewerLogin).toBe('octocat')
      expect(full.host).toBe('github.com')
      expect(full.reposRoot).toBe(reposDir)
      expect(full.items).toHaveLength(2)
      expect(full.items[0]).toMatchObject({
        owner: 'CherryHQ',
        repo: 'cherry-studio',
        ownerAvatarUrl: 'https://avatars.githubusercontent.com/u/1?s=64',
        localPath: path.join(reposDir, 'CherryHQ', 'cherry-studio'),
        isCloned: true
      })
      expect(full.items[1]).toMatchObject({
        owner: 'octocat',
        repo: 'notes',
        ownerAvatarUrl: null,
        localPath: path.join(reposDir, 'octocat', 'notes'),
        isCloned: false
      })

      // Newly cloned directory is reflected immediately even while the GraphQL response stays cached.
      await mkdir(path.join(reposDir, 'octocat', 'notes', '.git'), { recursive: true })
      const filtered = await adapter.listAccountRepos({ limit: 50, query: 'scratchpad' })
      expect(graphqlCalls).toBe(1)
      expect(filtered.items).toHaveLength(1)
      expect(filtered.items[0]).toMatchObject({
        nameWithOwner: 'octocat/notes',
        isCloned: true
      })

      // Force reload bypasses the cache.
      await adapter.listAccountRepos({ limit: 50, force: true })
      expect(graphqlCalls).toBe(2)

      // Default limit is 50, query omits defaultBranchRef for speed and requests endCursor, and cursor uses -f string flag.
      await adapter.listAccountRepos({ cursor: 'cursor-page-2' })
      expect(graphqlCalls).toBe(3)
      expect(observedLimits[0]).toBe('50')
      expect(observedLimits[2]).toBe('50')
      expect(observedQueries[0]).not.toContain('defaultBranchRef')
      expect(observedQueries[0]).toContain('endCursor')
      expect(observedCursors).toEqual([undefined, undefined, 'cursor-page-2'])
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('serves persisted repo snapshot as stale-while-revalidate across restarts and purges it on logout or account switch', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-repos-swr-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const persistStore = new Map<string, unknown>()
      let currentUser = 'octocat'
      let repoSuffix = 'v1'
      let graphqlCalls = 0

      const { runner } = createMockGh((args) => {
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account ' + currentUser }
        if (args[0] === 'api' && args.includes('graphql')) {
          graphqlCalls += 1
          return {
            stdout: JSON.stringify({
              data: {
                viewer: {
                  login: currentUser,
                  repositories: {
                    pageInfo: { hasNextPage: true, endCursor: `cursor-${repoSuffix}` },
                    nodes: [
                      {
                        name: `app-${repoSuffix}`,
                        nameWithOwner: `${currentUser}/app-${repoSuffix}`,
                        description: 'Cached workspace',
                        isPrivate: false,
                        isArchived: false,
                        pushedAt: '2026-12-10T00:00:00Z',
                        url: `https://github.com/${currentUser}/app-${repoSuffix}`,
                        owner: { login: currentUser, avatarUrl: null }
                      }
                    ]
                  }
                }
              }
            })
          }
        }
        return { stdout: '' }
      })

      const { provider } = createMockVcs()

      // First session populates persistCache and returns fresh result (stale omitted/falsy).
      const session1 = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore)
      })
      const first = await session1.listAccountRepos({})
      expect(graphqlCalls).toBe(1)
      expect(first.stale).toBeFalsy()
      expect(first.endCursor).toBe('cursor-v1')
      expect(persistStore.size).toBe(1)

      // Simulated app restart (empty memoryCache, shared persistCache): returns stale=true with live isCloned without spawning gh.
      await mkdir(path.join(reposDir, 'octocat', 'app-v1', '.git'), { recursive: true })
      const session2 = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore)
      })
      const staleHit = await session2.listAccountRepos({})
      expect(graphqlCalls).toBe(1)
      expect(staleHit.stale).toBe(true)
      expect(staleHit.hasMore).toBe(true)
      expect(staleHit.endCursor).toBe('cursor-v1')
      expect(staleHit.items[0]).toMatchObject({
        nameWithOwner: 'octocat/app-v1',
        isCloned: true
      })

      // Background force refresh fetches fresh data from GitHub and updates persistCache.
      repoSuffix = 'v2'
      const refreshed = await session2.listAccountRepos({ force: true })
      expect(graphqlCalls).toBe(2)
      expect(refreshed.stale).toBeFalsy()
      expect(refreshed.endCursor).toBe('cursor-v2')
      expect(refreshed.items[0]?.nameWithOwner).toBe('octocat/app-v2')

      // Memory cache hit stays fresh without hitting gh again.
      const warm = await session2.listAccountRepos({})
      expect(graphqlCalls).toBe(2)
      expect(warm.stale).toBeFalsy()
      expect(warm.items[0]?.nameWithOwner).toBe('octocat/app-v2')

      // Account switch triggers syncAuthIdentity() -> purges old persisted entries before saving new user's list.
      currentUser = 'bob'
      repoSuffix = 'bob-1'
      const switched = await session2.listAccountRepos({ force: true })
      expect(switched.viewerLogin).toBe('bob')
      expect(switched.items[0]?.nameWithOwner).toBe('bob/app-bob-1')

      // Logout / GH_UNAUTHENTICATED purges persisted cache cleanly so restarting after logout doesn't leak repos.
      const unauthAdapter = createGhCliGitHubAdapter(
        createMockGh(
          () =>
            new CliCommandError('gh', ['api'], 1, '', 'You are not logged into any GitHub hosts. Run gh auth login.')
        ).runner,
        {
          getVcsProvider: () => provider,
          reposDir,
          server: pluginServerFixture(persistStore)
        }
      )
      await expect(unauthAdapter.listAccountRepos({ force: true })).rejects.toMatchObject({
        code: 'GH_UNAUTHENTICATED'
      })
      expect(persistStore.size).toBe(0)

      // GH_NOT_INSTALLED also deletes the persisted entry when present.
      pluginServerFixture(persistStore)
        .cache.namespace('repositories.github.com', { persist: true })
        .set(JSON.stringify(['bob', reposDir, 50]), {
          viewerLogin: 'bob',
          host: 'github.com',
          reposRoot: reposDir,
          items: [],
          hasMore: false,
          endCursor: null
        })
      const missingGhAdapter = createGhCliGitHubAdapter(
        createMockGh(() => new CliBinaryUnavailableError('gh', 'gh missing', 'GH_NOT_INSTALLED')).runner,
        {
          getVcsProvider: () => provider,
          reposDir,
          server: pluginServerFixture(persistStore)
        }
      )
      await expect(missingGhAdapter.listAccountRepos({ force: true })).rejects.toMatchObject({
        code: 'GH_NOT_INSTALLED'
      })
      expect(persistStore.size).toBe(0)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('scopes cloned repo paths by custom GitHub Enterprise host', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-repos-ghe-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const { runner } = createMockGh((args) => {
        if (args[0] === 'auth') return { stdout: 'Logged in to git.corp.example account alice' }
        if (args[0] === 'api' && args.includes('graphql')) {
          return {
            stdout: JSON.stringify({
              data: {
                viewer: {
                  login: 'alice',
                  repositories: {
                    nodes: [
                      {
                        name: 'platform',
                        nameWithOwner: 'corp/platform',
                        description: null,
                        isPrivate: true,
                        isArchived: false,
                        pushedAt: null,
                        url: 'https://git.corp.example/corp/platform',
                        owner: { login: 'corp' },
                        defaultBranchRef: { name: 'main' }
                      }
                    ]
                  }
                }
              }
            })
          }
        }
        return { stdout: '' }
      })

      const { provider } = createMockVcs()
      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        getSettings: async () => ({
          ...DEFAULT_GITHUB_SETTINGS,
          githubHost: 'https://git.corp.example/'
        })
      })
      const list = await adapter.listAccountRepos({})
      expect(list.host).toBe('git.corp.example')
      expect(list.items[0]?.localPath).toBe(path.join(reposDir, 'git.corp.example', 'corp', 'platform'))
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('preflights clones, streams -- --progress updates, and cleans partial dirs on abort or timeout without touching reused dirs', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-stream-clone-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const { provider } = createMockVcs()
      vi.mocked(provider.detectRepository).mockResolvedValue(null)
      const baseMock = createMockGh(() => ({ stdout: '' }))
      const runner: GhCliRunner = {
        ...baseMock.runner,
        runGhStreaming: vi.fn(async (args, opts) => {
          const target = args[3]
          await mkdir(target, { recursive: true })
          await writeFile(path.join(target, 'partial.tmp'), 'partial')
          opts?.onStderrChunk?.('Cloning into partial...\nReceiving objects:  50%\rReceiving objects: 100%, done.\n')
          return { stdout: '', stderr: '' }
        })
      }

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir
      })

      expect(await adapter.preflightCloneRepo('octocat', 'demo')).toEqual({
        status: 'clone',
        targetPath: path.join(reposDir, 'octocat', 'demo')
      })

      const updates: unknown[] = []
      const res = await adapter.cloneRepo('octocat', 'demo', undefined, {
        onProgress: (update) => updates.push(update)
      })
      expect(res).toEqual({ path: path.join(reposDir, 'octocat', 'demo'), reused: false })
      expect(existsSync(res.path)).toBe(true)
      expect((await readdir(path.join(reposDir, 'octocat'))).some((n) => n.startsWith('.cherry-clone'))).toBe(false)
      expect(runner.runGhStreaming).toHaveBeenCalledWith(
        ['repo', 'clone', 'octocat/demo', expect.stringContaining(`${path.sep}.cherry-clone-`), '--', '--progress'],
        expect.objectContaining({ stallTimeoutMs: 90_000 })
      )
      expect(updates.length).toBeGreaterThanOrEqual(2)

      // Matched existing workspace returns ready in preflight and never deletes on abort.
      vi.mocked(provider.detectRepository).mockResolvedValue({
        root: path.join(reposDir, 'octocat', 'demo'),
        commonDir: path.join(reposDir, 'octocat', 'demo', '.git'),
        isLinkedWorktree: false,
        remotes: [{ name: 'origin', url: 'https://github.com/octocat/demo.git' }]
      })
      expect(await adapter.preflightCloneRepo('octocat', 'demo')).toEqual({
        status: 'ready',
        path: path.join(reposDir, 'octocat', 'demo')
      })

      const abortBeforePreflight = new AbortController()
      abortBeforePreflight.abort()
      await expect(adapter.cloneRepo('octocat', 'demo', abortBeforePreflight.signal)).rejects.toMatchObject({
        code: PluginErrorCode.CANCELLED
      })
      expect(existsSync(path.join(reposDir, 'octocat', 'demo'))).toBe(true)

      // Failing or timing-out clone cleans up its staging dir only and propagates error code.
      vi.mocked(provider.detectRepository).mockResolvedValue(null)
      const failRunner: GhCliRunner = {
        ...baseMock.runner,
        runGhStreaming: vi.fn(async (args) => {
          await mkdir(args[3], { recursive: true })
          throw new CliCommandError('gh', args, null, '', 'timed out waiting', { timedOut: true })
        })
      }
      const failAdapter = createGhCliGitHubAdapter(failRunner, {
        getVcsProvider: () => provider,
        reposDir
      })
      await expect(failAdapter.cloneRepo('octocat', 'timed-out')).rejects.toMatchObject({
        code: PluginErrorCode.TIMEOUT
      })
      expect(existsSync(path.join(reposDir, 'octocat', 'timed-out'))).toBe(false)
      expect((await readdir(path.join(reposDir, 'octocat'))).some((n) => n.startsWith('.cherry-clone'))).toBe(false)

      // Conflicting unrelated folder rejects preflight without deletion.
      const conflictDir = path.join(reposDir, 'octocat', 'occupied')
      await mkdir(conflictDir, { recursive: true })
      await expect(failAdapter.preflightCloneRepo('octocat', 'occupied')).rejects.toMatchObject({
        code: PluginErrorCode.CONFLICT
      })
      expect(existsSync(conflictDir)).toBe(true)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('matches insteadOf configuredUrl, enforces canonical checkout root & symlink safety, respects clone locks, and exposes hasMore pagination', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-clone-hardening-'))
    const reposDir = path.join(tempDir, 'repos')
    const outsideDir = path.join(tempDir, 'outside')
    try {
      await mkdir(reposDir, { recursive: true })
      await mkdir(outsideDir, { recursive: true })
      await writeFile(path.join(outsideDir, 'keep.txt'), 'safe\n')

      const { provider } = createMockVcs()
      const { runner } = createMockGh((args) => {
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account octocat' }
        if (args[0] === 'api' && args.includes('graphql')) {
          return {
            stdout: JSON.stringify({
              data: {
                viewer: {
                  login: 'octocat',
                  repositories: {
                    pageInfo: { hasNextPage: true },
                    nodes: [
                      {
                        name: 'demo',
                        nameWithOwner: 'octocat/demo',
                        description: null,
                        isPrivate: false,
                        isArchived: false,
                        pushedAt: '2026-12-10T00:00:00Z',
                        url: 'https://github.com/octocat/demo',
                        owner: { login: 'octocat', avatarUrl: null },
                        defaultBranchRef: { name: 'main' }
                      }
                    ]
                  }
                }
              }
            })
          }
        }
        return { stdout: '' }
      })
      const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider, reposDir })

      // 1. hasMore pagination flag propagates from GraphQL pageInfo.
      const list = await adapter.listAccountRepos({ limit: 1 })
      expect(list.hasMore).toBe(true)

      // 2. configuredUrl allows reuse when insteadOf rewrites remote.url.
      const mirrorDir = path.join(reposDir, 'octocat', 'demo')
      await mkdir(mirrorDir, { recursive: true })
      vi.mocked(provider.detectRepository).mockResolvedValueOnce({
        root: mirrorDir,
        commonDir: path.join(mirrorDir, '.git'),
        isLinkedWorktree: false,
        remotes: [
          {
            name: 'origin',
            url: '/local/mirror/demo.git',
            configuredUrl: 'https://github.com/octocat/demo.git'
          }
        ]
      })
      expect(await adapter.preflightCloneRepo('octocat', 'demo')).toEqual({ status: 'ready', path: mirrorDir })

      // 3. Subdirectory inside an enclosing Git repo is rejected as CONFLICT instead of reused.
      vi.mocked(provider.detectRepository).mockResolvedValueOnce({
        root: path.join(reposDir, 'octocat'),
        commonDir: path.join(reposDir, 'octocat', '.git'),
        isLinkedWorktree: false,
        remotes: [{ name: 'origin', url: 'https://github.com/octocat/demo.git' }]
      })
      await expect(adapter.preflightCloneRepo('octocat', 'demo')).rejects.toMatchObject({
        code: PluginErrorCode.CONFLICT
      })

      // 4. Symlinked owner dir inside reposDir is rejected cleanly without touching outsideDir.
      await symlink(outsideDir, path.join(reposDir, 'symlink-org'))
      await expect(adapter.cloneRepo('symlink-org', 'secret')).rejects.toMatchObject({
        code: PluginErrorCode.INVALID_ARGUMENT
      })
      expect(existsSync(path.join(outsideDir, 'keep.txt'))).toBe(true)
      expect(existsSync(path.join(outsideDir, 'secret'))).toBe(false)

      // 5. Cross-writer .cherry-clone.lock prevents racing clone without deleting targetDir.
      const lockTarget = path.join(reposDir, 'octocat', 'locked')
      const lockPath = path.join(path.dirname(lockTarget), `.${path.basename(lockTarget)}.cherry-clone.lock`)
      const lockHandle = await open(lockPath, 'wx')
      try {
        await lockHandle.writeFile(JSON.stringify({ pid: process.pid, token: 'vcs-peer' }), 'utf8')
        await lockHandle.close()
        await expect(adapter.cloneRepo('octocat', 'locked')).rejects.toMatchObject({
          code: PluginErrorCode.CONFLICT
        })
      } finally {
        await rm(lockPath, { force: true })
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  describe.each(['inbox', 'detail'])('PR %s cache', (view) => {
    it.each(['forced', 'ordinary'])('shares a concurrent refresh when the %s read starts first', async (first) => {
      const response = (title: string) => {
        const pr = { number: 9, title, repository: { name: 'cherry-studio', owner: { login: 'CherryHQ' } } }
        const data = view === 'inbox' ? { search: { nodes: [pr] } } : { repository: { pullRequest: pr } }
        return { stdout: JSON.stringify({ data }), stderr: '' }
      }
      const fresh = Promise.withResolvers<ReturnType<typeof response>>()
      const runGh = vi.fn<GhCliRunner['runGh']>().mockReturnValue(fresh.promise)
      const { provider } = createMockVcs()
      const adapter = createGhCliGitHubAdapter({ findGh: async () => 'gh', runGh }, { getVcsProvider: () => provider })
      const readTitle = async (force = false) =>
        view === 'inbox'
          ? (await adapter.listAccountPullRequests({ filter: 'authored', force })).items[0]?.title
          : (await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 9, undefined, force))?.title
      const firstRead = readTitle(first === 'forced')
      await vi.waitFor(() => expect(runGh).toHaveBeenCalledTimes(1))
      const secondRead = readTitle(first !== 'forced')
      fresh.resolve(response('Refreshed PR'))
      expect(await Promise.all([firstRead, secondRead])).toEqual(['Refreshed PR', 'Refreshed PR'])
      expect(await readTitle()).toBe('Refreshed PR')
      expect(runGh).toHaveBeenCalledOnce()
    })
  })

  it('fences pre-mutation and stale in-flight reads across setRepoFileViewed and forced PR detail reloads', async () => {
    const server = pluginServerFixture()
    const { provider } = createMockVcs()

    let resolveStaleDetail!: (res: { stdout: string; stderr: string }) => void
    let resolveStaleInbox!: (res: { stdout: string; stderr: string }) => void
    let resolveSlowDetail10!: (res: { stdout: string; stderr: string }) => void
    let detail9Calls = 0
    let detail10Calls = 0
    let inboxCalls = 0

    const makeDetailPayload = (number: number, title: string, viewerViewedState: string) =>
      JSON.stringify({
        data: {
          viewer: { login: 'alice' },
          repository: {
            nameWithOwner: 'CherryHQ/cherry-studio',
            viewerPermission: 'WRITE',
            pullRequest: {
              id: `PR_${number}`,
              number,
              title,
              body: '',
              state: 'OPEN',
              isDraft: false,
              url: `https://github.com/CherryHQ/cherry-studio/pull/${number}`,
              updatedAt: '2026-12-03T00:00:00Z',
              headRefName: `feat/${number}`,
              baseRefName: 'main',
              baseRefOid: '1'.repeat(40),
              headRefOid: '2'.repeat(40),
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              reviewDecision: null,
              author: { login: 'alice', avatarUrl: null },
              labels: { nodes: [] },
              reviewRequests: { nodes: [] },
              commits: { nodes: [] },
              commitList: { nodes: [] },
              reviews: { nodes: [] },
              comments: { nodes: [] },
              reviewThreads: { nodes: [] },
              files: {
                nodes: [
                  {
                    path: 'a.ts',
                    additions: 1,
                    deletions: 0,
                    changeType: 'MODIFIED',
                    viewerViewedState
                  }
                ]
              }
            }
          }
        }
      })

    const makeInboxPayload = (title: string) =>
      JSON.stringify({
        data: {
          viewer: { login: 'alice', avatarUrl: null },
          search: {
            issueCount: 1,
            nodes: [
              {
                id: 'PR_9',
                number: 9,
                title,
                url: 'https://github.com/CherryHQ/cherry-studio/pull/9',
                state: 'OPEN',
                isDraft: false,
                createdAt: '2026-12-01T00:00:00Z',
                updatedAt: '2026-12-02T00:00:00Z',
                baseRefName: 'main',
                headRefName: 'feat/9',
                additions: 1,
                deletions: 0,
                changedFiles: 1,
                reviewDecision: null,
                mergeable: 'MERGEABLE',
                repository: {
                  nameWithOwner: 'CherryHQ/cherry-studio',
                  name: 'cherry-studio',
                  owner: { login: 'CherryHQ' }
                },
                author: { login: 'alice', avatarUrl: null },
                labels: { nodes: [] },
                comments: { totalCount: 0 },
                reviewRequests: { nodes: [] },
                commits: { nodes: [] }
              }
            ]
          }
        }
      })

    const slowRunner: GhCliRunner = {
      findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
      runGh: vi.fn(async (args) => {
        const queryArg = getGraphqlField(args, 'query') ?? ''
        if (args.some((a) => a.startsWith('q='))) {
          inboxCalls += 1
          if (inboxCalls === 1) {
            return new Promise<{ stdout: string; stderr: string }>((resolve) => {
              resolveStaleInbox = resolve
            })
          }
          return { stdout: makeInboxPayload('Fresh Inbox PR 9'), stderr: '' }
        }
        if (queryArg.includes('viewerPermission')) {
          const num = getGraphqlField(args, 'number')
          if (num === '9') {
            detail9Calls += 1
            if (detail9Calls === 1) {
              return new Promise<{ stdout: string; stderr: string }>((resolve) => {
                resolveStaleDetail = resolve
              })
            }
            return { stdout: makeDetailPayload(9, 'PR 9', 'VIEWED'), stderr: '' }
          }
          if (num === '10') {
            detail10Calls += 1
            if (detail10Calls === 1) {
              return new Promise<{ stdout: string; stderr: string }>((resolve) => {
                resolveSlowDetail10 = resolve
              })
            }
            return { stdout: makeDetailPayload(10, 'Fresh PR 10', 'UNVIEWED'), stderr: '' }
          }
        }
        if (queryArg.includes('headRefOid')) {
          return {
            stdout: JSON.stringify({
              data: { repository: { pullRequest: { id: 'PR_9', headRefOid: '2'.repeat(40) } } }
            }),
            stderr: ''
          }
        }
        return { stdout: JSON.stringify({ data: {} }), stderr: '' }
      })
    }

    const adapter = createGhCliGitHubAdapter(slowRunner, { getVcsProvider: () => provider, server })

    const staleDetailPromise = expect(
      adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 9)
    ).rejects.toThrow()
    const staleInboxPromise = expect(adapter.listAccountPullRequests({ filter: 'authored' })).rejects.toThrow()
    await vi.waitFor(() => {
      expect(detail9Calls).toBe(1)
      expect(inboxCalls).toBe(1)
    })

    await adapter.setRepoFileViewed('CherryHQ', 'cherry-studio', 9, 'a.ts', true)

    // Non-forced detail read after setRepoFileViewed must not rejoin the pre-mutation flight.
    const freshDetailPromise = adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 9)
    await vi.waitFor(() => expect(detail9Calls).toBe(2), { timeout: 1000 })
    const freshDetail = await freshDetailPromise
    expect(freshDetail?.files[0]?.viewerViewedState).toBe('VIEWED')

    resolveStaleDetail({ stdout: makeDetailPayload(9, 'PR 9', 'UNVIEWED'), stderr: '' })
    resolveStaleInbox({ stdout: makeInboxPayload('Stale Inbox PR 9'), stderr: '' })
    await staleDetailPromise
    await staleInboxPromise

    const cachedDetail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 9)
    expect(detail9Calls).toBe(2)
    expect(cachedDetail?.files[0]?.viewerViewedState).toBe('VIEWED')

    const freshInbox = await adapter.listAccountPullRequests({ filter: 'authored' })
    expect(inboxCalls).toBe(2)
    expect(freshInbox.items[0]?.title).toBe('Fresh Inbox PR 9')

    // Older in-flight detail read must not overwrite a faster forced reload.
    const slowDetail10Promise = expect(
      adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 10)
    ).rejects.toThrow()
    await vi.waitFor(() => expect(detail10Calls).toBe(1))
    adapter.invalidatePullRequest({ host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio', number: 10 })
    const forcedDetail10 = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 10, undefined, true)
    expect(detail10Calls).toBe(2)
    expect(forcedDetail10?.title).toBe('Fresh PR 10')

    resolveSlowDetail10({ stdout: makeDetailPayload(10, 'Stale PR 10', 'UNVIEWED'), stderr: '' })
    await slowDetail10Promise

    const cachedDetail10 = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 10)
    expect(detail10Calls).toBe(2)
    expect(cachedDetail10?.title).toBe('Fresh PR 10')
  })

  it('retains memory cache entries after account switch across repos, PR inbox, PR detail, and issues', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-switch-cache-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const persistStore = new Map<string, unknown>()
      const { provider } = createMockVcs()

      let currentUser = 'alice'
      let repoCalls = 0
      let prInboxCalls = 0
      let prDetailCalls = 0
      let issueCalls = 0

      const { runner } = createMockGh((args) => {
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account ' + currentUser }
        const queryArg = getGraphqlField(args, 'query') ?? ''
        if (queryArg.includes('repositories(first: $limit')) {
          repoCalls += 1
          return {
            stdout: JSON.stringify({
              data: {
                viewer: {
                  login: currentUser,
                  repositories: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        name: `${currentUser}-app`,
                        nameWithOwner: `${currentUser}/${currentUser}-app`,
                        description: `${currentUser} repo`,
                        isPrivate: false,
                        isArchived: false,
                        pushedAt: '2026-12-10T00:00:00Z',
                        url: `https://github.com/${currentUser}/${currentUser}-app`,
                        owner: { login: currentUser, avatarUrl: null }
                      }
                    ]
                  }
                }
              }
            })
          }
        }
        if (queryArg.includes('issues: search')) {
          issueCalls += 1
          return {
            stdout: JSON.stringify({
              data: {
                viewer: { login: currentUser, avatarUrl: null, repositories: { nodes: [] } },
                issues: {
                  issueCount: 1,
                  nodes: [
                    {
                      id: `I_${currentUser}`,
                      number: 42,
                      title: `Issue for ${currentUser}`,
                      url: 'https://github.com/CherryHQ/cherry-studio/issues/42',
                      state: 'OPEN',
                      stateReason: null,
                      createdAt: '2026-12-01T00:00:00Z',
                      updatedAt: '2026-12-02T00:00:00Z',
                      repository: {
                        nameWithOwner: 'CherryHQ/cherry-studio',
                        name: 'cherry-studio',
                        owner: { login: 'CherryHQ' }
                      },
                      author: { login: currentUser, avatarUrl: null },
                      assignees: { nodes: [] },
                      labels: { nodes: [] },
                      comments: { totalCount: 0 }
                    }
                  ]
                }
              }
            })
          }
        }
        if (queryArg.includes('viewerPermission')) {
          prDetailCalls += 1
          return {
            stdout: JSON.stringify({
              data: {
                viewer: { login: currentUser },
                repository: {
                  nameWithOwner: 'CherryHQ/cherry-studio',
                  viewerPermission: 'WRITE',
                  pullRequest: {
                    id: `PR_11_${currentUser}`,
                    number: 11,
                    title: `PR 11 for ${currentUser}`,
                    body: '',
                    state: 'OPEN',
                    isDraft: false,
                    url: 'https://github.com/CherryHQ/cherry-studio/pull/11',
                    updatedAt: '2026-12-03T00:00:00Z',
                    headRefName: 'feat/11',
                    baseRefName: 'main',
                    baseRefOid: '1'.repeat(40),
                    headRefOid: '2'.repeat(40),
                    additions: 1,
                    deletions: 0,
                    changedFiles: 1,
                    mergeable: 'MERGEABLE',
                    mergeStateStatus: 'CLEAN',
                    reviewDecision: null,
                    author: { login: currentUser, avatarUrl: null },
                    labels: { nodes: [] },
                    reviewRequests: { nodes: [] },
                    commits: { nodes: [] },
                    commitList: { nodes: [] },
                    reviews: { nodes: [] },
                    comments: { nodes: [] },
                    reviewThreads: { nodes: [] },
                    files: { nodes: [] }
                  }
                }
              }
            })
          }
        }
        if (args.some((a) => a.startsWith('q='))) {
          prInboxCalls += 1
          return {
            stdout: JSON.stringify({
              data: {
                viewer: { login: currentUser, avatarUrl: null },
                search: {
                  issueCount: 1,
                  nodes: [
                    {
                      id: `PR_11_${currentUser}`,
                      number: 11,
                      title: `Inbox PR for ${currentUser}`,
                      url: 'https://github.com/CherryHQ/cherry-studio/pull/11',
                      state: 'OPEN',
                      isDraft: false,
                      createdAt: '2026-12-01T00:00:00Z',
                      updatedAt: '2026-12-02T00:00:00Z',
                      baseRefName: 'main',
                      headRefName: 'feat/11',
                      additions: 1,
                      deletions: 0,
                      changedFiles: 1,
                      reviewDecision: null,
                      mergeable: 'MERGEABLE',
                      repository: {
                        nameWithOwner: 'CherryHQ/cherry-studio',
                        name: 'cherry-studio',
                        owner: { login: 'CherryHQ' }
                      },
                      author: { login: currentUser, avatarUrl: null },
                      labels: { nodes: [] },
                      comments: { totalCount: 0 },
                      reviewRequests: { nodes: [] },
                      commits: { nodes: [] }
                    }
                  ]
                }
              }
            })
          }
        }
        return { stdout: JSON.stringify({ data: {} }) }
      })

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore)
      })

      // Warm caches as alice.
      await adapter.listAccountRepos({})
      await adapter.listAccountPullRequests({ filter: 'authored' })
      await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 11)
      await adapter.listAccountIssues({})
      expect([repoCalls, prInboxCalls, prDetailCalls, issueCalls]).toEqual([1, 1, 1, 1])

      // Switch to bob via forced refreshes and confirm each namespace retains bob's fresh memory entry.
      currentUser = 'bob'
      const bobRepos = await adapter.listAccountRepos({ force: true })
      expect(bobRepos.viewerLogin).toBe('bob')
      expect(bobRepos.stale).toBeFalsy()
      const bobReposWarm = await adapter.listAccountRepos({})
      expect(repoCalls).toBe(2)
      expect(bobReposWarm.stale).toBeFalsy()
      expect(bobReposWarm.items[0]?.nameWithOwner).toBe('bob/bob-app')

      // The host revalidates the active account before every page read.
      currentUser = 'carol'
      await adapter.getAuthStatus(undefined, true)
      const carolInbox = await adapter.listAccountPullRequests({ filter: 'authored', force: true })
      expect(carolInbox.items[0]?.title).toBe('Inbox PR for carol')
      const carolInboxWarm = await adapter.listAccountPullRequests({ filter: 'authored' })
      expect(prInboxCalls).toBe(2)
      expect(carolInboxWarm.items[0]?.title).toBe('Inbox PR for carol')

      currentUser = 'dave'
      await adapter.getAuthStatus(undefined, true)
      const daveDetail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 11, undefined, true)
      expect(daveDetail?.title).toBe('PR 11 for dave')
      const daveDetailWarm = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 11)
      expect(prDetailCalls).toBe(2)
      expect(daveDetailWarm?.title).toBe('PR 11 for dave')

      currentUser = 'erin'
      await adapter.getAuthStatus(undefined, true)
      const erinIssues = await adapter.listAccountIssues({ force: true })
      expect(erinIssues.items[0]?.title).toBe('Issue for erin')
      const erinIssuesWarm = await adapter.listAccountIssues({})
      expect(issueCalls).toBe(2)
      expect(erinIssuesWarm.items[0]?.title).toBe('Issue for erin')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('fences stale in-flight repo list writes, auth-error purges, and cold-start logout races', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-repo-race-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const { provider } = createMockVcs()

      const makeRepoPayload = (user: string, repoName: string) =>
        JSON.stringify({
          data: {
            viewer: {
              login: user,
              repositories: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    name: repoName,
                    nameWithOwner: `${user}/${repoName}`,
                    description: null,
                    isPrivate: false,
                    isArchived: false,
                    pushedAt: '2026-12-10T00:00:00Z',
                    url: `https://github.com/${user}/${repoName}`,
                    owner: { login: user, avatarUrl: null }
                  }
                ]
              }
            }
          }
        })

      // 1. Stale forced reload must not overwrite persistCache after a faster forced reload completes.
      const persistStore1 = new Map<string, unknown>()
      let calls1 = 0
      let resolveSlow1!: (res: { stdout: string; stderr: string }) => void
      const runner1: GhCliRunner = {
        findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
        runGh: vi.fn(async (args) => {
          if (args[0] === '--version') return { stdout: 'gh version 2', stderr: '' }
          if (args[0] === 'auth') return { stdout: 'Logged in to github.com account alice', stderr: '' }
          calls1 += 1
          if (calls1 === 1) {
            return new Promise<{ stdout: string; stderr: string }>((resolve) => {
              resolveSlow1 = resolve
            })
          }
          return { stdout: makeRepoPayload('alice', 'new-repo'), stderr: '' }
        })
      }
      const firstActivation = pluginServerFixture(persistStore1)
      const adapter1 = createGhCliGitHubAdapter(runner1, {
        getVcsProvider: () => provider,
        reposDir,
        server: firstActivation
      })

      const slow1 = expect(adapter1.listAccountRepos({ force: true })).rejects.toThrow()
      await vi.waitFor(() => expect(calls1).toBe(1))
      firstActivation.clearCache()
      const fast1 = await adapter1.listAccountRepos({ force: true })
      expect(fast1.items[0]?.nameWithOwner).toBe('alice/new-repo')

      resolveSlow1({ stdout: makeRepoPayload('alice', 'old-repo'), stderr: '' })
      await slow1

      const restarted1 = createGhCliGitHubAdapter(runner1, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore1)
      })
      const persisted1 = await restarted1.listAccountRepos({})
      expect(calls1).toBe(2)
      expect(persisted1.stale).toBe(true)
      expect(persisted1.items[0]?.nameWithOwner).toBe('alice/new-repo')

      // 2. Stale GH_UNAUTHENTICATED failure must not purge a newer account's memory or persistCache.
      const persistStore2 = new Map<string, unknown>()
      let calls2 = 0
      let rejectSlow2!: (err: Error) => void
      const runner2: GhCliRunner = {
        findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
        runGh: vi.fn(async (args) => {
          if (args[0] === '--version') return { stdout: 'gh version 2', stderr: '' }
          if (args[0] === 'auth')
            return { stdout: 'Logged in to github.com account ' + (calls2 ? 'bob' : 'alice'), stderr: '' }
          calls2 += 1
          if (calls2 === 1) {
            return new Promise<{ stdout: string; stderr: string }>((_resolve, reject) => {
              rejectSlow2 = reject
            })
          }
          if (args.includes('graphql')) {
            return { stdout: makeRepoPayload('bob', 'bob-repo'), stderr: '' }
          }
          return { stdout: '', stderr: '' }
        })
      }
      const adapter2 = createGhCliGitHubAdapter(runner2, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore2)
      })

      const slow2 = expect(adapter2.listAccountRepos({ force: true })).rejects.toThrow()
      await vi.waitFor(() => expect(calls2).toBe(1))
      const fast2 = await adapter2.listAccountRepos({ force: true })
      expect(fast2.items[0]?.nameWithOwner).toBe('bob/bob-repo')

      rejectSlow2(new CliCommandError('gh', ['api'], 1, '', 'You are not logged into any GitHub hosts.'))
      await slow2

      const warm2 = await adapter2.listAccountRepos({})
      expect(calls2).toBe(2)
      expect(warm2.stale).toBeFalsy()
      expect(warm2.items[0]?.nameWithOwner).toBe('bob/bob-repo')
      expect(persistStore2.size).toBe(1)

      // 3. Cold-start logout via getAuthStatus must fence an already in-flight repo list read.
      const persistStore3 = new Map<string, unknown>()
      let repoCalls3 = 0
      let signedIn: string | null = 'alice'
      let resolveSlow3!: (res: { stdout: string; stderr: string }) => void
      const runner3: GhCliRunner = {
        findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
        runGh: vi.fn(async (args) => {
          if (args[0] === '--version') return { stdout: 'gh version 2.65.0', stderr: '' }
          if (args[0] === 'auth' && args[1] === 'status') {
            if (signedIn) return { stdout: 'Logged in to github.com account ' + signedIn, stderr: '' }
            throw new CliCommandError('gh', args, 1, '', 'You are not logged into any GitHub hosts.')
          }
          repoCalls3 += 1
          if (repoCalls3 === 1) {
            return new Promise<{ stdout: string; stderr: string }>((resolve) => {
              resolveSlow3 = resolve
            })
          }
          return { stdout: makeRepoPayload('carol', 'carol-repo'), stderr: '' }
        })
      }
      const adapter3 = createGhCliGitHubAdapter(runner3, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore3)
      })

      const slow3 = expect(adapter3.listAccountRepos({})).rejects.toThrow()
      await vi.waitFor(() => expect(repoCalls3).toBe(1))
      signedIn = null
      const auth = await adapter3.getAuthStatus(undefined, true)
      expect(auth.authenticated).toBe(false)

      resolveSlow3({ stdout: makeRepoPayload('alice', 'leaked-repo'), stderr: '' })
      await slow3

      expect(persistStore3.size).toBe(0)
      signedIn = 'carol'
      const afterLogout = await adapter3.listAccountRepos({ force: true })
      expect(repoCalls3).toBe(2)
      expect(afterLogout.items[0]?.nameWithOwner).toBe('carol/carol-repo')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('fences stale PR detail responses from reverting auth identity or wiping newer entries', async () => {
    const server = pluginServerFixture()
    const { provider } = createMockVcs()

    let detailCalls = 0
    let resolveSlowDetail!: (res: { stdout: string; stderr: string }) => void

    const makeDetailPayload = (viewerLogin: string, title: string) =>
      JSON.stringify({
        data: {
          viewer: { login: viewerLogin },
          repository: {
            nameWithOwner: 'CherryHQ/cherry-studio',
            viewerPermission: 'WRITE',
            pullRequest: {
              id: `PR_19_${viewerLogin}`,
              number: 19,
              title,
              body: '',
              state: 'OPEN',
              isDraft: false,
              url: 'https://github.com/CherryHQ/cherry-studio/pull/19',
              updatedAt: '2026-12-03T00:00:00Z',
              headRefName: 'feat/19',
              baseRefName: 'main',
              baseRefOid: '1'.repeat(40),
              headRefOid: '2'.repeat(40),
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              reviewDecision: null,
              author: { login: viewerLogin, avatarUrl: null },
              labels: { nodes: [] },
              reviewRequests: { nodes: [] },
              commits: { nodes: [] },
              commitList: { nodes: [] },
              reviews: { nodes: [] },
              comments: { nodes: [] },
              reviewThreads: { nodes: [] },
              files: { nodes: [] }
            }
          }
        }
      })

    const runner: GhCliRunner = {
      findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
      runGh: vi.fn(async () => {
        detailCalls += 1
        if (detailCalls === 1) {
          return new Promise<{ stdout: string; stderr: string }>((resolve) => {
            resolveSlowDetail = resolve
          })
        }
        return { stdout: makeDetailPayload('bob', 'Fresh Bob PR 19'), stderr: '' }
      })
    }

    const adapter = createGhCliGitHubAdapter(runner, { getVcsProvider: () => provider, server })

    const slowDetail = expect(adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 19)).rejects.toThrow()
    await vi.waitFor(() => expect(detailCalls).toBe(1))

    adapter.invalidatePullRequest({ host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio', number: 19 })
    const freshDetail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 19, undefined, true)
    expect(freshDetail?.title).toBe('Fresh Bob PR 19')

    resolveSlowDetail({ stdout: makeDetailPayload('alice', 'Stale Alice PR 19'), stderr: '' })
    await slowDetail

    const warmDetail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 19)
    expect(detailCalls).toBe(2)
    expect(warmDetail?.title).toBe('Fresh Bob PR 19')
  })

  it('invalidates previous account memory and persisted repos when PR detail check pagination fails after account switch', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-pr-checks-fail-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const persistStore = new Map<string, unknown>()
      const { provider } = createMockVcs()

      let currentUser = 'bob'
      let repoCalls = 0
      let detailCalls = 0

      const { runner } = createMockGh((args) => {
        if (args[0] === 'auth') return { stdout: 'Logged in to github.com account ' + currentUser }
        const queryArg = getGraphqlField(args, 'query') ?? ''
        if (queryArg.includes('repositories(first: $limit')) {
          repoCalls += 1
          return {
            stdout: JSON.stringify({
              data: {
                viewer: {
                  login: currentUser,
                  repositories: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        name: `${currentUser}-app`,
                        nameWithOwner: `${currentUser}/${currentUser}-app`,
                        description: null,
                        isPrivate: false,
                        isArchived: false,
                        pushedAt: '2026-12-10T00:00:00Z',
                        url: `https://github.com/${currentUser}/${currentUser}-app`,
                        owner: { login: currentUser, avatarUrl: null }
                      }
                    ]
                  }
                }
              }
            })
          }
        }
        if (args.includes('after=CHK_PAGE_2')) {
          throw new CliCommandError('gh', args, 1, '', 'GraphQL: check pagination unavailable')
        }
        if (queryArg.includes('viewerPermission')) {
          detailCalls += 1
          return {
            stdout: JSON.stringify({
              data: {
                viewer: { login: currentUser },
                repository: {
                  nameWithOwner: 'CherryHQ/cherry-studio',
                  viewerPermission: 'WRITE',
                  pullRequest: {
                    id: `PR_21_${currentUser}`,
                    number: 21,
                    title: `PR 21 for ${currentUser}`,
                    body: '',
                    state: 'OPEN',
                    isDraft: false,
                    url: 'https://github.com/CherryHQ/cherry-studio/pull/21',
                    updatedAt: '2026-12-03T00:00:00Z',
                    headRefName: 'feat/21',
                    baseRefName: 'main',
                    baseRefOid: '1'.repeat(40),
                    headRefOid: '2'.repeat(40),
                    additions: 1,
                    deletions: 0,
                    changedFiles: 1,
                    mergeable: 'MERGEABLE',
                    mergeStateStatus: 'CLEAN',
                    reviewDecision: null,
                    author: { login: currentUser, avatarUrl: null },
                    labels: { nodes: [] },
                    reviewRequests: { nodes: [] },
                    commits: {
                      nodes: [
                        {
                          commit: {
                            statusCheckRollup: {
                              state: 'PENDING',
                              contexts: {
                                totalCount: 101,
                                pageInfo: { hasNextPage: true, endCursor: 'CHK_PAGE_2' },
                                nodes: []
                              }
                            }
                          }
                        }
                      ]
                    },
                    commitList: { nodes: [] },
                    reviews: { nodes: [] },
                    comments: { nodes: [] },
                    reviewThreads: { nodes: [] },
                    files: { nodes: [] }
                  }
                }
              }
            })
          }
        }
        return { stdout: JSON.stringify({ data: {} }) }
      })

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore)
      })

      // Warm Bob's repo list in memory and persistence.
      const bobRepos = await adapter.listAccountRepos({})
      expect(bobRepos.viewerLogin).toBe('bob')
      expect(bobRepos.items[0]?.nameWithOwner).toBe('bob/bob-app')
      expect(repoCalls).toBe(1)
      expect(persistStore.size).toBe(1)

      // Switch account to Alice; PR detail observes Alice on page 1 then fails on checks page 2.
      currentUser = 'alice'
      await expect(adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 21)).rejects.toThrow()
      expect(detailCalls).toBe(1)

      // Bob's persisted and in-memory repo snapshots must already be purged.
      expect(persistStore.size).toBe(0)
      const afterSwitch = await adapter.listAccountRepos({})
      expect(repoCalls).toBe(2)
      expect(afterSwitch.viewerLogin).toBe('alice')
      expect(afterSwitch.stale).toBeFalsy()
      expect(afterSwitch.items[0]?.nameWithOwner).toBe('alice/alice-app')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('fences delayed cold-start PR detail check pagination against an intervening repo refresh for another account', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-cold-pr-race-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const persistStore = new Map<string, unknown>()
      const { provider } = createMockVcs()

      let currentUser = 'alice'
      let repoCalls = 0
      let detailCalls = 0
      let page2Requested = false
      let resolveCheckPage2!: (res: { stdout: string; stderr: string }) => void
      let nodeQueryCalls = 0
      const viewedMutations: string[] = []

      const makeDetailPage1 = (viewerLogin: string, hasMoreChecks: boolean) =>
        JSON.stringify({
          data: {
            viewer: { login: viewerLogin },
            repository: {
              nameWithOwner: 'CherryHQ/cherry-studio',
              viewerPermission: 'WRITE',
              pullRequest: {
                id: `PR_22_${viewerLogin}`,
                number: 22,
                title: `PR 22 for ${viewerLogin}`,
                body: '',
                state: 'OPEN',
                isDraft: false,
                url: 'https://github.com/CherryHQ/cherry-studio/pull/22',
                updatedAt: '2026-12-03T00:00:00Z',
                headRefName: 'feat/22',
                baseRefName: 'main',
                baseRefOid: '1'.repeat(40),
                headRefOid: '2'.repeat(40),
                additions: 1,
                deletions: 0,
                changedFiles: 1,
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
                reviewDecision: null,
                author: { login: viewerLogin, avatarUrl: null },
                labels: { nodes: [] },
                reviewRequests: { nodes: [] },
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: 'SUCCESS',
                          contexts: {
                            totalCount: hasMoreChecks ? 101 : 1,
                            pageInfo: { hasNextPage: hasMoreChecks, endCursor: hasMoreChecks ? 'CHK_PAGE_2' : null },
                            nodes: []
                          }
                        }
                      }
                    }
                  ]
                },
                commitList: { nodes: [] },
                reviews: { nodes: [] },
                comments: { nodes: [] },
                reviewThreads: { nodes: [] },
                files: { nodes: [] }
              }
            }
          }
        })

      const runner: GhCliRunner = {
        findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
        runGh: vi.fn(async (args, opts) => {
          if (args[0] === '--version') return { stdout: 'gh version 2', stderr: '' }
          if (args[0] === 'auth') return { stdout: 'Logged in to github.com account ' + currentUser, stderr: '' }
          const queryArg = getGraphqlField(args, 'query') ?? ''
          if (args.includes('after=CHK_PAGE_2')) {
            page2Requested = true
            return new Promise<{ stdout: string; stderr: string }>((resolve) => {
              resolveCheckPage2 = resolve
            })
          }
          if (queryArg.includes('repositories(first: $limit')) {
            repoCalls += 1
            return {
              stdout: JSON.stringify({
                data: {
                  viewer: {
                    login: currentUser,
                    repositories: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          name: `${currentUser}-app`,
                          nameWithOwner: `${currentUser}/${currentUser}-app`,
                          description: null,
                          isPrivate: false,
                          isArchived: false,
                          pushedAt: '2026-12-10T00:00:00Z',
                          url: `https://github.com/${currentUser}/${currentUser}-app`,
                          owner: { login: currentUser, avatarUrl: null }
                        }
                      ]
                    }
                  }
                }
              }),
              stderr: ''
            }
          }
          if (queryArg.includes('viewerPermission')) {
            detailCalls += 1
            return { stdout: makeDetailPage1(currentUser, detailCalls === 1), stderr: '' }
          }
          if (queryArg.includes('headRefOid') && !queryArg.includes('viewerPermission')) {
            nodeQueryCalls += 1
            return {
              stdout: JSON.stringify({
                data: { repository: { pullRequest: { id: `PR_22_${currentUser}`, headRefOid: '2'.repeat(40) } } }
              }),
              stderr: ''
            }
          }
          if (opts?.input) {
            viewedMutations.push(opts.input)
            return { stdout: JSON.stringify({ data: { markFileAsViewed: { clientMutationId: null } } }), stderr: '' }
          }
          return { stdout: JSON.stringify({ data: {} }), stderr: '' }
        })
      }

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore)
      })

      // Cold adapter: start Alice's PR detail and pause before checks page 2 resolves.
      const aliceDetailPromise = expect(
        adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 22)
      ).rejects.toThrow()
      await vi.waitFor(() => expect(page2Requested).toBe(true))

      // Switch to Bob and complete a forced repo refresh before Alice's page 2 resolves.
      currentUser = 'bob'
      const bobRepos = await adapter.listAccountRepos({ force: true })
      expect(bobRepos.viewerLogin).toBe('bob')
      expect(bobRepos.items[0]?.nameWithOwner).toBe('bob/bob-app')
      expect(persistStore.size).toBe(1)

      // Now let Alice's delayed checks page 2 finish.
      resolveCheckPage2({
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          state: 'SUCCESS',
                          contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
                        }
                      }
                    }
                  ]
                }
              }
            }
          }
        }),
        stderr: ''
      })
      await aliceDetailPromise

      // Bob's memory and persisted repo snapshots must remain intact.
      expect(persistStore.size).toBe(1)
      const bobReposWarm = await adapter.listAccountRepos({})
      expect(repoCalls).toBe(1)
      expect(bobReposWarm.viewerLogin).toBe('bob')
      expect(bobReposWarm.stale).toBeFalsy()
      expect(bobReposWarm.items[0]?.nameWithOwner).toBe('bob/bob-app')

      // Alice's stale PR node must not be published into prNodeCache.
      await adapter.setRepoFileViewed('CherryHQ', 'cherry-studio', 22, 'README.md', true)
      expect(nodeQueryCalls).toBe(1)
      expect(viewedMutations[0]).toContain('PR_22_bob')

      // Alice's stale PR detail must not be cached in prDetailCache.
      const bobDetail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 22)
      expect(detailCalls).toBe(2)
      expect(bobDetail?.title).toBe('PR 22 for bob')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('preserves newer forced repo refresh when an older account-switch refresh finishes first', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-older-switch-order-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const persistStore = new Map<string, unknown>()
      const { provider } = createMockVcs()

      const makeRepoPayload = (user: string) =>
        JSON.stringify({
          data: {
            viewer: {
              login: user,
              repositories: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    name: `${user}-app`,
                    nameWithOwner: `${user}/${user}-app`,
                    description: null,
                    isPrivate: false,
                    isArchived: false,
                    pushedAt: '2026-12-10T00:00:00Z',
                    url: `https://github.com/${user}/${user}-app`,
                    owner: { login: user, avatarUrl: null }
                  }
                ]
              }
            }
          }
        })

      // Seed Carol's persisted snapshot to hydrate a previously known identity.
      pluginServerFixture(persistStore)
        .cache.namespace('repositories.github.com', { persist: true })
        .set(JSON.stringify(['carol', reposDir, 50]), {
          viewerLogin: 'carol',
          host: 'github.com',
          reposRoot: reposDir,
          items: [
            {
              owner: 'carol',
              repo: 'carol-app',
              nameWithOwner: 'carol/carol-app',
              ownerAvatarUrl: null,
              description: null,
              isPrivate: false,
              isArchived: false,
              defaultBranch: null,
              pushedAt: '2026-12-10T00:00:00Z',
              url: 'https://github.com/carol/carol-app',
              localPath: path.join(reposDir, 'github.com', 'carol', 'carol-app')
            }
          ],
          hasMore: false,
          endCursor: null
        })

      let repoCalls = 0
      let resolveAlice!: (res: { stdout: string; stderr: string }) => void
      let resolveBob!: (res: { stdout: string; stderr: string }) => void

      const runner: GhCliRunner = {
        findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
        runGh: vi.fn(async (args) => {
          if (args[0] === '--version') return { stdout: 'gh version 2', stderr: '' }
          if (args[0] === 'auth') return { stdout: 'Logged in to github.com account ' + currentViewer, stderr: '' }
          repoCalls += 1
          if (repoCalls === 1) {
            return new Promise<{ stdout: string; stderr: string }>((resolve) => {
              resolveAlice = resolve
            })
          }
          if (repoCalls === 2) {
            return new Promise<{ stdout: string; stderr: string }>((resolve) => {
              resolveBob = resolve
            })
          }
          return { stdout: makeRepoPayload('unexpected'), stderr: '' }
        })
      }

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore)
      })

      let currentViewer = 'carol'
      // Hydrate Carol from persisted snapshot.
      const hydrated = await adapter.listAccountRepos({})
      expect(hydrated.stale).toBe(true)
      expect(hydrated.viewerLogin).toBe('carol')
      expect(repoCalls).toBe(0)

      // Start overlapping forced refreshes: Alice first, then Bob.
      currentViewer = 'alice'
      const alicePromise = expect(adapter.listAccountRepos({ force: true })).rejects.toThrow()
      await vi.waitFor(() => expect(repoCalls).toBe(1))
      currentViewer = 'bob'
      const bobPromise = adapter.listAccountRepos({ force: true })
      await vi.waitFor(() => expect(repoCalls).toBe(2))

      // Settle in request order: Alice completes first, then Bob completes second.
      resolveAlice({ stdout: makeRepoPayload('alice'), stderr: '' })
      await alicePromise

      resolveBob({ stdout: makeRepoPayload('bob'), stderr: '' })
      const bobRes = await bobPromise
      expect(bobRes.viewerLogin).toBe('bob')

      // Memory cache on the same adapter must serve Bob, not Alice.
      const warm = await adapter.listAccountRepos({})
      expect(repoCalls).toBe(2)
      expect(warm.stale).toBeFalsy()
      expect(warm.viewerLogin).toBe('bob')
      expect(warm.items[0]?.nameWithOwner).toBe('bob/bob-app')

      // Restarted adapter reading persistCache must also serve Bob, not Alice.
      const restarted = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore)
      })
      const persisted = await restarted.listAccountRepos({})
      expect(repoCalls).toBe(2)
      expect(persisted.stale).toBe(true)
      expect(persisted.viewerLogin).toBe('bob')
      expect(persisted.items[0]?.nameWithOwner).toBe('bob/bob-app')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('fences cold-start PR detail whose initial response arrives after a newer account repo refresh finishes', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-cold-pr-page1-race-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const persistStore = new Map<string, unknown>()
      const { provider } = createMockVcs()

      let detailCalls = 0
      let repoCalls = 0
      let resolveAlicePage1!: (res: { stdout: string; stderr: string }) => void

      const makeDetail = (viewerLogin: string) =>
        JSON.stringify({
          data: {
            viewer: { login: viewerLogin },
            repository: {
              nameWithOwner: 'CherryHQ/cherry-studio',
              viewerPermission: 'WRITE',
              pullRequest: {
                id: `PR_23_${viewerLogin}`,
                number: 23,
                title: `PR 23 for ${viewerLogin}`,
                body: '',
                state: 'OPEN',
                isDraft: false,
                url: 'https://github.com/CherryHQ/cherry-studio/pull/23',
                updatedAt: '2026-12-03T00:00:00Z',
                headRefName: 'feat/23',
                baseRefName: 'main',
                baseRefOid: '1'.repeat(40),
                headRefOid: '2'.repeat(40),
                additions: 1,
                deletions: 0,
                changedFiles: 1,
                mergeable: 'MERGEABLE',
                mergeStateStatus: 'CLEAN',
                reviewDecision: null,
                author: { login: viewerLogin, avatarUrl: null },
                labels: { nodes: [] },
                reviewRequests: { nodes: [] },
                commits: { nodes: [] },
                commitList: { nodes: [] },
                reviews: { nodes: [] },
                comments: { nodes: [] },
                reviewThreads: { nodes: [] },
                files: { nodes: [] }
              }
            }
          }
        })

      const runner: GhCliRunner = {
        findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
        runGh: vi.fn(async (args) => {
          if (args[0] === '--version') return { stdout: 'gh version 2', stderr: '' }
          if (args[0] === 'auth') return { stdout: 'Logged in to github.com account ' + 'bob', stderr: '' }
          const queryArg = getGraphqlField(args, 'query') ?? ''
          if (queryArg.includes('viewerPermission')) {
            detailCalls += 1
            if (detailCalls === 1) {
              return new Promise<{ stdout: string; stderr: string }>((resolve) => {
                resolveAlicePage1 = resolve
              })
            }
            return { stdout: makeDetail('bob'), stderr: '' }
          }
          if (queryArg.includes('repositories(first: $limit')) {
            repoCalls += 1
            return {
              stdout: JSON.stringify({
                data: {
                  viewer: {
                    login: 'bob',
                    repositories: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          name: 'bob-app',
                          nameWithOwner: 'bob/bob-app',
                          description: null,
                          isPrivate: false,
                          isArchived: false,
                          pushedAt: '2026-12-10T00:00:00Z',
                          url: 'https://github.com/bob/bob-app',
                          owner: { login: 'bob', avatarUrl: null }
                        }
                      ]
                    }
                  }
                }
              }),
              stderr: ''
            }
          }
          return { stdout: JSON.stringify({ data: {} }), stderr: '' }
        })
      }

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server: pluginServerFixture(persistStore)
      })

      const aliceDetail = expect(adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 23)).rejects.toThrow()
      await vi.waitFor(() => expect(detailCalls).toBe(1))

      // Bob completes a newer forced repo refresh on the cold adapter before Alice's page 1 arrives.
      const bobRepos = await adapter.listAccountRepos({ force: true })
      expect(bobRepos.viewerLogin).toBe('bob')
      expect(persistStore.size).toBe(1)

      resolveAlicePage1({ stdout: makeDetail('alice'), stderr: '' })
      await aliceDetail

      // Bob's memory and persisted snapshots must survive, and Alice's detail must not be cached.
      expect(persistStore.size).toBe(1)
      const warmBobRepos = await adapter.listAccountRepos({})
      expect(repoCalls).toBe(1)
      expect(warmBobRepos.viewerLogin).toBe('bob')
      expect(warmBobRepos.stale).toBeFalsy()

      const bobDetail = await adapter.getRepoPullRequestDetail('CherryHQ', 'cherry-studio', 23)
      expect(detailCalls).toBe(2)
      expect(bobDetail?.title).toBe('PR 23 for bob')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('purges every affected projection after Clear Cache and emits github.auth.changed on account switch', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-single-epoch-'))
    const reposDir = path.join(tempDir, 'repos')
    try {
      const persistStore = new Map<string, unknown>()
      const server = pluginServerFixture(persistStore)
      const emitted: Array<{ event: string; payload: unknown }> = []
      const events = {
        emit: vi.fn((tokenOrName: string | { readonly event: string }, payload: unknown) => {
          emitted.push({
            event: typeof tokenOrName === 'string' ? tokenOrName : tokenOrName.event,
            payload
          })
        })
      }

      let activeAccount = 'alice'
      const { provider } = createMockVcs()
      const runner: GhCliRunner = {
        findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
        runGh: vi.fn(async (args) => {
          if (args[0] === '--version') return { stdout: 'gh version 2.65.0', stderr: '' }
          if (args[0] === 'auth' && args[1] === 'status') {
            return { stdout: `github.com\n  ✓ Logged in to github.com account ${activeAccount} (keyring)`, stderr: '' }
          }
          if (args.includes('graphql') && args.some((a) => a.includes('repositories('))) {
            return {
              stdout: JSON.stringify({
                data: {
                  viewer: {
                    login: activeAccount,
                    repositories: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          name: `${activeAccount}-repo`,
                          nameWithOwner: `${activeAccount}/${activeAccount}-repo`,
                          description: null,
                          isPrivate: false,
                          isArchived: false,
                          pushedAt: '2026-12-10T00:00:00Z',
                          url: `https://github.com/${activeAccount}/${activeAccount}-repo`,
                          owner: { login: activeAccount, avatarUrl: null }
                        }
                      ]
                    }
                  }
                }
              }),
              stderr: ''
            }
          }
          return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [] } } } }), stderr: '' }
        })
      }

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server,
        events
      })

      // 1. Host Clear Cache advances out-of-band epoch before Account A reads repos + workspace status.
      server.clearCache()

      const aliceRepos = await adapter.listAccountRepos({})
      expect(aliceRepos.viewerLogin).toBe('alice')
      expect(persistStore.size).toBe(1)

      const aliceWs = await adapter.getWorkspaceStatus('/repo')
      expect(aliceWs.ghAuthenticated).toBe(true)

      // 2. Switch to Account B -> unified epoch invalidates Account A's repos + workspace + persist and emits auth.changed.
      activeAccount = 'bob'
      const bobAuth = await adapter.getAuthStatus(undefined, true)
      expect(bobAuth.username).toBe('bob')
      expect(persistStore.size).toBe(0)
      expect(emitted).toContainEqual({
        event: 'github.auth.changed',
        payload: { host: 'github.com', authenticated: true, username: 'bob' }
      })

      // 3. Subsequent repo list read must return Bob's repos without any Alice leakage.
      const bobRepos = await adapter.listAccountRepos({})
      expect(bobRepos.viewerLogin).toBe('bob')
      expect(bobRepos.items[0]?.nameWithOwner).toBe('bob/bob-repo')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('preserves account identity across ordinary mutation invalidation so subsequent account switch purges persisted repos', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-ordinary-invalidation-'))
    const reposDir = path.join(tempDir, 'repos')
    await mkdir(reposDir, { recursive: true })
    try {
      const persistStore = new Map<string, unknown>()
      const server = pluginServerFixture(persistStore)
      const emitted: Array<{ event: string; payload: unknown }> = []
      const events = {
        emit: vi.fn((token: { event: string } | string, payload: unknown) => {
          emitted.push({ event: typeof token === 'string' ? token : token.event, payload })
        })
      }

      let activeAccount = 'alice'
      const { provider } = createMockVcs()
      const runner: GhCliRunner = {
        findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
        runGh: vi.fn(async (args) => {
          if (args[0] === '--version') return { stdout: 'gh version 2.65.0', stderr: '' }
          if (args[0] === 'auth' && args[1] === 'status') {
            return { stdout: `github.com\n  ✓ Logged in to github.com account ${activeAccount} (keyring)`, stderr: '' }
          }
          if (args[0] === 'issue' && args[1] === 'comment') {
            throw new Error('comment failed')
          }
          if (args.includes('graphql') && args.some((a) => a.includes('repositories('))) {
            return {
              stdout: JSON.stringify({
                data: {
                  viewer: {
                    login: activeAccount,
                    repositories: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          name: `${activeAccount}-repo`,
                          nameWithOwner: `${activeAccount}/${activeAccount}-repo`,
                          description: null,
                          isPrivate: false,
                          isArchived: false,
                          pushedAt: '2026-12-10T00:00:00Z',
                          url: `https://github.com/${activeAccount}/${activeAccount}-repo`,
                          owner: { login: activeAccount, avatarUrl: null }
                        }
                      ]
                    }
                  }
                }
              }),
              stderr: ''
            }
          }
          return { stdout: '{}', stderr: '' }
        })
      }

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server,
        events
      })

      // 1. Alice loads repos (saved to persistCache).
      const aliceRepos = await adapter.listAccountRepos({})
      expect(aliceRepos.viewerLogin).toBe('alice')
      expect(persistStore.size).toBe(1)

      // 2. An ordinary mutation failure must not forget Alice.
      await expect(adapter.addRepoIssueComment('alice', 'alice-repo', 1, 'hi')).rejects.toThrow()

      // 3. Bob verifies account -> identity change MUST still purge persisted Alice repos and emit auth.changed.
      activeAccount = 'bob'
      await adapter.getAuthStatus(undefined, true)
      expect(persistStore.size).toBe(0)
      expect(emitted).toContainEqual({
        event: 'github.auth.changed',
        payload: { host: 'github.com', authenticated: true, username: 'bob' }
      })
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('retains stale flag for persisted repo snapshots until a remote refresh succeeds and coalesces concurrent forced auth reads', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'gh-stale-coalesce-'))
    const reposDir = path.join(tempDir, 'repos')
    await mkdir(reposDir, { recursive: true })
    try {
      const persistStore = new Map<string, unknown>()
      const server = pluginServerFixture(persistStore)

      let authCalls = 0
      let pause = false
      let resolveAuth!: (value: CliRunResult) => void
      let failRepos = false
      const { provider } = createMockVcs()
      const runner: GhCliRunner = {
        findGh: vi.fn(async () => '/opt/homebrew/bin/gh'),
        runGh: vi.fn(async (args): Promise<CliRunResult> => {
          if (args[0] === '--version') return { stdout: 'gh version 2.65.0', stderr: '' }
          if (args[0] === 'auth' && args[1] === 'status') {
            if (!pause) return { stdout: 'Logged in to github.com account alice', stderr: '' }
            authCalls += 1
            return new Promise<CliRunResult>((resolve) => {
              resolveAuth = resolve
            })
          }
          if (args.includes('graphql') && args.some((a) => a.includes('repositories('))) {
            if (failRepos) throw new Error('transient network error')
            return {
              stdout: JSON.stringify({
                data: {
                  viewer: {
                    login: 'alice',
                    repositories: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          name: 'repo-1',
                          nameWithOwner: 'alice/repo-1',
                          description: null,
                          isPrivate: false,
                          isArchived: false,
                          pushedAt: '2026-12-10T00:00:00Z',
                          url: 'https://github.com/alice/repo-1',
                          owner: { login: 'alice', avatarUrl: null }
                        }
                      ]
                    }
                  }
                }
              }),
              stderr: ''
            }
          }
          return { stdout: '{}', stderr: '' }
        })
      }

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => provider,
        reposDir,
        server
      })

      // Warm persist snapshot, then drop L1 memory to simulate cold reopen from disk.
      const fresh = await adapter.listAccountRepos({})
      expect(fresh.stale).toBeUndefined()
      server.query.clear()

      // First read after cold reopen hydrates from persist -> stale: true.
      const fromDisk = await adapter.listAccountRepos({})
      expect(fromDisk.stale).toBe(true)

      // Transient background refresh fails -> second read from memory MUST STILL report stale: true.
      failRepos = true
      await expect(adapter.listAccountRepos({ force: true })).rejects.toThrow()
      const stillStale = await adapter.listAccountRepos({})
      expect(stillStale.stale).toBe(true)

      // Successful remote refresh clears stale flag.
      failRepos = false
      const refreshed = await adapter.listAccountRepos({ force: true })
      expect(refreshed.stale).toBeUndefined()

      // Two equivalent concurrent forced auth reads coalesce into one gh auth status invocation.
      pause = true
      const p1 = adapter.getAuthStatus(undefined, true)
      const p2 = adapter.getAuthStatus(undefined, true)
      await vi.waitFor(() => expect(resolveAuth).toBeTypeOf('function'))
      resolveAuth({ stdout: 'github.com\n  ✓ Logged in to github.com account alice (keyring)', stderr: '' })
      const [a1, a2] = await Promise.all([p1, p2])
      expect(a1.username).toBe('alice')
      expect(a2.username).toBe('alice')
      expect(authCalls).toBe(1)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('loads PR and Issue slices independently, peeks cached seeds synchronously, and paginates issue comments by cursor', async () => {
    const server = pluginServerFixture()
    try {
      const queries: string[] = []
      const runner: GhCliRunner = {
        findGh: vi.fn(async () => '/usr/local/bin/gh'),
        runGh: vi.fn(async (args: readonly string[]): Promise<CliRunResult> => {
          if (args[0] === '--version') return { stdout: 'gh version 2.65.0', stderr: '' }
          if (args[0] === 'auth' && args[1] === 'status') {
            return { stdout: 'github.com\n  ✓ Logged in to github.com account alice (keyring)', stderr: '' }
          }
          if (args[0] === 'api' && args[1] === 'graphql') {
            const queryArg = args.find((a) => a.startsWith('query=')) ?? ''
            queries.push(queryArg)
            if (queryArg.includes('PrOverview(')) {
              return {
                stdout: JSON.stringify({
                  data: {
                    viewer: { login: 'alice' },
                    repository: {
                      nameWithOwner: 'CherryHQ/studio',
                      mergeCommitAllowed: true,
                      squashMergeAllowed: true,
                      rebaseMergeAllowed: true,
                      pullRequest: {
                        id: 'PR_99',
                        number: 99,
                        title: 'Sliced PR',
                        body: 'Overview body',
                        state: 'OPEN',
                        isDraft: false,
                        url: 'https://github.com/CherryHQ/studio/pull/99',
                        headRefName: 'feat/slice',
                        baseRefName: 'main',
                        baseRefOid: 'b'.repeat(40),
                        headRefOid: 'a'.repeat(40),
                        headRef: { name: 'feat/slice' },
                        isCrossRepository: false,
                        updatedAt: '2026-12-10T00:00:00Z',
                        additions: 10,
                        deletions: 2,
                        changedFiles: 1,
                        mergeable: 'MERGEABLE',
                        mergeStateStatus: 'CLEAN',
                        reviewDecision: 'APPROVED',
                        viewerCanUpdate: true,
                        viewerCanUpdateBranch: false,
                        viewerCanEnableAutoMerge: false,
                        viewerCanDisableAutoMerge: false,
                        autoMergeRequest: null,
                        author: { login: 'alice', avatarUrl: null },
                        labels: { nodes: [] },
                        reviewRequests: { nodes: [] },
                        latestReviews: { nodes: [] },
                        commits: {
                          totalCount: 1,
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
                        },
                        comments: { totalCount: 3 },
                        reviews: { totalCount: 1 },
                        reviewThreads: { totalCount: 0, nodes: [] }
                      },
                      viewerPermission: 'ADMIN'
                    }
                  }
                }),
                stderr: ''
              }
            }
            if (queryArg.includes('PrTimeline(')) {
              return {
                stdout: JSON.stringify({
                  data: {
                    viewer: { login: 'alice' },
                    repository: {
                      pullRequest: {
                        number: 99,
                        commitList: { nodes: [] },
                        reviews: { nodes: [] },
                        comments: {
                          nodes: [
                            {
                              id: 'C_1',
                              body: 'Timeline comment',
                              createdAt: '2026-12-10T01:00:00Z',
                              url: 'https://github.com/CherryHQ/studio/pull/99#issuecomment-1',
                              author: { login: 'bob', avatarUrl: null, __typename: 'User' },
                              reactionGroups: []
                            }
                          ]
                        },
                        reviewThreads: { nodes: [] }
                      }
                    }
                  }
                }),
                stderr: ''
              }
            }
            if (queryArg.includes('PrChecks(')) {
              return {
                stdout: JSON.stringify({
                  data: {
                    repository: {
                      pullRequest: {
                        number: 99,
                        commits: {
                          nodes: [
                            {
                              commit: {
                                statusCheckRollup: {
                                  state: 'SUCCESS',
                                  contexts: {
                                    totalCount: 1,
                                    pageInfo: { hasNextPage: false, endCursor: null },
                                    nodes: [
                                      {
                                        __typename: 'CheckRun',
                                        name: 'unit-tests',
                                        status: 'COMPLETED',
                                        conclusion: 'SUCCESS',
                                        detailsUrl: 'https://github.com/CherryHQ/studio/actions/runs/1/job/2',
                                        checkSuite: { workflowRun: { databaseId: 1, workflow: { name: 'CI' } } }
                                      }
                                    ]
                                  }
                                }
                              }
                            }
                          ]
                        }
                      }
                    }
                  }
                }),
                stderr: ''
              }
            }
            if (queryArg.includes('PrFiles(')) {
              return {
                stdout: JSON.stringify({
                  data: {
                    repository: {
                      pullRequest: {
                        number: 99,
                        baseRefOid: 'b'.repeat(40),
                        headRefOid: 'a'.repeat(40),
                        files: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              path: 'src/index.ts',
                              additions: 10,
                              deletions: 2,
                              changeType: 'MODIFIED',
                              viewerViewedState: 'VIEWED'
                            }
                          ]
                        }
                      }
                    }
                  }
                }),
                stderr: ''
              }
            }
            if (queryArg.includes('IssueOverview(')) {
              return {
                stdout: JSON.stringify({
                  data: {
                    repository: {
                      nameWithOwner: 'CherryHQ/studio',
                      issue: {
                        number: 12,
                        title: 'Paginated issue',
                        body: 'Issue body text',
                        url: 'https://github.com/CherryHQ/studio/issues/12',
                        state: 'OPEN',
                        stateReason: null,
                        createdAt: '2026-12-01T00:00:00Z',
                        updatedAt: '2026-12-02T00:00:00Z',
                        author: { login: 'alice', avatarUrl: null },
                        assignees: { nodes: [] },
                        labels: { nodes: [] },
                        comments: {
                          totalCount: 105,
                          pageInfo: { hasNextPage: true, endCursor: 'CUR_1' },
                          nodes: [
                            {
                              id: 'IC_1',
                              body: 'First inline comment',
                              createdAt: '2026-12-02T01:00:00Z',
                              url: 'https://github.com/CherryHQ/studio/issues/12#issuecomment-1',
                              author: { login: 'alice', avatarUrl: null }
                            }
                          ]
                        }
                      }
                    }
                  }
                }),
                stderr: ''
              }
            }
            if (queryArg.includes('IssueCommentsPage(')) {
              return {
                stdout: JSON.stringify({
                  data: {
                    repository: {
                      nameWithOwner: 'CherryHQ/studio',
                      issue: {
                        comments: {
                          totalCount: 105,
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              id: 'IC_2',
                              body: 'Cursor page comment',
                              createdAt: '2026-12-02T02:00:00Z',
                              url: 'https://github.com/CherryHQ/studio/issues/12#issuecomment-2',
                              author: { login: 'bob', avatarUrl: null }
                            }
                          ]
                        }
                      }
                    }
                  }
                }),
                stderr: ''
              }
            }
          }
          return { stdout: '{}', stderr: '' }
        })
      }

      const adapter = createGhCliGitHubAdapter(runner, {
        getVcsProvider: () => null,
        server
      })

      expect(adapter.peekPullRequestSeed!('CherryHQ', 'studio', 99, 'github.com')).toBeUndefined()

      const overview = await adapter.getRepoPullRequestOverview!('CherryHQ', 'studio', 99)
      expect(overview).toMatchObject({
        title: 'Sliced PR',
        body: 'Overview body',
        checksSummary: { state: 'SUCCESS', total: 2, passed: 2, failed: 0, pending: 0 },
        commentsCount: 3
      })
      // Synchronous seed peek hits the cached prOverview query with zero extra CLI calls.
      expect(adapter.peekPullRequestSeed!('CherryHQ', 'studio', 99, 'github.com')).toMatchObject({
        title: 'Sliced PR',
        state: 'OPEN',
        checksSummary: { total: 2, passed: 2 }
      })

      const [timeline, checks, files] = await Promise.all([
        adapter.getRepoPullRequestTimeline!('CherryHQ', 'studio', 99),
        adapter.getRepoPullRequestChecks!('CherryHQ', 'studio', 99),
        adapter.getRepoPullRequestFiles!('CherryHQ', 'studio', 99)
      ])
      expect(timeline?.comments).toHaveLength(1)
      expect(checks?.checks[0]?.name).toBe('unit-tests')
      expect(files?.files[0]).toMatchObject({ path: 'src/index.ts', viewerViewedState: 'VIEWED' })

      const issueOverview = await adapter.getRepoIssueOverview!('CherryHQ', 'studio', 12)
      expect(issueOverview).toMatchObject({
        title: 'Paginated issue',
        commentsCount: 105,
        commentsHasNextPage: true,
        commentsEndCursor: 'CUR_1'
      })
      const nextComments = await adapter.getRepoIssueComments!('CherryHQ', 'studio', 12, { after: 'CUR_1' })
      expect(nextComments).toMatchObject({
        totalCount: 105,
        hasNextPage: false,
        endCursor: null,
        comments: [expect.objectContaining({ id: 'IC_2', body: 'Cursor page comment' })]
      })
      expect(queries.some((q) => q.includes('PrOverview('))).toBe(true)
      expect(queries.some((q) => q.includes('PrTimeline('))).toBe(true)
      expect(queries.some((q) => q.includes('PrChecks('))).toBe(true)
      expect(queries.some((q) => q.includes('PrFiles('))).toBe(true)
      expect(queries.some((q) => q.includes('IssueOverview('))).toBe(true)
      expect(queries.some((q) => q.includes('IssueCommentsPage('))).toBe(true)
    } finally {
      server.dispose()
    }
  })
})

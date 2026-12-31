import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type ServerPluginContext,
  type SurfaceProvider,
  type SurfaceSlotReader,
  type SurfaceSnapshot,
  invokePluginRpc
} from '@cherrystudio/plugin-sdk/server'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import { type VcsProvider, vcsProviderToken } from '../../contract'
import { REF_LIST_LIMIT } from '../../contract/refList'
import { executeAction, reviewRevision } from '../actions'
import { createGit, GitCommandError } from '../git'
import vcsServerPlugin from '../index'
import {
  getWorkspaceCurrentBranch,
  groupGitRefs,
  inspectBranchSwitch,
  listBranchPage,
  listGitRefs,
  switchBranch
} from '../refs'
import { readRepo } from '../repo'
import type { GitRefItem } from '../rpcContract'
import { listWorktrees } from '../worktrees'

const cleanXdgConfigHome = mkdtempSync(path.join(tmpdir(), 'vcs-refs-xdg-'))
afterAll(() => {
  rmSync(cleanXdgConfigHome, { recursive: true, force: true })
})

const env: Record<string, string | undefined> = {
  ...process.env,
  XDG_CONFIG_HOME: cleanXdgConfigHome,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t'
}
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) {
  delete env[key]
}
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
const shExact = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' })
const shWithEnv = (cwd: string, extraEnv: Record<string, string>, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8' }).trim()
const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .split(/\r?\n/)[0]
  .trim()

const cleanShellEnv = Object.fromEntries(
  Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
)

const git = createGit({
  shellEnv: async () => cleanShellEnv,
  findExecutable: async (name) => (name === 'git' ? gitPath : null)
})

it('keeps concurrent Git discovery independent when the first caller cancels', async () => {
  const first = new AbortController()
  const ready = Promise.withResolvers<void>()
  const cold = createGit({
    shellEnv: async () => cleanShellEnv,
    findExecutable: async (_name, signal) => {
      await ready.promise
      signal?.throwIfAborted()
      return gitPath
    }
  })
  const cwd = cleanXdgConfigHome
  const cancelled = cold.run(['--version'], { cwd, signal: first.signal })
  const other = cold.run(['--version'], { cwd, signal: new AbortController().signal })
  await Promise.resolve()
  first.abort()
  ready.resolve()
  await Promise.all([
    expect(cancelled).rejects.toMatchObject({ name: 'AbortError' }),
    expect(other).resolves.toContain('git version')
  ])
})

describe('listGitRefs and getWorkspaceCurrentBranch', () => {
  let tmp: string
  let repo: string
  let remote: string

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-refs-')))
    remote = path.join(tmp, 'origin.git')
    repo = path.join(tmp, 'repo')
    await mkdir(remote)
    await mkdir(repo)

    sh(remote, 'init', '--bare', '-b', 'main')
    sh(repo, 'init', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'a')
    sh(repo, 'add', '.')
    shWithEnv(repo, { GIT_COMMITTER_DATE: '2019-01-01T00:00:00Z' }, 'commit', '-m', 'init')
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')

    sh(repo, 'checkout', '-b', 'origin-only')
    await writeFile(path.join(repo, 'b.txt'), 'b')
    sh(repo, 'add', '.')
    shWithEnv(
      repo,
      { GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z', GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z' },
      'commit',
      '-m',
      'remote branch'
    )
    sh(repo, 'push', 'origin', 'origin-only')
    sh(repo, 'checkout', 'main')
    sh(repo, 'branch', '-D', 'origin-only')
    sh(repo, 'remote', 'set-head', 'origin', 'main')

    sh(repo, 'branch', 'feat/worktree-a')
    sh(repo, 'worktree', 'add', path.join(tmp, 'wt-a'), 'feat/worktree-a')
    sh(repo, 'checkout', '-b', 'feat/current')
  })

  afterEach(() => rm(tmp, { recursive: true, force: true }))

  it('lists local and remote refs without symbolic HEAD, flagging current, default, worktree, and remote', async () => {
    const res = await listGitRefs(git, repo)

    expect(res.currentBranch).toBe('feat/current')
    expect(res.items.some((item) => item.ref.endsWith('/HEAD'))).toBe(false)
    expect(res.items).toEqual([
      {
        ref: 'refs/heads/feat/current',
        name: 'feat/current',
        kind: 'local',
        isCurrent: true,
        isDefault: false,
        isWorktree: false
      },
      {
        ref: 'refs/heads/main',
        name: 'main',
        upstream: { remote: 'origin', ref: 'refs/heads/main' },
        kind: 'local',
        isCurrent: false,
        isDefault: true,
        isWorktree: false
      },
      {
        ref: 'refs/heads/feat/worktree-a',
        name: 'feat/worktree-a',
        kind: 'local',
        isCurrent: false,
        isDefault: false,
        isWorktree: true
      },
      {
        ref: 'refs/remotes/origin/origin-only',
        name: 'origin/origin-only',
        upstream: { remote: 'origin', ref: 'refs/heads/origin-only' },
        kind: 'remote',
        isCurrent: false,
        isDefault: false,
        isWorktree: false
      },
      {
        ref: 'refs/remotes/origin/main',
        name: 'origin/main',
        upstream: { remote: 'origin', ref: 'refs/heads/main' },
        kind: 'remote',
        isCurrent: false,
        isDefault: false,
        isWorktree: false
      }
    ])
    expect(res.totalCount).toBe(res.items.length)
  })

  it('marks the local default branch when a tag shares its remote-tracking ref name', async () => {
    sh(repo, 'branch', 'release', 'main')
    sh(repo, 'push', 'origin', 'release')
    sh(repo, 'remote', 'set-head', 'origin', 'release')
    sh(repo, 'tag', 'origin/release')

    const { items } = await listGitRefs(git, repo)
    expect(items.find((item) => item.ref === 'refs/heads/release')?.isDefault).toBe(true)
    expect(items.find((item) => item.ref === 'refs/heads/main')?.isDefault).toBe(false)
  })

  it('reports a differently named tracked branch without guessing by local name', async () => {
    sh(repo, 'branch', '--set-upstream-to=origin/origin-only', 'feat/current')
    const { items } = await listGitRefs(git, repo)
    expect(items.find((item) => item.isCurrent)?.upstream).toEqual({ remote: 'origin', ref: 'refs/heads/origin-only' })
  })

  it('pages by distinct branch and searches outside the first page', async () => {
    const input = { parentPath: repo, limit: 2 }
    const first = await listBranchPage(git, input)
    expect(first.totalCount).toBe(4)
    expect(first.items.map((row) => row.name)).toEqual(['feat/current', 'main'])
    expect(first.items[1].remotes.map((item) => item.ref)).toEqual(['refs/remotes/origin/main'])
    const next = await listBranchPage(git, { ...input, offset: 2 })
    expect(next.items.map((row) => row.name)).toEqual(['feat/worktree-a', 'origin-only'])
    const match = await listBranchPage(git, { ...input, query: 'ONLY' })
    expect(match.items.map((row) => row.name)).toEqual(['origin-only'])
  })

  it('pins the default branch after the current branch and sorts remaining locals by newest commit', async () => {
    for (const [name, date] of [
      ['topic-older', '2020-01-01T00:00:00Z'],
      ['topic-newer', '2021-01-01T00:00:00Z']
    ]) {
      const commit = shWithEnv(
        repo,
        { GIT_COMMITTER_DATE: date },
        'commit-tree',
        'HEAD^{tree}',
        '-p',
        'HEAD',
        '-m',
        name
      )
      sh(repo, 'branch', name, commit)
    }
    sh(repo, 'update-ref', 'refs/remotes/origin/topic-remote', 'refs/remotes/origin/origin-only')
    sh(repo, 'update-ref', 'refs/remotes/origin/topic-older', 'refs/remotes/origin/origin-only')

    const { call } = await setupPlugin()
    const listInput = { parentPath: repo, activeRef: 'refs/heads/feat/current', limit: 3 }
    await call(['refs', 'getCurrentBranch'], {
      workspacePath: repo,
      readMode: 'prefer-cache',
      preloadLimit: listInput.limit
    })
    const expectedPage = { items: [{ name: 'feat/current' }, { name: 'main' }, { name: 'topic-newer' }] }
    expect(await call(['refs', 'listRefs'], listInput)).toMatchObject(expectedPage)
    expect(await call(['refs', 'getCachedRefs'], listInput)).toMatchObject(expectedPage)
    expect(await call(['refs', 'listRefs'], { ...listInput, offset: listInput.limit })).toMatchObject({
      items: [{ name: 'topic-older' }, { name: 'feat/worktree-a' }, { name: 'origin-only' }]
    })

    const input = { parentPath: repo, query: 'topic-', limit: 2 }
    const first = await listBranchPage(git, input)
    expect(first.items.map((row) => row.name)).toEqual(['topic-newer', 'topic-older'])
    expect(first.items[1].remotes.map((item) => item.ref)).toEqual(['refs/remotes/origin/topic-older'])
    expect(first.totalCount).toBe(3)
    const next = await listBranchPage(git, { ...input, offset: 2 })
    expect(next.items.map((row) => row.name)).toEqual(['topic-remote'])

    sh(repo, 'checkout', 'main')
    const onDefault = await listBranchPage(git, { parentPath: repo, limit: 2 })
    expect(onDefault.items.map((row) => row.name)).toEqual(['main', 'topic-newer'])
  })

  it('filters refs case-insensitively and reports totalCount when truncated by limit', async () => {
    const filtered = await listGitRefs(git, repo, { query: 'ORIGIN' })
    expect(filtered.items.map((item) => item.ref)).toEqual([
      'refs/remotes/origin/origin-only',
      'refs/remotes/origin/main'
    ])
    expect(filtered.items.map((item) => item.name)).toEqual(['origin/origin-only', 'origin/main'])
    expect(filtered.totalCount).toBe(2)

    const limited = await listGitRefs(git, repo, { limit: 2 })
    expect(limited.items).toHaveLength(2)
    expect(limited.totalCount).toBe(5)
  })

  it('returns empty refs and null branch outside a git repository', async () => {
    const nonGit = path.join(tmp, 'plain')
    await mkdir(nonGit)

    expect(await listGitRefs(git, nonGit)).toEqual({ items: [], totalCount: 0, currentBranch: null })
    expect(await getWorkspaceCurrentBranch(git, nonGit)).toEqual({ branch: null })
    expect(await getWorkspaceCurrentBranch(git, repo)).toEqual({ branch: 'feat/current' })
  })

  it('reads a nested workspace branch without waiting for worktree metadata and rejects non-checkouts', async () => {
    const nested = path.join(repo, 'nested')
    await mkdir(nested)
    const headOnly: typeof git = {
      ...git,
      run: (args, options) => {
        if (args.includes('--git-dir') || args.includes('--git-common-dir')) {
          throw new Error('Worktree metadata unavailable')
        }
        return git.run(args, options)
      }
    }
    expect(await getWorkspaceCurrentBranch(headOnly, nested)).toEqual({ branch: 'feat/current' })
    expect(await getWorkspaceCurrentBranch(git, path.join(repo, '.git'))).toEqual({ branch: null })
    expect(await getWorkspaceCurrentBranch(git, remote)).toEqual({ branch: null })
    expect(await getWorkspaceCurrentBranch(git, path.join(tmp, 'wt-a'))).toEqual({ branch: 'feat/worktree-a' })
  })

  it('keeps the picker label and current row consistent when a tag shares the branch name', async () => {
    sh(repo, 'tag', 'feat/current')
    sh(repo, 'checkout', 'main')
    const switched = await switchBranch(git, repo, 'refs/heads/feat/current', 'local', 'normal')
    expect(switched.branch).toBe('feat/current')
    expect(await getWorkspaceCurrentBranch(git, repo)).toEqual({ branch: switched.branch })
    const listed = await listGitRefs(git, repo)
    expect(listed.currentBranch).toBe('feat/current')
    expect(listed.items.filter((item) => item.isCurrent).map((item) => item.name)).toEqual(['feat/current'])
  })

  it('reads legacy worktree output only when Git does not support NUL records', async () => {
    let failure = new GitCommandError('unknown switch', [], 129, "error: unknown switch `z'")
    const legacyGit: typeof git = {
      ...git,
      run: (args, options) => {
        if (args[0] === 'worktree' && args.includes('-z')) throw failure
        return git.run(args, options)
      }
    }
    expect(await inspectBranchSwitch(legacyGit, repo, 'refs/heads/feat/worktree-a', 'local')).toMatchObject({
      checkedOutInWorktree: true,
      isCurrent: false
    })
    failure = new GitCommandError('unavailable', [], 128, 'worktree unavailable')
    await expect(listWorktrees(legacyGit, repo)).rejects.toBe(failure)
  })

  async function setupPlugin(extraEnv: Record<string, string> = {}) {
    const emit = vi.fn()
    const records = new Map<string, unknown>()
    let router!: Parameters<typeof invokePluginRpc>[0]
    let provider!: VcsProvider
    let surfaces!: SurfaceProvider
    const generateText = vi.fn(
      async (_input: { prompt: string; system?: string; model: string; signal?: AbortSignal }) =>
        '  Update the widget  '
    )
    await vcsServerPlugin.setup!({
      system: { shellEnv: async () => ({ ...cleanShellEnv, ...extraEnv }), findExecutable: async () => gitPath },
      paths: { data: tmp, userAssets: tmp, repositories: tmp },
      registerSurfaces: (value: SurfaceProvider) => {
        surfaces = value
      },
      model: { generateText },
      events: { emit },
      storage: {
        kv: { list: async () => [{ key: 'settings.git.commitPrompt', record: { value: 'Use short subjects.' } }] },
        entity: {
          get: async (...keys: string[]) => ({ value: records.get(JSON.stringify(keys)) }),
          set: async (entity: string, id: string, ns: string, key: string, value: unknown) =>
            records.set(JSON.stringify([entity, id, ns, key]), value)
        }
      },
      ...pluginServerFixture(),
      registerProvider: (token: typeof vcsProviderToken, value: VcsProvider) => {
        if (token === vcsProviderToken) provider = value
      },
      registerRpcRouter: (value: typeof router) => {
        router = value
      },
      hooks: { tap: () => {} },
      onDispose: () => {}
    } as unknown as ServerPluginContext)
    const call = async (method: string[], input: unknown) => {
      const result = await invokePluginRpc(router, method, input, {
        pluginId: vcsServerPlugin.id,
        generation: 1,
        signal: new AbortController().signal
      })
      if (!result.ok) throw new Error(result.error.message)
      return result.data
    }
    const overview = (
      demand: SurfaceSlotReader['demand'] = ['summary'],
      changed = vi.fn(),
      signal = new AbortController().signal,
      options: { supportsSummaryRow?: boolean } = { supportsSummaryRow: true }
    ) =>
      surfaces.read(
        { workspacePath: repo, sessionId: 'overview', workspaceId: 'local', environmentId: null, locale: 'en-us' },
        signal,
        { demand, changed, signal, ...options }
      )
    return { call, provider, emit, overview, generateText }
  }

  function review(snapshot: SurfaceSnapshot, ref = 'commit') {
    const action = snapshot.actions.find((item) => item.ref === ref)
    if (!action || !('kind' in action) || action.kind !== 'host' || action.request.type !== 'openCommitDialog')
      throw new Error('No commit dialog')
    const { revision, target, actionId } = action.request
    return { workspacePath: repo, revision, target, actionId }
  }

  it('compares against the chosen base but drafts only the local snapshot and refuses stale approvals', async () => {
    const { call, overview, generateText } = await setupPlugin()
    await writeFile(path.join(repo, 'already-committed.ts'), 'history')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'history')
    await call(['changes', 'setTargetBranch'], {
      workspacePath: repo,
      sessionId: 'overview',
      targetBranch: 'refs/heads/main'
    })
    await writeFile(path.join(repo, 'client.test.ts'), 'private test')
    await writeFile(path.join(repo, 'README.md'), 'private docs')
    await writeFile(path.join(repo, 'asset.svg'), 'private asset')
    const before = sh(repo, 'rev-parse', 'HEAD')
    const snapshot = await overview()
    expect(snapshot.actions).toContainEqual(
      expect.objectContaining({
        request: { type: 'openDiffReview', sourceId: 'vcs.changes', scopeId: 'vcs:target:refs%2Fheads%2Fmain' }
      })
    )
    expect(snapshot.summaryRow?.trailing).toEqual([
      { text: '+4', tone: 'success' },
      { text: '−0', tone: 'error' }
    ])
    expect(JSON.stringify(snapshot.summaryRow)).not.toContain('README')
    const hint = JSON.stringify(snapshot.summaryRow?.hint)
    for (const text of ['Code', 'Tests', 'Docs', 'Other', 'Total']) expect(hint).toContain(text)

    // Pre-migration hosts that do not advertise supportsSummaryRow receive the legacy summaryInline projection.
    const legacy = await overview(['summary'], vi.fn(), new AbortController().signal, {})
    expect(legacy.summaryRow).toBeUndefined()
    expect(legacy.summary).toBeDefined()
    expect(legacy.summaryInline?.hint?.actionRef).toBe('review')
    expect(legacy.actions).toHaveLength(snapshot.actions.length)
    expect(generateText).not.toHaveBeenCalled()
    const request = review(snapshot)
    const suggestion = { workspacePath: repo, revision: request.revision }
    await expect(call(['changes', 'suggest'], suggestion)).resolves.toBe('Update the widget')
    expect(generateText).toHaveBeenCalledTimes(1)
    const [input] = generateText.mock.calls[0]
    expect(input).toMatchObject({ model: 'quick', system: 'Use short subjects.' })
    expect(input.prompt).toContain('client.test.ts')
    expect(input.prompt).not.toContain('already-committed')
    expect(input.prompt).not.toContain('private')
    expect(input.prompt).not.toContain(repo)
    await writeFile(path.join(repo, 'client.test.ts'), 'another test')
    await expect(call(['changes', 'suggest'], suggestion)).rejects.toThrow(/changed/i)
    await expect(call(['changes', 'execute'], { ...request, message: 'approve stale text' })).rejects.toThrow(
      /changed/i
    )
    expect(generateText).toHaveBeenCalledTimes(1)
    expect(sh(repo, 'rev-parse', 'HEAD')).toBe(before)
  })

  it('refreshes the published workspace for another plugin that checks out and stages through its provider', async () => {
    const { provider, emit, overview } = await setupPlugin()
    await provider.checkoutBranch(repo, { branch: 'main' })
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      'vcs.changes.updated',
      { workspacePath: repo },
      { workspacePath: repo },
      { source: 'mutation' }
    )
    emit.mockClear()
    await writeFile(path.join(repo, 'a.txt'), 'from a sibling plugin')
    await provider.stage(repo, ['a.txt'])
    const row = await overview()
    expect(review(row)).toMatchObject({ target: 'main' })
    expect(review(row, 'commit-push')).toMatchObject({ target: 'main' })
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      'vcs.changes.updated',
      { workspacePath: repo },
      { workspacePath: repo },
      { source: 'mutation' }
    )
  })

  it('shares checkouts across mounted views and refreshes both after a failed push following a commit', async () => {
    const trace = path.join(tmp, 'commands.jsonl')
    const { call, emit, overview, generateText } = await setupPlugin({ GIT_TRACE2_EVENT: trace })
    const checkout = { workspacePath: repo }
    const changed1 = vi.fn()
    const changed2 = vi.fn()
    const active = new AbortController()
    const readControls = () =>
      Promise.all([overview(['summary'], changed1), overview(['summary'], changed2, active.signal)])
    const counts = async () => {
      const commands = (await readFile(trace, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.event === 'start')
        .map((entry) => entry.argv as string[])
      return {
        status: commands.filter((args) => args.includes('--porcelain=v1')).length,
        working: commands.filter((args) => args.includes('--numstat')).length
      }
    }
    sh(repo, 'remote', 'set-url', '--push', 'origin', path.join(tmp, 'missing.git'))
    await writeFile(path.join(repo, 'a.txt'), 'edited')
    expect((await overview(['badge'])).summary).toBeUndefined()
    await call(['changes', 'setTargetBranch'], { ...checkout, sessionId: 'overview', targetBranch: 'refs/heads/main' })
    emit.mockClear()
    await writeFile(trace, '')
    await overview(['badge'])
    expect(await counts()).toEqual({ status: 0, working: 0 })
    const before = await readControls()
    expect(review(before[0])).toEqual(review(before[1]))
    expect(await counts()).toEqual({ status: 1, working: 2 })
    const commit = review(before[0], 'commit-push')
    const outcome = await call(['changes', 'execute'], { ...commit, message: 'saved' })
    expect(outcome).toMatchObject({ kind: 'partial', revision: sh(repo, 'rev-parse', 'HEAD') })
    expect(changed1).toHaveBeenCalledTimes(1)
    expect(changed2).toHaveBeenCalledTimes(1)
    active.abort()
    expect(emit).toHaveBeenCalledExactlyOnceWith('vcs.changes.updated', checkout, checkout, { source: 'mutation' })
    await writeFile(trace, '')
    const after = await overview()
    expect(after.actions.map(({ ref }) => ref)).toEqual(['review', 'push'])
    expect(await counts()).toEqual({ status: 1, working: 1 })
    expect(generateText).not.toHaveBeenCalled()
    await writeFile(path.join(repo, 'a.txt'), 'outside Cherry')
    expect(review(await overview()).target).toBe('feat/current')
    await call(['changes', 'stage'], { ...checkout, paths: ['a.txt'] })
    expect(changed1).toHaveBeenCalledTimes(2)
    expect(changed2).toHaveBeenCalledTimes(1)
  })

  it('publishes a complete native control model for a clean, detached and blocked checkout', async () => {
    const { call, overview } = await setupPlugin()
    const workspace = { workspacePath: repo }
    expect(await call(['env', 'status'], {})).toMatchObject({
      tone: 'success',
      fields: expect.arrayContaining([expect.objectContaining({ labelKey: 'settings.status.worktrees_root_label' })])
    })
    expect((await overview()).actions.map(({ ref }) => ref)).toEqual(['review', 'push'])
    expect(
      await call(['branch', 'inspectSwitch'], {
        ...workspace,
        targetKind: 'local',
        targetRef: 'refs/heads/feat/worktree-a'
      })
    ).toMatchObject({ action: 'blocked' })
    await writeFile(path.join(repo, 'a.txt'), 'pending')
    expect(
      await call(['branch', 'inspectSwitch'], { ...workspace, targetKind: 'local', targetRef: 'refs/heads/main' })
    ).toMatchObject({ action: 'confirm', dirtyCount: 1 })
    sh(repo, 'checkout', '--detach')
    const detached = await overview()
    expect(detached.actions.map(({ ref }) => ref)).toEqual(['review', 'commit'])
    expect(review(detached).target).toBeNull()
  })

  it('preserves project choices and unrelated options while keeping forks independent', async () => {
    const { call } = await setupPlugin()
    const project = { workspaceId: 'example' }
    await call(['project', 'setDefaultMode'], { ...project, mode: 'worktree' })
    const options = {
      baseRef: 'refs/heads/main',
      fetchRemote: 'origin',
      fetchRef: 'refs/heads/main',
      preferRemote: true
    }
    await call(['refs', 'setBaseDefault'], { ...project, options })
    expect(await call(['project', 'getDefaultMode'], project)).toMatchObject({
      mode: 'worktree',
      options: expect.arrayContaining([expect.objectContaining({ value: 'worktree' })])
    })
    const query = { ...project, parentPath: repo, options: { branch: 'mine' } }
    expect(await call(['refs', 'getBaseDefaults'], query)).toMatchObject({
      persist: true,
      defaulted: true,
      usingRemote: true,
      label: 'origin/main',
      retained: { branch: 'mine' },
      options
    })
    const fork = await call(['refs', 'getBaseDefaults'], { ...query, intent: 'fork' })
    expect(fork).toMatchObject({ persist: false, retained: { branch: 'mine' } })
    expect(fork).not.toHaveProperty('options')
    expect(
      await call(['refs', 'getBaseDefaults'], {
        ...query,
        options: { ...query.options, baseRef: 'refs/heads/features/one' }
      })
    ).toMatchObject({ label: 'features/one', retained: { branch: 'mine' }, usingRemote: false })
    await expect(call(['project', 'setDefaultMode'], { ...project, mode: 'unknown' })).rejects.toThrow()
  })

  it('round-trips a selected scope to its patch and preserves the base chosen for this session', async () => {
    const { call } = await setupPlugin()
    const workspacePath = repo
    const input = { workspacePath, sessionId: 's1' }
    const scopes = async (history = false) =>
      (await call(['changes', 'scopes'], { ...input, history })) as {
        id: string
        kind: string
        labelKey: string
        badge?: string
        comparisonRef?: { label: string }
      }[]
    await call(['changes', 'setTargetBranch'], { ...input, targetBranch: 'refs/heads/main' })
    expect((await scopes())[0].comparisonRef).toEqual({ value: 'refs/heads/main', label: 'main' })
    await writeFile(path.join(repo, 'a.txt'), 'staged line\n')
    sh(repo, 'add', 'a.txt')
    await writeFile(path.join(repo, 'new.txt'), 'new line\n')
    const pending = (await scopes()).filter((item) => item.kind === 'workspace')
    expect(pending.map((item) => [item.labelKey, item.badge])).toEqual([
      ['changes.scope.working', '2'],
      ['changes.scope.staged', '1'],
      ['changes.scope.unstaged', '1']
    ])
    const scopeId = pending[1].id
    expect(await call(['changes', 'summary'], { workspacePath, scopeId })).toMatchObject([
      { path: 'a.txt', kind: 'modified' }
    ])
    expect(
      await call(['changes', 'fileDiff'], { workspacePath, scopeId, filePath: 'a.txt', kind: 'modified' })
    ).toMatchObject({ format: 'patch', patch: expect.stringContaining('+staged line') })
    expect((await scopes(true)).some((item) => item.kind === 'snapshot')).toBe(true)
    await call(['changes', 'setTargetBranch'], { ...input, targetBranch: 'refs/heads/feat/current' })
    expect((await scopes()).some((item) => item.kind === 'comparison')).toBe(false)
    expect(await call(['changes', 'summary'], { workspacePath, scopeId: 'vcs:target:%' })).toEqual([])
    await expect(
      call(['changes', 'fileDiff'], { workspacePath, scopeId: 'broken', filePath: 'a.txt', kind: 'modified' })
    ).rejects.toThrow()
  })

  it('refuses stale, unknown, empty and path-specific submissions without committing the staged index', async () => {
    const { call, overview } = await setupPlugin()
    await writeFile(path.join(repo, 'a.txt'), 'not yet approved')
    sh(repo, 'add', 'a.txt')
    const before = sh(repo, 'rev-parse', 'HEAD')
    const input = { ...review(await overview()), message: 'save' }
    await expect(call(['changes', 'execute'], { ...input, message: '   ' })).rejects.toThrow(/missing/i)
    await expect(call(['changes', 'execute'], { ...input, paths: ['a.txt'] })).rejects.toThrow()
    await expect(call(['changes', 'execute'], { ...input, actionId: 'other' })).rejects.toThrow(/available/i)
    await expect(call(['changes', 'execute'], { ...input, paths: [] })).rejects.toThrow()
    sh(repo, 'checkout', 'main')
    await expect(call(['changes', 'execute'], input)).rejects.toThrow(/changed/i)
    expect(sh(repo, 'rev-parse', 'HEAD')).toBe(before)
    expect(sh(repo, 'diff', '--cached', '--name-only')).toBe('a.txt')
  })

  it('rejects a detached commit and push before touching the index or creating a commit', async () => {
    const { call, overview } = await setupPlugin()
    sh(repo, 'checkout', '--detach')
    await writeFile(path.join(repo, 'a.txt'), 'detached edit')
    sh(repo, 'add', 'a.txt')
    const before = sh(repo, 'rev-parse', 'HEAD')
    await expect(
      call(['changes', 'execute'], {
        ...review(await overview()),
        message: 'do not commit',
        actionId: 'commit-push',
        target: null
      })
    ).rejects.toThrow(/detached/i)
    expect(sh(repo, 'rev-parse', 'HEAD')).toBe(before)
    expect(sh(repo, 'diff', '--cached', '--name-only')).toBe('a.txt')
  })

  it('confirms all local changes in a single revision and establishes a remote branch', async () => {
    const { call, emit, overview } = await setupPlugin()
    await writeFile(path.join(repo, 'a.txt'), 'publish')
    await writeFile(path.join(repo, 'keep.txt'), 'staged')
    sh(repo, 'add', 'keep.txt')
    await writeFile(path.join(repo, 'new.txt'), 'untracked')
    const result = await call(['changes', 'execute'], {
      ...review(await overview(), 'commit-push'),
      message: 'publish'
    })
    expect(sh(repo, 'show', 'HEAD:new.txt')).toBe('untracked')
    expect(sh(repo, 'show', 'HEAD:a.txt')).toBe('publish')
    expect(sh(repo, 'show', 'HEAD:keep.txt')).toBe('staged')
    const sha = sh(repo, 'rev-parse', 'HEAD')
    expect(result).toMatchObject({
      revision: sha,
      kind: 'success',
      labelKey: 'changes.commit_push.success',
      values: { sha: sha.slice(0, 7) }
    })
    expect(sh(remote, 'rev-parse', 'refs/heads/feat/current')).toBe(sha)
    expect(sh(repo, 'status', '--porcelain')).toBe('')
    expect(emit).toHaveBeenCalledExactlyOnceWith(
      'vcs.changes.updated',
      { workspacePath: repo },
      { workspacePath: repo },
      { source: 'mutation' }
    )
  })

  it('reports a completed commit but never pushes the new branch after a checkout', async () => {
    const { provider, emit, overview } = await setupPlugin()
    await writeFile(path.join(repo, 'a.txt'), 'first')
    sh(repo, 'add', 'a.txt')
    const originalCommit = provider.commit.bind(provider)
    vi.spyOn(provider, 'commit').mockImplementationOnce(async (...args) => {
      const result = await originalCommit(...args)
      sh(repo, 'checkout', 'main')
      return result
    })
    const push = vi.spyOn(provider, 'push')
    const result = await executeAction(
      provider,
      { ...review(await overview(), 'commit-push'), message: 'first' },
      new AbortController().signal
    )
    expect(result).toMatchObject({
      revision: sh(repo, 'rev-parse', 'feat/current'),
      kind: 'partial',
      labelKey: 'changes.push.branch_changed'
    })
    expect(push).not.toHaveBeenCalled()
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('does not push another commit made on the same branch after the menu opened', async () => {
    const { provider } = await setupPlugin()
    const status = await provider.getStatus(repo)
    const push = vi.spyOn(provider, 'push').mockResolvedValue(undefined)
    const revision = reviewRevision(repo, status, [])
    sh(repo, 'commit', '--allow-empty', '-m', 'changed while open')
    await expect(
      executeAction(
        provider,
        { workspacePath: repo, actionId: 'push', target: 'feat/current', revision },
        new AbortController().signal
      )
    ).rejects.toThrow(/changed/i)
    expect(push).not.toHaveBeenCalled()
  })

  it('does not publish another branch when the displayed branch is stale', async () => {
    const { provider } = await setupPlugin()
    const push = vi.spyOn(provider, 'push')
    await expect(
      executeAction(
        provider,
        { workspacePath: repo, actionId: 'push', target: 'main', revision: 'stale' },
        new AbortController().signal
      )
    ).rejects.toThrow(/changed/i)
    expect(push).not.toHaveBeenCalled()
  })

  it.each(['repo', 'wt-a'])('only skips a corrupt index for the current local branch in %s', async (directory) => {
    const { call } = await setupPlugin()
    const workspacePath = path.join(tmp, directory)
    const targetRef = sh(workspacePath, 'symbolic-ref', 'HEAD')
    const head = sh(workspacePath, 'rev-parse', 'HEAD')
    const indexPath = path.resolve(workspacePath, sh(workspacePath, 'rev-parse', '--git-path', 'index'))
    const original = await readFile(indexPath)
    const truncated = Buffer.from('4449524300000002', 'hex')
    const expected = {
      isCurrent: true,
      checkedOutInWorktree: false,
      dirtyCount: 0,
      targetBranchName: targetRef.slice('refs/heads/'.length)
    }

    try {
      await writeFile(indexPath, truncated)
      await expect(inspectBranchSwitch(git, workspacePath, targetRef, 'local')).resolves.toEqual(expected)
      await expect(
        call(['branch', 'inspectSwitch'], { workspacePath, targetRef, targetKind: 'local' })
      ).resolves.toEqual({ action: 'current', targetBranchName: expected.targetBranchName })
      expect(sh(workspacePath, 'symbolic-ref', 'HEAD')).toBe(targetRef)
      expect(sh(workspacePath, 'rev-parse', 'HEAD')).toBe(head)
      expect(await readFile(indexPath)).toEqual(truncated)

      await expect(inspectBranchSwitch(git, workspacePath, 'main', 'local')).rejects.toThrow(/index file/)
      await expect(
        inspectBranchSwitch(git, workspacePath, 'refs/remotes/origin/origin-only', 'remote')
      ).rejects.toThrow(/index file/)
      await expect(inspectBranchSwitch(git, workspacePath, 'refs/heads/-f', 'local')).rejects.toThrow(/Invalid Git ref/)
    } finally {
      await writeFile(indexPath, original)
    }

    await writeFile(path.join(workspacePath, 'draft.txt'), 'draft')
    expect(await inspectBranchSwitch(git, workspacePath, 'main', 'local')).toMatchObject({
      dirtyCount: 1,
      isCurrent: false
    })
    await switchBranch(git, workspacePath, 'main', 'local', 'normal')
    expect(sh(workspacePath, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main')
    expect(await readFile(path.join(workspacePath, 'draft.txt'), 'utf8')).toBe('draft')
  })

  it('serves a cached branch only for its checkout, and invalidates stale refs after checkout or live inspection', async () => {
    const { call, provider } = await setupPlugin()
    const branch = (workspacePath: string, readMode: 'prefer-cache' | 'refresh' = 'prefer-cache') =>
      call(['refs', 'getCurrentBranch'], { workspacePath, readMode })

    expect(await branch(repo)).toEqual({ branch: 'feat/current' })
    sh(repo, 'checkout', 'main')
    expect(await branch(repo)).toEqual({ branch: 'feat/current', shouldRevalidate: true })
    expect(await branch(path.join(tmp, 'wt-a'))).toEqual({ branch: 'feat/worktree-a' })
    expect(await branch(repo, 'refresh')).toEqual({ branch: 'main' })

    await provider.checkoutBranch(repo, { branch: 'feat/current' })
    expect(await branch(repo)).toEqual({ branch: 'feat/current' })
    await call(['branch', 'switch'], {
      workspacePath: repo,
      targetRef: 'refs/heads/main',
      targetKind: 'local',
      strategy: 'normal'
    })
    const listInput = { parentPath: repo, limit: REF_LIST_LIMIT }
    const pickerInput = { workspacePath: repo, readMode: 'prefer-cache', preloadLimit: REF_LIST_LIMIT }
    expect(await call(['refs', 'getCurrentBranch'], pickerInput)).toEqual({ branch: 'main' })
    const page = await call(['refs', 'listRefs'], listInput)
    expect(page).toMatchObject({
      currentBranch: 'main',
      items: expect.arrayContaining([
        expect.objectContaining({
          local: expect.objectContaining({ isCurrent: true, base: expect.objectContaining({ label: 'main' }) })
        })
      ])
    })
    expect(await call(['refs', 'getCachedRefs'], listInput)).toMatchObject({ currentBranch: 'main' })
    sh(repo, 'checkout', 'feat/current')
    const target = { workspacePath: repo, targetRef: 'refs/heads/feat/current', targetKind: 'local' }
    expect(await call(['branch', 'inspectSwitch'], target)).toMatchObject({ action: 'current' })
    expect(await call(['refs', 'getCachedRefs'], listInput)).toBeNull()
  })

  it('inspects dirty working trees and linked worktrees before switching', async () => {
    expect(await inspectBranchSwitch(git, repo, 'refs/heads/feat/current', 'local')).toMatchObject({
      isCurrent: true,
      checkedOutInWorktree: false
    })
    expect(await inspectBranchSwitch(git, repo, 'main', 'local')).toEqual({
      isCurrent: false,
      dirtyCount: 0,
      checkedOutInWorktree: false,
      targetBranchName: 'main'
    })

    expect(await inspectBranchSwitch(git, repo, 'feat/worktree-a', 'local')).toEqual({
      isCurrent: false,
      dirtyCount: 0,
      checkedOutInWorktree: true,
      targetBranchName: 'feat/worktree-a'
    })

    await writeFile(path.join(repo, 'untracked.txt'), 'draft')
    expect(await inspectBranchSwitch(git, repo, 'refs/remotes/origin/origin-only', 'remote')).toEqual({
      isCurrent: false,
      dirtyCount: 1,
      checkedOutInWorktree: false,
      targetBranchName: 'origin-only'
    })
    expect(await inspectBranchSwitch(git, repo, 'refs/heads/feat/worktree-a', 'local')).toEqual({
      isCurrent: false,
      dirtyCount: 1,
      checkedOutInWorktree: true,
      targetBranchName: 'feat/worktree-a'
    })
  })

  it('switches clean/remote branches, stashes dirty work on request, and never force-overwrites conflicts', async () => {
    expect(await switchBranch(git, repo, 'main', 'local', 'normal')).toEqual({ branch: 'main', stashed: false })
    expect(await switchBranch(git, repo, 'origin/origin-only', 'remote', 'normal')).toEqual({
      branch: 'origin-only',
      stashed: false
    })
    expect(await switchBranch(git, repo, 'main', 'local', 'normal')).toEqual({ branch: 'main', stashed: false })

    // Untracked file colliding with file added on target branch: non-forced carry fails cleanly without overwriting
    await writeFile(path.join(repo, 'b.txt'), 'local-uncommitted')
    await expect(switchBranch(git, repo, 'origin-only', 'local', 'normal')).rejects.toThrow()
    expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(await readFile(path.join(repo, 'b.txt'), 'utf8')).toBe('local-uncommitted')

    // Stash strategy safely stashes changes (including untracked) and switches cleanly
    expect(await switchBranch(git, repo, 'origin-only', 'local', 'stash')).toEqual({
      branch: 'origin-only',
      stashed: true
    })
    expect(sh(repo, 'stash', 'list')).toContain('Cherry Studio: switch to origin-only')
  })

  it('rejects option-like or nonexistent refs and preserves pre-existing stash on failure', async () => {
    for (const badRef of ['--force', '-f', 'main..origin/main', 'has space', '']) {
      await expect(switchBranch(git, repo, badRef, 'local', 'normal')).rejects.toThrow(/Invalid Git ref/)
    }
    await expect(switchBranch(git, repo, 'does-not-exist', 'local', 'normal')).rejects.toThrow(/Local branch not found/)
    await expect(switchBranch(git, repo, 'origin/does-not-exist', 'remote', 'normal')).rejects.toThrow(
      /Remote branch not found/
    )

    // Create an existing local target branch tracking `b.txt`, plus a pre-existing stash on `main`.
    sh(repo, 'checkout', '-b', 'tracks-b')
    await writeFile(path.join(repo, 'b.txt'), 'tracked-b')
    sh(repo, 'add', 'b.txt')
    sh(repo, 'commit', '-m', 'track b.txt')
    sh(repo, 'checkout', 'main')

    await writeFile(path.join(repo, 'a.txt'), 'preexisting-stash')
    sh(repo, 'stash', 'push', '-m', 'preexisting')
    const preexistingOid = sh(repo, 'rev-parse', '--verify', 'refs/stash')

    await writeFile(path.join(repo, '.gitignore'), 'b.txt\n')
    sh(repo, 'add', '.gitignore')
    sh(repo, 'commit', '-m', 'ignore b.txt')
    await writeFile(path.join(repo, 'b.txt'), 'ignored-colliding-file')
    await writeFile(path.join(repo, 'a.txt'), 'staged-v1')
    sh(repo, 'add', 'a.txt')
    await writeFile(path.join(repo, 'a.txt'), 'worktree-v2')

    // Switch fails on ignored file collision; temporary stash pops with `--index`, keeping preexisting stash intact.
    await expect(switchBranch(git, repo, 'refs/heads/tracks-b', 'local', 'stash')).rejects.toThrow()
    expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(sh(repo, 'rev-parse', '--verify', 'refs/stash')).toBe(preexistingOid)
    expect(shExact(repo, 'show', ':a.txt')).toBe('staged-v1')
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('worktree-v2')
    expect(await readFile(path.join(repo, 'b.txt'), 'utf8')).toBe('ignored-colliding-file')
  })

  it('rejects switching when current branch ignores a file that target branch tracks and preserves local file', async () => {
    sh(repo, 'checkout', '-b', 'tracks-env')
    await writeFile(path.join(repo, '.env'), 'SECRET=from-target\n')
    sh(repo, 'add', '-f', '.env')
    sh(repo, 'commit', '-m', 'track .env')

    sh(repo, 'checkout', 'main')
    await writeFile(path.join(repo, '.gitignore'), '.env\n')
    sh(repo, 'add', '.gitignore')
    sh(repo, 'commit', '-m', 'ignore .env')
    await writeFile(path.join(repo, '.env'), 'LOCAL_SECRET=keep-me\n')

    await expect(switchBranch(git, repo, 'tracks-env', 'local', 'normal')).rejects.toThrow()
    expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(await readFile(path.join(repo, '.env'), 'utf8')).toBe('LOCAL_SECRET=keep-me\n')
  })

  it('keeps checkout collision refusal intact even when XDG_CONFIG_HOME git/ignore ignores .env', async () => {
    const customXdg = path.join(tmp, 'xdg-config')
    await mkdir(path.join(customXdg, 'git'), { recursive: true })
    await writeFile(path.join(customXdg, 'git', 'ignore'), '.env\n')

    const xdgGit = createGit({
      shellEnv: async () => ({ ...cleanShellEnv, XDG_CONFIG_HOME: customXdg }),
      findExecutable: async (name) => (name === 'git' ? gitPath : null)
    })

    shWithEnv(repo, { XDG_CONFIG_HOME: customXdg }, 'checkout', '-b', 'xdg-tracks-env')
    await writeFile(path.join(repo, '.env'), 'SECRET=from-target\n')
    shWithEnv(repo, { XDG_CONFIG_HOME: customXdg }, 'add', '-f', '.env')
    shWithEnv(repo, { XDG_CONFIG_HOME: customXdg }, 'commit', '-m', 'track .env under xdg ignore')

    shWithEnv(repo, { XDG_CONFIG_HOME: customXdg }, 'checkout', 'main')
    await writeFile(path.join(repo, '.env'), 'LOCAL_XDG_SECRET=keep-me\n')

    await expect(switchBranch(xdgGit, repo, 'refs/heads/xdg-tracks-env', 'local', 'normal')).rejects.toThrow()
    expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(await readFile(path.join(repo, '.env'), 'utf8')).toBe('LOCAL_XDG_SECRET=keep-me\n')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture uses a POSIX shell hook.
  it.skipIf(process.platform === 'win32')(
    'preserves the temporary stash without popping onto the new branch when a post-checkout hook fails',
    async () => {
      const hookPath = path.join(repo, '.git', 'hooks', 'post-checkout')
      await writeFile(hookPath, '#!/bin/sh\nexit 1\n')
      await chmod(hookPath, 0o755)

      await writeFile(path.join(repo, 'a.txt'), 'staged-before-hook')
      sh(repo, 'add', 'a.txt')
      await writeFile(path.join(repo, 'a.txt'), 'unstaged-before-hook')

      await expect(switchBranch(git, repo, 'refs/heads/main', 'local', 'stash')).rejects.toThrow(
        /preserved in Git stash/
      )
      expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
      expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('a')
      expect(sh(repo, 'stash', 'list')).toContain('Cherry Studio: switch to main')
      expect(shExact(repo, 'show', 'refs/stash:a.txt')).toBe('unstaged-before-hook')
      expect(shExact(repo, 'show', 'refs/stash^2:a.txt')).toBe('staged-before-hook')
    }
  )

  it('ignores inherited GIT_DIR and GIT_WORK_TREE so operations always target workspacePath', async () => {
    const repoA = path.join(tmp, 'repo-a')
    const repoB = path.join(tmp, 'repo-b')
    await mkdir(repoA)
    await mkdir(repoB)

    sh(repoA, 'init', '-b', 'main')
    await writeFile(path.join(repoA, 'a.txt'), 'a')
    sh(repoA, 'add', '.')
    sh(repoA, 'commit', '-m', 'init a')
    sh(repoA, 'checkout', '-b', 'branch-a')

    sh(repoB, 'init', '-b', 'branch-b')
    await writeFile(path.join(repoB, 'b.txt'), 'b')
    sh(repoB, 'add', '.')
    sh(repoB, 'commit', '-m', 'init b')

    const compactShellEnv = Object.fromEntries(
      Object.entries({ ...process.env, ...cleanShellEnv }).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      )
    )
    const envAwareGit = createGit({
      shellEnv: async () =>
        Object.fromEntries(
          Object.entries({ ...compactShellEnv, ...process.env }).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string'
          )
        ),
      findExecutable: async (name) => (name === 'git' ? gitPath : null)
    })

    const saved = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE
    }
    process.env.GIT_DIR = path.join(repoB, '.git')
    process.env.GIT_WORK_TREE = repoB
    process.env.GIT_COMMON_DIR = path.join(repoB, '.git')
    process.env.GIT_INDEX_FILE = path.join(repoB, '.git', 'index')
    try {
      const readA = await readRepo(envAwareGit, repoA)
      expect(readA?.root).toBe(repoA)
      expect(await getWorkspaceCurrentBranch(envAwareGit, repoA)).toEqual({ branch: 'branch-a' })
      expect(await switchBranch(envAwareGit, repoA, 'refs/heads/main', 'local', 'normal')).toEqual({
        branch: 'main',
        stashed: false
      })
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }

    expect(sh(repoA, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(sh(repoB, 'symbolic-ref', '--short', 'HEAD')).toBe('branch-b')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture requires distinct directories with and without trailing spaces.
  it.skipIf(process.platform === 'win32')(
    'preserves trailing whitespace in repository directory names across readRepo, currentBranch, and switchBranch',
    async () => {
      const siblingRepo = path.join(tmp, 'project')
      const spacedRepo = path.join(tmp, 'project ')
      await mkdir(siblingRepo)
      await mkdir(spacedRepo)

      sh(siblingRepo, 'init', '-b', 'branch-trimmed')
      await writeFile(path.join(siblingRepo, 'file.txt'), 'trimmed')
      sh(siblingRepo, 'add', '.')
      sh(siblingRepo, 'commit', '-m', 'init trimmed')

      sh(spacedRepo, 'init', '-b', 'branch-space')
      await writeFile(path.join(spacedRepo, 'file.txt'), 'spaced')
      sh(spacedRepo, 'add', '.')
      sh(spacedRepo, 'commit', '-m', 'init spaced')
      sh(spacedRepo, 'branch', 'feature-space')

      expect((await readRepo(git, spacedRepo))?.root).toBe(spacedRepo)
      expect(await getWorkspaceCurrentBranch(git, spacedRepo)).toEqual({ branch: 'branch-space' })
      expect(await switchBranch(git, spacedRepo, 'refs/heads/feature-space', 'local', 'normal')).toEqual({
        branch: 'feature-space',
        stashed: false
      })
      expect(sh(spacedRepo, 'symbolic-ref', '--short', 'HEAD')).toBe('feature-space')
      expect(sh(siblingRepo, 'symbolic-ref', '--short', 'HEAD')).toBe('branch-trimmed')
    }
  )

  it('rejects qualified option-like refs across inspectBranchSwitch and switchBranch without altering staged or unstaged edits', async () => {
    sh(repo, 'checkout', 'main')
    sh(repo, 'update-ref', 'refs/heads/-f', sh(repo, 'rev-parse', 'HEAD'))
    sh(repo, 'update-ref', 'refs/remotes/origin/-f', sh(repo, 'rev-parse', 'HEAD'))

    await writeFile(path.join(repo, 'a.txt'), 'staged-edit')
    sh(repo, 'add', 'a.txt')
    await writeFile(path.join(repo, 'a.txt'), 'unstaged-edit')

    for (const [ref, kind] of [
      ['refs/heads/-f', 'local'],
      ['refs/remotes/origin/-f', 'remote'],
      ['origin/-f', 'remote']
    ] as const) {
      await expect(inspectBranchSwitch(git, repo, ref, kind)).rejects.toThrow(/Invalid Git ref/)
      await expect(switchBranch(git, repo, ref, kind, 'normal')).rejects.toThrow(/Invalid Git ref/)
      await expect(switchBranch(git, repo, ref, kind, 'stash')).rejects.toThrow(/Invalid Git ref/)
      expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
      expect(shExact(repo, 'show', ':a.txt')).toBe('staged-edit')
      expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('unstaged-edit')
    }

    // Also confirm rejection on remote option-like target when no local branch `-f` exists.
    sh(repo, 'update-ref', '-d', 'refs/heads/-f')
    await expect(switchBranch(git, repo, 'refs/remotes/origin/-f', 'remote', 'normal')).rejects.toThrow(
      /Invalid Git ref/
    )
    expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(shExact(repo, 'show', ':a.txt')).toBe('staged-edit')
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('unstaged-edit')
  })

  it('retains real branches ending in /HEAD while filtering symbolic remote HEAD pointers', async () => {
    sh(repo, 'branch', 'release/HEAD', 'main')
    sh(repo, 'push', 'origin', 'release/HEAD')

    const res = await listGitRefs(git, repo, { limit: 500 })
    const refNames = res.items.map((item) => item.ref)

    expect(refNames).toContain('refs/heads/release/HEAD')
    expect(refNames).toContain('refs/remotes/origin/release/HEAD')
    expect(refNames).not.toContain('refs/remotes/origin/HEAD')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture requires POSIX embedded-newline directory names.
  it.skipIf(process.platform === 'win32')(
    'preserves embedded newlines in repository paths when another repo exists at the preceding prefix',
    async () => {
      const prefixRepo = path.join(tmp, 'prefix')
      const newlineRepo = path.join(tmp, 'prefix\nnested')
      await mkdir(prefixRepo)
      await mkdir(newlineRepo)

      sh(prefixRepo, 'init', '-b', 'repo-a')
      await writeFile(path.join(prefixRepo, 'a.txt'), 'a')
      sh(prefixRepo, 'add', '.')
      sh(prefixRepo, 'commit', '-m', 'init a')

      sh(newlineRepo, 'init', '-b', 'repo-b')
      await writeFile(path.join(newlineRepo, 'b.txt'), 'b')
      sh(newlineRepo, 'add', '.')
      sh(newlineRepo, 'commit', '-m', 'init b')

      const info = await readRepo(git, newlineRepo)
      expect(info?.root).toBe(newlineRepo)
      expect(await getWorkspaceCurrentBranch(git, newlineRepo)).toEqual({ branch: 'repo-b' })
    }
  )

  it('rejects switching to a remote branch when the matching local branch tracks another remote or none', async () => {
    const upstreamRemote = path.join(tmp, 'upstream.git')
    await mkdir(upstreamRemote)
    sh(upstreamRemote, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'upstream', upstreamRemote)
    sh(repo, 'push', 'upstream', 'main')

    await expect(switchBranch(git, repo, 'refs/remotes/upstream/main', 'remote', 'normal')).rejects.toThrow(
      /already exists and tracks origin\/main, not upstream\/main/
    )
    expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('feat/current')

    await writeFile(path.join(repo, 'dirty.txt'), 'keep me\n')
    await expect(switchBranch(git, repo, 'refs/remotes/upstream/main', 'remote', 'stash')).rejects.toThrow(
      /already exists and tracks origin\/main/
    )
    expect(() => sh(repo, 'rev-parse', '--verify', '--quiet', 'refs/stash')).toThrow()
    expect(await readFile(path.join(repo, 'dirty.txt'), 'utf8')).toBe('keep me\n')

    expect(await switchBranch(git, repo, 'refs/remotes/origin/main', 'remote', 'normal')).toEqual({
      branch: 'main',
      stashed: false
    })

    sh(repo, 'checkout', 'feat/current')
    sh(repo, 'branch', '--unset-upstream', 'main')
    await expect(switchBranch(git, repo, 'refs/remotes/origin/main', 'remote', 'normal')).rejects.toThrow(
      /already exists and does not track a remote branch, not origin\/main/
    )
  })
})

function ref(name: string, opts: Partial<Omit<GitRefItem, 'ref' | 'name'>> = {}): GitRefItem {
  return {
    ref: name,
    name,
    kind: opts.kind ?? 'local',
    isCurrent: opts.isCurrent ?? false,
    isDefault: opts.isDefault ?? false,
    isWorktree: opts.isWorktree ?? false
  }
}

describe('groupGitRefs', () => {
  it('keeps one row per branch and retains every qualified source across remotes', () => {
    const local = ref('feat/topic')
    const origin = ref('origin/feat/topic', { kind: 'remote' })
    const upstream = ref('upstream/feat/topic', { kind: 'remote' })
    const current = ref('feat/current', { isCurrent: true })
    const defaultBranch = ref('main', { isDefault: true })
    const other = ref('origin/topic', { kind: 'remote' })
    expect(groupGitRefs([current, defaultBranch, other, origin, local, upstream], upstream.ref)).toEqual([
      { name: 'feat/current', local: current, remotes: [] },
      { name: 'main', local: defaultBranch, remotes: [] },
      { name: 'feat/topic', local, remotes: [origin, upstream] },
      { name: 'topic', remotes: [other] }
    ])
  })

  it('pins the exact qualified ref even when a local name looks like a remote ref', () => {
    const remote = { ...ref('origin/release', { kind: 'remote' }), ref: 'refs/remotes/origin/release' }
    const local = { ...ref(remote.ref), ref: 'refs/heads/' + remote.ref }
    expect(groupGitRefs([local, remote], remote.ref).map((row) => row.name)).toEqual(['release', remote.ref])
  })
})

import { expect, it, vi } from 'vitest'

import type { SurfaceScope } from '@cherrystudio/plugin-sdk/server'

import en from '../../locales/en-us.json'
import zh from '../../locales/zh-cn.json'
import type { GitHubAdapter } from '../githubAdapter'
import { reviewFiles } from '../reviewDraft'
import { createReviewSurfaces, type ReviewTarget } from '../surfaces'

const repo = { host: 'github.com', owner: 'CherryHQ', repo: 'studio' }
const selected = { ...repo, number: 42, account: 'github.com::alice' }
const scope: SurfaceScope = {
  sessionId: 's',
  workspacePath: '/repo',
  workspaceId: 'w',
  environmentId: null,
  locale: 'en-us'
}
const signal = new AbortController().signal

function fixture(branchState: 'OPEN' | 'CLOSED' | null = 'OPEN') {
  let failed = 2
  const auth = {
    installed: true,
    authenticated: true,
    host: repo.host,
    username: 'alice',
    version: null,
    binaryPath: 'gh'
  }
  const workspace = vi.fn(async () => ({
    ...repo,
    isGitHubRepo: true,
    ghInstalled: true,
    ghAuthenticated: true,
    pr: branchState
      ? {
          number: 42,
          state: branchState,
          title: 'Use snapshots',
          checksFailed: failed,
          checksPending: 0,
          checksPassed: 4
        }
      : null
  }))
  const detail = {
    ...repo,
    number: 42,
    title: 'Use snapshots',
    checks: [],
    headRefOid: 'a'.repeat(40),
    baseRefOid: 'b'.repeat(40)
  }
  const file = { diff: '@@ -1 +1 @@', truncated: false, commitOid: detail.headRefOid }
  const getRepoPullRequestDetail = vi.fn(async (_owner: string, _repo: string, _number: number) => detail)
  const getRepoPullRequestDiff = vi.fn(async () => file)
  const runStackedAction = vi.fn()
  const getAuthStatus = vi.fn(async (_signal: AbortSignal, _force?: boolean) => auth)
  const getPrArtifactCredential = vi.fn(async () => 'first-login')
  const adapter = {
    runStackedAction,
    getAuthStatus,
    getPrArtifactCredential,
    getWorkspaceStatus: workspace,
    getRepoPullRequestDetail,
    getRepoPullRequestDiff
  } as unknown as GitHubAdapter
  const bound = vi.fn(async (): Promise<ReviewTarget[]> => [])
  const surfaces = createReviewSurfaces(adapter, bound, { 'en-us': en, 'zh-cn': zh })
  return {
    adapter,
    auth,
    getAuthStatus,
    getPrArtifactCredential,
    bound,
    runStackedAction,
    surfaces,
    workspace,
    getRepoPullRequestDetail,
    getRepoPullRequestDiff,
    detail,
    file,
    pass: () => {
      failed = 0
    }
  }
}

it('projects one workspace read into a badge and a GenUI action tied to the exact repository and pull request', async () => {
  const { workspace, surfaces, pass } = fixture()
  const summary = await surfaces.read(scope, signal)
  expect(workspace).toHaveBeenCalledTimes(1)
  expect(summary.badge).toMatchObject({ tone: 'error', label: '#42 · 2 checks failed' })
  expect(summary.badge?.content?.elements).toContainEqual(
    expect.objectContaining({ type: 'Text', props: expect.objectContaining({ text: '#42' }) })
  )
  const button = summary.summary?.elements.find((node) => node.type === 'Button')
  expect(button?.props).toMatchObject({ actionRef: summary.actions[0].ref })
  expect(summary.actions[0].target).toEqual(selected)
  expect(JSON.stringify(summary.summary)).not.toContain(selected.account)
  expect(summary.summaryCount).toBe(1)
  expect(summary.summary?.elements.some((node) => node.type === 'Table')).toBe(false)
  expect(summary.summary?.elements.find((node) => node.type === 'Icon')?.props).toMatchObject({ tone: 'error' })
  expect(summary.header?.elements.find((node) => node.type === 'Button')?.props).toMatchObject({
    label: en['header.quick.view_pr'],
    actionRef: summary.actions[0].ref
  })
  pass()
  const next = await surfaces.read({ ...scope, locale: 'zh-cn' }, signal)
  expect(next.badge?.tone).toBe('success')
  expect(next.actions[0]).toEqual(summary.actions[0])
  expect(JSON.stringify(next.header)).toContain(zh['header.quick.view_pr'])
  expect(JSON.stringify(next.summary)).toContain(zh['pr.checks.state.success'])
})
it('offers creation on an empty branch without treating a saved review as the current PR', async () => {
  const { workspace, bound, surfaces } = fixture(null)
  bound.mockResolvedValue([{ ...repo, number: 42 }])
  const branch = await surfaces.read(scope, signal)
  const create = branch.header?.elements.find((node) => node.type === 'Button')
  expect(create?.props.label).toBe(en['header.quick.create_pr'])
  expect(branch.actions.find((action) => action.ref === create?.props.actionRef)?.route).toBe('create')
  expect(branch.summaryCount).toBe(1)
  workspace.mockResolvedValue({ ...(await workspace()), isGitHubRepo: false })
  const saved = await surfaces.read(scope, signal)
  expect(saved.header).toBeUndefined()
  expect(saved.actions.map((action) => action.route)).toEqual(['detail'])
})

it('shows a closed pull request in the list but offers creation for the current branch', async () => {
  const { surfaces } = fixture('CLOSED')
  const reading = await surfaces.read(scope, signal)
  expect(reading.header?.elements.find((node) => node.type === 'Button')?.props.label).toBe(
    en['header.quick.create_pr']
  )
  expect(reading.summaryCount).toBe(1)
  expect(reading.summary?.elements.find((node) => node.type === 'Button')?.props.label).toContain(en['pr.state.closed'])
  expect(reading.actions.map((action) => action.route)).toEqual(['detail', 'create'])
})

it('retires the live identity on a new login while keeping session history scoped to the same viewer', async () => {
  const { surfaces, getPrArtifactCredential, bound } = fixture()
  const original = await surfaces.identity(signal)
  expect(await surfaces.identity(signal)).toBe(original)
  getPrArtifactCredential.mockResolvedValue('second-login')
  expect(await surfaces.identity(signal)).not.toBe(original)
  const next = await surfaces.read(scope, signal)
  expect(bound).toHaveBeenCalledWith(scope.sessionId, 'github.com::alice')
  expect(JSON.stringify(next)).not.toContain('second-login')
  getPrArtifactCredential.mockRejectedValueOnce(new Error('No active login'))
  await expect(surfaces.identity(signal)).rejects.toThrow('No active login')
})

it('observes a viewer switch even while the ordinary auth cache still reports the previous viewer', async () => {
  const { surfaces, auth, getAuthStatus } = fixture()
  const original = await surfaces.identity(signal)
  getAuthStatus.mockImplementation(async (_, force) => (force ? { ...auth, username: 'bob' } : auth))
  expect(await surfaces.identity(signal)).not.toBe(original)
})

it('discards a signed-out workspace without loading any reviews or session history', async () => {
  const { surfaces, auth, bound, getRepoPullRequestDetail } = fixture()
  const before = await surfaces.identity(signal)
  auth.authenticated = false
  expect(await surfaces.identity(signal)).not.toBe(before)
  expect((await surfaces.read(scope, signal)).actions).toEqual([])
  expect(bound).not.toHaveBeenCalled()
  await expect(
    surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: selected }, signal)
  ).rejects.toThrow()
  expect(getRepoPullRequestDetail).not.toHaveBeenCalled()
})

it('rejects an unknown page destination even for a valid review target', async () => {
  const { surfaces, getRepoPullRequestDetail } = fixture()
  await expect(
    surfaces.readPage!({ route: 'other', scope, locale: 'en-us', target: selected }, signal)
  ).rejects.toThrow('Invalid page')
  expect(getRepoPullRequestDetail).not.toHaveBeenCalled()
})

it('reads only the selected pull request and rejects a different repository, head or unpinned diff', async () => {
  const { surfaces, getRepoPullRequestDetail, getRepoPullRequestDiff, file, detail } = fixture()
  const page = () => surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: selected }, signal)
  expect(await page()).toMatchObject({ number: 42, headRefOid: detail.headRefOid, files: [] })
  expect(getRepoPullRequestDetail).toHaveBeenCalledWith('CherryHQ', 'studio', 42, signal, true, 'github.com')
  expect(getRepoPullRequestDiff).toHaveBeenCalledWith('CherryHQ', 'studio', 42, undefined, signal, false, {
    baseRefOid: detail.baseRefOid,
    headRefOid: detail.headRefOid,
    pinnedHost: 'github.com'
  })
  file.commitOid = 'b'.repeat(40)
  await expect(page()).rejects.toThrow()
  detail.repo = 'other'
  await expect(page()).rejects.toThrow()
  expect(getRepoPullRequestDiff).toHaveBeenCalledTimes(2)
})

it('refuses both a selection from another viewer and a different viewer in the detail response', async () => {
  const { surfaces, auth, getRepoPullRequestDetail, getRepoPullRequestDiff, detail } = fixture()
  const page = () => surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: selected }, signal)
  auth.username = 'bob'
  await expect(page()).rejects.toThrow('Invalid page')
  expect(getRepoPullRequestDetail).not.toHaveBeenCalled()
  auth.username = 'alice'
  Object.assign(detail, { viewerLogin: 'bob' })
  await expect(page()).rejects.toThrow('Pull request changed')
  expect(getRepoPullRequestDiff).not.toHaveBeenCalled()
})

it('merges only the current account’s session bindings and keeps action references stable when the branch changes', async () => {
  const { bound, surfaces, getRepoPullRequestDetail, detail } = fixture()
  bound.mockResolvedValue([
    { ...repo, number: 42 },
    { ...repo, host: 'other.invalid', number: 43 },
    { ...repo, number: 41 }
  ])
  getRepoPullRequestDetail.mockImplementation(async (_owner: string, _repo: string, number: number) => ({
    ...detail,
    number
  }))
  const branch = await surfaces.read(scope, signal)
  expect(bound).toHaveBeenCalledWith(scope.sessionId, 'github.com::alice')
  expect(branch.actions.map(({ target }) => target.number)).toEqual([42, 41])
  expect(getRepoPullRequestDetail).toHaveBeenCalledTimes(1)
  bound.mockResolvedValue([
    { ...repo, number: 41 },
    { ...repo, number: 42 }
  ])
  const remote = await surfaces.read({ ...scope, workspacePath: null }, signal)
  expect(remote.actions.map(({ target }) => target.number)).toEqual([41, 42])
  expect(remote.actions[1]).toEqual(branch.actions[0])
})

it('keeps a failed rollup visible when every fetched check on a saved PR passed', async () => {
  const { bound, surfaces, detail } = fixture()
  bound.mockResolvedValue([{ ...repo, number: 42 }])
  Object.assign(detail, {
    checks: [{ normalizedState: 'SUCCESS' }],
    checksSummary: { total: 1001, passed: 1000, pending: 0, failed: 1, truncated: true, state: 'FAILURE' }
  })
  const reading = await surfaces.read({ ...scope, workspacePath: null }, signal)
  expect(reading.badge).toMatchObject({
    tone: 'error',
    label: '#42 · ' + en['details.pr.checks_failed'].replace('{{count}}', '1')
  })
  expect(reading.summary?.elements.find((node) => node.type === 'Icon')?.props).toMatchObject({ tone: 'error' })
  expect(reading.summary?.elements.find((node) => node.type === 'Button')?.props.label).toContain(
    en['pr.checks.state.failure']
  )
  const page = await surfaces.readPage!({ route: 'detail', scope, target: selected, locale: 'en-us' }, signal)
  expect(page).toMatchObject({ checksSummary: { state: 'FAILURE', total: 1001, truncated: true } })
})
it('keeps the current review actionable when a saved PR disappears, but rejects a complete outage', async () => {
  const { surfaces, bound, getRepoPullRequestDetail } = fixture()
  bound.mockResolvedValue([{ ...repo, number: 41 }])
  getRepoPullRequestDetail.mockRejectedValue(new Error('Inaccessible PR'))
  const result = await surfaces.read(scope, signal)
  expect(result.actions.map(({ target }) => target.number)).toEqual([42])
  expect(result.badge?.tone).toBe('error')
  await expect(surfaces.read({ ...scope, workspacePath: null }, signal)).rejects.toThrow('Inaccessible PR')
  const cancelled = new AbortController()
  getRepoPullRequestDetail.mockImplementationOnce(async () => {
    cancelled.abort(new Error('Session closed'))
    throw new Error('Request cancelled')
  })
  await expect(surfaces.read(scope, cancelled.signal)).rejects.toThrow('Session closed')
})

it('quotes only displayed lines on one side of the issued patch, including the original path on rename', async () => {
  const { surfaces, file, detail } = fixture()
  file.diff = [
    'diff --git a/before.ts b/after.ts',
    'similarity index 88%',
    'rename from before.ts',
    'rename to after.ts',
    '--- a/before.ts',
    '+++ b/after.ts',
    '@@ -5,2 +8,2 @@',
    '-old',
    '+new',
    ' end',
    '@@ -80 +90 @@',
    '-deleted',
    '+inserted'
  ].join('\n')
  const request = { route: 'detail', scope, locale: 'en-us', target: selected }
  const model = await surfaces.readPage!(request, signal)
  detail.headRefOid = 'c'.repeat(40)
  const quote = (side: string, start: number, end: number) =>
    surfaces.preparePageAction!(request, model, { file: 0, side, start, end }, signal)
  const id = 'github.com/CherryHQ/studio#42 ' + 'b'.repeat(40) + '...' + 'a'.repeat(40)
  expect(await quote('left', 5, 6)).toEqual({ kind: 'quote', preview: id + ' "before.ts" LEFT L5–6\nold\nend' })
  expect(await quote('right', 8, 9)).toEqual({ kind: 'quote', preview: id + ' "after.ts" RIGHT L8–9\nnew\nend' })
  await expect(quote('right', 9, 90)).rejects.toThrow()
  await expect(quote('left', 8, 8)).rejects.toThrow()
  await expect(
    surfaces.preparePageAction!(request, model, { file: 0, side: 'right', start: 8, end: 8, text: 'forged' }, signal)
  ).rejects.toThrow()
})

it('quotes complete lines from a truncated comparison but refuses its partial last line', async () => {
  const { surfaces, file } = fixture()
  file.truncated = true
  file.diff = '--- a/file\n+++ b/file\n@@ -0,0 +1,2 @@\n+whole\n+frag'
  const request = { route: 'detail', scope, locale: 'en-us', target: selected }
  const model = await surfaces.readPage!(request, signal)
  const quote = (n: number) =>
    surfaces.preparePageAction!(request, model, { file: 0, side: 'right', start: n, end: n }, signal)
  expect((await quote(1)).preview).toContain('\nwhole')
  await expect(quote(2)).rejects.toThrow()
  expect(reviewFiles(file.diff + '\n', true).files[0].lines.at(-1)?.right).toBe(2)
  expect(reviewFiles(file.diff).files[0].lines.at(-1)?.right).toBe(2)
})

it('preserves whitespace in the old and new paths when attributing a quote', async () => {
  const { surfaces, file } = fixture()
  file.diff = [
    'diff --git a/file b/file',
    '--- a/file',
    '+++ b/file',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git a/file  b/file  ',
    '--- a/file \t',
    '+++ b/file  \t',
    '@@ -1 +1 @@',
    '-x',
    '+y'
  ].join('\n')
  const request = { route: 'detail', scope, locale: 'en-us', target: selected }
  const model = await surfaces.readPage!(request, signal)
  const quote = (file: number, side: string) =>
    surfaces.preparePageAction!(request, model, { file, side, start: 1, end: 1 }, signal)
  expect((await quote(0, 'left')).preview).toContain('"file" LEFT L1–1\na')
  expect((await quote(1, 'left')).preview).toContain('"file " LEFT L1–1\nx')
  expect((await quote(1, 'right')).preview).toContain('"file  " RIGHT L1–1\ny')
})

it('shows rename, mode and binary metadata without assigning line numbers to it', () => {
  const { files } = reviewFiles(
    [
      'diff --git a/old  b/new ',
      'similarity index 100%',
      'rename from old ',
      'rename to new ',
      'diff --git a/run b/run',
      'old mode 100644',
      'new mode 100755',
      'diff --git a/logo b/logo',
      'Binary files a/logo and b/logo differ'
    ].join('\n')
  )
  expect(files.map((f) => f.path)).toEqual(['new ', 'run', 'logo'])
  expect(files[0].previous).toBe('old ')
  for (const [index, info] of [
    'rename from old ',
    'new mode 100755',
    'Binary files a/logo and b/logo differ'
  ].entries()) {
    expect(files[index].lines).toContainEqual({ text: info })
    expect(files[index].lines.some((row) => row.left || row.right)).toBe(false)
  }
})

it('counts only displayed rows toward the review limit', () => {
  const patch = (n: number) => '--- a/f\n+++ b/f\n@@ -0,0 +1,' + n + ' @@\n' + '+x\n'.repeat(n)
  expect(reviewFiles(patch(9999)).clipped).toBe(false)
  const clipped = reviewFiles(patch(10000))
  expect(clipped.clipped).toBe(true)
  expect(clipped.files[0].lines.at(-1)?.right).toBe(9999)
})

it('displays an existing matching pull request instead of offering another creation', async () => {
  const { surfaces, workspace } = fixture()
  workspace.mockResolvedValue({
    ...(await workspace()),
    branch: 'topic',
    hasUpstream: true,
    publishedBranch: true,
    targetBranch: 'main',
    pr: { ...(await workspace()).pr, state: 'OPEN', headRefName: 'topic', baseRefName: 'main' }
  } as Awaited<ReturnType<typeof workspace>>)
  const request = { route: 'create', scope, locale: 'en-us', target: {} }
  const model = await surfaces.readPage!(request, signal)
  expect(model).toMatchObject({ ready: false, existing: 42 })
  await expect(
    surfaces.preparePageAction!(request, model, { title: 'Other', body: '', draft: true }, signal)
  ).rejects.toThrow()
})

it('only prepares PR creation for the branch and repository previously issued', async () => {
  const { surfaces, workspace, runStackedAction } = fixture()
  workspace.mockResolvedValue({
    ...(await workspace()),
    branch: 'topic',
    hasUpstream: true,
    publishedBranch: true,
    targetBranch: 'main'
  } as Awaited<ReturnType<typeof workspace>>)
  const request = { route: 'create', scope, locale: 'en-us', target: {} }
  const model = await surfaces.readPage!(request, signal)
  const intent = { title: 'Fix CI', body: 'What changed', draft: true }
  const command = await surfaces.preparePageAction!(request, model, intent, signal)
  expect(command.preview).toContain('topic → main')
  expect(runStackedAction).not.toHaveBeenCalled()
  if (command.kind !== 'command') throw new Error('Expected PR creation')
  await command.run(signal)
  expect(runStackedAction).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'create_pr',
      expectedRepo: repo,
      expectedBranch: 'topic',
      baseBranch: 'main',
      prTitle: intent.title,
      prBody: intent.body,
      draft: true
    }),
    signal
  )
  await expect(surfaces.preparePageAction!(request, model, { ...intent, branch: 'main' }, signal)).rejects.toThrow()
  await expect(
    surfaces.preparePageAction!(request, { ...(model as object), ready: false }, intent, signal)
  ).rejects.toThrow()
})

it('lists only current account repositories and pins preflight and clone to the chosen repository', async () => {
  const { adapter, surfaces } = fixture()
  const listing = {
    host: 'github.com',
    viewerLogin: 'Alice',
    items: [
      {
        ...repo,
        nameWithOwner: 'CherryHQ/studio',
        localPath: '/studio',
        ownerAvatarUrl: 'https://example.com/avatar',
        isPrivate: true
      }
    ],
    hasMore: true,
    endCursor: 'next',
    stale: false
  }
  const listAccountRepos = vi.fn(async () => listing)
  const preflightCloneRepo = vi.fn(async () => ({ status: 'clone', targetPath: '/studio' }))
  const cloneRepo = vi.fn(async () => ({ path: '/studio', reused: false }))
  Object.assign(adapter, { listAccountRepos, preflightCloneRepo, cloneRepo })
  const { items, next } = await surfaces.workspace!.list('before', signal)
  expect(next).toBe('next')
  expect(listAccountRepos).toHaveBeenCalledWith({ limit: 100, cursor: 'before', force: true }, signal)
  expect(items[0]).toMatchObject({
    label: 'CherryHQ/studio',
    path: '/studio',
    avatarUrl: 'https://example.com/avatar',
    badgeKey: 'workspace.source.github_repo.private',
    suggestAvatarAsIcon: true
  })
  await expect(items[0].preflight(signal)).resolves.toEqual({ status: 'background' })
  expect(preflightCloneRepo).toHaveBeenCalledWith('CherryHQ', 'studio', signal, 'github.com')
  expect(cloneRepo).not.toHaveBeenCalled()
  const reportProgress = vi.fn()
  await expect(items[0].prepare({ operationId: 'op', signal, reportProgress })).resolves.toBe('/studio')
  expect(cloneRepo).toHaveBeenCalledWith('CherryHQ', 'studio', signal, {
    host: 'github.com',
    onProgress: reportProgress
  })
  listing.stale = true
  await expect(surfaces.workspace!.list(undefined, signal)).rejects.toThrow()
  listing.stale = false
  listing.viewerLogin = 'bob'
  await expect(surfaces.workspace!.list(undefined, signal)).rejects.toThrow()
})

it('distinguishes installation, login and temporary failures without exposing CLI diagnostics', async () => {
  const { surfaces, auth } = fixture()
  const status = () => surfaces.readStatus!('en-us', signal)
  await expect(status()).resolves.toMatchObject({ ready: true, label: expect.stringContaining('alice') })
  Object.assign(auth, { installed: false, authenticated: false, binaryPath: null, username: null })
  await expect(status()).resolves.toMatchObject({ ready: false, label: en['setup.install_title'] })
  Object.assign(auth, { installed: true, binaryPath: '/bin/gh', error: 'Not logged into GitHub CLI' })
  const login = await status()
  expect(login).toMatchObject({ ready: false, label: en['setup.login_title'] })
  expect(JSON.stringify(login.content)).toContain('gh auth login')
  Object.assign(auth, { error: 'CLI timed out: private diagnostics' })
  await expect(status()).rejects.toThrow('GitHub CLI unavailable')
})

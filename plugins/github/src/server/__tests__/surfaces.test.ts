import { expect, it, vi } from 'vitest'

import {
  implement,
  type PluginStorageBatchOp,
  type ServerPluginContext,
  type SurfaceScope
} from '@cherrystudio/plugin-sdk/server'
import { vcsTargetBranchChangedEvent, type VcsTargetBranchChangedPayload } from '@cherrystudio/plugin-vcs/contract'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import en from '../../locales/en-us.json'
import zh from '../../locales/zh-cn.json'
import { makePrDetail, toPrOverview, toPrTimeline } from '../../ui/__tests__/reviewModel'
import type { GitHubAdapter } from '../githubAdapter'
import { readGitHub, type GitHubReader } from '../githubQueries'
import { pageAgent } from '../pageAgent'
import { githubPages } from '../pages'
import { reviewFiles } from '../reviewDraft'
import { githubRpcContract, type GitHubItemTarget } from '../rpcContract'
import { createReviewSurfaces } from '../surfaces'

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
  const workspace = vi.fn(async (_path?: string, _opts?: { authForHost?: (host: string) => Promise<unknown> }) => ({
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
  const peekPullRequestSeed = vi.fn<NonNullable<GitHubAdapter['peekPullRequestSeed']>>(() => undefined)
  const runStackedAction = vi.fn()
  const getAuthStatus = vi.fn(async (_signal: AbortSignal, _force?: boolean, _host?: string) => auth)
  const getPrArtifactCredential = vi.fn(async (_host?: string, _signal?: AbortSignal) => 'first-login')
  const adapter = {
    runStackedAction,
    getAuthStatus,
    getPrArtifactCredential,
    getWorkspaceStatus: workspace,
    getRepoPullRequestDetail,
    getRepoPullRequestDiff,
    peekPullRequestSeed
  } as unknown as GitHubAdapter
  const bound = vi.fn(async (): Promise<GitHubItemTarget[]> => [])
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
    peekPullRequestSeed,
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
  expect(summary.badge?.content?.elements.filter((node) => node.type === 'Icon')).toMatchObject([
    { props: { symbol: 'pull-request', tone: 'success' } }
  ])
  const button = summary.summary?.elements.find((node) => node.type === 'Button')
  expect(button?.props).toMatchObject({ actionRef: summary.actions[0].ref })
  expect(summary.actions[0].target).toEqual(selected)
  expect(JSON.stringify(summary.summary)).not.toContain(selected.account)
  expect(summary.summaryCount).toBe(1)
  expect(summary.header).toBeUndefined()
  expect(summary.summary?.elements.filter((node) => node.type === 'Button')).toHaveLength(1)
  expect(button?.props).toMatchObject({ label: '#42 Use snapshots · Failed' })
  const text = summary.summary?.elements.filter((node) => node.type === 'Text').map((node) => node.props)
  expect(text).toEqual([
    expect.objectContaining({ text: 'Use snapshots', lineClamp: 2 }),
    expect.objectContaining({ text: '#42' }),
    expect.objectContaining({ text: en['pr.checks.state.failure'] })
  ])
  expect(summary.summary?.elements.filter((node) => node.type === 'Icon')).toMatchObject([
    { props: { symbol: 'pull-request', tone: 'success' } },
    { props: { name: 'error', tone: 'error' } }
  ])
  pass()
  const next = await surfaces.read({ ...scope, locale: 'zh-cn' }, signal)
  expect(next.badge?.tone).toBe('success')
  expect(next.badge?.content?.elements.filter((node) => node.type === 'Icon')).toMatchObject([
    { props: { symbol: 'pull-request', tone: 'success' } }
  ])
  expect(next.actions[0]).toEqual({
    ...summary.actions[0],
    tab: { ...summary.actions[0].tab, label: '#42 · ' + zh['inbox.state_filter.OPEN'] }
  })
  expect(next.header).toBeUndefined()
  expect(next.summary?.elements).toContainEqual(
    expect.objectContaining({ type: 'Text', props: expect.objectContaining({ text: zh['pr.checks.state.success'] }) })
  )
})

it('opens the PR list when multiple reviews share a badge and keeps single-PR badges opening detail', async () => {
  const { bound, surfaces, getRepoPullRequestDetail, detail } = fixture()
  const single = await surfaces.read(scope, signal, {
    signal,
    changed: vi.fn(),
    demand: ['badge'],
    supportsBadgeAction: true,
    supportsBadgeSummary: true
  })
  expect(single.badge?.opensSummary).toBeUndefined()
  expect(single.actions.find(({ ref }) => ref === single.badge?.actionRef)).toMatchObject({
    route: 'detail',
    target: selected
  })

  bound.mockResolvedValue([{ ...repo, number: 41 }])
  getRepoPullRequestDetail.mockResolvedValue({ ...detail, number: 41 })
  const multi = await surfaces.read(scope, signal, {
    signal,
    changed: vi.fn(),
    demand: ['badge'],
    supportsBadgeAction: true,
    supportsBadgeSummary: true
  })
  expect(multi.badge?.label).toBe('#42 · 2 checks failed · +1')
  expect(multi.badge?.content?.elements.filter((node) => node.type === 'Text').map((node) => node.props.text)).toEqual([
    '#42',
    '+1'
  ])
  expect(multi.badge?.opensSummary).toBe(true)
  expect(multi.badge?.actionRef).toBeUndefined()

  // Older hosts without supportsBadgeSummary still receive the primary detail action.
  const fallback = await surfaces.read(scope, signal, {
    signal,
    changed: vi.fn(),
    demand: ['badge'],
    supportsBadgeAction: true
  })
  expect(fallback.badge?.opensSummary).toBeUndefined()
  expect(fallback.actions.find(({ ref }) => ref === fallback.badge?.actionRef)).toMatchObject({
    route: 'detail',
    target: selected
  })
  expect((await surfaces.read(scope, signal)).badge).not.toHaveProperty('actionRef')
  expect((await surfaces.read(scope, signal)).badge).not.toHaveProperty('opensSummary')
})

it.each([
  [{ mergeStateStatus: 'BLOCKED' }, '进行中', 'pull-request', 'success'],
  [{ mergeStateStatus: 'DIRTY' }, '存在冲突', 'pull-request', 'error'],
  [{ mergeable: 'CONFLICTING' }, '存在冲突', 'pull-request', 'error'],
  [{ isInMergeQueue: true }, '排队中', 'pull-request', 'warning'],
  [{ isDraft: true, mergeable: 'CONFLICTING' }, '草稿', 'git-pull-request-draft', 'muted'],
  [{ state: 'CLOSED', isDraft: true }, '已关闭', 'git-pull-request-closed', 'error'],
  [{ state: 'MERGED', isInMergeQueue: true }, '已合并', 'git-merge', 'done']
] as const)(
  'shows %j consistently in the badge and selected page tab independently of checks',
  async (overrides, state, symbol, tone) => {
    const { surfaces, bound, detail } = fixture(null)
    bound.mockResolvedValue([{ ...repo, number: 42 }])
    Object.assign(detail, { state: 'OPEN', isDraft: false, checks: [{ normalizedState: 'PENDING' }], ...overrides })
    const current = { ...scope, locale: 'zh-cn' }
    const reading = await surfaces.read(current, signal, {
      signal,
      changed: vi.fn(),
      demand: ['badge'],
      supportsBadgeAction: true
    })
    expect(reading.badge?.icon).toEqual({ symbol, tone })
    expect(reading.badge?.label).toContain(zh['pr.checks.state.pending'])
    expect(reading.badge?.content?.elements.filter((node) => node.type === 'Icon')).toHaveLength(0)
    const detailActions = reading.actions.filter((item) => item.route === 'detail')
    expect(detailActions).toHaveLength(1)
    expect(detailActions[0]).toMatchObject({
      ref: reading.badge?.actionRef,
      tab: { label: '#42 · ' + state, icon: { symbol, tone } }
    })
  }
)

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

it('forwards refresh=false on read-only identity checks and forces refresh=true on write checks', async () => {
  const { surfaces, getAuthStatus, getPrArtifactCredential } = fixture()
  getAuthStatus.mockClear()
  getPrArtifactCredential.mockClear()

  await surfaces.identity(signal, false)
  expect(getAuthStatus).toHaveBeenLastCalledWith(signal, false, undefined)
  expect(getPrArtifactCredential).toHaveBeenLastCalledWith('github.com', signal, false)

  await surfaces.identity(signal, true)
  expect(getAuthStatus).toHaveBeenLastCalledWith(signal, true, undefined)
  expect(getPrArtifactCredential).toHaveBeenLastCalledWith('github.com', signal, true)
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

it('returns the detail shell immediately from readPage with cached seed and without fetching detail or diff', async () => {
  const { surfaces, getRepoPullRequestDetail, getRepoPullRequestDiff, peekPullRequestSeed } = fixture()
  peekPullRequestSeed.mockReturnValueOnce({
    title: 'Use snapshots',
    state: 'OPEN',
    isDraft: false
  })
  const reader = { signal: new AbortController().signal, changed: vi.fn() }
  const page = await surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: selected }, signal, reader)
  expect(page).toMatchObject({
    host: 'github.com',
    owner: 'CherryHQ',
    repo: 'studio',
    number: 42,
    seed: { title: 'Use snapshots', state: 'OPEN', isDraft: false }
  })
  expect(page).not.toHaveProperty('pullRequest')
  expect(page).not.toHaveProperty('files')
  expect(getRepoPullRequestDetail).not.toHaveBeenCalled()
  expect(getRepoPullRequestDiff).not.toHaveBeenCalled()
})

it('opens detail page for a non-default enterprise badge using the enterprise host and account', async () => {
  const enterpriseHost = 'tenant.ghe.com'
  const {
    surfaces,
    auth,
    workspace,
    getAuthStatus,
    getPrArtifactCredential,
    getRepoPullRequestDetail,
    getRepoPullRequestDiff,
    peekPullRequestSeed
  } = fixture()
  getAuthStatus.mockImplementation(async (_signal, _force, host) =>
    host === enterpriseHost ? { ...auth, host: enterpriseHost, username: 'alice-ent' } : auth
  )
  getPrArtifactCredential.mockImplementation(async (host) =>
    host === enterpriseHost ? 'enterprise-login' : 'first-login'
  )
  workspace.mockImplementation(async (_path, opts) => {
    await opts?.authForHost?.(enterpriseHost)
    return {
      host: enterpriseHost,
      owner: repo.owner,
      repo: repo.repo,
      isGitHubRepo: true,
      ghInstalled: true,
      ghAuthenticated: true,
      pr: {
        number: 42,
        state: 'OPEN',
        title: 'Enterprise PR',
        checksFailed: 0,
        checksPending: 0,
        checksPassed: 1
      }
    }
  })

  const reading = await surfaces.read(scope, signal, {
    signal,
    changed: vi.fn(),
    demand: ['badge'],
    supportsBadgeAction: true
  })
  const badgeAction = reading.actions.find((action) => action.ref === reading.badge?.actionRef)
  expect(badgeAction).toMatchObject({
    route: 'detail',
    target: {
      host: enterpriseHost,
      owner: repo.owner,
      repo: repo.repo,
      number: 42,
      account: `${enterpriseHost}::alice-ent`
    }
  })

  const reader = { signal: new AbortController().signal, changed: vi.fn() }
  const model = await surfaces.readPage!(
    { route: 'detail', scope, locale: 'en-us', target: badgeAction!.target },
    signal,
    reader
  )
  expect(peekPullRequestSeed).toHaveBeenCalledWith(repo.owner, repo.repo, 42, enterpriseHost)
  expect(getRepoPullRequestDetail).not.toHaveBeenCalled()
  expect(getRepoPullRequestDiff).not.toHaveBeenCalled()
  expect(model).toMatchObject({
    host: enterpriseHost,
    owner: repo.owner,
    repo: repo.repo,
    number: 42
  })
})

it('refuses both a selection from another viewer and a different viewer in the overview slice response', async () => {
  const { adapter, surfaces, auth, getRepoPullRequestDetail } = fixture()
  const page = () => surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: selected }, signal)
  auth.username = 'bob'
  await expect(page()).rejects.toThrow('Invalid page')
  expect(getRepoPullRequestDetail).not.toHaveBeenCalled()

  auth.username = 'alice'
  const server = pluginServerFixture()
  const ctx = { storage: { kv: { list: async () => [] } }, ...server } as unknown as ServerPluginContext
  const rpc = implement(githubRpcContract)
  const router = {
    pr: {
      overview: rpc.pr.overview.handler(() => toPrOverview(makePrDetail(42, { ...repo, viewerLogin: 'bob' })))
    }
  }
  const pages = githubPages(surfaces, router, adapter, ctx)
  const request = { route: 'detail', scope, locale: 'en-us', target: selected }
  const model = await pages.readPage(request, signal)
  await expect(
    pages.queryPage(request, model, { method: 'pr.overview', input: { ...repo, number: 42 } }, signal)
  ).rejects.toThrow('GitHub detail changed')
  server.dispose()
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

it('shows a failed saved review without inventing a count for checks outside the visible page', async () => {
  const { bound, surfaces, detail } = fixture()
  bound.mockResolvedValue([{ ...repo, number: 42 }])
  Object.assign(detail, {
    checks: [{ normalizedState: 'SUCCESS' }],
    checksSummary: { total: 1001, passed: 1, failed: 0, pending: 0, truncated: true, state: 'FAILURE' }
  })
  const reading = await surfaces.read({ ...scope, workspacePath: null }, signal)
  expect(reading.badge).toMatchObject({ tone: 'error', label: '#42 · Failed' })
  expect(reading.viewProps?.summary).toMatchObject({ items: [{ failed: true }] })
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
  expect(reading.summary?.elements).toContainEqual(
    expect.objectContaining({
      type: 'Icon',
      props: expect.objectContaining({ name: 'error', tone: 'error' })
    })
  )
  expect(reading.summary?.elements.find((node) => node.type === 'Button')?.props.label).toContain(
    en['pr.checks.state.failure']
  )
  const page = await surfaces.readPage!({ route: 'detail', scope, target: selected, locale: 'en-us' }, signal)
  expect(page).toMatchObject({ host: repo.host, owner: repo.owner, repo: repo.repo, number: 42 })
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

function detailQuotePage(
  diffState: { diff: string; truncated: boolean; commitOid?: string },
  oids = { baseRefOid: 'b'.repeat(40), headRefOid: 'a'.repeat(40) }
) {
  const { adapter, surfaces } = fixture()
  const server = pluginServerFixture()
  const ctx = { storage: { kv: { list: async () => [] } }, ...server } as unknown as ServerPluginContext
  const rpc = implement(githubRpcContract)
  const router = {
    pr: {
      overview: rpc.pr.overview.handler(() => toPrOverview(makePrDetail(42, { ...repo, ...oids })))
    },
    inbox: {
      diff: rpc.inbox.diff.handler(() => ({ ...diffState }))
    }
  }
  const pages = githubPages(surfaces, router, adapter, ctx)
  const request = { route: 'detail', scope, locale: 'en-us', target: selected }
  return { pages, request, server, oids }
}

it('quotes only displayed lines on one side of the lazily loaded patch, supports optional comment, and rejects unverified or stale comparisons', async () => {
  const file = {
    diff: [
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
    ].join('\n'),
    truncated: false,
    commitOid: 'a'.repeat(40)
  }
  const { pages, request, server, oids } = detailQuotePage(file)
  try {
    const model = await pages.readPage(request, signal)
    // Quoting before inbox.diff loads must fail.
    await expect(
      pages.preparePageAction(request, model, { file: 0, side: 'right', start: 8, end: 8 }, signal)
    ).rejects.toThrow()

    await pages.queryPage(request, model, { method: 'pr.overview', input: { ...repo, number: 42 } }, signal)
    await pages.queryPage(request, model, { method: 'inbox.diff', input: { ...repo, number: 42, ...oids } }, signal)
    const quote = (side: string, start: number, end: number, comment?: string) =>
      pages.preparePageAction(
        request,
        model,
        { file: 0, side, start, end, ...(comment !== undefined ? { comment } : {}) },
        signal
      )
    const id = 'github.com/CherryHQ/studio#42 ' + 'b'.repeat(40) + '...' + 'a'.repeat(40)
    expect(await quote('left', 5, 6)).toEqual({ kind: 'quote', preview: id + ' "before.ts" LEFT L5–6\nold\nend' })
    expect(await quote('right', 8, 9)).toEqual({ kind: 'quote', preview: id + ' "after.ts" RIGHT L8–9\nnew\nend' })
    expect(await quote('right', 8, 9, '  Please check this branch  ')).toEqual({
      kind: 'quote',
      preview: id + ' "after.ts" RIGHT L8–9\nnew\nend\n\nPlease check this branch'
    })
    await expect(quote('right', 9, 90)).rejects.toThrow()
    await expect(quote('left', 8, 8)).rejects.toThrow()
    await expect(
      pages.preparePageAction(request, model, { file: 0, side: 'right', start: 8, end: 8, text: 'forged' }, signal)
    ).rejects.toThrow()

    // If a subsequent diff response reports a mismatched commitOid, clear stored comparison so quotes fail.
    file.commitOid = 'c'.repeat(40)
    await pages.queryPage(request, model, { method: 'inbox.diff', input: { ...repo, number: 42, ...oids } }, signal)
    await expect(quote('right', 8, 8)).rejects.toThrow()
  } finally {
    server.dispose()
  }
})

it('quotes complete lines from a truncated comparison but refuses its partial last line', async () => {
  const file = {
    truncated: true,
    diff: '--- a/file\n+++ b/file\n@@ -0,0 +1,2 @@\n+whole\n+frag',
    commitOid: 'a'.repeat(40)
  }
  const { pages, request, server, oids } = detailQuotePage(file)
  try {
    const model = await pages.readPage(request, signal)
    await pages.queryPage(request, model, { method: 'inbox.diff', input: { ...repo, number: 42, ...oids } }, signal)
    const quote = (n: number) =>
      pages.preparePageAction(request, model, { file: 0, side: 'right', start: n, end: n }, signal)
    expect((await quote(1)).preview).toContain('\nwhole')
    await expect(quote(2)).rejects.toThrow()
    expect(reviewFiles(file.diff + '\n', true).files[0].lines.at(-1)?.right).toBe(2)
    expect(reviewFiles(file.diff).files[0].lines.at(-1)?.right).toBe(2)
  } finally {
    server.dispose()
  }
})

it('preserves whitespace in the old and new paths when attributing a quote', async () => {
  const file = {
    truncated: false,
    commitOid: 'a'.repeat(40),
    diff: [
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
  }
  const { pages, request, server, oids } = detailQuotePage(file)
  try {
    const model = await pages.readPage(request, signal)
    await pages.queryPage(request, model, { method: 'inbox.diff', input: { ...repo, number: 42, ...oids } }, signal)
    const quote = (fileIndex: number, side: string) =>
      pages.preparePageAction(request, model, { file: fileIndex, side, start: 1, end: 1 }, signal)
    expect((await quote(0, 'left')).preview).toContain('"file" LEFT L1–1\na')
    expect((await quote(1, 'left')).preview).toContain('"file " LEFT L1–1\nx')
    expect((await quote(1, 'right')).preview).toContain('"file  " RIGHT L1–1\ny')
  } finally {
    server.dispose()
  }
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
  await expect(surfaces.preparePageAction!(request, { ...model, ready: false }, intent, signal)).rejects.toThrow()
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

it('uses the manifest Worker ID as the summary contribution ID', async () => {
  vi.resetModules()
  vi.doMock('../../../plugin.json', () => ({
    default: { extensions: { 'com.cherryai.studio': { workers: { summary: { id: 'review-fixture' } } } } }
  }))
  try {
    const { githubSlots } = await import('../../slots')
    expect(githubSlots.summary.id).toBe('review-fixture')
  } finally {
    vi.doUnmock('../../../plugin.json')
    vi.resetModules()
  }
})

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

it('only loads avatars returned to this page and shares duplicate requests without forwarding credentials', async () => {
  const { adapter, surfaces } = fixture()
  const server = pluginServerFixture()
  const ctx = { storage: { kv: { list: async () => [] } }, ...server } as unknown as ServerPluginContext
  const avatar = 'https://avatars.githubusercontent.com/u/42?v=4'
  const unknown = 'https://avatars.githubusercontent.com/u/73'
  const other = 'https://avatars.githubusercontent.com.example.com/u/42'
  const untrusted = 'https://other.example.com/avatar.png'
  const prFixture = makePrDetail(42, {
    ...repo,
    authorAvatarUrl: avatar,
    reviews: [
      { id: 'r1', author: 'bob', authorAvatarUrl: other, state: 'COMMENTED', body: '', submittedAt: '' },
      { id: 'r2', author: 'carol', authorAvatarUrl: untrusted, state: 'COMMENTED', body: '', submittedAt: '' }
    ]
  })
  const rpc = implement(githubRpcContract)
  const router = {
    pr: {
      overview: rpc.pr.overview.handler(() => toPrOverview(prFixture)),
      timeline: rpc.pr.timeline.handler(() => toPrTimeline(prFixture))
    }
  }
  const pages = githubPages(surfaces, router, adapter, ctx)
  const request = { route: 'detail', scope, target: selected, locale: 'en-us' }
  const model = await pages.readPage(request, signal)
  await pages.queryPage(request, model, { method: 'pr.overview', input: { ...repo, number: 42 } }, signal)
  await pages.queryPage(request, model, { method: 'pr.timeline', input: { ...repo, number: 42 } }, signal)
  const load = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async () => new Response(Buffer.from(png, 'base64'), { headers: { 'content-type': 'image/png' } })
    )
  try {
    const read = (urls: string[]) => pages.queryPage(request, model, { method: 'avatar.read', input: { urls } }, signal)
    const image = 'data:image/png;base64,' + png
    await expect(read([avatar, unknown, other, untrusted])).resolves.toEqual([image, null, null, null])
    await expect(read([avatar])).resolves.toEqual([image])
    expect(load).toHaveBeenCalledTimes(1)
    expect(String(load.mock.calls[0][0])).toMatch(/^https:\/\/avatars\.githubusercontent\.com\/u\/42\?/)
    expect(load.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'error' })
    await expect(read(Array(33).fill(avatar))).rejects.toThrow()
  } finally {
    load.mockRestore()
    server.query.clear()
  }
})

it('keeps enterprise avatars scoped to the selected host and isolates failed, oversized and non-image responses', async () => {
  const { adapter, surfaces, auth } = fixture()
  const server = pluginServerFixture()
  const ctx = { storage: { kv: { list: async () => [] } }, ...server } as unknown as ServerPluginContext
  const host = 'git.example.org'
  const target = { ...selected, host, account: host + '::alice' }
  const request = { route: 'detail', scope, target, locale: 'en-us' }
  const urls = [
    'https://git.example.org/avatars/u/42',
    'https://avatars.git.example.org/u/43',
    'https://git.example.org/avatars/u/44',
    'https://git.example.org/avatars/u/45',
    'https://git.example.org/settings',
    'https://alice@git.example.org/avatars/u/46',
    'https://another.example.org/avatars/u/47',
    'http://git.example.org/avatars/u/48'
  ]
  auth.host = host
  const prFixture = makePrDetail(42, {
    ...repo,
    host,
    reviews: urls.map((authorAvatarUrl, i) => ({
      id: 'r' + i,
      author: 'u' + i,
      authorAvatarUrl,
      state: 'COMMENTED' as const,
      body: '',
      submittedAt: ''
    }))
  })
  const rpc = implement(githubRpcContract)
  const router = {
    pr: {
      timeline: rpc.pr.timeline.handler(() => toPrTimeline(prFixture))
    }
  }
  const pages = githubPages(surfaces, router, adapter, ctx)
  const model = await pages.readPage(request, signal)
  await pages.queryPage(
    request,
    model,
    { method: 'pr.timeline', input: { host, owner: repo.owner, repo: repo.repo, number: 42 } },
    signal
  )
  const headers = { 'content-type': 'image/png' }
  const load = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url) === urls[1]) throw new Error('Offline')
    if (String(url) === urls[2]) return new Response(new Uint8Array(128 * 1024 + 1), { headers })
    if (String(url) === urls[3]) return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })
    return new Response(Buffer.from(png, 'base64'), { headers })
  })
  try {
    const result = await pages.queryPage(request, model, { method: 'avatar.read', input: { urls } }, signal)
    expect(result).toEqual(['data:image/png;base64,' + png, null, null, null, null, null, null, null])
    expect(load.mock.calls.map(([url]) => String(url))).toEqual(urls.slice(0, 4))
  } finally {
    load.mockRestore()
    server.query.clear()
  }
})

it('keeps the first inbox page active while bounding cursors and releases old filters', async () => {
  const { adapter, surfaces } = fixture()
  const server = pluginServerFixture()
  const ctx = { storage: { kv: { list: async () => [] } }, ...server } as unknown as ServerPluginContext
  const loads: string[] = []
  const os = implement(githubRpcContract).$context<{ reader?: GitHubReader }>()
  const router = {
    inbox: {
      list: os.inbox.list.handler(({ input, context }) =>
        readGitHub(
          server.query,
          { kind: 'inbox', host: repo.host, params: input },
          async () => {
            loads.push(input.cursor ?? input.filter ?? 'all')
            return {
              viewerLogin: 'alice',
              viewerAvatarUrl: null,
              items: [],
              repositories: [],
              hasNextPage: false,
              endCursor: null,
              counts: { authored: 0, review_requested: 0, assigned: 0, mentioned: 0 }
            }
          },
          { reader: context.reader }
        )
      )
    }
  }
  const pages = githubPages(surfaces, router, adapter, ctx)
  const request = { route: 'inbox', locale: 'en-us', target: {} }
  const life = new AbortController()
  const reader = { signal: life.signal, changed: vi.fn() }
  const model = await pages.readPage(request, signal, reader)
  const list = (input: unknown) => pages.queryPage(request, model, { method: 'inbox.list', input }, signal, reader)
  await list({ filter: 'authored' })
  for (let i = 1; i <= 21; i++) await list({ filter: 'authored', cursor: String(i) })
  loads.length = 0
  await pages.refreshPage(request, model, undefined)
  expect(loads).toHaveLength(20)
  expect(loads).toContain('authored')
  expect(loads).toContain('21')
  await list({ filter: 'mentioned' })
  loads.length = 0
  await pages.refreshPage(request, model, undefined)
  expect(loads).toEqual(['mentioned'])
  life.abort()
  server.dispose()
})

it('shares the visible review and its refresh across guests without binding hover or a released tab', async () => {
  const { adapter, surfaces } = fixture()
  const server = pluginServerFixture()
  const ctx = { storage: { kv: { list: async () => [] } }, ...server } as unknown as ServerPluginContext
  const calls: number[] = []
  let offline = false
  let delay = Promise.resolve()
  const detail = async (
    _owner: string,
    _repo: string,
    number: number,
    request?: AbortSignal,
    _force?: boolean,
    _host?: string,
    reader?: GitHubReader
  ) =>
    readGitHub(
      ctx.query,
      { kind: 'pr', host: repo.host, repository: 'cherryhq/cherry-studio', number },
      async () => {
        calls.push(number)
        await delay
        if (offline) throw new Error('GitHub unavailable')
        return { ...makePrDetail(number), title: 'read ' + calls.length }
      },
      { reader, signal: request }
    )
  const os = implement(githubRpcContract).$context<{ reader?: GitHubReader }>()
  const router = {
    inbox: {
      detail: os.inbox.detail.handler(({ input, context }) =>
        detail(input.owner, input.repo, input.number, signal, false, repo.host, context.reader)
      )
    }
  }
  const pages = githubPages(surfaces, router, { ...adapter, getRepoPullRequestDetail: detail }, ctx)
  const request = { route: 'inbox', locale: 'en-us', target: {} }
  const target = { owner: 'CherryHQ', repo: 'cherry-studio', number: 42 }
  async function guest() {
    const life = new AbortController()
    const reader = { signal: life.signal, changed: vi.fn() }
    const model = await pages.readPage(request, signal, reader)
    const query = (method: string, input: unknown) => pages.queryPage(request, model, { method, input }, signal, reader)
    await query('inbox.detail', target)
    return { query, model, reader, life }
  }
  const [a, b] = await Promise.all([guest(), guest()])
  expect(calls).toEqual([42])
  await a.query('list.prefetch', { ...target, number: 43 })
  await pages.refreshPage(request, a.model, 'CherryHQ/cherry-studio#43')
  expect(calls).toEqual([42, 43])
  await pages.refreshPage(request, a.model, 'CherryHQ/cherry-studio#42')
  expect(calls).toEqual([42, 43, 42])
  expect(a.reader.changed).toHaveBeenCalledOnce()
  expect(b.reader.changed).toHaveBeenCalledOnce()
  await b.query('inbox.detail', target)

  offline = true
  for (const count of [4, 5]) {
    await pages.refreshPage(request, a.model, 'CherryHQ/cherry-studio#42')
    await expect(a.query('inbox.detail', target)).rejects.toThrow('GitHub unavailable')
    await expect(b.query('inbox.detail', target)).rejects.toThrow('GitHub unavailable')
    expect(calls).toHaveLength(count)
    expect(a.reader.changed).toHaveBeenCalledTimes(count - 2)
    expect(b.reader.changed).toHaveBeenCalledTimes(count - 2)
  }

  offline = false
  await pages.refreshPage(request, b.model, 'CherryHQ/cherry-studio#42')
  await expect(a.query('inbox.detail', target)).resolves.toMatchObject({ title: 'read 6' })
  expect(b.reader.changed).toHaveBeenCalledTimes(4)
  await b.query('list.release', { ...target, part: 'detail' })
  const slow = Promise.withResolvers<void>()
  delay = slow.promise
  const updating = pages.refreshPage(request, a.model, 'cherryhq/CHERRY-STUDIO#42')
  await vi.waitFor(() => expect(calls).toHaveLength(7))
  // A list revision also asks for the focused detail while its revalidation is running.
  const concurrent = a.query('inbox.detail', target)
  await new Promise((resolve) => setImmediate(resolve))
  slow.resolve()
  await updating
  await expect(concurrent).resolves.toMatchObject({ title: 'read 7' })
  expect(calls).toHaveLength(7)
  expect(b.reader.changed).toHaveBeenCalledTimes(4)
  a.life.abort()
  await server.query.invalidateQueries()
  expect(calls).toHaveLength(7)
  server.dispose()
})

it('validates the exact page contract before requesting approval and runs the reviewed input only once approved', async () => {
  const { adapter, surfaces } = fixture()
  const comment = vi.fn(async (_input: unknown) => ({ ok: true }))
  const server = implement(githubRpcContract)
  const router = { inbox: { comment: server.inbox.comment.handler(({ input }) => comment(input)) } }
  const ctx = {
    storage: { kv: { list: async () => [] } },
    ...pluginServerFixture()
  } as unknown as ServerPluginContext
  const pages = githubPages(surfaces, router, adapter, ctx)
  const request = { route: 'detail', scope, locale: 'en-us', target: selected }
  const model = await pages.readPage(request, signal)
  const propose = (method: string, input: unknown) => pages.preparePageAction(request, model, { method, input }, signal)
  const target = { ...repo, number: 42 }
  const input = { ...target, body: '  ok  ' }
  await expect(propose('inbox.comment', { ...target, body: 12 })).rejects.toThrow()
  await expect(propose('inbox.comment', { ...target, body: '   ' })).rejects.toThrow()
  await expect(propose('inbox.comment', { ...input, number: 43 })).rejects.toThrow()
  await expect(propose('inbox.comment', { ...input, host: 'other.example' })).rejects.toThrow()
  await expect(propose('issues.comment', input)).rejects.toThrow()
  await expect(propose('inbox.cloneRepo', target)).rejects.toThrow()
  await expect(propose('__proto__.comment', input)).rejects.toThrow()
  await expect(pages.queryPage(request, model, { method: 'inbox.comment', input }, signal)).rejects.toThrow()
  const action = await propose('inbox.comment', input)
  expect(action.kind).toBe('command')
  if (action.kind !== 'command') throw new Error('No confirmation')
  expect(action.preview).toContain('body · ok')
  expect(comment).not.toHaveBeenCalled()
  input.body = 'changed'
  await action.run(signal)
  expect(comment).toHaveBeenCalledExactlyOnceWith({ ...target, body: 'ok' })
})

it('restores list preferences only for the current viewer and route until Clear Cache', async () => {
  const { surfaces, adapter, auth } = fixture()
  const disk = new Map<string, unknown>()
  const open = (server: ReturnType<typeof pluginServerFixture>) =>
    githubPages(surfaces, {}, adapter, { storage: {}, ...server } as unknown as ServerPluginContext)
  const before = pluginServerFixture(disk)
  const pages = open(before)
  const request = { route: 'issues', locale: 'en-us', target: {} }
  const view = {
    route: 'issues',
    mode: 'flat',
    preferences: { scope: 'assigned', sort: 'updated', stateFilter: 'OPEN', selectedRepo: null, selectedLabel: 'bug' }
  }
  const model = await pages.readPage(request, signal)
  await pages.queryPage(request, model, { method: 'list.view', input: { view, revision: 1 } }, signal)
  before.dispose()
  const restarted = pluginServerFixture(disk)
  const after = open(restarted)
  const load = async (route = 'issues') => (await after.readPage({ ...request, route }, signal)) as { view?: unknown }
  expect((await load()).view).toEqual(view)
  expect((await load('inbox')).view).toBeUndefined()
  auth.username = 'bob'
  expect((await load()).view).toBeUndefined()
  auth.username = 'alice'
  restarted.clearCache()
  expect((await load()).view).toBeUndefined()
  restarted.dispose()
})

async function prSessions(...ids: string[]) {
  const { adapter, surfaces } = fixture()
  const storage = new Map<string, { value: unknown; updatedAt: number }>()
  const reviews = new Map<string, unknown>()
  const createSession = vi.fn<() => Promise<{ id: string }>>()
  const getSession = vi.fn(async (id: string): Promise<{ id: string } | null> => ({ id }))
  const server = pluginServerFixture()
  const emit = vi.fn()
  const ctx = {
    events: { emit },
    ...server,
    storage: {
      kv: {
        delete: async (key: string) => storage.delete(key),
        get: async (key: string) => storage.get(key),
        list: async (prefix: string) =>
          [...storage].filter(([key]) => key.startsWith(prefix)).map(([key, record]) => ({ key, record }))
      },
      entity: { get: async (_type: string, id: string) => reviews.get(id) },
      async batch(ops: readonly PluginStorageBatchOp[]) {
        for (const op of ops) {
          if (op.op === 'setKv') storage.set(op.key, { value: op.value, updatedAt: storage.size + 1 })
          if (op.op === 'setEntity') reviews.set(op.entityId, { value: op.value })
        }
      }
    },
    api: {
      agent: {
        list: async () => [{ id: 'a', name: 'Alice' }],
        sessions: { create: createSession, get: getSession }
      },
      workspace: { list: async () => [{ id: 'w', path: '/repo' }] }
    }
  } as unknown as ServerPluginContext
  const account = selected.account
  const pr = makePrDetail(42, repo)
  const target = { owner: repo.owner, repo: repo.repo, number: 42 }
  for (const id of ids) {
    createSession.mockResolvedValueOnce({ id })
    const create = await pageAgent(ctx, adapter).prepare(
      account,
      repo.host,
      pr,
      { method: 'agent.create', input: { ...target, agentId: 'a', workspaceId: 'w', worktree: false } },
      en,
      undefined,
      signal
    )
    if (create.kind !== 'command') throw new Error('Expected a command')
    await create.run(signal)
  }
  return { server, adapter, surfaces, ctx, account, pr, target, emit, getSession, reviews }
}

it('keeps PR links after clearing the cache without sharing them across accounts or repositories', async () => {
  const { server, adapter, ctx, account, pr, target, emit, getSession, reviews } = await prSessions('s')
  server.clearCache()
  const after = pageAgent(ctx, adapter)
  expect(await after.sessions(account, pr)).toEqual(['s'])
  const query = { method: 'agent.session', input: { ...target, id: 's' } } as const
  await expect(after.query(account, pr, query)).resolves.toEqual({ id: 's' })
  await expect(after.query('github.com::bob', pr, query)).rejects.toThrow()
  await expect(after.query(account, { ...pr, repo: 'other' }, query)).rejects.toThrow()
  await expect(after.query(account, { ...pr, number: 43 }, query)).rejects.toThrow()
  for (const method of ['agent.open', 'agent.delete'] as const) {
    const command = (viewer: string, review = pr) =>
      after.prepare(viewer, repo.host, review, { method, input: query.input }, en, undefined, signal)
    await expect(command('github.com::bob')).rejects.toThrow('Unlinked session')
    await expect(command(account, { ...pr, number: 43 })).rejects.toThrow('Unlinked session')
    const action = await command(account)
    if (action.kind !== 'command') throw new Error('Expected a command')
    await expect(action.run(signal)).resolves.toMatchObject({
      window: { kind: method === 'agent.open' ? 'open-session' : 'delete-session', sessionId: 's' }
    })
  }
  getSession.mockRejectedValueOnce(new Error('Transient failure'))
  await expect(after.query(account, pr, query)).rejects.toThrow('Transient failure')
  expect(await after.sessions(account, pr)).toEqual(['s'])
  reviews.delete('s')
  getSession.mockResolvedValueOnce(null)
  await expect(after.query(account, pr, query)).resolves.toBeNull()
  expect(await after.sessions(account, pr)).toEqual([])
  expect(emit).toHaveBeenCalledOnce()
  server.dispose()
})

it('prunes deleted sessions when reopening a PR without opening the Agent drawer', async () => {
  const { server, adapter, surfaces, ctx, pr, target, getSession, reviews } = await prSessions(
    'older',
    'retry',
    'archived',
    'deleted'
  )
  const rpc = implement(githubRpcContract)
  const router = { inbox: { detail: rpc.inbox.detail.handler(() => pr) } }
  const pages = githubPages(surfaces, router, adapter, ctx)
  const request = { route: 'inbox', locale: 'en-us', target: {} }
  async function reopen() {
    const model = await pages.readPage(request, signal)
    return pages.queryPage(request, model, { method: 'inbox.detail', input: target }, signal)
  }

  // The host retains entity state during archival and purges it on permanent deletion.
  reviews.delete('deleted')
  getSession.mockImplementation(async (id) => {
    if (id === 'retry') throw new Error('Transient failure')
    return id === 'older' ? { id } : null
  })
  await expect(reopen()).resolves.toMatchObject({ linkedSessionIds: ['retry', 'older'] })
  getSession.mockImplementation(async (id) => ({ id }))
  await expect(reopen()).resolves.toMatchObject({ linkedSessionIds: ['archived', 'retry', 'older'] })
  server.dispose()
})

it.each(['inbox', 'issues'])('allows only the CLI setup link while signed out on %s', async (route) => {
  const { adapter, surfaces, auth } = fixture()
  Object.assign(auth, { installed: false, authenticated: false, username: null })
  const pages = githubPages(surfaces, {}, adapter, { storage: {} } as ServerPluginContext)
  const request = { route, locale: 'en-us', target: {} }
  const model = await pages.readPage(request, signal)
  const open = (url: string) =>
    pages.preparePageAction(request, model, { method: 'window.openUrl', input: { url } }, signal)
  await expect(open('https://cli.github.com.evil.invalid/')).rejects.toThrow()
  await expect(open('https://cli.github.com/other')).rejects.toThrow()
  const action = await open('https://cli.github.com/')
  expect(action.preview).toBe('https://cli.github.com/')
  if (action.kind !== 'command') throw new Error('Expected confirmation')
  await expect(action.run(signal)).resolves.toMatchObject({ window: { kind: 'link', url: action.preview } })
})

it('refreshes workspace surfaces on manual target branch changes but ignores inferred hints to avoid loops', () => {
  const { surfaces } = fixture()
  const view = { scope }
  const matchEvent = (payload: VcsTargetBranchChangedPayload) =>
    surfaces.shouldRefresh!(view, (event, predicate) => {
      if (event !== vcsTargetBranchChangedEvent) return false
      return predicate ? predicate(payload as never) : true
    })

  const basePayload: VcsTargetBranchChangedPayload = {
    workspacePath: '/repo',
    sessionId: 's',
    target: {
      ref: 'refs/remotes/origin/release',
      branchName: 'release',
      kind: 'remote',
      remoteName: 'origin'
    }
  }
  expect(matchEvent({ ...basePayload, source: 'manual' })).toBe(true)
  expect(matchEvent(basePayload)).toBe(true)
  expect(matchEvent({ ...basePayload, source: 'inferred' })).toBe(false)
})

it('rebinds server PR artifact observations after release so explicit Refresh invalidates a fresh server cache', async () => {
  const { adapter, surfaces } = fixture()
  const server = pluginServerFixture()
  const ctx = { storage: { kv: { list: async () => [] } }, ...server } as unknown as ServerPluginContext
  const headRefOid = 'a'.repeat(40)
  const pr = makePrDetail(50, {
    host: 'github.com',
    owner: 'CherryHQ',
    repo: 'cherry-studio',
    headRefOid,
    viewerLogin: 'alice'
  })
  let version = 1
  let backendCalls = 0
  const os = implement(githubRpcContract).$context<{ reader?: GitHubReader }>()
  const router = {
    pr: {
      artifactCredential: os.pr.artifactCredential.handler(() => 'alice-credential'),
      artifacts: os.pr.artifacts.handler(({ input, context }) =>
        readGitHub(
          server.query,
          {
            kind: 'reports',
            host: input.host,
            repository: `${input.owner}/${input.repo}`.toLowerCase(),
            number: input.number,
            revision: input.headRefOid,
            params: input.credential
          },
          async () => {
            backendCalls += 1
            return {
              reports: [
                {
                  number: version,
                  name: 'verification',
                  type: 'generic',
                  body: `Report v${version}`,
                  commitOid: headRefOid,
                  author: 'alice'
                }
              ]
            }
          },
          { reader: context.reader, staleTime: 120_000 }
        )
      )
    },
    inbox: {
      detail: os.inbox.detail.handler(() => pr)
    }
  }
  const pages = githubPages(surfaces, router, adapter, ctx)
  const request = { route: 'inbox', locale: 'en-us', target: {} }
  const model = await pages.readPage(request, signal)
  const target = { host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio', number: 50 }
  const life = new AbortController()
  const reader = { signal: life.signal, changed: vi.fn() }
  await pages.queryPage(request, model, { method: 'inbox.detail', input: target }, signal, reader)

  const credential = (await pages.queryPage(
    request,
    model,
    { method: 'pr.artifactCredential', input: { host: 'github.com' } },
    signal,
    reader
  )) as string

  const first = (await pages.queryPage(
    request,
    model,
    { method: 'pr.artifacts', input: { ...target, headRefOid, credential } },
    signal,
    reader
  )) as { reports: Array<{ body: string }> }
  expect(first.reports[0]?.body).toBe('Report v1')
  expect(backendCalls).toBe(1)

  // Activity hide releases the reports observer; returning rebinds from the 120s server cache without hitting GitHub.
  await pages.queryPage(
    request,
    model,
    {
      method: 'list.release',
      input: { part: 'reports', owner: target.owner, repo: target.repo, number: target.number }
    },
    signal
  )
  version = 2
  const resumed = (await pages.queryPage(
    request,
    model,
    { method: 'pr.artifacts', input: { ...target, headRefOid, credential } },
    signal,
    reader
  )) as { reports: Array<{ body: string }> }
  expect(resumed.reports[0]?.body).toBe('Report v1')
  expect(backendCalls).toBe(1)

  // Explicit Refresh invalidates the rebound reports reading so the first refresh loads the new report from GitHub.
  await pages.refreshPage(request, model, 'CherryHQ/cherry-studio#50')
  const refreshed = (await pages.queryPage(
    request,
    model,
    { method: 'pr.artifacts', input: { ...target, headRefOid, credential } },
    signal,
    reader
  )) as { reports: Array<{ body: string }> }
  expect(refreshed.reports[0]?.body).toBe('Report v2')
  expect(backendCalls).toBe(2)
  life.abort()
  server.dispose()
})

it('refreshes all four host-qualified session detail slices, keeps open commands valid across timeline arrival, and guards mismatched file revisions', async () => {
  const { adapter, surfaces } = fixture()
  const server = pluginServerFixture()
  const ctx = { storage: { kv: { list: async () => [] } }, ...server } as unknown as ServerPluginContext
  const baseOid = 'b'.repeat(40)
  const headA = 'a'.repeat(40)
  const headB = 'c'.repeat(40)
  let currentHead = headA
  const upstreamReads = { overview: 0, timeline: 0, checks: 0, files: 0 }
  const commentSpy = vi.fn(async () => ({ ok: true }))
  const reviewSpy = vi.fn(async () => ({ ok: true }))
  const pr = makePrDetail(42, {
    host: 'github.com',
    owner: 'CherryHQ',
    repo: 'studio',
    baseRefOid: baseOid,
    headRefOid: headA
  })
  const os = implement(githubRpcContract).$context<{ reader?: GitHubReader }>()
  const router = {
    pr: {
      overview: os.pr.overview.handler(({ input, context }) =>
        readGitHub(
          server.query,
          {
            kind: 'detail',
            host: input.host ?? 'github.com',
            owner: input.owner,
            repo: input.repo,
            number: input.number,
            params: 'overview'
          },
          async () => {
            upstreamReads.overview += 1
            return {
              ...pr,
              headRefOid: currentHead,
              commentsCount: 0,
              reviewsCount: 0,
              unresolvedReviewThreadsCount: 0
            }
          },
          { reader: context.reader, staleTime: 30_000 }
        )
      ),
      timeline: os.pr.timeline.handler(({ input, context }) =>
        readGitHub(
          server.query,
          {
            kind: 'detail',
            host: input.host ?? 'github.com',
            owner: input.owner,
            repo: input.repo,
            number: input.number,
            params: 'timeline'
          },
          async () => {
            upstreamReads.timeline += 1
            return {
              host: input.host ?? 'github.com',
              owner: input.owner,
              repo: input.repo,
              number: input.number,
              viewerLogin: 'alice',
              commits: [],
              reviews: [],
              comments: [],
              reviewThreads: []
            }
          },
          { reader: context.reader, staleTime: 30_000 }
        )
      ),
      checks: os.pr.checks.handler(({ input, context }) =>
        readGitHub(
          server.query,
          {
            kind: 'detail',
            host: input.host ?? 'github.com',
            owner: input.owner,
            repo: input.repo,
            number: input.number,
            params: 'checks'
          },
          async () => {
            upstreamReads.checks += 1
            return {
              host: input.host ?? 'github.com',
              owner: input.owner,
              repo: input.repo,
              number: input.number,
              checks: []
            }
          },
          { reader: context.reader, staleTime: 30_000 }
        )
      ),
      files: os.pr.files.handler(({ input, context }) =>
        readGitHub(
          server.query,
          {
            kind: 'detail',
            host: input.host ?? 'github.com',
            owner: input.owner,
            repo: input.repo,
            number: input.number,
            params: 'files'
          },
          async () => {
            upstreamReads.files += 1
            return {
              host: input.host ?? 'github.com',
              owner: input.owner,
              repo: input.repo,
              number: input.number,
              baseRefOid: baseOid,
              headRefOid: currentHead,
              files: []
            }
          },
          { reader: context.reader, staleTime: 30_000 }
        )
      )
    },
    inbox: {
      diff: os.inbox.diff.handler(() => ({
        diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
        truncated: false,
        commitOid: headA
      })),
      comment: os.inbox.comment.handler(() => commentSpy()),
      review: os.inbox.review.handler(() => reviewSpy())
    }
  }
  const pages = githubPages(surfaces, router, adapter, ctx)
  const request = { route: 'detail', scope, locale: 'en-us', target: selected }
  const model = await pages.readPage(request, signal)
  const target = { host: 'github.com', owner: 'CherryHQ', repo: 'studio', number: 42 }
  const life = new AbortController()
  const reader = { signal: life.signal, changed: vi.fn() }

  // F6: Preparing inbox.comment after pr.overview must remain valid when pr.timeline finishes.
  await pages.queryPage(request, model, { method: 'pr.overview', input: target }, signal, reader)
  const commentAction = await pages.preparePageAction(
    request,
    model,
    { method: 'inbox.comment', input: { ...target, body: 'Looks good' } },
    signal
  )
  await pages.queryPage(request, model, { method: 'pr.timeline', input: target }, signal, reader)
  if (commentAction.kind !== 'command') throw new Error('Expected command')
  await expect(commentAction.run(signal)).resolves.toEqual({ data: { ok: true } })
  expect(commentSpy).toHaveBeenCalledOnce()

  await pages.queryPage(request, model, { method: 'pr.checks', input: target }, signal, reader)
  await pages.queryPage(request, model, { method: 'pr.files', input: target }, signal, reader)
  await pages.queryPage(
    request,
    model,
    { method: 'inbox.diff', input: { ...target, baseRefOid: baseOid, headRefOid: headA } },
    signal,
    reader
  )
  expect(upstreamReads).toEqual({ overview: 1, timeline: 1, checks: 1, files: 1 })

  // F5: Default detail refresh (without host in focus) must invalidate all four host-qualified slices.
  await pages.refreshPage(request, model)
  await pages.queryPage(request, model, { method: 'pr.overview', input: target }, signal, reader)
  await pages.queryPage(request, model, { method: 'pr.timeline', input: target }, signal, reader)
  await pages.queryPage(request, model, { method: 'pr.checks', input: target }, signal, reader)
  await pages.queryPage(request, model, { method: 'pr.files', input: target }, signal, reader)
  expect(upstreamReads).toEqual({ overview: 2, timeline: 2, checks: 2, files: 2 })

  // F2: A newer pr.files revision must not advance stored headRefOid ahead of overview/diff.
  currentHead = headB
  await pages.refreshPage(request, model)
  await pages.queryPage(request, model, { method: 'pr.files', input: target }, signal, reader)
  await expect(
    pages.preparePageAction(
      request,
      model,
      { method: 'inbox.review', input: { ...target, commitId: headB, event: 'APPROVE', body: '' } },
      signal
    )
  ).rejects.toThrow('Unknown or stale GitHub target')

  // F6 (revision-sensitive): A prepared review for headA must reject once overview advances to headB.
  const reviewForA = await pages.preparePageAction(
    request,
    model,
    { method: 'inbox.review', input: { ...target, commitId: headA, event: 'APPROVE', body: '' } },
    signal
  )
  await pages.queryPage(request, model, { method: 'pr.overview', input: target }, signal, reader)
  if (reviewForA.kind !== 'command') throw new Error('Expected command')
  await expect(reviewForA.run(signal)).rejects.toThrow('Stale GitHub action')

  life.abort()
  server.dispose()
})

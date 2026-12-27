import { expect, it, vi } from 'vitest'

import type { SurfaceScope } from '@cherrystudio/plugin-sdk/server'

import en from '../../locales/en-us.json'
import zh from '../../locales/zh-cn.json'
import type { GitHubAdapter } from '../githubAdapter'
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
  const getAuthStatus = vi.fn(async (_signal: AbortSignal, _force?: boolean) => auth)
  const getPrArtifactCredential = vi.fn(async () => 'first-login')
  const adapter = {
    getAuthStatus,
    getPrArtifactCredential,
    getWorkspaceStatus: workspace,
    getRepoPullRequestDetail,
    getRepoPullRequestDiff
  } as unknown as GitHubAdapter
  const bound = vi.fn(async (): Promise<ReviewTarget[]> => [])
  const surfaces = createReviewSurfaces(adapter, bound, { 'en-us': en, 'zh-cn': zh })
  return {
    auth,
    getAuthStatus,
    getPrArtifactCredential,
    bound,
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
  expect(summary.badge).toMatchObject({ tone: 'error' })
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
it('reads only the selected pull request and rejects a different repository, head or unpinned diff', async () => {
  const { surfaces, getRepoPullRequestDetail, getRepoPullRequestDiff, file, detail } = fixture()
  const page = () => surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: selected }, signal)
  expect(await page()).toMatchObject({ number: 42, headRefOid: detail.headRefOid, diff: file.diff })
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
  expect(reading.badge).toEqual({ tone: 'error', label: en['details.pr.checks_failed'].replace('{{count}}', '1') })
  expect(reading.summary?.elements.find((node) => node.type === 'Icon')?.props).toMatchObject({ tone: 'error' })
  expect(reading.summary?.elements.find((node) => node.type === 'Button')?.props.label).toContain(
    en['pr.checks.state.failure']
  )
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

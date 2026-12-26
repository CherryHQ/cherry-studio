import { expect, it, vi } from 'vitest'

import type { SurfaceScope } from '@cherrystudio/plugin-sdk/server'

import en from '../../locales/en-us.json'
import zh from '../../locales/zh-cn.json'
import type { GitHubAdapter } from '../githubAdapter'
import { createReviewSurfaces, type ReviewTarget } from '../surfaces'

const repo = { host: 'github.com', owner: 'CherryHQ', repo: 'studio' }
const scope: SurfaceScope = {
  sessionId: 's',
  workspacePath: '/repo',
  workspaceId: 'w',
  environmentId: null,
  locale: 'en-us'
}
const signal = new AbortController().signal

function fixture() {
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
    pr: { number: 42, title: 'Use snapshots', checksFailed: failed, checksPending: 0, checksPassed: 4 }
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
  const adapter = {
    getAuthStatus: async () => auth,
    getWorkspaceStatus: workspace,
    getRepoPullRequestDetail,
    getRepoPullRequestDiff
  } as unknown as GitHubAdapter
  const bound = vi.fn(async (): Promise<ReviewTarget[]> => [])
  const surfaces = createReviewSurfaces(adapter, bound, { 'en-us': en, 'zh-cn': zh })
  return {
    auth,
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
  expect(summary.actions[0].target).toEqual({ ...repo, number: 42 })
  expect(summary.summary?.elements).toContainEqual(
    expect.objectContaining({ type: 'Badge', props: expect.objectContaining({ tone: 'error' }) })
  )
  pass()
  const next = await surfaces.read({ ...scope, locale: 'zh-cn' }, signal)
  expect(next.badge?.tone).toBe('success')
  expect(next.actions[0]).toEqual(summary.actions[0])
  expect(JSON.stringify(next.summary)).toContain(zh['pr.checks.state.success'])
})
it('discards a missing account and does not query an unrelated repository', async () => {
  const { surfaces, auth, workspace, getRepoPullRequestDetail } = fixture()
  const before = await surfaces.identity(signal)
  auth.authenticated = false
  expect(await surfaces.identity(signal)).not.toBe(before)
  expect((await surfaces.read(scope, signal)).actions).toEqual([])
  expect(workspace).not.toHaveBeenCalled()
  await expect(
    surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: { ...repo, number: 42 } }, signal)
  ).rejects.toThrow()
  expect(getRepoPullRequestDetail).not.toHaveBeenCalled()
})
it('reads only the selected pull request and rejects a different repository, head or unpinned diff', async () => {
  const { surfaces, getRepoPullRequestDetail, getRepoPullRequestDiff, file, detail } = fixture()
  const page = () =>
    surfaces.readPage!({ route: 'detail', scope, locale: 'en-us', target: { ...repo, number: 42 } }, signal)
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

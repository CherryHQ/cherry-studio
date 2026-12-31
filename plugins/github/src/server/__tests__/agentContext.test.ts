import { afterEach, describe, expect, it, vi } from 'vitest'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import { createGitHubAgentContextProvider } from '../agentContext'
import type { GhCliRunner } from '../cli'
import { createGhCliGitHubAdapter } from '../githubAdapter'
import { DEFAULT_GITHUB_SETTINGS } from '../settings'
import { createMockVcs } from './mockVcs'

const workspacePath = '/repo'
const review = { host: 'github.com', owner: 'CherryHQ', repo: 'cherry-studio', number: 7 }
function fixture() {
  const { provider } = createMockVcs()
  const server = pluginServerFixture()
  const settings = { ...DEFAULT_GITHUB_SETTINGS }
  const getSettings = async () => settings
  const account = { login: 'alice', title: 'Support gh CLI' }
  const readTitle = vi.fn(async (_signal?: AbortSignal) => account.title)
  const cli: GhCliRunner = {
    findGh: async () => '/gh',
    async runGh(args, opts) {
      if (args[0] === '--version') return { stdout: 'gh version 2', stderr: '' }
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com account ' + account.login, stderr: '' }
      const pr = {
        number: review.number,
        title: await readTitle(opts?.signal),
        state: 'OPEN',
        url: 'https://github.com/CherryHQ/cherry-studio/pull/7',
        headRefName: 'feat/test-pr',
        baseRefName: 'main',
        headRepositoryOwner: { login: 'CherryHQ' },
        statusCheckRollup: {
          contexts: { nodes: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }] }
        }
      }
      return { stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: [pr] } } } }), stderr: '' }
    }
  }
  const adapter = createGhCliGitHubAdapter(cli, { ...server, getVcsProvider: () => provider, getSettings })
  const inject = createGitHubAgentContextProvider(adapter, { getSettings })
  const turn = (signal = new AbortController().signal) =>
    inject({ workspacePath }, { pluginId: 'cherry.github', generation: 1, signal })
  return { turn, adapter, account, settings, readTitle, server }
}

describe('GitHub context from the workspace status', () => {
  afterEach(() => vi.useRealTimers())

  it('waits at most 400ms on a cold read and reuses the result in the slot and the next turn', async () => {
    vi.useFakeTimers()
    const { turn, readTitle, adapter } = fixture()
    const pending = Promise.withResolvers<string>()
    readTitle.mockReturnValueOnce(pending.promise)
    const finished = vi.fn()
    const result = turn().then(finished)
    await vi.advanceTimersByTimeAsync(399)
    expect(finished).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await result
    expect(finished).toHaveBeenCalledWith(null)
    pending.resolve('Ready')
    expect((await adapter.getWorkspaceStatus(workspacePath)).pr?.title).toBe('Ready')
    const item = await turn()
    expect(item?.id).toBe('github.pr')
    expect(item?.content).toContain('#7 "Ready"')
    expect(item?.content).toContain('1 failed')
    expect(readTitle).toHaveBeenCalledOnce()
  })

  it('serves a stale item for up to ten minutes, refreshing it only after a minute', async () => {
    vi.useFakeTimers()
    const { turn, account, readTitle } = fixture()
    const first = await turn()
    expect(first?.content).toContain(account.title)
    account.title = 'Updated'
    await vi.advanceTimersByTimeAsync(59_000)
    expect(await turn()).toEqual(first)
    expect(readTitle).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(2_000)
    const pending = Promise.withResolvers<string>()
    readTitle.mockReturnValueOnce(pending.promise)
    expect(await turn()).toEqual(first)
    expect(readTitle).toHaveBeenCalledTimes(2)
    pending.resolve(account.title)
    await vi.advanceTimersByTimeAsync(0)
    expect((await turn())?.content).toContain('Updated')
    await vi.advanceTimersByTimeAsync(600_001)
    readTitle.mockRejectedValueOnce(new Error('Network unavailable'))
    expect(await turn()).toBeNull()
  })

  it('can use the last complete status on a transient failure but not after an explicit invalidation', async () => {
    vi.useFakeTimers()
    const { turn, adapter, readTitle } = fixture()
    const first = await turn()
    expect(first).not.toBeNull()
    await vi.advanceTimersByTimeAsync(61_000)
    readTitle.mockRejectedValue(new Error('Read failed'))
    expect(await turn()).toEqual(first)
    await vi.advanceTimersByTimeAsync(0)
    expect(await turn()).toEqual(first)
    adapter.invalidatePullRequest(review)
    expect(await turn()).toBeNull()
  })

  it('does not carry an answer across cache clear, settings or identity changes', async () => {
    const { turn, adapter, account, settings, server } = fixture()
    expect((await turn())?.content).toContain('Support gh CLI')
    account.title = 'After clear'
    server.clearCache()
    expect((await turn())?.content).toContain(account.title)
    settings.ghExecutablePath = '/alternative/gh'
    account.title = 'Other CLI'
    expect((await turn())?.content).toContain(account.title)
    account.login = 'bob'
    account.title = 'Other user'
    await adapter.getAuthStatus(undefined, true)
    expect((await turn())?.content).toContain(account.title)
  })

  it('cancels an abandoned sole reader and never reuses its late result', async () => {
    vi.useFakeTimers()
    const { turn, readTitle } = fixture()
    const pending = Promise.withResolvers<string>()
    readTitle.mockReturnValueOnce(pending.promise)
    const controller = new AbortController()
    const result = turn(controller.signal)
    await vi.advanceTimersByTimeAsync(400)
    expect(await result).toBeNull()
    const signal = readTitle.mock.calls[0][0]
    expect(signal?.aborted).toBe(false)
    controller.abort()
    expect(signal?.aborted).toBe(true)
    pending.resolve('Abandoned')
    expect((await turn())?.content).toContain('Support gh CLI')
  })

  it('skips the read when injection is disabled', async () => {
    const { turn, readTitle, settings } = fixture()
    settings.agentInjectContext = false
    expect(await turn()).toBeNull()
    expect(readTitle).not.toHaveBeenCalled()
  })
})

// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearAllGitHubUiCaches, syncGitHubIdentity } from '../githubDataCache'
import { GitHubPrSidebarBadge } from '../GitHubPrSidebarBadge'
import { GitHubPrSummarySection } from '../GitHubPrSummarySection'
import { clearMockPluginQueries, useMockPluginEvent, useMockPluginQuery } from './mockPluginQuery'

const mockWorkspaceStatus = vi.fn()
const mockInboxDetail = vi.fn()
let mockSessionsByPr: Record<string, readonly string[]> | undefined
let mockReturnFallbackDirectly = false

const mockRpcClient = {
  workspace: { status: (...args: unknown[]) => mockWorkspaceStatus(...args) },
  inbox: { detail: (...args: unknown[]) => mockInboxDetail(...args) }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  usePersistCache: <T,>(_key: string, fallback: T) =>
    [(mockReturnFallbackDirectly ? fallback : (mockSessionsByPr ?? fallback)) as T, vi.fn()] as const,
  usePluginEvent: (token: never, handler: never) => useMockPluginEvent(token, handler),
  usePluginQuery: (opts: never) => useMockPluginQuery(opts),
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('@cherrystudio/plugin-sdk/ui/agent', () => ({
  useAgentSessionActions: () => ({ openRightPanel: vi.fn() })
}))

vi.mock('@cherrystudio/plugin-vcs/contract', () => ({
  vcsTargetBranchChangedEvent: { event: 'vcs.targetBranch.changed', pluginId: 'builtin.vcs' }
}))

describe('GitHubPrSidebarBadge', () => {
  beforeEach(() => {
    clearAllGitHubUiCaches()
    clearMockPluginQueries()
    mockWorkspaceStatus.mockReset()
    mockInboxDetail.mockReset()
    mockSessionsByPr = {}
    mockReturnFallbackDirectly = false
  })

  afterEach(() => {
    cleanup()
    clearAllGitHubUiCaches()
    clearMockPluginQueries()
  })

  it('renders workspace PR status with CI check dot', async () => {
    mockWorkspaceStatus.mockResolvedValue({
      isGitRepo: true,
      isGitHubRepo: true,
      host: 'github.com',
      owner: 'acme',
      repo: 'app',
      branch: 'feat/show',
      defaultBranch: 'main',
      isDefaultBranch: false,
      hasUpstream: true,
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      workingTreeClean: true,
      hasConflicts: false,
      ghInstalled: true,
      ghAuthenticated: true,
      pr: {
        number: 42,
        title: 'Add Show menu',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/acme/app/pull/42',
        headRefName: 'feat/show',
        baseRefName: 'main',
        reviewDecision: null,
        checksTotal: 3,
        checksPassed: 2,
        checksFailed: 1,
        checksPending: 0
      }
    })

    render(
      <GitHubPrSidebarBadge
        scope={{
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          workspacePath: '/repo',
          isStreaming: false
        }}
      />
    )

    const badge = await screen.findByTestId('github-pr-sidebar-badge')
    expect(badge.textContent).toContain('#42')
    expect(badge.getAttribute('title')).toBe('#42 Add Show menu')
    expect(badge.querySelector('.bg-error')).not.toBeNull()
  })

  it('renders bound PRs from pr_agent_sessions with a +N overflow count and resets on cache clear', async () => {
    mockSessionsByPr = {
      'github.com::alice\0acme/app#101': ['sess-2'],
      'github.com::alice\0acme/app#102': ['sess-2']
    }
    mockInboxDetail.mockImplementation(async ({ number }: { number: number }) => ({
      host: 'github.com',
      owner: 'acme',
      repo: 'app',
      number,
      title: `PR ${number}`,
      state: 'MERGED',
      isDraft: false,
      checks: [],
      reviewDecision: null
    }))

    render(
      <GitHubPrSidebarBadge
        scope={{
          sessionId: 'sess-2',
          workspaceId: null,
          workspacePath: null,
          isStreaming: false
        }}
      />
    )

    const badge = await screen.findByTestId('github-pr-sidebar-badge')
    expect(badge.textContent).toContain('#101')
    expect(badge.textContent).toContain('+1')
    expect(mockWorkspaceStatus).not.toHaveBeenCalled()

    act(() => {
      clearAllGitHubUiCaches()
    })
    await waitFor(() => expect(screen.queryByTestId('github-pr-sidebar-badge')).toBeNull())
  })

  it('renders nothing when no workspace PR or bound PR exists', async () => {
    const { container } = render(
      <GitHubPrSidebarBadge
        scope={{
          sessionId: 'sess-empty',
          workspaceId: null,
          workspacePath: null,
          isStreaming: false
        }}
      />
    )

    expect(container.innerHTML).toBe('')
    expect(mockWorkspaceStatus).not.toHaveBeenCalled()
    expect(mockInboxDetail).not.toHaveBeenCalled()
  })

  it('does not loop when usePersistCache returns the fallback directly on system workspaces', async () => {
    mockReturnFallbackDirectly = true
    let renders = 0
    function CountingBadge() {
      renders += 1
      return (
        <GitHubPrSidebarBadge
          scope={{
            sessionId: 'sess-system',
            workspaceId: null,
            workspacePath: null,
            isStreaming: false
          }}
        />
      )
    }

    render(<CountingBadge />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(renders).toBeLessThanOrEqual(3)
  })

  it('does not poison global gh backoff when a workspace is not a GitHub repository', async () => {
    mockWorkspaceStatus
      .mockResolvedValueOnce({
        isGitRepo: false,
        isGitHubRepo: false,
        host: undefined,
        owner: undefined,
        repo: undefined,
        branch: null,
        defaultBranch: null,
        isDefaultBranch: false,
        hasUpstream: false,
        ahead: 0,
        behind: 0,
        dirtyCount: 0,
        workingTreeClean: true,
        hasConflicts: false,
        ghInstalled: false,
        ghAuthenticated: false,
        pr: null
      })
      .mockResolvedValueOnce({
        isGitRepo: true,
        isGitHubRepo: true,
        host: 'github.com',
        owner: 'acme',
        repo: 'app',
        branch: 'feat/ok',
        defaultBranch: 'main',
        isDefaultBranch: false,
        hasUpstream: true,
        ahead: 0,
        behind: 0,
        dirtyCount: 0,
        workingTreeClean: true,
        hasConflicts: false,
        ghInstalled: true,
        ghAuthenticated: true,
        pr: {
          number: 77,
          title: 'Works after local folder',
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/acme/app/pull/77',
          headRefName: 'feat/ok',
          baseRefName: 'main',
          reviewDecision: null,
          checksTotal: 1,
          checksPassed: 1,
          checksFailed: 0,
          checksPending: 0
        }
      })

    const first = render(
      <GitHubPrSidebarBadge
        scope={{ sessionId: 'sess-local', workspaceId: 'ws-local', workspacePath: '/local', isStreaming: false }}
      />
    )
    await waitFor(() => expect(mockWorkspaceStatus).toHaveBeenCalledTimes(1))
    first.unmount()

    render(
      <GitHubPrSidebarBadge
        scope={{ sessionId: 'sess-gh', workspaceId: 'ws-gh', workspacePath: '/gh-repo', isStreaming: false }}
      />
    )
    const badge = await screen.findByTestId('github-pr-sidebar-badge')
    expect(badge.textContent).toContain('#77')
    expect(mockWorkspaceStatus).toHaveBeenCalledTimes(2)
  })

  it('forwards AbortSignal to RPC calls and frees concurrency slots when unmounted', async () => {
    const signals: AbortSignal[] = []
    mockWorkspaceStatus.mockImplementation((input: { workspacePath: string }, options?: { signal?: AbortSignal }) => {
      if (options?.signal) signals.push(options.signal)
      if (input.workspacePath === '/repo-3') {
        return Promise.resolve({
          isGitRepo: true,
          isGitHubRepo: true,
          host: 'github.com',
          owner: 'acme',
          repo: 'app',
          branch: 'feat/3',
          defaultBranch: 'main',
          isDefaultBranch: false,
          hasUpstream: true,
          ahead: 0,
          behind: 0,
          dirtyCount: 0,
          workingTreeClean: true,
          hasConflicts: false,
          ghInstalled: true,
          ghAuthenticated: true,
          pr: {
            number: 3,
            title: 'Third row',
            state: 'OPEN',
            isDraft: false,
            url: 'https://github.com/acme/app/pull/3',
            headRefName: 'feat/3',
            baseRefName: 'main',
            reviewDecision: null,
            checksTotal: 0,
            checksPassed: 0,
            checksFailed: 0,
            checksPending: 0
          }
        })
      }
      return new Promise(() => {})
    })

    const view = render(
      <>
        <GitHubPrSidebarBadge
          scope={{ sessionId: 's1', workspaceId: 'w1', workspacePath: '/repo-1', isStreaming: false }}
        />
        <GitHubPrSidebarBadge
          scope={{ sessionId: 's2', workspaceId: 'w2', workspacePath: '/repo-2', isStreaming: false }}
        />
        <GitHubPrSidebarBadge
          scope={{ sessionId: 's3', workspaceId: 'w3', workspacePath: '/repo-3', isStreaming: false }}
        />
      </>
    )

    await waitFor(() => expect(mockWorkspaceStatus).toHaveBeenCalledTimes(2))
    expect(signals).toHaveLength(2)

    view.rerender(
      <GitHubPrSidebarBadge
        scope={{ sessionId: 's3', workspaceId: 'w3', workspacePath: '/repo-3', isStreaming: false }}
      />
    )

    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(true)
    const badge = await screen.findByTestId('github-pr-sidebar-badge')
    expect(badge.textContent).toContain('#3')
  })

  it('fences stale in-flight results on invalidation and clears badges on account switch', async () => {
    syncGitHubIdentity({ installed: true, authenticated: true, host: 'github.com', username: 'alice' })
    let resolveStatus!: (value: unknown) => void
    mockWorkspaceStatus.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve
        })
    )

    const { rerender } = render(
      <GitHubPrSidebarBadge
        scope={{ sessionId: 'sess-fence', workspaceId: 'ws-fence', workspacePath: '/fence', isStreaming: false }}
      />
    )
    await waitFor(() => expect(mockWorkspaceStatus).toHaveBeenCalledTimes(1))

    clearMockPluginQueries()
    await act(async () => {
      resolveStatus({
        isGitRepo: true,
        isGitHubRepo: true,
        host: 'github.com',
        owner: 'acme',
        repo: 'app',
        branch: 'feat/stale',
        defaultBranch: 'main',
        isDefaultBranch: false,
        hasUpstream: true,
        ahead: 0,
        behind: 0,
        dirtyCount: 0,
        workingTreeClean: true,
        hasConflicts: false,
        ghInstalled: true,
        ghAuthenticated: true,
        pr: {
          number: 99,
          title: 'Stale PR',
          state: 'OPEN',
          isDraft: false,
          url: 'https://github.com/acme/app/pull/99',
          headRefName: 'feat/stale',
          baseRefName: 'main',
          reviewDecision: null,
          checksTotal: 0,
          checksPassed: 0,
          checksFailed: 0,
          checksPending: 0
        }
      })
      await Promise.resolve()
    })

    expect(screen.queryByTestId('github-pr-sidebar-badge')).toBeNull()

    mockWorkspaceStatus.mockResolvedValue({
      isGitRepo: true,
      isGitHubRepo: true,
      host: 'github.com',
      owner: 'acme',
      repo: 'app',
      branch: 'feat/alice',
      defaultBranch: 'main',
      isDefaultBranch: false,
      hasUpstream: true,
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      workingTreeClean: true,
      hasConflicts: false,
      ghInstalled: true,
      ghAuthenticated: true,
      pr: {
        number: 100,
        title: 'Alice PR',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/acme/app/pull/100',
        headRefName: 'feat/alice',
        baseRefName: 'main',
        reviewDecision: null,
        checksTotal: 0,
        checksPassed: 0,
        checksFailed: 0,
        checksPending: 0
      }
    })
    rerender(
      <GitHubPrSidebarBadge
        key="switch"
        scope={{ sessionId: 'sess-fence', workspaceId: 'ws-fence', workspacePath: '/fence', isStreaming: false }}
      />
    )
    expect(await screen.findByTestId('github-pr-sidebar-badge')).not.toBeNull()

    act(() => {
      syncGitHubIdentity({ installed: true, authenticated: true, host: 'github.com', username: 'bob' })
    })
    await waitFor(() => expect(screen.queryByTestId('github-pr-sidebar-badge')).toBeNull())
  })

  it('preserves pending and passing CI dots when cache is populated by GitHubPrSummarySection', async () => {
    mockWorkspaceStatus.mockResolvedValue({
      isGitRepo: true,
      isGitHubRepo: true,
      host: 'github.com',
      owner: 'acme',
      repo: 'app',
      branch: 'feat/ci',
      defaultBranch: 'main',
      isDefaultBranch: false,
      hasUpstream: true,
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      workingTreeClean: true,
      hasConflicts: false,
      ghInstalled: true,
      ghAuthenticated: true,
      pr: {
        number: 55,
        title: 'Pending CI PR',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/acme/app/pull/55',
        headRefName: 'feat/ci',
        baseRefName: 'main',
        reviewDecision: null,
        checksTotal: 2,
        checksPassed: 1,
        checksFailed: 0,
        checksPending: 1
      }
    })

    const overview = render(
      <GitHubPrSummarySection
        scope={{ sessionId: 'sess-ci', workspaceId: 'ws-ci', workspacePath: '/ci-repo', isStreaming: false }}
      />
    )
    await waitFor(() => expect(screen.getByText('Pending CI PR')).toBeTruthy())
    overview.unmount()

    render(
      <GitHubPrSidebarBadge
        scope={{ sessionId: 'sess-ci', workspaceId: 'ws-ci', workspacePath: '/ci-repo', isStreaming: false }}
      />
    )
    const badge = await screen.findByTestId('github-pr-sidebar-badge')
    expect(badge.querySelector('.bg-warning')).not.toBeNull()
    expect(mockWorkspaceStatus).toHaveBeenCalledTimes(1)
  })
})

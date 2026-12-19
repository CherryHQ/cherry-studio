// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearAllGitHubUiCaches } from '../githubDataCache'
import { GitHubPrSidebarBadge } from '../GitHubPrSidebarBadge'

const mockWorkspaceStatus = vi.fn()
const mockInboxDetail = vi.fn()
let mockSessionsByPr: Record<string, readonly string[]> = {}

const mockRpcClient = {
  workspace: { status: (...args: unknown[]) => mockWorkspaceStatus(...args) },
  inbox: { detail: (...args: unknown[]) => mockInboxDetail(...args) }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  usePersistCache: <T,>() => [mockSessionsByPr as unknown as T, vi.fn()] as const,
  usePluginEvent: () => {},
  usePluginRpcClient: () => mockRpcClient
}))

vi.mock('@cherrystudio/plugin-vcs/contract', () => ({
  vcsTargetBranchChangedEvent: { event: 'vcs.targetBranch.changed', pluginId: 'builtin.vcs' }
}))

describe('GitHubPrSidebarBadge', () => {
  beforeEach(() => {
    clearAllGitHubUiCaches()
    mockWorkspaceStatus.mockReset()
    mockInboxDetail.mockReset()
    mockSessionsByPr = {}
  })

  afterEach(() => {
    cleanup()
    clearAllGitHubUiCaches()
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
})

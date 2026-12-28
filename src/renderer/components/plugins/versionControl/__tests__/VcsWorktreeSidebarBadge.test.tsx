// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { VcsWorktreeSidebarBadge } from '../VcsWorktreeSidebarBadge'

const gitProviderId = 'test.version-control'
const gitWorktreeId = 'tree'
describe('VcsWorktreeSidebarBadge', () => {
  it('renders the worktree name for an active VCS worktree environment', () => {
    render(
      <VcsWorktreeSidebarBadge
        pluginId={gitProviderId}
        provisionerId={gitWorktreeId}
        scope={{
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          workspacePath: '/worktrees/feat-a',
          environment: {
            id: 'env-1',
            name: 'feat/sidebar-show',
            path: '/worktrees/feat-a',
            pluginId: gitProviderId,
            provisionerId: gitWorktreeId
          },
          isStreaming: false
        }}
      />
    )

    const badge = screen.getByTestId('vcs-worktree-sidebar-badge')
    expect(badge.textContent).toBe('feat/sidebar-show')
    expect(badge.getAttribute('title')).toBe('feat/sidebar-show')
  })

  it('shows only the branch for legacy combined environment names', () => {
    render(
      <VcsWorktreeSidebarBadge
        pluginId={gitProviderId}
        provisionerId={gitWorktreeId}
        scope={{
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          workspacePath: '/worktrees/feat-a',
          environment: {
            id: 'env-2',
            name: 'cherry-studio (cherry/worktree-f9a4e4)',
            path: '/worktrees/feat-a',
            pluginId: gitProviderId,
            provisionerId: gitWorktreeId
          },
          isStreaming: false
        }}
      />
    )

    const badge = screen.getByTestId('vcs-worktree-sidebar-badge')
    expect(badge.textContent).toBe('cherry/worktree-f9a4e4')
    expect(badge.getAttribute('title')).toBe('cherry/worktree-f9a4e4')
  })

  it('renders nothing when there is no matching worktree environment', () => {
    const { container, rerender } = render(
      <VcsWorktreeSidebarBadge
        pluginId={gitProviderId}
        provisionerId={gitWorktreeId}
        scope={{
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          workspacePath: '/repo',
          environment: null,
          isStreaming: false
        }}
      />
    )
    expect(container.innerHTML).toBe('')

    rerender(
      <VcsWorktreeSidebarBadge
        pluginId={gitProviderId}
        provisionerId={gitWorktreeId}
        scope={{
          sessionId: 'sess-1',
          workspaceId: 'ws-1',
          workspacePath: '/repo',
          environment: {
            id: 'env-2',
            name: 'other-env',
            path: '/other',
            pluginId: 'other.plugin',
            provisionerId: gitWorktreeId
          },
          isStreaming: false
        }}
      />
    )
    expect(container.innerHTML).toBe('')
  })
})

import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { TooltipProvider } from '@cherrystudio/ui'
import type { UseGitChangesStatusResult } from '@renderer/hooks/agent/useGitChanges'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import { AgentWorktreeCapsule } from '../AgentWorktreeCapsule'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  invalidate: vi.fn(async () => {}),
  refresh: vi.fn(async () => null),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  gitCtx: null as UseGitChangesStatusResult | null
}))

vi.mock('../../AgentRightPane', () => ({
  useOptionalAgentGitStatus: () => mocks.gitCtx
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@renderer/data/hooks/useDataApi', () => ({
  useInvalidateCache: () => mocks.invalidate
}))

vi.mock('@renderer/services/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    warning: vi.fn(),
    info: vi.fn()
  }
}))

vi.mock('@renderer/components/OpenTarget', () => ({
  OpenTargetButton: ({ tooltip }: { tooltip?: string }) => (
    <button type="button" data-testid="agent-worktree-open-target" aria-label={tooltip ?? 'open'} />
  )
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key)
  })
}))

function createWorktreeSession(removedAt: string | null = null): AgentSessionEntity {
  return {
    id: 'session-1',
    agentId: 'agent-1',
    name: 'Worktree session',
    isNameManuallyEdited: false,
    workspaceId: 'ws-wt',
    workspace: {
      id: 'ws-wt',
      name: 'Worktree copy',
      path: '/tmp/worktrees/wt-1',
      type: 'worktree',
      orderKey: 'a',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    worktree: {
      workspaceId: 'ws-wt',
      parentWorkspaceId: 'ws-1',
      repoCommonDir: '/tmp/repo/.git',
      branch: 'cherry/feat-top',
      baseRef: 'main',
      branchCreatedByCherry: true,
      includeFiles: [],
      removedAt,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    },
    orderKey: 'a',
    lastActivityAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
}

function createGitCtx(branch = 'cherry/feat-top'): UseGitChangesStatusResult {
  return {
    status: {
      isGitRepo: true,
      gitAvailable: true,
      repoRoot: '/tmp/worktrees/wt-1',
      kind: 'worktree',
      branch,
      headOid: 'abc123',
      isUnborn: false,
      isDetached: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      mergeInProgress: false,
      rebaseInProgress: false,
      hasRemote: false,
      defaultRemote: null,
      files: [],
      branches: [
        { name: branch, fullRef: `refs/heads/${branch}`, isCurrent: true, isRemote: false },
        { name: 'feat/next', fullRef: 'refs/heads/feat/next', isCurrent: false, isRemote: false }
      ]
    },
    loading: false,
    error: null,
    revision: 1,
    refresh: mocks.refresh
  }
}

describe('AgentWorktreeCapsule', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.ipcRequest.mockResolvedValue({ branch: 'feat/next', headOid: 'def456' })
    mocks.gitCtx = createGitCtx()
  })

  it('shows live branch switcher when Git status is available and switches branches via IPC', async () => {
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <AgentWorktreeCapsule session={createWorktreeSession()} />
      </TooltipProvider>
    )

    const trigger = screen.getByTestId('agent-topbar-git-branch-trigger')
    expect(trigger).toHaveTextContent('cherry/feat-top')

    await user.click(trigger)
    await user.click(await screen.findByRole('button', { name: 'feat/next' }))

    await waitFor(() =>
      expect(mocks.ipcRequest).toHaveBeenCalledWith('git.changes.switch_branch', {
        workspaceId: 'ws-wt',
        branch: 'feat/next'
      })
    )
    expect(mocks.invalidate).toHaveBeenCalledWith(['/agent-sessions'])
    expect(mocks.refresh).toHaveBeenCalled()
  })

  it('shows unavailable capsule and hides branch switcher when worktree has been removed', () => {
    render(
      <TooltipProvider>
        <AgentWorktreeCapsule session={createWorktreeSession('2026-01-02T00:00:00.000Z')} />
      </TooltipProvider>
    )

    expect(screen.getByTestId('agent-worktree-unavailable-capsule')).toBeInTheDocument()
    expect(screen.queryByTestId('agent-topbar-git-branch-trigger')).toBeNull()
  })
})

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GitBranchStatusPill } from '../GitBranchStatusPill'

const mockGetCurrentBranch = vi.fn()
const mockListRefs = vi.fn()
const mockNotify = vi.fn()
const mockRpcClient = {
  worktree: {
    getCurrentBranch: (...args: unknown[]) => mockGetCurrentBranch(...args),
    listRefs: (...args: unknown[]) => mockListRefs(...args)
  },
  branch: {
    inspectSwitch: vi.fn(),
    switch: vi.fn()
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({ t: (key: string, vars?: { ref: string }) => vars?.ref ?? key })
}))

describe('GitBranchStatusPill', () => {
  beforeEach(() => {
    // jsdom has no layout, so give the virtualizer the popover viewport height.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(288)
    mockGetCurrentBranch.mockReset()
    mockListRefs.mockReset()
    mockNotify.mockReset()
    mockRpcClient.branch.inspectSwitch.mockReset()
    mockRpcClient.branch.switch.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('checks the live checkout before treating the displayed branch as a no-op', async () => {
    const item = {
      ref: 'refs/heads/main',
      name: 'main',
      kind: 'local',
      isCurrent: true,
      isDefault: true,
      isWorktree: false
    }
    mockGetCurrentBranch.mockResolvedValue({ branch: 'main' })
    mockListRefs.mockResolvedValue({
      items: [{ name: item.name, local: item, remotes: [] }],
      totalCount: 1,
      currentBranch: 'main'
    })
    mockRpcClient.branch.inspectSwitch
      .mockResolvedValueOnce({ isCurrent: true, dirtyCount: 1, targetBranchName: 'main' })
      .mockResolvedValueOnce({ isCurrent: false, dirtyCount: 0, targetBranchName: 'main' })
    mockRpcClient.branch.switch.mockResolvedValue({ branch: 'main', stashed: false })
    render(<GitBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    const trigger = await screen.findByTestId('git-branch-switcher-trigger')
    const choose = async () => {
      fireEvent.click(trigger)
      fireEvent.click(await screen.findByTitle('main'))
      await act(async () => {})
    }
    await choose()
    expect(mockRpcClient.branch.inspectSwitch).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('git-branch-switch-carry')).toBeNull()
    expect(mockRpcClient.branch.switch).not.toHaveBeenCalled()
    await choose()
    expect(mockRpcClient.branch.switch).toHaveBeenCalledWith({
      workspacePath: '/repo',
      targetRef: item.ref,
      targetKind: 'local',
      strategy: 'normal'
    })
  })

  it('fetches getCurrentBranch once on mount, preserves loaded pill if listRefs fails, and refreshes via listRefs on open', async () => {
    mockGetCurrentBranch.mockResolvedValue({ branch: 'main' })
    mockListRefs.mockRejectedValueOnce(new Error('transient listRefs failure')).mockResolvedValueOnce({
      items: [
        {
          name: 'feature/refreshed',
          remotes: [],
          local: {
            ref: 'refs/heads/feature/refreshed',
            name: 'feature/refreshed',
            kind: 'local',
            isCurrent: true,
            isDefault: false,
            isWorktree: false
          }
        }
      ],
      totalCount: 1,
      currentBranch: 'feature/refreshed'
    })

    render(<GitBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    await act(async () => {})

    // Only GitBranchStatusPill issues the initial getCurrentBranch RPC; child popover skips duplicate fetch.
    expect(mockGetCurrentBranch).toHaveBeenCalledTimes(1)
    const trigger = screen.getByTestId('git-branch-switcher-trigger')
    expect(trigger.textContent).toBe('main')

    // Opening the popover refreshes refs via listRefs; a transient failure must not clear the pill.
    fireEvent.click(trigger)
    await act(async () => {})
    expect(mockListRefs).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('git-branch-switcher-trigger').textContent).toBe('main')

    // Close and reopen: successful listRefs refreshes currentBranch.
    fireEvent.click(screen.getByTestId('git-branch-switcher-trigger'))
    fireEvent.click(screen.getByTestId('git-branch-switcher-trigger'))
    await act(async () => {})
    expect(mockListRefs).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('git-branch-switcher-trigger').textContent).toBe('feature/refreshed')
  })
})

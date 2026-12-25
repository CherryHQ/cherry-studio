// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BranchPage, CurrentBranchInput } from '../../server/rpcContract'
import { REF_LIST_LIMIT } from '../../shared/refList'
import { GitBranchStatusPill } from '../GitBranchStatusPill'
import { WorktreeBaseRefPicker } from '../WorktreeBaseRefPicker'

const mockGetCurrentBranch = vi.fn()
const mockGetCachedRefs = vi.fn()
const mockListRefs = vi.fn()
const mockNotify = vi.fn()
const mockRpcClient = {
  worktree: {
    getCurrentBranch: (...args: unknown[]) => mockGetCurrentBranch(...args),
    getCachedRefs: (...args: unknown[]) => mockGetCachedRefs(...args),
    listRefs: (...args: unknown[]) => mockListRefs(...args),
    getBaseDefaults: vi.fn(async () => ({ startFromRemote: false, remote: null }))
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

function branchPage(currentBranch: string): BranchPage {
  const names = ['main', 'feature/two']
  return {
    currentBranch,
    totalCount: names.length,
    items: names.map((name) => ({
      name,
      remotes: [],
      local: {
        ref: 'refs/heads/' + name,
        name,
        kind: 'local',
        isCurrent: name === currentBranch,
        isDefault: name === 'main',
        isWorktree: false
      }
    }))
  }
}

describe('GitBranchStatusPill', () => {
  beforeEach(() => {
    // jsdom has no layout, so give the virtualizer the popover viewport height.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(288)
    mockGetCurrentBranch.mockReset()
    mockGetCachedRefs.mockReset().mockResolvedValue(null)
    mockListRefs.mockReset()
    mockNotify.mockReset()
    mockRpcClient.branch.inspectSwitch.mockReset()
    mockRpcClient.branch.switch.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each(['before reopening', 'while open'])(
    'follows an external checkout %s without rescanning unchanged refs',
    async (when) => {
      vi.useFakeTimers()
      const initial = branchPage('main')
      const next = branchPage('feature/two')
      const onReopen = when === 'before reopening'
      mockGetCurrentBranch.mockResolvedValue({ branch: 'main' })
      mockListRefs.mockResolvedValueOnce(initial)
      render(<GitBranchStatusPill workspacePath="/repo" isIsolated={false} />)
      await act(async () => {})
      const trigger = screen.getByTestId('git-branch-switcher-trigger')
      const toggle = () =>
        act(async () => {
          fireEvent.click(trigger)
        })
      await toggle()
      expect(screen.getByTitle('main').textContent).toContain('worktree.ref.current')
      await toggle()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      const pending = Promise.withResolvers<BranchPage>()
      mockGetCachedRefs.mockResolvedValueOnce({ ...initial, shouldRevalidate: true })
      mockListRefs.mockReturnValueOnce(pending.promise).mockResolvedValue(next)
      if (onReopen) mockGetCurrentBranch.mockResolvedValue({ branch: next.currentBranch })
      await toggle()
      expect(screen.getByTitle('main').textContent).toContain('worktree.ref.current')
      expect.soft(screen.queryByText('common.loading')).toBeNull()
      await act(async () => {
        pending.resolve(onReopen ? next : initial)
      })
      if (onReopen) expect(trigger.textContent).toBe('feature/two')
      else mockGetCurrentBranch.mockResolvedValue({ branch: next.currentBranch })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6100)
      })
      expect(trigger.textContent).toBe('feature/two')
      expect(screen.getByTitle('feature/two').getAttribute('aria-pressed')).toBe('true')
      expect(screen.getByTitle('feature/two').textContent).toContain('worktree.ref.current')
      expect(screen.getByTitle('main').textContent).not.toContain('worktree.ref.current')
      expect(mockListRefs).toHaveBeenCalledTimes(onReopen ? 2 : 3)
      expect(mockListRefs.mock.calls[1][0].activeRef).toBeUndefined()
      await toggle()
      mockGetCurrentBranch.mockClear()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6100)
      })
      expect(mockGetCurrentBranch).not.toHaveBeenCalled()
    }
  )

  it('requests a preload and replaces the cached branch with a live read without opening the menu', async () => {
    const fresh = Promise.withResolvers<{ branch: string }>()
    mockGetCurrentBranch.mockImplementation(({ readMode }: CurrentBranchInput) =>
      readMode === 'refresh' ? fresh.promise : Promise.resolve({ branch: 'cached', shouldRevalidate: true })
    )
    render(<GitBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    await act(async () => {})
    const trigger = screen.getByTestId('git-branch-switcher-trigger')
    expect(trigger.textContent).toBe('cached')
    expect(mockGetCurrentBranch).toHaveBeenCalledWith(
      { workspacePath: '/repo', readMode: 'prefer-cache', preloadLimit: expect.any(Number) },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    await act(async () => {
      fresh.resolve({ branch: 'live' })
    })
    expect(trigger.textContent).toBe('live')
    expect(mockListRefs).not.toHaveBeenCalled()
  })

  it('ignores a late refresh from another workspace and skips preloading a read-only picker', async () => {
    const late = Promise.withResolvers<{ branch: string }>()
    mockGetCurrentBranch.mockImplementation(({ workspacePath, readMode }: CurrentBranchInput) => {
      if (workspacePath === '/other') return Promise.resolve({ branch: 'other' })
      return readMode === 'refresh' ? late.promise : Promise.resolve({ branch: 'cached', shouldRevalidate: true })
    })
    const { rerender } = render(<GitBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    await act(async () => {})
    expect(mockGetCurrentBranch).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: '/repo', readMode: 'refresh' }),
      expect.anything()
    )
    rerender(<GitBranchStatusPill workspacePath="/other" isIsolated />)
    await act(async () => {})
    expect(screen.getByTestId('git-branch-readonly-pill').textContent).toBe('other')
    await act(async () => {
      late.resolve({ branch: 'obsolete' })
    })
    expect(mockGetCurrentBranch.mock.calls.at(-1)?.[0].preloadLimit).toBeUndefined()
    expect(screen.getByTestId('git-branch-readonly-pill').textContent).toBe('other')
  })

  it('reuses the branch picker preload limit when switching to an explicit worktree base', async () => {
    mockGetCurrentBranch.mockResolvedValue({ branch: 'main' })
    const { rerender } = render(<GitBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    await act(async () => {})
    const { preloadLimit } = mockGetCurrentBranch.mock.calls[0][0]
    expect(preloadLimit).toBeGreaterThan(0)
    rerender(<WorktreeBaseRefPicker parentPath="/repo" value={{ baseRef: 'refs/heads/chosen' }} onChange={vi.fn()} />)
    await act(async () => {})
    expect(mockGetCurrentBranch.mock.calls[1][0]).toMatchObject({ workspacePath: '/repo', preloadLimit })
    expect(screen.getByTestId('worktree-base-ref-trigger').textContent).toBe('chosen')
    expect(mockListRefs).not.toHaveBeenCalled()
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
    const { preloadLimit } = mockGetCurrentBranch.mock.calls[0][0]
    expect(preloadLimit).toBeGreaterThan(0)
    expect(preloadLimit).toBeLessThanOrEqual(REF_LIST_LIMIT)
    expect(mockGetCachedRefs.mock.calls[0][0].limit).toBe(preloadLimit)
    expect(mockListRefs.mock.calls[0][0].limit).toBe(preloadLimit)
    expect(screen.getByTestId('git-branch-switcher-trigger').textContent).toBe('main')

    // Close and reopen: successful listRefs refreshes currentBranch.
    fireEvent.click(screen.getByTestId('git-branch-switcher-trigger'))
    fireEvent.click(screen.getByTestId('git-branch-switcher-trigger'))
    await act(async () => {})
    expect(mockListRefs).toHaveBeenCalledTimes(2)
    expect(mockListRefs.mock.calls[1][0].activeRef).toBeUndefined()
    expect(screen.getByTestId('git-branch-switcher-trigger').textContent).toBe('feature/refreshed')
    expect(screen.getByTitle('feature/refreshed').getAttribute('aria-pressed')).toBe('true')
  })
})

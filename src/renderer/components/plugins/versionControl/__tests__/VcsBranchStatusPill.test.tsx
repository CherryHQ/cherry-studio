// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { VcsBranchQuery } from '@cherrystudio/protocol/domain/version-control'

import { VcsBranchStatusPill } from '../VcsBranchStatusPill'
import { WorktreeBaseRefPicker } from '../WorktreeBaseRefPicker'

const mockGetCurrentBranch = vi.fn()
const mockGetCachedRefs = vi.fn()
const mockListRefs = vi.fn()
const mockNotify = vi.fn()
const mockRpcClient = {
  refs: {
    getCurrentBranch: (...args: unknown[]) => mockGetCurrentBranch(...args),
    getCachedRefs: (...args: unknown[]) => mockGetCachedRefs(...args),
    listRefs: (...args: unknown[]) => mockListRefs(...args),
    getBaseDefaults: vi.fn(async () => ({
      ref: 'chosen-id',
      label: 'chosen',
      preferRemote: false,
      usingRemote: false,
      retained: {},
      persist: false
    }))
  },
  branch: {
    inspectSwitch: vi.fn(),
    switch: vi.fn()
  }
}

vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/hooks/plugins/pluginScope', () => ({
  usePluginEventSubscriber: () => vi.fn(),
  useWindow: () => ({ notify: mockNotify, openExternalUrl: vi.fn(async () => {}) }),
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({ t: (key: string, vars?: { ref: string }) => vars?.ref ?? key })
}))

describe('VcsBranchStatusPill', () => {
  beforeEach(() => {
    // jsdom has no layout or ResizeObserver, so stub them for Radix ScrollArea and virtualizer.
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(288)
    mockGetCurrentBranch.mockReset()
    mockGetCachedRefs.mockReset().mockResolvedValue(null)
    mockListRefs.mockReset()
    mockNotify.mockReset()
    mockRpcClient.branch.inspectSwitch.mockReset()
    mockRpcClient.branch.switch.mockReset()
  })

  afterEach(async () => {
    cleanup()
    // Let Radix restore focus while its owning document is still mounted.
    await new Promise((resolve) => setTimeout(resolve, 0))
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('requests a preload and replaces the cached branch with a live read without opening the menu', async () => {
    const fresh = Promise.withResolvers<{ branch: string }>()
    mockGetCurrentBranch.mockImplementation(({ readMode }: VcsBranchQuery) =>
      readMode === 'refresh' ? fresh.promise : Promise.resolve({ branch: 'cached', shouldRevalidate: true })
    )
    render(<VcsBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    await act(async () => {})
    const trigger = screen.getByTestId('vcs-branch-switcher-trigger')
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
    mockGetCurrentBranch.mockImplementation(({ workspacePath, readMode }: VcsBranchQuery) => {
      if (workspacePath === '/other') return Promise.resolve({ branch: 'other' })
      return readMode === 'refresh' ? late.promise : Promise.resolve({ branch: 'cached', shouldRevalidate: true })
    })
    const { rerender } = render(<VcsBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    await act(async () => {})
    expect(mockGetCurrentBranch).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: '/repo', readMode: 'refresh' }),
      expect.anything()
    )
    rerender(<VcsBranchStatusPill workspacePath="/other" isIsolated />)
    await act(async () => {})
    expect(screen.getByTestId('vcs-branch-readonly-pill').textContent).toBe('other')
    await act(async () => {
      late.resolve({ branch: 'obsolete' })
    })
    expect(mockGetCurrentBranch.mock.calls.at(-1)?.[0].preloadLimit).toBeUndefined()
    expect(screen.getByTestId('vcs-branch-readonly-pill').textContent).toBe('other')
  })

  it('reuses the branch picker preload limit when switching to an explicit worktree base', async () => {
    mockGetCurrentBranch.mockResolvedValue({ branch: 'main' })
    const { rerender } = render(<VcsBranchStatusPill workspacePath="/repo" isIsolated={false} />)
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
      .mockResolvedValueOnce({ action: 'current', dirtyCount: 1, targetBranchName: 'main' })
      .mockResolvedValueOnce({ action: 'switch', strategy: 'safe', targetBranchName: 'main' })
    mockRpcClient.branch.switch.mockResolvedValue({ branch: 'main', labelKey: 'switch.confirmed' })
    render(<VcsBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    const trigger = await screen.findByTestId('vcs-branch-switcher-trigger')
    const choose = async () => {
      fireEvent.click(trigger)
      fireEvent.click(await screen.findByTitle('main'))
      await act(async () => {})
    }
    await choose()
    expect(mockRpcClient.branch.inspectSwitch).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(mockRpcClient.branch.switch).not.toHaveBeenCalled()
    await choose()
    expect(mockRpcClient.branch.switch).toHaveBeenCalledWith({
      workspacePath: '/repo',
      targetRef: item.ref,
      targetKind: 'local',
      strategy: 'safe'
    })
  })

  it('renders the provider’s choices and submits only the selected strategy', async () => {
    mockGetCurrentBranch.mockResolvedValue({ branch: 'main' })
    const item = {
      ref: 'feature-1',
      name: 'topic',
      kind: 'local',
      isCurrent: false,
      isWorktree: false,
      isDefault: false
    }
    mockListRefs.mockResolvedValue({
      items: [{ name: item.name, local: item, remotes: [] }],
      totalCount: 1,
      currentBranch: 'main'
    })
    mockRpcClient.branch.inspectSwitch.mockResolvedValue({
      action: 'confirm',
      targetBranchName: 'topic',
      dirtyCount: 1,
      choices: [{ value: 'shelve', labelKey: 'custom.shelve' }]
    })
    mockRpcClient.branch.switch.mockClear().mockResolvedValue({ branch: 'topic', labelKey: 'custom.success' })
    render(<VcsBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    fireEvent.click(await screen.findByTestId('vcs-branch-switcher-trigger'))
    fireEvent.click(await screen.findByTitle('topic'))
    const choice = await screen.findByRole('button', { name: 'custom.shelve' })
    expect(mockRpcClient.branch.switch).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(choice)
    })
    expect(mockRpcClient.branch.switch).toHaveBeenCalledExactlyOnceWith({
      workspacePath: '/repo',
      targetKind: 'local',
      targetRef: 'feature-1',
      strategy: 'shelve'
    })
    expect(mockNotify).toHaveBeenCalledWith({ level: 'success', title: 'custom.success' })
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

    render(<VcsBranchStatusPill workspacePath="/repo" isIsolated={false} />)
    await act(async () => {})

    // Only VcsBranchStatusPill issues the initial getCurrentBranch RPC; child popover skips duplicate fetch.
    expect(mockGetCurrentBranch).toHaveBeenCalledTimes(1)
    const trigger = screen.getByTestId('vcs-branch-switcher-trigger')
    expect(trigger.textContent).toBe('main')

    // Opening the popover refreshes refs via listRefs; a transient failure must not clear the pill.
    fireEvent.click(trigger)
    await act(async () => {})
    expect(mockListRefs).toHaveBeenCalledTimes(1)
    const { preloadLimit } = mockGetCurrentBranch.mock.calls[0][0]
    expect(preloadLimit).toBeGreaterThan(0)
    expect(mockGetCachedRefs.mock.calls[0][0].limit).toBe(preloadLimit)
    expect(mockListRefs.mock.calls[0][0].limit).toBe(preloadLimit)
    expect(screen.getByTestId('vcs-branch-switcher-trigger').textContent).toBe('main')

    // Close and reopen: successful listRefs refreshes currentBranch.
    fireEvent.click(screen.getByTestId('vcs-branch-switcher-trigger'))
    fireEvent.click(screen.getByTestId('vcs-branch-switcher-trigger'))
    await act(async () => {})
    expect(mockListRefs).toHaveBeenCalledTimes(2)
    expect(mockListRefs.mock.calls[1][0].activeRef).toBeUndefined()
    expect(screen.getByTestId('vcs-branch-switcher-trigger').textContent).toBe('feature/refreshed')
    expect(screen.getByTitle('feature/refreshed').closest('[role="option"]')?.getAttribute('aria-selected')).toBe(
      'true'
    )
  })
})

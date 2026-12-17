// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GitRefItem } from '../../server/rpcContract'
import { GitRefPickerPopover, type GitRefPickerPopoverProps } from '../GitRefPickerPopover'

const mockGetCachedRefs = vi.fn()
const mockListRefs = vi.fn()
const mockRpcClient = {
  worktree: {
    getCachedRefs: (...args: unknown[]) => mockGetCachedRefs(...args),
    listRefs: (...args: unknown[]) => mockListRefs(...args)
  }
}

vi.mock('@cherrystudio/plugin-sdk/ui', () => ({
  usePluginRpcClient: () => mockRpcClient,
  usePluginTranslation: () => ({
    t: (key: string) => key
  })
}))

function makeRef(name: string): GitRefItem {
  return {
    ref: `refs/heads/${name}`,
    name,
    kind: 'local',
    isCurrent: name === 'main',
    isDefault: name === 'main',
    isWorktree: false
  }
}

function renderPicker(props: Partial<GitRefPickerPopoverProps> = {}) {
  render(
    <GitRefPickerPopover
      parentPath="/repo"
      triggerText="Pick ref"
      triggerTestId="ref-picker-trigger"
      onSelect={vi.fn()}
      {...props}
    />
  )
  return screen.getByTestId('ref-picker-trigger')
}

describe('GitRefPickerPopover', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockGetCachedRefs.mockReset().mockResolvedValue(null)
    mockListRefs.mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('distinguishes a pending list from an empty one, then refreshes cached rows without blanking them', async () => {
    const pending = Promise.withResolvers<unknown>()
    const refreshed = Promise.withResolvers<unknown>()
    mockGetCachedRefs.mockReturnValueOnce(pending.promise)
    mockListRefs.mockReturnValueOnce(refreshed.promise)
    const onBranch = vi.fn()
    const trigger = renderPicker({ onCurrentBranchChange: onBranch })
    fireEvent.click(trigger)
    expect(screen.queryByText('worktree.options.no_refs')).toBeNull()
    expect(trigger.hasAttribute('aria-busy')).toBe(false)
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => {
      pending.resolve({ items: [makeRef('older')], totalCount: 1, currentBranch: 'older', shouldRevalidate: true })
    })
    expect(mockListRefs).toHaveBeenCalledTimes(1)
    expect(screen.getByText('older')).toBeTruthy()
    expect(trigger.hasAttribute('aria-busy')).toBe(false)
    expect(onBranch).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'newer' } })
    expect(screen.queryByText('worktree.options.no_refs')).toBeNull()
    expect(screen.getByRole('progressbar', { name: 'worktree.options.search_refs' })).toBeTruthy()
    await act(async () => {
      refreshed.resolve({ items: [makeRef('newer')], totalCount: 1, currentBranch: 'newer' })
    })
    expect(screen.queryByText('older')).toBeNull()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByText('newer')).toBeTruthy()
    expect(onBranch).toHaveBeenCalledWith('newer', 'refresh')
    expect(mockListRefs).toHaveBeenCalledTimes(1)
  })

  it('opens a fresh snapshot without a loading state or a second request', async () => {
    mockGetCachedRefs.mockResolvedValueOnce({ items: [makeRef('main')], totalCount: 1, currentBranch: 'main' })
    const trigger = renderPicker()
    fireEvent.click(trigger)
    expect(trigger.hasAttribute('aria-busy')).toBe(false)
    await act(async () => {})
    expect(screen.getByText('main')).toBeTruthy()
    expect(trigger.hasAttribute('aria-busy')).toBe(false)
    expect(mockListRefs).not.toHaveBeenCalled()
  })

  it('retries a failed initial load without dismissing the menu or showing an empty result', async () => {
    const pending = Promise.withResolvers<unknown>()
    mockListRefs.mockRejectedValueOnce(new Error('scan failed')).mockReturnValueOnce(pending.promise)
    const trigger = renderPicker()
    await act(async () => {
      fireEvent.click(trigger)
    })
    const input = screen.getByRole('textbox')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    })
    expect(document.activeElement).toBe(input)
    expect(screen.getByRole('progressbar')).toBeTruthy()
    expect(screen.queryByText('worktree.options.no_refs')).toBeNull()
    await act(async () => {
      pending.resolve({ items: [makeRef('main')], totalCount: 1, currentBranch: 'main' })
    })
    expect(screen.getByTitle('main')).toBeTruthy()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('clears the previous search and shows the full list on reopen', async () => {
    mockGetCachedRefs.mockResolvedValue({ items: [makeRef('main')], totalCount: 1, currentBranch: 'main' })
    const trigger = renderPicker()
    await act(async () => {
      fireEvent.click(trigger)
    })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'missing' } })
    expect(screen.queryByTitle('main')).toBeNull()
    fireEvent.click(trigger)
    await act(async () => {
      fireEvent.click(trigger)
    })
    expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('')
    expect(screen.getByTitle('main')).toBeTruthy()
  })

  it('cancels a pending open on Escape or focus loss without showing a late popup', async () => {
    const pending = Promise.withResolvers<unknown>()
    mockListRefs.mockReturnValue(pending.promise)
    const trigger = renderPicker()
    await act(async () => {
      fireEvent.click(trigger)
    })
    expect(trigger.getAttribute('aria-busy')).toBe('true')
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(mockListRefs.mock.calls[0][1].signal.aborted).toBe(true)
    await act(async () => {
      trigger.focus()
      fireEvent.click(trigger)
    })
    expect(document.activeElement).toBe(trigger)
    act(() => trigger.blur())
    expect(mockListRefs.mock.calls[1][1].signal.aborted).toBe(true)
    await act(async () => {
      pending.resolve({ items: [makeRef('main')], totalCount: 1, currentBranch: 'main' })
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger.hasAttribute('aria-busy')).toBe(false)
  })

  it('clears stale server-search rows while a new query is in flight or fails', async () => {
    let rejectBeta!: (reason: Error) => void
    const betaPromise = new Promise<never>((_resolve, reject) => {
      rejectBeta = reject
    })

    mockListRefs.mockImplementation(({ query }: { query?: string }) => {
      if (!query) {
        return Promise.resolve({
          items: [makeRef('main')],
          totalCount: 6000,
          currentBranch: 'main'
        })
      }
      if (query === 'alpha') {
        return Promise.resolve({
          items: [makeRef('alpha')],
          totalCount: 1,
          currentBranch: 'alpha'
        })
      }
      if (query === 'beta') {
        return betaPromise
      }
      return Promise.resolve({ items: [], totalCount: 0, currentBranch: 'main' })
    })

    const onSelect = vi.fn()
    const onBranch = vi.fn()
    const trigger = renderPicker({ onSelect, onCurrentBranchChange: onBranch })
    fireEvent.click(trigger)
    await act(async () => {})

    const searchInput = screen.getByPlaceholderText('worktree.options.search_refs')
    fireEvent.change(searchInput, { target: { value: 'alpha' } })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })

    expect(screen.getByRole('button', { name: 'alpha' })).toBeTruthy()
    expect(onBranch).toHaveBeenCalledWith('alpha', 'refresh')

    // Typing a new query immediately clears the prior query's results before debounce/network completes.
    fireEvent.change(searchInput, { target: { value: 'beta' } })
    expect(screen.queryByRole('button', { name: 'alpha' })).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(mockListRefs).toHaveBeenCalledWith(
      { parentPath: '/repo', query: 'beta', limit: mockGetCachedRefs.mock.calls[0][0].limit },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
    expect(screen.queryByRole('button', { name: 'alpha' })).toBeNull()

    await act(async () => {
      rejectBeta(new Error('rpc failed'))
    })
    expect(screen.queryByRole('button', { name: 'alpha' })).toBeNull()
    expect(screen.queryByText('worktree.options.no_refs')).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()
    mockListRefs.mockResolvedValueOnce({ items: [makeRef('beta')], totalCount: 1, currentBranch: 'main' })
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })
    expect(screen.getByTitle('beta')).toBeTruthy()
  })

  it('highlights only the exact qualified activeRef even when a local branch name collides with the remote ref', async () => {
    const remoteItem: GitRefItem = {
      ref: 'refs/remotes/origin/release',
      name: 'origin/release',
      kind: 'remote',
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }
    const collidingLocal: GitRefItem = {
      ref: 'refs/heads/refs/remotes/origin/release',
      name: 'refs/remotes/origin/release',
      kind: 'local',
      isCurrent: false,
      isDefault: false,
      isWorktree: false
    }

    mockListRefs.mockResolvedValue({
      items: [collidingLocal, remoteItem],
      totalCount: 2,
      currentBranch: 'main'
    })

    const trigger = renderPicker({ activeRef: 'refs/remotes/origin/release', triggerText: 'Based on origin/release' })
    fireEvent.click(trigger)
    await act(async () => {})

    const popover = within(screen.getByRole('dialog'))
    expect(popover.getByRole('button', { current: true })).toBe(popover.getByTitle('origin/release'))
    expect(popover.getByRole('button', { name: 'refs/remotes/origin/release', current: false })).toBeTruthy()
  })
})

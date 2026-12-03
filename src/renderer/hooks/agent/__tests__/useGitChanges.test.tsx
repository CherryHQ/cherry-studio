import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { GitChangesStatus } from '@shared/ipc/schemas/gitChanges'

import { useGitChangesStatus } from '../useGitChanges'

const mocks = vi.hoisted(() => {
  let treeMutationHandler: ((payload: unknown) => void) | undefined
  return {
    ipcRequest: vi.fn(),
    setTreeMutationHandler: (handler: typeof treeMutationHandler) => {
      treeMutationHandler = handler
    },
    emitTreeMutation: (payload: unknown = {}) => treeMutationHandler?.(payload)
  }
})

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest },
  useIpcOn: (event: string, handler: (payload: unknown) => void) => {
    if (event === 'file.tree.mutation') {
      mocks.setTreeMutationHandler(handler)
    }
  }
}))

function makeStatus(branch = 'main'): GitChangesStatus {
  return {
    isGitRepo: true,
    gitAvailable: true,
    repoRoot: '/repo',
    kind: 'main',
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
    branches: []
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  mocks.ipcRequest.mockResolvedValue(makeStatus())
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useGitChangesStatus', () => {
  it('skips IPC when disabled and refreshes on mount, focus, turn finish, and debounced tree mutation only when active', async () => {
    const disabledHook = renderHook(() =>
      useGitChangesStatus({
        workspaceId: 'ws-1',
        enabled: false,
        panelActive: false,
        isStreaming: false
      })
    )
    expect(mocks.ipcRequest).not.toHaveBeenCalled()
    disabledHook.unmount()

    const { rerender } = renderHook(
      ({ panelActive, isStreaming }: { panelActive: boolean; isStreaming: boolean }) =>
        useGitChangesStatus({
          workspaceId: 'ws-1',
          enabled: true,
          panelActive,
          isStreaming
        }),
      { initialProps: { panelActive: false, isStreaming: true } }
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.ipcRequest).toHaveBeenCalledTimes(1)

    // Tree mutation while panel is closed must not trigger refresh.
    act(() => {
      mocks.emitTreeMutation()
      vi.advanceTimersByTime(600)
    })
    expect(mocks.ipcRequest).toHaveBeenCalledTimes(1)

    // Completing an Agent turn refreshes immediately.
    await act(async () => {
      rerender({ panelActive: true, isStreaming: false })
      await Promise.resolve()
    })
    expect(mocks.ipcRequest).toHaveBeenCalledTimes(2)

    // Window focus triggers refresh.
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      await Promise.resolve()
    })
    expect(mocks.ipcRequest).toHaveBeenCalledTimes(3)

    // Rapid tree mutations while panel is active debounce to a single 500 ms refresh.
    act(() => {
      mocks.emitTreeMutation()
      vi.advanceTimersByTime(200)
      mocks.emitTreeMutation()
      vi.advanceTimersByTime(499)
    })
    expect(mocks.ipcRequest).toHaveBeenCalledTimes(3)

    await act(async () => {
      vi.advanceTimersByTime(1)
      await Promise.resolve()
    })
    expect(mocks.ipcRequest).toHaveBeenCalledTimes(4)
  })

  it('refreshes when the session changes inside the same workspace', async () => {
    const { rerender } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useGitChangesStatus({ workspaceId: 'ws-1', sessionId, enabled: true, panelActive: true, isStreaming: false }),
      { initialProps: { sessionId: 'session-1' } }
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.ipcRequest).toHaveBeenCalledTimes(1)

    await act(async () => {
      rerender({ sessionId: 'session-2' })
      await Promise.resolve()
    })
    expect(mocks.ipcRequest).toHaveBeenCalledTimes(2)
    expect(mocks.ipcRequest).toHaveBeenLastCalledWith('git.changes.status', { workspaceId: 'ws-1' })
  })
})

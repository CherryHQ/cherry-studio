import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { AgentSessionTransitionPreview } from '@shared/ipc/schemas/ai'

import { useSessionTransitionPreview, type UseSessionTransitionPreviewOptions } from '../useSessionTransitionPreview'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useSessionTransitionPreview', () => {
  const requestMock = vi.spyOn(ipcApi, 'request')

  beforeEach(() => {
    requestMock.mockReset()
  })

  it('fetches preview when enabled and skips when disabled', async () => {
    const preview: AgentSessionTransitionPreview = {
      kind: 'full',
      fromAgent: { id: 'agent-a', name: 'Agent A' },
      toAgent: { id: 'agent-b', name: 'Agent B' }
    }
    requestMock.mockResolvedValue(preview)

    const { result, rerender } = renderHook(
      (props: UseSessionTransitionPreviewOptions) => useSessionTransitionPreview(props),
      {
        initialProps: {
          sessionId: 'session-1',
          agentId: 'agent-b',
          branchHeadId: 'msg-2',
          enabled: false
        }
      }
    )

    expect(requestMock).not.toHaveBeenCalled()
    expect(result.current.preview).toBeNull()

    rerender({
      sessionId: 'session-1',
      agentId: 'agent-b',
      branchHeadId: 'msg-2',
      enabled: true
    })

    await waitFor(() => expect(result.current.preview).toEqual(preview))
    expect(requestMock).toHaveBeenCalledWith('ai.agent.session.get_transition_preview', {
      sessionId: 'session-1',
      branchHeadId: 'msg-2'
    })
  })

  it('ignores stale out-of-order responses when agent switches rapidly', async () => {
    const first = deferred<AgentSessionTransitionPreview>()
    const second = deferred<AgentSessionTransitionPreview>()
    requestMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const { result, rerender } = renderHook(
      (props: UseSessionTransitionPreviewOptions) => useSessionTransitionPreview(props),
      {
        initialProps: {
          sessionId: 'session-1',
          agentId: 'agent-b',
          branchHeadId: 'msg-2',
          enabled: true
        }
      }
    )

    rerender({
      sessionId: 'session-1',
      agentId: 'agent-a',
      branchHeadId: 'msg-2',
      enabled: true
    })

    await act(async () => {
      second.resolve({ kind: 'none' })
      await second.promise
    })
    expect(result.current.preview).toEqual({ kind: 'none' })

    // A slower response from the superseded request must not overwrite the newer switch-back state.
    await act(async () => {
      first.resolve({
        kind: 'delta',
        fromAgent: { id: 'agent-a', name: 'Agent A' },
        toAgent: { id: 'agent-b', name: 'Agent B' },
        deltaMessageCount: 3
      })
      await first.promise
    })
    expect(result.current.preview).toEqual({ kind: 'none' })
  })

  it('clears preview immediately when sessionId changes and re-fetches on refresh', async () => {
    requestMock
      .mockResolvedValueOnce({
        kind: 'native_reuse',
        fromAgent: { id: 'agent-a', name: 'Agent A' },
        toAgent: { id: 'agent-b', name: 'Agent B' }
      })
      .mockResolvedValueOnce({ kind: 'none' })
      .mockResolvedValueOnce({
        kind: 'delta',
        fromAgent: { id: 'agent-a', name: 'Agent A' },
        toAgent: { id: 'agent-b', name: 'Agent B' },
        deltaMessageCount: 1
      })

    const { result, rerender } = renderHook(
      (props: UseSessionTransitionPreviewOptions) => useSessionTransitionPreview(props),
      {
        initialProps: {
          sessionId: 'session-1',
          agentId: 'agent-b',
          revisionKey: 'rev-1',
          enabled: true
        }
      }
    )

    await waitFor(() => expect(result.current.preview?.kind).toBe('native_reuse'))

    rerender({
      sessionId: 'session-2',
      agentId: 'agent-b',
      revisionKey: 'rev-1',
      enabled: true
    })
    expect(result.current.preview).toBeNull()
    await waitFor(() => expect(result.current.preview).toEqual({ kind: 'none' }))

    act(() => {
      result.current.refresh()
    })
    await waitFor(() => expect(result.current.preview?.kind).toBe('delta'))
  })

  it('clears a stale preview immediately when agentId, branchHeadId, or revisionKey changes', async () => {
    const first = deferred<AgentSessionTransitionPreview>()
    const second = deferred<AgentSessionTransitionPreview>()
    const third = deferred<AgentSessionTransitionPreview>()
    const fourth = deferred<AgentSessionTransitionPreview>()
    requestMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise)
      .mockReturnValueOnce(fourth.promise)

    const { result, rerender } = renderHook(
      (props: UseSessionTransitionPreviewOptions) => useSessionTransitionPreview(props),
      {
        initialProps: {
          sessionId: 'session-1',
          agentId: 'agent-b',
          branchHeadId: 'msg-1',
          revisionKey: 'rev-1',
          enabled: true
        }
      }
    )

    await act(async () => {
      first.resolve({
        kind: 'full',
        fromAgent: { id: 'agent-a', name: 'Agent A' },
        toAgent: { id: 'agent-b', name: 'Agent B' }
      })
      await first.promise
    })
    expect(result.current.preview?.kind).toBe('full')

    rerender({
      sessionId: 'session-1',
      agentId: 'agent-a',
      branchHeadId: 'msg-1',
      revisionKey: 'rev-1',
      enabled: true
    })
    expect(result.current.preview).toBeNull()

    await act(async () => {
      second.resolve({
        kind: 'delta',
        fromAgent: { id: 'agent-a', name: 'Agent A' },
        toAgent: { id: 'agent-b', name: 'Agent B' },
        deltaMessageCount: 1
      })
      await second.promise
    })
    expect(result.current.preview?.kind).toBe('delta')

    rerender({
      sessionId: 'session-1',
      agentId: 'agent-a',
      branchHeadId: 'msg-2',
      revisionKey: 'rev-1',
      enabled: true
    })
    expect(result.current.preview).toBeNull()

    await act(async () => {
      third.resolve({
        kind: 'native_reuse',
        fromAgent: { id: 'agent-a', name: 'Agent A' },
        toAgent: { id: 'agent-b', name: 'Agent B' }
      })
      await third.promise
    })
    expect(result.current.preview?.kind).toBe('native_reuse')

    rerender({
      sessionId: 'session-1',
      agentId: 'agent-a',
      branchHeadId: 'msg-2',
      revisionKey: 'rev-2',
      enabled: true
    })
    expect(result.current.preview).toBeNull()

    await act(async () => {
      fourth.resolve({ kind: 'none' })
      await fourth.promise
    })
    expect(result.current.preview).toEqual({ kind: 'none' })
  })

  it('forwards targetAgentId and clears stale preview when targetAgentId changes', async () => {
    const first = deferred<AgentSessionTransitionPreview>()
    const second = deferred<AgentSessionTransitionPreview>()
    requestMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const initialProps: UseSessionTransitionPreviewOptions = {
      sessionId: 'session-1',
      agentId: 'agent-a',
      targetAgentId: 'agent-b',
      branchHeadId: 'msg-2',
      enabled: true
    }
    const { result, rerender } = renderHook(
      (props: UseSessionTransitionPreviewOptions) => useSessionTransitionPreview(props),
      { initialProps }
    )

    expect(requestMock).toHaveBeenCalledWith('ai.agent.session.get_transition_preview', {
      sessionId: 'session-1',
      branchHeadId: 'msg-2',
      targetAgentId: 'agent-b'
    })

    await act(async () => {
      first.resolve({
        kind: 'full',
        fromAgent: { id: 'agent-a', name: 'Agent A' },
        toAgent: { id: 'agent-b', name: 'Agent B' }
      })
      await first.promise
    })
    expect(result.current.preview?.kind).toBe('full')

    rerender({
      sessionId: 'session-1',
      agentId: 'agent-a',
      targetAgentId: null,
      branchHeadId: 'msg-2',
      enabled: true
    })
    expect(result.current.preview).toBeNull()
    expect(requestMock).toHaveBeenLastCalledWith('ai.agent.session.get_transition_preview', {
      sessionId: 'session-1',
      branchHeadId: 'msg-2'
    })

    await act(async () => {
      second.resolve({ kind: 'none' })
      await second.promise
    })
    expect(result.current.preview).toEqual({ kind: 'none' })
  })
})

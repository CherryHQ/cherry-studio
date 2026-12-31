import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MultiModelForkRunEvent, MultiModelForkRunSnapshot } from '@shared/ai/multiModelFork'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  listener: undefined as ((event: MultiModelForkRunEvent) => void) | undefined
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (...args: unknown[]) => mocks.request(...args)
  },
  useIpcOn: (_event: string, handler: (event: MultiModelForkRunEvent) => void) => {
    mocks.listener = handler
  }
}))

import { useAgentSessionMultiForkRuns } from '../useAgentSessionMultiForkRuns'

function emitMultiForkEvent(event: MultiModelForkRunEvent) {
  act(() => {
    mocks.listener?.(event)
  })
}

describe('useAgentSessionMultiForkRuns', () => {
  beforeEach(() => {
    mocks.request.mockReset()
    mocks.listener = undefined
  })

  it('hydrates initial runs for the active session and streams branch updates live', async () => {
    const initialRun: MultiModelForkRunSnapshot = {
      runId: 'run-initial',
      sourceSessionId: 'session-1',
      anchorMessageId: 'msg-1',
      status: 'completed',
      createdAt: 100,
      finishedAt: 200,
      branches: [
        {
          index: 0,
          modelId: 'openai::gpt-5',
          status: 'completed',
          sessionId: 'branch-0',
          replyText: 'Initial answer'
        }
      ]
    }
    mocks.request.mockImplementation(async (channel: string) => {
      if (channel === 'ai.agent.session.multi_fork.list') return [initialRun]
      return true
    })

    const { result, unmount } = renderHook(() => useAgentSessionMultiForkRuns('session-1'))

    await waitFor(() => expect(result.current.runs).toEqual([initialRun]))
    expect(mocks.request).toHaveBeenCalledWith('ai.agent.session.multi_fork.list', {
      sourceSessionId: 'session-1'
    })

    const startedRun: MultiModelForkRunSnapshot = {
      runId: 'run-live',
      sourceSessionId: 'session-1',
      anchorMessageId: 'msg-2',
      status: 'running',
      createdAt: 300,
      branches: [
        { index: 0, modelId: 'openai::gpt-5', status: 'queued' },
        { index: 1, modelId: 'anthropic::claude-sonnet', status: 'queued' }
      ]
    }

    emitMultiForkEvent({ type: 'run-started', runId: 'run-live', snapshot: startedRun })
    expect(result.current.runs.map((run) => run.runId)).toEqual(['run-live', 'run-initial'])

    emitMultiForkEvent({
      type: 'branch-forked',
      runId: 'run-live',
      index: 0,
      modelId: 'openai::gpt-5',
      sessionId: 'fork-0'
    })
    expect(result.current.runs[0].branches[0]).toMatchObject({ status: 'forking', sessionId: 'fork-0' })

    emitMultiForkEvent({
      type: 'branch-started',
      runId: 'run-live',
      index: 0,
      modelId: 'openai::gpt-5',
      sessionId: 'fork-0'
    })
    emitMultiForkEvent({
      type: 'branch-chunk',
      runId: 'run-live',
      index: 0,
      modelId: 'openai::gpt-5',
      sessionId: 'fork-0',
      chunk: { type: 'text-delta', id: 'part-1', delta: 'Hello ' }
    })
    emitMultiForkEvent({
      type: 'branch-chunk',
      runId: 'run-live',
      index: 0,
      modelId: 'openai::gpt-5',
      sessionId: 'fork-0',
      chunk: { type: 'text-delta', id: 'part-1', delta: 'world' }
    })
    expect(result.current.runs[0].branches[0]).toMatchObject({
      status: 'running',
      replyText: 'Hello world'
    })

    emitMultiForkEvent({
      type: 'branch-settled',
      runId: 'run-live',
      index: 1,
      modelId: 'anthropic::claude-sonnet',
      status: 'error',
      error: 'Quota exceeded'
    })
    expect(result.current.runs[0].branches[1]).toMatchObject({ status: 'error', error: 'Quota exceeded' })

    const completedSnapshot: MultiModelForkRunSnapshot = {
      ...startedRun,
      status: 'partial_error',
      finishedAt: 450,
      branches: [
        {
          index: 0,
          modelId: 'openai::gpt-5',
          status: 'completed',
          sessionId: 'fork-0',
          replyText: 'Hello world'
        },
        {
          index: 1,
          modelId: 'anthropic::claude-sonnet',
          status: 'error',
          error: 'Quota exceeded'
        }
      ]
    }
    emitMultiForkEvent({ type: 'run-completed', runId: 'run-live', snapshot: completedSnapshot })
    expect(result.current.runs[0]).toEqual(completedSnapshot)

    unmount()
  })

  it('starts, cancels, and dismisses runs while isolating state across sessions', async () => {
    const newSnapshot: MultiModelForkRunSnapshot = {
      runId: 'run-created',
      sourceSessionId: 'session-1',
      anchorMessageId: null,
      status: 'running',
      createdAt: 500,
      branches: [{ index: 0, modelId: 'openai::gpt-5', status: 'queued' }]
    }

    mocks.request.mockImplementation(async (channel: string) => {
      if (channel === 'ai.agent.session.multi_fork.list') return []
      if (channel === 'ai.agent.session.multi_fork.start') return newSnapshot
      return true
    })

    const { result, rerender } = renderHook(
      ({ sessionId, enabled }) => useAgentSessionMultiForkRuns(sessionId, { enabled }),
      { initialProps: { sessionId: 'session-1', enabled: true } }
    )

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('ai.agent.session.multi_fork.list', { sourceSessionId: 'session-1' })
    )

    await act(async () => {
      await result.current.startRun({
        models: ['openai::gpt-5'],
        userParts: [{ type: 'text', text: 'Compare answers' }]
      })
    })
    expect(mocks.request).toHaveBeenCalledWith('ai.agent.session.multi_fork.start', {
      sourceSessionId: 'session-1',
      models: ['openai::gpt-5'],
      userParts: [{ type: 'text', text: 'Compare answers' }]
    })
    expect(result.current.runs).toEqual([newSnapshot])

    await act(async () => {
      await result.current.cancelBranch('run-created', 0)
      await result.current.cancelRun('run-created')
    })
    expect(mocks.request).toHaveBeenCalledWith('ai.agent.session.multi_fork.cancel_branch', {
      runId: 'run-created',
      target: { index: 0 }
    })
    expect(mocks.request).toHaveBeenCalledWith('ai.agent.session.multi_fork.cancel', { runId: 'run-created' })

    act(() => {
      result.current.dismissRun('run-created')
    })
    expect(result.current.runs).toEqual([])

    rerender({ sessionId: 'session-2', enabled: true })
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('ai.agent.session.multi_fork.list', { sourceSessionId: 'session-2' })
    )
    expect(result.current.runs).toEqual([])

    rerender({ sessionId: 'session-1', enabled: true })
    expect(result.current.runs).toEqual([])
  })
})

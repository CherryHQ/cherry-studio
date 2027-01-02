import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { LocalAgentSessionInfo, LocalAgentSessionView } from '@shared/ai/localAgent'

import {
  __testing as localSessionInfoTesting,
  useLocalAgentSessionInfo,
  useLocalAgentSessionInfoSelector
} from '../useLocalAgentSessionInfo'

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn(), on: vi.fn() } }))

const connection: LocalAgentSessionInfo = {
  models: [],
  images: true,
  resume: true,
  thoughtLevel: {
    id: 'reasoning',
    application: 'session',
    modelId: 'current-model',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' }
    ]
  }
}
const idle = {
  info: null,
  idleMode: { id: 'mode', currentValue: 'ask', application: 'reconnect', options: [] }
} as const
let publish: (event: { sessionId: string } & LocalAgentSessionView) => void

beforeEach(() => {
  localSessionInfoTesting.clearCache()
  vi.mocked(ipcApi.request).mockReset()
  vi.mocked(ipcApi.on).mockImplementation((_name, handler) => {
    publish = handler
    return () => {}
  })
})

describe('local agent session controls', () => {
  it('displays the runtime-declared idle mode before a connection exists', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({ ...idle, idleMode: { ...idle.idleMode, options: [] } })
    const { result } = renderHook(() => useLocalAgentSessionInfo('one', true))
    await waitFor(() => expect(result.current).toMatchObject(idle))
  })

  it('withdraws the controls when their connection closes and ignores an older read', async () => {
    const read = Promise.withResolvers<LocalAgentSessionView>()
    vi.mocked(ipcApi.request).mockReturnValue(read.promise)
    const { result } = renderHook(() => useLocalAgentSessionInfo('one', true))
    act(() => publish({ sessionId: 'one', info: connection }))
    expect(result.current?.info?.thoughtLevel?.modelId).toBe('current-model')

    act(() => publish({ sessionId: 'one', info: null }))
    await act(async () => read.resolve({ info: connection }))
    expect(result.current?.info).toBeNull()
  })

  it('never displays a prior session’s controls after switching', async () => {
    const first = Promise.withResolvers<LocalAgentSessionView>()
    vi.mocked(ipcApi.request).mockReturnValueOnce(first.promise).mockResolvedValue({ info: null })
    const { result, rerender } = renderHook(({ sessionId }) => useLocalAgentSessionInfo(sessionId, true), {
      initialProps: { sessionId: 'one' }
    })
    const oldListener = publish
    rerender({ sessionId: 'two' })
    await act(async () => {
      first.resolve({ info: connection })
      oldListener({ sessionId: 'one', info: connection })
    })
    expect(result.current).toEqual({ info: null })
  })

  it('skips re-renders when an identical session update arrives and when unselected fields change', () => {
    vi.mocked(ipcApi.request).mockReturnValue(new Promise(() => {}))
    let wholeRenders = 0
    let selectedRenders = 0

    const whole = renderHook(() => {
      wholeRenders += 1
      return useLocalAgentSessionInfo('one', true)
    })
    const wholePublish = publish

    const selected = renderHook(() => {
      selectedRenders += 1
      return useLocalAgentSessionInfoSelector('one', true, (view) => view?.info?.activeModel?.id)
    })
    const selectedPublish = publish

    act(() => {
      wholePublish({ sessionId: 'one', info: { ...connection, activeModel: { id: 'model-a', name: 'A' } } })
      selectedPublish({ sessionId: 'one', info: { ...connection, activeModel: { id: 'model-a', name: 'A' } } })
    })
    expect(selected.result.current).toBe('model-a')
    const wholeAfterFirst = wholeRenders
    const selectedAfterFirst = selectedRenders

    // Identical payload must not re-render either subscriber.
    act(() => {
      wholePublish({ sessionId: 'one', info: { ...connection, activeModel: { id: 'model-a', name: 'A' } } })
      selectedPublish({ sessionId: 'one', info: { ...connection, activeModel: { id: 'model-a', name: 'A' } } })
    })
    expect(wholeRenders).toBe(wholeAfterFirst)
    expect(selectedRenders).toBe(selectedAfterFirst)

    // Unselected field changes must not re-render the narrow selector subscriber.
    act(() => {
      selectedPublish({
        sessionId: 'one',
        info: {
          ...connection,
          activeModel: { id: 'model-a', name: 'A' },
          thoughtLevel: { ...connection.thoughtLevel!, currentValue: 'low' }
        }
      })
    })
    expect(selectedRenders).toBe(selectedAfterFirst)
    expect(whole.result.current?.info?.activeModel?.id).toBe('model-a')
  })

  it('deduplicates concurrent session_info requests and paints cached state immediately on revisit', async () => {
    const read = Promise.withResolvers<LocalAgentSessionView>()
    vi.mocked(ipcApi.request).mockReturnValueOnce(read.promise)

    const first = renderHook(() => useLocalAgentSessionInfo('session-dedupe', true))
    const second = renderHook(() =>
      useLocalAgentSessionInfoSelector('session-dedupe', true, (view) => view?.info?.thoughtLevel?.currentValue)
    )
    expect(ipcApi.request).toHaveBeenCalledTimes(1)

    await act(async () => {
      read.resolve({ info: connection })
      await read.promise
    })
    expect(first.result.current?.info).toEqual(connection)
    expect(second.result.current).toBe('high')

    first.unmount()
    second.unmount()

    // Revisit should render cached state synchronously on frame 0 while revalidating in background.
    const revalidate = Promise.withResolvers<LocalAgentSessionView>()
    vi.mocked(ipcApi.request).mockReturnValueOnce(revalidate.promise)
    const revisited = renderHook(() =>
      useLocalAgentSessionInfoSelector('session-dedupe', true, (view) => view?.info?.thoughtLevel?.currentValue)
    )
    expect(revisited.result.current).toBe('high')
    expect(ipcApi.request).toHaveBeenCalledTimes(2)
  })
})

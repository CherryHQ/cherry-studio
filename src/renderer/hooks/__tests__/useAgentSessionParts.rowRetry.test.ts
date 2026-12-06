import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { createSWRTestWrapper, installCacheApiMock } from '@renderer/data/hooks/__tests__/testUtils'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { DataApiDataChangeEffect, DataRequest, DataResponse } from '@shared/data/api/types'

import { useAgentSessionParts } from '../useAgentSessionParts'

const bridge = vi.hoisted(() => {
  const listeners: ((effects: DataApiDataChangeEffect[]) => void)[] = []
  const dataApi = {
    request: vi.fn<(request: DataRequest) => Promise<DataResponse>>(),
    onDataChanged: (listener: (effects: DataApiDataChangeEffect[]) => void) => {
      listeners.push(listener)
      return () => {
        listeners.splice(listeners.indexOf(listener), 1)
      }
    }
  }
  Object.assign(window.api, { dataApi })
  return {
    dataApi,
    emit: (effect: DataApiDataChangeEffect) => listeners.forEach((listener) => listener([effect]))
  }
})

vi.unmock('@data/DataApiService')
vi.unmock('@data/hooks/useDataApi')
vi.unmock('@data/hooks/useCache')
vi.unmock('@data/CacheService')

const listPath = '/agent-sessions/session/messages'
const targetPath = listPath + '/target'
const detailRequestPaths = () =>
  bridge.dataApi.request.mock.calls
    .map(([request]) => request.path)
    .filter((path) => /^\/agent-sessions\/[^/]+\/messages\/[^/]+$/.test(path))
const row = (id: string, text = id, sessionId = 'session') => ({
  id,
  sessionId,
  role: 'user',
  status: 'success',
  data: { parts: [{ type: 'text', text }] }
})

function notify(entityIds: string[], sessionId = 'session', kind: 'projection' | 'membership' = 'projection') {
  return act(async () => {
    bridge.emit({ endpoint: '/agent-sessions/:sessionId/messages', routeParams: { sessionId }, kind, entityIds })
  })
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const stalled = () => new Promise<DataResponse>(() => {})
const respond = ({ id }: DataRequest, data: unknown) => ({ id, status: 200, data })

beforeEach(() => {
  vi.useFakeTimers()
  installCacheApiMock()
  Object.assign(window.api, { dataApi: bridge.dataApi })
  bridge.dataApi.request.mockReset()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function history(
  readTarget: (request: DataRequest) => Promise<DataResponse> = stalled,
  readPage = (sessionId: string) => [row('target', 'original', sessionId), row('healthy', 'old', sessionId)]
) {
  const starts: number[] = []
  const start = Date.now()
  bridge.dataApi.request.mockImplementation(async (request) => {
    const [, , sessionId, , messageId] = request.path.split('/')
    if (request.path === targetPath) {
      starts.push(Date.now() - start)
      return readTarget(request)
    }
    return respond(request, messageId ? row(messageId, 'updated', sessionId) : { items: readPage(sessionId) })
  })
  const hook = renderHook(({ sessionId, enabled }) => useAgentSessionParts(sessionId, { enabled }), {
    wrapper: createSWRTestWrapper().Wrapper,
    initialProps: { sessionId: 'session', enabled: true }
  })
  await advance(0)
  expect(hook.result.current.messages.map(({ id }) => id)).toEqual(['healthy', 'target'])
  return { ...hook, starts }
}

it('starts at 0, 13, 27 and 43 seconds, then stops after the fourth 12-second timeout', async () => {
  const warn = vi.spyOn(console, 'warn')
  let recover = false
  const hook = await history(async (request) => (recover ? respond(request, row('target', 'recovered')) : stalled()))
  await notify(['target'])
  expect(hook.starts).toEqual([0])
  for (const [delay, nextStart] of [
    [13000, 13000],
    [14000, 27000],
    [16000, 43000]
  ]) {
    const count = hook.starts.length
    await advance(delay - 1)
    expect(hook.starts).toHaveLength(count)
    await advance(1)
    expect(hook.starts.at(-1)).toBe(nextStart)
  }
  await advance(11999)
  expect(hook.result.current.canRetryHistoryRows).toBe(false)
  await advance(1)
  expect(hook.result.current.historyRefreshFailed).toBe(true)
  expect(hook.result.current.canRetryHistoryRows).toBe(true)
  hook.rerender({ sessionId: 'session', enabled: true })
  await notify(['healthy'])
  await notify(['target'], 'session', 'membership')
  await notify(['target'])
  await advance(30 * 60 * 1000)
  await notify(['target'])
  expect(hook.starts).toEqual([0, 13000, 27000, 43000])
  expect(warn.mock.calls.filter(([message]) => message === 'Could not update changed history row')).toHaveLength(4)
  expect(hook.result.current.canRetryHistoryRows).toBe(true)

  recover = true
  await act(async () => hook.result.current.retryHistoryRows())
  expect(hook.starts).toEqual([0, 13000, 27000, 43000, 1855000])
  expect(messageText(hook, 'target')).toEqual({ type: 'text', text: 'recovered' })
  expect(hook.result.current.historyRefreshFailed).toBe(false)
  expect(hook.result.current.canRetryHistoryRows).toBe(false)
})

const messageText = (hook: Awaited<ReturnType<typeof history>>, id: string) =>
  hook.result.current.messages.find((message) => message.id === id)?.parts[0]

it('coalesces repeated notifications through failure and lets healthy rows update', async () => {
  let recover = false
  const hook = await history(async (request) => (recover ? respond(request, row('target', 'recovered')) : stalled()))
  await notify(['target'])
  await advance(5000)
  for (let duplicate = 0; duplicate < 5; duplicate++) await notify(['target', 'target'])
  await notify(['healthy', 'target'])
  expect(hook.starts).toEqual([0])
  expect(messageText(hook, 'healthy')).toEqual({ type: 'text', text: 'updated' })
  expect(messageText(hook, 'target')).toEqual({ type: 'text', text: 'original' })

  await advance(7000)
  expect(hook.result.current.historyRefreshFailed).toBe(true)
  expect(hook.result.current.canRetryHistoryRows).toBe(false)
  expect(hook.result.current.isLoading).toBe(false)
  await act(async () => hook.result.current.retryHistoryRows())
  for (let duplicate = 0; duplicate < 5; duplicate++) await notify(['target'])
  await advance(999)
  expect(hook.starts).toEqual([0])

  recover = true
  await advance(1)
  expect(hook.starts).toEqual([0, 13000])
  expect(messageText(hook, 'target')).toEqual({ type: 'text', text: 'recovered' })
  expect(hook.result.current.historyRefreshFailed).toBe(false)
})

it('reads again once after success to pick up edits that arrived during a read', async () => {
  const firstRead = Promise.withResolvers<DataResponse>()
  let firstRequest: DataRequest | undefined
  const hook = await history(async (request) => {
    if (firstRequest) return respond(request, row('target', 'latest'))
    firstRequest = request
    return firstRead.promise
  })
  await notify(['target'])
  await advance(100)
  for (let duplicate = 0; duplicate < 5; duplicate++) await notify(['target'])
  expect(hook.starts).toEqual([0])
  await act(async () => firstRead.resolve(respond(firstRequest!, row('target', 'first'))))
  expect(hook.starts).toEqual([0, 100])
  expect(messageText(hook, 'target')).toEqual({ type: 'text', text: 'latest' })
})

it('ends the retry when the detail endpoint reports that the message was deleted', async () => {
  let deleted = false
  const missing = DataApiErrorFactory.notFound('Message', 'target')
  const hook = await history(async ({ id }) =>
    deleted ? { id, status: missing.status, error: missing.toJSON() } : stalled()
  )
  await notify(['target'])
  await advance(12000)
  expect(hook.result.current.historyRefreshFailed).toBe(true)
  deleted = true
  await advance(1000)
  expect(hook.result.current.historyRefreshFailed).toBe(false)
  await advance(30000)
  expect(hook.starts).toEqual([0, 13000])
  expect(bridge.dataApi.request.mock.calls.filter(([request]) => request.path === listPath)).toHaveLength(1)
})

it('manually retries only stopped rows while another row waits for its backoff', async () => {
  const hook = await history()
  const missing = DataApiErrorFactory.notFound('AgentSession', 'session')
  const healthyPath = listPath + '/healthy'
  bridge.dataApi.request.mockImplementationOnce(async (input) => {
    expect(input.path).toBe(healthyPath)
    return { id: input.id, status: missing.status, error: missing.toJSON() }
  })
  await notify(['healthy', 'target'])
  await advance(12000)
  expect(hook.result.current.canRetryHistoryRows).toBe(true)

  await act(async () => hook.result.current.retryHistoryRows())
  expect(bridge.dataApi.request.mock.calls.filter(([input]) => input.path === healthyPath)).toHaveLength(2)
  expect(messageText(hook, 'healthy')).toEqual({ type: 'text', text: 'updated' })
  expect(hook.starts).toEqual([0])
  expect(hook.result.current.historyRefreshFailed).toBe(true)
  expect(hook.result.current.canRetryHistoryRows).toBe(false)
  await advance(1000)
  expect(hook.starts).toEqual([0, 13000])
})

it('leaves a successfully read pending row to the next projection notification', async () => {
  const hook = await history(async (request) => respond(request, { ...row('target'), status: 'pending' }))
  await notify(['target'])
  await advance(30000)
  expect(hook.starts).toEqual([0])
  expect(hook.result.current.historyRefreshFailed).toBe(false)
  expect(hook.result.current.messages.find(({ id }) => id === 'target')?.metadata?.status).toBe('pending')
})

it('stops immediately on an identity mismatch and applies a manual retry at the new row location', async () => {
  let moved = false
  const hook = await history(
    async (request) => respond(request, moved ? row('target', 'recovered') : row('wrong')),
    () => (moved ? [row('healthy'), row('target')] : [row('target'), row('healthy')])
  )
  await notify(['target'])
  expect(hook.result.current.historyRefreshFailed).toBe(true)
  expect(hook.result.current.canRetryHistoryRows).toBe(true)
  await advance(10000)
  expect(hook.starts).toEqual([0])

  moved = true
  await notify(['target'], 'session', 'membership')
  expect(hook.result.current.messages.map(({ id }) => id)).toEqual(['target', 'healthy'])
  await act(async () => hook.result.current.retryHistoryRows())
  expect(hook.starts).toEqual([0, 10000])
  expect(messageText(hook, 'target')).toEqual({ type: 'text', text: 'recovered' })
  expect(hook.result.current.historyRefreshFailed).toBe(false)
})

it('drops scheduled retries when the row leaves the loaded pages', async () => {
  let removed = false
  const hook = await history(stalled, () => (removed ? [row('healthy')] : [row('target'), row('healthy')]))
  await notify(['target'])
  await advance(12000)
  expect(hook.result.current.historyRefreshFailed).toBe(true)

  removed = true
  await notify(['target'], 'session', 'membership')
  expect(hook.result.current.historyRefreshFailed).toBe(false)
  await act(async () => hook.result.current.retryHistoryRows())
  await advance(30000)
  expect(hook.starts).toEqual([0])
  expect(bridge.dataApi.request.mock.calls.filter(([request]) => request.path === listPath)).toHaveLength(2)
})

it('ignores an in-flight timeout after the row leaves and returns to the loaded pages', async () => {
  let removed = false
  const hook = await history(stalled, () => (removed ? [row('healthy')] : [row('target'), row('healthy')]))
  await notify(['target'])
  await advance(2000)

  removed = true
  await notify(['target'], 'session', 'membership')
  expect(hook.result.current.messages.map(({ id }) => id)).toEqual(['healthy'])
  await advance(3000)

  removed = false
  await notify(['target'], 'session', 'membership')
  expect(hook.result.current.messages.map(({ id }) => id)).toEqual(['healthy', 'target'])

  await advance(20000)
  expect(hook.starts).toEqual([0])
  expect(hook.result.current.historyRefreshFailed).toBe(false)
  expect(hook.result.current.canRetryHistoryRows).toBe(false)
})

it.each(['switches sessions', 'disables the subscription', 'unmounts'])(
  'clears delayed retries when the hook %s',
  async (change) => {
    const hook = await history()
    await notify(['target'])
    await advance(12000)
    expect(hook.result.current.historyRefreshFailed).toBe(true)

    if (change === 'unmounts') {
      hook.unmount()
    } else {
      hook.rerender({
        sessionId: change === 'switches sessions' ? 'other' : 'session',
        enabled: change === 'switches sessions'
      })
      expect(hook.result.current.historyRefreshFailed).toBe(false)
    }
    await advance(30000)
    expect(hook.starts).toEqual([0])
    expect(detailRequestPaths()).toEqual([targetPath])
  }
)

it('ignores an old in-flight timeout after switching sessions', async () => {
  const hook = await history()
  await notify(['target'])
  hook.rerender({ sessionId: 'other', enabled: true })
  await advance(43000)
  expect(hook.starts).toEqual([0])
  expect(detailRequestPaths()).toEqual([targetPath])
  expect(hook.result.current.historyRefreshFailed).toBe(false)
  expect(hook.result.current.canRetryHistoryRows).toBe(false)
})

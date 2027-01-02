import { afterEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@renderer/data/CacheService'
import i18n from '@renderer/i18n/resolver'
import { toast } from '@renderer/services/toast'
import type { AiStreamOpenRequest, AiStreamOpenResponse } from '@shared/ai/transport'

import { streamDispatchService } from '../StreamDispatchService'

const TOPIC = 'topic-1'
const req: AiStreamOpenRequest = { trigger: 'submit-message', topicId: TOPIC, userMessageParts: [] }

// `streamOpen` backs the `ai.stream.open` route on the mocked ipcApi (hoisted so the
// vi.mock factory can reference it).
const { streamOpen } = vi.hoisted(() => ({ streamOpen: vi.fn() }))
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, input: unknown) =>
      route === 'ai.stream.open' ? streamOpen(input) : Promise.resolve(undefined),
    on: () => () => {}
  }
}))

afterEach(() => {
  streamDispatchService.dispose()
  cacheService.deleteShared(`topic.stream.statuses.${TOPIC}`)
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('StreamDispatchService', () => {
  it('routes a resolved ack to subscribers', async () => {
    const ack: AiStreamOpenResponse = {
      mode: 'started'
    }
    streamOpen.mockResolvedValue(ack)
    const seen: unknown[] = []
    const off = streamDispatchService.subscribe(TOPIC, (r) => seen.push(r))

    await streamDispatchService.dispatch(TOPIC, req)

    expect(streamOpen).toHaveBeenCalledWith(req)
    expect(seen).toEqual([{ ok: true, topicId: TOPIC, ack }])
    off()
  })

  it('routes a rejected dispatch as an error result', async () => {
    streamOpen.mockRejectedValue(new Error('ipc boom'))
    const seen: Array<{ ok: boolean }> = []
    const off = streamDispatchService.subscribe(TOPIC, (r) => seen.push(r))

    await streamDispatchService.dispatch(TOPIC, req)

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ ok: false, topicId: TOPIC })
    expect(toast.error).not.toHaveBeenCalled()
    off()
  })

  it('shows workspace dispatch failures as toast', async () => {
    streamOpen.mockResolvedValue({
      mode: 'blocked',
      reason: 'agent-session-workspace',
      message: 'Workspace path for session session-1 is not accessible: /missing'
    } satisfies AiStreamOpenResponse)

    await streamDispatchService.dispatch(TOPIC, req)

    expect(toast.error).toHaveBeenCalledWith('Workspace path for session session-1 is not accessible: /missing')
  })

  it('localizes paused dispatch failures from their reason', async () => {
    streamOpen.mockResolvedValue({
      mode: 'blocked',
      reason: 'paused'
    } satisfies AiStreamOpenResponse)

    await streamDispatchService.dispatch(TOPIC, req)

    expect(toast.error).toHaveBeenCalledWith(i18n.t('restore.messages_paused'))
  })

  it('unsubscribe stops further delivery', async () => {
    streamOpen.mockResolvedValue({ mode: 'started' })
    const seen: unknown[] = []
    const off = streamDispatchService.subscribe(TOPIC, (r) => seen.push(r))
    off()
    await streamDispatchService.dispatch(TOPIC, req)
    expect(seen).toHaveLength(0)
  })

  it('tracks an in-flight dispatch across status propagation and releases on status arrival or grace expiry', async () => {
    vi.useFakeTimers()
    const key = `topic.stream.statuses.${TOPIC}` as const
    const turn = { activeExecutions: [], awaitingApprovalAnchors: [] }
    cacheService.setShared(key, { ...turn, status: 'done', turnId: 'turn-1' })

    let resolveOpen!: (ack: AiStreamOpenResponse) => void
    streamOpen.mockReturnValueOnce(new Promise<AiStreamOpenResponse>((resolve) => (resolveOpen = resolve)))
    const updates = vi.fn()
    const off = streamDispatchService.subscribeStarting(TOPIC, updates)

    const pending = streamDispatchService.dispatch(TOPIC, req)
    expect(streamDispatchService.isStarting(TOPIC)).toBe(true)

    resolveOpen({ mode: 'started' })
    await pending
    expect(streamDispatchService.isStarting(TOPIC)).toBe(true)
    expect(updates).not.toHaveBeenCalled()

    cacheService.setShared(key, { ...turn, status: 'pending', turnId: 'turn-2' })
    expect(streamDispatchService.isStarting(TOPIC)).toBe(false)
    expect(updates).toHaveBeenCalledTimes(1)

    // If a status broadcast never arrives after an admitted dispatch, the grace window bounds retention.
    streamOpen.mockResolvedValueOnce({ mode: 'started' })
    cacheService.setShared(key, { ...turn, status: 'done', turnId: 'turn-2' })
    await streamDispatchService.dispatch(TOPIC, req)
    expect(streamDispatchService.isStarting(TOPIC)).toBe(true)
    vi.advanceTimersByTime(5_000)
    expect(streamDispatchService.isStarting(TOPIC)).toBe(false)
    off()
  })

  it('does not mistake an already active cached turn for the newly admitted one', () => {
    const key = `topic.stream.statuses.${TOPIC}` as const
    const turn = { activeExecutions: [], awaitingApprovalAnchors: [], status: 'pending' as const }
    cacheService.setShared(key, { ...turn, turnId: 'old' })
    streamDispatchService.beginTurnStart(TOPIC)(true)
    expect(streamDispatchService.isStarting(TOPIC)).toBe(true)
    cacheService.setShared(key, { ...turn, turnId: 'new' })
    expect(streamDispatchService.isStarting(TOPIC)).toBe(false)
  })

  it('clears starting state immediately when dispatch is blocked or rejected', async () => {
    const updates = vi.fn()
    const off = streamDispatchService.subscribeStarting(TOPIC, updates)

    streamOpen.mockResolvedValueOnce({ mode: 'blocked', reason: 'paused' })
    await streamDispatchService.dispatch(TOPIC, req)
    expect(streamDispatchService.isStarting(TOPIC)).toBe(false)

    streamOpen.mockRejectedValueOnce(new Error('ipc boom'))
    await streamDispatchService.dispatch(TOPIC, req)
    expect(streamDispatchService.isStarting(TOPIC)).toBe(false)
    expect(updates).toHaveBeenCalledTimes(2)
    off()
  })
})

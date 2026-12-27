import { beforeEach, describe, expect, it, vi } from 'vitest'

const { appGetMock } = vi.hoisted(() => ({ appGetMock: vi.fn() }))
vi.mock('@application', () => ({ application: { get: appGetMock } }))

import { traceHandlers } from '../trace'

const traceStorageService = { getTraceData: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  appGetMock.mockImplementation((name: string) => {
    if (name === 'TraceStorageService') return traceStorageService
    throw new Error(`Unexpected application.get(${name})`)
  })
})

describe('traceHandlers', () => {
  it('get_data forwards the topic, trace and cursor and returns the storage result', async () => {
    const cursor = { historyVersion: 'v1', liveRevision: 3 }
    const result = { cursor, reset: false, spans: [] }
    traceStorageService.getTraceData.mockResolvedValue(result)

    await expect(
      traceHandlers['trace.get_data']({ topicId: 'topic-1', traceId: 'trace-1', cursor }, { senderId: 'w1' })
    ).resolves.toBe(result)
    expect(traceStorageService.getTraceData).toHaveBeenCalledWith('topic-1', 'trace-1', cursor)
  })
})

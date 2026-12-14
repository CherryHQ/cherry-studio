import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { DataRequest, DataResponse } from '@shared/data/api/types'

vi.unmock('@data/DataApiService')

const request = vi.fn<(request: DataRequest) => Promise<DataResponse>>()

beforeEach(() => {
  vi.useFakeTimers()
  request.mockReset()
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { dataApi: { request } }
  })
})

afterEach(() => {
  vi.useRealTimers()
})

async function createService() {
  const { DataApiService } = await import('../DataApiService')
  return new DataApiService()
}

function delayedResponse(delay: number, data: unknown) {
  request.mockImplementation(
    (req) => new Promise((resolve) => setTimeout(() => resolve({ id: req.id, status: 200, data }), delay))
  )
}

describe('DataApiService local read timeouts', () => {
  it.each(['/topics', '/topics/topic-1', '/topics/topic-1/messages'] as const)(
    'recovers a delayed %s response without discarding it at three seconds',
    async (path) => {
      const service = await createService()
      const data = { items: [{ id: 'first' }, { id: 'second' }] }
      delayedResponse(3500, data)

      const result = expect(service.get(path)).resolves.toEqual(data)
      await vi.advanceTimersByTimeAsync(12000)
      await result
      expect(request).toHaveBeenCalledTimes(1)
    }
  )

  it('does not start another IPC read while a slow response is still pending', async () => {
    const service = await createService()
    delayedResponse(5000, { id: 'topic-1' })

    const result = expect(service.get('/topics/topic-1')).resolves.toEqual({ id: 'topic-1' })
    await vi.advanceTimersByTimeAsync(4500)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(7500)
    await result
  })

  it('rejects a persistently stalled read within the existing total retry budget', async () => {
    const service = await createService()
    request.mockImplementation(() => new Promise(() => {}))
    const result = expect(service.get('/topics')).rejects.toMatchObject({ code: 'TIMEOUT' })

    await vi.advanceTimersByTimeAsync(12000)
    await result
    expect(request).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still retries a completed retryable error response', async () => {
    const service = await createService()
    const error = DataApiErrorFactory.timeout('/topics', 3000)
    request
      .mockImplementationOnce(async (req) => ({ id: req.id, status: error.status, error: error.toJSON() }))
      .mockImplementationOnce(async (req) => ({ id: req.id, status: 200, data: { items: [] } }))

    const result = expect(service.get('/topics')).resolves.toEqual({ items: [] })
    await vi.advanceTimersByTimeAsync(1000)
    await result
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('shares the read deadline with retries of completed error responses', async () => {
    const service = await createService()
    const error = DataApiErrorFactory.timeout('/topics', 3000)
    request
      .mockImplementationOnce(
        (req) =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ id: req.id, status: error.status, error: error.toJSON() }), 10500)
          )
      )
      .mockImplementation(() => new Promise(() => {}))

    const result = expect(service.get('/topics')).rejects.toMatchObject({ code: 'TIMEOUT' })
    await vi.advanceTimersByTimeAsync(12000)
    await result
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('honors disabled retries with the original three-second read budget', async () => {
    const service = await createService()
    service.configureRetry({ maxRetries: 0 })
    request.mockImplementation(() => new Promise(() => {}))

    const result = expect(service.get('/topics')).rejects.toMatchObject({ code: 'TIMEOUT' })
    await vi.advanceTimersByTimeAsync(3000)
    await result
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('returns a deleted topic error without retrying', async () => {
    const service = await createService()
    const error = DataApiErrorFactory.notFound('Topic', 'deleted')
    request.mockImplementation(async (req) => ({ id: req.id, status: error.status, error: error.toJSON() }))

    await expect(service.get('/topics/deleted')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['GET', 'POST'] as const)(
    'preserves fast %s requests and clears completed timeout timers',
    async (method) => {
      const service = await createService()
      delayedResponse(100, { id: 'created-topic' })

      const response =
        method === 'GET' ? service.get('/topics') : service.post('/topics', { body: { name: 'New topic' } })
      const result = expect(response).resolves.toEqual({
        id: 'created-topic'
      })
      await vi.advanceTimersByTimeAsync(100)
      await result
      expect(request).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    }
  )
})

describe('DataApiService POST completion', () => {
  const path = '/ai-usage-records/cost-recalculation'

  it('returns the original count even when a retry would report zero', async () => {
    const service = await createService()
    request
      .mockImplementationOnce(
        (req) =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ id: req.id, status: 200, data: { affectedCount: 7 } }), 3500)
          )
      )
      .mockImplementation(async (req) => ({ id: req.id, status: 200, data: { affectedCount: 0 } }))
    const result = service.post(path, { waitForResult: true }).catch((error) => error.code)
    await vi.advanceTimersByTimeAsync(4500)
    expect([await result, request.mock.calls.length]).toEqual([{ affectedCount: 7 }, 1])
    expect(JSON.stringify(request.mock.calls[0][0])).not.toContain('waitForResult')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('waits beyond the retry budget for a slow commit', async () => {
    const service = await createService()
    request
      .mockImplementationOnce(
        (req) =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ id: req.id, status: 200, data: { affectedCount: 7 } }), 15000)
          )
      )
      .mockImplementation(() => new Promise(() => {}))
    const settled = vi.fn()
    const result = service.post(path, { waitForResult: true }).then(settled, (error) => settled(error.code))
    await vi.advanceTimersByTimeAsync(12500)
    expect.soft(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2500)
    await result
    expect(vi.getTimerCount()).toBe(0)
    expect([settled.mock.calls, request.mock.calls.length]).toEqual([[[{ affectedCount: 7 }]], 1])
  })

  it('surfaces a serialized retryable failure without resubmitting', async () => {
    const service = await createService()
    const error = DataApiErrorFactory.timeout(path, 3000)
    request
      .mockImplementationOnce(async (req) => ({ id: req.id, status: error.status, error: error.toJSON() }))
      .mockImplementation(async (req) => ({ id: req.id, status: 200, data: { affectedCount: 0 } }))
    const result = service.post(path, { waitForResult: true }).catch((error) => error.code)
    await vi.advanceTimersByTimeAsync(4500)
    expect([await result, request.mock.calls.length]).toEqual(['TIMEOUT', 1])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still retries an ordinary POST after three seconds and one second of backoff', async () => {
    const service = await createService()
    request
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(async (req) => ({ id: req.id, status: 200, data: { id: 'topic' } }))
    const result = service.post('/topics', { body: { name: 'New topic' } })
    await vi.advanceTimersByTimeAsync(3999)
    expect(request).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1][0].id).not.toBe(request.mock.calls[0][0].id)
    await expect(result).resolves.toEqual({ id: 'topic' })
    expect(vi.getTimerCount()).toBe(0)
  })
})

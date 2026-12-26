import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'

const configMock = vi.hoisted(() => ({
  isDev: true
}))

vi.mock('@renderer/utils/platform', () => ({
  get isDev() {
    return configMock.isDev
  }
}))
vi.unmock('@data/DataApiService')

const request = vi.fn()

beforeEach(() => {
  vi.resetModules()
  request.mockReset()
  configMock.isDev = true

  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      dataApi: {
        request
      }
    }
  })
})

afterEach(async () => {
  const { dataApiDevtoolsTesting } = await import('../utils/dataApiDevtools')
  dataApiDevtoolsTesting.reset()
  vi.restoreAllMocks()
})

async function createService(options: { capturePayloads?: boolean } = {}) {
  // The control surface is exposed by the window bootstrap (prepareWindow),
  // not by the DataApiService constructor — mirror that ordering here.
  const { DataApiDevtools } = await import('../utils/dataApiDevtools')
  DataApiDevtools.exposeControlSurface()
  const { DataApiService } = await import('../DataApiService')
  const service = new DataApiService()
  if (options.capturePayloads) {
    window.__CHERRY_DATA_API_DEVTOOLS__?.setOptions({ capturePayloads: true })
  }
  return service
}

describe('DataApiService devtools instrumentation', () => {
  it('records a successful request with redacted and truncated payload previews', async () => {
    const service = await createService({ capturePayloads: true })
    expect(window.__CHERRY_DATA_API_DEVTOOLS__).toBeDefined()
    request.mockImplementationOnce(async (req) => ({
      id: req.id,
      status: 200,
      data: {
        ok: true,
        token: 'response-token'
      },
      metadata: {
        timestamp: Date.now(),
        duration: 7,
        handlerDuration: 5
      }
    }))

    const result = await service.post('/providers' as any, {
      query: { authorization: 'Bearer secret' } as any,
      body: {
        apiKey: 'request-key',
        cookie: 'session-cookie',
        nested: { token: 'nested-token' },
        privateKey: 'private-key',
        sessionId: 'session-id',
        longText: 'x'.repeat(1005)
      } as any
    })

    expect(result).toEqual({ ok: true, token: 'response-token' })
    const events = window.__CHERRY_DATA_API_DEVTOOLS__?.snapshot() ?? []
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      state: 'success',
      method: 'POST',
      path: '/providers',
      query: { authorization: '<redacted>' },
      body: {
        apiKey: '<redacted>',
        cookie: '<redacted>',
        nested: { token: '<redacted>' },
        privateKey: '<redacted>',
        sessionId: '<redacted>'
      },
      status: 200,
      response: { ok: true, token: '<redacted>' },
      mainDuration: 7,
      handlerDuration: 5
    })
    expect(JSON.stringify(events[0].body)).toContain('<truncated 5 chars>')
    expect(events[0].clientDuration).toEqual(expect.any(Number))
  })

  it('does not let devtools payload inspection block the request', async () => {
    const service = await createService({ capturePayloads: true })
    request.mockImplementationOnce(async (req) => ({
      id: req.id,
      status: 200,
      data: { ok: true },
      metadata: { timestamp: Date.now() }
    }))

    await expect(
      service.post('/providers' as any, {
        body: {
          get value() {
            throw new Error('payload getter failed')
          }
        } as any
      })
    ).resolves.toEqual({ ok: true })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('preserves main-process reporting ownership through IPC reconstruction', async () => {
    const service = await createService()
    const error = DataApiErrorFactory.validation({ name: ['Required'] })
    error.reportingHandled = true
    request.mockImplementationOnce(async (req) => ({ id: req.id, status: error.status, error: error.toJSON() }))
    await expect(service.get('/providers' as any)).rejects.toMatchObject({ reportingHandled: true, code: error.code })
  })

  it('records failed requests with request and error details in one entry', async () => {
    const service = await createService({ capturePayloads: true })
    const error = DataApiErrorFactory.validation({ name: ['Required'] }, 'Invalid provider')
    request.mockImplementationOnce(async (req) => ({
      id: req.id,
      status: error.status,
      error: error.toJSON(),
      metadata: {
        timestamp: Date.now(),
        duration: 9,
        handlerDuration: 6
      }
    }))

    await expect(service.get('/providers' as any)).rejects.toThrow('Invalid provider')

    const events = window.__CHERRY_DATA_API_DEVTOOLS__?.snapshot() ?? []
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      state: 'error',
      status: 422,
      method: 'GET',
      path: '/providers',
      mainDuration: 9,
      handlerDuration: 6,
      error: {
        name: 'DataApiError',
        code: 'VALIDATION_ERROR',
        message: 'Invalid provider',
        isRetryable: false
      }
    })
  })

  it('omits error messages when payload capture is disabled', async () => {
    const service = await createService()

    const error = DataApiErrorFactory.validation({ name: ['Required'] }, 'Invalid provider token=secret')
    request.mockImplementationOnce(async (req) => ({
      id: req.id,
      status: error.status,
      error: error.toJSON(),
      metadata: {
        timestamp: Date.now(),
        duration: 9,
        handlerDuration: 6
      }
    }))

    await expect(service.get('/providers' as any)).rejects.toThrow('Invalid provider token=secret')

    const events = window.__CHERRY_DATA_API_DEVTOOLS__?.snapshot() ?? []
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      state: 'error',
      error: {
        name: 'DataApiError',
        code: 'VALIDATION_ERROR',
        message: '<payload capture disabled>',
        isRetryable: false
      }
    })
  })

  it('records retry attempts and keeps retry request ids correlated', async () => {
    const service = await createService({ capturePayloads: true })
    const retryableError = DataApiErrorFactory.timeout('/providers', 3000)
    request
      .mockImplementationOnce(async (req) => ({
        id: req.id,
        status: retryableError.status,
        error: retryableError.toJSON(),
        metadata: { timestamp: Date.now() }
      }))
      .mockImplementationOnce(async (req) => ({
        id: req.id,
        status: 200,
        data: { ok: true },
        metadata: { timestamp: Date.now() }
      }))

    service.configureRetry({ maxRetries: 1, retryDelay: 0 })

    await expect(service.get('/providers' as any)).resolves.toEqual({ ok: true })

    const events = window.__CHERRY_DATA_API_DEVTOOLS__?.snapshot() ?? []
    expect(events.map((event) => event.state)).toEqual(['retry', 'success'])
    expect(events[0]).toMatchObject({
      state: 'retry',
      retryAttempt: 1,
      error: {
        code: 'TIMEOUT',
        isRetryable: true
      }
    })
    expect(events[1].requestId).not.toBe(events[0].requestId)
    expect(events[1]).toMatchObject({
      state: 'success',
      retryAttempt: 1,
      response: { ok: true }
    })
  })

  it('does not install or record devtools events outside development', async () => {
    configMock.isDev = false
    request.mockImplementationOnce(async (req) => ({
      id: req.id,
      status: 200,
      data: { ok: true },
      metadata: { timestamp: Date.now() }
    }))

    const service = await createService()

    await expect(service.get('/providers' as any)).resolves.toEqual({ ok: true })
    expect(window.__CHERRY_DATA_API_DEVTOOLS__).toBeUndefined()
  })
})

describe('PATCH provenance', () => {
  it('keeps one generated operation id across retries while request ids change', async () => {
    const service = await createService()
    service.configureRetry({ maxRetries: 1, retryDelay: 0 })
    const failure = DataApiErrorFactory.timeout('/assistants/A', 3000)
    request.mockImplementationOnce(async (req) => ({ id: req.id, status: failure.status, error: failure.toJSON() }))
    request.mockImplementationOnce(async (req) => ({ id: req.id, status: 200, data: { id: 'A', mcpServerIds: ['T'] } }))

    await expect(
      service.patch('/assistants/A', {
        body: { mcpServerIds: ['T'] },
        metadata: { source: 'composer.mcp-toggle' }
      })
    ).resolves.toEqual({ id: 'A', mcpServerIds: ['T'] })

    const attempts = request.mock.calls.map(([req]) => req)
    expect(attempts).toHaveLength(2)
    expect(attempts[0].metadata).toMatchObject({
      source: 'composer.mcp-toggle',
      retryAttempt: 0,
      operationId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    })
    expect(attempts[1].metadata).toEqual({ ...attempts[0].metadata, retryAttempt: 1 })
    expect(attempts[1].id).not.toBe(attempts[0].id)
    expect(attempts.map((req) => req.body)).toEqual([{ mcpServerIds: ['T'] }, { mcpServerIds: ['T'] }])
  })

  it('preserves explicit correlation and generates a distinct id for each new sourced call', async () => {
    const service = await createService()
    request.mockImplementation(async (req) => ({ id: req.id, status: 200, data: { id: 'A' } }))
    const operationId = '24065000-0000-4000-8000-000000000001'
    await service.patch('/assistants/A', { body: {}, metadata: { source: 'assistant-edit.save', operationId } })
    await service.patch('/assistants/A', { body: {}, metadata: { source: 'assistant-edit.save' } })
    await service.patch('/assistants/A', { body: {}, metadata: { source: 'assistant-edit.save' } })
    await service.patch('/assistants/A', { body: {} })
    const metadata = request.mock.calls.map(([req]) => req.metadata)
    expect(metadata[0]).toMatchObject({ source: 'assistant-edit.save', operationId })
    expect(metadata[1].operationId).toEqual(expect.any(String))
    expect(metadata[2].operationId).not.toBe(metadata[1].operationId)
    expect(metadata[3]).toEqual({ timestamp: expect.any(Number), retryAttempt: 0 })
  })
})

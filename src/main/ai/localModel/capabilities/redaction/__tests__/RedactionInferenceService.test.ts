import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockClientRequest, mockResolveInstalledDir, mockRuntimeReady } = vi.hoisted(() => ({
  mockClientRequest: vi.fn(),
  mockResolveInstalledDir: vi.fn(() => '/models/astrlink-guard-int8'),
  mockRuntimeReady: vi.fn(() => true)
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'UtilityProcessManager') {
      return {
        register: vi.fn(),
        client: () => ({
          request: mockClientRequest,
          stop: vi.fn(async () => {}),
          withStopped: vi.fn(async (fn: () => Promise<unknown>) => fn())
        })
      }
    }
    return originalGet(name)
  })
  return result
})

vi.mock('../../../installation/LocalModelStorageService', () => ({
  localModelStorageService: {
    resolveInstalledDir: mockResolveInstalledDir,
    getInstallation: vi.fn()
  }
}))

vi.mock('../../../installation/modelResources', () => ({
  runtimeReady: mockRuntimeReady
}))

vi.mock('../../../installation/RuntimeArtifactManager', () => ({
  runtimeArtifactManager: {
    isSupported: vi.fn(() => true)
  }
}))

import { RedactionInferenceService, RedactionInferenceUnavailableError } from '../RedactionInferenceService'

describe('RedactionInferenceService', () => {
  const service = new RedactionInferenceService()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    mockResolveInstalledDir.mockReturnValue('/models/astrlink-guard-int8')
    mockRuntimeReady.mockReturnValue(true)
    service.resetCircuit()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('rejects promptly on caller timeout without blocking the main path', async () => {
    let settleWorker!: (value: { entitiesByText: never[][] }) => void
    mockClientRequest.mockImplementation(
      () =>
        new Promise((resolve) => {
          settleWorker = resolve
        })
    )

    const promise = service.detectEntities(['Alice'], { timeoutMs: 150 })
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'RedactionInferenceUnavailableError',
      reason: 'timeout'
    })
    await vi.advanceTimersByTimeAsync(150)
    await assertion

    // Release the queued worker slot after the caller timeout has already resolved.
    settleWorker({ entitiesByText: [[]] })
    await Promise.resolve()
  })

  it('opens circuit breaker after 3 consecutive failures and recovers after cooldown', async () => {
    mockClientRequest.mockRejectedValue(new Error('worker crashed'))

    for (let i = 0; i < 3; i += 1) {
      await expect(service.detectEntities(['hello'])).rejects.toBeInstanceOf(RedactionInferenceUnavailableError)
    }
    expect(service.isCircuitOpen()).toBe(true)
    expect(mockClientRequest).toHaveBeenCalledTimes(3)

    // Short-circuits immediately while open.
    await expect(service.detectEntities(['hello'])).rejects.toMatchObject({ reason: 'circuit_open' })
    expect(mockClientRequest).toHaveBeenCalledTimes(3)

    // Recovers after 30 s cooldown.
    await vi.advanceTimersByTimeAsync(30_000)
    expect(service.isCircuitOpen()).toBe(false)

    mockClientRequest.mockResolvedValueOnce({
      entitiesByText: [[{ start: 0, end: 5, value: 'Alice', label: 'private_person', score: 0.95 }]]
    })
    const res = await service.detectEntities(['Alice'])
    expect(res).toEqual([[{ start: 0, end: 5, value: 'Alice', label: 'private_person', score: 0.95 }]])
    expect(service.isCircuitOpen()).toBe(false)
  })
})

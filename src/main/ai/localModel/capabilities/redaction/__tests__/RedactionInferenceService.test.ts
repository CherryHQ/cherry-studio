import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'

const { mockClientRequest, mockIsDefaultModelReady, mockResolveInstalledDir, mockRuntimeReady } = vi.hoisted(() => ({
  mockClientRequest: vi.fn(),
  mockIsDefaultModelReady: vi.fn((task: string) => task === 'redaction'),
  mockResolveInstalledDir: vi.fn(() => '/models/astrlink-guard-int8'),
  mockRuntimeReady: vi.fn(() => true)
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'LocalModelService') return { isDefaultModelReady: mockIsDefaultModelReady }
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

import { RedactionInferenceService } from '../RedactionInferenceService'

describe('RedactionInferenceService', () => {
  let service: RedactionInferenceService

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    mockResolveInstalledDir.mockReturnValue('/models/astrlink-guard-int8')
    mockRuntimeReady.mockReturnValue(true)
    BaseService.resetInstances()
    service = new RedactionInferenceService()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reports a busy redaction bundle as unavailable even while its files and runtime are present', () => {
    mockIsDefaultModelReady.mockReturnValueOnce(false)
    expect(service.isModelReady()).toBe(false)
    expect(service.isModelReady()).toBe(true)
  })

  it('keeps the breaker open when three timed-out calls finish successfully in the worker', async () => {
    const worker = Promise.withResolvers<{ entitiesByText: never[][] }>()
    mockClientRequest.mockReturnValue(worker.promise)

    const calls = Array.from({ length: 3 }, () =>
      expect(service.detectEntities(['Alice'])).rejects.toMatchObject({ reason: 'timeout' })
    )
    await vi.advanceTimersByTimeAsync(150)
    await Promise.all(calls)

    worker.resolve({ entitiesByText: [[]] })
    await vi.advanceTimersByTimeAsync(0)
    await expect(service.detectEntities(['Bob'])).rejects.toMatchObject({ reason: 'circuit_open' })
  })

  it('opens circuit breaker after 3 consecutive failures and recovers after cooldown', async () => {
    mockClientRequest.mockRejectedValue(new Error('worker crashed'))

    for (let i = 0; i < 3; i += 1) {
      await expect(service.detectEntities(['hello'])).rejects.toMatchObject({ reason: 'error' })
    }
    expect(mockClientRequest).toHaveBeenCalledTimes(3)

    // Short-circuits immediately while open.
    await expect(service.detectEntities(['hello'])).rejects.toMatchObject({ reason: 'circuit_open' })
    expect(mockClientRequest).toHaveBeenCalledTimes(3)

    // Recovers after 30 s cooldown.
    await vi.advanceTimersByTimeAsync(30_000)

    mockClientRequest.mockResolvedValueOnce({
      entitiesByText: [[{ start: 0, end: 5, value: 'Alice', label: 'private_person', score: 0.95 }]]
    })
    const res = await service.detectEntities(['Alice'])
    expect(res).toEqual([[{ start: 0, end: 5, value: 'Alice', label: 'private_person', score: 0.95 }]])
  })
})

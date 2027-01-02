import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { UtilityProcessError } from '@main/core/utilityProcess/UtilityProcessError'
import { LOCAL_REDACTION_BUNDLE_ID } from '@shared/data/presets/localModel'

const {
  mockClientStop,
  mockClientRequest,
  mockIsDefaultModelReady,
  mockResolveInstalledDir,
  mockRuntimeReady,
  mockPreferenceGet,
  mockPreferenceSubscribe
} = vi.hoisted(() => ({
  mockClientStop: vi.fn(async () => {}),
  mockClientRequest: vi.fn(),
  mockIsDefaultModelReady: vi.fn((task: string) => task === 'redaction'),
  mockResolveInstalledDir: vi.fn(() => '/models/astrlink-guard-int8'),
  mockRuntimeReady: vi.fn(() => true),
  mockPreferenceGet: vi.fn(() => ({ enabled: false, layers: { secrets: true, rules: true, localModel: false } })),
  mockPreferenceSubscribe: vi.fn((_key: string, _listener: () => void) => vi.fn())
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'LocalModelService') return { isDefaultModelReady: mockIsDefaultModelReady }
    if (name === 'PreferenceService') {
      return { get: mockPreferenceGet, subscribeChange: mockPreferenceSubscribe }
    }
    if (name === 'UtilityProcessManager') {
      return {
        register: vi.fn(),
        client: () => ({
          request: mockClientRequest,
          stop: mockClientStop,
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

  it.each(['PROCESS_CIRCUIT_OPEN', 'PROCESS_EXITED'] as const)(
    'keeps the host breaker open after %s until a successful model removal',
    async (code) => {
      mockClientRequest.mockRejectedValueOnce(
        new UtilityProcessError(code, 'worker unavailable', {
          processId: 'redaction',
          circuitOpen: code === 'PROCESS_EXITED'
        })
      )
      await expect(service.detectEntities(['Alice'])).rejects.toMatchObject({ reason: 'circuit_open' })
      await vi.advanceTimersByTimeAsync(30_000)
      await expect(
        service.removeModelThen(LOCAL_REDACTION_BUNDLE_ID, async () => {
          throw new Error('remove failed')
        })
      ).rejects.toThrow('remove failed')
      await expect(service.detectEntities(['Alice'])).rejects.toMatchObject({ reason: 'circuit_open' })
      expect(mockClientRequest).toHaveBeenCalledTimes(1)
      expect(mockClientStop).not.toHaveBeenCalledWith({ resetFailures: true })

      await service.removeModelThen(LOCAL_REDACTION_BUNDLE_ID, async () => {})
      expect(mockClientStop).toHaveBeenCalledWith({ resetFailures: true })
      mockClientRequest.mockResolvedValueOnce({ entitiesByText: [[]] })
      await expect(service.detectEntities(['Alice'])).resolves.toEqual({
        entitiesByText: [[]],
        skippedIndices: [],
        timedOut: false
      })
    }
  )

  it('passes a cooperative worker budget and does not trip the circuit breaker on partial results', async () => {
    const partial = {
      entitiesByText: [[{ start: 0, end: 5, value: 'Alice', label: 'private_person', score: 0.95 }], []],
      skippedIndices: [1],
      timedOut: true
    }
    mockClientRequest.mockResolvedValue(partial)

    for (let i = 0; i < 4; i += 1) {
      await expect(service.detectEntities(['Alice', 'Bob'], { timeoutMs: 150 })).resolves.toEqual(partial)
    }
    expect(mockClientRequest).toHaveBeenCalledTimes(4)
    expect(mockClientRequest.mock.calls[0][1]).toMatchObject({ texts: ['Alice', 'Bob'], budgetMs: 130 })
  })

  it('deduplicates warmup, ignores warmup errors for circuit breaking, and triggers from onReady', async () => {
    let prefListener: (() => void) | undefined
    mockPreferenceSubscribe.mockImplementationOnce((_key: string, listener: () => void) => {
      prefListener = listener
      return vi.fn()
    })
    const worker = Promise.withResolvers<{ entitiesByText: never[][] }>()
    mockClientRequest.mockReturnValueOnce(worker.promise)

    const w1 = service.warmup()
    const w2 = service.warmup()
    await vi.advanceTimersByTimeAsync(0)
    expect(mockClientRequest).toHaveBeenCalledTimes(1)
    expect(mockClientRequest.mock.calls[0][1]).toMatchObject({ texts: [] })
    worker.reject(new Error('cold start failed'))
    await Promise.all([w1, w2])

    // Warmup errors must not trip the circuit breaker.
    mockClientRequest.mockResolvedValueOnce({ entitiesByText: [[]] })
    await expect(service.detectEntities(['Alice'])).resolves.toEqual({
      entitiesByText: [[]],
      skippedIndices: [],
      timedOut: false
    })

    // onReady triggers warmup when L3 becomes enabled in preferences.
    ;(service as unknown as { onReady: () => void }).onReady()
    await vi.advanceTimersByTimeAsync(0)
    expect(mockClientRequest).toHaveBeenCalledTimes(2)
    mockPreferenceGet.mockReturnValue({ enabled: true, layers: { secrets: true, rules: true, localModel: true } })
    mockClientRequest.mockResolvedValueOnce({ entitiesByText: [] })
    prefListener?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(mockClientRequest).toHaveBeenCalledTimes(3)
    expect(mockClientRequest.mock.calls[2][1]).toMatchObject({ texts: [] })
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
    expect(res).toEqual({
      entitiesByText: [[{ start: 0, end: 5, value: 'Alice', label: 'private_person', score: 0.95 }]],
      skippedIndices: [],
      timedOut: false
    })
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { chatCandidates } from '../../../installation/modelResolution'
import type * as ChatSettingsModule from '../chatSettings'

const { clientRequestMock, clientStopMock, clientWithStoppedMock, clientSetIdleTimeoutMock } = vi.hoisted(() => ({
  clientRequestMock: vi.fn(),
  clientStopMock: vi.fn(async () => undefined),
  clientWithStoppedMock: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
  clientSetIdleTimeoutMock: vi.fn()
}))

const MODEL_A = 'qwen3.5-4b-q4_k_m' as const
const MODEL_B = 'qwen3.5-9b-q4_k_m' as const
const CONFIGURED_CTX = 32_768

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const factory = mockApplicationFactory()
  const originalGet = factory.application.get.getMockImplementation()!
  factory.application.get.mockImplementation((name: string) => {
    if (name === 'UtilityProcessManager') {
      return {
        register: vi.fn(),
        client: () => ({
          request: clientRequestMock,
          stop: clientStopMock,
          withStopped: clientWithStoppedMock,
          setIdleTimeoutMs: clientSetIdleTimeoutMock,
          openStream: vi.fn()
        })
      }
    }
    return originalGet(name)
  })
  return factory
})

vi.mock('../../../installation/LocalModelStorageService', () => ({
  localModelStorageService: {
    getInstallation: (id: string) => (id === MODEL_A || id === MODEL_B ? chatCandidates().get(id) : undefined),
    isCommitted: () => true,
    resolveInstalledDir: () => '/models/chat'
  }
}))
vi.mock('../../../installation/RuntimeArtifactManager', () => ({
  runtimeArtifactManager: {
    isReady: () => true,
    isSupported: () => true,
    entryPath: (id: string) => `/bins/${id}`
  }
}))

vi.mock('../chatSettings', async (importOriginal) => {
  const actual = await importOriginal<typeof ChatSettingsModule>()
  return {
    ...actual,
    getLocalChatSettings: () => ({
      defaults: {
        contextSize: CONFIGURED_CTX,
        maxInputTokens: 0,
        maxOutputTokens: 0,
        temperature: 1,
        topK: 20,
        topP: 0.95,
        idleUnloadMinutes: 10
      },
      settings: {
        contextSize: CONFIGURED_CTX,
        maxInputTokens: 0,
        maxOutputTokens: 0,
        temperature: 1,
        topK: 20,
        topP: 0.95,
        idleUnloadMinutes: 10
      },
      maxContextSize: 262_144
    })
  }
})

const { LlmInferenceService } = await import('../LlmInferenceService')
const service = new LlmInferenceService()

beforeEach(async () => {
  await service.terminate()
  vi.clearAllMocks()
})

describe('LlmInferenceService effectiveContextSize tracking', () => {
  it('rejects an available but uncommitted chat model before launching inference', async () => {
    await expect(
      service.generate('lfm2.5-1.2b-q4_k_m', { messages: [], thinking: false }, { onEvent: vi.fn() })
    ).rejects.toThrow()
    expect(clientRequestMock).not.toHaveBeenCalled()
  })

  it('publishes capped context size on allocation even if the first prompt fails, and does not leak context_info to callers', async () => {
    const forwarded: unknown[] = []
    clientRequestMock.mockImplementationOnce(
      async (_method: string, _input: unknown, options: { onEvent?: (event: unknown) => void }) => {
        options.onEvent?.({ type: 'context_info', effectiveContextSize: 16_384 })
        options.onEvent?.({ type: 'text', delta: 'hi' })
        throw new Error('prompt overflow')
      }
    )

    await expect(
      service.generate(
        MODEL_A,
        { messages: [{ role: 'user', text: 'hello' }], thinking: false },
        { onEvent: (e) => forwarded.push(e) }
      )
    ).rejects.toThrow('prompt overflow')

    expect(forwarded).toEqual([{ type: 'text', delta: 'hi' }])
    expect(service.getEffectiveContextSize(MODEL_A, CONFIGURED_CTX)).toBe(16_384)
  })

  it('invalidates cached effective context size when switching to another model', async () => {
    clientRequestMock
      .mockImplementationOnce(
        async (_method: string, _input: unknown, options: { onEvent?: (event: unknown) => void }) => {
          options.onEvent?.({ type: 'context_info', effectiveContextSize: 12_288 })
          return { finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 }, effectiveContextSize: 12_288 }
        }
      )
      .mockImplementationOnce(
        async (_method: string, _input: unknown, options: { onEvent?: (event: unknown) => void }) => {
          options.onEvent?.({ type: 'context_info', effectiveContextSize: CONFIGURED_CTX })
          return {
            finishReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 1 },
            effectiveContextSize: CONFIGURED_CTX
          }
        }
      )

    await service.generate(MODEL_A, { messages: [{ role: 'user', text: 'a' }], thinking: false }, { onEvent: vi.fn() })
    expect(service.getEffectiveContextSize(MODEL_A, CONFIGURED_CTX)).toBe(12_288)

    await service.generate(MODEL_B, { messages: [{ role: 'user', text: 'b' }], thinking: false }, { onEvent: vi.fn() })
    expect(clientStopMock).toHaveBeenCalledTimes(1)
    expect(service.getEffectiveContextSize(MODEL_A, CONFIGURED_CTX)).toBeUndefined()
    expect(service.getEffectiveContextSize(MODEL_B, CONFIGURED_CTX)).toBe(CONFIGURED_CTX)
  })
})

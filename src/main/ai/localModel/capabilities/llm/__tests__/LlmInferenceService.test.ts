import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LocalModelReleaseSchema } from '@cherrystudio/provider-registry'

import { materializeChatModel } from '../../../installation/modelBundles'
import { chatCandidates } from '../../../installation/modelResolution'
import type * as ChatSettingsModule from '../chatSettings'
import type * as HardwareModule from '../hardware'

const { clientRequestMock, clientStopMock, clientWithStoppedMock, clientSetIdleTimeoutMock } = vi.hoisted(() => ({
  clientRequestMock: vi.fn(),
  clientStopMock: vi.fn(async () => undefined),
  clientWithStoppedMock: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
  clientSetIdleTimeoutMock: vi.fn()
}))

const MLX_MODEL = 'qwen3.5-0.8b-mlx-4bit'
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
        isRunning: () => true,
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

const probe = vi.hoisted(() => vi.fn())
vi.mock('../hardware', async (original) => ({
  ...(await original<typeof HardwareModule>()),
  probeChatHost: probe
}))
vi.mock('../../../acquisition/llamaAcceleration', () => ({ availableLlamaAccelerators: () => ['cuda', 'vulkan'] }))
const hasAccelerator = vi.hoisted(() => vi.fn(() => false))

vi.mock('../../../installation/LocalModelStorageService', () => ({
  localModelStorageService: {
    getInstallation: (id: string) => {
      if (id === 'lfm2.5-1.2b-q4_k_m') {
        // Existing text-only installations remain pinned to their original engine.
        return materializeChatModel(
          LocalModelReleaseSchema.parse({ ...chatCandidates().get(id)!.bundle.release, engine: 'node-llama-cpp' })
        )
      }
      if (id === MLX_MODEL || id === MODEL_A || id === MODEL_B) return chatCandidates().get(id)
      return undefined
    },
    isCommitted: () => true,
    resolveInstalledDir: () => '/models/chat'
  }
}))
vi.mock('../../../installation/RuntimeArtifactManager', () => ({
  runtimeArtifactManager: {
    isReady: () => true,
    isSupported: () => true,
    hasAccelerator,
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
  it.each([
    [MLX_MODEL, 'mlx'],
    [MODEL_A, 'llama-server'],
    ['lfm2.5-1.2b-q4_k_m', 'node-llama-cpp']
  ] as const)('routes installed %s through %s', async (id, engine) => {
    clientRequestMock.mockResolvedValueOnce({ finishReason: 'stop' })
    await service.generate(id, { messages: [], thinking: false }, { onEvent: vi.fn() })
    const [, input] = clientRequestMock.mock.calls[0]
    expect(input.engine).toBe(engine)
    expect(input.bindingPath).toBe(engine === 'mlx' ? '/bins/mlx-node' : undefined)
    expect(input.executable).toBe(engine === 'llama-server' ? '/bins/llama-server' : undefined)
    if (engine === 'mlx') expect(input.modelPath).toMatch(/model\.safetensors$/)
    if (engine === 'llama-server') {
      expect(input.projector).toMatch(/mmproj/i)
      expect(input.imageMinTokens).toBe(512)
    }
  })

  it('rejects an available but uncommitted chat model before launching inference', async () => {
    await expect(
      service.generate('gpt-oss-20b-mxfp4', { messages: [], thinking: false }, { onEvent: vi.fn() })
    ).rejects.toThrow()
    expect(clientRequestMock).not.toHaveBeenCalled()
  })

  it('checks the live budget at allocation time and requires the selected accelerator', async ({ onTestFinished }) => {
    vi.stubGlobal('process', { ...process, platform: 'linux', arch: 'x64' })
    onTestFinished(() => {
      vi.unstubAllGlobals()
      hasAccelerator.mockReturnValue(false)
      clientRequestMock.mockReset()
    })
    const gpu = { kind: 'dedicated', totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3 }
    probe.mockResolvedValue({ backend: 'cuda', gpuMemory: gpu })
    clientRequestMock.mockImplementation(async (_method, _input, options) => {
      const plan = await options.onHostCall('prepareLoad')
      expect(plan.backend).toBe('cuda')
      return { finishReason: 'stop' }
    })
    const generate = () =>
      service.generate('lfm2.5-1.2b-q4_k_m', { messages: [], thinking: false }, { onEvent: vi.fn() })
    await expect(generate()).rejects.toThrow(/accelerator|runtime/i)
    hasAccelerator.mockReturnValue(true)
    await expect(generate()).resolves.toMatchObject({ finishReason: 'stop' })
    gpu.freeBytes = 0
    await expect(generate()).rejects.toThrow(/budget/i)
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

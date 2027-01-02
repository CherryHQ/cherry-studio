import { beforeEach, describe, expect, it, vi } from 'vitest'

import { bundledLocalModels } from '@cherrystudio/provider-registry/data'

import type * as RuntimeStorage from '../../../acquisition/runtimeStorage'
import { generationOutput } from '../../../engines/sdk'
import { materializeChatModel } from '../../../installation/modelBundles'
import { chatCandidates } from '../../../installation/modelResolution'
import type * as ModelResourcesModule from '../../../installation/modelResources'
import { resolveExecutionPlan } from '../../../runtime/executionPlan'
import type * as ChatSettingsModule from '../chatSettings'
import type * as HardwareModule from '../hardware'
import { LLM_INCOMPATIBLE_RUNTIME } from '../protocol'

const { clientRequestMock, clientStopMock, clientWithStoppedMock, clientSetIdleTimeoutMock } = vi.hoisted(() => ({
  clientRequestMock: vi.fn(),
  clientStopMock: vi.fn(async () => undefined),
  clientWithStoppedMock: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
  clientSetIdleTimeoutMock: vi.fn()
}))

const result = generationOutput(false, vi.fn()).finish('stop', 1, 1)
const idle = vi.hoisted(() => ({ minutes: 10 }))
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
        isProcessReady: () => true,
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

const probe = vi.hoisted(() => vi.fn())
const resolveChatDependenciesMock = vi.hoisted(() => vi.fn())
vi.mock('../../../installation/modelResources', async (importOriginal) => {
  const actual = await importOriginal<typeof ModelResourcesModule>()
  return {
    ...actual,
    resolveChatDependencies: (...args: Parameters<typeof actual.resolveChatDependencies>) =>
      resolveChatDependenciesMock.getMockImplementation()
        ? resolveChatDependenciesMock(...args)
        : actual.resolveChatDependencies(...args)
  }
})
vi.mock('../hardware', async (original) => ({
  ...(await original<typeof HardwareModule>()),
  probeChatHost: probe
}))
vi.mock('../../../acquisition/llamaAcceleration', () => ({
  detectLlamaAcceleration: async () => 'cuda',
  availableLlamaAccelerators: () => ['cuda', 'vulkan']
}))
const cudaPaths = vi.hoisted(() => vi.fn())
vi.mock('../../../acquisition/runtimeStorage', async (original) => ({
  ...(await original<typeof RuntimeStorage>()),
  llamaServerCudaPaths: cudaPaths
}))

vi.mock('../../../installation/LocalModelStorageService', () => ({
  localModelStorageService: {
    getInstallation: (id: string) => {
      if (id === 'lfm2.5-1.2b-q4_k_m' || id === MLX_MODEL || id === MODEL_A || id === MODEL_B)
        return chatCandidates().get(id)
      return undefined
    },
    bundleFilePath: (_bundle: unknown, file: { relPath: string }, dir: string) => dir + '/' + file.relPath,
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
        idleUnloadMinutes: idle.minutes
      },
      maxContextSize: 262_144
    })
  }
})

const { LlmInferenceService } = await import('../LlmInferenceService')
const service = new LlmInferenceService()

beforeEach(async () => {
  await service.terminate()
  idle.minutes = 10
  resolveChatDependenciesMock.mockReset()
  vi.clearAllMocks()
})

it('resolves Vulkan and split execution from the same GGUF with separate dependency sets', async () => {
  const release = bundledLocalModels.engineModels?.find((model) => model.engine === 'ryzen-hybrid-bridge')
  if (!release || release.engine !== 'ryzen-hybrid-bridge') throw new Error('Missing Ryzen release')
  const { getLocalChatSettings } = await import('../chatSettings')
  const modelPath = '/models/chat/model.gguf'
  const plan = (selected: typeof release) =>
    resolveExecutionPlan({
      bundle: materializeChatModel(selected).bundle,
      modelDir: '/models/chat',
      modelPath,
      settings: getLocalChatSettings(selected.id).settings,
      input: { prompt: [] },
      entryPath: () => {
        throw new Error('Ryzen must not load native llama.cpp bindings')
      },
      archive: () => ({ runtimePath: '/runtime.tgz', runtimeHash: selected.runtime.sha256, tempDir: '/temp' })
    })
  expect(plan(release)).toMatchObject({ modelPath, template: release.template, placement: { mode: 'gpu' } })
  expect(materializeChatModel({ ...release, functionCall: false }).llmModel).toMatchObject({
    functionCall: false,
    supportsToolChoice: false
  })
  const hybrid = plan({
    ...release,
    xclbin: 'Qwen3.5-4B-NPU2',
    files: [...release.files, { ...release.files[0], key: 'npu/model.bin', relPath: 'npu/model.bin' }]
  })
  expect(hybrid).toMatchObject({
    modelPath,
    placement: { mode: 'split', xclbin: 'Qwen3.5-4B-NPU2', npuPath: expect.stringMatching(/chat[\\/]npu$/) }
  })
})

it('returns SDK content directly without streaming when no listener is supplied', async () => {
  const output = generationOutput(false, vi.fn())
  output.delta('reasoning', 'first')
  output.delta('text', 'answer')
  const response = output.finish('stop', 3, 2)
  clientRequestMock.mockResolvedValueOnce(response)
  await expect(service.generate(MODEL_A, { prompt: [] }, {})).resolves.toEqual(response)
  expect(clientRequestMock.mock.calls[0][1].stream).toBe(false)
  expect(service.recent.at(-1)).toMatchObject({ id: MODEL_A, timeFirstTokenMs: null, inputTokens: 3, outputTokens: 2 })
})

it('disables idle release for zero and restores the next model timeout on load', async () => {
  idle.minutes = 0
  await service.load(MODEL_A)
  expect(clientSetIdleTimeoutMock).toHaveBeenLastCalledWith(undefined)
  expect(clientRequestMock.mock.calls[0][1].releaseId).toBe(chatCandidates().get(MODEL_A)!.bundle.releaseId)
  idle.minutes = 3
  await service.load(MODEL_B)
  expect(clientSetIdleTimeoutMock).toHaveBeenLastCalledWith(180_000)
})

it('loads without generating, ignores stale unload and releases only the requested model', async () => {
  const session = { engine: 'llama-server', effectiveContextSize: 8192 }
  clientRequestMock.mockResolvedValueOnce(session)
  await service.load(MODEL_A)
  expect(service.getEffectiveContextSize(MODEL_A, CONFIGURED_CTX)).toBe(8192)
  expect(clientRequestMock.mock.calls[0][0]).toBe('load')
  expect(service.residency()).toEqual({ id: MODEL_A, state: 'loaded', session })
  await service.unload(MODEL_B)
  expect(clientStopMock).not.toHaveBeenCalled()
  await service.unload(MODEL_A)
  expect(clientStopMock).toHaveBeenCalledOnce()
  expect(service.residency()).toBeNull()
  expect(service.getEffectiveContextSize(MODEL_A, CONFIGURED_CTX)).toBeUndefined()
})

it('reloads after commit only when the updated model was resident', async () => {
  const commit = vi.fn(async () => undefined)
  await service.replaceRuntime(MODEL_A, new AbortController().signal, commit)
  expect(clientRequestMock).not.toHaveBeenCalled()
  await service.load(MODEL_A)
  await service.replaceRuntime(MODEL_A, new AbortController().signal, commit)
  expect(clientStopMock.mock.invocationCallOrder[0]).toBeLessThan(commit.mock.invocationCallOrder[1])
  expect(clientRequestMock.mock.invocationCallOrder[1]).toBeGreaterThan(commit.mock.invocationCallOrder[1])
  expect(service.residency()?.state).toBe('loaded')
})

it('keeps the current memory plan when a cancelled load finishes probing late', async () => {
  const host = { backend: 'cpu', totalBytes: 64 * 1024 ** 3, availableBytes: 40 * 1024 ** 3 }
  const delayed = Promise.withResolvers<typeof host>()
  const started = Promise.withResolvers<void>()
  probe.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce(host)
  let stale!: Promise<unknown>
  clientRequestMock
    .mockImplementationOnce(async (_, __, { signal, onHostCall }) => {
      stale = onHostCall('prepareLoad', null, signal).catch(() => undefined)
      started.resolve()
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    .mockImplementationOnce(async (_, __, { signal, onHostCall }) => {
      await onHostCall('prepareLoad', null, signal)
      return { engine: 'llama-server', effectiveContextSize: CONFIGURED_CTX }
    })
  const first = service.load(MODEL_A)
  await started.promise
  service.cancelLoad(MODEL_A)
  await first
  await service.load(MODEL_B)
  delayed.resolve(host)
  await stale
  expect(service.getResidentPlan()).toMatchObject({
    id: MODEL_B,
    releaseId: chatCandidates().get(MODEL_B)!.bundle.releaseId
  })
})

it('does not report a failed load as resident', async () => {
  clientRequestMock.mockRejectedValueOnce(new Error('allocation failed'))
  await expect(service.load(MODEL_A)).rejects.toThrow('allocation failed')
  expect(service.residency()).toBeNull()
})

describe('LlmInferenceService effectiveContextSize tracking', () => {
  it.each([
    [MLX_MODEL, 'mlx'],
    [MODEL_A, 'llama-server'],
    ['lfm2.5-1.2b-q4_k_m', 'llama-server']
  ] as const)('routes installed %s through %s', async (id, engine) => {
    clientRequestMock.mockResolvedValueOnce(result)
    await service.generate(id, { prompt: [] }, { onEvent: vi.fn() })
    const [, input] = clientRequestMock.mock.calls[0]
    expect(input.engine).toBe(engine)
    expect(input.stream).toBe(true)
    expect(input.bindingPath).toBe(engine === 'mlx' ? '/bins/mlx-node' : undefined)
    expect(input.executable).toBe(engine === 'llama-server' ? '/bins/llama-server' : undefined)
    if (engine === 'mlx') expect(input.modelPath).toMatch(/model\.safetensors$/)
    if (id === MODEL_A) {
      expect(input.projector).toMatch(/mmproj/i)
      expect(input.imageMinTokens).toBe(512)
    }
  })

  it('rejects an available but uncommitted chat model before launching inference', async () => {
    await expect(service.generate('gpt-oss-20b-mxfp4', { prompt: [] }, { onEvent: vi.fn() })).rejects.toThrow()
    expect(clientRequestMock).not.toHaveBeenCalled()
  })

  it('throws LLM_INCOMPATIBLE_RUNTIME instead of chat_not_downloaded when dependencies are incompatible', async () => {
    resolveChatDependenciesMock.mockReturnValue({
      status: 'incompatible',
      reason: 'incompatible_runtime',
      detail: "pre-tokenizer 'qwen4'"
    })
    await expect(service.generate(MODEL_A, { prompt: [] }, { onEvent: vi.fn() })).rejects.toMatchObject({
      code: LLM_INCOMPATIBLE_RUNTIME,
      detail: "pre-tokenizer 'qwen4'"
    })
    expect(clientRequestMock).not.toHaveBeenCalled()
  })

  it.each(['vulkan', 'cuda'])('checks CPU capacity when %s reports only total VRAM', async (backend) => {
    const modelId = 'lfm2.5-1.2b-q4_k_m'
    const gpuMemory = { kind: 'dedicated', totalBytes: 8 * 1024 ** 3 }
    const load = (availableBytes: number) => {
      probe.mockResolvedValueOnce({ backend, gpuMemory, totalBytes: 24 * 1024 ** 3, availableBytes })
      clientRequestMock.mockImplementationOnce(async (_, input, { signal, onHostCall }) => ({
        engine: input.engine,
        ...(await onHostCall('prepareLoad', null, signal))
      }))
      return service.load(modelId)
    }

    await load(12 * 1024 ** 3)
    expect(service.residency()?.session).toMatchObject({ backend: 'cpu', slots: 1 })
    expect(service.getResidentPlan()?.memory).toMatchObject({ fit: 'runnable', contextSize: CONFIGURED_CTX })

    await service.unload(modelId)
    await expect(load(1024 ** 3)).rejects.toThrow(/budget/i)
  })

  it('checks the live budget at allocation time and requires the selected accelerator', async ({ onTestFinished }) => {
    vi.stubGlobal('process', { ...process, platform: 'linux', arch: 'x64' })
    onTestFinished(() => {
      vi.unstubAllGlobals()
      cudaPaths.mockReset()
      clientRequestMock.mockReset()
    })
    const gpu = { kind: 'dedicated', totalBytes: 16 * 1024 ** 3, freeBytes: 8 * 1024 ** 3 }
    probe.mockResolvedValue({
      backend: 'cuda',
      gpuMemory: gpu,
      totalBytes: 32 * 1024 ** 3,
      availableBytes: 20 * 1024 ** 3
    })
    clientRequestMock.mockImplementation(async (_method, _input, options) => {
      const plan = await options.onHostCall('prepareLoad', null, new AbortController().signal)
      expect(plan.backend).toBe('cuda')
      if (gpu.freeBytes === 1024 ** 3) expect(plan).toMatchObject({ slots: 1, fitTargetMiB: 256 })
      return { finishReason: 'stop' }
    })
    const generate = () => service.generate('lfm2.5-1.2b-q4_k_m', { prompt: [] }, { onEvent: vi.fn() })
    await expect(generate()).rejects.toThrow(/accelerator|runtime/i)
    cudaPaths.mockReturnValue({ runtimeDir: '/cuda', plugin: '/cuda/plugin' })
    await expect(generate()).resolves.toMatchObject({ finishReason: 'stop' })
    gpu.freeBytes = 1024 ** 3
    await expect(generate()).resolves.toMatchObject({ finishReason: 'stop' })
    gpu.freeBytes = 0
    await expect(generate()).rejects.toThrow(/budget/i)
  })

  it('keeps only 30 successful request metrics and measures the first non-empty reasoning delta', async () => {
    const now = vi.spyOn(performance, 'now')
    let clock = 0
    now.mockImplementation(() => clock)
    try {
      for (let i = 0; i < 31; i++) {
        clientRequestMock.mockImplementationOnce(
          async (_method: string, _input: unknown, options: { onEvent: (event: unknown) => void }) => {
            options.onEvent({ type: 'session_info', session: { engine: 'llama-server', effectiveContextSize: 16384 } })
            options.onEvent({ type: 'text-delta', id: '0', delta: '' })
            clock += 15
            options.onEvent({ type: 'reasoning-delta', id: '0', delta: 'private' })
            clock += 20
            options.onEvent({ type: 'text-delta', id: '0', delta: 'answer' })
            return generationOutput(true, vi.fn()).finish('stop', i, 2)
          }
        )
        await service.generate(MODEL_A, { prompt: [] }, { onEvent: vi.fn() })
      }
      expect(service.recent).toHaveLength(30)
      expect(service.recent[0]).toEqual({
        id: MODEL_A,
        contextSize: 16384,
        inputTokens: 1,
        outputTokens: 2,
        timeFirstTokenMs: 15,
        timeCompletionMs: 35
      })
    } finally {
      now.mockRestore()
    }
  })

  it('publishes capped context size on allocation even if the first prompt fails, and does not leak session_info to callers', async () => {
    const before = [...service.recent]
    const forwarded: unknown[] = []
    clientRequestMock.mockImplementationOnce(
      async (_method: string, _input: unknown, options: { onEvent?: (event: unknown) => void }) => {
        options.onEvent?.({ type: 'session_info', session: { engine: 'llama-server', effectiveContextSize: 16_384 } })
        options.onEvent?.({ type: 'text-delta', id: '0', delta: 'hi' })
        throw new Error('prompt overflow')
      }
    )

    await expect(
      service.generate(
        MODEL_A,
        { prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] },
        { onEvent: (e) => forwarded.push(e) }
      )
    ).rejects.toThrow('prompt overflow')

    expect(service.recent).toEqual(before)
    expect(forwarded).toEqual([{ type: 'text-delta', id: '0', delta: 'hi' }])
    expect(service.getEffectiveContextSize(MODEL_A, CONFIGURED_CTX)).toBe(16_384)
  })

  it('invalidates cached effective context size when switching to another model', async () => {
    clientRequestMock
      .mockImplementationOnce(
        async (_method: string, _input: unknown, options: { onEvent?: (event: unknown) => void }) => {
          options.onEvent?.({ type: 'session_info', session: { engine: 'llama-server', effectiveContextSize: 12_288 } })
          return result
        }
      )
      .mockImplementationOnce(
        async (_method: string, _input: unknown, options: { onEvent?: (event: unknown) => void }) => {
          options.onEvent?.({
            type: 'session_info',
            session: { engine: 'llama-server', effectiveContextSize: CONFIGURED_CTX }
          })
          return result
        }
      )

    await service.generate(
      MODEL_A,
      { prompt: [{ role: 'user', content: [{ type: 'text', text: 'a' }] }] },
      { onEvent: vi.fn() }
    )
    expect(service.getEffectiveContextSize(MODEL_A, CONFIGURED_CTX)).toBe(12_288)

    await service.generate(
      MODEL_B,
      { prompt: [{ role: 'user', content: [{ type: 'text', text: 'b' }] }] },
      { onEvent: vi.fn() }
    )
    expect(clientStopMock).toHaveBeenCalledTimes(1)
    expect(service.getEffectiveContextSize(MODEL_A, CONFIGURED_CTX)).toBeUndefined()
    expect(service.getEffectiveContextSize(MODEL_B, CONFIGURED_CTX)).toBe(CONFIGURED_CTX)
  })
})

it('restores the previous manifest and reloads it before admitting more work if activation fails', async () => {
  await service.load(MODEL_A)
  const rollback = vi.fn(async () => undefined)
  clientRequestMock.mockRejectedValueOnce(new Error('bad runtime'))
  await expect(
    service.replaceRuntime(MODEL_A, new AbortController().signal, async () => undefined, rollback)
  ).rejects.toThrow('bad runtime')
  expect(rollback).toHaveBeenCalledOnce()
  expect(clientRequestMock.mock.invocationCallOrder[2]).toBeGreaterThan(rollback.mock.invocationCallOrder[0])
  expect(service.residency()?.state).toBe('loaded')
})

it('rejects media against the installed text-only deployment before opening a worker', async () => {
  await expect(
    service.generate(
      'lfm2.5-1.2b-q4_k_m',
      {
        prompt: [{ role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: 'AA==' }] }]
      },
      { onEvent: vi.fn() }
    )
  ).rejects.toThrow('image/png')
  expect(clientRequestMock).not.toHaveBeenCalled()
})

it('keeps the foreground turn running while a title completes and a manual load is queued', async () => {
  const started = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  const session = { engine: 'llama-server', backend: 'vulkan', slots: 4, effectiveContextSize: CONFIGURED_CTX }
  clientRequestMock
    .mockImplementationOnce(async (_, __, { onEvent }) => {
      onEvent({ type: 'session_info', session })
      started.resolve()
      await done.promise
      return result
    })
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce(session)
  const foreground = service.generate(MODEL_A, { prompt: [] }, {})
  await started.promise
  await service.generate(MODEL_A, { prompt: [], utilityTask: true }, {})
  const manual = service.load(MODEL_A)
  await new Promise<void>((resolve) => setImmediate(resolve))
  const during = service.residency()
  done.resolve()
  await Promise.all([foreground, manual])
  expect(during).toMatchObject({ id: MODEL_A, state: 'running', session })
  expect(service.residency()).toMatchObject({ id: MODEL_A, state: 'loaded', session })
})

it('drains generation before explicit offload with keep-alive enabled', async () => {
  const started = Promise.withResolvers<void>()
  const done = Promise.withResolvers<void>()
  clientRequestMock.mockImplementationOnce(async () => {
    started.resolve()
    await done.promise
    return result
  })
  const run = service.generate(MODEL_A, { prompt: [] }, { onEvent: vi.fn() })
  await started.promise
  expect(clientSetIdleTimeoutMock).toHaveBeenCalledWith(600000)
  const release = service.unload(MODEL_A)
  expect(clientStopMock).not.toHaveBeenCalled()
  done.resolve()
  await Promise.all([run, release])
  expect(clientStopMock).toHaveBeenCalledOnce()
  expect(service.residency()).toBeNull()
})

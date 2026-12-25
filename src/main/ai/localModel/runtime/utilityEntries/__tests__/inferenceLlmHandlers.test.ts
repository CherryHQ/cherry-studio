import type { Token, Tokenizer } from 'node-llama-cpp'
import { describe, expect, it, vi } from 'vitest'

// Not exported by the package; these are what LlamaChat runs when a prompt outgrows the context.
import { GeneralChatWrapper } from '../../../../../../../node_modules/node-llama-cpp/dist/chatWrappers/GeneralChatWrapper.js'
import { eraseFirstResponseAndKeepFirstSystemChatContextShiftStrategy } from '../../../../../../../node_modules/node-llama-cpp/dist/evaluator/LlamaChat/utils/contextShiftStrategies/eraseFirstResponseAndKeepFirstSystemChatContextShiftStrategy.js'
import {
  isContextOverflow,
  isMemoryExhaustionError,
  loadModelWithContext,
  resolveCpuThreads
} from '../../../engines/nodeLlamaCpp/executor'

// One token per character keeps the arithmetic obvious without loading a model.
const tokenizer: Tokenizer = Object.assign((text: string) => Array.from(text, (_, index) => index as Token), {
  detokenize: (tokens: readonly Token[]) => 'x'.repeat(tokens.length),
  isSpecialToken: () => false,
  isEogToken: () => false
})

describe('isContextOverflow', () => {
  it('recognizes the error node-llama-cpp throws for a system prompt too long to compress', async () => {
    const error = await eraseFirstResponseAndKeepFirstSystemChatContextShiftStrategy({
      chatHistory: [
        { type: 'system', text: 'rules '.repeat(2000) },
        { type: 'user', text: 'hello' },
        { type: 'model', response: [] }
      ],
      maxTokensCount: 256,
      tokenizer,
      chatWrapper: new GeneralChatWrapper()
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect(isContextOverflow(error)).toBe(true)
  })

  it('leaves other errors alone', () => {
    expect(isContextOverflow(new Error('Model file is corrupted'))).toBe(false)
  })
})

describe('isMemoryExhaustionError', () => {
  it.each([
    Object.assign(new Error('Out of VRAM'), { name: 'InsufficientMemoryError' }),
    new Error('A context size of 24 is too large for the available VRAM'),
    new Error('Not enough VRAM to fit the model with the specified settings'),
    new Error('CUDA out of memory'),
    new Error('ggml_backend_cuda: failed to allocate KV cache')
  ])('recognizes VRAM and memory exhaustion errors: %s', (error) => {
    expect(isMemoryExhaustionError(error)).toBe(true)
  })

  it.each([new Error('Model file is corrupted'), 'A context size of 24 is too large for the available VRAM'])(
    'ignores non-memory errors and non-Error values: %s',
    (error) => {
      expect(isMemoryExhaustionError(error)).toBe(false)
    }
  )
})

describe('loadModelWithContext', () => {
  it('passes fitContext gpuLayers when GPU backend is active', async () => {
    const context = { contextSize: 8192, getSequence: vi.fn() as never, dispose: vi.fn(async () => undefined) }
    const model = {
      gpuLayers: 24,
      createContext: vi.fn(async () => context),
      dispose: vi.fn(async () => undefined)
    }
    const loadModel = vi.fn(async () => model)
    const warn = vi.fn()
    const signal = new AbortController().signal

    const result = await loadModelWithContext({ gpu: 'vulkan', loadModel }, '/tmp/model.gguf', 8192, signal, { warn })

    expect(loadModel).toHaveBeenCalledWith(
      expect.objectContaining({ modelPath: '/tmp/model.gguf', gpuLayers: { fitContext: { contextSize: 8192 } } })
    )
    expect(result).toEqual({ model, llamaContext: context })
    expect(warn).not.toHaveBeenCalled()
  })

  it('disposes the GPU model and falls back to CPU when VRAM is insufficient', async () => {
    const cpuContext = { contextSize: 8192, getSequence: vi.fn() as never, dispose: vi.fn(async () => undefined) }
    const gpuModel = {
      gpuLayers: 24,
      createContext: vi.fn(async () => {
        throw new Error('A context size of 24 is too large for the available VRAM')
      }),
      dispose: vi.fn(async () => undefined)
    }
    const cpuModel = {
      gpuLayers: 0,
      createContext: vi.fn(async () => cpuContext),
      dispose: vi.fn(async () => undefined)
    }
    const loadModel = vi.fn().mockResolvedValueOnce(gpuModel).mockResolvedValueOnce(cpuModel)
    const warn = vi.fn()

    const result = await loadModelWithContext(
      { gpu: 'vulkan', loadModel },
      '/tmp/model.gguf',
      8192,
      new AbortController().signal,
      { warn }
    )

    expect(gpuModel.dispose).toHaveBeenCalledTimes(1)
    expect(loadModel).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ modelPath: '/tmp/model.gguf', gpuLayers: 0 })
    )
    expect(warn).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ model: cpuModel, llamaContext: cpuContext, retried: true })
  })

  it('disposes the model and skips CPU retry when fitContext already picked 0 GPU layers', async () => {
    const model = {
      gpuLayers: 0,
      createContext: vi.fn(async () => {
        throw new Error('A context size of 24 is too large for the available RAM')
      }),
      dispose: vi.fn(async () => undefined)
    }
    const loadModel = vi.fn(async () => model)
    const warn = vi.fn()

    await expect(
      loadModelWithContext({ gpu: 'cuda', loadModel }, '/tmp/model.gguf', 8192, new AbortController().signal, { warn })
    ).rejects.toThrow('too large for the available RAM')

    expect(model.dispose).toHaveBeenCalledTimes(1)
    expect(loadModel).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it('disposes the model and rethrows non-memory context errors without retrying', async () => {
    const model = {
      gpuLayers: 24,
      createContext: vi.fn(async () => {
        throw new Error('Corrupted GGUF header')
      }),
      dispose: vi.fn(async () => undefined)
    }
    const loadModel = vi.fn(async () => model)

    await expect(
      loadModelWithContext({ gpu: 'vulkan', loadModel }, '/tmp/model.gguf', 8192, new AbortController().signal, {
        warn: vi.fn()
      })
    ).rejects.toThrow('Corrupted GGUF header')

    expect(model.dispose).toHaveBeenCalledTimes(1)
    expect(loadModel).toHaveBeenCalledTimes(1)
  })

  it('loads directly with gpuLayers 0 when GPU is disabled and caps CPU threads', async () => {
    const context = { contextSize: 4096, getSequence: vi.fn() as never, dispose: vi.fn(async () => undefined) }
    const model = {
      gpuLayers: 0,
      createContext: vi.fn(async () => context),
      dispose: vi.fn(async () => undefined)
    }
    const loadModel = vi.fn(async () => model)

    await loadModelWithContext(
      { gpu: false, cpuMathCores: 20, loadModel },
      '/tmp/model.gguf',
      4096,
      new AbortController().signal,
      {
        warn: vi.fn()
      }
    )

    expect(loadModel).toHaveBeenCalledWith(expect.objectContaining({ gpuLayers: 0 }))
    expect(model.createContext).toHaveBeenCalledWith(expect.objectContaining({ threads: 8 }))
  })

  it('caps CPU threads on VRAM-exhausted CPU fallback while leaving GPU-offloaded runs unconstrained', async () => {
    expect(resolveCpuThreads(20)).toBe(8)
    expect(resolveCpuThreads(4)).toBe(4)

    const gpuContext = { contextSize: 4096, getSequence: vi.fn() as never, dispose: vi.fn(async () => undefined) }
    const gpuModel = {
      gpuLayers: 24,
      createContext: vi.fn(async () => gpuContext),
      dispose: vi.fn(async () => undefined)
    }
    await loadModelWithContext(
      { gpu: 'vulkan', cpuMathCores: 20, loadModel: vi.fn(async () => gpuModel) },
      '/tmp/model.gguf',
      4096,
      new AbortController().signal,
      { warn: vi.fn() }
    )
    expect(gpuModel.createContext).toHaveBeenCalledWith(expect.not.objectContaining({ threads: expect.anything() }))

    const cpuContext = { contextSize: 4096, getSequence: vi.fn() as never, dispose: vi.fn(async () => undefined) }
    const failingGpuModel = {
      gpuLayers: 24,
      createContext: vi.fn(async () => {
        throw new Error('CUDA out of memory')
      }),
      dispose: vi.fn(async () => undefined)
    }
    const fallbackCpuModel = {
      gpuLayers: 0,
      createContext: vi.fn(async () => cpuContext),
      dispose: vi.fn(async () => undefined)
    }
    await loadModelWithContext(
      {
        gpu: 'cuda',
        cpuMathCores: 20,
        loadModel: vi.fn().mockResolvedValueOnce(failingGpuModel).mockResolvedValueOnce(fallbackCpuModel)
      },
      '/tmp/model.gguf',
      4096,
      new AbortController().signal,
      { warn: vi.fn() }
    )
    expect(fallbackCpuModel.createContext).toHaveBeenCalledWith(expect.objectContaining({ threads: 8 }))
  })

  it('falls back to CPU when node-llama-cpp throws Failed to create context after shrink retries', async () => {
    const cpuContext = { contextSize: 4096, getSequence: vi.fn() as never, dispose: vi.fn(async () => undefined) }
    const gpuModel = {
      gpuLayers: 24,
      createContext: vi.fn(async () => {
        throw new Error('Failed to create context')
      }),
      dispose: vi.fn(async () => undefined)
    }
    const cpuModel = {
      gpuLayers: 0,
      createContext: vi.fn(async () => cpuContext),
      dispose: vi.fn(async () => undefined)
    }
    const loadModel = vi.fn().mockResolvedValueOnce(gpuModel).mockResolvedValueOnce(cpuModel)
    const warn = vi.fn()

    const result = await loadModelWithContext(
      { gpu: 'cuda', loadModel },
      '/tmp/model.gguf',
      8192,
      new AbortController().signal,
      { warn }
    )

    expect(gpuModel.dispose).toHaveBeenCalledTimes(1)
    expect(loadModel).toHaveBeenNthCalledWith(2, expect.objectContaining({ gpuLayers: 0 }))
    expect(warn).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ model: cpuModel, llamaContext: cpuContext, retried: true })
  })

  it('does not retry on CPU when loadModel itself throws Failed to create context', async () => {
    const loadModel = vi.fn(async () => {
      throw new Error('Failed to create context')
    })

    await expect(
      loadModelWithContext({ gpu: 'cuda', loadModel }, '/tmp/model.gguf', 8192, new AbortController().signal, {
        warn: vi.fn()
      })
    ).rejects.toThrow('Failed to create context')

    expect(loadModel).toHaveBeenCalledTimes(1)
  })
})

import type { Token, Tokenizer } from 'node-llama-cpp'
import { describe, expect, it, vi } from 'vitest'

// Not exported by the package; these are what LlamaChat runs when a prompt outgrows the context.
import { GeneralChatWrapper } from '../../../../../../../node_modules/node-llama-cpp/dist/chatWrappers/GeneralChatWrapper.js'
import { eraseFirstResponseAndKeepFirstSystemChatContextShiftStrategy } from '../../../../../../../node_modules/node-llama-cpp/dist/evaluator/LlamaChat/utils/contextShiftStrategies/eraseFirstResponseAndKeepFirstSystemChatContextShiftStrategy.js'
import { isContextOverflow, loadModelWithContext, resolveCpuThreads } from '../../../engines/nodeLlamaCpp/executor'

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

describe('loadModelWithContext', () => {
  const signal = new AbortController().signal
  const context = { contextSize: 4096, getSequence: vi.fn() as never, dispose: vi.fn(async () => undefined) }

  it.each(['CUDA out of memory', 'Failed to create context', 'Corrupted GGUF header'])(
    'releases a failed GPU allocation without a silent CPU retry for %s',
    async (reason) => {
      const model = {
        gpuLayers: 24,
        fileInsights: { totalLayers: 24 },
        createContext: vi.fn(async () => {
          throw new Error(reason)
        }),
        dispose: vi.fn(async () => undefined)
      }
      const loadModel = vi.fn(async () => model)
      await expect(loadModelWithContext({ gpu: 'cuda', loadModel }, '/tmp/model.gguf', 8192, signal)).rejects.toThrow(
        reason
      )
      expect(model.dispose).toHaveBeenCalledOnce()
      expect(loadModel).toHaveBeenCalledOnce()
    }
  )

  it('requests all layers and an exact context on GPU', async () => {
    const model = {
      gpuLayers: 24,
      fileInsights: { totalLayers: 24 },
      createContext: vi.fn(async () => context),
      dispose: vi.fn(async () => undefined)
    }
    const loadModel = vi.fn(async () => model)
    await loadModelWithContext({ gpu: 'vulkan', loadModel }, '/tmp/model.gguf', 4096, signal)
    expect(loadModel).toHaveBeenCalledWith(expect.objectContaining({ gpuLayers: 'max' }))
    expect(model.createContext).toHaveBeenCalledWith({ contextSize: 4096, createSignal: signal })
  })

  it('disposes an incomplete GPU placement before allocating context', async () => {
    const model = {
      gpuLayers: 20,
      fileInsights: { totalLayers: 33 },
      createContext: vi.fn(async () => context),
      dispose: vi.fn(async () => undefined)
    }
    await expect(
      loadModelWithContext({ gpu: 'cuda', loadModel: async () => model }, '/tmp/model.gguf', 4096, signal)
    ).rejects.toThrow(/GPU/)
    expect(model.dispose).toHaveBeenCalledOnce()
    expect(model.createContext).not.toHaveBeenCalled()
  })

  it('caps threads and disables GPU layers in CPU mode', async () => {
    const model = {
      gpuLayers: 0,
      fileInsights: { totalLayers: 24 },
      createContext: vi.fn(async () => context),
      dispose: vi.fn(async () => undefined)
    }
    const loadModel = vi.fn(async () => model)
    await loadModelWithContext({ gpu: false, cpuMathCores: 20, loadModel }, '/tmp/model.gguf', 4096, signal)
    expect(loadModel).toHaveBeenCalledWith(expect.objectContaining({ gpuLayers: 0 }))
    expect(model.createContext).toHaveBeenCalledWith(expect.objectContaining({ threads: 8 }))
    expect(resolveCpuThreads(4)).toBe(4)
  })
})

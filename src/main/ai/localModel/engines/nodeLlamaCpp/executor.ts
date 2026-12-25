import { createRequire } from 'node:module'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

import type {
  LanguageModelV3GenerateResult,
  LanguageModelV3Prompt,
  LanguageModelV3FinishReason
} from '@ai-sdk/provider'
import type * as NodeLlamaCpp from 'node-llama-cpp'
import type { ChatHistoryItem, ChatModelFunctions, Llama, LlamaContextSequence, LlamaModel } from 'node-llama-cpp'

import {
  LLM_CONTEXT_OVERFLOW,
  LLM_OFFLOAD_FAILED,
  type LlmWorkerGenerateEvent,
  type LlmInitData
} from '@main/ai/localModel/capabilities/llm/protocol'
import { toGbnfJsonSchema, toToolArguments } from '@main/ai/localModel/capabilities/llm/toolSchema'
import type { UtilityProcessLogger } from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import { generationOutput, samplingOverrides, thinking, toolCall, toolResults, messageText } from '../sdk'
import { nativeSession } from '../session'
import type { LlamaGenerationRequest } from './adapter'

interface LoadedModel {
  modelPath: string
  model: LlamaModel
  context?: { maxContextSize: number; sequence: LlamaContextSequence }
}

let appPath: string
let logger: UtilityProcessLogger
let runtime: typeof NodeLlamaCpp | undefined
let llama: Llama | undefined
let loaded: LoadedModel | undefined
const FINISH_REASONS = {
  eogToken: 'stop',
  stopGenerationTrigger: 'stop',
  customStopTrigger: 'stop',
  maxTokens: 'length',
  functionCalls: 'tool-calls',
  abort: 'other'
} as const satisfies Record<string, LanguageModelV3FinishReason['unified']>

export function initializeLlm(data: LlmInitData, context: { logger: UtilityProcessLogger }): void {
  appPath = data.appPath
  logger = context.logger
}

export async function disposeLlamaCpp(): Promise<void> {
  const previous = loaded
  loaded = undefined
  await previous?.model.dispose()
  await llama?.dispose()
  llama = undefined
}

interface LlmLoaderContext {
  readonly contextSize: number
  getSequence(): LlamaContextSequence
  dispose(): Promise<void>
}

interface LlmLoaderModel<TContext extends LlmLoaderContext = LlmLoaderContext> {
  readonly gpuLayers: number
  readonly fileInsights: { readonly totalLayers: number }
  createContext(options: { contextSize: number; threads?: number; createSignal: AbortSignal }): Promise<TContext>
  dispose(): Promise<void>
}

const MAX_AUTO_CPU_THREADS = 8

/**
 * Cap automatic CPU threads to avoid ggml spin-wait contention on virtualized or
 * hybrid-core hosts (e.g. WSL / Linux arm64) when running purely on CPU.
 */
export function resolveCpuThreads(cpuMathCores?: number): number {
  const cores =
    typeof cpuMathCores === 'number' && Number.isFinite(cpuMathCores) && cpuMathCores > 0
      ? Math.floor(cpuMathCores)
      : Math.max(1, Math.floor(os.cpus().length / 2))
  return Math.max(1, Math.min(cores, MAX_AUTO_CPU_THREADS))
}

export async function loadModelWithContext<TContext extends LlmLoaderContext, TModel extends LlmLoaderModel<TContext>>(
  llamaInstance: {
    readonly gpu: Llama['gpu']
    readonly cpuMathCores?: number
    loadModel(options: {
      modelPath: string
      gpuLayers?: NodeLlamaCpp.LlamaModelOptions['gpuLayers']
      loadSignal?: AbortSignal
      useMmap?: boolean
    }): Promise<TModel>
  },
  modelPath: string,
  maxContextSize: number,
  signal: AbortSignal
): Promise<{ model: TModel; llamaContext: TContext }> {
  const model = await llamaInstance.loadModel({
    modelPath,
    gpuLayers: llamaInstance.gpu ? 'max' : 0,
    loadSignal: signal,
    useMmap: process.platform === 'win32' && llamaInstance.gpu === 'vulkan' ? false : undefined
  })
  try {
    signal.throwIfAborted()
    if (llamaInstance.gpu && (!model.gpuLayers || model.gpuLayers !== model.fileInsights.totalLayers))
      throw Object.assign(new Error('The selected GPU could not load the model'), { code: LLM_OFFLOAD_FAILED })
    return {
      model,
      llamaContext: await model.createContext({
        contextSize: maxContextSize,
        ...(!llamaInstance.gpu && { threads: resolveCpuThreads(llamaInstance.cpuMathCores) }),
        createSignal: signal
      })
    }
  } catch (error) {
    await model.dispose().catch(() => undefined)
    throw error
  }
}

export async function loadSequence(input: LlamaGenerationRequest, signal: AbortSignal): Promise<LlamaContextSequence> {
  const {
    backend,
    modelPath,
    runtime: { maxContextSize }
  } = input
  if (!runtime) process.env.CHERRY_NODE_LLAMA_CPP_BINS_DIR = input.binsDir
  if (loaded?.modelPath === modelPath && loaded.context?.maxContextSize === maxContextSize)
    return loaded.context.sequence
  if (loaded) await disposeLlamaCpp()
  signal.throwIfAborted()
  runtime ??= (await import(
    pathToFileURL(createRequire(`${appPath}/`).resolve('node-llama-cpp')).href
  )) as typeof NodeLlamaCpp
  const gpu = backend
  if (llama && llama.gpu !== gpu) await disposeLlamaCpp()
  llama ??= await runtime.getLlama({
    gpu,
    build: 'never',
    logLevel: runtime.LlamaLogLevel.warn,
    logger: (level, message) => logger[level === runtime!.LlamaLogLevel.warn ? 'warn' : 'error'](message)
  })
  if (llama.gpu !== gpu) {
    await disposeLlamaCpp()
    throw Object.assign(new Error('The local inference driver could not activate the selected backend'), {
      code: LLM_OFFLOAD_FAILED
    })
  }
  signal.throwIfAborted()
  const { model, llamaContext } = await loadModelWithContext(llama, modelPath, maxContextSize, signal)
  const sequence = llamaContext.getSequence()
  loaded = {
    modelPath,
    model,
    context: { maxContextSize, sequence }
  }
  logger.info('local chat model loaded', {
    gpu: llama.gpu,
    gpuLayers: model.gpuLayers,
    threads: model.gpuLayers === 0 ? resolveCpuThreads(llama.cpuMathCores) : undefined,
    contextSize: llamaContext.contextSize
  })
  return sequence
}

function toChatHistory(prompt: LanguageModelV3Prompt): ChatHistoryItem[] {
  const results = toolResults(prompt)
  const history: ChatHistoryItem[] = []
  for (const message of prompt) {
    if (message.role === 'tool') continue
    const text = messageText(message)
    if (message.role !== 'assistant') {
      history.push({ type: message.role, text })
      continue
    }
    const calls = message.content
      .filter((part) => part.type === 'tool-call')
      .map((call) => ({
        type: 'functionCall' as const,
        name: call.toolName,
        params: call.input,
        result: results.get(call.toolCallId) ?? null
      }))
    history.push({ type: 'model', response: [...(text ? [text] : []), ...calls] })
  }
  // LlamaChat completes the trailing model item: after tool results it continues that turn,
  // otherwise a new reply starts from an empty one.
  if (history.at(-1)?.type !== 'model') history.push({ type: 'model', response: [] })
  return history
}

function toFunctions(tools: LlamaGenerationRequest['tools']): ChatModelFunctions | undefined {
  if (!tools?.length) return undefined
  return Object.fromEntries(
    tools.map((tool) => [tool.name, { description: tool.description, params: toGbnfJsonSchema(tool.inputSchema) }])
  )
}

// node-llama-cpp throws a plain Error when even the system prompt and latest turn exceed the context:
// its context shift strategy fails to compress the history, or returns one that still does not fit.
export function isContextOverflow(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.startsWith('Failed to compress chat history') ||
      error.message.includes('did not return a history that fits the context size'))
  )
}

function contextOverflowError(message: string): Error {
  return Object.assign(new Error(message), { code: LLM_CONTEXT_OVERFLOW })
}

export async function generateLlamaCpp(
  input: LlamaGenerationRequest,
  signal: AbortSignal,
  emit: (event: LlmWorkerGenerateEvent) => void
): Promise<LanguageModelV3GenerateResult> {
  const output = generationOutput(input.stream, emit)
  if (input.prompt.some((message) => message.role === 'user' && message.content.some((part) => part.type === 'file'))) {
    throw new Error('This local model only supports text input')
  }
  const sequence = await loadSequence(input, signal)
  signal.throwIfAborted()
  const sampling = { ...input.runtime.sampling, ...samplingOverrides(input) }
  const enableThinking = thinking(input)
  // The model's own chat wrapper opens a thought segment on every reply, and LlamaChat checkpoints
  // the hybrid model's state just before it, so the next turn resumes there instead of re-reading the prompt.
  const chat = new runtime!.LlamaChat({ contextSequence: sequence })
  let outputTokens = 0
  let functionParams = ''
  let textStarted = false
  try {
    const history = toChatHistory(input.prompt)
    const functions = toFunctions(input.tools)
    if (input.maxInputTokens) {
      const { contextText } = chat.chatWrapper.generateContextState({
        chatHistory: history,
        availableFunctions: functions
      })
      const count = contextText.tokenize(sequence.model.tokenizer).length
      if (count > input.maxInputTokens) {
        throw contextOverflowError(
          `Prompt contains ${count} tokens and exceeds the configured input limit of ${input.maxInputTokens}`
        )
      }
    }
    const result = await chat.generateResponse(history, {
      signal,
      stopOnAbortSignal: true,
      functions,
      budgets: enableThinking ? undefined : { thoughtTokens: 0 },
      maxTokens: input.maxOutputTokens,
      temperature: sampling.temperature,
      topP: sampling.topP,
      topK: sampling.topK,
      repeatPenalty: { presencePenalty: sampling.presencePenalty },
      // Tool-call parameters bypass onResponseChunk, so their tokens are counted from this text.
      onFunctionCallParamsChunk: (chunk) => {
        functionParams += chunk.paramsChunk
      },
      onResponseChunk: (chunk) => {
        outputTokens += chunk.tokens.length
        if (chunk.type === 'segment') {
          // A zero thought budget still lets the first thought token through.
          if (enableThinking && chunk.text) output.delta('reasoning', chunk.text)
          return
        }
        const delta = textStarted ? chunk.text : chunk.text.trimStart()
        if (!delta) return
        textStarted = true
        output.delta('text', delta)
      }
    })
    outputTokens += functionParams ? sequence.model.tokenize(functionParams).length : 0
    return output.finish(
      FINISH_REASONS[result.metadata.stopReason],
      sequence.contextTokens.length - outputTokens,
      outputTokens,
      result.functionCalls?.map((call) =>
        toolCall(
          call.functionName,
          toToolArguments(input.tools?.find((tool) => tool.name === call.functionName)?.inputSchema, call.params)
        )
      )
    )
  } catch (error) {
    throw isContextOverflow(error)
      ? contextOverflowError(`Prompt is too long for this local model's ${sequence.contextSize}-token context window`)
      : error
  } finally {
    chat.dispose({ disposeSequence: false })
  }
}

export default nativeSession<LlamaGenerationRequest>(
  async (input, signal) => {
    const sequence = await loadSequence(input, signal)
    const gpuLayers = loaded!.model.gpuLayers
    const backend = gpuLayers > 0 && llama?.gpu ? llama.gpu : 'cpu'
    return {
      engine: input.engine,
      backend,
      gpuLayers,
      effectiveContextSize: sequence.contextSize,
      slots: 1
    }
  },
  generateLlamaCpp,
  disposeLlamaCpp
)

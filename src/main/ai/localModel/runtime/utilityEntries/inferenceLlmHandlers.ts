import { createRequire } from 'node:module'
import os from 'node:os'
import { pathToFileURL } from 'node:url'

import type * as NodeLlamaCpp from 'node-llama-cpp'
import type { ChatHistoryItem, ChatModelFunctions, Llama, LlamaContextSequence, LlamaModel } from 'node-llama-cpp'

import {
  LLM_CONTEXT_OVERFLOW,
  type LlmChatMessage,
  type LlmGenerateInput,
  type LlmGenerateResult,
  type LlmGenerationRequest,
  type LlmWorkerGenerateEvent,
  type LlmInferenceContract,
  type LlmInitData
} from '@main/ai/localModel/capabilities/llm/protocol'
import { toGbnfJsonSchema, toToolArguments } from '@main/ai/localModel/capabilities/llm/toolSchema'
import type {
  UtilityProcessHandlers,
  UtilityProcessLogger
} from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import { disposeMlx, generateMlx, loadMlx } from './mlxChat'
import { generateMultimodal, stopMultimodalServer, loadServer } from './multimodalServer'
import { createRyzenSession } from './ryzenHybridBridge'

interface LoadedModel {
  modelPath: string
  model: LlamaModel
  context?: { maxContextSize: number; sequence: LlamaContextSequence }
}

let appPath: string
let logger: UtilityProcessLogger
let runtime: typeof NodeLlamaCpp | undefined
let backend: LlmInitData['backend']
let llama: Llama | undefined
let loaded: LoadedModel | undefined
// Requests share a single context sequence.
let queue: Promise<unknown> = Promise.resolve()

const FINISH_REASONS = {
  eogToken: 'stop',
  stopGenerationTrigger: 'stop',
  customStopTrigger: 'stop',
  maxTokens: 'length',
  functionCalls: 'tool-calls',
  abort: 'other'
} as const satisfies Record<string, LlmGenerateResult['finishReason']>

export function initializeLlm(data: LlmInitData, context: { logger: UtilityProcessLogger }): void {
  appPath = data.appPath
  backend = data.backend
  logger = context.logger
  process.env.CHERRY_NODE_LLAMA_CPP_BINS_DIR = data.binsDir
}

async function disposeLlamaCpp(): Promise<void> {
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
  createContext(options: {
    contextSize: { max: number }
    threads?: number
    createSignal: AbortSignal
  }): Promise<TContext>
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

export function isMemoryExhaustionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'InsufficientMemoryError') return true
  return /too large for the available (?:vram|ram|resources)\b|\b(?:not enough|insufficient)\s+(?:vram|memory to (?:load|fit|run))\b|\bout of (?:video )?memory\b|\b(?:vk::outofdevicememoryerror|error_out_of_device_memory|cudaerrormemoryallocation)\b|\bfailed to allocate\b.{0,60}\b(?:buffer|memory|vram|kv cache)\b/i.test(
    error.message
  )
}

export function isContextCreationError(error: unknown): boolean {
  return error instanceof Error && /\bfailed to create context\b/i.test(error.message)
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
  signal: AbortSignal,
  log: Pick<UtilityProcessLogger, 'warn'>
): Promise<{ model: TModel; llamaContext: TContext }> {
  let usedGpu = llamaInstance.gpu !== false
  let creatingContext = false

  const loadFresh = async (gpuLayers: NodeLlamaCpp.LlamaModelOptions['gpuLayers']) => {
    usedGpu = gpuLayers !== 0
    creatingContext = false
    const model = await llamaInstance.loadModel({
      modelPath,
      gpuLayers,
      loadSignal: signal,
      useMmap: process.platform === 'win32' && llamaInstance.gpu === 'vulkan' ? false : undefined
    })
    usedGpu = model.gpuLayers > 0
    const threads = model.gpuLayers === 0 ? resolveCpuThreads(llamaInstance.cpuMathCores) : undefined
    try {
      signal.throwIfAborted()
      creatingContext = true
      // oxlint-disable-next-line @eslint-react/naming-convention-context-name -- a llama.cpp context, not React
      const llamaContext = await model.createContext({
        contextSize: { max: maxContextSize },
        ...(threads !== undefined && { threads }),
        createSignal: signal
      })
      return { model, llamaContext }
    } catch (error) {
      await model.dispose().catch(() => undefined)
      throw error
    }
  }

  if (llamaInstance.gpu === false) {
    return await loadFresh(0)
  }

  try {
    return await loadFresh({ fitContext: { contextSize: maxContextSize } })
  } catch (error) {
    if (
      !signal.aborted &&
      usedGpu &&
      (isMemoryExhaustionError(error) || (creatingContext && isContextCreationError(error)))
    ) {
      log.warn('GPU VRAM insufficient for local model; falling back to CPU', {
        gpu: llamaInstance.gpu,
        maxContextSize,
        error: String(error)
      })
      return await loadFresh(0)
    }
    throw error
  }
}

async function loadSequence(
  modelPath: string,
  maxContextSize: number,
  signal: AbortSignal
): Promise<LlamaContextSequence> {
  if (loaded && loaded.modelPath !== modelPath) {
    await loaded.model.dispose()
    loaded = undefined
  }
  if (loaded?.context?.maxContextSize === maxContextSize) return loaded.context.sequence
  runtime ??= (await import(
    pathToFileURL(createRequire(`${appPath}/`).resolve('node-llama-cpp')).href
  )) as typeof NodeLlamaCpp
  if (!llama) {
    const options: NodeLlamaCpp.LlamaOptions = {
      gpu: backend,
      build: 'never',
      logLevel: runtime.LlamaLogLevel.warn,
      logger: (level, message) => logger[level === runtime!.LlamaLogLevel.warn ? 'warn' : 'error'](message)
    }
    try {
      llama = await runtime.getLlama(options)
    } catch (error) {
      if (backend !== 'cuda' && backend !== 'vulkan') throw error
      logger.warn('GPU runtime failed to initialize; using CPU', { backend, error: String(error) })
      llama = await runtime.getLlama({ ...options, gpu: false })
    }
  }
  signal.throwIfAborted()
  if (loaded) {
    if (loaded.context) {
      await loaded.context.sequence.context.dispose()
      loaded.context = undefined
    }
    const wasGpu = loaded.model.gpuLayers > 0
    try {
      const threads = loaded.model.gpuLayers === 0 ? resolveCpuThreads(llama.cpuMathCores) : undefined
      const llamaContext = await loaded.model.createContext({
        contextSize: { max: maxContextSize },
        ...(threads !== undefined && { threads }),
        createSignal: signal
      })
      logger.info('local chat model loaded', {
        gpu: llama.gpu,
        gpuLayers: loaded.model.gpuLayers,
        threads,
        contextSize: llamaContext.contextSize
      })
      loaded.context = { maxContextSize, sequence: llamaContext.getSequence() }
      return loaded.context.sequence
    } catch (error) {
      await loaded.model.dispose().catch(() => undefined)
      loaded = undefined
      if (signal.aborted || (!isMemoryExhaustionError(error) && !(wasGpu && isContextCreationError(error)))) {
        throw error
      }
    }
  }

  const { model, llamaContext } = await loadModelWithContext(llama, modelPath, maxContextSize, signal, logger)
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

function toChatHistory(messages: LlmChatMessage[]): ChatHistoryItem[] {
  const history = messages.map((message): ChatHistoryItem => {
    if (message.role !== 'assistant') return { type: message.role, text: message.text }
    const calls = (message.toolCalls ?? []).map((call) => ({ type: 'functionCall' as const, ...call }))
    return { type: 'model', response: [...(message.text ? [message.text] : []), ...calls] }
  })
  // LlamaChat completes the trailing model item: after tool results it continues that turn,
  // otherwise a new reply starts from an empty one.
  if (messages.at(-1)?.role !== 'assistant') history.push({ type: 'model', response: [] })
  return history
}

function toFunctions(tools: LlmGenerateInput['tools']): ChatModelFunctions | undefined {
  if (!tools?.length) return undefined
  return Object.fromEntries(
    tools.map((tool) => [tool.name, { description: tool.description, params: toGbnfJsonSchema(tool.parameters) }])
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

type Engine = LlmGenerationRequest['engine']
type RequestByEngine = { [K in Engine]: Extract<LlmGenerationRequest, { engine: K }> }
interface ModelSession<T> {
  matches?(input: T): boolean
  valid(): boolean
  generate(input: T, signal: AbortSignal, emit: (event: LlmWorkerGenerateEvent) => void): Promise<LlmGenerateResult>
  dispose(): Promise<void>
}

type EngineRuntime<T> = (input: T, signal: AbortSignal) => Promise<ModelSession<T>>

function nativeSession<T>(
  load: (input: T, signal: AbortSignal) => Promise<unknown>,
  generate: ModelSession<T>['generate'],
  dispose: ModelSession<T>['dispose']
): EngineRuntime<T> {
  return async (input, signal) => {
    try {
      await load(input, signal)
    } catch (error) {
      await dispose()
      throw error
    }
    return { valid: () => true, generate, dispose }
  }
}

const engines: { [K in Engine]: EngineRuntime<RequestByEngine[K]> } = {
  'node-llama-cpp': nativeSession(
    (input, signal) => loadSequence(input.modelPath, input.runtime.maxContextSize, signal),
    generateLlamaCpp,
    disposeLlamaCpp
  ),
  'llama-server': nativeSession(loadServer, generateMultimodal, stopMultimodalServer),
  mlx: nativeSession(loadMlx, generateMlx, disposeMlx),
  'ryzen-hybrid-bridge': createRyzenSession
}

let resident: { key: string; session: ModelSession<LlmGenerationRequest> } | undefined

export async function disposeLlm(): Promise<void> {
  const previous = resident
  resident = undefined
  await previous?.session.dispose()
}

async function openSession<K extends Engine>(key: K, input: RequestByEngine[K], signal: AbortSignal) {
  return engines[key](input, signal)
}

function runWithSession<T>(
  input: LlmGenerationRequest,
  signal: AbortSignal,
  action: (session: ModelSession<LlmGenerationRequest>) => Promise<T>
) {
  const run = queue.then(async () => {
    signal.throwIfAborted()
    const key = JSON.stringify([input.engine, input.modelPath, input.runtime.maxContextSize])
    if (resident?.key !== key || !resident.session.valid() || resident.session.matches?.(input) === false) {
      await disposeLlm()
      signal.throwIfAborted()
      resident = { key, session: await openSession(input.engine, input, signal) }
    }
    signal.throwIfAborted()
    return action(resident.session)
  })
  queue = run.catch(() => undefined)
  return run
}

export const llmHandlers: UtilityProcessHandlers<LlmInferenceContract> = {
  load(input, { signal }) {
    return runWithSession(input, signal, async () => undefined)
  },
  generate(input, { signal, emit }) {
    return runWithSession(input, signal, async (session) => {
      try {
        return await session.generate(input, signal, emit)
      } finally {
        if (!session.valid()) {
          emit({ type: 'session_lost' })
          await disposeLlm()
        }
      }
    })
  }
}

async function generateLlamaCpp(
  input: Extract<LlmGenerationRequest, { engine: 'node-llama-cpp' }>,
  signal: AbortSignal,
  emit: (event: LlmWorkerGenerateEvent) => void
): Promise<LlmGenerateResult> {
  if (input.messages.some((message) => message.role === 'user' && message.parts)) {
    throw new Error('This local model only supports text input')
  }
  const sequence = await loadSequence(input.modelPath, input.runtime.maxContextSize, signal)
  signal.throwIfAborted()
  emit({ type: 'context_info', effectiveContextSize: sequence.contextSize })
  const sampling = { ...input.runtime.sampling, ...input.sampling }
  // The model's own chat wrapper opens a thought segment on every reply, and LlamaChat checkpoints
  // the hybrid model's state just before it, so the next turn resumes there instead of re-reading the prompt.
  const chat = new runtime!.LlamaChat({ contextSequence: sequence })
  let outputTokens = 0
  let functionParams = ''
  let textStarted = false
  try {
    const history = toChatHistory(input.messages)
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
      budgets: input.thinking ? undefined : { thoughtTokens: 0 },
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
          if (input.thinking && chunk.text) emit({ type: 'reasoning', delta: chunk.text })
          return
        }
        const delta = textStarted ? chunk.text : chunk.text.trimStart()
        if (!delta) return
        textStarted = true
        emit({ type: 'text', delta })
      }
    })
    outputTokens += functionParams ? sequence.model.tokenize(functionParams).length : 0
    return {
      finishReason: FINISH_REASONS[result.metadata.stopReason],
      toolCalls: result.functionCalls?.map((call) => ({
        name: call.functionName,
        params: toToolArguments(input.tools?.find((tool) => tool.name === call.functionName)?.parameters, call.params)
      })),
      usage: { inputTokens: sequence.contextTokens.length - outputTokens, outputTokens },
      effectiveContextSize: sequence.contextSize
    }
  } catch (error) {
    throw isContextOverflow(error)
      ? contextOverflowError(`Prompt is too long for this local model's ${sequence.contextSize}-token context window`)
      : error
  } finally {
    chat.dispose({ disposeSequence: false })
  }
}

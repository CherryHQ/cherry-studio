import type { LanguageModelV3GenerateResult } from '@ai-sdk/provider'

import type { LlmWorkerGenerateEvent } from '../capabilities/llm/protocol'
import { generateMultimodal, stopMultimodalServer, loadServer } from './llamaServer/executor'
import { disposeMlx, generateMlx, loadMlx } from './mlx/executor'
import { disposeLlamaCpp, generateLlamaCpp, loadSequence } from './nodeLlamaCpp/executor'
import type { RequestByEngine } from './registry'
import { createRyzenSession } from './ryzenHybridBridge/executor'

export { initializeLlm } from './nodeLlamaCpp/executor'
type Engine = keyof RequestByEngine
export interface ModelSession<T> {
  matches?(input: T): boolean
  valid(): boolean
  generate(
    input: T,
    signal: AbortSignal,
    emit: (event: LlmWorkerGenerateEvent) => void
  ): Promise<LanguageModelV3GenerateResult>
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
  'node-llama-cpp': nativeSession(loadSequence, generateLlamaCpp, disposeLlamaCpp),
  'llama-server': nativeSession(loadServer, generateMultimodal, stopMultimodalServer),
  mlx: nativeSession(loadMlx, generateMlx, disposeMlx),
  'ryzen-hybrid-bridge': createRyzenSession
}

export async function openSession<K extends Engine>(key: K, input: RequestByEngine[K], signal: AbortSignal) {
  return engines[key](input, signal)
}

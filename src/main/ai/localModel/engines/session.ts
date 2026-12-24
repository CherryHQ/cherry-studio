import type { LanguageModelV3GenerateResult } from '@ai-sdk/provider'

import type { LlmWorkerGenerateEvent } from '../capabilities/llm/protocol'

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

export type EngineRuntime<T> = (input: T, signal: AbortSignal) => Promise<ModelSession<T>>

export function nativeSession<T>(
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

import type { LanguageModelV3GenerateResult } from '@ai-sdk/provider'

import type { LocalSessionInfo } from '@shared/ipc/schemas/localModel'

import type { LlmWorkerGenerateEvent } from '../capabilities/llm/protocol'

export interface ModelSession<T> {
  info: LocalSessionInfo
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
  load: (input: T, signal: AbortSignal) => Promise<LocalSessionInfo>,
  generate: ModelSession<T>['generate'],
  dispose: ModelSession<T>['dispose'],
  valid: () => boolean = () => true
): EngineRuntime<T> {
  return async (input, signal) => {
    try {
      const info = await load(input, signal)
      return { info, valid, generate, dispose }
    } catch (error) {
      await dispose()
      throw error
    }
  }
}

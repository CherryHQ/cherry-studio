import { camelCase } from 'es-toolkit/string'

import type { UtilityProcessLogger } from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import type { LlmInitData } from '../capabilities/llm/protocol'
import type { RequestByEngine } from './registry'
import type { EngineRuntime } from './session'

type Engine = keyof RequestByEngine
type WorkerContext = { logger: UtilityProcessLogger }
let initialization: [LlmInitData, WorkerContext] | undefined

export function initializeLlm(data: LlmInitData, { logger }: WorkerContext) {
  initialization = [data, { logger }]
}

// Only the selected executor may load native bindings. Main-process adapters stay outside the worker graph.
const executors = import.meta.glob<{
  default: { [K in Engine]: EngineRuntime<RequestByEngine[K]> }[Engine]
  initializeLlm?: typeof initializeLlm
}>('./*/executor.ts')

export async function openSession<K extends Engine>(input: RequestByEngine[K], signal: AbortSignal) {
  const key = input.engine
  const load = executors[`./${camelCase(key)}/executor.ts`]
  if (!load) throw new Error(`Missing local model executor for ${key}`)
  const executor = await load()
  signal.throwIfAborted()
  if (initialization) executor.initializeLlm?.(...initialization)
  const open = executor.default as EngineRuntime<RequestByEngine[K]>
  return open(input, signal)
}

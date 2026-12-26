import type {
  UtilityProcessHandlers,
  UtilityProcessHandlerContext
} from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import type { LlmGenerationRequest, LlmInferenceContract, LlmLoadPlan } from '../../capabilities/llm/protocol'
import { openSession } from '../../engines/executors'
import type { ModelSession } from '../../engines/session'
export { initializeLlm } from '../../engines/executors'

// Open one session at a time. Only a multi-slot server can service overlapping requests.
const running = new Set<Promise<unknown>>()
let queue: Promise<unknown> = Promise.resolve()
let resident: { key: string; session: ModelSession<LlmGenerationRequest> } | undefined

export async function disposeLlm(): Promise<void> {
  const previous = resident
  resident = undefined
  await previous?.session.dispose()
}

function runWithSession<T>(
  input: LlmGenerationRequest,
  { signal, callHost }: Pick<UtilityProcessHandlerContext<never>, 'signal' | 'callHost'>,
  action: (session: ModelSession<LlmGenerationRequest>) => Promise<T>
) {
  const run = queue.then(async () => {
    signal.throwIfAborted()
    const key = JSON.stringify([input.engine, input.releaseId, input.modelPath, input.runtime.maxContextSize])
    if (resident?.key !== key || !resident.session.valid() || resident.session.matches?.(input) === false) {
      await Promise.allSettled(running)
      signal.throwIfAborted()
      await disposeLlm()
      signal.throwIfAborted()
      const loadPlan = (await callHost('prepareLoad', null)) as LlmLoadPlan
      signal.throwIfAborted()
      const request = input.engine === 'llama-server' ? { ...input, loadPlan } : input
      const start = performance.now()
      resident = { key, session: await openSession(request, signal) }
      resident.session.info.loadMs = performance.now() - start
      resident.session.info.pids ??= [process.pid]
    }
    signal.throwIfAborted()
    const result = action(resident.session)
    if ((resident.session.info.slots ?? 1) > 1) {
      running.add(result)
      const done = () => running.delete(result)
      void result.then(done, done)
    } else await result
    return { result }
  })
  queue = run.catch(() => undefined)
  return run.then(({ result }) => result)
}

export const llmHandlers: UtilityProcessHandlers<LlmInferenceContract> = {
  load(input, context) {
    return runWithSession(input, context, async (session) => session.info)
  },
  generate(input, context) {
    const { signal, emit } = context
    return runWithSession(input, context, async (session) => {
      emit({ type: 'session_info', session: session.info })
      try {
        return await session.generate(input, signal, emit)
      } finally {
        if (!session.valid()) {
          emit({ type: 'session_lost' })
          if (resident?.session === session) await disposeLlm()
        }
      }
    })
  }
}

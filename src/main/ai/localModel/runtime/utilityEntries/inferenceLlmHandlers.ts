import type { UtilityProcessHandlers } from '@main/core/utilityProcess/runtime/serveUtilityProcess'

import type { LlmGenerationRequest, LlmInferenceContract } from '../../capabilities/llm/protocol'
import { openSession } from '../../engines/executors'
import type { ModelSession } from '../../engines/session'
export { initializeLlm } from '../../engines/executors'

// Requests share a single context sequence.
let queue: Promise<unknown> = Promise.resolve()
let resident: { key: string; session: ModelSession<LlmGenerationRequest> } | undefined

export async function disposeLlm(): Promise<void> {
  const previous = resident
  resident = undefined
  await previous?.session.dispose()
}

function runWithSession<T>(
  input: LlmGenerationRequest,
  signal: AbortSignal,
  action: (session: ModelSession<LlmGenerationRequest>) => Promise<T>
) {
  const run = queue.then(async () => {
    signal.throwIfAborted()
    const key = JSON.stringify([input.engine, input.releaseId, input.modelPath, input.runtime.maxContextSize])
    if (resident?.key !== key || !resident.session.valid() || resident.session.matches?.(input) === false) {
      await disposeLlm()
      signal.throwIfAborted()
      const start = performance.now()
      resident = { key, session: await openSession(input, signal) }
      resident.session.info.loadMs = performance.now() - start
      resident.session.info.pids ??= [process.pid]
    }
    signal.throwIfAborted()
    return action(resident.session)
  })
  queue = run.catch(() => undefined)
  return run
}

export const llmHandlers: UtilityProcessHandlers<LlmInferenceContract> = {
  load(input, { signal }) {
    return runWithSession(input, signal, async (session) => session.info)
  },
  generate(input, { signal, emit }) {
    return runWithSession(input, signal, async (session) => {
      emit({ type: 'session_info', session: session.info })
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

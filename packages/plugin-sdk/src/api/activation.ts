import { type AbortSignalLike, PluginError, PluginErrorCode } from '../shared'

export type Activation = ReturnType<typeof createActivation>

export interface CallOperationOptions<TProgress = never> {
  readonly signal?: AbortSignalLike & { throwIfAborted(): void }
  readonly onProgress?: (progress: TProgress) => void
}

function createCallSignal(lifetime: AbortSignalLike, caller?: AbortSignalLike) {
  const sources = caller ? [lifetime, caller] : [lifetime]
  const listeners = new Set<() => void>()
  let aborted = sources.some((source) => source.aborted)
  let reason: unknown = sources.find((source) => source.aborted)?.reason

  const detachSources = () => {
    for (const source of sources) source.removeEventListener('abort', onSourceAbort)
  }

  const onSourceAbort = () => {
    if (aborted) return
    aborted = true
    reason = sources.find((source) => source.aborted)?.reason
    detachSources()
    const current = [...listeners]
    listeners.clear()
    for (const listener of current) {
      try {
        listener()
      } catch {
        // Isolate abort listener failures so every registered cancellation still runs.
      }
    }
  }

  if (!aborted) {
    for (const source of sources) source.addEventListener('abort', onSourceAbort, { once: true })
  }

  const signal: AbortSignalLike = {
    get aborted() {
      return aborted
    },
    get reason() {
      return reason
    },
    addEventListener(_type, listener) {
      if (!aborted) listeners.add(listener)
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener)
    }
  }

  return {
    signal,
    dispose() {
      detachSources()
      listeners.clear()
    }
  }
}

export function createActivation(lifetime: AbortSignalLike) {
  function assertActive() {
    if (lifetime.aborted) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Plugin has been disabled', {
        outcome: 'not-dispatched'
      })
    }
  }

  async function invoke<TResult, TProgress = never>(
    run: (signal: AbortSignalLike, onProgress?: (progress: TProgress) => void) => Promise<TResult>,
    options?: CallOperationOptions<TProgress>
  ): Promise<TResult> {
    assertActive()
    options?.signal?.throwIfAborted()
    const { signal, dispose } = createCallSignal(lifetime, options?.signal)
    let finished = false
    const onProgress = options?.onProgress
      ? (progress: TProgress) => {
          if (finished || signal.aborted) return
          try {
            options.onProgress?.(progress)
          } catch {
            // Isolate observer exceptions so progress callbacks cannot break host execution.
          }
        }
      : undefined
    try {
      return await run(signal, onProgress)
    } finally {
      finished = true
      dispose()
    }
  }

  function bind<Args extends unknown[], Result>(call: (signal: AbortSignalLike, ...args: Args) => Promise<Result>) {
    return async (...args: Args) => {
      assertActive()
      return call(lifetime, ...args)
    }
  }

  return { lifetime, assertActive, invoke, bind }
}

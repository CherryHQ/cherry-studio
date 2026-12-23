import type { BackendLease } from '../backends/types.js'
import type { RawSandboxInstance, SandboxCompletion, SandboxInstance, SandboxSpec } from '../types.js'
import { deferred, within } from './deferred.js'
import { SandboxError } from './SandboxError.js'

export interface InstanceLifecycleHooks {
  /** Awaited after lease.started before resolving instance.ready (e.g., stdio RPC handshake). */
  waitReady?(): Promise<void>
  /** Runs once when stopping before lease.terminate; returning true enables stopGraceMs before child.kill(). */
  onBeforeTerminate?(): Promise<boolean> | boolean
}

export function createInstance(
  id: string,
  spec: SandboxSpec,
  lease: BackendLease,
  backendId: string,
  signal?: AbortSignal,
  hooks?: InstanceLifecycleHooks
): RawSandboxInstance {
  const ready = deferred<Awaited<SandboxInstance['ready']>>()
  const completion = deferred<SandboxCompletion>()
  let state: ReturnType<SandboxInstance['snapshot']>['state'] = 'starting'
  let lastCompletion: SandboxCompletion | undefined
  let stopping: Promise<SandboxCompletion> | undefined
  let target: SandboxCompletion['target'] = { status: 'not-started' }
  let reason: SandboxCompletion['reason'] | undefined
  let lifetime: ReturnType<typeof setTimeout> | undefined
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined
  const startedAt = Date.now()
  const issues: SandboxCompletion['issues'][number][] = []
  const stop = (requestedReason: SandboxCompletion['reason']) => {
    if (stopping) return stopping
    if (state === 'stopped') return Promise.resolve(lastCompletion!)
    reason ??= requestedReason
    state = 'stopping'
    clearTimeout(lifetime)
    clearTimeout(handshakeTimer)
    signal?.removeEventListener('abort', onAbort)
    ready.reject(new SandboxError('CANCELLED', 'Instance stopped before ready'))
    stopping = (async () => {
      const terminateStartedAt = Date.now()
      let gracefulRequested = false
      if (requestedReason !== 'exited' && target.status !== 'exited' && hooks?.onBeforeTerminate) {
        const graceBudget = Math.min(spec.limits.stopGraceMs, spec.limits.stopTimeoutMs)
        gracefulRequested = await within(
          Promise.resolve()
            .then(() => hooks.onBeforeTerminate!())
            .catch(() => false),
          graceBudget,
          false
        )
      }
      const elapsed = Date.now() - terminateStartedAt
      const remainingGraceMs = gracefulRequested ? Math.max(0, spec.limits.stopGraceMs - elapsed) : 0
      const remainingTimeoutMs = Math.max(1, spec.limits.stopTimeoutMs - elapsed)
      let tree: SandboxCompletion['tree'] = 'unknown'
      let cleanup: Awaited<ReturnType<BackendLease['cleanup']>> = { status: 'incomplete', issues: [] }
      try {
        tree = await lease.terminate({
          graceMs: remainingGraceMs,
          timeoutMs: remainingTimeoutMs
        })
      } catch {
        issues.push({ code: 'CLEANUP_FAILED', message: 'Backend termination failed' })
      }
      try {
        cleanup = await lease.cleanup({ timeoutMs: spec.limits.cleanupTimeoutMs })
      } catch {
        issues.push({ code: 'CLEANUP_FAILED', message: 'Backend cleanup failed' })
      }
      lastCompletion = {
        reason: reason,
        target,
        tree,
        cleanup: cleanup.status,
        issues: [...issues, ...cleanup.issues]
      }
      state = tree !== 'unknown' && cleanup.status === 'complete' ? 'stopped' : 'failed'
      completion.resolve(lastCompletion)
      return lastCompletion
    })().finally(() => {
      stopping = undefined
    })
    return stopping
  }
  const onAbort = () => {
    void stop('cancelled')
  }
  void lease.targetExit.then((value) => {
    target = value
    if (value.status === 'exited') void stop('exited')
  })
  void lease.failure.then((error) => {
    ready.reject(error)
    issues.push({ code: error.code, message: error.message })
    void stop(error.code === 'LIMIT_EXCEEDED' ? 'limit' : 'startup-error')
  })
  lease.started.then(
    async (value) => {
      if (state !== 'starting') return
      if (hooks?.waitReady) {
        const remainingStartupMs = Math.max(1, spec.limits.startupTimeoutMs - (Date.now() - startedAt))
        let timedOut = false
        try {
          await Promise.race([
            hooks.waitReady(),
            new Promise<never>((_, reject) => {
              handshakeTimer = setTimeout(() => {
                timedOut = true
                reject(new SandboxError('START_TIMEOUT', 'Sandbox RPC handshake deadline exceeded'))
              }, remainingStartupMs)
            })
          ])
        } catch (error) {
          clearTimeout(handshakeTimer)
          const wrapped =
            error instanceof SandboxError
              ? error
              : new SandboxError('CHANNEL_FAILED', error instanceof Error ? error.message : String(error))
          ready.reject(wrapped)
          issues.push({ code: wrapped.code, message: wrapped.message })
          void stop(timedOut ? 'startup-error' : 'channel-error')
          return
        } finally {
          clearTimeout(handshakeTimer)
        }
      }
      if (state !== 'starting') return
      state = 'running'
      ready.resolve({ backendId, ...value })
      if (spec.limits.lifetimeMs !== undefined)
        lifetime = setTimeout(() => {
          void stop('limit')
        }, spec.limits.lifetimeMs)
    },
    (error: unknown) => {
      ready.reject(error)
      void stop(error instanceof SandboxError && error.code === 'LIMIT_EXCEEDED' ? 'limit' : 'startup-error')
    }
  )
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  return {
    id,
    ownerId: spec.ownerId,
    channel: 'none',
    rpc: null,
    ready: ready.promise,
    completion: completion.promise,
    stdin: lease.stdin,
    stdout: lease.stdout,
    stderr: lease.stderr,
    snapshot: () => ({ state, lastCompletion }),
    stop: () => stop('stopped')
  }
}

export function rejectedInstance(id: string, ownerId: string, error: unknown): RawSandboxInstance {
  const ready = deferred<Awaited<SandboxInstance['ready']>>()
  ready.reject(error)
  const result: SandboxCompletion = {
    reason: error instanceof SandboxError && error.code === 'CANCELLED' ? 'cancelled' : 'startup-error',
    target: { status: 'not-started' },
    tree: 'gone',
    cleanup: 'complete',
    issues: [
      {
        code: error instanceof SandboxError ? error.code : 'INVALID_SPEC',
        message: error instanceof SandboxError ? error.message : 'Invalid sandbox specification'
      }
    ]
  }
  const completion = Promise.resolve(result)
  const empty = { async *[Symbol.asyncIterator]() {} }
  return {
    id,
    ownerId,
    channel: 'none',
    rpc: null,
    ready: ready.promise,
    completion,
    stdout: empty,
    stderr: empty,
    stdin: {
      write: async () => {
        throw error
      },
      end: async () => undefined
    },
    snapshot: () => ({ state: 'stopped', lastCompletion: result }),
    stop: () => completion
  }
}

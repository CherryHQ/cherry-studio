import { VoiceDomainError } from './voiceDomainError'

export function createTimeoutAbort(parent: AbortSignal, ms: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(parent.reason)
  if (parent.aborted) {
    onParentAbort()
    return { signal: controller.signal, dispose: () => undefined }
  }
  parent.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new VoiceDomainError('timeout')), ms)
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      parent.removeEventListener('abort', onParentAbort)
    }
  }
}

export function signalError(reason: unknown): VoiceDomainError {
  if (reason instanceof VoiceDomainError) return reason
  if (reason instanceof Error && reason.name === 'TimeoutError') return new VoiceDomainError('timeout')
  return new VoiceDomainError('aborted')
}

export function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signalError(signal.reason))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signalError(signal.reason))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

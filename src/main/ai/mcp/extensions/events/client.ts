import { ProtocolError, ProtocolErrorCode, SdkError, SdkErrorCode } from '@modelcontextprotocol/client'
import { EventsError, NoCompatibleDeliveryModeError } from '@modelcontextprotocol/client/ext/events'

export { EventsClientExtension } from '@modelcontextprotocol/client/ext/events'

// SDK 2.6.0 list() and subscribe() expose no signal. Dispose a subscription that opens after cancellation.
export async function awaitEventRequest<T>(
  request: Promise<T>,
  signal: AbortSignal,
  disposeLate?: (result: T) => void
): Promise<T> {
  const aborted = Promise.withResolvers<never>()
  const abort = () => {
    aborted.reject(signal.reason)
  }
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    return await Promise.race([aborted.promise, request])
  } catch (error) {
    if (signal.aborted && disposeLate) void request.then(disposeLate, () => undefined)
    throw error
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export function eventErrorAction(error: unknown): 'poll' | 'pause' | 'retry' {
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error)
    if (
      error instanceof NoCompatibleDeliveryModeError ||
      (error instanceof SdkError && error.code === SdkErrorCode.CapabilityNotSupported)
    )
      return 'pause'
    if (ProtocolError.isInstance(error)) {
      if (error.code === ProtocolErrorCode.MethodNotFound) return 'poll'
      const event = EventsError.fromProtocolError(error)
      const data = event?.data as Record<string, unknown> | undefined
      if (event?.kind === 'unsupported' && data?.feature === 'deliveryMode') return 'poll'
      if (event?.kind === 'resourceExhausted' && data?.limit === 'verification') return 'retry'
      if (event) return 'pause'
    }
    error = error.cause
  }
  return 'retry'
}

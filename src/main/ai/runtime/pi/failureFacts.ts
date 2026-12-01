import { providerFailureFacts } from '@main/ai/errorReporting'
import { isUpstreamHttp2StreamFailure } from '@main/ai/runtime/aiSdk'
import type { FailureFacts } from '@shared/types/errorReporting'
import { isCancellation } from '@shared/utils/errorReporting'

export function classifyPiFailure(
  error: unknown,
  options: { cancelled?: boolean; stopReason?: string; returnedFailure?: boolean; recovered?: boolean } = {}
): FailureFacts {
  const facts: FailureFacts = {
    runtime: 'pi',
    source: 'sdk',
    kind: 'unknown',
    reason: 'execution_failed',
    outcome: options.recovered ? 'recovered' : 'failed'
  }
  if (options.cancelled || isCancellation(error) || options.stopReason === 'aborted') {
    return { ...facts, kind: 'expected', reason: 'cancelled', outcome: 'cancelled' }
  }
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) {
    return { ...facts, kind: 'defect', reason: 'runtime_exception' }
  }
  if (options.stopReason === 'length') return { ...facts, kind: 'expected', reason: 'output_limit' }
  // Text classification is confined to SDK-returned failures, not arbitrary
  // application exceptions. Upstream HTTP/2 transport failures
  // (`Upstream HTTP/2 stream failed`) arrive as plain Errors with no statusCode
  // through turn failures, so those specific texts are classified even without
  // `returnedFailure`; other texts keep the original gating.
  const gated =
    options.returnedFailure || (error && typeof error === 'object' && 'statusCode' in error)
      ? providerFailureFacts(error)
      : undefined
  if (gated) return { ...facts, ...gated }
  // A normalized upstream interruption carries the actionable replacement
  // message (`Connection interrupted…`) with the raw text only in `cause`, so
  // `providerFailureFacts` (message/status only) misses it. A positive
  // transport match is itself expected/stream — return it directly instead of
  // falling through to unknown.
  if (isUpstreamHttp2StreamFailure(error)) {
    const stream = providerFailureFacts(error)
    if (stream?.reason === 'stream') return { ...facts, ...stream }
    return { ...facts, source: 'provider', kind: 'expected', reason: 'stream' }
  }
  return facts
}

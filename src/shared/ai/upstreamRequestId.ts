import type { AiUsageRecordMessageKind } from '@shared/data/types/aiUsageRecord'

export function upstreamRequestIdCacheKey(
  kind: AiUsageRecordMessageKind,
  messageId: string
): `message.upstream_request_id.${string}` {
  const segment = Array.from(new TextEncoder().encode(`${kind}:${messageId}`), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('')
  return `message.upstream_request_id.${segment}`
}

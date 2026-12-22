import type { CompactionAnchorData } from '@shared/ai/compaction'
import { classifyErrorCategory } from '@shared/utils/errorCategory'

// Provider messages can contain request bodies and credentials. Only expose fixed categories.
export function compactionFailureReason(error: unknown): NonNullable<CompactionAnchorData['reason']> {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const details = error && typeof error === 'object' ? (error as Record<string, unknown>) : {}
  const status =
    [details.statusCode, details.status].find((value): value is number => typeof value === 'number') ??
    (Number(text.match(/\b(429|404)\b/)?.[1] ?? 0) || undefined)
  switch (classifyErrorCategory({ text, status })) {
    case 'rate_limit':
      return 'rate-limited'
    case 'model':
      return 'model-unavailable'
    default:
      return 'summary-failed'
  }
}

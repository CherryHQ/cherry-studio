import type { ProviderMetadata } from 'ai'

import { isPlainRecord } from '@shared/utils/type'

/** Cross-process wire contract for tool results resolved on demand through `ai.tool.get_result`. */

/** Where a deferred tool result can be fetched from. */
export interface DeferredToolResultRef {
  topicId: string
  messageId: string
  toolCallId: string
  /** Stable timeline identity when the live Agent owns this part. */
  partId?: string
  /** Slot in a persisted Chat message's parts array when no stable part ID exists. */
  partIndex?: number
  partDigest?: string
}

/** Head/tail preview carried alongside a deferred reference so the renderer
 *  can show something meaningful while (or instead of) fetching the full value. */
export interface DeferredToolOutputExcerpt {
  head: string
  tail: string
  totalChars: number
  totalLines: number
}

/** Replaces a tool part's `output` when the real value was too large to send. */
export interface DeferredToolOutput {
  $deferredToolResult: DeferredToolResultRef
  hasMcpApp?: true
  /** Present when the stored output is a persisted excerpt (`$persistedToolOutput`). */
  excerpt?: DeferredToolOutputExcerpt
  /** Bounded identity/citation fields carried when available, either from a
   *  persisted entities envelope or derived from an oversized citable output. */
  skeleton?: unknown
  /** The archive sidecar holds the original output and its native result metadata together. */
  archivedProviderMetadata?: true
}

export function isDeferredToolResultRef(ref: unknown): ref is DeferredToolResultRef {
  return (
    isPlainRecord(ref) &&
    typeof ref.topicId === 'string' &&
    !!ref.topicId &&
    typeof ref.messageId === 'string' &&
    !!ref.messageId &&
    typeof ref.toolCallId === 'string' &&
    !!ref.toolCallId &&
    (ref.partId === undefined || (typeof ref.partId === 'string' && !!ref.partId)) &&
    (ref.partIndex === undefined) === (ref.partDigest === undefined) &&
    (ref.partDigest === undefined || (typeof ref.partDigest === 'string' && !!ref.partDigest)) &&
    (ref.partIndex === undefined ||
      (typeof ref.partIndex === 'number' && Number.isInteger(ref.partIndex) && ref.partIndex >= 0))
  )
}

export function isDeferredToolOutput(value: unknown): value is DeferredToolOutput {
  return isPlainRecord(value) && isDeferredToolResultRef(value.$deferredToolResult)
}

export function readProjectedToolMediaRef(resultProviderMetadata: unknown): DeferredToolResultRef | undefined {
  if (!isPlainRecord(resultProviderMetadata) || !isPlainRecord(resultProviderMetadata.cherry)) return undefined
  const ref = resultProviderMetadata.cherry.projectedToolMediaRef
  return isDeferredToolResultRef(ref) ? ref : undefined
}

/** The value served under the same archive key before and after a tool completes. */
export function toolResultValue(
  part:
    | { state: 'output-available'; output: unknown }
    | { state: 'output-error'; errorText: string; resultProviderMetadata?: ProviderMetadata }
): unknown {
  if (part.state === 'output-available') return part.output
  const deferred = part.resultProviderMetadata?.cherry?.deferredToolOutput
  if (isDeferredToolOutput(deferred)) return deferred
  return {
    isError: true,
    content: [{ type: 'text', text: part.errorText }],
    ...(part.resultProviderMetadata && { resultProviderMetadata: part.resultProviderMetadata })
  }
}

import type { ProviderMetadata } from 'ai'
import * as z from 'zod'

/** Cross-process wire contract for tool results resolved on demand through `ai.tool.get_result`. */

/** Where a deferred tool result can be fetched from. */
export interface DeferredToolResultRef {
  topicId: string
  messageId: string
  toolCallId: string
  /** Stable timeline identity when the live Agent owns this part. */
  partId?: string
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

const deferredToolOutputSchema: z.ZodType<DeferredToolOutput> = z.object({
  $deferredToolResult: z.object({
    topicId: z.string().min(1),
    messageId: z.string().min(1),
    toolCallId: z.string().min(1),
    partId: z.string().optional()
  }),
  hasMcpApp: z.literal(true).optional(),
  excerpt: z.object({ head: z.string(), tail: z.string(), totalChars: z.number(), totalLines: z.number() }).optional(),
  skeleton: z.unknown().optional(),
  archivedProviderMetadata: z.literal(true).optional()
})

export function isDeferredToolOutput(value: unknown): value is DeferredToolOutput {
  try {
    return deferredToolOutputSchema.safeParse(value).success
  } catch {
    return false
  }
}

export interface ArchivedToolError {
  isError: true
  content: [{ type: 'text'; text: string }]
  resultProviderMetadata?: ProviderMetadata
}

/** The value served under the same archive key before and after a tool completes. */
export function toolResultValue<TOutput>(
  part:
    | { state: 'output-available'; output: TOutput }
    | { state: 'output-error'; errorText: string; resultProviderMetadata?: ProviderMetadata }
): TOutput | DeferredToolOutput | ArchivedToolError {
  if (part.state === 'output-available') return part.output
  const deferred = part.resultProviderMetadata?.cherry?.deferredToolOutput
  if (isDeferredToolOutput(deferred)) return deferred
  return {
    isError: true,
    content: [{ type: 'text', text: part.errorText }],
    ...(part.resultProviderMetadata && { resultProviderMetadata: part.resultProviderMetadata })
  }
}

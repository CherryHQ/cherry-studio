import type { ProviderMetadata } from 'ai'

/** Cross-process wire contract for tool results resolved on demand through `ai.tool.get_result`. */

/** Which section of a tool part to retrieve via `ai.tool.get_result`. Defaults to `'output'`. */
export type DeferredToolPayloadSection = 'output' | 'input' | 'canonicalEdit'

/** Where a deferred tool result can be fetched from. */
export interface DeferredToolResultRef {
  topicId: string
  messageId: string
  toolCallId: string
  /** Stable timeline identity when the live Agent owns this part. */
  partId?: string
}

/** Replaces an oversized `part.input` when crossing into the renderer. */
export interface DeferredToolInput {
  $deferredToolInput: DeferredToolResultRef
  /** Bounded structural summary fields kept inline for titles/paths (e.g. file_path, command, replace_all). */
  summary?: Record<string, unknown>
  byteLength?: number
}

export interface DeferredCanonicalEditHunk {
  oldString?: string
  newString?: string
  oldStartLine?: number
  newStartLine?: number
  replaceAll?: boolean
}

/** Payload returned by `ai.tool.get_result` when `section === 'canonicalEdit'`. */
export interface DeferredCanonicalEditPayload {
  filePath?: string
  changeKind?: 'added' | 'modified' | 'deleted'
  hunks: DeferredCanonicalEditHunk[]
  fullContent?: string
  partial?: boolean
}

/** Attached to `callProviderMetadata.cherry.deferredEdit` when heavy canonical edit/write text is deferred. */
export interface DeferredCanonicalEdit {
  $deferredToolResult: DeferredToolResultRef
  stats: { additions: number; deletions: number } | null
  filePath?: string
  changeKind?: 'added' | 'modified' | 'deleted'
  partial?: boolean
  byteLength?: number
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
  /** Present when the deferred payload contains projectable inline media (e.g. tool images). */
  hasToolMedia?: true
  /** Present when the stored output is a persisted excerpt (`$persistedToolOutput`). */
  excerpt?: DeferredToolOutputExcerpt
  /** Bounded identity/citation fields carried when available, either from a
   *  persisted entities envelope or derived from an oversized citable output. */
  skeleton?: unknown
  /** The archive sidecar holds the original output and its native result metadata together. */
  archivedProviderMetadata?: true
}

export function isDeferredToolResultRef(ref: unknown): ref is DeferredToolResultRef {
  if (typeof ref !== 'object' || ref === null) return false
  const candidate = ref as DeferredToolResultRef
  return (
    typeof candidate.topicId === 'string' &&
    !!candidate.topicId &&
    typeof candidate.messageId === 'string' &&
    !!candidate.messageId &&
    typeof candidate.toolCallId === 'string' &&
    !!candidate.toolCallId
  )
}

export function isDeferredToolOutput(value: unknown): value is DeferredToolOutput {
  if (typeof value !== 'object' || value === null) return false
  return isDeferredToolResultRef((value as DeferredToolOutput).$deferredToolResult)
}

export function isDeferredToolInput(value: unknown): value is DeferredToolInput {
  if (typeof value !== 'object' || value === null) return false
  return isDeferredToolResultRef((value as DeferredToolInput).$deferredToolInput)
}

export function isDeferredCanonicalEdit(value: unknown): value is DeferredCanonicalEdit {
  if (typeof value !== 'object' || value === null) return false
  return isDeferredToolResultRef((value as DeferredCanonicalEdit).$deferredToolResult)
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

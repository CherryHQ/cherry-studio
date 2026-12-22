import type { UIMessageChunk } from 'ai'

export const GATEWAY_STREAM_IDLE_TIMEOUT_MS = 20 * 60_000

const STARTUP_COMMIT_CHUNK_TYPES: ReadonlySet<UIMessageChunk['type']> = new Set([
  'text-start',
  'text-delta',
  'text-end',
  'reasoning-start',
  'reasoning-delta',
  'reasoning-end',
  'tool-input-available',
  'finish'
])

export function isStartupCommitChunk(chunk: UIMessageChunk): boolean {
  return STARTUP_COMMIT_CHUNK_TYPES.has(chunk.type)
}

// Count these chunks' semantic frames separately from the adapter's lazy opening frames.
export function requiresSemanticFrames(chunk: UIMessageChunk): boolean {
  return (
    chunk.type === 'tool-input-start' ||
    chunk.type === 'tool-input-delta' ||
    chunk.type === 'tool-input-error' ||
    chunk.type === 'file'
  )
}

const PRESERVED_ANTHROPIC_FINISH_REASONS: ReadonlySet<string> = new Set([
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
  'model_context_window_exceeded',
  'compaction'
])

export function readRawFinishReason(chunk: UIMessageChunk): string | undefined {
  if (
    'messageMetadata' in chunk &&
    chunk.messageMetadata &&
    typeof chunk.messageMetadata === 'object' &&
    'rawFinishReason' in chunk.messageMetadata &&
    typeof chunk.messageMetadata.rawFinishReason === 'string'
  ) {
    return chunk.messageMetadata.rawFinishReason
  }
  return undefined
}

export function isEmptyNormalFinishChunk(chunk: UIMessageChunk, observedRawFinishReason?: string): boolean {
  if (chunk.type !== 'finish') return false
  if (
    chunk.finishReason === 'error' ||
    chunk.finishReason === 'length' ||
    chunk.finishReason === 'tool-calls' ||
    chunk.finishReason === 'content-filter'
  ) {
    return false
  }
  const rawFinishReason = readRawFinishReason(chunk) ?? observedRawFinishReason
  return !rawFinishReason || !PRESERVED_ANTHROPIC_FINISH_REASONS.has(rawFinishReason)
}

export function emptyUpstreamResponseError(): Error & { status: number; statusCode: number } {
  const error = new Error('Upstream returned an empty response') as Error & {
    status: number
    statusCode: number
    cause?: string
  }
  error.status = 502
  error.statusCode = 502
  error.cause = 'UPSTREAM_EMPTY_RESPONSE'
  return error
}

export function streamInterruptedError(): Error & { status: number } {
  const error = new Error('Upstream idle timeout exceeded') as Error & {
    status: number
    cause?: string
  }
  error.status = 504
  error.cause = 'UPSTREAM_IDLE_TIMEOUT'
  return error
}

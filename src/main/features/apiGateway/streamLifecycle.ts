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

const AUTO_ANSWER_CHUNK_TYPES: ReadonlySet<UIMessageChunk['type']> = new Set([
  'source-url',
  'source-document',
  'file',
  'tool-input-start',
  'tool-input-delta',
  'tool-input-available',
  'tool-input-error',
  'finish'
])

/**
 * Whether a chunk carries generated content, which locks a Cherry Cloud Auto attempt to its model. Stricter than
 * {@link isStartupCommitChunk}: start and end markers and empty deltas arrive before any content is generated.
 */
export function isAutoAnswerChunk(chunk: UIMessageChunk): boolean {
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') return chunk.delta !== ''
  return AUTO_ANSWER_CHUNK_TYPES.has(chunk.type)
}

/** The failure a Cherry Cloud Auto attempt reports when the upstream goes idle before any content. */
export function autoIdleTimeoutError(): Error {
  return Object.assign(new Error('Upstream idle timeout exceeded'), { name: 'TimeoutError' })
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

export function streamInterruptedError(): Error & { status: number } {
  const error = new Error('Upstream idle timeout exceeded') as Error & {
    status: number
    cause?: string
  }
  error.status = 504
  error.cause = 'UPSTREAM_IDLE_TIMEOUT'
  return error
}

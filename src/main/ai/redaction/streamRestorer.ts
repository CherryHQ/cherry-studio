import {
  REDACTION_MAX_PLACEHOLDER_LENGTH,
  REDACTION_PLACEHOLDER_PREFIX,
  REDACTION_PLACEHOLDER_RE
} from '@shared/data/types/redaction'

/** Only the placeholders sent on the current provider call may be resolved. */
type PlaceholderLookup = ReadonlyMap<string, string>

// If a signature is still unknown beyond this limit, stream the block verbatim.
const MAX_PENDING_REASONING_LENGTH = 8192

const COMPLETE_PLACEHOLDER_RE = /^\[CS_[A-Z_]+_\d+\]$/
const PARTIAL_PLACEHOLDER_RE = /^\[CS_[A-Z_]*(?:\d*)?$/

/**
 * Finds the trailing substring length that could still become a `[CS_<TYPE>_<N>]`
 * placeholder once subsequent chunks arrive. Returns 0 when text can stream out immediately.
 */
function findTrailingPrefixLength(text: string): number {
  const maxCheck = Math.min(text.length, REDACTION_MAX_PLACEHOLDER_LENGTH)
  const startFloor = text.length - maxCheck
  const bracketIndex = text.lastIndexOf('[')
  if (bracketIndex < 0 || bracketIndex < startFloor) return 0

  const tail = text.slice(bracketIndex)
  if (tail.length < REDACTION_PLACEHOLDER_PREFIX.length) {
    return REDACTION_PLACEHOLDER_PREFIX.startsWith(tail) ? tail.length : 0
  }
  if (!tail.startsWith(REDACTION_PLACEHOLDER_PREFIX)) return 0
  if (PARTIAL_PLACEHOLDER_RE.test(tail)) return tail.length
  return 0
}

export interface StreamRestorerStats {
  restoredCount: number
  unrestoredCount: number
  restoredByPlaceholder: Record<string, number>
}

/**
 * Streaming prefix-buffered placeholder restorer.
 * Ordinary text passes through immediately. Reasoning holds a bounded suffix
 * from the first known token until its signature status is clear. Flush on
 * completion, error or abort to preserve any unfinished tokens.
 */
export class StreamRestorer {
  private buffer = ''
  private preserve = false
  private restoredCount = 0
  private unrestoredCount = 0
  private readonly restoredByPlaceholder: Record<string, number> = {}

  constructor(
    private readonly mapper: PlaceholderLookup,
    private readonly transformRestored: (original: string) => string = (original) => original
  ) {}

  preservePlaceholders(): void {
    this.preserve = true
  }

  push(chunk: string, waitForSignature = false): string {
    if (this.preserve) return this.flush() + chunk
    if (!chunk) return ''
    if (!this.buffer && !chunk.includes(REDACTION_PLACEHOLDER_PREFIX) && !chunk.includes('[')) {
      return chunk
    }

    const combined = this.buffer + chunk
    this.buffer = ''

    let end = combined.length - findTrailingPrefixLength(combined)
    if (waitForSignature && this.mapper.size) {
      // Anthropic can send the signature only after the last reasoning text delta.
      REDACTION_PLACEHOLDER_RE.lastIndex = 0
      for (const match of combined.matchAll(REDACTION_PLACEHOLDER_RE)) {
        if (!this.mapper.has(match[0])) continue
        if (combined.length - match.index > MAX_PENDING_REASONING_LENGTH) {
          this.preservePlaceholders()
          return combined
        }
        end = match.index
        break
      }
    }
    this.buffer = combined.slice(end)
    return this.replaceKnownTokens(combined.slice(0, end))
  }

  flush(): string {
    if (!this.buffer) return ''
    const remaining = this.buffer
    this.buffer = ''
    return this.preserve ? remaining : this.replaceKnownTokens(remaining)
  }

  getStats(): StreamRestorerStats {
    return {
      restoredCount: this.restoredCount,
      unrestoredCount: this.unrestoredCount,
      restoredByPlaceholder: { ...this.restoredByPlaceholder }
    }
  }

  private replaceKnownTokens(text: string): string {
    if (!text.includes(REDACTION_PLACEHOLDER_PREFIX)) return text
    REDACTION_PLACEHOLDER_RE.lastIndex = 0
    return text.replace(REDACTION_PLACEHOLDER_RE, (token) => {
      if (!COMPLETE_PLACEHOLDER_RE.test(token)) return token
      const original = this.mapper.get(token)
      if (original === undefined) {
        this.unrestoredCount += 1
        return token
      }
      this.restoredCount += 1
      this.restoredByPlaceholder[token] = (this.restoredByPlaceholder[token] ?? 0) + 1
      return this.transformRestored(original)
    })
  }
}

export interface RestoreValueResult<T> {
  value: T
  restoredCount: number
  unrestoredCount: number
  restoredByPlaceholder: Record<string, number>
}

function mergeCounts(target: Record<string, number>, delta: Record<string, number>): void {
  for (const [token, count] of Object.entries(delta)) {
    target[token] = (target[token] ?? 0) + count
  }
}

/** Recursively restores placeholders in string leaves while keeping object/array structure intact. */
export function restoreUnknownValue<T>(input: T, mapper: PlaceholderLookup): RestoreValueResult<T> {
  if (input === null || input === undefined) {
    return { value: input, restoredCount: 0, unrestoredCount: 0, restoredByPlaceholder: {} }
  }

  const restoredByPlaceholder: Record<string, number> = {}
  let restoredCount = 0
  let unrestoredCount = 0

  const visit = (val: unknown): unknown => {
    if (typeof val === 'string') {
      if (!val.includes(REDACTION_PLACEHOLDER_PREFIX)) return val
      REDACTION_PLACEHOLDER_RE.lastIndex = 0
      return val.replace(REDACTION_PLACEHOLDER_RE, (token) => {
        const original = mapper.get(token)
        if (original === undefined) {
          if (COMPLETE_PLACEHOLDER_RE.test(token)) unrestoredCount += 1
          return token
        }
        restoredCount += 1
        restoredByPlaceholder[token] = (restoredByPlaceholder[token] ?? 0) + 1
        return original
      })
    }
    if (Array.isArray(val)) return val.map(visit)
    if (typeof val === 'object' && val !== null) {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(val)) {
        out[k] = visit(v)
      }
      return out
    }
    return val
  }

  return {
    value: visit(input) as T,
    restoredCount,
    unrestoredCount,
    restoredByPlaceholder
  }
}

/**
 * Restores placeholders inside serialized tool-call JSON arguments without breaking JSON syntax.
 * Escapes quotes/newlines safely when falling back to raw string substitution.
 */
export function restoreJsonArguments(rawArgs: string, mapper: PlaceholderLookup): RestoreValueResult<string> {
  if (!rawArgs || !rawArgs.includes(REDACTION_PLACEHOLDER_PREFIX)) {
    return { value: rawArgs, restoredCount: 0, unrestoredCount: 0, restoredByPlaceholder: {} }
  }

  try {
    const parsed = JSON.parse(rawArgs) as unknown
    const restored = restoreUnknownValue(parsed, mapper)
    if (restored.restoredCount === 0) {
      return {
        value: rawArgs,
        restoredCount: 0,
        unrestoredCount: restored.unrestoredCount,
        restoredByPlaceholder: {}
      }
    }
    return {
      value: JSON.stringify(restored.value),
      restoredCount: restored.restoredCount,
      unrestoredCount: restored.unrestoredCount,
      restoredByPlaceholder: restored.restoredByPlaceholder
    }
  } catch {
    const restoredByPlaceholder: Record<string, number> = {}
    let restoredCount = 0
    let unrestoredCount = 0
    REDACTION_PLACEHOLDER_RE.lastIndex = 0
    const escaped = rawArgs.replace(REDACTION_PLACEHOLDER_RE, (token) => {
      const original = mapper.get(token)
      if (original === undefined) {
        if (COMPLETE_PLACEHOLDER_RE.test(token)) unrestoredCount += 1
        return token
      }
      restoredCount += 1
      mergeCounts(restoredByPlaceholder, { [token]: 1 })
      // Escape restored text as JSON string interior so quotes/newlines cannot corrupt tool args.
      return JSON.stringify(original).slice(1, -1)
    })
    return { value: escaped, restoredCount, unrestoredCount, restoredByPlaceholder }
  }
}

import type { CooldownFailureKind, CooldownStore } from './types'

const RATE_LIMIT_LADDER_MS = [60_000, 300_000, 1_200_000] as const
const SERVER_ERROR_LADDER_MS = [15_000, 60_000, 300_000] as const
const TIMEOUT_LADDER_MS = [30_000, 120_000, 300_000] as const
const QUOTA_COOLDOWN_MS = 1_800_000

const UNEXECUTED_NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])

interface CooldownEntry {
  untilMs: number
  strikes: number
  spent: boolean
}

function readStatusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  if (typeof record.statusCode === 'number') return record.statusCode
  if (typeof record.status === 'number') return record.status
  if (record.cause && typeof record.cause === 'object') return readStatusCode(record.cause)
  return undefined
}

function readResponseHeaders(error: unknown): Record<string, string> | undefined {
  if (!error || typeof error !== 'object') return undefined
  const record = error as Record<string, unknown>
  const headers = record.responseHeaders ?? record.headers
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
    const out: Record<string, string> = {}
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
      headers.forEach((value, key) => {
        out[key.toLowerCase()] = value
      })
      return out
    }
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof value === 'string') out[key.toLowerCase()] = value
    }
    return out
  }
  return undefined
}

export function parseRetryAfterMs(headers: Record<string, string> | undefined, nowMs = Date.now()): number | undefined {
  if (!headers) return undefined
  let rawMs: string | undefined
  let raw: string | undefined
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'retry-after-ms') rawMs = value.trim()
    else if (lower === 'retry-after') raw = value.trim()
  }
  if (rawMs) {
    const ms = Number(rawMs)
    if (Number.isFinite(ms) && ms >= 0) return Math.ceil(ms)
  }
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000)
  const parsedDate = Date.parse(raw)
  if (!Number.isNaN(parsedDate)) return Math.max(0, Math.ceil(parsedDate - nowMs))
  return undefined
}

export function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  return record.name === 'AbortError' || record.code === 'ABORT_ERR'
}

/** True only when a transport error proves the request never reached the upstream provider. */
export function isUnexecutedNetworkError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  if (typeof record.code === 'string' && UNEXECUTED_NETWORK_CODES.has(record.code)) return true
  if (record.cause && record.cause !== error) return isUnexecutedNetworkError(record.cause)
  return false
}

/**
 * Classifies an error into a cooldown category.
 * Returns `undefined` for client errors (`400`/`401`/`403`), `AbortError`, and unknown defects
 * so healthy candidates are never starved by invalid caller inputs.
 */
export function classifyCooldownFailure(
  error: unknown,
  nowMs = Date.now()
): { readonly kind: CooldownFailureKind; readonly retryAfterMs?: number } | undefined {
  if (isAbortLikeError(error)) return undefined

  const statusCode = readStatusCode(error)
  const retryAfterMs = parseRetryAfterMs(readResponseHeaders(error), nowMs)

  if (statusCode === 429) return { kind: 'rate_limit', retryAfterMs }
  if (statusCode === 402) return { kind: 'quota', retryAfterMs }
  if (statusCode === 408 || statusCode === 504) return { kind: 'timeout', retryAfterMs }
  if (statusCode !== undefined && statusCode >= 500 && statusCode < 600) {
    return { kind: 'server_error', retryAfterMs }
  }
  // Never cool down on 400/401/403/404/413/422 client/auth errors.
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return undefined
  }

  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (name === 'TimeoutError' || /\b(?:timeout|timed out|ETIMEDOUT|UND_ERR_HEADERS_TIMEOUT)\b/i.test(message)) {
    return { kind: 'timeout', retryAfterMs }
  }
  if (isUnexecutedNetworkError(error)) {
    return { kind: 'server_error', retryAfterMs }
  }
  return undefined
}

export class InMemoryCooldownStore implements CooldownStore {
  private readonly entries = new Map<string, CooldownEntry>()

  isResting(seatKey: string, nowMs: number): boolean {
    const entry = this.entries.get(seatKey)
    if (!entry) return false
    if (nowMs >= entry.untilMs) {
      this.entries.delete(seatKey)
      return false
    }
    return true
  }

  isSpent(seatKey: string, nowMs: number): boolean {
    const entry = this.entries.get(seatKey)
    if (!entry) return false
    if (nowMs >= entry.untilMs) {
      this.entries.delete(seatKey)
      return false
    }
    return entry.spent
  }

  markFailure(seatKey: string, kind: CooldownFailureKind, nowMs: number, retryAfterMs?: number): void {
    const prev = this.entries.get(seatKey)
    const strikes = prev && nowMs < prev.untilMs + 300_000 ? prev.strikes + 1 : 1
    const durationMs = this.computeDurationMs(kind, strikes, retryAfterMs)
    this.entries.set(seatKey, {
      untilMs: nowMs + durationMs,
      strikes,
      spent: kind === 'quota'
    })
  }

  markSuccess(seatKey: string): void {
    this.entries.delete(seatKey)
  }

  clear(): void {
    this.entries.clear()
  }

  private computeDurationMs(kind: CooldownFailureKind, strikes: number, retryAfterMs?: number): number {
    if (retryAfterMs !== undefined && retryAfterMs > 0) return retryAfterMs
    const idx = Math.max(0, strikes - 1)
    switch (kind) {
      case 'quota':
        return QUOTA_COOLDOWN_MS
      case 'rate_limit':
        return RATE_LIMIT_LADDER_MS[Math.min(idx, RATE_LIMIT_LADDER_MS.length - 1)]
      case 'timeout':
        return TIMEOUT_LADDER_MS[Math.min(idx, TIMEOUT_LADDER_MS.length - 1)]
      case 'server_error':
        return SERVER_ERROR_LADDER_MS[Math.min(idx, SERVER_ERROR_LADDER_MS.length - 1)]
    }
  }
}

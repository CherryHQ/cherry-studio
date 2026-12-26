/**
 * Safe SQLite JSON text column helper for Drizzle schemas.
 *
 * Kept free of Electron/logger imports because `drizzle-kit` loads schema files
 * directly under plain Node. Callers register a listener (or wrap reads in
 * `captureMalformedJsonReads`) to emit structured diagnostics with row context.
 */

import { customType } from 'drizzle-orm/sqlite-core'

export type MalformedJsonReadReason = 'syntax-error' | 'invalid-type' | 'non-string-value'

export interface MalformedJsonReadEvent {
  readonly table: string
  readonly column: string
  readonly reason: MalformedJsonReadReason
  readonly errorMessage?: string
  readonly rawLength: number
}

export type MalformedJsonReadListener = (event: MalformedJsonReadEvent) => void

let activeCapture: MalformedJsonReadEvent[] | null = null
let defaultListener: MalformedJsonReadListener | null = null

export function setMalformedJsonReadListener(listener: MalformedJsonReadListener | null): void {
  defaultListener = listener
}

function recordMalformedJsonRead(event: MalformedJsonReadEvent): void {
  if (activeCapture) {
    activeCapture.push(event)
    return
  }
  defaultListener?.(event)
}

export function captureMalformedJsonReads<T>(fn: () => T): { result: T; events: MalformedJsonReadEvent[] } {
  const prev = activeCapture
  const events: MalformedJsonReadEvent[] = []
  activeCapture = events
  try {
    const result = fn()
    activeCapture = prev
    return { result, events }
  } catch (err) {
    activeCapture = prev
    for (const event of events) {
      recordMalformedJsonRead(event)
    }
    throw err
  }
}

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isNullablePlainJsonObject(value: unknown): value is Record<string, unknown> | null {
  return value === null || isPlainJsonObject(value)
}

export interface SafeJsonColumnOptions<T> {
  readonly table: string
  readonly column: string
  readonly fallback: () => T
  readonly validate?: (value: unknown) => boolean
}

export function safeJsonText<T>(options: SafeJsonColumnOptions<T>) {
  return customType<{ data: T; driverData: string }>({
    dataType() {
      return 'text'
    },
    toDriver(value) {
      return JSON.stringify(value)
    },
    fromDriver(raw) {
      if (typeof raw !== 'string') {
        recordMalformedJsonRead({
          table: options.table,
          column: options.column,
          reason: 'non-string-value',
          rawLength: 0
        })
        return options.fallback()
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (err) {
        recordMalformedJsonRead({
          table: options.table,
          column: options.column,
          reason: 'syntax-error',
          errorMessage: err instanceof Error ? err.message : String(err),
          rawLength: raw.length
        })
        return options.fallback()
      }
      if (options.validate && !options.validate(parsed)) {
        recordMalformedJsonRead({
          table: options.table,
          column: options.column,
          reason: 'invalid-type',
          rawLength: raw.length
        })
        return options.fallback()
      }
      return parsed as T
    }
  })()
}

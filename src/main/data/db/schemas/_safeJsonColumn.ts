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
  readonly rawLength: number
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export type DecodeSafeJsonResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: MalformedJsonReadReason; readonly rawLength: number }

export function decodeSafeJsonDriverValue<T>(
  raw: unknown,
  validate?: (value: unknown) => boolean
): DecodeSafeJsonResult<T> {
  let text: string
  let rawLength: number
  if (typeof raw === 'string') {
    text = raw
    rawLength = raw.length
  } else if (raw instanceof Uint8Array) {
    rawLength = raw.byteLength
    try {
      text = utf8Decoder.decode(raw)
    } catch {
      return { ok: false, reason: 'syntax-error', rawLength }
    }
  } else {
    return { ok: false, reason: 'non-string-value', rawLength: 0 }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, reason: 'syntax-error', rawLength }
  }
  if (validate && !validate(parsed)) {
    return { ok: false, reason: 'invalid-type', rawLength }
  }
  return { ok: true, value: parsed as T }
}

export function isSafeJsonDriverValueMalformed(
  raw: unknown,
  options: { readonly nullable: boolean; readonly validate?: (value: unknown) => boolean }
): boolean {
  if (raw === null) return !options.nullable
  return !decodeSafeJsonDriverValue(raw, options.validate).ok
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
      const decoded = decodeSafeJsonDriverValue<T>(raw, options.validate)
      if (!decoded.ok) {
        // Omit parser error text: V8 excerpts malformed input into SyntaxError.message.
        recordMalformedJsonRead({
          table: options.table,
          column: options.column,
          reason: decoded.reason,
          rawLength: decoded.rawLength
        })
        return options.fallback()
      }
      return decoded.value
    }
  })()
}

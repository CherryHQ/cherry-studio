import type { VoiceVendorId } from './vendors'

export type VoiceRuntimeErrorCode =
  | 'unauthorized'
  | 'insufficient-balance'
  | 'rate-limited'
  | 'network'
  | 'timeout'
  | 'protocol'
  | 'unsupported'
  | 'invalid-config'
  | 'invalid-voice'
  | 'aborted'
  | 'failed'

export class VoiceRuntimeError extends Error {
  readonly code: VoiceRuntimeErrorCode
  readonly statusCode?: number
  readonly vendorId?: VoiceVendorId

  constructor(
    code: VoiceRuntimeErrorCode,
    message: string,
    options?: { statusCode?: number; vendorId?: VoiceVendorId; cause?: unknown }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'VoiceRuntimeError'
    this.code = code
    this.statusCode = options?.statusCode
    this.vendorId = options?.vendorId
  }
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof VoiceRuntimeError) return error.code === 'aborted'
  if (!(error instanceof Error)) return false
  return error.name === 'AbortError'
}

export function mapHttpStatusToVoiceErrorCode(status: number): VoiceRuntimeErrorCode {
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 402) return 'insufficient-balance'
  if (status === 408 || status === 504) return 'timeout'
  if (status === 429) return 'rate-limited'
  if (status === 400 || status === 404 || status === 422) return 'invalid-config'
  if (status >= 500) return 'network'
  return 'failed'
}

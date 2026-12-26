/** Node.js 32-bit signed setTimeout ceiling; larger delays overflow to 1 ms. */
export const MAX_SAFE_TIMEOUT_MS = 2_147_483_647

export const MAX_SAFE_TIMEOUT_MINUTES = Math.floor(MAX_SAFE_TIMEOUT_MS / 60_000)

export const DEFAULT_STREAM_IDLE_TIMEOUT_MINUTES = 120
export const DEFAULT_APPROVAL_IDLE_TIMEOUT_MINUTES = 120

/** Finite presets only: stream idle timeout cannot be disabled. */
export const STREAM_IDLE_TIMEOUT_PRESET_MINUTES = [30, 60, 120, 240, 480] as const

/** `0` disables the idle timer while waiting for human tool approval. */
export const APPROVAL_IDLE_TIMEOUT_PRESET_MINUTES = [30, 120, 480, 1440, 0] as const

export function normalizeStreamIdleTimeoutMinutes(raw: unknown): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw <= MAX_SAFE_TIMEOUT_MINUTES) {
    return raw
  }
  return DEFAULT_STREAM_IDLE_TIMEOUT_MINUTES
}

export function resolveStreamIdleTimeoutMs(raw: unknown): number {
  return normalizeStreamIdleTimeoutMinutes(raw) * 60_000
}

export function normalizeApprovalIdleTimeoutMinutes(raw: unknown): number {
  if (raw === 0) return 0
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw <= MAX_SAFE_TIMEOUT_MINUTES) {
    return raw
  }
  return DEFAULT_APPROVAL_IDLE_TIMEOUT_MINUTES
}

export function resolveApprovalIdleTimeoutMs(raw: unknown): number | null {
  const minutes = normalizeApprovalIdleTimeoutMinutes(raw)
  return minutes === 0 ? null : minutes * 60_000
}

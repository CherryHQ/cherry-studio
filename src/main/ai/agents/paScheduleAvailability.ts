import { DEV_PROFILE_ROOT } from '@main/core/paths/constants'

// Older clients can still open an advanced journal and list its jobs.
export function isPaSchedulingEnabled(): boolean {
  return Boolean(DEV_PROFILE_ROOT)
}

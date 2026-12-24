export const localStorageErrorCodes = {
  /** Target directory no longer exists on disk (stale UI snapshot). */
  TARGET_NOT_FOUND: 'LOCAL_STORAGE_TARGET_NOT_FOUND',
  /** Target path escapes managed root, traverses symlinks, is not a directory, or contains active userData. */
  UNSAFE_TARGET: 'LOCAL_STORAGE_UNSAFE_TARGET',
  /** Target is currently owned by a workspace, active environment, in-flight reservation, or active clone lock. */
  TARGET_IN_USE: 'LOCAL_STORAGE_TARGET_IN_USE'
} as const

export type LocalStorageErrorCode = (typeof localStorageErrorCodes)[keyof typeof localStorageErrorCodes]

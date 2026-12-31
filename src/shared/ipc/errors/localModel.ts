/** Local-model IpcApi error codes. Import directly from this module on both sides. */
export const localModelErrorCodes = {
  /** A translation session is open. The runtime can be updated after it ends. */
  RUNTIME_IN_USE: 'LOCAL_MODEL_RUNTIME_IN_USE'
} as const

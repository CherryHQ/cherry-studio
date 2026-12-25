/** Knowledge-domain IpcApi error codes. Import directly from this module on both sides. */
export const knowledgeErrorCodes = {
  /** A new URL source is malformed or does not use HTTP(S). */
  INVALID_SOURCE_URL: 'KNOWLEDGE_INVALID_SOURCE_URL',
  /** A directory cannot be rebuilt without losing independently added documents. */
  DIRECTORY_REBUILD_BLOCKED: 'KNOWLEDGE_DIRECTORY_REBUILD_BLOCKED',
  /** A conflicting reindex job is already pending or running for the selected item(s). */
  REINDEX_PENDING: 'KNOWLEDGE_REINDEX_PENDING',
  /** The requested knowledge-managed file or captured URL snapshot cannot provide a preview path. */
  SOURCE_PATH_UNAVAILABLE: 'KNOWLEDGE_SOURCE_PATH_UNAVAILABLE'
} as const

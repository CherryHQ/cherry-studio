import {
  type KnowledgeBase,
  type KnowledgeBaseErrorCode,
  KnowledgeBaseErrorCodeSchema,
  type KnowledgeItem,
  type KnowledgeItemErrorCode,
  KnowledgeItemErrorCodeSchema
} from '@shared/data/types/knowledge'

type KnowledgeErrorTranslator = (
  key:
    | 'error.unknown'
    | 'knowledge.error.failed_base_unknown'
    | 'knowledge.error.missing_embedding_model'
    | 'knowledge.error.missing_vector_store'
    | 'knowledge.error.directory_not_migrated'
    | 'knowledge.error.empty_indexable_text'
    | 'knowledge.error.indexing_interrupted'
) => string

// Historical production value persisted before empty-text failures used an item error code.
const LEGACY_EMPTY_INDEXABLE_TEXT_ERROR =
  'No indexable text was extracted. Check the source, OCR, or document processing settings, then reindex.'

// Match persisted errors from checkFileProcessingResultJobHandler.ts and details from fileProcessingTask.ts.
const FILE_PROCESSING_STATUS_ERROR_PATTERN = /^File processing task \S+ (failed|cancelled):(?:\s(.*))?$/s
const FILE_PROCESSING_INTERNAL_ERROR_PATTERN =
  /^(?:File processing task not found: \S+|Invalid file processing result for task \S+)$/
const FILE_PROCESSING_EMPTY_ERROR_DETAIL = 'no error details'
const FILE_PROCESSING_SHUTDOWN_CANCEL_REASON = 'JobManager shutdown'

/** Localized copy for a known base error code. Exhaustive over `KnowledgeBaseErrorCode`. */
const translateKnowledgeBaseErrorCode = (code: KnowledgeBaseErrorCode, t: KnowledgeErrorTranslator): string => {
  switch (code) {
    case 'missing_embedding_model':
      return t('knowledge.error.missing_embedding_model')
    case 'missing_vector_store':
      return t('knowledge.error.missing_vector_store')
    default:
      return code satisfies never
  }
}

/**
 * Failed-base tooltip text. `KnowledgeBase.error` is a nullable error-code enum
 * (`KnowledgeBaseErrorCodeSchema.nullable()`), so a recognized code maps to localized copy and the
 * only other reachable value — `null` — falls back to the generic reason. (Unlike the item helper
 * below, a base never carries a free-form message to pass through.)
 */
export const getKnowledgeBaseFailureReason = (base: Pick<KnowledgeBase, 'error'>, t: KnowledgeErrorTranslator) => {
  const parsedCode = KnowledgeBaseErrorCodeSchema.safeParse(base.error)
  if (parsedCode.success) {
    return translateKnowledgeBaseErrorCode(parsedCode.data, t)
  }

  return t('knowledge.error.failed_base_unknown')
}

/** Localized copy for a known item error code. Exhaustive over `KnowledgeItemErrorCode`. */
const translateKnowledgeItemErrorCode = (code: KnowledgeItemErrorCode, t: KnowledgeErrorTranslator): string => {
  switch (code) {
    case 'directory_not_migrated':
      return t('knowledge.error.directory_not_migrated')
    case 'empty_indexable_text':
      return t('knowledge.error.empty_indexable_text')
    case 'indexing_interrupted':
      return t('knowledge.error.indexing_interrupted')
    default:
      return code satisfies never
  }
}

const resolveDirectItemError = (error: string, t: KnowledgeErrorTranslator): string => {
  const parsedCode = KnowledgeItemErrorCodeSchema.safeParse(error)
  if (parsedCode.success) {
    return translateKnowledgeItemErrorCode(parsedCode.data, t)
  }

  if (error === LEGACY_EMPTY_INDEXABLE_TEXT_ERROR) {
    return t('knowledge.error.empty_indexable_text')
  }

  return error
}

/** User-facing reason for a failed knowledge item, including persisted file-processing errors. */
export const getKnowledgeItemFailureReason = (
  item: Pick<KnowledgeItem, 'error'>,
  t: KnowledgeErrorTranslator
): string | null => {
  const { error } = item
  if (error === null) {
    return null
  }

  if (FILE_PROCESSING_INTERNAL_ERROR_PATTERN.test(error)) {
    return t('error.unknown')
  }

  const match = FILE_PROCESSING_STATUS_ERROR_PATTERN.exec(error)
  if (!match) {
    return resolveDirectItemError(error, t)
  }

  const [, status, rawDetail] = match
  const detail = (rawDetail ?? '').trim()
  if (status === 'cancelled') {
    return detail === FILE_PROCESSING_SHUTDOWN_CANCEL_REASON
      ? t('knowledge.error.indexing_interrupted')
      : t('error.unknown')
  }

  if (!detail || detail === FILE_PROCESSING_EMPTY_ERROR_DETAIL) {
    return t('error.unknown')
  }

  return resolveDirectItemError(detail, t)
}

export const normalizeKnowledgeError = (error: unknown): Error => {
  if (error instanceof Error) {
    return error
  }

  return new Error(String(error))
}

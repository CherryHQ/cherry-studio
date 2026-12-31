import type { SerializedError } from '@renderer/types/error'
import { classifyError } from '@renderer/utils/errorClassifier'

type Translate = (key: string) => string
const TRANSLATE_ERROR_KEY_PATTERN = /^translate\.error\.[a-zA-Z0-9_.-]+$/

// A stored error part or Main's stream error arrives as a plain serialized record, not an Error.
function isSerializedFailure(value: unknown): value is SerializedError {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Error)
}

/** Main's serialized failure keeps i18nKey, finishReason, status, body and nested errors for classification. */
function serializedFailureOf(error: unknown): SerializedError | undefined {
  if (!(error instanceof Error)) return isSerializedFailure(error) ? error : undefined
  if (isSerializedFailure(error.cause)) return error.cause
  return { ...error, name: error.name, message: error.message, stack: error.stack ?? null } as SerializedError
}

/** A localized message for the surface; the raw error is only reachable through Details. */
export function getSelectionActionErrorMessage(error: unknown, t: Translate): string {
  if (error instanceof Error && TRANSLATE_ERROR_KEY_PATTERN.test(error.message)) return t(error.message)
  const serialized = serializedFailureOf(error)
  if (!serialized) return t('error.diagnosis.unknown')
  if (serialized.i18nKey === 'output_token_limit_reached') return t('error.output_token_limit_reached')

  const classification = classifyError(serialized)
  return classification.category === 'unknown' ? t('error.diagnosis.unknown') : t(classification.i18nKey)
}

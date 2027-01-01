import { getProviderLabelKey } from '@renderer/i18n/label'
import { classifyError, getProviderAuthenticationFailure } from '@renderer/utils/errorClassifier'
import { getFailedProviderId } from '@shared/ai/executionIdentity'

type Translate = (key: string, values?: { provider: string }) => string
const TRANSLATE_ERROR_KEY_PATTERN = /^translate\.error\.[a-zA-Z0-9_.-]+$/

export function getSelectionActionErrorMessage(error: unknown, t: Translate): string {
  const message = error instanceof Error ? error.message : String(error)
  if (!(error instanceof Error)) return message
  if (TRANSLATE_ERROR_KEY_PATTERN.test(message)) return t(message)

  const serialized = { name: error.name, message, stack: error.stack ?? null }
  const classification = classifyError(serialized, getFailedProviderId(error))
  if (classification.category === 'unknown') return message
  const providerId = getProviderAuthenticationFailure(serialized)?.providerId
  if (!providerId) return t(classification.i18nKey)
  const labelKey = getProviderLabelKey(providerId, '')
  return t(classification.i18nKey, { provider: labelKey ? t(labelKey) : providerId })
}
